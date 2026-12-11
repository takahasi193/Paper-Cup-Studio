import { Type } from '@sinclair/typebox';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { BUILTIN_SUBAGENTS, type SubagentProfile } from './roles.js';
import { redactSecrets } from '../security/secrets.js';
import {
  getSubagentModelsConfigState,
  resolveSubagentRoleConfigKey,
  type SubagentModelsConfig,
} from '../vn/subagent-config.js';
import {
  classifySubagentError,
  combineAbortSignals,
  findLatestCompactionCheckpointPath,
  formatSubagentFailureText,
  formatUserSteeredSubagentNote,
  generateTaskId,
  resolveEffectiveModel,
  resolveModelSpec,
  validateDynamicSubagentInput,
  type ActiveSubagentRunContext,
  type ManagedSubagentSession,
  type SubagentInterruptKind,
  type SubagentPolicyHook,
  type SubagentRunOptions,
  type SubagentRunResult,
  type SubagentSessionOptions,
  type SubagentTaskSnapshot,
  type SubagentTaskUpdatedListener,
  type SubagentUsageListener,
  type SubagentUserSteerNote,
} from './types.js';
import { SubagentTaskTracker } from './task-tracker.js';
import { BatchWorkerPool } from './batch-worker-pool.js';
import { InteractiveSubagentManager } from './interactive-subagent-manager.js';

export * from './types.js';
export * from './policy-hooks.js';
export { SubagentTaskTracker } from './task-tracker.js';
export { BatchWorkerPool } from './batch-worker-pool.js';
export { InteractiveSubagentManager } from './interactive-subagent-manager.js';

const TRACKER_FORWARD_METHODS = [
  'setOnTaskUpdated',
  'setOnUsage',
  'setOnStreamDelta',
  'setOnQueueUpdated',
  'setOnQueueRestored',
  'markTaskProgress',
  'hasActiveTasks',
  'abortActiveTasks',
  'abortTaskWithResult',
  'listTasks',
  'getTask',
] as const;

const INTERACTIVE_FORWARD_METHODS = [
  'addPolicyHook',
  'disposeResumableSessions',
  'enqueueTaskMessage',
  'switchTaskQueueItemMode',
  'removeTaskQueueItem',
  'clearTaskQueue',
  'compactTask',
] as const;

function delegateMethods<Host extends object, Target extends object>(
  proto: Host,
  getTarget: (self: Host) => Target,
  methods: readonly (keyof Target)[]
): void {
  for (const name of methods) {
    (proto as Record<PropertyKey, unknown>)[name] = function (this: Host, ...args: unknown[]) {
      const target = getTarget(this);
      return (target[name] as (...a: unknown[]) => unknown).apply(target, args);
    };
  }
}

const makeThinkingLevelSchema = (description: string) =>
  Type.Optional(
    Type.Union(
      [
        Type.Literal('off'),
        Type.Literal('minimal'),
        Type.Literal('low'),
        Type.Literal('medium'),
        Type.Literal('high'),
        Type.Literal('xhigh'),
        Type.Literal('max'),
      ],
      { description }
    )
  );

const userSteerDetails = (notes?: readonly SubagentUserSteerNote[]) =>
  notes && notes.length > 0 ? { userSteerCount: notes.length, userSteeredNotes: notes } : {};

/**
 * Dual-engine Subagent Facade:
 * - Routes stateless tool-less builtin roles (`translator`, `role-checker`, `scene-summarizer`,
 *   `story-analyst`) to the lightweight `BatchWorkerPool` (`streamSimple` direct execution).
 * - Routes interactive, resumable, tool-using, or test-injected session runs to
 *   `InteractiveSubagentManager` (full Pi Coding Agent sessions with pluggable policy hooks).
 * - Shares a single `SubagentTaskTracker` across both engines for unified `SubagentTaskView`
 *   observability, abort handling, and diagnostics persistence.
 */
export interface SubagentManager
  extends Pick<SubagentTaskTracker, (typeof TRACKER_FORWARD_METHODS)[number]>,
    Pick<InteractiveSubagentManager, (typeof INTERACTIVE_FORWARD_METHODS)[number]> {}

export class SubagentManager {
  private profiles = new Map<string, SubagentProfile>();
  private customToolsProvider: (() => ToolDefinition[]) | null = null;
  private readonly tracker = new SubagentTaskTracker();
  private readonly batchPool = new BatchWorkerPool(this.tracker);
  private readonly interactive: InteractiveSubagentManager;

  constructor(policyHooks?: SubagentPolicyHook[]) {
    for (const [name, profile] of Object.entries(BUILTIN_SUBAGENTS)) {
      this.profiles.set(name, profile);
    }
    this.interactive = new InteractiveSubagentManager(
      this.tracker,
      (name) => this.profiles.get(name),
      () => Array.from(this.profiles.keys()),
      () => this.customToolsProvider?.() ?? [],
      policyHooks
    );
  }

