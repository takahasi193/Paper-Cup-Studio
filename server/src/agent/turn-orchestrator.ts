/**
 * Per-workspace turn lifecycle, message queue, compaction, token-usage ledger,
 * direct-subagent coordination, interruption recovery, and SSE snapshot helpers.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { Usage } from '@earendil-works/pi-ai';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import {
  classifySubagentError,
  type SubagentCompactResult,
  type SubagentManager,
  type SubagentMessageWindowOptions,
  type SubagentTaskSnapshot,
  type SubagentTaskSummary,
  type SubagentUserSteerNote,
} from '../subagents/subagent-manager.js';
import {
  isCompactionNoopError,
  isPaperCupContextOverflow,
  resolveCompactionSummaryFromBranch,
  resolveSessionContextUsage,
  runOverflowCompactionRecovery,
  type CompactionReason,
  type CompactionSummaryInfo,
} from '../runtime/compaction.js';
import {
  applyPaperCupQueueModes,
  type PendingQueueState,
  type QueuedMessageItem,
  type QueuedMessageMode,
  type QueueMutationResult,
  type RestoredDraftPayload,
  SessionQueueController,
} from '../runtime/message-queue.js';
import {
  type ChatImageAttachment,
  DEFAULT_IMAGE_ONLY_PROMPT,
  extractImagesFromContent,
  modelSupportsImageInput,
  toPiImageContents,
  validateAndNormalizeImageAttachments,
} from '../runtime/image-attachments.js';
import { detectModelFamily, estimateTextTokens } from '../vn/tokens.js';
import {
  WORKSPACE_PERSONA_REL,
  WORKSPACE_POST_QA_REPORT_REL,
  WORKSPACE_POST_QA_STATE_REL,
  WORKSPACE_PROGRESS_REL,
  WORKSPACE_STORY_TREE_REL,
  resolveWorkspacePaths,
} from '../vn/workspace-paths.js';
import { listChatForms, type ChatFormRecord } from '../vn/roster.js';
import type { QaEnhanceConfig } from '../vn/qa-enhance-config.js';
import type { LocalUsageDelta } from './local-translator.js';
import { redactSecrets, redactUnknownValue } from '../security/secrets.js';
import { AppError, type SessionMode } from './global-config-store.js';
import {
  buildCompactionChatMessage,
  DELIVERY_MODE_CUSTOM_TYPE,
  extractText,
  formatTimestamp,
  projectMessages,
  readWorkspaceJsonSafe,
  resolveSubagentRoleForTool,
  workspaceKey,
  type PersistedChatMessage,
  type PersistedToolCall,
  type SessionRepository,
  type SessionSummary,
} from './session-repository.js';

export const SUBAGENT_TASKS_HISTORY_LIMIT = 80;

export type TurnPhase = 'connecting' | 'retrying' | 'thinking' | 'tool' | 'generating';

export interface CompactSessionResult {
  ok: true;
  status: 'compacted' | 'noop' | 'queued';
  result?: CompactionSummaryInfo;
  message?: string;
  tokenUsage?: SessionTokenUsageSnapshot;
  focus?: string;
}

export interface ActiveTurnSnapshot {
  sessionId: string | null;
  model: string | null;
  isThinking: boolean;
  phase?: TurnPhase;
  retryAttempt?: number;
  retryMaxAttempts?: number;
  thinking: string;
  response: string;
  tools: PersistedToolCall[];
  startedAt: string;
}

export interface TokenUsageBucket {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  reasoningTokens?: number;
  calls: number;
  estimated?: boolean;
}

export interface SessionTokenUsageSnapshot {
  sessionId: string | null;
  total: TokenUsageBucket;
  cloud: TokenUsageBucket;
  local: TokenUsageBucket;
  breakdown: {
    main: TokenUsageBucket;
    cloudTranslator: TokenUsageBucket;
    cloudEscalation: TokenUsageBucket;
    roleChecker: TokenUsageBucket;
    smokeVision: TokenUsageBucket;
    otherSubagents: TokenUsageBucket;
    compaction: TokenUsageBucket;
    localMt: TokenUsageBucket;
  };
  currentTurn: {
    cloud: TokenUsageBucket;
    local: TokenUsageBucket;
    totalTokens: number;
    live: boolean;
  };
  contextUsage: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
    triggerTokens?: number;
  } | null;
  translatorMode: 'cloud_subagent' | 'local_mt';
  cloudCostUsd: number;
  updatedAt: string;
}

export interface TurnSyncState {
  workspace?: string;
  isRunning: boolean;
  isCompacting: boolean;
  queuedCompaction: { focus?: string } | null;
  sessionId: string | null;
  activeTurn: ActiveTurnSnapshot | null;
  pendingQueue: PendingQueueState;
  activeDirectSubagentTaskId?: string | null;
  subagentTasks: SubagentTaskSummary[];
  tokenUsage: SessionTokenUsageSnapshot;
  chatForms?: ChatFormRecord[];
}

export const DEFAULT_MESSAGE_WINDOW_LIMIT = 60;
export const MAX_MESSAGE_WINDOW_LIMIT = 200;

export interface MessageWindowMeta {
  totalCount: number;
  startIndex: number;
  endIndex: number;
  hasMore: boolean;
}

export interface MessageWindowOptions {
  /** Max messages to return. Pass 0 for unlimited full list. */
  limit?: number;
  /** Exclusive upper index (0..totalCount) for loading earlier messages. */
  before?: number;
}

export function sliceMessageWindow<T>(
  allItems: readonly T[],
  options?: MessageWindowOptions & { defaultLimit?: number; minTailCount?: number }
): { items: T[]; window: MessageWindowMeta } {
  const totalCount = allItems.length;
  const rawBefore = options?.before;
  const hasBefore = typeof rawBefore === 'number' && Number.isFinite(rawBefore);
  const endIndex = hasBefore
    ? Math.max(0, Math.min(totalCount, Math.floor(rawBefore)))
    : totalCount;

  const rawLimit = options?.limit;
  const effectiveLimit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? Math.floor(rawLimit)
      : (options?.defaultLimit ?? 0);

  if (effectiveLimit <= 0) {
    return {
      items: endIndex === totalCount ? (allItems as T[]) : allItems.slice(0, endIndex),
      window: {
        totalCount,
        startIndex: 0,
        endIndex,
        hasMore: false,
      },
    };
  }

  const boundedLimit = Math.max(
    1,
    Math.min(MAX_MESSAGE_WINDOW_LIMIT, effectiveLimit),
    !hasBefore && typeof options?.minTailCount === 'number' ? Math.max(0, Math.floor(options.minTailCount)) : 0
  );
  const startIndex = Math.max(0, endIndex - boundedLimit);
  return {
    items: startIndex === 0 && endIndex === totalCount ? (allItems as T[]) : allItems.slice(startIndex, endIndex),
    window: {
      totalCount,
      startIndex,
      endIndex,
      hasMore: startIndex > 0,
    },
  };
}

export interface SessionHistoryState {
  sessionId: string | null;
  persisted: boolean;
  workspace: string;
  messages: PersistedChatMessage[];
  messageWindow?: MessageWindowMeta;
  sessions: SessionSummary[];
  isRunning: boolean;
  isCompacting: boolean;
  queuedCompaction: { focus?: string } | null;
  activeTurn: ActiveTurnSnapshot | null;
  pendingQueue: PendingQueueState;
  activeDirectSubagentTaskId?: string | null;
  subagentTasks: SubagentTaskSummary[];
  tokenUsage: SessionTokenUsageSnapshot;
  chatForms?: ChatFormRecord[];
}

export function toSafeNonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function toSafeNonNegNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function createEmptyTokenBucket(): TokenUsageBucket {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    calls: 0,
  };
}

export function addUsageToBucket(
  bucket: TokenUsageBucket,
  rawUsage: any,
  options?: { estimated?: boolean; countCall?: boolean }
): void {
  if (!rawUsage || typeof rawUsage !== 'object') return;
  const input = toSafeNonNegInt(rawUsage.input);
  const output = toSafeNonNegInt(rawUsage.output);
  const cacheRead = toSafeNonNegInt(rawUsage.cacheRead);
  const cacheWrite = toSafeNonNegInt(rawUsage.cacheWrite);
  const rawTotal = toSafeNonNegInt(rawUsage.totalTokens);
  const componentTotal = input + output + cacheRead + cacheWrite;
  if (componentTotal === 0 && rawTotal === 0) {
    return;
  }
  const entryTotal = rawTotal > 0 ? Math.max(rawTotal, componentTotal) : componentTotal;

  bucket.input += input;
  bucket.output += output;
  bucket.cacheRead += cacheRead;
  bucket.cacheWrite += cacheWrite;
  bucket.totalTokens += entryTotal;

  const rawReasoning = rawUsage.reasoning ?? rawUsage.reasoningTokens;
  if (typeof rawReasoning === 'number' && Number.isFinite(rawReasoning) && rawReasoning >= 0) {
    bucket.reasoningTokens = (bucket.reasoningTokens ?? 0) + Math.round(rawReasoning);
  }
  if (options?.countCall !== false) {
    bucket.calls += 1;
  }
  if (options?.estimated) {
    bucket.estimated = true;
  }
}

export interface TurnOrchestratorHost {
  readonly sessionMode: SessionMode;
  readonly sessionRepository: SessionRepository;
  readonly subagentManager: SubagentManager;
  getWorkspace: () => string;
  getCurrentSession: () => any;
  getSessionManager: () => SessionManager | null;
  getPendingSkillReload: () => boolean;
  clearPendingSkillReload: () => void;
  ensureSessionManager: () => Promise<SessionManager | null>;
  initSession: () => Promise<void>;
  resolveDisplayModel: () => any;
  isWorkspaceBusy: () => boolean;
  isWorkbenchTranslating: () => boolean;
  abortWorkbenchBatchTranslation: () => void;
  isSameModelRef: (model: any, modelRef: string) => boolean;
  selectModelInternal: (modelRef: string) => Promise<any>;
  syncMainCompactionSettings: () => void;
  resolveConfiguredModelById: (spec: string) => any;
  resolveSubagentExecutionConfig: (
    roleName: string,
    cwd?: string
  ) => { model: any; thinkingLevel?: ThinkingLevel };
  getTranslatorMode: () => 'cloud_subagent' | 'local_mt';
  getQaEnhanceEffective: () => QaEnhanceConfig;
  getAllKnownSecrets: () => Iterable<string>;
  invalidateWorkspaceCaches: (workspace?: string) => void;
  listWorkspaceSessions: () => Promise<SessionSummary[]>;
  emitEvent: (type: string, data: any) => void;
}

const USAGE_KIND_TO_BREAKDOWN_KEY: Readonly<Record<string, keyof SessionTokenUsageSnapshot['breakdown']>> = {
  'subagent:translator': 'cloudTranslator',
  'subagent:cloud_escalation': 'cloudEscalation',
  'subagent:role-checker': 'roleChecker',
  'subagent:scene-summarizer': 'roleChecker',
  'subagent:story-analyst': 'roleChecker',
  'cloud:smoke-vision': 'smokeVision',
  compaction: 'compaction',
};

const COMPACT_SUBAGENT_ERROR_PREFIXES: ReadonlyArray<readonly [string, number, string?]> = [
  ['NOT_FOUND:', 404, 'NOT_FOUND'],
  ['CONFLICT:', 409, 'CONFLICT'],
  ['BAD_REQUEST:', 400, undefined],
];

