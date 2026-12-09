import path from 'node:path';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { Usage } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  SessionManager,
  SettingsManager,
  DefaultResourceLoader,
  loadSkills,
} from '@earendil-works/pi-coding-agent';
import { createVnTools } from './vn-tools.js';
import { createReverserTools } from './reverser-tools.js';
import { createWebAndToolboxToolDefinitions } from './web-and-toolbox-tools.js';
import {
  resolveBuiltinOssToolboxSkillDir,
  resolveBuiltinReverserSkillDir,
  resolveBuiltinUiLocalizeSkillDir,
} from '../subagents/roles.js';
import {
  SubagentManager,
  type SubagentQueueRestoredEvent,
  type SubagentQueueUpdatedEvent,
  type SubagentStreamDeltaEvent,
  type SubagentTaskSummary,
} from '../subagents/subagent-manager.js';
import {
  applyCompactionSettingsForModel,
  createPaperCupCompactionExtension,
} from './compaction.js';
import {
  applyPaperCupQueueModes,
  type RestoredDraftPayload,
} from './message-queue.js';
import { modelSupportsImageInput } from './image-attachments.js';
import type { LiveSmokeDriverFactory } from '../vn/smoke-live.js';
import { resolveExtraAdapterDirs, resolveRepoAdaptersDir } from '../vn/adapter.js';
import { collectDeduplicatedSkillDirs } from '../vn/skill-registry.js';
import { realpathSafe, type CharacterRosterStore } from '../vn/profile.js';
import { isSymlinkPath } from '../vn/fs-safe.js';
import {
  buildCharacterFormConfirmationMessage,
  cancelChatForm,
  listChatForms,
  readCharacterRoster,
  submitCharacterConfirmationForm,
  type CharacterConfirmationSubmissionItem,
  type ChatFormRecord,
} from '../vn/roster.js';
import type { SmokeExecutionDriver } from '../vn/smoke.js';
import {
  toPublicTranslatorConfig,
  type LocalTranslatorConfig,
  type LocalUsageDelta,
} from './local-translator.js';
import {
  isLocalOllamaCandidate,
  type OllamaStatusResult,
  type OllamaSyncFn,
} from './ollama-sync.js';
import { PAPERCUP_SYSTEM_PROMPT } from './prompt.js';
import {
  pickFileNative,
  pickFolderNative,
  type FilePickerFn,
  type FolderPickerFn,
  type FolderPickResult,
} from './folder-picker.js';
import type { ProviderProbeFetch } from './provider-discovery.js';
import { WorkspaceManager, WorkspaceRegistry } from './workspace-manager.js';
import { config, resolvePapercupConfigDir } from '../config.js';
import {
  createGuardedBuiltinToolDefinitions,
  wrapCustomToolsWithOutputSpillover,
  DEFAULT_MAIN_BASH_MAX_TIMEOUT_SEC,
  readVnResearchConfig,
} from '../security/guarded-tools.js';

import {
  AppError,
  GlobalConfigStore,
  type ConfigEmitContext,
  type SessionMode,
  type TranslatorConfigState,
  type TranslatorConfigUpdateInput,
  type TranslatorConfigUpdateResult,
  type TranslatorProbeResult,
} from './global-config-store.js';
import {
  ModelProviderRegistry,
  type ApiKeyDetectPreview,
  type ApiKeyUpdateResult,
  type ModelOption,
  type ModelsState,
  type ProviderAuthSource,
  type ProviderStatusInfo,
  type WorkspaceModelContext,
} from './model-provider-registry.js';
import {
  SessionRepository,
  sessionCacheKey,
  workspaceKey,
  type CachedSessionFileMeta,
  type CachedSessionManagerEntry,
  type MemorySessionRecord,
  type PersistedChatMessage,
  type PersistedToolCall,
  type SessionSummary,
} from './session-repository.js';
import {
  SUBAGENT_TASKS_HISTORY_LIMIT,
  TurnOrchestrator,
  type ActiveTurnSnapshot,
  type CompactSessionResult,
  type SessionHistoryState,
  type SessionTokenUsageSnapshot,
  type TokenUsageBucket,
  type TurnPhase,
  type TurnSyncState,
} from './turn-orchestrator.js';
import {
  WorkbenchFacade,
  WorkspaceProjectionCache,
  type WorkbenchStateCacheView,
  type WorkbenchTranslateJobState,
} from './workbench-facade.js';

export { AppError };
export type {
  SessionMode,
  TranslatorConfigState,
  TranslatorConfigUpdateResult,
  TranslatorProbeResult,
  TranslatorConfigUpdateInput,
  ModelOption,
  ProviderAuthSource,
  ProviderStatusInfo,
  ModelsState,
  ApiKeyUpdateResult,
  ApiKeyDetectPreview,
  PersistedToolCall,
  PersistedChatMessage,
  SessionSummary,
  TurnPhase,
  CompactSessionResult,
  ActiveTurnSnapshot,
  TokenUsageBucket,
  SessionTokenUsageSnapshot,
  TurnSyncState,
  SessionHistoryState,
  WorkbenchTranslateJobState,
};

export interface AgentEvent {
  type: string;
  data: any;
  workspace?: string;
  timestamp: string;
}

export type WorkspaceRuntimePhase =
  | 'idle'
  | 'connecting'
  | 'retrying'
  | 'thinking'
  | 'tool'
  | 'generating'
  | 'compacting'
  | 'subagent'
  | 'translating';

export interface WorkspaceRuntimeStatus {
  workspace: string;
  busy: boolean;
  isStreaming: boolean;
  isCompacting: boolean;
  phase: WorkspaceRuntimePhase;
  activeDirectSubagentTaskId: string | null;
  runningSubagentCount: number;
  translating: boolean;
  sessionId: string | null;
  model: string | null;
  thinkingLevel: ThinkingLevel | null;
  lastActivityAt: string | null;
  lastTerminalStatus: 'idle' | 'completed' | 'error' | 'aborted';
  lastTerminalAt: string | null;
  lastError?: string;
}

export interface WorkspacesOverview extends WorkspaceRegistry {
  runtimes: WorkspaceRuntimeStatus[];
}

export interface AgentServiceOptions {
  sessionMode?: SessionMode;
  folderPicker?: FolderPickerFn;
  filePicker?: FilePickerFn;
  probeFetch?: ProviderProbeFetch;
  localTranslatorFetch?: typeof fetch;
  ollamaSyncer?: OllamaSyncFn;
  smokeDriver?: SmokeExecutionDriver;
  liveSmokeDriverFactory?: LiveSmokeDriverFactory;
}

interface SharedAgentContext {
  host: AgentService | null;
  workspaceManager: WorkspaceManager;
  sessionMode: SessionMode;
  folderPicker: FolderPickerFn;
  smokeDriver?: SmokeExecutionDriver;
  liveSmokeDriverFactory?: LiveSmokeDriverFactory;
  configStore: GlobalConfigStore;
  modelRegistry: ModelProviderRegistry;
  sessionRepository: SessionRepository;
  projectionCache: WorkspaceProjectionCache;
  pickFolderInFlight: Promise<FolderPickResult> | null;
  runtimes: Map<string, WorkspaceAgentRuntime>;
  globalEvents: EventEmitter;
  /** Direct references to collaborator caches for introspection compatibility. */
  sessionFileMetaCache: Map<string, CachedSessionFileMeta>;
  sessionManagerCache: Map<string, CachedSessionManagerEntry>;
  workbenchStateCache: WorkbenchStateCacheView;
  isAnyBusy: () => boolean;
  isHostActiveWorkspace: (workspace: string) => boolean;
  emitGlobal: (type: string, data: any) => void;
  syncOtherRuntimesAfterGlobalAuthChange: (excludeWorkspace: string) => Promise<void>;
}

function buildWorkspaceRegistryFor(reg: WorkspaceRegistry, activeWorkspace: string): WorkspaceRegistry {
  if (workspaceKey(reg.active) === workspaceKey(activeWorkspace)) return reg;
  return {
    active: activeWorkspace,
    recent: [activeWorkspace, ...reg.recent.filter((p) => workspaceKey(p) !== workspaceKey(activeWorkspace))],
  };
}

function resolveRegisteredWorkspacePath(workspacePath: string, reg: WorkspaceRegistry): { matched: string; targetKey: string } {
  const trimmed = workspacePath.trim();
  if (!trimmed) throw new AppError('Workspace parameter cannot be empty.', 400);
  const resolved = path.resolve(trimmed);
  const targetKey = workspaceKey(resolved);
  const matched = reg.recent.find((p) => workspaceKey(p) === targetKey);
  if (!matched) throw new AppError(`Workspace is not registered: ${resolved}`, 404, 'NOT_FOUND');
  return { matched, targetKey };
}

function delegatePrototypeMethods<Host extends object, Target extends object>(
  proto: Host,
  getTarget: (self: Host) => Target,
  methods: readonly (keyof Target)[],
): void {
  for (const method of methods) {
    (proto as Record<PropertyKey, unknown>)[method] = function (this: Host, ...args: unknown[]) {
      return (getTarget(this)[method] as (...a: unknown[]) => unknown)(...args);
    };
  }
}

function defineForwardedAccessors<Host extends object>(
  proto: Host,
  getTarget: (self: Host) => Record<string, unknown>,
  specs: ReadonlyArray<readonly [key: string, writable: boolean]>,
): void {
  for (const [key, writable] of specs) {
    Object.defineProperty(proto, key, {
      configurable: true,
      enumerable: false,
      get(this: Host) {
        return getTarget(this)[key];
      },
      ...(writable
        ? {
            set(this: Host, value: unknown) {
              getTarget(this)[key] = value;
            },
          }
        : {}),
    });
  }
}

const RUNTIME_STATUS_EVENT_TYPES = new Set<string>([
  'turn_started',
  'turn_finished',
  'turn_error',
  'turn_retry',
  'compaction_start',
  'compaction_end',
  'subagent_task_updated',
  'workbench_translate_state',
  'sync_state',
  'session_changed',
  'session_reset',
  'session_ready',
  'model_changed',
  'thinking_changed',
]);

const ACTIVITY_EVENT_TYPES = new Set<string>([
  'turn_started',
  'compaction_start',
  'text_delta',
  'thinking_delta',
  'tool_start',
  'tool_end',
  'subagent_task_updated',
  'workbench_translate_state',
]);

const TURN_DELEGATED_METHODS = [
  'listSubagentTasks',
  'getSubagentTask',
  'getMainQueueState',
  'getTurnSyncState',
  'getSessionTokenUsage',
  'getSessionHistory',
  'enqueueMainTurnMessage',
  'switchMainQueueItemMode',
  'removeMainQueueItem',
  'clearMainQueue',
  'enqueueSubagentMessage',
  'switchSubagentQueueItemMode',
  'removeSubagentQueueItem',
  'clearSubagentQueue',
  'compactMainSession',
  'compactSubagent',
  'abortTurnWithResult',
  'abortTurn',
  'abortDirectSubagentTaskWithResult',
  'abortDirectSubagentTask',
  'startDirectSubagentMessage',
  'startTurn',
  'executeTurn',
] as const satisfies ReadonlyArray<keyof TurnOrchestrator>;

