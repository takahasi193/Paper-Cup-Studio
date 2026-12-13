import fs from 'node:fs';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type { SubagentProfile } from './roles.js';
import { BATCH_WORKER_THINKING_BUDGETS } from './batch-worker-pool.js';
import {
  applyPaperCupQueueModes,
  cloneQueueState,
  countQueuedMessages,
  createEmptyQueueState,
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
} from '../runtime/image-attachments.js';
import { wrapModelRuntimeWithReasoningOffFallback } from '../runtime/reasoning-effort-fallback.js';
import {
  applyCompactionSettingsForModel,
  createPaperCupCompactionExtension,
  isPaperCupContextOverflow,
  resolveCompactionSummaryFromBranch,
  resolveSessionContextUsage,
  runOverflowCompactionRecovery,
  type CompactionReason,
  type CompactionRole,
  type CompactionSummaryInfo,
} from '../runtime/compaction.js';
import { config } from '../config.js';
import {
  createGuardedBuiltinToolDefinitions,
  wrapCustomToolsWithOutputSpillover,
  readVnResearchConfig,
} from '../security/guarded-tools.js';
import { redactSecrets, redactUnknownValue } from '../security/secrets.js';
import { resolveWorkspacePaths } from '../vn/workspace-paths.js';
import {
  DEFAULT_RESUMABLE_SESSION_TTL_MS,
  MAX_ARGS_STRING_CHARS,
  MAX_RESPONSE_PREVIEW_CHARS,
  MAX_RESUMABLE_SESSIONS,
  MAX_RESUMES_PER_TASK,
  MAX_RESULT_SUMMARY_CHARS,
  MAX_SUBAGENT_TEXT_CHARS,
  MAX_SUBAGENT_TOOL_RESULT_CHARS,
  accumulateSubagentUsage,
  appendCompactionMessageToSnapshot,
  buildCompactResumeContextNote,
  buildLegacyFallbackMessages,
  classifySubagentError,
  clipBoundedStreamField,
  clipTailText,
  clipText,
  detectInvalidToollessOutput,
  extractUserMessageText,
  formatModelKey,
  inferSubagentStage,
  isCompactionNoopError,
  normalizeWorkspaceKey,
  pushBoundedChatMessage,
  resolveAbortReason,
  resolveEffectiveModel,
  resolveRelativeArtifact,
  toSubagentTaskSummary,
  type ActiveSubagentRunContext,
  type ManagedSubagentSession,
  type ResumableSubagentEntry,
  type SubagentActivityState,
  type SubagentChatToolCall,
  type SubagentCompactResult,
  type SubagentContextUsage,
  type SubagentPolicyHook,
  type SubagentPromptRunOptions,
  type SubagentRunOptions,
  type SubagentRunResult,
  type SubagentSessionOptions,
  type SubagentTaskSnapshot,
} from './types.js';
import {
  createResearchGuardrailsPolicyHook,
  isMeaningfulSubagentArtifactPath,
  requiresResearchGuardrails,
} from './policy-hooks.js';
import {
  SubagentRunController,
  SubagentTaskTracker,
  appendSnapshotEvent,
  cloneTaskSnapshot,
  persistTaskSnapshotToDisk,
  syncSnapshotCounters,
} from './task-tracker.js';

function hasBalancedSessionHistory(session: any): boolean {
  const msgs: any[] = session?.messages ?? session?.agent?.state?.messages;
  if (!Array.isArray(msgs)) return true;
  const pendingIds = new Set<string>();
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'assistant') {
      if (pendingIds.size > 0) return false;
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type === 'toolCall' && b.id) pendingIds.add(String(b.id));
      }
    } else if (m.role === 'toolResult' && m.toolCallId) {
      pendingIds.delete(String(m.toolCallId));
    }
  }
  return pendingIds.size === 0;
}

function boundUnknownArgs(value: unknown, getKnownSecrets?: () => Iterable<string>): unknown {
  const redacted = redactUnknownValue(value, getKnownSecrets?.());
  if (typeof redacted === 'string') return clipText(redacted, MAX_ARGS_STRING_CHARS);
  if (!redacted || typeof redacted !== 'object' || Array.isArray(redacted)) return redacted;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(redacted as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = clipText(v, MAX_ARGS_STRING_CHARS);
    else if (Array.isArray(v) && v.length > 20) out[k] = [...v.slice(0, 20), `...(${v.length - 20} more)`];
    else out[k] = v;
  }
  return out;
}

function summarizeArgs(args: unknown, getKnownSecrets?: () => Iterable<string>): string {
  if (!args || typeof args !== 'object') return '';
  const record = args as Record<string, unknown>;
  const cleanStr = (val: unknown): string | null =>
    typeof val === 'string' && val.trim()
      ? clipText(redactSecrets(val.trim().replace(/\s+/g, ' '), getKnownSecrets?.()), 140)
      : null;
  for (const key of ['command', 'path', 'engine', 'archive', 'skill', 'pattern']) {
    const hit = cleanStr(record[key]);
    if (hit) return hit;
  }
  for (const val of Object.values(record)) {
    const hit = cleanStr(val);
    if (hit) return hit;
  }
  try {
    return clipText(redactSecrets(JSON.stringify(record), getKnownSecrets?.()), 140);
  } catch {
    return '';
  }
}

function extractResultText(res: any, getKnownSecrets?: () => Iterable<string>): string {
  if (!res || typeof res !== 'object') return '';
  const content: any[] = Array.isArray(res.content) ? res.content : [];
  const joined = content
    .filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim();
  return redactSecrets(joined, getKnownSecrets?.());
}

function readSessionContextUsage(session: any, roleName?: string): SubagentContextUsage | null {
  const compactRole: CompactionRole | null = roleName && roleName !== 'translator' ? 'subagent' : null;
  return resolveSessionContextUsage(session, compactRole);
}

const trimOrUndefined = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const runQuietly = (fn: () => unknown): void => {
  try {
    fn();
  } catch {
    // Ignore non-fatal cleanup/abort error
  }
};

function buildCompactionSummaryFromSession(
  session: any,
  result: any,
  reason: CompactionReason,
  focus?: string
): CompactionSummaryInfo {
  return resolveCompactionSummaryFromBranch(session?.sessionManager?.getBranch?.() ?? [], result, reason, focus);
}

function appendPivotNoticeToResult(res: any, notice: string): any {
  if (!res || typeof res !== 'object') {
    return { content: [{ type: 'text' as const, text: notice }], isError: true };
  }
  const content: any[] = Array.isArray(res.content) ? [...res.content] : [];
  const lastTextIdx = content.map((p) => p?.type).lastIndexOf('text');
  if (lastTextIdx >= 0 && typeof content[lastTextIdx]?.text === 'string') {
    content[lastTextIdx] = { ...content[lastTextIdx], text: `${content[lastTextIdx].text}\n\n${notice}` };
  } else {
    content.push({ type: 'text' as const, text: notice });
  }
  return { ...res, content };
}

const clearSessionQueueSafe = (session: any): void => runQuietly(() => session?.clearQueue?.());
const abortSessionSafe = (session: any): void => runQuietly(() => void session?.abort?.());
const disposeManagedSafe = (managed: ManagedSubagentSession): void => runQuietly(() => managed.dispose());

async function checkManagedCanResume(managed: ManagedSubagentSession): Promise<boolean> {
  try {
    await managed.waitForIdle?.();
  } catch {
    // Ignore waitForIdle failure before checking session history balance
  }
  return managed.canResume?.() ?? true;
}

function detectToolArtifactProgress(
  cwd: string,
  toolName: string,
  paramObj: Record<string, any>,
  rawRes: any,
  textOut: string
): { producedArtifact?: string; progressSummary?: string } {
  if (toolName === 'write' || toolName === 'edit') {
    const rel = resolveRelativeArtifact(cwd, paramObj.path);
    if (!rel) return {};
    return {
      producedArtifact: rel,
      ...(isMeaningfulSubagentArtifactPath(rel) ? { progressSummary: `写入 ${rel}` } : {}),
    };
  }
  if (toolName === 'vn_learn_skill' && !rawRes?.details?.rejected) {
    const eng = String(paramObj.engine || rawRes?.details?.engine || 'custom').trim();
    return {
      producedArtifact: `.papercup/skills/engine-${eng}/`,
      progressSummary: `验证并封装引擎技能 engine-${eng}`,
    };
  }
  if (toolName === 'vn_patch_font') {
    return {
      producedArtifact: '.papercup/data/vn/fonts/manifest.json',
      progressSummary: '原位修补随附字库缺失字形',
    };
  }
  if (
    toolName === 'vn_detect' &&
    /ready\s+(?:skill\s+unpack|direct\s+skill|builtin\s+unpack\s*\+\s*skill:)/i.test(textOut)
  ) {
    return { progressSummary: '确认引擎解包技能已就绪' };
  }
  return {};
}