function safeInvoke(fn: (() => unknown) | undefined): void {
  try {
    fn?.();
  } catch {
    // Ignore non-fatal cleanup/abort errors
  }
}

export class TurnOrchestrator {
  private readonly host: TurnOrchestratorHost;

  isRunningTurn = false;
  isCompacting = false;
  queuedMainCompaction: { focus?: string } | null = null;
  pendingManualCompactionFocus: string | undefined = undefined;
  pendingCompactionReasonOverride: CompactionReason | undefined = undefined;
  lastCompletedCompactionInfo: CompactionSummaryInfo | null = null;
  turnOverflowCompactionAttempted = false;
  turnLock = false;
  directSubagentLock = false;
  turnAborted = false;
  activeTurnAbortController: AbortController | null = null;
  activeTurnSnapshot: ActiveTurnSnapshot | null = null;
  activeDirectSubagentTaskId: string | null = null;
  activeDirectSubagentAbortController: AbortController | null = null;
  activeTurnPrompt = '';
  activeTurnImages: ChatImageAttachment[] = [];
  activeTurnStartedAtLabel = '';
  turnBaseMessageCount = 0;
  readonly mainQueueController = new SessionQueueController();
  activeTurnCommittedMessages: PersistedChatMessage[] = [];
  activeTurnUserMsgCount = 0;
  activeTurnCommitSeq = 0;
  activeTurnRestoredDraft: RestoredDraftPayload | null = null;
  private readonly deliveredUserModes = new Map<string, QueuedMessageMode>();
  private turnTiming: {
    startedAt: number;
    promptCalledAt: number;
    firstTokenAt: number | null;
    retries: number;
    modelKey: string;
  } | null = null;
  cachedProjection: {
    sessionId: string | null;
    entryCount: number;
    leafId: string | null;
    messages: PersistedChatMessage[];
  } | null = null;
  cachedTokenUsage: {
    sessionId: string | null;
    entryCount: number;
    leafId: string | null;
    turnUsageStartEntryIndex: number;
    translatorMode: string;
    modelKey: string;
    snapshot: SessionTokenUsageSnapshot;
  } | null = null;
  lastTurnError: string | undefined;
  turnUsageStartEntryIndex = 0;
  inFlightMainStreamText = '';
  lastLiveUsageEmitMs = 0;
  hasKnowledgeLookup = false;
  adapterResearchHintEmitted = false;

  constructor(host: TurnOrchestratorHost) {
    this.host = host;
  }

  isBusy(): boolean {
    return (
      this.isRunningTurn ||
      this.turnLock ||
      this.isCompacting ||
      this.directSubagentLock ||
      Boolean(this.activeDirectSubagentTaskId)
    );
  }

  private clearActiveDirectSubagent(reason: string, emitSync = false): void {
    this.activeDirectSubagentAbortController?.abort(reason);
    this.activeDirectSubagentTaskId = null;
    this.activeDirectSubagentAbortController = null;
    if (emitSync) this.host.emitEvent('sync_state', this.getTurnSyncState());
  }

  private clearActiveTurnFields(): void {
    this.isRunningTurn = false;
    this.turnLock = false;
    this.turnAborted = false;
    this.lastTurnError = undefined;
    this.turnOverflowCompactionAttempted = false;
    this.activeTurnAbortController = null;
    this.activeTurnSnapshot = null;
    this.activeTurnPrompt = '';
    this.activeTurnImages = [];
    this.activeTurnStartedAtLabel = '';
    this.turnBaseMessageCount = 0;
    this.activeTurnCommittedMessages = [];
    this.activeTurnUserMsgCount = 0;
    this.activeTurnCommitSeq = 0;
    this.activeTurnRestoredDraft = null;
    this.inFlightMainStreamText = '';
    this.lastLiveUsageEmitMs = 0;
  }

  private setSnapshotPhase(phase: TurnPhase, isThinking = false): void {
    if (!this.activeTurnSnapshot) return;
    this.activeTurnSnapshot.isThinking = isThinking;
    this.activeTurnSnapshot.phase = phase;
    this.activeTurnSnapshot.retryAttempt = undefined;
    this.activeTurnSnapshot.retryMaxAttempts = undefined;
  }

  private resolveCompactionReason(rawReason: unknown): CompactionReason {
    return (
      this.pendingCompactionReasonOverride ??
      (rawReason === 'manual' || rawReason === 'overflow' ? rawReason : 'threshold')
    );
  }

  private emitSessionsUpdatedAsync(sessionId?: string | null): void {
    void this.host
      .listWorkspaceSessions()
      .then((sessions) => {
        this.host.emitEvent('sessions_updated', {
          sessionId: sessionId !== undefined ? sessionId : (this.host.getSessionManager()?.getSessionId?.() ?? null),
          sessions,
        });
      })
      .catch(() => {
        // Ignore non-fatal session summary refresh failure
      });
  }

  private handleFailedTurnError(currentSession: any, errorMessage: string): void {
    if (!this.activeTurnRestoredDraft) {
      this.activeTurnRestoredDraft = this.mainQueueController.clearForRestore(currentSession);
    }
    this.host.emitEvent('turn_queue_updated', this.mainQueueController.getState());
    this.host.emitEvent('turn_error', {
      message: errorMessage,
      ...(this.activeTurnRestoredDraft ? { restoredDraft: this.activeTurnRestoredDraft } : {}),
    });
  }

  resetForDispose(clearManagerCaches: boolean): void {
    this.turnUsageStartEntryIndex = 0;
    this.inFlightMainStreamText = '';
    this.lastLiveUsageEmitMs = 0;
    this.mainQueueController.reset();
    this.activeTurnCommittedMessages = [];
    this.activeTurnUserMsgCount = 0;
    this.activeTurnCommitSeq = 0;
    this.activeTurnRestoredDraft = null;
    this.isCompacting = false;
    this.queuedMainCompaction = null;
    this.pendingManualCompactionFocus = undefined;
    this.pendingCompactionReasonOverride = undefined;
    this.lastCompletedCompactionInfo = null;
    this.turnOverflowCompactionAttempted = false;
    this.hasKnowledgeLookup = false;
    this.adapterResearchHintEmitted = false;
    if (this.activeDirectSubagentTaskId) {
      const reason = '会话或工作区已切换，已中止子代理对话。';
      this.host.subagentManager.abortTask(this.activeDirectSubagentTaskId, reason);
      this.clearActiveDirectSubagent(reason);
    }
    if (clearManagerCaches) {
      this.cachedProjection = null;
      this.cachedTokenUsage = null;
    }
  }

  resetUsageStartIfIdle(entryCount: number): void {
    if (!this.isRunningTurn) {
      this.turnUsageStartEntryIndex = entryCount;
      this.inFlightMainStreamText = '';
      this.lastLiveUsageEmitMs = 0;
    }
  }

  recordSubagentLiveDelta(role: string, delta: string, callId?: string): void {
    if (this.activeTurnSnapshot) {
      const targetTool =
        (callId ? this.activeTurnSnapshot.tools.find((t) => t.callId === callId) : undefined) ??
        this.activeTurnSnapshot.tools.find(
          (t) =>
            (t.tool === 'delegate_task' ||
              t.tool === 'vn_translate_batches' ||
              t.tool === 'vn_build_persona' ||
              t.tool === 'vn_post_qa_parallel') &&
            (t.result === undefined || t.result === null)
        );
      if (targetTool) {
        targetTool.liveDeltaChars = (targetTool.liveDeltaChars ?? 0) + delta.length;
      }
    }
    this.host.emitEvent('subagent_delta', { role, delta, ...(callId ? { callId } : {}) });
  }

  attachSubagentTaskToActiveTool(summary: SubagentTaskSummary): void {
    if (this.activeTurnSnapshot && summary.parentCallId) {
      const targetTool = this.activeTurnSnapshot.tools.find((t) => t.callId === summary.parentCallId);
      if (targetTool) {
        targetTool.subagentRole = summary.role;
        if (targetTool.tool === 'delegate_task') {
          targetTool.subagentTaskId = summary.taskId;
        } else {
          const ids = targetTool.subagentTaskIds ? [...targetTool.subagentTaskIds] : [];
          if (!ids.includes(summary.taskId)) {
            ids.push(summary.taskId);
          }
          targetTool.subagentTaskIds = ids;
          targetTool.subagentTaskId = summary.taskId;
        }
      }
    }
    this.host.emitEvent('subagent_task_updated', summary);
  }

  resetResearchTracking(): void {
    this.hasKnowledgeLookup = false;
    this.adapterResearchHintEmitted = false;
  }

  markKnowledgeLookup(epoch: number, getCurrentEpoch: () => number): void {
    if (epoch === getCurrentEpoch()) {
      this.hasKnowledgeLookup = true;
    }
  }

  buildAdapterResearchPostWriteNotice(
    relPosix: string,
    epoch: number,
    getCurrentEpoch: () => number
  ): string | null {
    if (epoch !== getCurrentEpoch()) return null;
    const normalized = relPosix.replace(/\\/g, '/');
    if (
      /(?:^|\/)\.papercup\/adapters\/[^/]+\/adapter\.json$/i.test(normalized) &&
      !this.hasKnowledgeLookup &&
      !this.adapterResearchHintEmitted
    ) {
      this.adapterResearchHintEmitted = true;
      return '[Research Hint] Writing adapter.json without prior web_search / vn_re_lookup / tool_cache lookup in this session. If you are unfamiliar with this engine/variant, verify public engine docs, OSS tools, and font/encoding quirks via web_search / vn_re_lookup / tool_cache.';
    }
    return null;
  }

  private rememberDeliveredUserMode(
    sessionId: string | null,
    timestamp: unknown,
    text: string,
    mode: QueuedMessageMode,
    options?: { persist?: boolean }
  ): void {
    if (!sessionId || !text.trim()) return;
    const tsPart = typeof timestamp === 'number' && Number.isFinite(timestamp) ? String(timestamp) : '0';
    const key = `${sessionId}:${tsPart}:${text}`;
    const alreadyRecorded = this.deliveredUserModes.get(key) === mode;
    this.deliveredUserModes.set(key, mode);
    if (this.deliveredUserModes.size > 400) {
      const firstKey = this.deliveredUserModes.keys().next().value;
      if (firstKey !== undefined) {
        this.deliveredUserModes.delete(firstKey);
      }
    }
    const sm = this.host.getSessionManager();
    if (options?.persist !== false && !alreadyRecorded && sm && sm.getSessionId?.() === sessionId) {
      try {
        const safeText = redactSecrets(text, this.host.getAllKnownSecrets());
        sm.appendCustomEntry?.(DELIVERY_MODE_CUSTOM_TYPE, {
          timestamp: tsPart,
          text: safeText,
          mode,
        });
      } catch {
        // Non-fatal: in-memory lookup still works if custom entry persistence fails
      }
    }
  }

  private lookupDeliveredUserMode(
    sessionId: string | null | undefined,
    timestamp: unknown,
    text: string,
    persistedModes?: ReadonlyMap<string, QueuedMessageMode>
  ): QueuedMessageMode | undefined {
    if (!text.trim()) return undefined;
    const tsPart = typeof timestamp === 'number' && Number.isFinite(timestamp) ? String(timestamp) : '0';
    if (sessionId) {
      const mem = this.deliveredUserModes.get(`${sessionId}:${tsPart}:${text}`);
      if (mem) return mem;
    }
    if (persistedModes) {
      return persistedModes.get(`${tsPart}:${text}`) ?? persistedModes.get(`0:${text}`);
    }
    return undefined;
  }