const WORKBENCH_DELEGATED_METHODS = [
  'getEngineeringStatus',
  'pickWorkbenchImportFolder',
  'pickWorkbenchToolFolder',
  'getWorkbenchTranslateJobState',
  'getWorkbenchState',
  'prepareWorkbenchRoster',
  'runWorkbenchExtract',
  'runWorkbenchPlan',
  'startWorkbenchBatchTranslation',
  'abortWorkbenchBatchTranslation',
  'runWorkbenchQa',
  'runWorkbenchSmoke',
  'getLiveSmokeState',
  'startLiveSmoke',
  'stopLiveSmoke',
  'setLiveSmokeMuted',
  'captureLiveSmokeFrame',
  'waitLiveSmokeFrame',
  'getLiveSmokeCapturedLedger',
  'advanceLiveSmokeDialogue',
  'runLiveSmokeBatch',
  'commitLiveSmokeReport',
  'getLatestLiveSmokeFrame',
  'sendLiveSmokeInput',
  'subscribeLiveSmokeStream',
  'disposeLiveSmoke',
] as const satisfies ReadonlyArray<keyof WorkbenchFacade>;

type DropFirstArg<F> = F extends (first: any, ...rest: infer A) => infer R ? (...args: A) => R : never;
type WithOptionalCwd<F> = F extends (cwd: string) => infer R ? (cwd?: string) => R : never;

function delegateWithFirstArg<Host extends object, Target extends object>(
  proto: Host,
  getTarget: (self: Host) => Target,
  getFirstArg: (self: Host, providedFirst?: unknown) => unknown,
  methods: readonly (keyof Target)[],
  overrideFirstArg: boolean
): void {
  for (const method of methods) {
    (proto as Record<PropertyKey, unknown>)[method] = function (this: Host, ...args: unknown[]) {
      const target = getTarget(this);
      const fn = target[method] as (...a: unknown[]) => unknown;
      const callArgs = overrideFirstArg
        ? [getFirstArg(this), ...args]
        : [args[0] === undefined ? getFirstArg(this) : args[0], ...args.slice(1)];
      return fn.apply(target, callArgs);
    };
  }
}

const CONFIG_CWD_METHODS = [
  'getEffectiveTranslatorConfig',
  'getSmokeConfigState',
  'getLatestSmokeReport',
  'getQaEnhanceConfigState',
  'getUiLocalizeConfigState',
  'getSubagentModelsConfigState',
] as const satisfies ReadonlyArray<keyof GlobalConfigStore>;

const CONFIG_CTX_METHODS = [
  'pickOllamaBinary',
  'updateSmokeConfig',
  'pickSmokeToolBinary',
  'updateQaEnhanceConfig',
  'updateUiLocalizeConfig',
  'updateSubagentModelsConfig',
  'startLocalOllama',
  'probeLocalTranslator',
] as const satisfies ReadonlyArray<keyof GlobalConfigStore>;

export interface WorkspaceAgentRuntime
  extends Pick<TurnOrchestrator, (typeof TURN_DELEGATED_METHODS)[number]>,
    Pick<WorkbenchFacade, (typeof WORKBENCH_DELEGATED_METHODS)[number]> {
  getEffectiveTranslatorConfig: WithOptionalCwd<GlobalConfigStore['getEffectiveTranslatorConfig']>;
  getSmokeConfigState: WithOptionalCwd<GlobalConfigStore['getSmokeConfigState']>;
  getLatestSmokeReport: WithOptionalCwd<GlobalConfigStore['getLatestSmokeReport']>;
  getQaEnhanceConfigState: WithOptionalCwd<GlobalConfigStore['getQaEnhanceConfigState']>;
  getUiLocalizeConfigState: WithOptionalCwd<GlobalConfigStore['getUiLocalizeConfigState']>;
  getSubagentModelsConfigState: WithOptionalCwd<GlobalConfigStore['getSubagentModelsConfigState']>;
  pickOllamaBinary: DropFirstArg<GlobalConfigStore['pickOllamaBinary']>;
  updateSmokeConfig: DropFirstArg<GlobalConfigStore['updateSmokeConfig']>;
  pickSmokeToolBinary: DropFirstArg<GlobalConfigStore['pickSmokeToolBinary']>;
  updateQaEnhanceConfig: DropFirstArg<GlobalConfigStore['updateQaEnhanceConfig']>;
  updateUiLocalizeConfig: DropFirstArg<GlobalConfigStore['updateUiLocalizeConfig']>;
  updateSubagentModelsConfig: DropFirstArg<GlobalConfigStore['updateSubagentModelsConfig']>;
  startLocalOllama: DropFirstArg<GlobalConfigStore['startLocalOllama']>;
  probeLocalTranslator: DropFirstArg<GlobalConfigStore['probeLocalTranslator']>;
  isRunningTurn: boolean;
  activeTurnSnapshot: ActiveTurnSnapshot | null;
  activeTurnRestoredDraft: RestoredDraftPayload | null;
  lastTurnError: string | undefined;
  workbenchTranslateJob: WorkbenchTranslateJobState;
  cachedProjection: TurnOrchestrator['cachedProjection'];
  cachedTokenUsage: TurnOrchestrator['cachedTokenUsage'];
}

export class WorkspaceAgentRuntime extends EventEmitter {
  private readonly shared: SharedAgentContext;
  private activeWorkspace: string;
  private smokeDriver?: SmokeExecutionDriver;
  private liveSmokeDriverFactory?: LiveSmokeDriverFactory;

  private currentSession: any = null;
  private initSessionPromise: Promise<void> | null = null;
  private ensureSessionManagerPromise: Promise<void> | null = null;
  private sessionEpoch = 0;
  private sessionManager: SessionManager | null = null;
  private hookedSessionManager: SessionManager | null = null;
  private resourceLoader: DefaultResourceLoader | null = null;
  private resourceLoaderWorkspace: string | null = null;
  private settingsManager: SettingsManager | null = null;
  private subagentManager = new SubagentManager();
  private pendingSkillReload = false;
  private preferredModelKey: string | null = null;
  private preferredThinkingLevel: ThinkingLevel | null = null;
  private sessionSwitchChain: Promise<void> = Promise.resolve();
  private cachedSkillsKey: string | null = null;
  private cachedSkillsResult: { skills: any[]; diagnostics: any[] } | null = null;
  private lastActivityAt: string | null = null;
  private lastTerminalStatus: 'idle' | 'completed' | 'error' | 'aborted' = 'idle';
  private lastTerminalAt: string | null = null;

  private readonly turnOrchestrator: TurnOrchestrator;
  private readonly workbenchFacade: WorkbenchFacade;

  constructor(workspace: string, shared: SharedAgentContext) {
    super();
    this.shared = shared;
    this.activeWorkspace = path.resolve(workspace);
    this.smokeDriver = shared.smokeDriver;
    this.liveSmokeDriverFactory = shared.liveSmokeDriverFactory;
    // Inherit global defaults as initial per-workspace selection; subsequent changes stay isolated per workspace
    this.preferredModelKey = shared.modelRegistry.defaultPreferredModelKey;
    this.preferredThinkingLevel = shared.modelRegistry.defaultPreferredThinkingLevel;

    this.turnOrchestrator = new TurnOrchestrator({
      sessionMode: shared.sessionMode,
      sessionRepository: shared.sessionRepository,
      subagentManager: this.subagentManager,
      getWorkspace: () => this.activeWorkspace,
      getCurrentSession: () => this.currentSession,
      getSessionManager: () => this.sessionManager,
      getPendingSkillReload: () => this.pendingSkillReload,
      clearPendingSkillReload: () => {
        this.pendingSkillReload = false;
      },
      ensureSessionManager: () => this.ensureSessionManager(),
      initSession: () => this.initSession(),
      resolveDisplayModel: () => this.resolveDisplayModel(),
      isWorkspaceBusy: () => this.isBusy(),
      isWorkbenchTranslating: () =>
        this.workbenchFacade.isTranslating() && this.workbenchFacade.hasActiveTranslateAbortController(),
      abortWorkbenchBatchTranslation: () => {
        this.workbenchFacade.abortWorkbenchBatchTranslation();
      },
      isSameModelRef: (model, modelRef) => this.shared.modelRegistry.isSameModelRef(model, modelRef),
      selectModelInternal: (modelRef) =>
        this.shared.modelRegistry.selectModelInternal(this.createModelContext(), modelRef),
      syncMainCompactionSettings: () => this.syncMainCompactionSettings(),
      resolveConfiguredModelById: (spec) => this.resolveConfiguredModelById(spec),
      resolveSubagentExecutionConfig: (roleName, cwd) => this.resolveSubagentExecutionConfig(roleName, cwd),
      getTranslatorMode: () => this.getEffectiveTranslatorConfig().mode,
      getQaEnhanceEffective: () => this.getQaEnhanceConfigState(this.activeWorkspace).effective,
      getAllKnownSecrets: () => this.getAllKnownSecrets(),
      invalidateWorkspaceCaches: (ws) => this.invalidateEngineeringStatusCache(ws),
      listWorkspaceSessions: () => this.listWorkspaceSessions(),
      emitEvent: (type, data) => this.emitEvent(type, data),
    });

    this.workbenchFacade = new WorkbenchFacade({
      sessionMode: shared.sessionMode,
      configStore: shared.configStore,
      projectionCache: shared.projectionCache,
      subagentManager: this.subagentManager,
      folderPicker: shared.folderPicker,
      getPickFolderInFlight: () => this.shared.pickFolderInFlight,
      setPickFolderInFlight: (pending) => {
        this.shared.pickFolderInFlight = pending;
      },
      getWorkspace: () => this.activeWorkspace,
      getGlobalConfigDir: () => this.resolveGlobalConfigDir(),
      getCurrentSession: () => this.currentSession,
      getSessionId: () => this.sessionManager?.getSessionId?.() ?? null,
      getSmokeDriver: () => this.smokeDriver,
      getLiveSmokeDriverFactory: () => this.liveSmokeDriverFactory,
      isBusy: () => this.isBusy(),
      listEngineSkills: () => this.listEngineSkills(),
      getChatFormsState: () => this.getChatFormsState(),
      resolveConfiguredModelById: (spec) => this.resolveConfiguredModelById(spec),
      resolveSmokeVisionFallbackModel: () => this.resolveSmokeVisionFallbackModel(),
      getAllKnownSecrets: () => this.getAllKnownSecrets(),
      recordSessionUsage: (kind, provider, model, usage, options) =>
        this.recordSessionUsage(kind, provider, model, usage, options),
      recordLocalTranslatorUsage: (delta, sessionId) => this.recordLocalTranslatorUsage(delta, sessionId),
      ensureLocalTranslatorEndpointReady: (cfg) => this.ensureLocalTranslatorEndpointReady(cfg),
      emitEvent: (type, data) => this.emitEvent(type, data),
    });
  }