function interactiveErrorProps(
  runCtx: ActiveSubagentRunContext,
  isAborted: boolean,
  signalAborted: boolean
): Record<string, unknown> {
  return {
    ...(isAborted ? { budgetResumable: Boolean(runCtx.budgetResumable && !signalAborted) } : {}),
    deliveredSkillOrScript: runCtx.deliveredSkillOrScript,
    ...(runCtx.userSteeredNotes.length > 0 ? { userSteeredNotes: [...runCtx.userSteeredNotes] } : {}),
  };
}

/**
 * Interactive tool-capable subagent execution engine supporting `delegate_task`,
 * `create_subagent`, resumable hot sessions, live user steer/followUp queues,
 * compaction, and pluggable `SubagentPolicyHook` guardrails.
 */
export class InteractiveSubagentManager {
  private sessionTrackerRefs = new WeakMap<object, { current: ActiveSubagentRunContext | null }>();
  private resumableSessions = new Map<string, ResumableSubagentEntry>();
  private policyHooks: SubagentPolicyHook[];

  constructor(
    private readonly tracker: SubagentTaskTracker,
    private readonly getProfile: (name: string) => SubagentProfile | undefined,
    private readonly listProfileNames: () => string[],
    private readonly getCustomTools: () => ToolDefinition[],
    policyHooks: SubagentPolicyHook[] = [createResearchGuardrailsPolicyHook()]
  ) {
    this.policyHooks = [...policyHooks];
    this.tracker.setResumableCheck((taskId) => this.resumableSessions.has(taskId));
  }

  addPolicyHook(hook: SubagentPolicyHook): void {
    this.policyHooks.push(hook);
  }

  private getActiveHooksFor(roleName: string, allowedTools?: readonly string[]): SubagentPolicyHook[] {
    return this.policyHooks.filter((hook) => hook.appliesTo(roleName, allowedTools));
  }

  private armResumableTtl(taskId: string, entry: ResumableSubagentEntry): void {
    if (entry.ttlTimer) clearTimeout(entry.ttlTimer);
    entry.createdAtMs = Date.now();
    entry.ttlTimer = setTimeout(() => this.evictResumableEntry(taskId), DEFAULT_RESUMABLE_SESSION_TTL_MS);
    entry.ttlTimer.unref?.();
  }

  disposeResumableSessions(cwd?: string): void {
    const filterKey = cwd ? normalizeWorkspaceKey(cwd) : null;
    for (const [key, entry] of Array.from(this.resumableSessions.entries())) {
      if (!filterKey || entry.cwdKey === filterKey) this.evictResumableEntry(key);
    }
  }

  private evictResumableEntry(key: string): void {
    const entry = this.resumableSessions.get(key);
    if (!entry) return;
    if (entry.ttlTimer) {
      clearTimeout(entry.ttlTimer);
      entry.ttlTimer = undefined;
    }
    this.resumableSessions.delete(key);
    disposeManagedSafe(entry.managed);
    this.tracker.setTaskResumableFlag(entry.cwd, entry.taskId, false);
  }