  getMainQueueState(): PendingQueueState {
    if (!this.isRunningTurn) {
      return { steering: [], followUp: [] };
    }
    return this.mainQueueController.getState();
  }

  listSubagentTasks(sessionId?: string | null, limit?: number): SubagentTaskSummary[] {
    return this.host.subagentManager.listTasks(
      this.host.getWorkspace(),
      sessionId,
      limit ? { limit } : undefined
    );
  }

  getSubagentTask(taskId: string, options?: SubagentMessageWindowOptions): SubagentTaskSnapshot | null {
    return this.host.subagentManager.getTask(this.host.getWorkspace(), taskId, options);
  }

  private cloneActiveTurnSnapshot(): ActiveTurnSnapshot | null {
    return this.activeTurnSnapshot
      ? { ...this.activeTurnSnapshot, tools: this.activeTurnSnapshot.tools.map((t) => ({ ...t })) }
      : null;
  }

  private projectManagerBranch(sm: SessionManager | null | undefined, fallbackMessages?: readonly any[]): PersistedChatMessage[] {
    const lookupFn = this.lookupDeliveredUserMode.bind(this);
    const baseOpts = {
      markUnresolvedToolsInterrupted: true,
      sessionId: sm?.getSessionId?.() ?? null,
      sessionEntries: sm?.getEntries?.() ?? [],
      lookupDeliveredUserMode: lookupFn,
    };
    const branchEntries = sm?.getBranch?.();
    return Array.isArray(branchEntries)
      ? projectMessages(branchEntries, { ...baseOpts, fromBranchEntries: true })
      : projectMessages(fallbackMessages ?? sm?.buildSessionContext?.().messages ?? [], baseOpts);
  }

  private hasPendingMainQueue(session: any): boolean {
    return this.mainQueueController.hasPendingWithSession(session);
  }

  private commitActiveAssistantSegment(): void {
    const snap = this.activeTurnSnapshot;
    if (!snap || (!snap.thinking && !snap.response && snap.tools.length === 0)) return;
    const committedAssistant: PersistedChatMessage = {
      id: `active-a-${++this.activeTurnCommitSeq}`,
      role: 'assistant',
      content: snap.response,
      ...(snap.thinking ? { thinking: snap.thinking } : {}),
      ...(snap.tools.length > 0 ? { tools: snap.tools.map((t) => ({ ...t })) } : {}),
      timestamp: new Date().toLocaleTimeString(),
    };
    this.activeTurnCommittedMessages.push(committedAssistant);
    this.host.emitEvent('turn_segment_commit', { message: committedAssistant });
    snap.thinking = '';
    snap.response = '';
    snap.tools = [];
  }

  private resolveCompactionSummaryInfo(
    sm: SessionManager | null | undefined,
    rawResult: any,
    reason: CompactionReason,
    focus?: string
  ): CompactionSummaryInfo {
    return resolveCompactionSummaryFromBranch(sm?.getBranch?.() ?? [], rawResult, reason, focus);
  }

  private commitMemorySessionIfNeeded(sm: SessionManager | null | undefined): void {
    if (this.host.sessionMode === 'memory' && sm && this.host.sessionRepository.sessionManagerHasMessages(sm)) {
      this.host.sessionRepository.commitMemorySessionRecord(this.host.getWorkspace(), sm);
    }
  }

  private recordFirstToken(): void {
    if (this.turnTiming && this.turnTiming.firstTokenAt === null) {
      this.turnTiming.firstTokenAt = performance.now();
    }
  }

  private requireRunningMainSession(): any {
    const currentSession = this.host.getCurrentSession();
    if (!this.isRunningTurn || !currentSession) {
      throw new AppError('当前没有运行中的主对话。', 409, 'TURN_NOT_RUNNING');
    }
    return currentSession;
  }

  getTurnSyncState(): TurnSyncState {
    const workspace = this.host.getWorkspace();
    const sessionId = this.host.getSessionManager()?.getSessionId?.() ?? null;
    return {
      workspace,
      isRunning: this.isRunningTurn,
      isCompacting: this.isCompacting,
      queuedCompaction: this.queuedMainCompaction ? { ...this.queuedMainCompaction } : null,
      sessionId,
      activeTurn: this.isRunningTurn ? this.cloneActiveTurnSnapshot() : null,
      pendingQueue: this.getMainQueueState(),
      activeDirectSubagentTaskId: this.activeDirectSubagentTaskId,
      subagentTasks: this.listSubagentTasks(sessionId, SUBAGENT_TASKS_HISTORY_LIMIT),
      tokenUsage: this.getSessionTokenUsage(),
      chatForms: listChatForms(workspace),
    };
  }

  getSessionTokenUsage(): SessionTokenUsageSnapshot {
    const sm = this.host.getSessionManager();
    const currentSession = this.host.getCurrentSession();
    const sessionId = sm?.getSessionId?.() ?? null;
    const entries: any[] = sm?.getEntries?.() ?? [];
    const leafId: string | null = sm?.getLeafId?.() ?? null;
    const translatorMode = this.host.getTranslatorMode();
    const displayModel = currentSession?.model ?? this.host.resolveDisplayModel();
    const modelKey = displayModel
      ? `${displayModel.provider}/${displayModel.id}`
      : '';
    if (
      !this.isRunningTurn &&
      this.cachedTokenUsage &&
      this.cachedTokenUsage.sessionId === sessionId &&
      this.cachedTokenUsage.entryCount === entries.length &&
      this.cachedTokenUsage.leafId === leafId &&
      this.cachedTokenUsage.turnUsageStartEntryIndex === this.turnUsageStartEntryIndex &&
      this.cachedTokenUsage.translatorMode === translatorMode &&
      this.cachedTokenUsage.modelKey === modelKey
    ) {
      return {
        ...this.cachedTokenUsage.snapshot,
        updatedAt: new Date().toISOString(),
      };
    }

    const total = createEmptyTokenBucket();
    const cloud = createEmptyTokenBucket();
    const local = createEmptyTokenBucket();
    const breakdown = {
      main: createEmptyTokenBucket(),
      cloudTranslator: createEmptyTokenBucket(),
      cloudEscalation: createEmptyTokenBucket(),
      roleChecker: createEmptyTokenBucket(),
      smokeVision: createEmptyTokenBucket(),
      otherSubagents: createEmptyTokenBucket(),
      compaction: createEmptyTokenBucket(),
      localMt: createEmptyTokenBucket(),
    };
    const currentCloud = createEmptyTokenBucket();
    const currentLocal = createEmptyTokenBucket();
    let cloudCostUsd = 0;

    const recordCloud = (targetBucket: TokenUsageBucket, rawUsage: any, isCurrentTurn: boolean) => {
      addUsageToBucket(targetBucket, rawUsage);
      addUsageToBucket(cloud, rawUsage);
      addUsageToBucket(total, rawUsage);
      if (isCurrentTurn) {
        addUsageToBucket(currentCloud, rawUsage);
      }
      cloudCostUsd += toSafeNonNegNumber(rawUsage?.cost?.total);
    };

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || typeof entry !== 'object') continue;
      const isCurrentTurn = i >= this.turnUsageStartEntryIndex;