  private workspaceKey(workspace: string): string {
    return workspaceKey(workspace);
  }

  private sessionCacheKey(filePath: string): string {
    return sessionCacheKey(filePath);
  }

  private findSessionFileByIdFast(
    workspacePath: string,
    sessionId: string,
    sessionDir: string
  ): string | undefined {
    return this.shared.sessionRepository.findSessionFileByIdFast(workspacePath, sessionId, sessionDir);
  }

  private resolveGlobalConfigDir(): string {
    return resolvePapercupConfigDir();
  }

  private resolveSessionDir(workspace: string): string {
    return this.shared.sessionRepository.resolveSessionDir(workspace);
  }

  private isManagerInUseElsewhere(manager: SessionManager): boolean {
    for (const rt of this.shared.runtimes.values()) {
      if (rt !== this && rt.sessionManager === manager) {
        return true;
      }
    }
    return false;
  }

  private createConfigEmitContext(onTranslatorUpdatedTokenUsage?: () => void): ConfigEmitContext {
    return {
      workspace: this.activeWorkspace,
      isBusy: () => this.isBusy(),
      emitLocal: (type, data) => this.emitEvent(type, data),
      invalidateCaches: (workspace, clearAll) => this.invalidateEngineeringStatusCache(workspace, clearAll),
      ...(onTranslatorUpdatedTokenUsage ? { onTranslatorUpdatedTokenUsage } : {}),
    };
  }

  private createModelContext(): WorkspaceModelContext {
    return {
      workspace: this.activeWorkspace,
      isBusy: () => this.isBusy(),
      isAnyBusy: () => this.shared.isAnyBusy(),
      initSession: () => this.initSession(),
      getCurrentSession: () => this.currentSession,
      getPreferredModelKey: () => this.preferredModelKey,
      setPreferredModelKey: (key) => {
        this.preferredModelKey = key;
      },
      getPreferredThinkingLevel: () => this.preferredThinkingLevel,
      setPreferredThinkingLevel: (level) => {
        this.preferredThinkingLevel = level;
      },
      syncMainCompactionSettings: () => this.syncMainCompactionSettings(),
      emitLocal: (type, data) => this.emitEvent(type, data),
      emitGlobal: (type, data) => this.shared.emitGlobal(type, data),
      emitTokenUsage: () => this.emitEvent('token_usage', this.getSessionTokenUsage()),
      syncOtherRuntimesAfterGlobalAuthChange: (excludeWorkspace) =>
        this.shared.syncOtherRuntimesAfterGlobalAuthChange(excludeWorkspace),
    };
  }

  disposeCurrentSessionState(clearManager: boolean, clearResources = false): void {
    this.sessionEpoch += 1;
    this.initSessionPromise = null;
    this.ensureSessionManagerPromise = null;
    this.turnOrchestrator.resetForDispose(clearManager);

    const dropResources =
      clearResources ||
      (this.resourceLoaderWorkspace !== null &&
        this.resourceLoaderWorkspace !== workspaceKey(this.activeWorkspace));
    if (dropResources) {
      this.settingsManager = null;
      this.resourceLoader = null;
      this.resourceLoaderWorkspace = null;
    }
    if (this.currentSession) {
      try {
        this.currentSession.clearQueue?.();
      } catch {
        // Ignore queue cleanup error on dispose
      }
      try {
        this.currentSession.dispose?.();
      } catch (e) {
        console.warn('Error disposing previous session:', e);
      }
      this.currentSession = null;
      this.pendingSkillReload = false;
    }
    if (clearManager) {
      if (this.shared.sessionMode === 'persist' && this.sessionManager) {
        this.shared.sessionRepository.cacheOpenSessionManager(this.sessionManager);
      }
      this.subagentManager.disposeResumableSessions(this.activeWorkspace);
      this.sessionManager = null;
      this.hookedSessionManager = null;
    }
  }

  isBusy(): boolean {
    return this.turnOrchestrator.isBusy() || this.workbenchFacade.isTranslating();
  }

  getRuntimeStatus(): WorkspaceRuntimeStatus {
    const sessionId = this.sessionManager?.getSessionId?.() ?? null;
    const subagentTasks = this.listSubagentTasks(sessionId, SUBAGENT_TASKS_HISTORY_LIMIT);
    const runningSubagentCount = subagentTasks.filter((t) => t.status === 'running').length;
    const translating = this.workbenchFacade.isTranslating();
    const busy = this.isBusy();
    const snap = this.turnOrchestrator.activeTurnSnapshot;

    let phase: WorkspaceRuntimePhase = 'idle';
    if (this.turnOrchestrator.isCompacting) {
      phase = 'compacting';
    } else if (this.turnOrchestrator.isRunningTurn) {
      phase =
        snap?.phase ??
        (snap?.isThinking ? 'thinking' : snap?.response ? 'generating' : 'connecting');
    } else if (this.turnOrchestrator.activeDirectSubagentTaskId || runningSubagentCount > 0) {
      phase = 'subagent';
    } else if (translating) {
      phase = 'translating';
    } else if (busy) {
      phase = 'connecting';
    }

    const activeModel = this.currentSession?.model
      ? `${this.currentSession.model.provider}/${this.currentSession.model.id}`
      : this.preferredModelKey;
    const thinkingLevel =
      (this.currentSession?.thinkingLevel as ThinkingLevel | undefined) ??
      this.preferredThinkingLevel ??
      null;

    return {
      workspace: this.activeWorkspace,
      busy,
      isStreaming: this.turnOrchestrator.isRunningTurn,
      isCompacting: this.turnOrchestrator.isCompacting,
      phase,
      activeDirectSubagentTaskId: this.turnOrchestrator.activeDirectSubagentTaskId,
      runningSubagentCount,
      translating,
      sessionId,
      model: activeModel,
      thinkingLevel,
      lastActivityAt: this.lastActivityAt,
      lastTerminalStatus: this.lastTerminalStatus,
      lastTerminalAt: this.lastTerminalAt,
      ...(this.turnOrchestrator.lastTurnError ? { lastError: this.turnOrchestrator.lastTurnError } : {}),
    };
  }

  private collectSkillPaths(): string[] {
    const globalConfigDir = this.resolveGlobalConfigDir();
    const skillDirs = collectDeduplicatedSkillDirs(this.activeWorkspace, { homeDir: globalConfigDir });
    const builtinSkillDirs = [
      resolveBuiltinReverserSkillDir(),
      resolveBuiltinOssToolboxSkillDir(),
      resolveBuiltinUiLocalizeSkillDir(),
    ];
    for (const builtinSkillDir of builtinSkillDirs) {
      if (builtinSkillDir) {
        const canonicalBuiltin = realpathSafe(builtinSkillDir);
        if (!skillDirs.some((dir) => realpathSafe(dir) === canonicalBuiltin)) {
          skillDirs.push(canonicalBuiltin);
        }
      }
    }
    return skillDirs;
  }

  private invalidateEngineeringStatusCache(workspace?: string, clearAll = false): void {
    this.workbenchFacade.invalidateCache(workspace, clearAll);
  }