  setCustomToolsProvider(provider: (() => ToolDefinition[]) | null): void {
    this.customToolsProvider = provider;
  }

  getProfile(name: string): SubagentProfile | undefined {
    return this.profiles.get(name);
  }

  registerProfile(profile: SubagentProfile): void {
    const validated = validateDynamicSubagentInput(profile.name, profile.allowedTools);
    if (!validated.ok) throw new Error(validated.error);
    this.profiles.set(validated.name, { ...profile, name: validated.name, allowedTools: validated.allowedTools });
  }

  listProfiles(): SubagentProfile[] {
    return Array.from(this.profiles.values());
  }

  abortTask(taskId: string, reason = '用户已手动中止子代理任务。'): boolean {
    return this.tracker.abortTaskWithResult(taskId, reason).aborted;
  }

  wrapSubagentTool(
    cwd: string,
    def: ToolDefinition<any, any>,
    getRun: () => ActiveSubagentRunContext | null
  ): ToolDefinition<any, any> {
    return this.interactive.wrapSubagentTool(cwd, def, getRun);
  }

  async createSubagentSession(roleName: string, options: SubagentSessionOptions) {
    return this.interactive.createSubagentSession(roleName, options);
  }

  async createManagedSubagentSession(
    roleName: string,
    options: SubagentSessionOptions
  ): Promise<ManagedSubagentSession> {
    return this.interactive.createManagedSubagentSession(roleName, options, (role, opts) =>
      this.createSubagentSession(role, opts)
    );
  }

  async runSubagentWithMetrics(roleName: string, task: string, options: SubagentRunOptions): Promise<SubagentRunResult> {
    const profile = this.getProfile(roleName);
    if (!profile) {
      throw new Error(
        `Subagent role '${roleName}' not found. Available roles: ${Array.from(this.profiles.keys()).join(', ')}`
      );
    }

    const resolvedTaskId = options.taskId || generateTaskId(roleName);
    const taskAbortController = new AbortController();
    this.tracker.registerAbortController(resolvedTaskId, taskAbortController);
    const combinedRunSignal = combineAbortSignals(options.signal, taskAbortController.signal);

    try {
      const effectiveRequestedModel = resolveEffectiveModel(roleName, profile.model, options);
      const hasSessionOverride =
        this.createSubagentSession !== SubagentManager.prototype.createSubagentSession ||
        this.createManagedSubagentSession !== SubagentManager.prototype.createManagedSubagentSession;

      if (this.batchPool.canHandle(roleName, profile, effectiveRequestedModel, options, hasSessionOverride)) {
        return await this.batchPool.run(
          profile,
          roleName,
          task,
          effectiveRequestedModel,
          { ...options, taskId: resolvedTaskId },
          combinedRunSignal.signal
        );
      }

      return await this.interactive.run(
        roleName,
        task,
        effectiveRequestedModel,
        options,
        resolvedTaskId,
        combinedRunSignal.signal,
        (role, opts) => this.createManagedSubagentSession(role, opts)
      );
    } finally {
      this.tracker.unregisterAbortController(resolvedTaskId, taskAbortController);
      combinedRunSignal.cleanup();
    }
  }

  async runSubagent(roleName: string, task: string, options: SubagentRunOptions): Promise<string> {
    return (await this.runSubagentWithMetrics(roleName, task, options)).text;
  }