      if (entry.type === 'message' && entry.message?.role === 'assistant' && entry.message.usage) {
        recordCloud(breakdown.main, entry.message.usage, isCurrentTurn);
      } else if (entry.type === 'message' && entry.message?.role === 'toolResult' && entry.message.usage) {
        recordCloud(breakdown.otherSubagents, entry.message.usage, isCurrentTurn);
      } else if ((entry.type === 'compaction' || entry.type === 'branch_summary') && entry.usage) {
        recordCloud(breakdown.compaction, entry.usage, isCurrentTurn);
      } else if (entry.type === 'usage' && entry.usage) {
        const kind = String(entry.kind || '');
        const isEstimated = entry.note === 'estimated';
        if (kind.startsWith('local_mt:')) {
          addUsageToBucket(breakdown.localMt, entry.usage, { estimated: isEstimated });
          addUsageToBucket(local, entry.usage, { estimated: isEstimated });
          addUsageToBucket(total, entry.usage, { estimated: isEstimated });
          if (isCurrentTurn) {
            addUsageToBucket(currentLocal, entry.usage, { estimated: isEstimated });
          }
        } else {
          const targetKey = USAGE_KIND_TO_BREAKDOWN_KEY[kind] ?? 'otherSubagents';
          recordCloud(breakdown[targetKey], entry.usage, isCurrentTurn);
        }
      }
    }

    let live = false;
    if (this.isRunningTurn && this.inFlightMainStreamText.length > 0) {
      const activeKey =
        this.activeTurnSnapshot?.model ||
        (currentSession?.model ? `${currentSession.model.provider}/${currentSession.model.id}` : '');
      const estOut = estimateTextTokens(this.inFlightMainStreamText, detectModelFamily(activeKey));
      if (estOut > 0) {
        const deltaUsage = { input: 0, output: estOut, cacheRead: 0, cacheWrite: 0, totalTokens: estOut };
        const opts = { estimated: true, countCall: false };
        addUsageToBucket(breakdown.main, deltaUsage, opts);
        addUsageToBucket(cloud, deltaUsage, opts);
        addUsageToBucket(total, deltaUsage, opts);
        addUsageToBucket(currentCloud, deltaUsage, opts);
        live = true;
      }
    }

    const contextUsage: SessionTokenUsageSnapshot['contextUsage'] = resolveSessionContextUsage(
      currentSession,
      'main',
      {
        sessionManager: sm,
        ...(displayModel?.id ? { modelId: String(displayModel.id) } : {}),
        ...(typeof displayModel?.contextWindow === 'number' && displayModel.contextWindow > 0
          ? { fallbackContextWindow: displayModel.contextWindow }
          : {}),
      }
    );

    const snapshot: SessionTokenUsageSnapshot = {
      sessionId,
      total,
      cloud,
      local,
      breakdown,
      currentTurn: {
        cloud: currentCloud,
        local: currentLocal,
        totalTokens: currentCloud.totalTokens + currentLocal.totalTokens,
        live,
      },
      contextUsage,
      translatorMode,
      cloudCostUsd: Math.round(cloudCostUsd * 1e8) / 1e8,
      updatedAt: new Date().toISOString(),
    };
    if (!this.isRunningTurn) {
      this.cachedTokenUsage = {
        sessionId,
        entryCount: entries.length,
        leafId,
        turnUsageStartEntryIndex: this.turnUsageStartEntryIndex,
        translatorMode,
        modelKey,
        snapshot,
      };
    }
    return snapshot;
  }

  recordSessionUsage(
    kind: string,
    provider: string,
    model: string,
    usage: Usage,
    options?: { sessionId?: string | null; note?: string }
  ): void {
    const sm = this.host.getSessionManager();
    if (!sm) return;
    if (options?.sessionId && sm.getSessionId() !== options.sessionId) {
      return;
    }
    const safeNote = options?.note ? redactSecrets(options.note, this.host.getAllKnownSecrets()) : undefined;
    sm.appendUsage(kind, provider, model, usage, safeNote);
    this.host.emitEvent('token_usage', this.getSessionTokenUsage());
  }

  recordLocalTranslatorUsage(delta: LocalUsageDelta, sessionId?: string | null): void {
    const input = toSafeNonNegInt(delta.input);
    const output = toSafeNonNegInt(delta.output);
    const rawTotal = toSafeNonNegInt(delta.totalTokens);
    const piUsage: Usage = {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: rawTotal > 0 ? Math.max(rawTotal, input + output) : input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    this.recordSessionUsage('local_mt:translator', 'local_mt', delta.model || 'local', piUsage, {
      sessionId: sessionId !== undefined ? sessionId : (this.host.getSessionManager()?.getSessionId?.() ?? null),
      note: delta.estimated ? 'estimated' : undefined,
    });
  }

  async getSessionHistory(options?: MessageWindowOptions): Promise<SessionHistoryState> {
    await this.host.ensureSessionManager();
    const workspace = this.host.getWorkspace();
    const sm = this.host.getSessionManager();
    const sessionId = sm?.getSessionId?.() ?? null;
    const sessionEntries = sm?.getEntries?.() ?? [];
    const leafId: string | null = sm?.getLeafId?.() ?? null;
    const isActiveRunning = Boolean(
      this.isRunningTurn && this.activeTurnSnapshot && this.activeTurnSnapshot.sessionId === sessionId
    );
    let projected: PersistedChatMessage[];
    if (
      !isActiveRunning &&
      this.cachedProjection &&
      this.cachedProjection.sessionId === sessionId &&
      this.cachedProjection.entryCount === sessionEntries.length &&
      this.cachedProjection.leafId === leafId
    ) {
      projected = this.cachedProjection.messages;
    } else {
      projected = this.projectManagerBranch(sm);
      if (!isActiveRunning) {
        this.cachedProjection = { sessionId, entryCount: sessionEntries.length, leafId, messages: projected };
      }
    }
    const activeCommitted =
      this.activeTurnCommittedMessages.length > 0
        ? this.activeTurnCommittedMessages.map((m) => ({
            ...m,
            ...(m.images?.length ? { images: m.images.map((img) => ({ ...img })) } : {}),
            ...(Array.isArray(m.tools) ? { tools: m.tools.map((t) => ({ ...t })) } : {}),
            ...(m.compaction ? { compaction: { ...m.compaction } } : {}),
          }))
        : [
            {
              id: 'active-user',
              role: 'user' as const,
              content: this.activeTurnPrompt,
              ...(this.activeTurnImages.length > 0
                ? { images: this.activeTurnImages.map((img) => ({ ...img })) }
                : {}),
              timestamp: this.activeTurnStartedAtLabel,
            },
          ];
    const fullMessages = isActiveRunning
      ? [...projected.slice(0, this.turnBaseMessageCount), ...activeCommitted]
      : projected;
    const windowed = sliceMessageWindow(fullMessages, {
      limit: options?.limit,
      before: options?.before,
      defaultLimit: DEFAULT_MESSAGE_WINDOW_LIMIT,
      minTailCount: isActiveRunning ? activeCommitted.length : 0,
    });
    return {
      sessionId,
      persisted: this.host.sessionMode === 'persist',
      workspace,
      messages: windowed.items,
      messageWindow: windowed.window,
      sessions: await this.host.listWorkspaceSessions(),
      isRunning: this.isRunningTurn,
      isCompacting: this.isCompacting,
      queuedCompaction: this.queuedMainCompaction ? { ...this.queuedMainCompaction } : null,
      activeTurn: isActiveRunning ? this.cloneActiveTurnSnapshot() : null,
      pendingQueue: isActiveRunning ? this.getMainQueueState() : { steering: [], followUp: [] },
      activeDirectSubagentTaskId: this.activeDirectSubagentTaskId,
      subagentTasks: this.listSubagentTasks(sessionId, SUBAGENT_TASKS_HISTORY_LIMIT),
      tokenUsage: this.getSessionTokenUsage(),
      chatForms: listChatForms(workspace),
    };
  }

  private maybeEmitLiveTokenUsage(): void {
    const now = Date.now();
    if (now - this.lastLiveUsageEmitMs < 180) {
      return;
    }
    this.lastLiveUsageEmitMs = now;
    this.host.emitEvent('token_usage', this.getSessionTokenUsage());
  }

  handlePiSessionEvent(event: any): void {
    const currentSession = this.host.getCurrentSession();
    const sm = this.host.getSessionManager();

    if (event.type === 'queue_update') {
      if (this.isRunningTurn && !this.mainQueueController.isRebuilding) {
        this.mainQueueController.reconcileWithSession(currentSession);
        this.host.emitEvent('turn_queue_updated', this.mainQueueController.getState());
      }
      return;
    }
    if (event.type === 'message_start' && event.message?.role === 'user') {
      if (!this.isRunningTurn) return;
      this.activeTurnUserMsgCount += 1;
      if (this.activeTurnUserMsgCount === 1) {
        return;
      }
      this.commitActiveAssistantSegment();
      this.setSnapshotPhase('connecting', false);
      this.inFlightMainStreamText = '';

      const rawText = extractText(event.message?.content);
      const images = extractImagesFromContent(event.message?.content);
      const delivered = this.mainQueueController.consumeDelivered(rawText, currentSession);
      const deliveryMode: QueuedMessageMode = delivered?.mode ?? 'steer';
      const displayText = delivered?.text ?? rawText;
      const curSessionId = sm?.getSessionId?.() ?? null;
      this.rememberDeliveredUserMode(curSessionId, event.message?.timestamp, rawText, deliveryMode);
      if (displayText && displayText !== rawText) {
        this.rememberDeliveredUserMode(curSessionId, event.message?.timestamp, displayText, deliveryMode);
      }
      if (displayText.trim() || images.length > 0) {
        const injectedUser: PersistedChatMessage = {
          id: delivered?.id || `active-u-${++this.activeTurnCommitSeq}`,
          role: 'user',
          content: displayText,
          ...(images.length > 0 ? { images } : {}),
          timestamp: formatTimestamp(event.message?.timestamp),
          deliveryMode,
        };
        this.activeTurnCommittedMessages.push(injectedUser);
        this.host.emitEvent('turn_user_injected', { message: injectedUser });
      }
      this.host.emitEvent('turn_queue_updated', this.mainQueueController.getState());
      return;
    }
    if (event.type === 'message_update') {
      const update = event.assistantMessageEvent;
      if (!update) return;

      if (update.type === 'text_delta' || update.type === 'thinking_delta') {
        this.recordFirstToken();
        const isThinking = update.type === 'thinking_delta';
        const safeDelta = redactSecrets(String(update.delta || ''), this.host.getAllKnownSecrets());
        this.inFlightMainStreamText += safeDelta;
        if (this.activeTurnSnapshot) {
          this.setSnapshotPhase(isThinking ? 'thinking' : 'generating', isThinking);
          if (isThinking) this.activeTurnSnapshot.thinking += safeDelta;
          else this.activeTurnSnapshot.response += safeDelta;
        }
        this.host.emitEvent(update.type, { delta: safeDelta });
        this.maybeEmitLiveTokenUsage();
      } else if (update.type === 'toolcall_delta') {
        this.recordFirstToken();
        const safeDelta = redactSecrets(String(update.delta || ''), this.host.getAllKnownSecrets());
        if (safeDelta) {
          this.inFlightMainStreamText += safeDelta;
          this.maybeEmitLiveTokenUsage();
        }
      }
    } else if (event.type === 'tool_execution_start') {
      this.recordFirstToken();
      const safeArgs = redactUnknownValue(event.args, this.host.getAllKnownSecrets());
      const callId = typeof event.toolCallId === 'string' && event.toolCallId ? event.toolCallId : undefined;
      const subagentRole = resolveSubagentRoleForTool(event.toolName, safeArgs);
      if (this.activeTurnSnapshot) {
        this.setSnapshotPhase('tool', false);
        this.activeTurnSnapshot.tools.push({
          ...(callId ? { callId } : {}),
          tool: event.toolName,
          args: safeArgs,
          ...(subagentRole ? { subagentRole } : {}),
        });
      }
      this.host.emitEvent('tool_start', {
        ...(callId ? { callId } : {}),
        tool: event.toolName,
        args: safeArgs,
        ...(subagentRole ? { subagentRole } : {}),
      });
      this.host.emitEvent('token_usage', this.getSessionTokenUsage());
    } else if (event.type === 'tool_execution_end') {
      const safeResult = redactUnknownValue(event.result, this.host.getAllKnownSecrets());
      const callId = typeof event.toolCallId === 'string' && event.toolCallId ? event.toolCallId : undefined;
      const isError = event.isError === true;
      const taskId = typeof safeResult?.details?.taskId === 'string' ? safeResult.details.taskId : undefined;
      const taskIds = Array.isArray(safeResult?.details?.subagentTaskIds)
        ? safeResult.details.subagentTaskIds.map(String)
        : undefined;
      const subRole = typeof safeResult?.details?.role === 'string' ? safeResult.details.role : undefined;
      if (this.activeTurnSnapshot) {
        const target =
          (callId
            ? this.activeTurnSnapshot.tools.find(
                (t) => t.callId === callId && (t.result === undefined || t.result === null)
              )
            : undefined) ??
          this.activeTurnSnapshot.tools.find(
            (t) => t.tool === event.toolName && (t.result === undefined || t.result === null)
          );
        if (target) {
          target.result = safeResult;
          target.isError = isError;
          if (taskId) target.subagentTaskId = taskId;
          if (taskIds && taskIds.length > 0) {
            target.subagentTaskIds = taskIds;
            if (!target.subagentTaskId) target.subagentTaskId = taskIds[taskIds.length - 1];
          }
          if (subRole) target.subagentRole = subRole;
        }
      }
      this.host.emitEvent('tool_end', {
        ...(callId ? { callId } : {}),
        tool: event.toolName,
        result: safeResult,
        isError,
        ...(taskId ? { subagentTaskId: taskId } : {}),
        ...(taskIds ? { subagentTaskIds: taskIds } : {}),
        ...(subRole ? { subagentRole: subRole } : {}),
      });
    } else if (event.type === 'auto_retry_start') {
      if (this.turnTiming) {
        this.turnTiming.retries += 1;
      }
      const attempt = typeof event.attempt === 'number' ? event.attempt : undefined;
      const maxAttempts = typeof event.maxAttempts === 'number' ? event.maxAttempts : undefined;
      const delayMs = typeof event.delayMs === 'number' ? event.delayMs : undefined;
      if (this.activeTurnSnapshot) {
        this.activeTurnSnapshot.isThinking = false;
        this.activeTurnSnapshot.phase = 'retrying';
        this.activeTurnSnapshot.retryAttempt = attempt;
        this.activeTurnSnapshot.retryMaxAttempts = maxAttempts;
      }
      this.host.emitEvent('turn_retry', {
        ...(attempt !== undefined ? { attempt } : {}),
        ...(maxAttempts !== undefined ? { maxAttempts } : {}),
        ...(delayMs !== undefined ? { delayMs } : {}),
      });
    } else if (event.type === 'auto_retry_end') {
      if (event.success === true && this.activeTurnSnapshot?.phase === 'retrying') {
        this.setSnapshotPhase('connecting', this.activeTurnSnapshot.isThinking);
      }
    } else if (event.type === 'message_end' && event.message?.role === 'user') {
      if (this.host.sessionMode === 'memory') {
        this.host.sessionRepository.commitMemorySessionRecord(this.host.getWorkspace(), sm);
      }
      if (this.turnBaseMessageCount === 0) {
        this.host.sessionRepository.invalidateFileMetaCache(sm?.getSessionFile?.());
        this.emitSessionsUpdatedAsync();
      }
    } else if (event.type === 'message_end' && event.message?.role === 'assistant') {
      this.inFlightMainStreamText = '';
      this.lastLiveUsageEmitMs = 0;
      if (event.message.stopReason === 'error') {
        const rawErr = String(event.message.errorMessage || '模型请求返回错误。');
        const cls = classifySubagentError(rawErr, false);
        if (cls.fatalForPool && typeof currentSession?.setAutoRetryEnabled === 'function') {
          currentSession.setAutoRetryEnabled(false);
        }
        this.lastTurnError = redactSecrets(rawErr, this.host.getAllKnownSecrets());
      } else {
        this.lastTurnError = undefined;
      }
    } else if (event.type === 'turn_end') {
      this.host.emitEvent('token_usage', this.getSessionTokenUsage());
    } else if (event.type === 'agent_end') {
      if (this.isRunningTurn && !this.turnAborted && this.lastTurnError && event.willRetry === false) {
        if (this.hasPendingMainQueue(currentSession) && !this.activeTurnRestoredDraft) {
          this.activeTurnRestoredDraft = this.mainQueueController.clearForRestore(currentSession);
          this.host.emitEvent('turn_queue_updated', this.mainQueueController.getState());
        }
      }
    } else if (event.type === 'compaction_start') {
      this.isCompacting = true;
      const reason = this.resolveCompactionReason(event.reason);
      if (reason === 'overflow') {
        this.turnOverflowCompactionAttempted = true;
      }
      const focus = reason === 'manual' ? this.pendingManualCompactionFocus : undefined;
      this.host.emitEvent('compaction_start', {
        reason,
        phase: 'compacting',
        ...(focus ? { focus } : {}),
      });
    } else if (event.type === 'compaction_end') {
      this.isCompacting = false;
      const reason = this.resolveCompactionReason(event.reason);
      const focus = reason === 'manual' ? this.pendingManualCompactionFocus : undefined;
      const errMsg = typeof event.errorMessage === 'string' ? event.errorMessage : undefined;
      const isNoop = isCompactionNoopError(errMsg);

      if (event.result) {
        const summaryInfo = this.resolveCompactionSummaryInfo(sm, event.result, reason, focus);
        this.lastCompletedCompactionInfo = summaryInfo;

        if (this.isRunningTurn) {
          const compactionMsg = buildCompactionChatMessage(summaryInfo);
          if (!this.activeTurnCommittedMessages.some((m) => m.id === compactionMsg.id)) {
            if (this.activeTurnUserMsgCount === 0) {
              // Pre-prompt compaction in _prepareRun occurs before the active user message in the branch
              const firstUserIdx = this.activeTurnCommittedMessages.findIndex((m) => m.id === 'active-user');
              if (firstUserIdx >= 0) {
                this.activeTurnCommittedMessages.splice(firstUserIdx, 0, compactionMsg);
              } else {
                this.activeTurnCommittedMessages.unshift(compactionMsg);
              }
            } else {
              this.commitActiveAssistantSegment();
              this.activeTurnCommittedMessages.push(compactionMsg);
            }
          }
        }

        this.host.emitEvent('compaction_end', { reason, status: 'compacted', result: summaryInfo });
      } else if (event.aborted || Boolean(errMsg && /compaction cancelled/i.test(errMsg))) {
        this.host.emitEvent('compaction_end', { reason, status: 'aborted' });
      } else if (isNoop) {
        this.host.emitEvent('compaction_end', { reason, status: 'noop' });
      } else {
        this.host.emitEvent('compaction_end', {
          reason,
          status: 'error',
          error: errMsg ? redactSecrets(errMsg, this.host.getAllKnownSecrets()) : '上下文压缩失败。',
        });
      }
      this.host.emitEvent('token_usage', this.getSessionTokenUsage());
    }
  }

  private normalizeChatImagesOrThrow(rawImages: unknown): ChatImageAttachment[] {
    try {
      return validateAndNormalizeImageAttachments(rawImages);
    } catch (err: any) {
      throw new AppError(String(err?.message || err || '图片附件校验失败。'), 400);
    }
  }

  private assertModelSupportsImages(model: any, images: readonly ChatImageAttachment[]): void {
    if (images.length > 0 && model && !modelSupportsImageInput(model)) {
      throw new AppError(
        `当前模型 ${model.provider}/${model.id} 不支持图片输入，请先切换至支持视觉的模型。`,
        400,
        'MODEL_NO_VISION'
      );
    }
  }

  isMainTurnRunning(): boolean {
    return Boolean(this.isRunningTurn && this.host.getCurrentSession());
  }

  async upsertTaggedMainTurnMessage(
    tag: string,
    prompt: string,
    mode: QueuedMessageMode,
    options?: { insertIfMissing?: boolean; rawImages?: unknown }
  ): Promise<{ item: QueuedMessageItem | null; replaced: boolean; queue: PendingQueueState }> {
    const images = this.normalizeChatImagesOrThrow(options?.rawImages);
    const trimmed = String(prompt || '').trim();
    if (!trimmed && images.length === 0) {
      throw new AppError('消息内容不能为空。', 400);
    }
    const currentSession = this.host.getCurrentSession();
    if (!this.isRunningTurn || !currentSession) {
      return { item: null, replaced: false, queue: this.getMainQueueState() };
    }
    this.assertModelSupportsImages(currentSession?.model, images);
    const effectivePrompt = trimmed || DEFAULT_IMAGE_ONLY_PROMPT;
    const result = await this.mainQueueController.upsertByTag(
      currentSession,
      tag,
      effectivePrompt,
      mode,
      images,
      { insertIfMissing: options?.insertIfMissing }
    );
    if (result.item) {
      this.host.emitEvent('turn_queue_updated', result.queue);
    }
    return result;
  }

  async enqueueMainTurnMessage(
    prompt: string,
    mode: QueuedMessageMode,
    rawImages?: unknown
  ): Promise<{ item: QueuedMessageItem; queue: PendingQueueState }> {
    const images = this.normalizeChatImagesOrThrow(rawImages);
    const trimmed = String(prompt || '').trim();
    if (!trimmed && images.length === 0) {
      throw new AppError('消息内容不能为空。', 400);
    }
    const currentSession = this.host.getCurrentSession();
    if (!this.isRunningTurn || !currentSession) {
      if (this.activeDirectSubagentTaskId) {
        throw new AppError(
          '当前子代理直接对话正在运行，请前往子代理面板插话或停止。',
          409,
          'CONFLICT_DIRECT_SUBAGENT'
        );
      }
      throw new AppError('当前没有运行中的主对话，请直接发送消息。', 409, 'TURN_NOT_RUNNING');
    }
    this.assertModelSupportsImages(currentSession?.model, images);
    const effectivePrompt = trimmed || DEFAULT_IMAGE_ONLY_PROMPT;
    const result = await this.mainQueueController.enqueue(currentSession, effectivePrompt, mode, images);
    this.host.emitEvent('turn_queue_updated', result.queue);
    return result;
  }

  async switchMainQueueItemMode(itemId: string, mode: QueuedMessageMode): Promise<QueueMutationResult> {
    const res = await this.mainQueueController.switchItemMode(this.requireRunningMainSession(), itemId, mode);
    this.host.emitEvent('turn_queue_updated', res.queue);
    return res;
  }

  async removeMainQueueItem(itemId: string): Promise<QueueMutationResult> {
    const res = await this.mainQueueController.removeItem(this.requireRunningMainSession(), itemId);
    this.host.emitEvent('turn_queue_updated', res.queue);
    return res;
  }

  async clearMainQueue(): Promise<{
    cleared: PendingQueueState;
    restoredDraft: RestoredDraftPayload | null;
    queue: PendingQueueState;
  }> {
    const currentSession = this.host.getCurrentSession();
    if (!this.isRunningTurn || !currentSession) {
      return {
        cleared: { steering: [], followUp: [] },
        restoredDraft: null,
        queue: { steering: [], followUp: [] },
      };
    }
    const res = await this.mainQueueController.clearAll(currentSession);
    this.host.emitEvent('turn_queue_updated', res.queue);
    return res;
  }

  async enqueueSubagentMessage(
    taskId: string,
    message: string,
    mode: QueuedMessageMode,
    rawImages?: unknown
  ): Promise<{ taskId: string; threadId: string; item: QueuedMessageItem; queue: PendingQueueState }> {
    const images = this.normalizeChatImagesOrThrow(rawImages);
    const trimmed = String(message || '').trim();
    if (!trimmed && images.length === 0) {
      throw new AppError('消息内容不能为空。', 400);
    }
    try {
      return await this.host.subagentManager.enqueueTaskMessage(
        this.host.getWorkspace(),
        taskId,
        trimmed || DEFAULT_IMAGE_ONLY_PROMPT,
        mode,
        images
      );
    } catch (err: any) {
      if (err?.code === 'MODEL_NO_VISION') {
        throw new AppError(String(err.message || err), 400, 'MODEL_NO_VISION');
      }
      throw err;
    }
  }

  async switchSubagentQueueItemMode(
    taskId: string,
    itemId: string,
    mode: QueuedMessageMode
  ): Promise<QueueMutationResult & { taskId: string; threadId: string }> {
    return this.host.subagentManager.switchTaskQueueItemMode(
      this.host.getWorkspace(),
      taskId,
      itemId,
      mode
    );
  }

  async removeSubagentQueueItem(
    taskId: string,
    itemId: string
  ): Promise<QueueMutationResult & { taskId: string; threadId: string }> {
    return this.host.subagentManager.removeTaskQueueItem(this.host.getWorkspace(), taskId, itemId);
  }

  async clearSubagentQueue(taskId: string): Promise<{
    taskId: string;
    threadId: string;
    cleared: PendingQueueState;
    restoredDraft: RestoredDraftPayload | null;
    queue: PendingQueueState;
  }> {
    return this.host.subagentManager.clearTaskQueue(this.host.getWorkspace(), taskId);
  }

  async compactMainSession(focus?: string): Promise<CompactSessionResult> {
    const cleanFocus = typeof focus === 'string' && focus.trim() ? focus.trim() : undefined;
    if (this.directSubagentLock || this.activeDirectSubagentTaskId) {
      throw new AppError(
        '当前子代理直接对话正在运行，请先等待完成或前往子代理面板执行 /compact。',
        409,
        'CONFLICT_DIRECT_SUBAGENT'
      );
    }

    if (this.isRunningTurn) {
      this.queuedMainCompaction = cleanFocus ? { focus: cleanFocus } : {};
      this.host.emitEvent('compaction_queued', {
        queued: true,
        ...(cleanFocus ? { focus: cleanFocus } : {}),
      });
      return {
        ok: true,
        status: 'queued',
        ...(cleanFocus ? { focus: cleanFocus } : {}),
        message: '已排入队尾，将在当前回合完成后自动执行上下文压缩。',
      };
    }

    if (this.turnLock || this.isCompacting) {
      throw new AppError('当前正在执行会话操作或上下文压缩，请稍后再试。', 409, 'CONFLICT');
    }

    this.turnLock = true;
    this.pendingManualCompactionFocus = cleanFocus;
    this.lastCompletedCompactionInfo = null;
    const prevTurnUsageStartEntryIndex = this.turnUsageStartEntryIndex;
    try {
      await this.host.initSession();
      const currentSession = this.host.getCurrentSession();
      if (!currentSession?.model) {
        throw new AppError('当前尚未选择可用模型，无法执行上下文压缩。', 400);
      }
      this.host.syncMainCompactionSettings();
      const sm = this.host.getSessionManager();
      if (!this.isRunningTurn) {
        this.turnUsageStartEntryIndex = sm?.getEntries?.().length ?? 0;
      }
      const compactRes = await currentSession.compact(cleanFocus);
      const summaryInfo =
        this.lastCompletedCompactionInfo ??
        this.resolveCompactionSummaryInfo(sm, compactRes, 'manual', cleanFocus);

      this.commitMemorySessionIfNeeded(sm);
      return {
        ok: true,
        status: 'compacted',
        result: summaryInfo,
        tokenUsage: this.getSessionTokenUsage(),
        ...(cleanFocus ? { focus: cleanFocus } : {}),
      };
    } catch (err: any) {
      if (!this.lastCompletedCompactionInfo && !this.isRunningTurn) {
        this.turnUsageStartEntryIndex = prevTurnUsageStartEntryIndex;
      }
      const msg = String(err?.message || err || '');
      if (isCompactionNoopError(msg)) {
        return {
          ok: true,
          status: 'noop',
          message: '当前对话较短，暂无可压缩的上下文。',
          tokenUsage: this.getSessionTokenUsage(),
        };
      }
      if (err instanceof AppError) throw err;
      throw new AppError(redactSecrets(msg, this.host.getAllKnownSecrets()), 500);
    } finally {
      this.pendingManualCompactionFocus = undefined;
      this.lastCompletedCompactionInfo = null;
      this.turnLock = false;
    }
  }

  async compactSubagent(taskId: string, focus?: string): Promise<SubagentCompactResult> {
    try {
      return await this.host.subagentManager.compactTask(this.host.getWorkspace(), taskId, focus);
    } catch (err: any) {
      if (err instanceof AppError) throw err;
      const msg = String(err?.message || err || 'Failed to compact subagent session');
      for (const [prefix, status, code] of COMPACT_SUBAGENT_ERROR_PREFIXES) {
        if (msg.startsWith(prefix)) {
          throw new AppError(msg.slice(prefix.length).trim(), status, code);
        }
      }
      throw err;
    }
  }

  async abortTurnWithResult(): Promise<{ aborted: boolean; restoredDraft: RestoredDraftPayload | null }> {
    const currentSession = this.host.getCurrentSession();
    if (!this.isRunningTurn || !currentSession) {
      if (this.turnLock) {
        this.turnAborted = true;
        this.activeTurnAbortController?.abort('主会话已手动中止任务。');
        this.host.subagentManager.abortActiveTasks('主会话已手动中止任务。');
        return { aborted: true, restoredDraft: null };
      }
      if (this.isCompacting && currentSession) {
        currentSession.abortCompaction?.();
        return { aborted: true, restoredDraft: null };
      }
      const directRes = this.abortDirectSubagentTaskWithResult(undefined, '用户已手动中止子代理对话。');
      if (directRes.aborted) {
        return directRes;
      }
      if (this.host.isWorkbenchTranslating()) {
        this.host.abortWorkbenchBatchTranslation();
        return { aborted: true, restoredDraft: null };
      }
      if (this.host.subagentManager.hasActiveTasks()) {
        this.host.subagentManager.abortActiveTasks('用户已手动中止子代理任务。');
        return { aborted: true, restoredDraft: null };
      }
      return { aborted: false, restoredDraft: null };
    }
    this.turnAborted = true;
    if (this.queuedMainCompaction) {
      this.queuedMainCompaction = null;
      this.host.emitEvent('compaction_queued', { queued: false });
    }
    const hadPending = this.hasPendingMainQueue(currentSession);
    if (!this.activeTurnRestoredDraft && hadPending) {
      this.activeTurnRestoredDraft = this.mainQueueController.clearForRestore(currentSession);
    } else {
      safeInvoke(() => currentSession.clearQueue?.());
      this.mainQueueController.reset();
    }
    const restoredDraft = this.activeTurnRestoredDraft;
    if (hadPending || restoredDraft) {
      this.host.emitEvent('turn_queue_updated', this.mainQueueController.getState());
    }
    this.activeTurnAbortController?.abort('主会话已手动中止任务。');
    this.host.subagentManager.abortActiveTasks('主会话已手动中止任务。');
    safeInvoke(() => currentSession.abortRetry?.());
    safeInvoke(() => currentSession.abortCompaction?.());
    safeInvoke(() => currentSession.abortBash?.());
    const sessionAbortPromise = Promise.resolve(currentSession.abort()).catch(() => {});
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        sessionAbortPromise,
        new Promise<void>((resolve) => {
          graceTimer = setTimeout(resolve, 2000);
          graceTimer.unref?.();
        }),
      ]);
    } finally {
      if (graceTimer) {
        clearTimeout(graceTimer);
      }
    }
    return { aborted: true, restoredDraft };
  }

  async abortTurn(): Promise<boolean> {
    const res = await this.abortTurnWithResult();
    return res.aborted;
  }

  abortDirectSubagentTaskWithResult(
    taskId?: string,
    reason = '用户已手动中止子代理对话。'
  ): { aborted: boolean; restoredDraft: RestoredDraftPayload | null } {
    const cleanId = taskId?.trim();
    if (cleanId) {
      const subRes = this.host.subagentManager.abortTaskWithResult(cleanId, reason);
      let aborted = subRes.aborted;
      if (this.activeDirectSubagentTaskId === cleanId) {
        this.clearActiveDirectSubagent(reason, true);
        aborted = true;
      }
      if (this.host.isWorkbenchTranslating()) {
        const snap = this.host.subagentManager.getTask(this.host.getWorkspace(), cleanId);
        if (snap?.role === 'translator') {
          this.host.abortWorkbenchBatchTranslation();
          aborted = true;
        }
      }
      return { aborted, restoredDraft: subRes.restoredDraft };
    }
    if (this.activeDirectSubagentTaskId) {
      const subRes = this.host.subagentManager.abortTaskWithResult(this.activeDirectSubagentTaskId, reason);
      this.clearActiveDirectSubagent(reason, true);
      return { aborted: subRes.aborted || true, restoredDraft: subRes.restoredDraft };
    }
    if (this.host.subagentManager.hasActiveTasks()) {
      this.host.subagentManager.abortActiveTasks(reason);
      return { aborted: true, restoredDraft: null };
    }
    return { aborted: false, restoredDraft: null };
  }

  abortDirectSubagentTask(taskId?: string, reason = '用户已手动中止子代理对话。'): boolean {
    return this.abortDirectSubagentTaskWithResult(taskId, reason).aborted;
  }

  private async syncDirectSubagentSummaryToMain(params: {
    role: string;
    taskId: string;
    threadId: string;
    priorSessionId: string | null;
    workspace: string;
    userMessage: string;
    status: 'completed' | 'error' | 'aborted';
    replyPreview: string;
    artifacts: string[];
    userSteeredNotes?: SubagentUserSteerNote[];
    error?: string;
  }): Promise<void> {
    const currentSession = this.host.getCurrentSession();
    if (!currentSession?.sendCustomMessage) return;
    if (workspaceKey(this.host.getWorkspace()) !== workspaceKey(params.workspace)) return;
    const currentSessionId = this.host.getSessionManager()?.getSessionId?.() ?? null;
    if (params.priorSessionId && currentSessionId && params.priorSessionId !== currentSessionId) {
      return;
    }
    const secrets = this.host.getAllKnownSecrets();
    const compactText = (raw: string, cap: number) => {
      const cleaned = redactSecrets(String(raw || '').replace(/\s+/g, ' ').trim(), secrets);
      return cleaned.length <= cap ? cleaned : `${cleaned.slice(0, cap)}…`;
    };
    const lines = [
      '[子代理直接对话同步 / Direct Subagent Sync]',
      `role=${params.role} threadId=${params.threadId} taskId=${params.taskId} status=${params.status}`,
      `用户直接提问: ${compactText(params.userMessage, 320)}`,
    ];
    if (params.userSteeredNotes && params.userSteeredNotes.length > 0) {
      const steerNotesText = params.userSteeredNotes
        .slice(-4)
        .map((n) => `${n.mode === 'steer' ? '插话' : '排队'}: ${compactText(n.text, 120)}`)
        .join(' | ');
      lines.push(`运行中追加指令(${params.userSteeredNotes.length}): ${compactText(steerNotesText, 320)}`);
    }
    if (params.replyPreview.trim()) {
      lines.push(`子代理回复摘要: ${compactText(params.replyPreview, 800)}`);
    }
    if (params.artifacts.length > 0) {
      lines.push(`相关产物: ${params.artifacts.slice(-8).join(', ')}`);
    }
    if (params.error) {
      lines.push(`状态说明: ${compactText(params.error, 260)}`);
    }
    const summaryText = compactText(lines.join('\n'), 1600);
    try {
      await currentSession.sendCustomMessage(
        {
          customType: 'papercup_subagent_direct_sync',
          content: summaryText,
          display: false,
          details: {
            role: params.role,
            taskId: params.taskId,
            threadId: params.threadId,
            status: params.status,
            ...(params.userSteeredNotes && params.userSteeredNotes.length > 0
              ? { userSteerCount: params.userSteeredNotes.length }
              : {}),
          },
        },
        { triggerTurn: false }
      );
    } catch {
      // Non-fatal: direct subagent turn completed even if main session sync injection fails
    }
  }

  async startDirectSubagentMessage(
    taskId: string,
    message: string,
    rawImages?: unknown
  ): Promise<{ taskId: string; threadId: string; status: 'started' }> {
    if (this.host.isWorkspaceBusy()) {
      throw new AppError('当前主对话或子代理正在运行，请等待完成或先中止后再发送。', 409, 'CONFLICT');
    }
    const images = this.normalizeChatImagesOrThrow(rawImages);
    const trimmedMessage = String(message || '').trim();
    if (!trimmedMessage && images.length === 0) {
      throw new AppError('消息内容不能为空。', 400);
    }
    const effectiveMessage = trimmedMessage || DEFAULT_IMAGE_ONLY_PROMPT;
    const cleanTaskId = taskId.trim();
    const cwd = this.host.getWorkspace();
    const priorSnap = this.host.subagentManager.getTask(cwd, cleanTaskId);
    if (!priorSnap) {
      throw new AppError(`未找到子代理任务 ${cleanTaskId}`, 404, 'NOT_FOUND');
    }
    if (priorSnap.role === 'translator') {
      throw new AppError('translator 为批量译文工作角色，不支持直接聊天交互。', 400);
    }

    this.directSubagentLock = true;
    try {
      await this.host.initSession();
      if (this.isRunningTurn || this.turnLock || this.activeDirectSubagentTaskId) {
        throw new AppError('当前主对话或子代理正在运行，请等待完成或先中止后再发送。', 409, 'CONFLICT');
      }
      if (workspaceKey(this.host.getWorkspace()) !== workspaceKey(cwd)) {
        throw new AppError('工作区已切换，请重新打开子代理会话。', 409, 'CONFLICT');
      }
      const currentSession = this.host.getCurrentSession();
      const subagentExecCfg = this.host.resolveSubagentExecutionConfig(priorSnap.role, cwd);
      this.assertModelSupportsImages(subagentExecCfg.model ?? currentSession?.model, images);

      const safeRoleSlug = priorSnap.role.replace(/[^A-Za-z0-9_-]+/g, '_') || 'subagent';
      const nextTaskId = `subtask-${safeRoleSlug}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const threadId = priorSnap.threadId || priorSnap.taskId;
      const sessionId = this.host.getSessionManager()?.getSessionId?.() ?? priorSnap.sessionId ?? null;
      const controller = new AbortController();

      this.activeDirectSubagentTaskId = nextTaskId;
      this.activeDirectSubagentAbortController = controller;
      this.host.emitEvent('sync_state', this.getTurnSyncState());

      void (async () => {
        try {
          const result = await this.host.subagentManager.runSubagentWithMetrics(
            priorSnap.role,
            effectiveMessage,
            {
              cwd,
              signal: controller.signal,
              model: subagentExecCfg.model,
              modelRuntime: this.host.getCurrentSession()?.modelRuntime,
              resolveModelById: (spec) => this.host.resolveConfiguredModelById(spec),
              ...(subagentExecCfg.thinkingLevel ? { thinkingLevel: subagentExecCfg.thinkingLevel } : {}),
              getKnownSecrets: () => this.host.getAllKnownSecrets(),
              sessionId,
              taskId: nextTaskId,
              resumeTaskId: priorSnap.taskId,
              origin: 'direct_user',
              ...(images.length > 0 ? { images } : {}),
              recordDiagnostics: this.host.sessionMode === 'persist',
              onStreamDelta: (ev) => this.host.emitEvent('subagent_stream_delta', ev),
            }
          );
          await this.syncDirectSubagentSummaryToMain({
            role: priorSnap.role,
            taskId: result.taskId,
            threadId: result.snapshot.threadId || threadId,
            priorSessionId: sessionId,
            workspace: cwd,
            userMessage: effectiveMessage,
            status: 'completed',
            replyPreview: result.text || result.snapshot.responsePreview || '',
            artifacts: result.snapshot.artifacts ?? [],
            userSteeredNotes: result.userSteeredNotes,
          });
        } catch (err: any) {
          const errSnap =
            (err?.snapshot as SubagentTaskSnapshot | undefined) ??
            this.host.subagentManager.getTask(cwd, nextTaskId);
          const errStatus: 'error' | 'aborted' =
            err?.metrics?.status === 'aborted' || errSnap?.status === 'aborted' ? 'aborted' : 'error';
          await this.syncDirectSubagentSummaryToMain({
            role: priorSnap.role,
            taskId: nextTaskId,
            threadId: errSnap?.threadId || threadId,
            priorSessionId: sessionId,
            workspace: cwd,
            userMessage: effectiveMessage,
            status: errStatus,
            replyPreview: errSnap?.responsePreview || '',
            artifacts: errSnap?.artifacts ?? [],
            userSteeredNotes: Array.isArray(err?.userSteeredNotes) ? err.userSteeredNotes : undefined,
            error: String(err?.message || errSnap?.error || err),
          });
        } finally {
          if (this.activeDirectSubagentTaskId === nextTaskId) {
            this.activeDirectSubagentTaskId = null;
            this.activeDirectSubagentAbortController = null;
          }
          this.host.invalidateWorkspaceCaches(cwd);
          this.host.emitEvent('token_usage', this.getSessionTokenUsage());
          this.host.emitEvent('sync_state', this.getTurnSyncState());
        }
      })();

      return {
        taskId: nextTaskId,
        threadId,
        status: 'started',
      };
    } finally {
      this.directSubagentLock = false;
    }
  }

  private readWorkspaceJson(relPath: string): any | null {
    return readWorkspaceJsonSafe(this.host.getWorkspace(), relPath);
  }

  private detectInterruptedTurnTail(
    rawMessages: readonly any[]
  ): { tailStartMs: number; tailSignature: string } | null {
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) return null;

    const toolResultIds = new Set<string>();
    for (let i = rawMessages.length - 1; i >= 0; i--) {
      const msg = rawMessages[i];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string' && msg.toolCallId) {
        toolResultIds.add(msg.toolCallId);
      }
      if (msg.role === 'assistant' && msg.stopReason === 'stop') {
        break;
      }
    }

    let hasAbnormalTail = false;
    let earliestUserMs = Number.POSITIVE_INFINITY;
    let earliestAnyMs = Number.POSITIVE_INFINITY;

    for (let i = rawMessages.length - 1; i >= 0; i--) {
      const msg = rawMessages[i];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role === 'custom' && msg.customType === 'papercup_interruption_context') {
        return null;
      }
      if (msg.role === 'assistant' && msg.stopReason === 'stop') {
        break;
      }
      const ts = typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp) ? msg.timestamp : 0;
      if (ts > 0) earliestAnyMs = Math.min(earliestAnyMs, ts);
      if (msg.role === 'user' && ts > 0) {
        earliestUserMs = Math.min(earliestUserMs, ts);
      }
      if (msg.role === 'assistant') {
        if (msg.stopReason === 'aborted' || msg.stopReason === 'error') {
          hasAbnormalTail = true;
        }
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        for (const block of blocks) {
          if (block?.type === 'toolCall' && typeof block.id === 'string' && !toolResultIds.has(block.id)) {
            hasAbnormalTail = true;
          }
        }
      } else if (msg.role === 'toolResult' && msg.isError === true) {
        const d = msg.details;
        if (d?.interrupted === true || d?.status === 'aborted' || d?.status === 'interrupted') {
          hasAbnormalTail = true;
        }
      }
    }

    if (!hasAbnormalTail) return null;
    const tailStartMs = Number.isFinite(earliestUserMs)
      ? earliestUserMs
      : Number.isFinite(earliestAnyMs)
        ? earliestAnyMs
        : 0;
    const last = rawMessages[rawMessages.length - 1];
    return {
      tailStartMs,
      tailSignature: `${rawMessages.length}:${last?.timestamp ?? 0}:${last?.role ?? ''}`,
    };
  }

  private buildInterruptionRecoveryNote(sessionId: string | null, tailStartMs: number): string | null {
    const workspace = this.host.getWorkspace();
    const lines: string[] = [];

    if (sessionId) {
      const recentFailed = this.host.subagentManager
        .listTasks(workspace, sessionId)
        .filter((t) => {
          if (t.status !== 'aborted' && t.status !== 'error') return false;
          const actMs = Date.parse(t.endedAt || t.lastActivityAt || t.startedAt);
          return !tailStartMs || Number.isNaN(actMs) || actMs >= tailStartMs - 1000;
        })
        .slice(0, 4);

      for (const task of recentFailed) {
        const detail = this.host.subagentManager.getTask(workspace, task.taskId);
        const artifacts = (detail?.artifacts ?? []).slice(0, 6);
        const reason = redactSecrets(String(task.error || task.status), this.host.getAllKnownSecrets()).slice(
          0,
          140
        );
        const parts = [
          `subagent=${task.role}`,
          `status=${task.status}`,
          ...(task.interruptKind ? [`kind=${task.interruptKind}`] : []),
          `stage=${task.stage}`,
          `taskId=${task.taskId}`,
        ];
        if (task.lastProgressSummary) parts.push(`progress="${task.lastProgressSummary}"`);
        if (artifacts.length > 0) parts.push(`artifacts=[${artifacts.join(', ')}]`);
        if (reason) parts.push(`reason="${reason}"`);
        lines.push(`- ${parts.join(' ')}`);
      }
    }

    const postQaDoc = this.readWorkspaceJson(WORKSPACE_POST_QA_REPORT_REL);
    if (
      postQaDoc &&
      (postQaDoc.interrupted ||
        Number(postQaDoc.roleCheckerPendingChunks || 0) > 0 ||
        Number(postQaDoc.roleCheckerErrors || 0) > 0)
    ) {
      const reviewed = Number(postQaDoc.roleCheckerChunksReviewed || 0);
      const pending = Number(postQaDoc.roleCheckerPendingChunks || 0);
      const total = Number(postQaDoc.roleCheckerChunksTotal ?? reviewed + pending);
      const errs = Number(postQaDoc.roleCheckerErrors || 0);
      const kind = postQaDoc.interruptKind ? ` kind=${postQaDoc.interruptKind}` : '';
      lines.push(
        `- post_qa: status=${postQaDoc.interrupted ? 'interrupted' : 'partial'}${kind} reviewed=${reviewed}/${total} pending=${pending} errors=${errs} state=${WORKSPACE_POST_QA_STATE_REL} -> 直接调用 vn_post_qa_parallel 续检剩余分片，严禁传 skipRoleChecker=true 或手动替代 role-checker`
      );
    }

    const qaEnhanceEffective = this.host.getQaEnhanceEffective();
    const storyTreeDoc = this.readWorkspaceJson(WORKSPACE_STORY_TREE_REL);
    const hasPersonaFile = fs.existsSync(resolveWorkspacePaths(workspace).personaFile);
    if (storyTreeDoc && (!storyTreeDoc.tree || !hasPersonaFile)) {
      const cachedChunks =
        storyTreeDoc.chunks && typeof storyTreeDoc.chunks === 'object'
          ? Object.keys(storyTreeDoc.chunks).length
          : 0;
      lines.push(
        `- build_persona: qa_enhance=${qaEnhanceEffective.enabled ? 'enabled' : 'disabled'} cached_chunks=${cachedChunks} has_tree=${Boolean(storyTreeDoc.tree)} has_persona=${hasPersonaFile} state=${WORKSPACE_STORY_TREE_REL} -> 直接调用 vn_build_persona 续跑剩余剧情分片并生成 ${WORKSPACE_PERSONA_REL}`
      );
    } else if (qaEnhanceEffective.enabled && lines.length > 0) {
      lines.push(
        `- qa_enhance: enabled=true autoApplyFixes=${qaEnhanceEffective.autoApplyFixes} has_tree=${Boolean(storyTreeDoc?.tree)} has_persona=${hasPersonaFile}`
      );
    }

    const progressDoc = this.readWorkspaceJson(WORKSPACE_PROGRESS_REL);
    const summary = progressDoc?.summary;
    const totalBatches = Number(summary?.total_batches || 0);
    const pendingBatches = Number(summary?.pending_batches || 0);
    const qaFailed = Number(summary?.qa_failed || 0);
    if (totalBatches > 0 && (pendingBatches > 0 || qaFailed > 0)) {
      const done = Number(summary?.saved_pending_qa || 0) + Number(summary?.qa_passed || 0);
      lines.push(
        `- translate_batches: saved=${done}/${totalBatches} pending=${pendingBatches} qa_failed=${qaFailed} -> 直接调用 vn_translate_batches 续译未完成/失败批次`
      );
    }

    if (lines.length === 0) return null;
    return [
      '[系统中断恢复上下文 / Interruption Recovery Context]',
      '检测到上一回合发生异常中断或错误，以下是磁盘已持久化检查点与子 Agent 状态：',
      ...lines,
      '请直接基于以上已落盘状态继续未完成环节，避免在主会话重复扫描或跳过未完成的子 Agent 步骤。',
    ].join('\n');
  }

  private async injectInterruptionRecoveryIfNeeded(rawBefore: readonly any[]): Promise<void> {
    const currentSession = this.host.getCurrentSession();
    if (!currentSession?.sendCustomMessage) return;
    const tail = this.detectInterruptedTurnTail(rawBefore);
    if (!tail) return;
    const sessionId = this.host.getSessionManager()?.getSessionId?.() ?? null;
    const noteText = this.buildInterruptionRecoveryNote(sessionId, tail.tailStartMs);
    if (!noteText) return;
    await currentSession.sendCustomMessage(
      {
        customType: 'papercup_interruption_context',
        content: noteText,
        display: false,
        details: { tailSignature: tail.tailSignature },
      },
      { triggerTurn: false }
    );
  }

  private acquireTurnLockAndValidate(
    prompt: string,
    rawImages?: unknown
  ): { effectivePrompt: string; normalizedImages: ChatImageAttachment[] } {
    if (this.isRunningTurn || this.turnLock) {
      throw new AppError('A turn is already in progress.', 409);
    }
    if (this.directSubagentLock || this.activeDirectSubagentTaskId) {
      throw new AppError('A direct subagent conversation turn is already in progress.', 409);
    }
    const normalizedImages = this.normalizeChatImagesOrThrow(rawImages);
    const rawPrompt = typeof prompt === 'string' ? prompt : '';
    if (!rawPrompt.trim() && normalizedImages.length === 0) {
      throw new AppError('Missing prompt', 400);
    }
    this.turnAborted = false;
    this.turnLock = true;
    return { effectivePrompt: rawPrompt.trim() ? rawPrompt : DEFAULT_IMAGE_ONLY_PROMPT, normalizedImages };
  }

  async startTurn(prompt: string, options?: { model?: string; images?: unknown }): Promise<void> {
    const { effectivePrompt, normalizedImages } = this.acquireTurnLockAndValidate(prompt, options?.images);
    const requestedModel = options?.model?.trim();
    try {
      await this.host.initSession();
      if (requestedModel && !this.host.isSameModelRef(this.host.getCurrentSession()?.model, requestedModel)) {
        await this.host.selectModelInternal(requestedModel);
      }
      this.assertModelSupportsImages(this.host.getCurrentSession()?.model, normalizedImages);
    } catch (err) {
      this.turnLock = false;
      this.turnAborted = false;
      throw err;
    }

    if (this.turnAborted) {
      this.turnLock = false;
      this.turnAborted = false;
      this.host.emitEvent('turn_finished', { status: 'aborted' });
      return;
    }

    this.runLockedTurn(effectivePrompt, {
      model: requestedModel,
      images: normalizedImages,
      modelPrevalidated: true,
    }).catch((err) => {
      console.error('Turn execution error:', err);
    });
  }

  async executeTurn(prompt: string, options?: { model?: string; images?: unknown }): Promise<void> {
    const { effectivePrompt, normalizedImages } = this.acquireTurnLockAndValidate(prompt, options?.images);
    return this.runLockedTurn(effectivePrompt, {
      model: options?.model?.trim(),
      images: normalizedImages,
      modelPrevalidated: false,
    });
  }

  private async runLockedTurn(
    prompt: string,
    options: { model?: string; images?: ChatImageAttachment[]; modelPrevalidated?: boolean }
  ): Promise<void> {
    const turnStartedAt = performance.now();
    const requestedModel = options.model?.trim();
    const normalizedImages = Array.isArray(options.images) ? options.images : [];
    try {
      await this.host.initSession();
      const currentSession = this.host.getCurrentSession();
      if (typeof currentSession?.setAutoRetryEnabled === 'function') {
        currentSession.setAutoRetryEnabled(true);
      }
      if (this.host.getPendingSkillReload() && currentSession?.reload) {
        await currentSession.reload();
        this.host.clearPendingSkillReload();
      }
      if (
        !options.modelPrevalidated &&
        requestedModel &&
        !this.host.isSameModelRef(currentSession?.model, requestedModel)
      ) {
        await this.host.selectModelInternal(requestedModel);
      }
      if (!options.modelPrevalidated) {
        this.assertModelSupportsImages(this.host.getCurrentSession()?.model, normalizedImages);
      }

      const sm = this.host.getSessionManager();
      const rawBefore = sm?.buildSessionContext?.().messages ?? [];
      await this.injectInterruptionRecoveryIfNeeded(rawBefore);
      this.turnBaseMessageCount = this.projectManagerBranch(sm, rawBefore).length;
      this.activeTurnAbortController = new AbortController();
      this.activeTurnPrompt = prompt;
      this.activeTurnImages = normalizedImages.map((img) => ({ ...img }));
      this.activeTurnStartedAtLabel = new Date().toLocaleTimeString();
      this.mainQueueController.reset();
      try {
        this.host.getCurrentSession()?.clearQueue?.();
      } catch {
        // Ignore pre-turn queue cleanup error
      }
      applyPaperCupQueueModes(undefined, this.host.getCurrentSession());
      this.activeTurnCommittedMessages = [
        {
          id: 'active-user',
          role: 'user',
          content: prompt,
          ...(this.activeTurnImages.length > 0
            ? { images: this.activeTurnImages.map((img) => ({ ...img })) }
            : {}),
          timestamp: this.activeTurnStartedAtLabel,
        },
      ];
      this.activeTurnUserMsgCount = 0;
      this.activeTurnCommitSeq = 0;
      this.activeTurnRestoredDraft = null;

      const activeModel = this.host.getCurrentSession()?.model;
      const activeModelKey = activeModel ? `${activeModel.provider}/${activeModel.id}` : requestedModel;
      this.activeTurnSnapshot = {
        sessionId: sm?.getSessionId?.() ?? null,
        model: activeModelKey || null,
        isThinking: false,
        phase: 'connecting',
        thinking: '',
        response: '',
        tools: [],
        startedAt: new Date().toISOString(),
      };

      if (this.turnAborted) {
        this.turnLock = false;
        this.isRunningTurn = false;
        this.turnAborted = false;
        this.activeTurnAbortController = null;
        this.activeTurnSnapshot = null;
        this.activeTurnImages = [];
        this.host.emitEvent('turn_finished', { status: 'aborted' });
        return;
      }

      this.isRunningTurn = true;
      this.lastTurnError = undefined;
      this.turnOverflowCompactionAttempted = false;
      this.turnUsageStartEntryIndex = sm?.getEntries?.().length ?? 0;
      this.inFlightMainStreamText = '';
      this.lastLiveUsageEmitMs = 0;

      this.host.emitEvent('token_usage', this.getSessionTokenUsage());
      this.host.emitEvent('turn_queue_updated', this.mainQueueController.getState());
      this.host.emitEvent('turn_started', {
        prompt,
        model: activeModelKey,
        ...(normalizedImages.length > 0 ? { imageCount: normalizedImages.length } : {}),
      });

      const promptCalledAt = performance.now();
      this.turnTiming = {
        startedAt: turnStartedAt,
        promptCalledAt,
        firstTokenAt: null,
        retries: 0,
        modelKey: activeModelKey || 'unknown',
      };
    } catch (preflightErr) {
      this.turnLock = false;
      this.isRunningTurn = false;
      this.activeTurnAbortController = null;
      this.activeTurnSnapshot = null;
      this.activeTurnImages = [];
      throw preflightErr;
    }

    let turnErrored = false;
    try {
      const currentSession = this.host.getCurrentSession();
      const sm = this.host.getSessionManager();
      await currentSession.prompt(
        prompt,
        normalizedImages.length > 0 ? { images: toPiImageContents(normalizedImages) } : undefined
      );

      // Bounded single-shot overflow recovery for Chinese / custom-gateway overflow messages
      // that Pi SDK's built-in isContextOverflow did not recognize.
      if (
        !this.turnAborted &&
        this.lastTurnError &&
        isPaperCupContextOverflow(this.lastTurnError) &&
        !this.turnOverflowCompactionAttempted
      ) {
        this.turnOverflowCompactionAttempted = true;
        await runOverflowCompactionRecovery({
          session: currentSession,
          sessionManager: sm,
          isAborted: () => this.turnAborted,
          setReasonOverride: (r) => {
            this.pendingCompactionReasonOverride = r;
          },
          onBeforeResume: () => {
            this.lastTurnError = undefined;
            if (this.activeTurnSnapshot) {
              this.activeTurnSnapshot.phase = 'connecting';
              this.activeTurnSnapshot.isThinking = false;
              this.activeTurnSnapshot.thinking = '';
              this.activeTurnSnapshot.response = '';
            }
          },
        });
      }

      if (!this.turnAborted && this.lastTurnError) {
        turnErrored = true;
        this.handleFailedTurnError(currentSession, this.lastTurnError);
      } else if (!this.turnAborted && !this.lastTurnError && this.queuedMainCompaction) {
        const queued = this.queuedMainCompaction;
        this.queuedMainCompaction = null;
        this.host.emitEvent('compaction_queued', { queued: false });
        this.pendingManualCompactionFocus = queued.focus;
        try {
          await currentSession.compact(queued.focus);
        } catch {
          // Non-fatal: noop or failed post-turn compaction is already reported via compaction_end SSE
        } finally {
          this.pendingManualCompactionFocus = undefined;
        }
      }
    } catch (error: any) {
      if (!this.turnAborted) {
        turnErrored = true;
        const safeErrorMsg = redactSecrets(String(error?.message || error), this.host.getAllKnownSecrets());
        this.handleFailedTurnError(this.host.getCurrentSession(), safeErrorMsg);
        throw error;
      }
    } finally {
      const finishedAt = performance.now();
      const timing = this.turnTiming;
      this.turnTiming = null;
      if (timing) {
        const preflightMs = Math.round(timing.promptCalledAt - timing.startedAt);
        const ttftMs =
          timing.firstTokenAt !== null ? Math.round(timing.firstTokenAt - timing.promptCalledAt) : null;
        const totalMs = Math.round(finishedAt - timing.startedAt);
        console.log(
          `[Paper Cup] Turn timing: model=${timing.modelKey} preflight=${preflightMs}ms ttft=${ttftMs !== null ? `${ttftMs}ms` : 'n/a'} total=${totalMs}ms retries=${timing.retries}`
        );
      }

      const currentSession = this.host.getCurrentSession();
      const sm = this.host.getSessionManager();
      const status = this.turnAborted ? 'aborted' : 'completed';
      const hadResidualQueue = this.hasPendingMainQueue(currentSession);
      if ((this.turnAborted || turnErrored) && !this.activeTurnRestoredDraft && hadResidualQueue) {
        this.activeTurnRestoredDraft = this.mainQueueController.clearForRestore(currentSession);
      } else {
        safeInvoke(() => currentSession?.clearQueue?.());
        this.mainQueueController.reset();
      }
      const restoredDraftForFinish = this.activeTurnRestoredDraft;
      if (this.queuedMainCompaction) {
        this.queuedMainCompaction = null;
        this.host.emitEvent('compaction_queued', { queued: false });
      }
      this.clearActiveTurnFields();
      this.host.invalidateWorkspaceCaches();
      this.commitMemorySessionIfNeeded(sm);
      if (hadResidualQueue || restoredDraftForFinish) {
        this.host.emitEvent('turn_queue_updated', this.mainQueueController.getState());
      }
      this.host.emitEvent('token_usage', this.getSessionTokenUsage());
      this.host.emitEvent('turn_finished', {
        status,
        ...(restoredDraftForFinish ? { restoredDraft: restoredDraftForFinish } : {}),
      });
      try {
        const sessions = await this.host.listWorkspaceSessions();
        this.host.emitEvent('sessions_updated', {
          sessionId: sm?.getSessionId?.() ?? null,
          sessions,
        });
      } catch {
        // Ignore non-fatal session summary refresh failure
      }
    }
  }
}