  private runSessionSwitch<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionSwitchChain;
    let release!: () => void;
    this.sessionSwitchChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(fn, fn).finally(() => {
      release();
    });
  }

  private async refreshLoadedSkills(): Promise<void> {
    this.cachedSkillsKey = null;
    this.cachedSkillsResult = null;
    if (!this.resourceLoader) {
      return;
    }
    await this.resourceLoader.reload();
    this.pendingSkillReload = true;
    this.invalidateEngineeringStatusCache();
    const skills = this.resourceLoader.getSkills?.().skills?.map((s: any) => s.name) ?? [];
    this.emitEvent('skills_updated', { skills });
  }

  private listEngineSkills(): string[] {
    const names = new Set<string>();
    for (const skillDir of this.collectSkillPaths()) {
      const name = path.basename(skillDir);
      if (name.startsWith('engine-')) {
        names.add(name);
      }
    }
    return Array.from(names).sort();
  }

  private hasWorkspaceLegacySkills(): boolean {
    const skillsDir = path.join(this.activeWorkspace, '.papercup', 'skills');
    try {
      const stat = fs.lstatSync(skillsDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
      return fs.readdirSync(skillsDir, { withFileTypes: true }).some(
        (ent) => !ent.name.startsWith('.') && ent.isDirectory() && !isSymlinkPath(path.join(skillsDir, ent.name))
      );
    } catch {
      return false;
    }
  }

  bootstrapSharedCustomModelsFromPersistedAuth(): void {
    this.shared.modelRegistry.bootstrapCustomModelsFromPersistedAuth();
  }

  async syncModelAfterGlobalAuthChange(): Promise<void> {
    return this.shared.modelRegistry.syncSessionAfterGlobalAuthChange(this.createModelContext());
  }

  private *getAllKnownSecrets(): Iterable<string> {
    yield* this.shared.modelRegistry.getKnownSecrets();
    if (this.shared.configStore.translatorConfig.apiKey.trim()) {
      yield this.shared.configStore.translatorConfig.apiKey.trim();
    }
  }

  // ---- Global Configuration Delegation (GlobalConfigStore) ----

  getTranslatorConfigState(): TranslatorConfigState {
    return this.shared.configStore.getTranslatorConfigState(this.activeWorkspace);
  }

  async getLocalOllamaStatus(options?: {
    baseUrl?: string;
    ollamaPath?: string;
  }): Promise<OllamaStatusResult> {
    return this.shared.configStore.getLocalOllamaStatus(this.activeWorkspace, options);
  }

  async updateTranslatorConfig(
    patch: TranslatorConfigUpdateInput
  ): Promise<TranslatorConfigUpdateResult> {
    return this.shared.configStore.updateTranslatorConfig(
      this.createConfigEmitContext(() => {
        this.emitEvent('token_usage', this.getSessionTokenUsage());
      }),
      patch
    );
  }

  private async ensureLocalTranslatorEndpointReady(cfg: LocalTranslatorConfig): Promise<void> {
    return this.shared.configStore.ensureLocalTranslatorEndpointReady(this.createConfigEmitContext(), cfg);
  }

  // ---- Session Repository & History Delegation ----

  async listSessionsForWorkspace(workspacePath: string): Promise<SessionSummary[]> {
    return this.shared.sessionRepository.listSessionsForWorkspace(workspacePath);
  }

  async listWorkspaceSessions(): Promise<SessionSummary[]> {
    return this.shared.sessionRepository.listWorkspaceSessions(this.activeWorkspace, this.sessionManager);
  }

  private recordSessionUsage(
    kind: string,
    provider: string,
    model: string,
    usage: Usage,
    options?: { sessionId?: string | null; note?: string }
  ): void {
    this.turnOrchestrator.recordSessionUsage(kind, provider, model, usage, options);
  }

  private recordLocalTranslatorUsage(delta: LocalUsageDelta, sessionId?: string | null): void {
    this.turnOrchestrator.recordLocalTranslatorUsage(delta, sessionId);
  }

  getChatFormsState(): { forms: ChatFormRecord[]; roster: CharacterRosterStore | null } {
    return {
      forms: listChatForms(this.activeWorkspace),
      roster: readCharacterRoster(this.activeWorkspace),
    };
  }

  async submitCharacterForm(
    formId: string,
    payload: {
      items: CharacterConfirmationSubmissionItem[];
      dismissedNames?: string[];
      autoContinue?: boolean;
      model?: string;
    }
  ): Promise<{
    form: ChatFormRecord;
    roster: CharacterRosterStore;
    editedCount: number;
    glossaryEntriesAdded: number;
    startedTurn: boolean;
    queuedTurn?: boolean;
    replacedQueuedItem?: boolean;
    deferredReason?: string;
    userPrompt?: string;
  }> {
    const autoContinue = payload.autoContinue !== false;

    const res = submitCharacterConfirmationForm(this.activeWorkspace, formId, {
      items: payload.items,
      dismissedNames: payload.dismissedNames,
    });

    this.invalidateEngineeringStatusCache();
    this.emitEvent('chat_form_updated', res.form);
    this.emitEvent('batch_progress', {
      type: 'plan',
      summary: `已锁定 ${res.roster.characters.length} 位角色译名`,
      timestamp: new Date().toISOString(),
    });

    let startedTurn = false;
    let queuedTurn = false;
    let replacedQueuedItem = false;
    let deferredReason: string | undefined;
    let userPrompt: string | undefined;
    const formQueueTag = `chat_form:${res.form.formId}`;

    if (autoContinue) {
      userPrompt = buildCharacterFormConfirmationMessage(res.form, res.editedItems);
      if (!this.isBusy()) {
        await this.startTurn(userPrompt, { model: payload.model });
        startedTurn = true;
      } else if (this.turnOrchestrator.isMainTurnRunning()) {
        const queued = await this.turnOrchestrator.upsertTaggedMainTurnMessage(
          formQueueTag,
          userPrompt,
          'followUp',
          { insertIfMissing: true }
        );
        if (queued.item) {
          queuedTurn = true;
          replacedQueuedItem = queued.replaced;
        } else if (!this.isBusy()) {
          // 极端竞态：主对话恰好在入队瞬间自然结束，直接启动下一轮
          await this.startTurn(userPrompt, { model: payload.model });
          startedTurn = true;
        } else {
          deferredReason = '当前任务状态已切换，译名已保存锁定，待当前任务结束后可继续翻译。';
        }
      } else if (this.turnOrchestrator.isCompacting) {
        deferredReason = '当前正在压缩上下文，已保存并锁定译名，压缩完成后可继续翻译。';
      } else if (this.turnOrchestrator.activeDirectSubagentTaskId) {
        deferredReason = '当前正在进行子代理直接对话，已保存并锁定译名，结束后可继续翻译。';
      } else {
        deferredReason = '当前有后台任务正在运行，已保存并锁定译名，完成后可继续翻译。';
      }
    } else if (this.turnOrchestrator.isMainTurnRunning()) {
      // 用户在流式期二次编辑已锁定表单时，若队列里仍有同表单待发送确认消息，同步刷新为最新译名
      const refreshedPrompt = buildCharacterFormConfirmationMessage(res.form, res.editedItems);
      const refreshed = await this.turnOrchestrator.upsertTaggedMainTurnMessage(
        formQueueTag,
        refreshedPrompt,
        'followUp',
        { insertIfMissing: false }
      );
      if (refreshed.item) {
        queuedTurn = true;
        replacedQueuedItem = refreshed.replaced;
        userPrompt = refreshedPrompt;
      }
    }

    return {
      form: res.form,
      roster: res.roster,
      editedCount: res.editedItems.length,
      glossaryEntriesAdded: res.glossaryEntriesAdded,
      startedTurn,
      ...(queuedTurn ? { queuedTurn: true } : {}),
      ...(replacedQueuedItem ? { replacedQueuedItem: true } : {}),
      ...(deferredReason ? { deferredReason } : {}),
      ...(userPrompt ? { userPrompt } : {}),
    };
  }

  cancelWorkspaceChatForm(formId: string): ChatFormRecord {
    const updated = cancelChatForm(this.activeWorkspace, formId);
    this.invalidateEngineeringStatusCache();
    this.emitEvent('chat_form_updated', updated);
    return updated;
  }

  async createNewSession(): Promise<SessionHistoryState> {
    return this.runSessionSwitch(async () => {
      if (this.isBusy()) {
        throw new AppError('Cannot start a new session while a turn is in progress.', 409);
      }
      this.disposeCurrentSessionState(true);
      this.sessionManager = this.shared.sessionRepository.createFreshSessionManager(this.activeWorkspace);
      await this.ensureSessionManager();
      const state = await this.getSessionHistory();
      this.emitEvent('session_changed', state);
      this.emitEvent('session_reset', { workspace: this.activeWorkspace, sessionId: state.sessionId });
      return state;
    });
  }

  async resetSession(): Promise<SessionHistoryState> {
    return this.createNewSession();
  }

  private resolveSessionTarget(
    workspacePath: string,
    targetId: string
  ): { memoryRecord?: MemorySessionRecord; persistFile?: string; persistDir: string } {
    const repo = this.shared.sessionRepository;
    if (this.shared.sessionMode === 'memory') {
      const memoryRecord = repo.getWorkspaceMemoryMap(workspacePath).get(targetId);
      if (!memoryRecord) throw new AppError(`Session not found: ${targetId}`, 404, 'NOT_FOUND');
      return { memoryRecord, persistDir: '' };
    }
    const persistDir = repo.resolveSessionDir(workspacePath);
    const persistFile = repo.findSessionFileByIdFast(workspacePath, targetId, persistDir);
    if (!persistFile) throw new AppError(`Session not found: ${targetId}`, 404, 'NOT_FOUND');
    return { persistFile, persistDir };
  }

  private activateResolvedSession(target: {
    memoryRecord?: MemorySessionRecord;
    persistFile?: string;
    persistDir: string;
  }): void {
    const repo = this.shared.sessionRepository;
    if (this.shared.sessionMode === 'memory' && target.memoryRecord) {
      target.memoryRecord.updatedAtMs = Date.now();
      target.memoryRecord.seq = ++repo.memorySeq;
      this.sessionManager = target.memoryRecord.manager;
    } else if (target.persistFile) {
      repo.bumpSessionFileMtime(target.persistFile, target.persistDir);
      this.sessionManager = repo.openSessionManagerCached(
        target.persistFile,
        target.persistDir,
        this.activeWorkspace,
        (mgr) => this.isManagerInUseElsewhere(mgr)
      );
    }
  }

  async selectSession(sessionId: string): Promise<SessionHistoryState> {
    return this.runSessionSwitch(async () => {
      if (this.isBusy()) {
        throw new AppError('Cannot switch session while a turn is in progress.', 409);
      }
      const targetId = sessionId.trim();
      if (!targetId) {
        throw new AppError('Session identifier cannot be empty.', 400);
      }
      if (this.sessionManager?.getSessionId?.() === targetId) {
        return this.getSessionHistory();
      }
      const target = this.resolveSessionTarget(this.activeWorkspace, targetId);
      this.disposeCurrentSessionState(true);
      this.activateResolvedSession(target);
      await this.ensureSessionManager();
      const state = await this.getSessionHistory();
      this.emitEvent('session_changed', state);
      return state;
    });
  }

  async deleteSession(sessionId: string): Promise<SessionHistoryState> {
    return this.runSessionSwitch(async () => {
      if (this.isBusy()) {
        throw new AppError('Cannot delete session while a turn is in progress.', 409);
      }
      const targetId = sessionId.trim();
      if (!targetId) {
        throw new AppError('Session identifier cannot be empty.', 400);
      }

      const isActive = this.sessionManager?.getSessionId?.() === targetId;
      this.shared.sessionRepository.deleteSessionFile(this.activeWorkspace, targetId);
      if (isActive) {
        this.disposeCurrentSessionState(true);
      }

      await this.ensureSessionManager();
      const state = await this.getSessionHistory();
      this.emitEvent('session_changed', state);
      return state;
    });
  }

  // ---- Workspace Management ----

  getWorkspace(): string {
    return this.activeWorkspace;
  }

  getWorkspaces(): WorkspaceRegistry {
    return buildWorkspaceRegistryFor(this.shared.workspaceManager.getRegistry(), this.activeWorkspace);
  }

  async pickWorkspaceFolder(initialDir?: string): Promise<FolderPickResult> {
    return this.workbenchFacade.pickFolder(initialDir?.trim() || this.activeWorkspace);
  }

  async listRegisteredWorkspaceSessions(
    workspacePath: string
  ): Promise<{ workspace: string; sessions: SessionSummary[] }> {
    const { matched, targetKey } = resolveRegisteredWorkspacePath(workspacePath, this.getWorkspaces());
    const sessions =
      targetKey === workspaceKey(this.activeWorkspace)
        ? await this.listWorkspaceSessions()
        : await this.listSessionsForWorkspace(matched);
    return { workspace: matched, sessions };
  }

  async openWorkspaceSession(
    workspacePath: string,
    sessionId: string
  ): Promise<{ workspaces: WorkspaceRegistry; session: SessionHistoryState }> {
    if (this.isBusy()) {
      throw new AppError('Cannot switch workspace or session while a turn is in progress.', 409);
    }
    const trimmedWs = workspacePath.trim();
    const targetId = sessionId.trim();
    if (!trimmedWs) {
      throw new AppError('Workspace parameter cannot be empty.', 400);
    }
    if (!targetId) {
      throw new AppError('Session identifier cannot be empty.', 400);
    }

    const resolvedWs = path.resolve(trimmedWs);
    if (!fs.existsSync(resolvedWs) || !fs.statSync(resolvedWs).isDirectory()) {
      throw new AppError(`Directory does not exist: ${resolvedWs}`, 404, 'NOT_FOUND');
    }

    const targetKey = workspaceKey(resolvedWs);
    const sameWorkspace = targetKey === workspaceKey(this.activeWorkspace);
    if (sameWorkspace && this.sessionManager?.getSessionId?.() === targetId) {
      return {
        workspaces: this.getWorkspaces(),
        session: await this.getSessionHistory(),
      };
    }

    const target = this.resolveSessionTarget(resolvedWs, targetId);
    if (!sameWorkspace) {
      const switched = this.shared.workspaceManager.switchWorkspace(resolvedWs);
      this.activeWorkspace = switched;
      this.cachedSkillsKey = null;
      this.cachedSkillsResult = null;
      this.invalidateEngineeringStatusCache();
      this.disposeCurrentSessionState(true);
      this.emitEvent('workspace_changed', { workspace: this.activeWorkspace });
    } else {
      this.disposeCurrentSessionState(true);
    }
    this.activateResolvedSession(target);

    await this.ensureSessionManager();
    const state = await this.getSessionHistory();
    this.emitEvent('session_changed', state);
    return {
      workspaces: this.getWorkspaces(),
      session: state,
    };
  }

  setWorkspace(newPath: string): string {
    if (this.isBusy()) {
      throw new AppError('Cannot switch workspace while a turn is in progress.', 409);
    }
    const switched = this.shared.workspaceManager.switchWorkspace(newPath);
    this.activeWorkspace = switched;
    this.invalidateEngineeringStatusCache();
    this.disposeCurrentSessionState(true);
    this.emitEvent('workspace_changed', { workspace: this.activeWorkspace });
    return this.activeWorkspace;
  }

  removeWorkspace(targetPath: string): WorkspaceRegistry {
    if (this.isBusy()) {
      throw new AppError('Cannot remove workspace while a turn is in progress.', 409);
    }
    this.shared.workspaceManager.removeWorkspace(targetPath);
    const reg = this.shared.workspaceManager.getRegistry();
    if (workspaceKey(reg.active) !== workspaceKey(this.activeWorkspace)) {
      this.setWorkspace(reg.active);
    }
    return reg;
  }

  // ---- Model & Provider Delegation (ModelProviderRegistry) ----

  private getAvailableModels(runtime: any): any[] {
    return this.shared.modelRegistry.getAvailableModels(runtime);
  }

  private resolveSmokeVisionFallbackModel(): any {
    const configured = this.getSmokeConfigState(this.activeWorkspace).effective.visionModel;
    return this.shared.modelRegistry.resolveSmokeVisionFallbackModel(this.currentSession, configured);
  }

  private resolveConfiguredModelById(spec: string): any {
    return this.shared.modelRegistry.resolveConfiguredModelById(this.currentSession, spec);
  }

  private resolveQaEnhanceModel(requireEnabled = false): any {
    const effective = this.getQaEnhanceConfigState(this.activeWorkspace).effective;
    return this.shared.modelRegistry.resolveQaEnhanceModel(
      this.currentSession,
      effective,
      requireEnabled
    );
  }

  private resolveSubagentExecutionConfig(
    roleName: string,
    cwd = this.activeWorkspace
  ): { model: any; thinkingLevel?: ThinkingLevel } {
    return this.shared.modelRegistry.resolveSubagentExecutionConfig({
      roleName,
      currentSession: this.currentSession,
      profile: this.subagentManager.getProfile(roleName),
      subagentEffective: this.getSubagentModelsConfigState(cwd).effective,
      qaEnhanceEffective: this.getQaEnhanceConfigState(this.activeWorkspace).effective,
    });
  }

  private resolveDisplayModel(): any {
    if (this.currentSession?.model) return this.currentSession.model;
    const runtime = this.shared.modelRegistry.sharedModelRuntime;
    if (!runtime) return undefined;
    return this.shared.modelRegistry.resolveLazyDisplayModel(
      runtime,
      this.preferredModelKey,
      this.sessionManager
    );
  }

  private async ensureSharedModelRuntimeReady(): Promise<any> {
    const runtime = await this.shared.modelRegistry.getOrCreateModelRuntime();
    await this.shared.modelRegistry.syncRuntimeApiKeysToRuntime(runtime);
    return runtime;
  }

  async getModelsState(): Promise<ModelsState> {
    if (this.currentSession) {
      return this.shared.modelRegistry.buildModelsState(this.currentSession, this.preferredThinkingLevel);
    }
    const [, runtime] = await Promise.all([
      this.ensureSessionManager(),
      this.ensureSharedModelRuntimeReady(),
    ]);
    const activeModel = this.shared.modelRegistry.resolveLazyDisplayModel(
      runtime,
      this.preferredModelKey,
      this.sessionManager
    );
    return this.shared.modelRegistry.buildModelsState(null, this.preferredThinkingLevel, {
      runtime,
      activeModel,
    });
  }

  async setThinkingLevel(level: string): Promise<ModelsState> {
    return this.shared.modelRegistry.setThinkingLevel(this.createModelContext(), level);
  }

  async detectApiKeyProvider(apiKey: string): Promise<ApiKeyDetectPreview> {
    return this.shared.modelRegistry.detectApiKeyProvider(apiKey);
  }

  async setProviderApiKey(
    providerId: string,
    apiKey: string,
    customModelId?: string,
    options?: { useStored?: boolean; baseUrl?: string; clear?: boolean }
  ): Promise<ApiKeyUpdateResult> {
    return this.shared.modelRegistry.setProviderApiKey(
      this.createModelContext(),
      providerId,
      apiKey,
      customModelId,
      options
    );
  }

  isCurrentModel(modelRef: string): boolean {
    return this.shared.modelRegistry.isCurrentModel(this.resolveDisplayModel(), modelRef);
  }

  async warmProviderApi(apiName?: string): Promise<void> {
    return this.shared.modelRegistry.warmProviderApi(apiName);
  }

  async warmup(): Promise<void> {
    const tasks: Array<Promise<unknown>> = [
      this.initSession().then(() => this.warmProviderApi(this.currentSession?.model?.api)),
      this.warmProviderApi('openai-completions'),
    ];
    const effective = this.getEffectiveTranslatorConfig();
    if (
      (this.shared.sessionMode === 'persist' || Boolean(this.shared.configStore.getOllamaSyncer())) &&
      effective.mode === 'local_mt' &&
      isLocalOllamaCandidate(effective.baseUrl)
    ) {
      tasks.push(
        this.shared.configStore
          .runOllamaSyncManaged(this.createConfigEmitContext(), {
            baseUrl: effective.baseUrl,
            concurrency: effective.concurrency,
            ollamaPath: effective.ollamaPath,
            forceRestart: false,
          })
          .catch(() => undefined)
      );
    }
    await Promise.allSettled(tasks);
  }

  async selectModel(modelRef: string): Promise<ModelsState> {
    if (this.isBusy()) {
      throw new AppError('Cannot switch model while a turn is in progress.', 409);
    }
    return this.shared.modelRegistry.selectModelInternal(this.createModelContext(), modelRef);
  }

  private syncMainCompactionSettings(): void {
    if (!this.settingsManager) return;
    applyCompactionSettingsForModel(this.settingsManager, this.currentSession?.model, 'main');
  }

  // ---- Session Initialization ----

  private installSessionManagerHooks(sm: SessionManager | null): void {
    if (!sm || this.hookedSessionManager === sm) return;
    this.hookedSessionManager = sm;
    this.shared.sessionRepository.installSessionRedaction(sm, {
      getKnownSecrets: () => this.getAllKnownSecrets(),
      isCurrentManager: (mgr) => this.sessionManager === mgr,
      onTokenUsageChanged: () => this.emitEvent('token_usage', this.getSessionTokenUsage()),
    });
    this.turnOrchestrator.resetUsageStartIfIdle(sm.getEntries().length);
  }

  async ensureSessionManager(): Promise<SessionManager | null> {
    while (!this.sessionManager || this.ensureSessionManagerPromise) {
      if (this.ensureSessionManagerPromise) {
        await this.ensureSessionManagerPromise;
        continue;
      }
      const epoch = this.sessionEpoch;
      const isStale = (): boolean => epoch !== this.sessionEpoch;
      let pending!: Promise<void>;
      pending = (async () => {
        const runtimeWarmPromise = this.shared.modelRegistry.sharedModelRuntime
          ? Promise.resolve()
          : this.ensureSharedModelRuntimeReady().catch(() => undefined);
        if (!this.sessionManager) {
          const [opened] = await Promise.all([
            this.shared.sessionRepository.openOrResumeSessionManager(
              this.activeWorkspace,
              (mgr) => this.isManagerInUseElsewhere(mgr),
              isStale
            ),
            runtimeWarmPromise,
          ]);
          if (isStale() || !opened) return;
          this.sessionManager = opened;
        } else {
          await runtimeWarmPromise;
        }
        this.installSessionManagerHooks(this.sessionManager);
      })().finally(() => {
        if (this.ensureSessionManagerPromise === pending) {
          this.ensureSessionManagerPromise = null;
        }
      });
      this.ensureSessionManagerPromise = pending;
      await pending;
      if (isStale()) return null;
    }
    if (!this.shared.modelRegistry.sharedModelRuntime) {
      await this.ensureSharedModelRuntimeReady().catch(() => undefined);
    }
    this.installSessionManagerHooks(this.sessionManager);
    return this.sessionManager;
  }

  async initSession(): Promise<void> {
    while (!this.currentSession || this.initSessionPromise) {
      if (this.initSessionPromise) {
        await this.initSessionPromise;
        continue;
      }
      const epoch = this.sessionEpoch;
      let pending!: Promise<void>;
      pending = this.performInitSession(epoch).finally(() => {
        if (this.initSessionPromise === pending) {
          this.initSessionPromise = null;
        }
      });
      this.initSessionPromise = pending;
      await pending;
    }
  }

  private async performInitSession(epoch: number): Promise<void> {
    const isStale = (): boolean => epoch !== this.sessionEpoch;
    let session: any = null;
    let subscribed = false;

    const cleanupSession = (target: any) => {
      if (!target) return;
      try {
        target.dispose?.();
      } catch {
        // Ignore stale or partial session cleanup errors
      }
      if (this.currentSession === target) {
        this.currentSession = null;
      }
    };

    try {
      const emitSubagentActivity = (role: string, delta: string, callId?: string) => {
        this.turnOrchestrator.recordSubagentLiveDelta(role, delta, callId);
      };
      const handleSubagentTaskUpdated = (summary: SubagentTaskSummary) => {
        this.turnOrchestrator.attachSubagentTaskToActiveTool(summary);
      };

      this.subagentManager.setOnTaskUpdated(handleSubagentTaskUpdated);
      this.subagentManager.setOnStreamDelta((ev: SubagentStreamDeltaEvent) => {
        this.emitEvent('subagent_stream_delta', ev);
      });
      this.subagentManager.setOnQueueUpdated((ev: SubagentQueueUpdatedEvent) => {
        this.emitEvent('subagent_queue_updated', ev);
      });
      this.subagentManager.setOnQueueRestored((ev: SubagentQueueRestoredEvent) => {
        this.emitEvent('subagent_queue_restored', ev);
      });
      this.subagentManager.setOnUsage((ev) => {
        this.recordSessionUsage(ev.usageKind, ev.provider, ev.model, ev.usage, {
          sessionId: ev.sessionId,
        });
      });

      let boundSessionId: string | null = this.sessionManager?.getSessionId?.() ?? null;
      const includeLegacyTools =
        process.env.PAPERCUP_LEGACY_TOOLS === '1' || this.hasWorkspaceLegacySkills();
      const vnTools = createVnTools(() => this.activeWorkspace, {
        includeLegacyTools,
        onSkillChanged: () => this.refreshLoadedSkills(),
        getTurnSignal: () => this.turnOrchestrator.activeTurnAbortController?.signal,
        getKnownSecrets: () => this.getAllKnownSecrets(),
        getHomeDir: () => this.resolveGlobalConfigDir(),
        subagentManager: this.subagentManager,
        getModel: () => this.currentSession?.model,
        getModelRuntime: () => this.currentSession?.modelRuntime,
        resolveModelById: (spec) => this.resolveConfiguredModelById(spec),
        getSubagentModelsConfig: (cwd) =>
          this.getSubagentModelsConfigState(cwd ?? this.activeWorkspace).effective,
        getVisionFallbackModel: () => this.resolveSmokeVisionFallbackModel(),
        getQaEnhanceModel: (requireEnabled) => this.resolveQaEnhanceModel(Boolean(requireEnabled)),
        getSessionId: () => boundSessionId ?? (this.sessionManager?.getSessionId?.() ?? null),
        shouldRecordDiagnostics: () => this.shared.sessionMode === 'persist',
        onSubagentActivity: emitSubagentActivity,
        onBatchProgress: (progress) => {
          this.invalidateEngineeringStatusCache();
          this.emitEvent('batch_progress', progress);
        },
        onTaskUpdated: handleSubagentTaskUpdated,
        getTranslatorConfig: () => this.getEffectiveTranslatorConfig(),
        getPublicTranslatorConfig: () => toPublicTranslatorConfig(this.getEffectiveTranslatorConfig()),
        localTranslatorFetch: this.shared.configStore.getLocalTranslatorFetch(),
        ensureLocalEndpointReady: (cfg) => this.ensureLocalTranslatorEndpointReady(cfg),
        onLocalUsage: (delta) => {
          if (epoch !== this.sessionEpoch) return;
          this.recordLocalTranslatorUsage(delta, boundSessionId);
        },
        smokeDriver: this.smokeDriver,
        liveSmoke: {
          getState: () => this.getLiveSmokeState(),
          getLatestFrame: () => this.getLatestLiveSmokeFrame(),
          getCapturedLedger: () => this.getLiveSmokeCapturedLedger(),
          start: (opts) => this.startLiveSmoke(opts),
          stop: () => this.stopLiveSmoke(),
          setMuted: (muted) => this.setLiveSmokeMuted(muted),
          captureFrame: (opts) => this.captureLiveSmokeFrame(opts),
          waitForFrame: (opts) => this.waitLiveSmokeFrame(opts),
          sendInput: (action) => this.sendLiveSmokeInput(action),
          advanceDialogue: (opts) => this.advanceLiveSmokeDialogue(opts),
          runBatch: (steps, opts) => this.runLiveSmokeBatch(steps, opts),
          commitReport: async (opts) => {
            const committed = await this.commitLiveSmokeReport(opts);
            this.invalidateEngineeringStatusCache();
            return committed;
          },
        },
        onVisionUsage: (provider, modelId, usage) => {
          if (epoch !== this.sessionEpoch) return;
          this.recordSessionUsage('cloud:smoke-vision', provider, modelId, usage, {
            sessionId: boundSessionId,
          });
        },
        onChatFormUpdated: (form) => {
          this.invalidateEngineeringStatusCache();
          this.emitEvent('chat_form_updated', form);
        },
      });

      this.turnOrchestrator.resetResearchTracking();
      const markKnowledgeLookup = () => {
        this.turnOrchestrator.markKnowledgeLookup(epoch, () => this.sessionEpoch);
      };
      const buildAdapterResearchPostWriteNotice = (relPosix: string): string | null =>
        this.turnOrchestrator.buildAdapterResearchPostWriteNotice(
          relPosix,
          epoch,
          () => this.sessionEpoch
        );

      const reverserTools = createReverserTools(() => this.activeWorkspace, {
        getKnownSecrets: () => this.getAllKnownSecrets(),
        onKnowledgeLookup: markKnowledgeLookup,
      });
      const webAndToolboxTools = createWebAndToolboxToolDefinitions(this.activeWorkspace, {
        homeDir: this.resolveGlobalConfigDir(),
        getKnownSecrets: () => this.getAllKnownSecrets(),
        onKnowledgeLookup: markKnowledgeLookup,
      });
      const subagentTools = this.subagentManager.createTools(
        () => this.activeWorkspace,
        emitSubagentActivity,
        () => this.currentSession?.model,
        () => [...vnTools, ...reverserTools, ...webAndToolboxTools],
        () => this.currentSession?.modelRuntime,
        {
          turnAbortSignalProvider: () => this.turnOrchestrator.activeTurnAbortController?.signal,
          getKnownSecrets: () => this.getAllKnownSecrets(),
          sessionIdProvider: () => this.sessionManager?.getSessionId?.() ?? null,
          recordDiagnosticsProvider: () => this.shared.sessionMode === 'persist',
          onTaskUpdated: handleSubagentTaskUpdated,
          onPostWriteNotice: buildAdapterResearchPostWriteNotice,
          resolveModelById: (spec) => this.resolveConfiguredModelById(spec),
          getSubagentModelsConfig: (cwd) => this.getSubagentModelsConfigState(cwd).effective,
          getQaEnhanceFallbackModel: (roleName) =>
            this.resolveQaEnhanceModel(roleName === 'role-checker'),
        }
      );

      const ensuredManager = await this.ensureSessionManager();
      if (isStale() || !ensuredManager) return;
      boundSessionId = ensuredManager.getSessionId?.() ?? null;

      const wsKey = workspaceKey(this.activeWorkspace);
      let settingsManager = this.settingsManager;
      let resourceLoader = this.resourceLoader;
      const canReuseResources = Boolean(
        settingsManager && resourceLoader && this.resourceLoaderWorkspace === wsKey
      );
      if (!canReuseResources || !settingsManager || !resourceLoader) {
        settingsManager = SettingsManager.inMemory();
        this.settingsManager = settingsManager;
        if (config.bashPath) {
          settingsManager.setShellPath(config.bashPath);
        }

        resourceLoader = new DefaultResourceLoader({
          cwd: this.activeWorkspace,
          agentDir: this.activeWorkspace,
          settingsManager,
          noExtensions: true,
          extensionFactories: [
            createPaperCupCompactionExtension({
              role: 'main',
              cwd: this.activeWorkspace,
              getKnownSecrets: () => this.getAllKnownSecrets(),
              getModel: () => this.currentSession?.model,
              getStreamFn: () => this.currentSession?.agent?.streamFunction,
            }),
          ],
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          skillsOverride: () => {
            const skillPaths = this.collectSkillPaths();
            if (skillPaths.length === 0) {
              return { skills: [], diagnostics: [] };
            }
            const cacheKey = `${workspaceKey(this.activeWorkspace)}::${skillPaths.join('|')}`;
            if (this.cachedSkillsKey === cacheKey && this.cachedSkillsResult) {
              return this.cachedSkillsResult;
            }
            const loaded = loadSkills({
              cwd: this.activeWorkspace,
              agentDir: this.activeWorkspace,
              skillPaths,
              includeDefaults: false,
            });
            this.cachedSkillsKey = cacheKey;
            this.cachedSkillsResult = loaded;
            return loaded;
          },
          systemPrompt: PAPERCUP_SYSTEM_PROMPT,
        });
        this.resourceLoader = resourceLoader;
        this.resourceLoaderWorkspace = wsKey;
        await resourceLoader.reload();
        if (isStale()) return;
      }
      applyPaperCupQueueModes(settingsManager);
      applyCompactionSettingsForModel(settingsManager, undefined, 'main');

      const modelRuntime = await this.shared.modelRegistry.getOrCreateModelRuntime();
      if (isStale()) return;

      const researchCfg = readVnResearchConfig(this.activeWorkspace);
      const skillPaths = this.collectSkillPaths().filter((p) => typeof p === 'string' && p.trim().length > 0);
      const repoAdaptersDir = resolveRepoAdaptersDir();
      const extraAdapterDirs = resolveExtraAdapterDirs();
      const readAllowRoots = [
        ...skillPaths,
        ...extraAdapterDirs,
        ...(repoAdaptersDir && fs.existsSync(repoAdaptersDir) ? [repoAdaptersDir] : []),
      ];
      const guardedBuiltins = createGuardedBuiltinToolDefinitions(
        this.activeWorkspace,
        ['read', 'bash', 'edit', 'write', 'ls', 'find'],
        {
          bashPath: config.bashPath,
          getKnownSecrets: () => this.getAllKnownSecrets(),
          ...(readAllowRoots.length > 0 ? { skillReadRoots: readAllowRoots } : {}),
          defaultBashTimeoutSec: researchCfg.mainBashTimeoutSec,
          maxBashTimeoutSec: Math.max(researchCfg.mainBashTimeoutSec, DEFAULT_MAIN_BASH_MAX_TIMEOUT_SEC),
          agentRole: 'main',
          supportsImageInput: () => {
            const activeModel = this.currentSession?.model;
            return activeModel ? modelSupportsImageInput(activeModel) : true;
          },
          onPostWriteNotice: buildAdapterResearchPostWriteNotice,
        }
      );
      const guardedCustomTools = wrapCustomToolsWithOutputSpillover(
        this.activeWorkspace,
        [...vnTools, ...reverserTools, ...webAndToolboxTools, ...subagentTools],
        { getKnownSecrets: () => this.getAllKnownSecrets() }
      );
      const customTools = [
        ...guardedBuiltins,
        ...guardedCustomTools,
      ];
      const hasHistoryEntries = (ensuredManager.getEntryCount?.() ?? 0) > 0;
      const initialThinking: ThinkingLevel | undefined =
        this.preferredThinkingLevel ?? (!hasHistoryEntries ? 'low' : undefined);

      const created = await createAgentSession({
        sessionManager: ensuredManager,
        settingsManager,
        resourceLoader,
        modelRuntime,
        cwd: this.activeWorkspace,
        noTools: 'builtin',
        customTools,
        ...(initialThinking ? { thinkingLevel: initialThinking } : {}),
      });
      session = created.session;
      if (isStale()) {
        cleanupSession(session);
        return;
      }

      this.currentSession = session;
      applyPaperCupQueueModes(settingsManager, session);
      this.syncMainCompactionSettings();
      if (this.preferredThinkingLevel && typeof session.setThinkingLevel === 'function') {
        try {
          session.setThinkingLevel(this.preferredThinkingLevel);
        } catch {
          // Ignore model clamping edge errors
        }
      }

      const reconciled = await this.shared.modelRegistry.reconcileInitialSessionModels({
        session,
        isStale,
        cleanupSession,
        getPreferredModelKey: () => this.preferredModelKey,
        setPreferredModelKey: (key) => {
          this.preferredModelKey = key;
        },
        getPreferredThinkingLevel: () => this.preferredThinkingLevel,
      });
      if (!reconciled || isStale()) {
        if (!reconciled) return;
        cleanupSession(session);
        return;
      }

      this.syncMainCompactionSettings();

      session.subscribe((event: any) => {
        this.handlePiSessionEvent(event);
      });
      subscribed = true;

      void this.warmProviderApi(session.model?.api);
      this.emitEvent('session_ready', { sessionId: this.sessionManager?.getSessionId?.() });
      this.emitEvent('token_usage', this.getSessionTokenUsage());
    } catch (err) {
      if (!subscribed) {
        cleanupSession(session);
      }
      throw err;
    }
  }

  // ---- Turn Orchestration & Workbench Delegation ----

  private handlePiSessionEvent(event: any): void {
    this.turnOrchestrator.handlePiSessionEvent(event);
  }

  getActiveWorkspace(): string {
    return this.activeWorkspace;
  }

  getGlobalHomeDir(): string | null {
    return this.resolveGlobalConfigDir();
  }

  invalidateWorkbenchCache(): void {
    this.workbenchFacade.invalidateCache();
  }

  hasSessionId(sessionId: string): boolean {
    const targetId = sessionId.trim();
    if (!targetId) return false;
    if (this.sessionManager?.getSessionId?.() === targetId) {
      return true;
    }
    return this.shared.sessionRepository.hasSessionId(this.activeWorkspace, targetId);
  }

  emitEvent(type: string, data: any): void {
    const now = new Date().toISOString();
    if (ACTIVITY_EVENT_TYPES.has(type)) {
      this.lastActivityAt = now;
    }
    if (type === 'turn_started' || type === 'session_changed' || type === 'session_reset') {
      this.lastTerminalStatus = 'idle';
      this.lastTurnError = undefined;
    } else if (type === 'turn_finished') {
      this.lastTerminalStatus = data?.aborted ? 'aborted' : 'completed';
      this.lastTerminalAt = now;
      this.lastActivityAt = now;
    } else if (type === 'turn_error') {
      this.lastTerminalStatus = 'error';
      this.lastTerminalAt = now;
      this.lastActivityAt = now;
      if (typeof data?.error === 'string' && data.error) {
        this.lastTurnError = data.error;
      }
    } else if (type === 'workbench_translate_state' && data && typeof data.status === 'string') {
      if (data.status === 'running') {
        this.lastTerminalStatus = 'idle';
      } else if (data.status === 'completed' || data.status === 'error' || data.status === 'aborted') {
        this.lastTerminalStatus = data.status;
        this.lastTerminalAt = now;
      }
    }

    const envelope: AgentEvent = {
      type,
      data,
      workspace: this.activeWorkspace,
      timestamp: now,
    };
    this.emit('agent_event', envelope);
    if (this.shared.host && this.shared.isHostActiveWorkspace(this.activeWorkspace)) {
      this.shared.host.emit('agent_event', envelope);
    }
    if (RUNTIME_STATUS_EVENT_TYPES.has(type)) {
      this.shared.emitGlobal('workspaces_status_changed', {
        workspace: this.activeWorkspace,
        reason: type,
      });
    }
  }
}