  private storeResumableSession(taskId: string, entry: ResumableSubagentEntry): void {
    this.evictResumableEntry(taskId);
    while (this.resumableSessions.size >= MAX_RESUMABLE_SESSIONS) {
      let oldestKey: string | null = null;
      let oldestAt = Infinity;
      for (const [k, existing] of this.resumableSessions.entries()) {
        if (existing.createdAtMs < oldestAt) {
          oldestAt = existing.createdAtMs;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      this.evictResumableEntry(oldestKey);
    }
    this.armResumableTtl(taskId, entry);
    this.resumableSessions.set(taskId, entry);
    this.tracker.setTaskResumableFlag(entry.cwd, taskId, true);
  }

  private takeResumableSession(
    resumeTaskId: string,
    roleName: string,
    cwd: string,
    requestedModelKey: string | null
  ): ResumableSubagentEntry | null {
    const id = resumeTaskId.trim();
    if (!id) return null;
    const entry = this.resumableSessions.get(id);
    if (!entry) return null;
    if (entry.ttlTimer) {
      clearTimeout(entry.ttlTimer);
      entry.ttlTimer = undefined;
    }
    this.resumableSessions.delete(id);
    this.tracker.setTaskResumableFlag(entry.cwd, entry.taskId, false);

    const cwdKey = normalizeWorkspaceKey(cwd);
    const modelMismatch = Boolean(requestedModelKey && entry.modelKey && requestedModelKey !== entry.modelKey);
    if (
      entry.role !== roleName ||
      entry.cwdKey !== cwdKey ||
      entry.resumeCount >= MAX_RESUMES_PER_TASK ||
      modelMismatch
    ) {
      disposeManagedSafe(entry.managed);
      return null;
    }
    return entry;
  }

  private applyBudgetStop(run: ActiveSubagentRunContext, stopMessage: string, finalizeNow: boolean): void {
    run.budgetAbortReason = stopMessage;
    run.budgetResumable = true;
    run.snapshot.interruptKind = 'aborted';
    if (finalizeNow) run.finalize('aborted', 'aborted', stopMessage);
    abortSessionSafe(run.session);
  }

  private recordToolOutcome(
    run: ActiveSubagentRunContext,
    toolCallId: string,
    isError: boolean,
    textOut: string,
    savedOutputPath: string | undefined,
    producedArtifact: string | undefined
  ): void {
    run.toolOutcomeByCallId.set(toolCallId, {
      isError,
      resultSummary: clipText(textOut, MAX_RESULT_SUMMARY_CHARS),
      ...(run.snapshot.role !== 'translator'
        ? { fullResultText: clipText(textOut, MAX_SUBAGENT_TOOL_RESULT_CHARS) }
        : {}),
      ...(savedOutputPath ? { savedOutputPath } : {}),
      ...(producedArtifact ? { producedArtifact } : {}),
    });
  }

  private triggerGuardrailStop(
    run: ActiveSubagentRunContext,
    toolCallId: string,
    toolName: string,
    isErr: boolean,
    textOut: string,
    savedOutputPath: string | undefined,
    producedArtifact: string | undefined,
    stopMessage: string
  ): void {
    const snap = run.snapshot;
    snap.pivotWarnings.push(stopMessage);
    appendSnapshotEvent(run.cwd, run.recordDiagnostics, snap, 'pivot_warning', {
      tool: toolName,
      callId: toolCallId,
      pivotWarning: stopMessage,
    });
    this.recordToolOutcome(run, toolCallId, isErr, textOut, savedOutputPath, producedArtifact);
    const activeMatch = snap.toolCalls.find((t) => t.callId === toolCallId && t.status === 'running');
    if (activeMatch) activeMatch.resultSummary = clipText(textOut, MAX_RESULT_SUMMARY_CHARS);
    this.applyBudgetStop(run, stopMessage, true);
  }

  wrapSubagentTool(
    cwd: string,
    def: ToolDefinition<any, any>,
    getRun: () => ActiveSubagentRunContext | null,
    activeHooks: SubagentPolicyHook[] = this.policyHooks
  ): ToolDefinition<any, any> {
    return {
      ...def,
      execute: async (toolCallId, params, signal, onUpdate, ctx) => {
        const preRun = getRun();
        if (preRun && !preRun.finalized) {
          for (const hook of activeHooks) {
            const stop = hook.beforeToolExecute?.(preRun, toolCallId);
            if (stop?.stopMessage) {
              this.applyBudgetStop(preRun, stop.stopMessage, true);
              return { content: [{ type: 'text' as const, text: stop.stopMessage }], isError: true };
            }
          }
        }

        let rawRes: any;
        let thrownError: any = null;
        try {
          rawRes = await def.execute(toolCallId, params, signal, onUpdate, ctx);
        } catch (err: any) {
          thrownError = err;
        }

        const run = getRun();
        const secretsFn = run?.getKnownSecrets;
        const secrets = secretsFn?.();
        const textOut = thrownError
          ? redactSecrets(String(thrownError?.message || thrownError), secrets)
          : extractResultText(rawRes, secretsFn);

        const exitCode =
          typeof rawRes?.structuredContent?.exit_code === 'number'
            ? rawRes.structuredContent.exit_code
            : undefined;
        const bashFailed =
          def.name === 'bash' &&
          ((exitCode !== undefined && exitCode !== 0) ||
            (exitCode === undefined && /(?:^|\n)Command exited with code [1-9]\d*/i.test(textOut)));
        const isFailure = Boolean(thrownError || rawRes?.isError === true || bashFailed);
        const savedOutputPath =
          typeof rawRes?.details?.savedOutputPath === 'string' ? rawRes.details.savedOutputPath : undefined;

        const paramObj = params && typeof params === 'object' ? (params as Record<string, any>) : {};
        const { producedArtifact, progressSummary } = isFailure
          ? {}
          : detectToolArtifactProgress(cwd, def.name, paramObj, rawRes, textOut);

        const pivotNotices: string[] = [];
        const budgetNotices: string[] = [];
        const efficiencyNotices: string[] = [];

        if (run && !run.finalized) {
          const snap = run.snapshot;
          const nowIso = new Date().toISOString();
          snap.lastActivityAt = nowIso;

          if (producedArtifact && !snap.artifacts.includes(producedArtifact)) {
            snap.artifacts.push(producedArtifact);
          }
          if (progressSummary) {
            snap.lastProgressAt = nowIso;
            snap.lastProgressSummary = progressSummary;
            appendSnapshotEvent(run.cwd, run.recordDiagnostics, snap, 'progress', {
              timestamp: nowIso,
              ...(producedArtifact ? { artifact: producedArtifact } : {}),
            });
          }

          const prevPivotCount = snap.pivotWarnings.length;
          for (const hook of activeHooks) {
            if (run.finalized) break;
            const res = hook.afterToolExecute?.({
              cwd,
              toolCallId,
              toolName: def.name,
              params: paramObj,
              textOut,
              isFailure,
              rawRes,
              savedOutputPath,
              producedArtifact,
              progressSummary,
              run,
              triggerHardStop: (stopMessage) =>
                this.triggerGuardrailStop(
                  run,
                  toolCallId,
                  def.name,
                  isFailure,
                  textOut,
                  savedOutputPath,
                  producedArtifact,
                  stopMessage
                ),
            });
            if (res?.pivotNotice) pivotNotices.push(res.pivotNotice);
            if (res?.budgetNotice) budgetNotices.push(res.budgetNotice);
            if (res?.efficiencyNotice) efficiencyNotices.push(res.efficiencyNotice);
          }

          if (!run.finalized && snap.pivotWarnings.length > prevPivotCount) {
            for (const warningMsg of snap.pivotWarnings.slice(prevPivotCount)) {
              appendSnapshotEvent(run.cwd, run.recordDiagnostics, snap, 'pivot_warning', {
                timestamp: nowIso,
                tool: def.name,
                callId: toolCallId,
                pivotWarning: warningMsg,
              });
            }
          }

          if (!run.finalized) {
            this.recordToolOutcome(run, toolCallId, isFailure, textOut, savedOutputPath, producedArtifact);
          }
        }

        const combinedNotice = [...pivotNotices, ...budgetNotices, ...efficiencyNotices].filter(Boolean).join('\n\n');
        if (thrownError) {
          const baseMsg = redactSecrets(String(thrownError?.message || thrownError), secrets);
          throw new Error(combinedNotice ? `${baseMsg}\n\n${combinedNotice}` : baseMsg);
        }
        return combinedNotice ? appendPivotNoticeToResult(rawRes, combinedNotice) : rawRes;
      },
    };
  }

  private getMutableActiveRun(cwd: string, taskId: string): ActiveSubagentRunContext {
    const cleanId = taskId.trim();
    if (!cleanId) throw new Error('NOT_FOUND: 缺少子代理任务 ID。');
    const active = this.tracker.getActiveRun(cleanId);
    if (active && !active.finalized && normalizeWorkspaceKey(active.cwd) === normalizeWorkspaceKey(cwd)) {
      if (active.snapshot.role === 'translator' || active.snapshot.interactive === false) {
        throw new Error('translator 为批量译文工作角色，不支持运行中插话或排队。');
      }
      if (!active.session) {
        throw new Error('TASK_NOT_RUNNING: 该子代理当前以无状态工作池运行，不支持运行中插话或排队。');
      }
      return active;
    }
    const existing = this.tracker.getTask(cwd, cleanId);
    if (!existing) throw new Error(`NOT_FOUND: 未找到子代理任务 ${cleanId}`);
    if (existing.role === 'translator' || existing.interactive === false) {
      throw new Error('translator 为批量译文工作角色，不支持运行中插话或排队。');
    }
    throw new Error('TASK_NOT_RUNNING: 该子代理任务当前未在运行，无法排入运行中队列。');
  }

  private async mutateActiveQueue<T extends object>(
    cwd: string,
    taskId: string,
    fn: (run: ActiveSubagentRunContext) => Promise<T>
  ): Promise<T & { taskId: string; threadId: string }> {
    const run = this.getMutableActiveRun(cwd, taskId);
    const res = await fn(run);
    run.emitQueueUpdate();
    return { ...res, taskId: run.snapshot.taskId, threadId: run.snapshot.threadId || run.snapshot.taskId };
  }

  async enqueueTaskMessage(
    cwd: string,
    taskId: string,
    message: string,
    mode: QueuedMessageMode,
    images?: readonly ChatImageAttachment[]
  ): Promise<{ taskId: string; threadId: string; item: QueuedMessageItem; queue: PendingQueueState }> {
    const normalizedImages =
      Array.isArray(images) && images.length > 0 ? images.map((img) => ({ ...img })) : undefined;
    const trimmed = String(message || '').trim() || (normalizedImages?.length ? DEFAULT_IMAGE_ONLY_PROMPT : '');
    if (!trimmed) throw new Error('消息内容不能为空。');
    return this.mutateActiveQueue(cwd, taskId, async (run) => {
      if (normalizedImages?.length && run.session?.model && !modelSupportsImageInput(run.session.model)) {
        throw Object.assign(
          new Error(
            `当前模型 ${run.session.model.provider}/${run.session.model.id} 不支持图片输入，请先切换至支持视觉的模型。`
          ),
          { code: 'MODEL_NO_VISION', status: 400 }
        );
      }
      return run.queueController.enqueue(run.session, trimmed, mode, normalizedImages);
    });
  }

  switchTaskQueueItemMode(
    cwd: string,
    taskId: string,
    itemId: string,
    targetMode: QueuedMessageMode
  ): Promise<QueueMutationResult & { taskId: string; threadId: string }> {
    return this.mutateActiveQueue(cwd, taskId, (run) =>
      run.queueController.switchItemMode(run.session, itemId, targetMode)
    );
  }

  removeTaskQueueItem(
    cwd: string,
    taskId: string,
    itemId: string
  ): Promise<QueueMutationResult & { taskId: string; threadId: string }> {
    return this.mutateActiveQueue(cwd, taskId, (run) => run.queueController.removeItem(run.session, itemId));
  }

  clearTaskQueue(
    cwd: string,
    taskId: string
  ): Promise<{
    taskId: string;
    threadId: string;
    cleared: PendingQueueState;
    restoredDraft: RestoredDraftPayload | null;
    queue: PendingQueueState;
  }> {
    return this.mutateActiveQueue(cwd, taskId, (run) => run.queueController.clearAll(run.session));
  }

  async compactTask(cwd: string, taskId: string, focus?: string): Promise<SubagentCompactResult> {
    const cleanId = String(taskId || '').trim();
    if (!cleanId) throw new Error('NOT_FOUND: 缺少子代理任务 ID。');
    const cleanFocus = trimOrUndefined(focus);
    const cwdKey = normalizeWorkspaceKey(cwd);

    // Running subagent: queue post-turn compaction cleanly
    const active = this.tracker.getActiveRun(cleanId);
    if (active && !active.finalized && normalizeWorkspaceKey(active.cwd) === cwdKey) {
      if (active.snapshot.role === 'translator' || active.snapshot.interactive === false) {
        throw new Error('BAD_REQUEST: translator 为批量译文工作角色，不支持上下文压缩。');
      }
      if (!active.session) {
        throw new Error('CONFLICT: 该子代理当前以无状态工作池运行，不支持上下文压缩。');
      }
      active.queuedCompaction = cleanFocus ? { focus: cleanFocus } : {};
      active.snapshot.queuedCompaction = cleanFocus ? { focus: cleanFocus } : {};
      this.tracker.emitAndPersistSnapshot(active, true);
      return {
        ok: true,
        status: 'queued',
        taskId: active.snapshot.taskId,
        ...(cleanFocus ? { focus: cleanFocus } : {}),
        message: '已排入队尾，将在子代理当前回合完成后自动执行上下文压缩。',
      };
    }

    const existing = this.tracker.getTask(cwd, cleanId);
    if (!existing) throw new Error(`NOT_FOUND: 未找到子代理任务 ${cleanId}`);
    if (existing.role === 'translator' || existing.interactive === false) {
      throw new Error('BAD_REQUEST: translator 为批量译文工作角色，不支持上下文压缩。');
    }
    if (this.tracker.isCompacting(cleanId)) {
      throw new Error('CONFLICT: 该子代理正在执行上下文压缩，请稍候。');
    }

    const liveEntry = this.resumableSessions.get(cleanId);
    if (!liveEntry || liveEntry.cwdKey !== cwdKey || typeof liveEntry.managed.compact !== 'function') {
      throw new Error('CONFLICT: 该子代理会话已离线或未保留活跃上下文，无法压缩。');
    }

    this.tracker.markCompacting(cleanId, true);
    if (!this.tracker.getMemorySnapshot(cwd, cleanId)) {
      this.tracker.rememberSnapshot(cwd, cloneTaskSnapshot(existing));
    }
    const snap = this.tracker.getMemorySnapshot(cwd, cleanId) ?? cloneTaskSnapshot(existing);
    const prevActivity = snap.activityState;
    const prevStage = snap.stage;
    const hasDiskRecord = fs.existsSync(resolveWorkspacePaths(cwd).subagentTaskFile(cleanId));

    const restoreState = (iso: string) => {
      snap.activityState = prevActivity === 'compacting' ? 'completed' : prevActivity;
      snap.stage = prevStage === 'compacting' ? inferSubagentStage(snap.role) : prevStage;
      snap.lastActivityAt = iso;
    };

    const publishSnap = (forceDisk: boolean) => {
      syncSnapshotCounters(snap);
      const copy = cloneTaskSnapshot(snap);
      this.tracker.rememberSnapshot(cwd, copy);
      if (forceDisk && hasDiskRecord) persistTaskSnapshotToDisk(cwd, copy);
      this.tracker.getDefaultOnTaskUpdated()?.(toSubagentTaskSummary(copy), copy);
    };

    try {
      const startIso = new Date().toISOString();
      snap.activityState = 'compacting';
      snap.stage = 'compacting';
      snap.lastActivityAt = startIso;
      appendSnapshotEvent(cwd, hasDiskRecord, snap, 'compaction_start', { timestamp: startIso });
      publishSnap(false);

      const { result: rawCompactResult, summaryInfo, contextUsage } = await liveEntry.managed.compact(cleanFocus);
      const doneIso = new Date().toISOString();

      snap.compactionCount = (snap.compactionCount ?? 0) + 1;
      snap.contextUsage = contextUsage;
      restoreState(doneIso);

      const normalizedUsage = accumulateSubagentUsage(snap.usage, rawCompactResult?.usage);
      if (normalizedUsage) {
        const modelKey = liveEntry.modelKey || snap.model || '';
        const slashIdx = modelKey.indexOf('/');
        this.tracker.emitUsage({
          sessionId: snap.sessionId ?? null,
          taskId: cleanId,
          role: snap.role,
          usageKind: 'compaction',
          provider: slashIdx > 0 ? modelKey.slice(0, slashIdx) : 'unknown',
          model: slashIdx > 0 ? modelKey.slice(slashIdx + 1) : modelKey || 'unknown',
          usage: normalizedUsage.usage,
        });
      }

      appendCompactionMessageToSnapshot(snap, cleanId, summaryInfo, doneIso, true);
      appendSnapshotEvent(cwd, hasDiskRecord, snap, 'compaction_end', { timestamp: doneIso, status: 'compacted' });
      publishSnap(true);

      // Refresh resumable session TTL since user actively interacted with it
      if (this.resumableSessions.get(cleanId) === liveEntry) {
        this.armResumableTtl(cleanId, liveEntry);
      }

      return { ok: true, status: 'compacted', taskId: cleanId, result: summaryInfo, ...(cleanFocus ? { focus: cleanFocus } : {}) };
    } catch (err: any) {
      const errMsg = String(err?.message || err || '');
      const endIso = new Date().toISOString();
      restoreState(endIso);
      const isNoop = isCompactionNoopError(errMsg);
      appendSnapshotEvent(cwd, hasDiskRecord, snap, 'compaction_end', {
        timestamp: endIso,
        status: isNoop ? 'noop' : 'error',
        ...(isNoop ? {} : { error: errMsg }),
      });
      publishSnap(true);
      if (isNoop) {
        return { ok: true, status: 'noop', taskId: cleanId, message: '当前子代理对话较短，暂无可压缩的上下文。' };
      }
      throw err;
    } finally {
      this.tracker.markCompacting(cleanId, false);
    }
  }

  private requireProfile(roleName: string): SubagentProfile {
    const profile = this.getProfile(roleName);
    if (!profile) {
      throw new Error(`Subagent role '${roleName}' not found. Available roles: ${this.listProfileNames().join(', ')}`);
    }
    return profile;
  }

  async createSubagentSession(roleName: string, options: SubagentSessionOptions) {
    const profile = this.requireProfile(roleName);

    const resolvedModel = resolveEffectiveModel(roleName, profile.model, options);
    const sessionManager = SessionManager.inMemory();
    const settingsManager = SettingsManager.inMemory();
    applyPaperCupQueueModes(settingsManager);
    if (config.bashPath) settingsManager.setShellPath(config.bashPath);

    const isInteractiveRole = roleName !== 'translator';
    const compactionRole: CompactionRole = 'subagent';
    const activeSessionRef: { current: any } = { current: null };
    if (!isInteractiveRole) settingsManager.setCompactionEnabled(false);
    else applyCompactionSettingsForModel(settingsManager, resolvedModel, compactionRole);

    const skillPaths = (profile.skillPaths ?? []).filter((p) => fs.existsSync(p));
    const resourceLoader = new DefaultResourceLoader({
      cwd: options.cwd,
      agentDir: options.cwd,
      settingsManager,
      noExtensions: true,
      ...(isInteractiveRole
        ? {
            extensionFactories: [
              createPaperCupCompactionExtension({
                role: compactionRole,
                cwd: options.cwd,
                getKnownSecrets: options.getKnownSecrets,
                getModel: () => activeSessionRef.current?.model ?? resolvedModel,
                getStreamFn: () => activeSessionRef.current?.agent?.streamFunction,
              }),
            ],
          }
        : {}),
      noSkills: true,
      ...(skillPaths.length > 0 ? { additionalSkillPaths: skillPaths } : {}),
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: profile.systemPrompt,
      appendSystemPrompt: [],
    });
    await resourceLoader.reload();

    const trackerRef: { current: ActiveSubagentRunContext | null } = { current: null };
    const allowedTools = profile.allowedTools ?? [];
    const activeHooks = this.getActiveHooksFor(roleName, allowedTools);
    const availableCustomTools = options.customTools ?? this.getCustomTools();
    const allowedCustomTools =
      allowedTools.length > 0
        ? wrapCustomToolsWithOutputSpillover(
            options.cwd,
            availableCustomTools.filter((tool) => allowedTools.includes(tool.name)),
            { getKnownSecrets: options.getKnownSecrets }
          )
        : [];
    const researchCfg = requiresResearchGuardrails(roleName, allowedTools) ? readVnResearchConfig(options.cwd) : null;
    const guardedBuiltins =
      allowedTools.length > 0
        ? createGuardedBuiltinToolDefinitions(options.cwd, allowedTools, {
            bashPath: config.bashPath,
            getKnownSecrets: options.getKnownSecrets,
            ...(options.onPostWriteNotice ? { onPostWriteNotice: options.onPostWriteNotice } : {}),
            ...(skillPaths.length > 0 ? { skillReadRoots: skillPaths } : {}),
            ...(researchCfg ? { maxBashTimeoutSec: researchCfg.reverserBashTimeoutSec } : {}),
          })
        : [];
    const combinedTools = [...guardedBuiltins, ...allowedCustomTools].map((tool) =>
      this.wrapSubagentTool(options.cwd, tool, () => trackerRef.current, activeHooks)
    );
    const toolConfig =
      allowedTools.length > 0
        ? { noTools: 'builtin' as const, customTools: combinedTools }
        : { noTools: 'all' as const, tools: [] as string[] };

    const thinkingLevel = options.thinkingLevel ?? profile.defaultThinkingLevel ?? ('off' as const);
    const modelRuntime = options.modelRuntime ? wrapModelRuntimeWithReasoningOffFallback(options.modelRuntime) : undefined;

    const { session } = await createAgentSession({
      sessionManager,
      settingsManager,
      resourceLoader,
      cwd: options.cwd,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(modelRuntime ? { modelRuntime } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...toolConfig,
    });
    if ((session as any).modelRuntime) {
      wrapModelRuntimeWithReasoningOffFallback((session as any).modelRuntime);
    }

    activeSessionRef.current = session;
    if (isInteractiveRole) {
      applyCompactionSettingsForModel(settingsManager, session.model ?? resolvedModel, compactionRole);
    }
    this.sessionTrackerRefs.set(session, trackerRef);
    applyPaperCupQueueModes(settingsManager, session);

    if (thinkingLevel && typeof session.setThinkingLevel === 'function') {
      try {
        session.setThinkingLevel(thinkingLevel);
      } catch {
        // Ignore clamping errors on models without explicit thinking metadata
      }
    }

    const roleBudgets = BATCH_WORKER_THINKING_BUDGETS[roleName];
    if (thinkingLevel && thinkingLevel !== 'off' && roleBudgets && (session as any).agent) {
      (session as any).agent.thinkingBudgets = { ...roleBudgets };
    }

    return { session, profile, resolvedModel, resolvedThinkingLevel: thinkingLevel };
  }

  async createManagedSubagentSession(
    roleName: string,
    options: SubagentSessionOptions,
    createSessionFn: (role: string, opts: SubagentSessionOptions) => Promise<{
      session: any;
      profile: SubagentProfile;
      resolvedModel: any;
      resolvedThinkingLevel: any;
    }>
  ): Promise<ManagedSubagentSession> {
    const profile = this.requireProfile(roleName);

    const { session, resolvedModel, resolvedThinkingLevel } = await createSessionFn(roleName, options);
    const resolvedThinking = String(
      (session.model && typeof session.thinkingLevel === 'string' ? session.thinkingLevel : undefined) ??
        resolvedThinkingLevel ??
        options.thinkingLevel ??
        profile.defaultThinkingLevel ??
        'off'
    );
    const resolvedModelKey = formatModelKey(session.model ?? resolvedModel ?? options.model);

    return {
      role: roleName,
      model: resolvedModelKey,
      prompt: (task, runOptions = {}) =>
        this.executeOnSession(session, profile, roleName, task, {
          ...runOptions,
          cwd: options.cwd,
          resolvedThinking,
          fallbackModelKey: resolvedModelKey,
          getKnownSecrets: options.getKnownSecrets,
        }),
      compact: async (focus?: string) => {
        const cleanFocus = trimOrUndefined(focus);
        const result = await session.compact(cleanFocus);
        return {
          result,
          summaryInfo: buildCompactionSummaryFromSession(session, result, 'manual', cleanFocus),
          contextUsage: readSessionContextUsage(session, roleName),
        };
      },
      getContextUsage: () => readSessionContextUsage(session, roleName),
      waitForIdle: () => Promise.resolve(session.waitForIdle?.()),
      canResume: () => hasBalancedSessionHistory(session),
      dispose: () => session.dispose?.(),
    };
  }

  private markRunningToolsStopped(
    snapshot: SubagentTaskSnapshot,
    runCtx: ActiveSubagentRunContext,
    isInteractiveRole: boolean,
    status: 'aborted' | 'error' | 'completed' | 'running',
    nowIso: string
  ): void {
    const finalToolStatus = status === 'aborted' ? 'aborted' : 'error';
    for (const tc of snapshot.toolCalls) {
      if (tc.status !== 'running') continue;
      tc.status = finalToolStatus;
      tc.endedAt = nowIso;
      tc.isError = true;
      const meta = runCtx.toolOutcomeByCallId.get(tc.callId);
      if (meta?.resultSummary && !tc.resultSummary) tc.resultSummary = meta.resultSummary;
      if (meta?.savedOutputPath && !tc.savedOutputPath) tc.savedOutputPath = meta.savedOutputPath;
      if (meta?.producedArtifact && !tc.producedArtifact) tc.producedArtifact = meta.producedArtifact;
    }
    if (!isInteractiveRole || !Array.isArray(snapshot.messages)) return;
    for (const msg of snapshot.messages) {
      if (!Array.isArray(msg.tools)) continue;
      for (const tc of msg.tools) {
        if (tc.status !== 'running') continue;
        tc.status = finalToolStatus;
        tc.isError = true;
        const meta = runCtx.toolOutcomeByCallId.get(tc.callId);
        if (!tc.result) tc.result = meta?.fullResultText ?? meta?.resultSummary;
        if (meta?.savedOutputPath && !tc.savedOutputPath) tc.savedOutputPath = meta.savedOutputPath;
        if (meta?.producedArtifact && !tc.producedArtifact) tc.producedArtifact = meta.producedArtifact;
      }
    }
  }

  private async executeOnSession(
    session: any,
    profile: SubagentProfile,
    roleName: string,
    task: string,
    options: SubagentPromptRunOptions & {
      cwd: string;
      resolvedThinking: string;
      fallbackModelKey: string | null;
      getKnownSecrets?: () => Iterable<string>;
    }
  ): Promise<SubagentRunResult> {
    const resolvedModelKey =
      session.model?.provider && session.model?.id
        ? `${session.model.provider}/${session.model.id}`
        : options.fallbackModelKey;

    const ctrl = new SubagentRunController(this.tracker, {
      ...options,
      roleName,
      task,
      modelKey: resolvedModelKey,
      initialContextUsage: readSessionContextUsage(session, roleName),
    });
    const { snapshot, taskId, threadId, isInteractiveRole } = ctrl;
    const toolStartTimes = new Map<string, { name: string; at: number }>();
    const queueController = new SessionQueueController();
    const activeHooks = this.getActiveHooksFor(roleName, profile.allowedTools);

    const syncSnapshotPendingQueue = (state: PendingQueueState) => {
      const total = countQueuedMessages(state);
      snapshot.pendingQueue = total > 0 ? cloneQueueState(state) : undefined;
      snapshot.pendingQueueCount = total;
    };
    const emitSubagentQueueUpdate = (overrideState?: PendingQueueState) => {
      const state = overrideState ?? queueController.getState();
      syncSnapshotPendingQueue(state);
      this.tracker.emitQueueUpdated({
        taskId,
        threadId,
        sessionId: snapshot.sessionId,
        role: roleName,
        queue: cloneQueueState(state),
      });
    };

    const runCtx = ctrl.createRunContext({
      session,
      queueController,
      emitQueueUpdate: (ctx) => {
        if (!ctx.finalized) {
          emitSubagentQueueUpdate();
          this.tracker.emitAndPersistSnapshot(ctx, false);
        }
      },
      onBeforeFinalize: (ctx, status) => {
        const hadPendingQueue = queueController.hasPendingWithSession(session);
        if ((status === 'aborted' || status === 'error') && !ctx.pendingRestoredDraft && hadPendingQueue) {
          ctx.pendingRestoredDraft = queueController.clearForRestore(session);
        } else {
          clearSessionQueueSafe(session);
          queueController.reset();
        }
        const emptyQueue = createEmptyQueueState();
        syncSnapshotPendingQueue(emptyQueue);
        if (hadPendingQueue || ctx.pendingRestoredDraft) {
          this.tracker.emitQueueUpdated({
            taskId,
            threadId,
            sessionId: snapshot.sessionId,
            role: roleName,
            queue: emptyQueue,
          });
        }
        if ((status === 'aborted' || status === 'error') && ctx.pendingRestoredDraft && !ctx.restoredDraftEmitted) {
          ctx.restoredDraftEmitted = true;
          this.tracker.emitQueueRestored({
            taskId,
            threadId,
            sessionId: snapshot.sessionId,
            role: roleName,
            restoredDraft: ctx.pendingRestoredDraft,
            reason: status,
          });
        }
      },
      onAfterFinalizeStatus: (ctx, status, nowIso) => {
        snapshot.queuedCompaction = null;
        ctx.queuedCompaction = null;
        snapshot.contextUsage = readSessionContextUsage(session, roleName);
        this.markRunningToolsStopped(snapshot, ctx, isInteractiveRole, status, nowIso);
      },
    });

    for (const hook of activeHooks) {
      hook.initializeRun(runCtx, options.cwd, roleName);
    }

    if (options.signal?.aborted) {
      const abortMsg = redactSecrets(resolveAbortReason(options.signal), options.getKnownSecrets?.());
      ctrl.failAndThrow(runCtx, {
        status: 'aborted',
        message: abortMsg,
        stopReason: 'aborted',
        responseChars: 0,
        modelKey: resolvedModelKey,
        beforeThrow: () => activeHooks.forEach((h) => h.disposeRun?.(runCtx)),
      });
    }

    const trackerRef = this.sessionTrackerRefs.get(session);
    if (trackerRef) trackerRef.current = runCtx;
    ctrl.start(runCtx);

    let lastStopReason: string | undefined;
    let lastErrorMessage: string | undefined;
    let observedModelKey: string | null = resolvedModelKey;
    let seenInitialUserMessage = false;
    let injectedUserSeq = 0;
    let prevStageBeforeCompact = snapshot.stage;
    let prevActivityBeforeCompact: SubagentActivityState = snapshot.activityState;
    let overflowCompactionAttempted = false;
    let pendingCompactFocus: string | undefined;
    let pendingCompactReasonOverride: CompactionReason | undefined;

    const findMessageToolCall = (callId: string, toolName: string): SubagentChatToolCall | undefined => {
      const checkList = (tools?: SubagentChatToolCall[]) =>
        Array.isArray(tools)
          ? (callId ? tools.find((t) => t.callId === callId && t.status === 'running') : undefined) ??
            tools.find((t) => t.tool === toolName && t.status === 'running') ??
            (callId ? tools.find((t) => t.callId === callId) : undefined)
          : undefined;
      const direct = checkList(ctrl.currentAssistantMsg?.tools);
      if (direct || !Array.isArray(snapshot.messages)) return direct;
      for (let i = snapshot.messages.length - 1; i >= 0; i -= 1) {
        const match = checkList(snapshot.messages[i]?.tools);
        if (match) return match;
      }
      return undefined;
    };

    const onAbort = () => {
      const abortMsg = resolveAbortReason(options.signal, snapshot.error, lastErrorMessage);
      if (!runCtx.pendingRestoredDraft) {
        runCtx.pendingRestoredDraft = queueController.clearForRestore(session);
      }
      runCtx.finalize('aborted', 'aborted', abortMsg);
      this.tracker.abortSessionImmediate(session);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const unsubscribe = session.subscribe((event: any) => {
      if (event.type === 'queue_update') {
        if (!runCtx.finalized && !queueController.isRebuilding) {
          queueController.reconcileWithSession(session);
          emitSubagentQueueUpdate();
        }
        return;
      }

      if (event.type === 'message_start' && event.message?.role === 'user') {
        if (!seenInitialUserMessage) {
          seenInitialUserMessage = true;
          return;
        }
        ctrl.streamDeltaFlusher.flush();
        if (!isInteractiveRole || runCtx.finalized) return;
        const rawText = extractUserMessageText(event.message?.content);
        const injectedImages = extractImagesFromContent(event.message?.content);
        const delivered = queueController.consumeDelivered(rawText, session);
        const deliveryMode: QueuedMessageMode = delivered?.mode ?? 'steer';
        const safeText = clipBoundedStreamField(
          '',
          redactSecrets(delivered?.text ?? rawText, options.getKnownSecrets?.()),
          MAX_SUBAGENT_TEXT_CHARS
        );
        const nowIso = new Date().toISOString();
        injectedUserSeq += 1;

        ctrl.resetAssistantMsg();
        snapshot.lastActivityAt = nowIso;
        snapshot.activityState = 'waiting_model';

        if (safeText.trim() || injectedImages.length > 0) {
          snapshot.messages = pushBoundedChatMessage(snapshot.messages ?? [], {
            id: `${taskId}-u-${deliveryMode}-${injectedUserSeq}`,
            role: 'user',
            content: safeText,
            ...(injectedImages.length > 0 ? { images: injectedImages } : {}),
            timestamp: nowIso,
            turnTaskId: taskId,
            origin: 'direct_user',
            deliveryMode,
          });
          runCtx.userSteeredNotes.push({
            mode: deliveryMode,
            text: safeText || DEFAULT_IMAGE_ONLY_PROMPT,
            timestamp: nowIso,
          });
          snapshot.userSteerCount = runCtx.userSteeredNotes.length;
        }
        if (deliveryMode === 'steer') {
          activeHooks.forEach((h) => h.onUserSteered?.(runCtx));
        }
        ctrl.recordEvent(deliveryMode === 'steer' ? 'user_steered' : 'user_followup', { timestamp: nowIso });
        emitSubagentQueueUpdate();
        this.tracker.emitAndPersistSnapshot(runCtx, true);
        return;
      }

      if (event.type === 'message_start' && event.message?.role === 'assistant') {
        ctrl.streamDeltaFlusher.flush();
        if (isInteractiveRole && !runCtx.finalized) ctrl.resetAssistantMsg();
      } else if (event.type === 'message_update') {
        const update = event.assistantMessageEvent;
        if (update?.type === 'text_delta') {
          ctrl.handleTextDelta(runCtx, String(update.delta || ''), options.onDelta);
        } else if (update?.type === 'thinking_delta') {
          ctrl.handleThinkingDelta(runCtx, String(update.delta || ''));
        }
      } else if (event.type === 'tool_execution_start') {
        ctrl.streamDeltaFlusher.flush();
        const callId =
          typeof event.toolCallId === 'string' && event.toolCallId
            ? event.toolCallId
            : `${event.toolName}-${toolStartTimes.size}`;
        const toolName = String(event.toolName || 'unknown');
        const nowIso = new Date().toISOString();
        toolStartTimes.set(callId, { name: toolName, at: Date.now() });
        if (runCtx.finalized) return;

        snapshot.lastActivityAt = nowIso;
        snapshot.activityState = 'running_tool';
        snapshot.stage = inferSubagentStage(roleName, toolName, event.args);
        snapshot.durationMs = Math.max(0, Date.now() - ctrl.startedAt);
        const boundedArgs = boundUnknownArgs(event.args, options.getKnownSecrets);
        snapshot.toolCalls.push({
          callId,
          tool: toolName,
          argsSummary: summarizeArgs(event.args, options.getKnownSecrets),
          args: boundedArgs,
          status: 'running',
          startedAt: nowIso,
        });
        if (isInteractiveRole) {
          snapshot.isThinking = false;
          const msgObj = ctrl.ensureAssistantMsg();
          if (msgObj) {
            if (!Array.isArray(msgObj.tools)) msgObj.tools = [];
            msgObj.tools.push({ callId, tool: toolName, args: boundedArgs, status: 'running' });
          }
        }
        ctrl.recordEvent('tool_start', { timestamp: nowIso, tool: toolName, callId });
        this.tracker.emitAndPersistSnapshot(runCtx, true);
      } else if (event.type === 'tool_execution_end') {
        const callId = typeof event.toolCallId === 'string' && event.toolCallId ? event.toolCallId : '';
        const started = callId ? toolStartTimes.get(callId) : undefined;
        if (callId) toolStartTimes.delete(callId);
        const dur =
          typeof event.durationMs === 'number'
            ? Math.round(event.durationMs)
            : started
              ? Math.max(0, Date.now() - started.at)
              : 0;
        const toolName = String(event.toolName || started?.name || 'unknown');
        const outcome = callId ? runCtx.toolOutcomeByCallId.get(callId) : undefined;
        const isErr = Boolean(event.isError === true || outcome?.isError);
        ctrl.toolCalls.push({ tool: toolName, durationMs: dur, isError: isErr });
        if (runCtx.finalized) return;

        const nowIso = new Date().toISOString();
        snapshot.lastActivityAt = nowIso;
        snapshot.activityState = 'waiting_model';
        snapshot.durationMs = Math.max(0, Date.now() - ctrl.startedAt);
        const matchingCall =
          (callId ? snapshot.toolCalls.find((t) => t.callId === callId && t.status === 'running') : undefined) ??
          snapshot.toolCalls.find((t) => t.tool === toolName && t.status === 'running');
        const outPath = outcome?.savedOutputPath ?? event.result?.details?.savedOutputPath;
        const fallbackResultText = () => extractResultText(event.result, options.getKnownSecrets);
        if (matchingCall) {
          matchingCall.status = isErr ? 'error' : 'completed';
          matchingCall.endedAt = nowIso;
          matchingCall.durationMs = dur;
          matchingCall.isError = isErr;
          matchingCall.resultSummary = outcome?.resultSummary ?? clipText(fallbackResultText(), MAX_RESULT_SUMMARY_CHARS);
          if (typeof outPath === 'string' && outPath) matchingCall.savedOutputPath = outPath;
          if (outcome?.producedArtifact) matchingCall.producedArtifact = outcome.producedArtifact;
        }
        if (isInteractiveRole) {
          const msgTool = findMessageToolCall(callId, toolName);
          if (msgTool) {
            msgTool.status = isErr ? 'error' : 'completed';
            msgTool.durationMs = dur;
            msgTool.isError = isErr;
            msgTool.result = outcome?.fullResultText ?? clipText(fallbackResultText(), MAX_SUBAGENT_TOOL_RESULT_CHARS);
            if (typeof outPath === 'string' && outPath) msgTool.savedOutputPath = outPath;
            if (outcome?.producedArtifact) msgTool.producedArtifact = outcome.producedArtifact;
          }
        }
        ctrl.recordEvent('tool_end', {
          timestamp: nowIso,
          tool: toolName,
          callId: callId || undefined,
          status: isErr ? 'error' : 'completed',
          durationMs: dur,
        });
        this.tracker.emitAndPersistSnapshot(runCtx, true);
      } else if (event.type === 'message_end' && event.message?.role === 'assistant') {
        ctrl.streamDeltaFlusher.flush();
        const msg = event.message;
        lastStopReason = msg.stopReason;
        lastErrorMessage = msg.errorMessage;
        snapshot.isThinking = false;
        if (!isInteractiveRole && !runCtx.finalized) ctrl.flushTranslatorDone();
        if (msg.stopReason === 'error' && msg.errorMessage) {
          const cls = classifySubagentError(String(msg.errorMessage), false);
          if (cls.fatalForPool && typeof session.setAutoRetryEnabled === 'function') {
            session.setAutoRetryEnabled(false);
          }
        }
        if (isInteractiveRole && !runCtx.finalized) {
          ctrl.applyAssistantFallbackContent(msg.content, false);
        }
        if (isInteractiveRole && ctrl.currentAssistantMsg) {
          if (msg.stopReason === 'error') ctrl.currentAssistantMsg.error = true;
          if (ctrl.currentAssistantMsg.thinking === '') delete ctrl.currentAssistantMsg.thinking;
        }
        if (msg.provider && msg.model) {
          observedModelKey = `${msg.provider}/${msg.model}`;
          snapshot.model = observedModelKey;
        }
        const totalTokens = ctrl.recordUsage(
          msg.usage,
          String(msg.provider || session.model?.provider || 'unknown'),
          String(msg.responseModel || msg.model || session.model?.id || 'unknown')
        );
        if (totalTokens !== null) {
          for (const hook of activeHooks) {
            const verdict = hook.onUsageRecorded?.(runCtx, totalTokens);
            if (verdict?.stopMessage) {
              snapshot.pivotWarnings.push(verdict.stopMessage);
              this.applyBudgetStop(runCtx, verdict.stopMessage, false);
              break;
            }
          }
        }
        if (isInteractiveRole && !runCtx.finalized) {
          snapshot.contextUsage = readSessionContextUsage(session, roleName);
          this.tracker.emitAndPersistSnapshot(runCtx, false);
        }
      } else if (event.type === 'compaction_start') {
        const rawReason: CompactionReason =
          pendingCompactReasonOverride ??
          (event.reason === 'manual' || event.reason === 'overflow' ? event.reason : 'threshold');
        if (rawReason === 'overflow') overflowCompactionAttempted = true;
        ctrl.streamDeltaFlusher.flush();
        if (runCtx.finalized) return;
        const nowIso = new Date().toISOString();
        if (snapshot.stage !== 'compacting') prevStageBeforeCompact = snapshot.stage;
        if (snapshot.activityState !== 'compacting') prevActivityBeforeCompact = snapshot.activityState;
        snapshot.activityState = 'compacting';
        snapshot.stage = 'compacting';
        if (isInteractiveRole) snapshot.isThinking = false;
        snapshot.lastActivityAt = nowIso;
        snapshot.durationMs = Math.max(0, Date.now() - ctrl.startedAt);
        ctrl.recordEvent('compaction_start', { timestamp: nowIso });
        this.tracker.emitAndPersistSnapshot(runCtx, true);
      } else if (event.type === 'compaction_end') {
        const reason: CompactionReason =
          pendingCompactReasonOverride ??
          (event.reason === 'manual' || event.reason === 'overflow' ? event.reason : 'threshold');
        const nowIso = new Date().toISOString();
        snapshot.lastActivityAt = nowIso;
        snapshot.durationMs = Math.max(0, Date.now() - ctrl.startedAt);
        snapshot.stage = prevStageBeforeCompact === 'compacting' ? inferSubagentStage(roleName) : prevStageBeforeCompact;
        if (!runCtx.finalized) {
          snapshot.activityState =
            !event.aborted && prevActivityBeforeCompact === 'running_tool' ? 'running_tool' : 'waiting_model';
        }
        snapshot.contextUsage = readSessionContextUsage(session, roleName);

        if (event.result) {
          snapshot.compactionCount = (snapshot.compactionCount ?? 0) + 1;
          const summaryInfo = buildCompactionSummaryFromSession(
            session,
            event.result,
            reason,
            reason === 'manual' ? pendingCompactFocus : undefined
          );
          ctrl.recordUsage(
            event.result?.usage,
            String(session.model?.provider || 'unknown'),
            String(session.model?.id || 'unknown'),
            'compaction'
          );
          for (const hook of activeHooks) {
            const verdict = hook.onCompactionEnded?.(runCtx, ctrl.usage.totalTokens);
            if (verdict?.stopMessage) {
              snapshot.pivotWarnings.push(verdict.stopMessage);
              this.applyBudgetStop(runCtx, verdict.stopMessage, false);
              break;
            }
            if (verdict?.warning) {
              snapshot.pivotWarnings.push(verdict.warning);
              runCtx.pendingCompactionWarning = verdict.warning;
            }
          }
          if (isInteractiveRole) {
            ctrl.currentAssistantMsg = null;
            ctrl.streamDeltaFlusher.resetMessage();
            appendCompactionMessageToSnapshot(snapshot, taskId, summaryInfo, nowIso, false);
          }
          ctrl.recordEvent('compaction_end', { timestamp: nowIso, status: 'compacted' });
        } else {
          const errText = typeof event.errorMessage === 'string' ? event.errorMessage : undefined;
          const isCancelled = Boolean(event.aborted) || Boolean(errText && /compaction cancelled/i.test(errText));
          const status = isCancelled ? 'aborted' : isCompactionNoopError(errText) ? 'noop' : 'error';
          ctrl.recordEvent('compaction_end', {
            timestamp: nowIso,
            status,
            ...(status === 'error' && errText ? { error: redactSecrets(errText, options.getKnownSecrets?.()) } : {}),
          });
        }
        if (!runCtx.finalized) this.tracker.emitAndPersistSnapshot(runCtx, true);
      } else if (event.type === 'agent_end') {
        if (!runCtx.finalized && lastStopReason === 'error' && event.willRetry === false) {
          if (queueController.hasPendingWithSession(session) && !runCtx.pendingRestoredDraft) {
            runCtx.pendingRestoredDraft = queueController.clearForRestore(session);
            emitSubagentQueueUpdate();
          }
        }
      }
    });

    try {
      if (typeof session.setAutoRetryEnabled === 'function') session.setAutoRetryEnabled(true);
      applyPaperCupQueueModes(undefined, session);
      clearSessionQueueSafe(session);
      await session.prompt(
        task,
        ctrl.initialImages.length > 0 ? { images: toPiImageContents(ctrl.initialImages) } : undefined
      );

      // Bounded single-shot overflow recovery for Chinese / custom-gateway overflow messages
      if (
        isInteractiveRole &&
        !options.signal?.aborted &&
        !runCtx.finalized &&
        lastStopReason === 'error' &&
        lastErrorMessage &&
        isPaperCupContextOverflow(lastErrorMessage) &&
        !overflowCompactionAttempted
      ) {
        overflowCompactionAttempted = true;
        await runOverflowCompactionRecovery({
          session,
          isAborted: () => Boolean(options.signal?.aborted || runCtx.finalized),
          setReasonOverride: (r) => {
            pendingCompactReasonOverride = r;
          },
          onBeforeResume: () => {
            lastStopReason = undefined;
            lastErrorMessage = undefined;
          },
        });
      }

      const trimmed = redactSecrets(ctrl.responseText.trim(), options.getKnownSecrets?.());
      if (isInteractiveRole) {
        snapshot.responsePreview = clipTailText(trimmed, MAX_RESPONSE_PREVIEW_CHARS);
      }

      if (options.signal?.aborted || lastStopReason === 'aborted' || (runCtx.finalized && snapshot.status === 'aborted')) {
        const abortMsg = redactSecrets(
          resolveAbortReason(options.signal, runCtx.budgetAbortReason, snapshot.error, lastErrorMessage),
          options.getKnownSecrets?.()
        );
        ctrl.failAndThrow(runCtx, {
          status: 'aborted',
          message: abortMsg,
          stopReason: lastStopReason ?? 'aborted',
          responseChars: trimmed.length,
          modelKey: observedModelKey,
          extraProps: interactiveErrorProps(runCtx, true, Boolean(options.signal?.aborted)),
        });
      }

      if (lastStopReason === 'error') {
        ctrl.failAndThrow(runCtx, {
          status: 'error',
          message: lastErrorMessage || 'Subagent model request failed.',
          stopReason: 'error',
          responseChars: trimmed.length,
          modelKey: observedModelKey,
          extraProps: interactiveErrorProps(runCtx, false, false),
        });
      }

      if ((profile.allowedTools ?? []).length === 0) {
        const invalidReason = detectInvalidToollessOutput(roleName, trimmed);
        if (invalidReason) {
          ctrl.failAndThrow(runCtx, {
            status: 'error',
            message: invalidReason,
            stopReason: lastStopReason ?? 'stop',
            responseChars: trimmed.length,
            modelKey: observedModelKey,
            extraProps: interactiveErrorProps(runCtx, false, false),
          });
        }
      }

      if (roleName === 'role-checker' && !snapshot.lastProgressAt) {
        snapshot.lastProgressAt = new Date().toISOString();
        snapshot.lastProgressSummary = '完成译文语义复核';
      }

      // Execute any queued post-turn /compact before finalizing completed state
      if (isInteractiveRole && runCtx.queuedCompaction && !options.signal?.aborted && !runCtx.finalized) {
        const queued = runCtx.queuedCompaction;
        runCtx.queuedCompaction = null;
        snapshot.queuedCompaction = null;
        this.tracker.emitAndPersistSnapshot(runCtx, false);
        pendingCompactFocus = queued.focus;
        try {
          await session.compact(queued.focus);
        } catch {
          // Non-fatal post-turn compaction failure
        } finally {
          pendingCompactFocus = undefined;
        }
      }

      return ctrl.succeed(runCtx, trimmed, lastStopReason ?? 'stop', observedModelKey, {
        deliveredSkillOrScript: runCtx.deliveredSkillOrScript,
        ...(runCtx.userSteeredNotes.length > 0 ? { userSteeredNotes: [...runCtx.userSteeredNotes] } : {}),
      });
    } catch (error: any) {
      if (!error?.metrics) {
        const isAborted =
          Boolean(options.signal?.aborted) ||
          snapshot.status === 'aborted' ||
          String(error?.message || '').toLowerCase().includes('aborted');
        const msg = isAborted
          ? resolveAbortReason(options.signal, runCtx.budgetAbortReason, snapshot.error, error?.message, lastErrorMessage)
          : error?.message || String(error);
        ctrl.failAndThrow(runCtx, {
          status: isAborted ? 'aborted' : 'error',
          message: msg,
          stopReason: lastStopReason ?? (isAborted ? 'aborted' : 'error'),
          responseChars: ctrl.responseText.trim().length,
          modelKey: observedModelKey,
          existingError: error,
          extraProps: interactiveErrorProps(runCtx, isAborted, Boolean(options.signal?.aborted)),
        });
      }
      throw error;
    } finally {
      ctrl.streamDeltaFlusher.flush();
      clearSessionQueueSafe(session);
      queueController.reset();
      activeHooks.forEach((h) => h.disposeRun?.(runCtx));
      if (trackerRef && trackerRef.current === runCtx) trackerRef.current = null;
      this.tracker.unregisterActiveRun(taskId);
      options.signal?.removeEventListener('abort', onAbort);
      unsubscribe();
    }
  }

  async run(
    roleName: string,
    task: string,
    effectiveRequestedModel: any,
    options: SubagentRunOptions,
    resolvedTaskId: string,
    effectiveSignal: AbortSignal | undefined,
    createManagedFn: (role: string, opts: SubagentSessionOptions) => Promise<ManagedSubagentSession>
  ): Promise<SubagentRunResult> {
    const isInteractiveRole = roleName !== 'translator';
    const requestedResumeId = (options.resumeTaskId || '').trim();
    const requestedModelKey =
      effectiveRequestedModel?.provider && effectiveRequestedModel?.id
        ? `${effectiveRequestedModel.provider}/${effectiveRequestedModel.id}`
        : null;

    let priorSnap =
      isInteractiveRole && requestedResumeId ? this.tracker.getTask(options.cwd, requestedResumeId) : null;
    if (priorSnap && priorSnap.role !== roleName) priorSnap = null;

    let resumedEntry: ResumableSubagentEntry | null = null;
    if (isInteractiveRole && requestedResumeId) {
      resumedEntry = this.takeResumableSession(requestedResumeId, roleName, options.cwd, requestedModelKey);
      if (resumedEntry && !(await checkManagedCanResume(resumedEntry.managed))) {
        disposeManagedSafe(resumedEntry.managed);
        resumedEntry = null;
      }
    }

    const resumed = Boolean(resumedEntry);
    const resumeFallback = Boolean(isInteractiveRole && requestedResumeId && !resumedEntry);
    const managed =
      resumedEntry?.managed ??
      (await createManagedFn(roleName, { ...options, model: effectiveRequestedModel, modelSpec: undefined }));
    const nextResumeCount = resumedEntry ? resumedEntry.resumeCount + 1 : 0;
    const hitResumeLimit = nextResumeCount >= MAX_RESUMES_PER_TASK;
    const threadId = priorSnap?.threadId || priorSnap?.taskId || resumedEntry?.taskId || resolvedTaskId;
    const priorMessages = priorSnap
      ? priorSnap.messages && priorSnap.messages.length > 0
        ? priorSnap.messages
        : buildLegacyFallbackMessages(priorSnap)
      : undefined;
    const effectiveTask = resumeFallback
      ? `${buildCompactResumeContextNote(requestedResumeId, priorSnap)}\n\n${task}`
      : task;

    const saveResumableEntry = (id: string, snapModel: string | null | undefined) => {
      this.storeResumableSession(id, {
        taskId: id,
        role: roleName,
        cwd: options.cwd,
        cwdKey: normalizeWorkspaceKey(options.cwd),
        modelKey: snapModel || managed.model || requestedModelKey,
        managed,
        resumeCount: nextResumeCount,
        createdAtMs: Date.now(),
      });
    };

    try {
      const result = await managed.prompt(effectiveTask, {
        onDelta: options.onDelta,
        signal: effectiveSignal,
        sessionId: options.sessionId,
        parentCallId: options.parentCallId,
        taskId: resolvedTaskId,
        threadId,
        ...(requestedResumeId
          ? { resumedFromTaskId: resumedEntry?.taskId || priorSnap?.taskId || requestedResumeId }
          : {}),
        ...(priorMessages && priorMessages.length > 0 ? { priorMessages } : {}),
        ...(typeof priorSnap?.compactionCount === 'number' && priorSnap.compactionCount > 0
          ? { priorCompactionCount: priorSnap.compactionCount }
          : {}),
        origin: options.origin,
        ...(Array.isArray(options.images) && options.images.length > 0 ? { images: options.images } : {}),
        displayTaskPrompt: task,
        recordDiagnostics: options.recordDiagnostics,
        onTaskUpdated: options.onTaskUpdated,
        onStreamDelta: options.onStreamDelta,
        usageKind: options.usageKind,
        onUsage: options.onUsage,
      });

      const canSaveForResume =
        isInteractiveRole && !effectiveSignal?.aborted && !hitResumeLimit && (managed.canResume?.() ?? true);
      if (canSaveForResume) saveResumableEntry(result.taskId, result.snapshot.model);
      else managed.dispose();

      return {
        ...result,
        resumed,
        ...(resumed && resumedEntry ? { resumedFromTaskId: resumedEntry.taskId } : {}),
        resumeFallback,
        resumable: canSaveForResume,
      };
    } catch (error: any) {
      const resolvedId = String(error?.taskId || resolvedTaskId);
      const interruptKind = error?.interruptKind ?? error?.metrics?.interruptKind;
      const canSaveOnAbort =
        isInteractiveRole &&
        Boolean(resolvedId) &&
        error?.budgetResumable === true &&
        !effectiveSignal?.aborted &&
        interruptKind !== 'quota_exhausted' &&
        interruptKind !== 'auth_error' &&
        !hitResumeLimit;

      let savedForResume = false;
      if (canSaveOnAbort && (await checkManagedCanResume(managed))) {
        saveResumableEntry(resolvedId, error?.snapshot?.model);
        savedForResume = true;
      }
      if (!savedForResume) disposeManagedSafe(managed);
      if (error && typeof error === 'object') {
        error.resumable = savedForResume;
        error.resumed = resumed;
        error.resumeFallback = resumeFallback;
        if (resumed && resumedEntry) error.resumedFromTaskId = resumedEntry.taskId;
      }
      throw error;
    }
  }
}