  createTools(
    cwdProvider: () => string,
    onSubagentActivity?: (role: string, delta: string, callId?: string) => void,
    modelProvider?: () => any,
    customToolsProvider?: () => ToolDefinition[],
    modelRuntimeProvider?: () => any,
    options?: {
      turnAbortSignalProvider?: () => AbortSignal | undefined;
      getKnownSecrets?: () => Iterable<string>;
      sessionIdProvider?: () => string | null;
      recordDiagnosticsProvider?: () => boolean;
      onTaskUpdated?: SubagentTaskUpdatedListener;
      onUsage?: SubagentUsageListener;
      onPostWriteNotice?: (relPosix: string) => string | null;
      resolveModelById?: (spec: string) => any;
      getSubagentModelsConfig?: (cwd: string) => SubagentModelsConfig;
      getQaEnhanceFallbackModel?: (roleName: string) => any;
    }
  ) {
    if (customToolsProvider) this.customToolsProvider = customToolsProvider;
    if (options?.onTaskUpdated) this.tracker.setOnTaskUpdated(options.onTaskUpdated);
    if (options?.onUsage) this.tracker.setOnUsage(options.onUsage);

    const delegateTaskTool = defineTool({
      name: 'delegate_task',
      label: 'Delegate Task to Subagent',
      description: `Delegate a scoped task to a specialized subagent (e.g., translator, role-checker, or custom dynamic subagent roles).
The subagent runs in an isolated context and returns its final answer without polluting this conversation.`,
      parameters: Type.Object({
        role: Type.String({ description: 'Specialist role name: translator, role-checker, or custom role.' }),
        task: Type.String({ description: 'The task assignment including all required text or JSONL' }),
        resumeTaskId: Type.Optional(
          Type.String({
            description:
              'Optional prior resumable subagent taskId to continue in-place with its existing session context and KV cache.',
          })
        ),
        model: Type.Optional(
          Type.String({
            description: 'Optional model override for this delegated task (e.g. "provider/model-id" or "model-id").',
          })
        ),
        thinkingLevel: makeThinkingLevelSchema('Optional thinking level override for this delegated task.'),
      }),
      execute: async (toolCallId, params, signal, _onUpdate, _ctx) => {
        const combined = combineAbortSignals(signal, options?.turnAbortSignalProvider?.());
        const taskId = generateTaskId(params.role);
        try {
          const cwd = cwdProvider();
          const modelRuntime = modelRuntimeProvider?.();
          const mainModel = modelProvider?.();
          const profile = this.getProfile(params.role);
          const roleConfigKey = resolveSubagentRoleConfigKey(params.role);
          const effectiveCfg =
            options?.getSubagentModelsConfig?.(cwd) ?? getSubagentModelsConfigState(cwd).effective;
          const roleCfg = effectiveCfg.roles[roleConfigKey];
          const resolverCtx = { resolveModelById: options?.resolveModelById, modelRuntime };

          const resolvedCallModel = params.model?.trim()
            ? resolveModelSpec(params.model, resolverCtx, `delegate_task '${params.role}'`)
            : undefined;
          const resolvedConfigModel = roleCfg.model.trim()
            ? resolveModelSpec(roleCfg.model, resolverCtx, `role '${roleConfigKey}' config`)
            : undefined;
          const isCustom = roleConfigKey === 'custom';
          const resolvedProfileModel =
            isCustom && profile?.model?.trim()
              ? resolveModelSpec(profile.model, resolverCtx, `role '${params.role}' profile`)
              : undefined;
          const qaFallbackModel =
            !isCustom && roleConfigKey !== 'translator'
              ? options?.getQaEnhanceFallbackModel?.(roleConfigKey)
              : undefined;
          const resolvedModel =
            resolvedCallModel ?? resolvedProfileModel ?? resolvedConfigModel ?? qaFallbackModel ?? mainModel;
          const resolvedThinkingLevel =
            params.thinkingLevel ??
            (isCustom ? profile?.defaultThinkingLevel : undefined) ??
            (roleCfg.thinkingLevel !== 'default' ? roleCfg.thinkingLevel : undefined);

          const result = await this.runSubagentWithMetrics(params.role, params.task, {
            cwd,
            signal: combined.signal,
            model: resolvedModel,
            modelRuntime,
            resolveModelById: options?.resolveModelById,
            ...(resolvedThinkingLevel ? { thinkingLevel: resolvedThinkingLevel } : {}),
            getKnownSecrets: options?.getKnownSecrets,
            sessionId: options?.sessionIdProvider?.(),
            parentCallId: toolCallId,
            taskId,
            resumeTaskId: params.resumeTaskId,
            recordDiagnostics: options?.recordDiagnosticsProvider?.() ?? false,
            onDelta: (delta) => onSubagentActivity?.(params.role, delta, toolCallId),
            onTaskUpdated: options?.onTaskUpdated,
            onUsage: options?.onUsage,
            ...(options?.onPostWriteNotice ? { onPostWriteNotice: options.onPostWriteNotice } : {}),
          });
          const steerNote = formatUserSteeredSubagentNote(result.userSteeredNotes, options?.getKnownSecrets);
          return {
            content: [{ type: 'text', text: `${result.text}${steerNote}` }],
            details: {
              taskId: result.taskId,
              role: params.role,
              status: 'success',
              metrics: result.metrics,
              artifacts: result.snapshot.artifacts,
              resumed: Boolean(result.resumed),
              resumable: Boolean(result.resumable),
              resumeFallback: Boolean(result.resumeFallback),
              ...(result.resumable ? { resumeTaskId: result.taskId } : {}),
              ...(result.resumedFromTaskId ? { resumedFromTaskId: result.resumedFromTaskId } : {}),
              ...userSteerDetails(result.userSteeredNotes),
            },
          };
        } catch (error: any) {
          const safeMsg = redactSecrets(String(error?.message || error), options?.getKnownSecrets?.());
          const status: 'aborted' | 'error' = error?.metrics?.status === 'aborted' ? 'aborted' : 'error';
          const interruptKind: SubagentInterruptKind =
            error?.interruptKind ??
            error?.metrics?.interruptKind ??
            classifySubagentError(safeMsg, status === 'aborted').kind;
          const resolvedTaskId = String(error?.taskId || taskId);
          const snap = error?.snapshot as SubagentTaskSnapshot | undefined;
          const latestCheckpoint = findLatestCompactionCheckpointPath(snap);
          const isResumable = Boolean(error?.resumable);
          const errSteeredNotes = Array.isArray(error?.userSteeredNotes)
            ? (error.userSteeredNotes as SubagentUserSteerNote[])
            : undefined;
          const steerNote = formatUserSteeredSubagentNote(errSteeredNotes, options?.getKnownSecrets);
          const text = `${formatSubagentFailureText(
            params.role,
            status,
            interruptKind,
            safeMsg,
            resolvedTaskId,
            snap,
            isResumable
          )}${steerNote}`;
          return {
            content: [{ type: 'text', text }],
            details: {
              taskId: resolvedTaskId,
              role: params.role,
              status,
              interruptKind,
              error: safeMsg,
              resumed: Boolean(error?.resumed),
              resumable: isResumable,
              resumeFallback: Boolean(error?.resumeFallback),
              ...(typeof error?.noDeliverableRounds === 'number'
                ? { noDeliverableRounds: error.noDeliverableRounds }
                : {}),
              ...(isResumable ? { resumeTaskId: resolvedTaskId } : {}),
              ...(error?.resumedFromTaskId ? { resumedFromTaskId: error.resumedFromTaskId } : {}),
              ...(snap?.stage ? { stage: snap.stage } : {}),
              ...(snap?.lastProgressSummary ? { lastProgressSummary: snap.lastProgressSummary } : {}),
              ...(error?.metrics ? { metrics: error.metrics } : {}),
              ...(snap?.artifacts ? { artifacts: snap.artifacts } : {}),
              ...(latestCheckpoint ? { compactionCheckpoint: latestCheckpoint } : {}),
              ...userSteerDetails(errSteeredNotes),
            },
            isError: true,
          };
        } finally {
          combined.cleanup();
        }
      },
    });

    const createSubagentTool = defineTool({
      name: 'create_subagent',
      label: 'Create Dynamic Subagent',
      description: 'Create a new specialized subagent role for this session that can subsequently be called via delegate_task.',
      parameters: Type.Object({
        name: Type.String({ description: 'Unique role name (e.g. proofreader)' }),
        description: Type.String({ description: 'Short description of what this role does' }),
        instructions: Type.String({ description: 'System prompt instructions for this role' }),
        allowedTools: Type.Optional(
          Type.Array(Type.String(), {
            description: 'Optional tool allowlist for this role (e.g. ["read", "bash"]); defaults to no tools.',
          })
        ),
        model: Type.Optional(
          Type.String({
            description: 'Optional default model for this role (e.g. "provider/model-id" or "model-id").',
          })
        ),
        thinkingLevel: makeThinkingLevelSchema('Optional default thinking level for this role (defaults to "off").'),
      }),
      execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
        const validated = validateDynamicSubagentInput(params.name, params.allowedTools);
        if (!validated.ok) {
          return {
            content: [{ type: 'text', text: validated.error }],
            details: { rejected: true, name: params.name, error: validated.error },
            isError: true,
          };
        }
        const normalizedModel =
          typeof params.model === 'string' && params.model.trim() ? params.model.trim() : undefined;
        this.registerProfile({
          name: validated.name,
          description: params.description,
          systemPrompt: params.instructions,
          allowedTools: validated.allowedTools,
          ...(normalizedModel ? { model: normalizedModel } : {}),
          ...(params.thinkingLevel ? { defaultThinkingLevel: params.thinkingLevel } : {}),
        });
        return {
          content: [
            {
              type: 'text',
              text: `Created subagent role '${validated.name}'. You can now delegate work to it with delegate_task.`,
            },
          ],
          details: {
            name: validated.name,
            allowedTools: validated.allowedTools,
            ...(normalizedModel ? { model: normalizedModel } : {}),
            ...(params.thinkingLevel ? { thinkingLevel: params.thinkingLevel } : {}),
          },
        };
      },
    });

    return [delegateTaskTool, createSubagentTool];
  }
}

delegateMethods(SubagentManager.prototype, (self) => (self as any).tracker as SubagentTaskTracker, TRACKER_FORWARD_METHODS);
delegateMethods(
  SubagentManager.prototype,
  (self) => (self as any).interactive as InteractiveSubagentManager,
  INTERACTIVE_FORWARD_METHODS
);