defineForwardedAccessors(
  WorkspaceAgentRuntime.prototype,
  (self) => (self as any).turnOrchestrator as Record<string, unknown>,
  [
    ['isRunningTurn', true],
    ['activeTurnSnapshot', true],
    ['activeTurnRestoredDraft', true],
    ['lastTurnError', true],
    ['cachedProjection', true],
    ['cachedTokenUsage', true],
  ]
);
defineForwardedAccessors(
  WorkspaceAgentRuntime.prototype,
  (self) => (self as any).workbenchFacade as Record<string, unknown>,
  [['workbenchTranslateJob', true]]
);
delegateWithFirstArg(
  WorkspaceAgentRuntime.prototype,
  (self) => (self as any).shared.configStore as GlobalConfigStore,
  (self) => (self as any).activeWorkspace as string,
  CONFIG_CWD_METHODS,
  false
);
delegateWithFirstArg(
  WorkspaceAgentRuntime.prototype,
  (self) => (self as any).shared.configStore as GlobalConfigStore,
  (self) => (self as any).createConfigEmitContext(),
  CONFIG_CTX_METHODS,
  true
);
delegatePrototypeMethods(
  WorkspaceAgentRuntime.prototype,
  (self) => (self as any).turnOrchestrator as TurnOrchestrator,
  TURN_DELEGATED_METHODS
);
delegatePrototypeMethods(
  WorkspaceAgentRuntime.prototype,
  (self) => (self as any).workbenchFacade as WorkbenchFacade,
  WORKBENCH_DELEGATED_METHODS
);

const AGENT_SERVICE_DELEGATED_METHODS = [
  'getGlobalHomeDir',
  'pickWorkspaceFolder',
  'isBusy',
  'getEffectiveTranslatorConfig',
  'getTranslatorConfigState',
  'pickOllamaBinary',
  'getSmokeConfigState',
  'updateSmokeConfig',
  'pickSmokeToolBinary',
  'getLatestSmokeReport',
  'getQaEnhanceConfigState',
  'updateQaEnhanceConfig',
  'getUiLocalizeConfigState',
  'updateUiLocalizeConfig',
  'getSubagentModelsConfigState',
  'updateSubagentModelsConfig',
  'getLocalOllamaStatus',
  'startLocalOllama',
  'updateTranslatorConfig',
  'probeLocalTranslator',
  'listSessionsForWorkspace',
  'listWorkspaceSessions',
  'listSubagentTasks',
  'getSubagentTask',
  'getMainQueueState',
  'getTurnSyncState',
  'getSessionTokenUsage',
  'getSessionHistory',
  'getChatFormsState',
  'submitCharacterForm',
  'cancelWorkspaceChatForm',
  'createNewSession',
  'resetSession',
  'selectSession',
  'deleteSession',
  'getEngineeringStatus',
  'getModelsState',
  'setThinkingLevel',
  'detectApiKeyProvider',
  'setProviderApiKey',
  'isCurrentModel',
  'warmProviderApi',
  'warmup',
  'selectModel',
  'initSession',
  'enqueueMainTurnMessage',
  'switchMainQueueItemMode',
  'removeMainQueueItem',
  'clearMainQueue',
  'enqueueSubagentMessage',
  'switchSubagentQueueItemMode',
  'removeSubagentQueueItem',
  'clearSubagentQueue',
  'compactMainSession',
  'compactSubagent',
  'abortTurnWithResult',
  'abortTurn',
  'abortDirectSubagentTaskWithResult',
  'abortDirectSubagentTask',
  'startDirectSubagentMessage',
  'startTurn',
  'executeTurn',
  'invalidateWorkbenchCache',
  'pickWorkbenchImportFolder',
  'pickWorkbenchToolFolder',
  'getWorkbenchTranslateJobState',
  'getWorkbenchState',
  'prepareWorkbenchRoster',
  'runWorkbenchExtract',
  'runWorkbenchPlan',
  'startWorkbenchBatchTranslation',
  'abortWorkbenchBatchTranslation',
  'runWorkbenchQa',
  'runWorkbenchSmoke',
  'getLiveSmokeState',
  'startLiveSmoke',
  'stopLiveSmoke',
  'setLiveSmokeMuted',
  'captureLiveSmokeFrame',
  'waitLiveSmokeFrame',
  'commitLiveSmokeReport',
  'getLatestLiveSmokeFrame',
  'sendLiveSmokeInput',
  'subscribeLiveSmokeStream',
  'emitEvent',
] as const satisfies ReadonlyArray<keyof WorkspaceAgentRuntime>;

export interface AgentService
  extends Pick<WorkspaceAgentRuntime, (typeof AGENT_SERVICE_DELEGATED_METHODS)[number]> {
  currentSession: any;
  readonly subagentManager: SubagentManager;
  sessionManager: SessionManager | null;
  readonly resourceLoader: DefaultResourceLoader | null;
  readonly settingsManager: SettingsManager | null;
  isRunningTurn: boolean;
  activeTurnSnapshot: ActiveTurnSnapshot | null;
  activeTurnRestoredDraft: RestoredDraftPayload | null;
  lastTurnError: string | undefined;
}

export class AgentService extends EventEmitter {
  private readonly shared: SharedAgentContext;
  private activeWorkspace: string;

  private resolveGlobalConfigDir(): string {
    return resolvePapercupConfigDir();
  }

  constructor(initialWorkspace?: string, options?: AgentServiceOptions) {
    super();
    const sessionMode: SessionMode = options?.sessionMode ?? 'persist';
    const resolvedInitial = initialWorkspace ? path.resolve(initialWorkspace) : undefined;
    const workspaceManager = new WorkspaceManager({
      configDir: this.resolveGlobalConfigDir(),
      persist: sessionMode === 'persist',
      initialWorkspace: resolvedInitial,
    });

    let activeWorkspace: string;
    if (resolvedInitial) {
      if (
        sessionMode === 'persist' &&
        fs.existsSync(resolvedInitial) &&
        fs.statSync(resolvedInitial).isDirectory()
      ) {
        activeWorkspace = workspaceManager.switchWorkspace(resolvedInitial);
      } else {
        activeWorkspace = resolvedInitial;
      }
    } else {
      activeWorkspace = workspaceManager.getRegistry().active;
    }

    const globalEvents = new EventEmitter();
    globalEvents.setMaxListeners(100);
    const runtimes = new Map<string, WorkspaceAgentRuntime>();
    const emitGlobal = (type: string, data: any) => {
      globalEvents.emit('global_event', {
        type,
        data,
        timestamp: new Date().toISOString(),
      });
    };

    const configStore = new GlobalConfigStore({
      sessionMode,
      filePicker: options?.filePicker ?? pickFileNative,
      localTranslatorFetch: options?.localTranslatorFetch,
      ollamaSyncer: options?.ollamaSyncer,
      emitGlobal,
      resolveConfigDir: () => this.resolveGlobalConfigDir(),
    });

    const modelRegistry = new ModelProviderRegistry({
      sessionMode,
      probeFetch: options?.probeFetch,
      resolveConfigDir: () => this.resolveGlobalConfigDir(),
    });

    const sessionRepository = new SessionRepository({
      sessionMode,
      resolveConfigDir: () => this.resolveGlobalConfigDir(),
    });

    const projectionCache = new WorkspaceProjectionCache();

    this.activeWorkspace = activeWorkspace;
    this.shared = {
      host: this,
      workspaceManager,
      sessionMode,
      folderPicker: options?.folderPicker ?? pickFolderNative,
      smokeDriver: options?.smokeDriver,
      liveSmokeDriverFactory: options?.liveSmokeDriverFactory,
      configStore,
      modelRegistry,
      sessionRepository,
      projectionCache,
      pickFolderInFlight: null,
      runtimes,
      globalEvents,
      sessionFileMetaCache: sessionRepository.sessionFileMetaCache,
      sessionManagerCache: sessionRepository.sessionManagerCache,
      workbenchStateCache: projectionCache.createWorkbenchStateView(),
      isAnyBusy: () => this.isAnyWorkspaceBusy(),
      isHostActiveWorkspace: (ws) => workspaceKey(ws) === workspaceKey(this.activeWorkspace),
      emitGlobal,
      syncOtherRuntimesAfterGlobalAuthChange: async (excludeWorkspace) => {
        const excludeKey = workspaceKey(excludeWorkspace);
        const tasks: Promise<void>[] = [];
        for (const [key, rt] of runtimes.entries()) {
          if (key === excludeKey) continue;
          tasks.push(rt.syncModelAfterGlobalAuthChange());
        }
        await Promise.allSettled(tasks);
      },
    };

    const initialRuntime = new WorkspaceAgentRuntime(activeWorkspace, this.shared);
    runtimes.set(workspaceKey(activeWorkspace), initialRuntime);
  }

  getWorkspaceRuntime(workspacePath: string): WorkspaceAgentRuntime {
    const trimmed = workspacePath.trim();
    if (!trimmed) {
      throw new AppError('Workspace parameter cannot be empty.', 400);
    }
    const resolved = path.resolve(trimmed);
    const key = workspaceKey(resolved);
    const existing = this.shared.runtimes.get(key);
    if (existing) {
      return existing;
    }
    if (!fs.existsSync(resolved)) {
      throw new AppError(`Directory does not exist: ${resolved}`, 404, 'NOT_FOUND');
    }
    if (!fs.statSync(resolved).isDirectory()) {
      throw new AppError(`Path is not a directory: ${resolved}`, 400);
    }
    const runtime = new WorkspaceAgentRuntime(resolved, this.shared);
    this.shared.runtimes.set(key, runtime);
    return runtime;
  }

  getActiveRuntime(): WorkspaceAgentRuntime {
    const key = workspaceKey(this.activeWorkspace);
    const existing = this.shared.runtimes.get(key);
    if (existing) {
      return existing;
    }
    const runtime = new WorkspaceAgentRuntime(this.activeWorkspace, this.shared);
    this.shared.runtimes.set(key, runtime);
    return runtime;
  }

  resolveRuntime(workspacePath?: string | null): WorkspaceAgentRuntime {
    const trimmed = typeof workspacePath === 'string' ? workspacePath.trim() : '';
    if (!trimmed) {
      return this.getActiveRuntime();
    }
    return this.getWorkspaceRuntime(trimmed);
  }

  isAnyWorkspaceBusy(): boolean {
    for (const rt of this.shared.runtimes.values()) {
      if (rt.isBusy()) return true;
    }
    return false;
  }

  isWorkspaceBusy(workspacePath: string): boolean {
    const key = workspaceKey(workspacePath);
    const rt = this.shared.runtimes.get(key);
    return Boolean(rt?.isBusy());
  }

  getAllWorkspaceRuntimeStatuses(): WorkspaceRuntimeStatus[] {
    const reg = this.getWorkspaces();
    const orderedKeys: string[] = [];
    const pathByKey = new Map<string, string>();
    const addPath = (p: string) => {
      if (!p || !p.trim()) return;
      const resolved = path.resolve(p);
      const key = workspaceKey(resolved);
      if (!pathByKey.has(key)) {
        pathByKey.set(key, resolved);
        orderedKeys.push(key);
      }
    };
    addPath(reg.active);
    for (const p of reg.recent) addPath(p);
    for (const rt of this.shared.runtimes.values()) {
      addPath(rt.getWorkspace());
    }

    return orderedKeys.map((key) => {
      const rt = this.shared.runtimes.get(key);
      if (rt) {
        return rt.getRuntimeStatus();
      }
      return {
        workspace: pathByKey.get(key)!,
        busy: false,
        isStreaming: false,
        isCompacting: false,
        phase: 'idle',
        activeDirectSubagentTaskId: null,
        runningSubagentCount: 0,
        translating: false,
        sessionId: null,
        model: this.shared.modelRegistry.defaultPreferredModelKey,
        thinkingLevel: this.shared.modelRegistry.defaultPreferredThinkingLevel,
        lastActivityAt: null,
        lastTerminalStatus: 'idle',
        lastTerminalAt: null,
      };
    });
  }

  getWorkspacesWithRuntimes(): WorkspacesOverview {
    return {
      ...this.getWorkspaces(),
      runtimes: this.getAllWorkspaceRuntimeStatuses(),
    };
  }

  onGlobalEvent(listener: (event: { type: string; data: any; timestamp: string }) => void): void {
    this.shared.globalEvents.on('global_event', listener);
  }

  offGlobalEvent(listener: (event: { type: string; data: any; timestamp: string }) => void): void {
    this.shared.globalEvents.off('global_event', listener);
  }

  disposeAllRuntimes(): void {
    for (const rt of this.shared.runtimes.values()) {
      rt.disposeCurrentSessionState(true, true);
    }
    this.shared.runtimes.clear();
  }

  // Compatibility accessors forwarding to the currently active default workspace runtime
  get sharedModelRuntime(): any {
    return this.shared.modelRegistry.sharedModelRuntime;
  }
  set sharedModelRuntime(value: any) {
    this.shared.modelRegistry.sharedModelRuntime = value;
  }
  getAllKnownSecrets(): Iterable<string> {
    return (this.getActiveRuntime() as any).getAllKnownSecrets();
  }
  getAvailableModels(runtime: any): any[] {
    return (this.getActiveRuntime() as any).getAvailableModels(runtime);
  }
  resolveSessionDir(workspace: string): string {
    return (this.getActiveRuntime() as any).resolveSessionDir(workspace);
  }
  handlePiSessionEvent(event: any): void {
    (this.getActiveRuntime() as any).handlePiSessionEvent(event);
  }
  disposeCurrentSessionState(clearManager: boolean): void {
    this.getActiveRuntime().disposeCurrentSessionState(clearManager);
  }

  // Workspace registry & multi-workspace coordination
  getWorkspace(): string {
    return this.activeWorkspace;
  }

  getActiveWorkspace(): string {
    return this.activeWorkspace;
  }

  private emitWorkspaceChanged(): void {
    this.emit('agent_event', {
      type: 'workspace_changed',
      data: { workspace: this.activeWorkspace },
      workspace: this.activeWorkspace,
      timestamp: new Date().toISOString(),
    } satisfies AgentEvent);
  }

  getWorkspaces(): WorkspaceRegistry {
    return buildWorkspaceRegistryFor(this.shared.workspaceManager.getRegistry(), this.activeWorkspace);
  }

  setWorkspace(newPath: string, options?: { updateGlobalActive?: boolean }): string {
    const resolved = path.resolve(newPath);
    const switched = this.shared.workspaceManager.switchWorkspace(resolved);
    this.getWorkspaceRuntime(switched);
    if (options?.updateGlobalActive !== false) {
      this.activeWorkspace = switched;
      this.emitWorkspaceChanged();
    }
    this.shared.emitGlobal('workspaces_status_changed', {
      workspace: switched,
      reason: 'workspace_selected',
    });
    return switched;
  }

  removeWorkspace(targetPath: string): WorkspaceRegistry {
    const resolved = path.resolve(targetPath);
    const targetKey = workspaceKey(resolved);
    const existingRuntime = this.shared.runtimes.get(targetKey);
    if (existingRuntime?.isBusy()) {
      throw new AppError('Cannot remove workspace while a turn is in progress.', 409);
    }
    if (existingRuntime) {
      existingRuntime.disposeCurrentSessionState(true, true);
      this.shared.runtimes.delete(targetKey);
    }
    this.shared.workspaceManager.removeWorkspace(resolved);
    const reg = this.shared.workspaceManager.getRegistry();
    if (workspaceKey(reg.active) !== workspaceKey(this.activeWorkspace)) {
      this.activeWorkspace = reg.active;
      this.emitWorkspaceChanged();
    }
    this.shared.emitGlobal('workspaces_status_changed', {
      workspace: resolved,
      reason: 'workspace_removed',
    });
    return this.getWorkspaces();
  }

  async listRegisteredWorkspaceSessions(
    workspacePath: string
  ): Promise<{ workspace: string; sessions: SessionSummary[] }> {
    const { matched, targetKey } = resolveRegisteredWorkspacePath(workspacePath, this.getWorkspaces());
    const existingRuntime = this.shared.runtimes.get(targetKey);
    const sessions = existingRuntime
      ? await existingRuntime.listWorkspaceSessions()
      : await this.getActiveRuntime().listSessionsForWorkspace(matched);
    return { workspace: matched, sessions };
  }

  async openWorkspaceSession(
    workspacePath: string,
    sessionId: string,
    options?: { updateGlobalActive?: boolean }
  ): Promise<{ workspaces: WorkspacesOverview; session: SessionHistoryState }> {
    const trimmedWs = workspacePath.trim();
    const targetId = sessionId.trim();
    if (!trimmedWs) throw new AppError('Workspace parameter cannot be empty.', 400);
    if (!targetId) throw new AppError('Session identifier cannot be empty.', 400);
    const resolvedWs = path.resolve(trimmedWs);
    if (!fs.existsSync(resolvedWs) || !fs.statSync(resolvedWs).isDirectory()) {
      throw new AppError(`Directory does not exist: ${resolvedWs}`, 404, 'NOT_FOUND');
    }

    const targetRuntime = this.getWorkspaceRuntime(resolvedWs);
    const currentRuntimeSessionId = targetRuntime.getRuntimeStatus().sessionId;
    const targetIsBusy = targetRuntime.isBusy();
    const openingActiveRunningSession =
      targetIsBusy && (!currentRuntimeSessionId || currentRuntimeSessionId === targetId);
    if (targetIsBusy && !openingActiveRunningSession) {
      throw new AppError('Cannot switch workspace or session while a turn is in progress.', 409);
    }
    if (!openingActiveRunningSession && !targetRuntime.hasSessionId(targetId)) {
      throw new AppError(`Session not found: ${targetId}`, 404, 'NOT_FOUND');
    }

    const updateGlobalActive = options?.updateGlobalActive !== false;
    const switched = this.shared.workspaceManager.switchWorkspace(resolvedWs);
    if (updateGlobalActive) {
      const prevKey = workspaceKey(this.activeWorkspace);
      this.activeWorkspace = switched;
      if (prevKey !== workspaceKey(switched)) this.emitWorkspaceChanged();
    }

    const state = openingActiveRunningSession
      ? await targetRuntime.getSessionHistory()
      : await targetRuntime.selectSession(targetId);
    this.shared.emitGlobal('workspaces_status_changed', {
      workspace: switched,
      reason: 'workspace_session_opened',
    });
    const overview = this.getWorkspacesWithRuntimes();
    return {
      workspaces: updateGlobalActive ? overview : { ...overview, active: switched },
      session: state,
    };
  }

  disposeLiveSmokeSessions(): void {
    for (const runtime of this.shared.runtimes.values()) {
      runtime.disposeLiveSmoke();
    }
  }
}

defineForwardedAccessors(
  AgentService.prototype,
  (self) => self.getActiveRuntime() as unknown as Record<string, unknown>,
  [
    ['currentSession', true],
    ['subagentManager', false],
    ['sessionManager', true],
    ['resourceLoader', false],
    ['settingsManager', false],
    ['isRunningTurn', true],
    ['activeTurnSnapshot', true],
    ['activeTurnRestoredDraft', true],
    ['lastTurnError', true],
  ]
);
delegatePrototypeMethods(
  AgentService.prototype,
  (self) => self.getActiveRuntime(),
  AGENT_SERVICE_DELEGATED_METHODS
);
