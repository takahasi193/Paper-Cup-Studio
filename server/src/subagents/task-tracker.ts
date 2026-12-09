import fs from 'node:fs';
import path from 'node:path';
import {
  SessionQueueController,
  cloneQueueState,
  type RestoredDraftPayload,
} from '../runtime/message-queue.js';
import type { ChatImageAttachment } from '../runtime/image-attachments.js';
import { readVnResearchConfig } from '../security/guarded-tools.js';
import { redactSecrets } from '../security/secrets.js';
import { atomicWriteFile } from '../vn/fs-safe.js';
import { resolveWorkspacePaths } from '../vn/workspace-paths.js';
import {
  DELTA_PERSIST_INTERVAL_MS,
  INTERACTIVE_DELTA_SUMMARY_EMIT_INTERVAL_MS,
  MAX_MEMORY_TASKS_PER_CWD,
  MAX_RESPONSE_PREVIEW_CHARS,
  MAX_SUBAGENT_TEXT_CHARS,
  MAX_SUBAGENT_THINKING_CHARS,
  MAX_TASK_PROMPT_CHARS,
  SUBAGENT_STREAM_THROTTLE_MS,
  TRANSLATOR_PROGRESS_EMIT_INTERVAL_MS,
  accumulateSubagentUsage,
  classifySubagentError,
  clipBoundedStreamField,
  clipTailText,
  clipText,
  cloneChatMessages,
  createEmptySubagentUsage,
  extractTranslatorBatchMeta,
  formatTranslatorProgressSummary,
  generateTaskId,
  inferSubagentStage,
  normalizeWorkspaceKey,
  pushBoundedChatMessage,
  toSubagentTaskSummary,
  type ActiveSubagentRunContext,
  type SubagentActivityState,
  type SubagentChatMessage,
  type SubagentContextUsage,
  type SubagentInterruptKind,
  type SubagentMessageWindowMeta,
  type SubagentMessageWindowOptions,
  type SubagentPromptRunOptions,
  type SubagentQueueRestoredEvent,
  type SubagentQueueRestoredListener,
  type SubagentQueueUpdatedEvent,
  type SubagentQueueUpdatedListener,
  type SubagentRunMetrics,
  type SubagentRunResult,
  type SubagentStreamDeltaListener,
  type SubagentTaskSnapshot,
  type SubagentTaskStatus,
  type SubagentTaskSummary,
  type SubagentTaskUpdatedListener,
  type SubagentToolCallStat,
  type SubagentUsageDeltaEvent,
  type SubagentUsageListener,
  type SubagentUsageStats,
} from './types.js';

export function syncSnapshotCounters(snapshot: SubagentTaskSnapshot): void {
  snapshot.toolCallCount = snapshot.toolCalls.length;
  snapshot.errorCount = snapshot.toolCalls.filter((t) => t.status === 'error' || t.isError).length;
  snapshot.artifactsCount = snapshot.artifacts.length;
  snapshot.pivotWarningCount = snapshot.pivotWarnings.length;
}

const SUBAGENT_INDEX_FILENAME = '.subagent-index.v1.json';
const SUBAGENT_INDEX_VERSION = 1;
const MAX_SUBAGENT_WINDOW_LIMIT = 200;

interface CachedSubagentSummaryEntry {
  mtimeMs: number;
  size: number;
  summary: SubagentTaskSummary;
}

interface PersistedSubagentIndexFile {
  version: number;
  entries: Record<string, CachedSubagentSummaryEntry>;
}

function sliceSubagentMessageWindow(
  messages: readonly SubagentChatMessage[],
  options?: SubagentMessageWindowOptions
): { items: SubagentChatMessage[]; window: SubagentMessageWindowMeta } {
  const totalCount = messages.length;
  const hasBefore = typeof options?.before === 'number' && Number.isFinite(options.before);
  const endIndex = hasBefore
    ? Math.max(0, Math.min(totalCount, Math.floor(options!.before!)))
    : totalCount;
  const rawLimit = options?.limit;
  const effectiveLimit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 0;

  if (effectiveLimit <= 0) {
    return {
      items: hasBefore ? messages.slice(0, endIndex) : [...messages],
      window: {
        totalCount,
        startIndex: 0,
        endIndex,
        hasMore: false,
      },
    };
  }

  const boundedLimit = Math.max(1, Math.min(MAX_SUBAGENT_WINDOW_LIMIT, effectiveLimit));
  const startIndex = Math.max(0, endIndex - boundedLimit);
  return {
    items: messages.slice(startIndex, endIndex),
    window: {
      totalCount,
      startIndex,
      endIndex,
      hasMore: startIndex > 0,
    },
  };
}

export function cloneTaskSnapshot(
  snapshot: SubagentTaskSnapshot,
  windowOptions?: SubagentMessageWindowOptions
): SubagentTaskSnapshot {
  let clonedMessages: SubagentChatMessage[] | undefined;
  let messageWindow: SubagentMessageWindowMeta | undefined = snapshot.messageWindow
    ? { ...snapshot.messageWindow }
    : undefined;
  if (Array.isArray(snapshot.messages)) {
    if (windowOptions && (windowOptions.limit !== undefined || windowOptions.before !== undefined)) {
      const sliced = sliceSubagentMessageWindow(snapshot.messages, windowOptions);
      clonedMessages = cloneChatMessages(sliced.items);
      messageWindow = sliced.window;
    } else {
      clonedMessages = cloneChatMessages(snapshot.messages);
      if (!messageWindow) {
        messageWindow = {
          totalCount: snapshot.messages.length,
          startIndex: 0,
          endIndex: snapshot.messages.length,
          hasMore: false,
        };
      }
    }
  }
  return {
    ...snapshot,
    artifacts: [...snapshot.artifacts],
    pivotWarnings: [...snapshot.pivotWarnings],
    usage: { ...snapshot.usage },
    toolCalls: snapshot.toolCalls.map((t) => ({ ...t })),
    ...(clonedMessages ? { messages: clonedMessages } : {}),
    ...(messageWindow ? { messageWindow } : {}),
    ...(snapshot.pendingQueue ? { pendingQueue: cloneQueueState(snapshot.pendingQueue) } : {}),
    ...(snapshot.queuedCompaction !== undefined
      ? { queuedCompaction: snapshot.queuedCompaction ? { ...snapshot.queuedCompaction } : null }
      : {}),
    ...(snapshot.contextUsage !== undefined
      ? { contextUsage: snapshot.contextUsage ? { ...snapshot.contextUsage } : null }
      : {}),
  };
}

function appendDiagnosticsJsonl(cwd: string, fileName: string, payload: unknown): void {
  try {
    if (!cwd || !fs.existsSync(cwd)) return;
    const diagDir = resolveWorkspacePaths(cwd).diagnosticsDir;
    fs.mkdirSync(diagDir, { recursive: true });
    fs.appendFileSync(path.join(diagDir, fileName), `${JSON.stringify(payload)}\n`, 'utf-8');
  } catch {
    // Diagnostics persistence must never break primary workflow execution
  }
}

export function appendSubagentDiagnostic(cwd: string, metrics: SubagentRunMetrics): void {
  appendDiagnosticsJsonl(cwd, 'subagents.jsonl', metrics);
}

function upsertPersistedSubagentIndexEntry(
  tasksDir: string,
  fileName: string,
  mtimeMs: number,
  size: number,
  summary: SubagentTaskSummary
): void {
  const indexPath = path.join(tasksDir, SUBAGENT_INDEX_FILENAME);
  let entries: Record<string, CachedSubagentSummaryEntry> = {};
  try {
    if (fs.existsSync(indexPath)) {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as PersistedSubagentIndexFile;
      if (parsed && parsed.version === SUBAGENT_INDEX_VERSION && parsed.entries && typeof parsed.entries === 'object') {
        entries = parsed.entries;
      }
    }
  } catch {
    entries = {};
  }
  entries[fileName] = { mtimeMs, size, summary };
  atomicWriteFile(
    indexPath,
    JSON.stringify({ version: SUBAGENT_INDEX_VERSION, entries } satisfies PersistedSubagentIndexFile)
  );
}

export function persistTaskSnapshotToDisk(cwd: string, snapshot: SubagentTaskSnapshot): void {
  try {
    if (!cwd || !fs.existsSync(cwd)) return;
    syncSnapshotCounters(snapshot);
    const wsPaths = resolveWorkspacePaths(cwd);
    const targetPath = wsPaths.subagentTaskFile(snapshot.taskId);
    atomicWriteFile(targetPath, JSON.stringify(snapshot));
    if (snapshot.status !== 'running') {
      try {
        const st = fs.lstatSync(targetPath);
        if (st.isFile()) {
          upsertPersistedSubagentIndexEntry(
            wsPaths.subagentTasksDir,
            `${snapshot.taskId}.json`,
            st.mtimeMs,
            st.size,
            toSubagentTaskSummary(snapshot)
          );
        }
      } catch {
        // Best-effort index refresh
      }
    }
  } catch {
    // Diagnostics persistence must never break primary workflow execution
  }
}

export interface SubagentDiskTaskEvent {
  timestamp: string;
  taskId: string;
  sessionId: string | null;
  role: string;
  type: string;
  stage: string;
  activityState: SubagentActivityState;
  tool?: string;
  callId?: string;
  status?: string;
  durationMs?: number;
  error?: string;
  artifact?: string;
  pivotWarning?: string;
  interruptKind?: string;
}

export function appendTaskEventToDisk(cwd: string, event: SubagentDiskTaskEvent): void {
  appendDiagnosticsJsonl(cwd, 'subagent-events.jsonl', event);
}

export function appendSnapshotEvent(
  cwd: string,
  enabled: boolean,
  snapshot: SubagentTaskSnapshot,
  type: string,
  extra?: Partial<Omit<SubagentDiskTaskEvent, 'taskId' | 'sessionId' | 'role' | 'type'>>
): void {
  if (!enabled) return;
  appendTaskEventToDisk(cwd, {
    timestamp: extra?.timestamp ?? new Date().toISOString(),
    taskId: snapshot.taskId,
    sessionId: snapshot.sessionId,
    role: snapshot.role,
    type,
    stage: extra?.stage ?? snapshot.stage,
    activityState: extra?.activityState ?? snapshot.activityState,
    ...extra,
  });
}

export interface StreamDeltaFlusher {
  queue: (messageId: string, kind: 'thinking' | 'text', delta: string, startOffset: number) => void;
  flush: () => void;
  resetMessage: () => void;
}

export function createStreamDeltaFlusher(params: {
  taskId: string;
  threadId: string;
  sessionId: string | null;
  role: string;
  listener: SubagentStreamDeltaListener | null | undefined;
}): StreamDeltaFlusher {
  let streamDeltaSeq = 0;
  const pending: Record<'thinking' | 'text', { delta: string; startOffset: number | null }> = {
    thinking: { delta: '', startOffset: null },
    text: { delta: '', startOffset: null },
  };
  let pendingDeltaMsgId = '';
  let streamFlushTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPending = () => {
    pending.thinking = { delta: '', startOffset: null };
    pending.text = { delta: '', startOffset: null };
  };

  const emitPending = (kind: 'thinking' | 'text') => {
    const slot = pending[kind];
    if (!slot.delta) return;
    const delta = slot.delta;
    const offset = slot.startOffset ?? 0;
    slot.delta = '';
    slot.startOffset = null;
    params.listener?.({
      taskId: params.taskId,
      threadId: params.threadId,
      sessionId: params.sessionId,
      role: params.role,
      messageId: pendingDeltaMsgId,
      kind,
      delta,
      seq: ++streamDeltaSeq,
      offset,
      endOffset: offset + delta.length,
    });
  };

  const flush = () => {
    if (streamFlushTimer) {
      clearTimeout(streamFlushTimer);
      streamFlushTimer = null;
    }
    if (!pendingDeltaMsgId) {
      clearPending();
      return;
    }
    emitPending('thinking');
    emitPending('text');
  };

  const queue = (messageId: string, kind: 'thinking' | 'text', delta: string, startOffset: number) => {
    if (!delta || !params.listener) return;
    if (pendingDeltaMsgId && pendingDeltaMsgId !== messageId) flush();
    pendingDeltaMsgId = messageId;
    const slot = pending[kind];
    if (!slot.delta) slot.startOffset = startOffset;
    slot.delta += delta;
    if (!streamFlushTimer) {
      streamFlushTimer = setTimeout(flush, SUBAGENT_STREAM_THROTTLE_MS);
      streamFlushTimer.unref?.();
    }
  };

  return {
    queue,
    flush,
    resetMessage: () => {
      pendingDeltaMsgId = '';
    },
  };
}

/**
 * Shared per-run telemetry, stream delta, assistant message, translator progress,
 * metrics, and failure-throw controller used by both `BatchWorkerPool` and
 * `InteractiveSubagentManager`.
 */
export class SubagentRunController {
  readonly startedAt: number;
  readonly startedAtIso: string;
  readonly taskId: string;
  readonly threadId: string;
  readonly roleName: string;
  readonly isInteractiveRole: boolean;
  readonly cwd: string;
  readonly sessionId: string | null | undefined;
  readonly resolvedThinking: string;
  readonly recordDiagnostics: boolean;
  readonly getKnownSecrets?: () => Iterable<string>;
  readonly onTaskUpdated?: SubagentTaskUpdatedListener;
  readonly onUsage?: SubagentUsageListener;
  readonly usageKind?: string;
  readonly initialImages: ChatImageAttachment[];
  readonly usage: SubagentUsageStats = createEmptySubagentUsage();
  readonly toolCalls: SubagentToolCallStat[] = [];
  readonly snapshot: SubagentTaskSnapshot;
  readonly streamDeltaFlusher: StreamDeltaFlusher;

  responseText = '';
  currentAssistantMsg: SubagentChatMessage | null = null;
  private assistantStepSeq = 0;
  private readonly translatorBatchMeta: { batchId?: string; expectedRows?: number };
  private translatorThinkingChars = 0;
  private translatorOutputChars = 0;
  private translatorCompletedLines = 0;
  private translatorPendingLine = '';
  private lastTranslatorEmitAtMs = 0;
  private lastTranslatorThinkingFlag: boolean | null = null;
  private lastInteractiveSummaryEmitAtMs = 0;
  private lastInteractiveThinkingFlag: boolean | null = null;

  constructor(
    private readonly tracker: SubagentTaskTracker,
    opts: SubagentPromptRunOptions & {
      cwd: string;
      roleName: string;
      task: string;
      modelKey: string | null;
      resolvedThinking: string;
      initialResumable?: boolean;
      initialContextUsage?: SubagentContextUsage | null;
      getKnownSecrets?: () => Iterable<string>;
    }
  ) {
    this.startedAt = Date.now();
    this.startedAtIso = new Date(this.startedAt).toISOString();
    this.roleName = opts.roleName;
    this.taskId = opts.taskId || generateTaskId(opts.roleName);
    this.threadId = opts.threadId || opts.resumedFromTaskId || this.taskId;
    this.isInteractiveRole = opts.roleName !== 'translator';
    this.cwd = opts.cwd;
    this.sessionId = opts.sessionId;
    this.resolvedThinking = opts.resolvedThinking;
    this.recordDiagnostics = Boolean(opts.recordDiagnostics);
    this.getKnownSecrets = opts.getKnownSecrets;
    this.onTaskUpdated = opts.onTaskUpdated;
    this.onUsage = opts.onUsage;
    this.usageKind = opts.usageKind;
    this.translatorBatchMeta = !this.isInteractiveRole ? extractTranslatorBatchMeta(opts.task) : {};

    const researchConfig = readVnResearchConfig(opts.cwd);
    const displayPromptRaw = opts.displayTaskPrompt ?? opts.task;
    const safeTaskPrompt =
      opts.roleName === 'translator'
        ? `[translator batch prompt: ${displayPromptRaw.length} chars]`
        : clipText(redactSecrets(displayPromptRaw, opts.getKnownSecrets?.()), MAX_TASK_PROMPT_CHARS);

    this.initialImages = Array.isArray(opts.images) ? opts.images.map((img) => ({ ...img })) : [];
    const initialMessages = this.isInteractiveRole
      ? pushBoundedChatMessage(cloneChatMessages(opts.priorMessages) ?? [], {
          id: `${this.taskId}-u-${this.startedAt.toString(36)}`,
          role: 'user',
          content: clipBoundedStreamField('', safeTaskPrompt, MAX_SUBAGENT_TEXT_CHARS),
          ...(this.initialImages.length > 0 ? { images: this.initialImages } : {}),
          timestamp: this.startedAtIso,
          turnTaskId: this.taskId,
          origin: opts.origin ?? 'delegated',
        })
      : undefined;

    this.snapshot = {
      taskId: this.taskId,
      threadId: this.threadId,
      ...(opts.resumedFromTaskId ? { resumedFromTaskId: opts.resumedFromTaskId } : {}),
      sessionId: opts.sessionId ?? null,
      ...(opts.parentCallId ? { parentCallId: opts.parentCallId } : {}),
      role: opts.roleName,
      model: opts.modelKey,
      thinkingLevel: opts.resolvedThinking,
      status: 'running',
      activityState: 'waiting_model',
      stage: inferSubagentStage(opts.roleName),
      startedAt: this.startedAtIso,
      lastActivityAt: this.startedAtIso,
      lastProgressAt: null,
      lastProgressSummary: null,
      durationMs: 0,
      toolCallCount: 0,
      errorCount: 0,
      artifactsCount: 0,
      consecutiveHypothesisFailures: 0,
      pivotWarningCount: 0,
      ...(opts.initialResumable !== undefined ? { resumable: opts.initialResumable } : {}),
      interactive: this.isInteractiveRole,
      isThinking: false,
      ...(typeof opts.priorCompactionCount === 'number' && opts.priorCompactionCount > 0
        ? { compactionCount: opts.priorCompactionCount }
        : {}),
      queuedCompaction: null,
      contextUsage: opts.initialContextUsage ?? null,
      taskSummary: clipText(safeTaskPrompt.replace(/\s+/g, ' ').trim(), 160),
      taskPrompt: safeTaskPrompt,
      maxConsecutiveFailures: researchConfig.maxConsecutiveFailures,
      artifacts: [],
      pivotWarnings: [],
      retryCount: 0,
      usage: { ...this.usage },
      toolCalls: [],
      responsePreview: '',
      ...(initialMessages ? { messages: initialMessages } : {}),
    };

    this.streamDeltaFlusher = createStreamDeltaFlusher({
      taskId: this.taskId,
      threadId: this.threadId,
      sessionId: this.snapshot.sessionId,
      role: opts.roleName,
      listener: opts.onStreamDelta ?? tracker.getDefaultOnStreamDelta(),
    });
  }

  recordEvent(
    type: string,
    extra?: Partial<Omit<SubagentDiskTaskEvent, 'taskId' | 'sessionId' | 'role' | 'type'>>
  ): void {
    appendSnapshotEvent(this.cwd, this.recordDiagnostics, this.snapshot, type, extra);
  }

  ensureAssistantMsg(): SubagentChatMessage | null {
    if (!this.isInteractiveRole) return null;
    if (this.currentAssistantMsg) return this.currentAssistantMsg;
    this.assistantStepSeq += 1;
    const next: SubagentChatMessage = {
      id: `${this.taskId}-a-${this.assistantStepSeq}`,
      role: 'assistant',
      content: '',
      contentOffset: 0,
      timestamp: new Date().toISOString(),
      turnTaskId: this.taskId,
    };
    this.snapshot.messages = pushBoundedChatMessage(this.snapshot.messages ?? [], next);
    this.currentAssistantMsg = this.snapshot.messages[this.snapshot.messages.length - 1] ?? next;
    return this.currentAssistantMsg;
  }

  resetAssistantMsg(): void {
    const cur = this.currentAssistantMsg;
    if (
      cur &&
      !cur.content &&
      !cur.thinking &&
      (!cur.tools || cur.tools.length === 0) &&
      Array.isArray(this.snapshot.messages) &&
      this.snapshot.messages[this.snapshot.messages.length - 1] === cur
    ) {
      this.snapshot.messages.pop();
    }
    this.currentAssistantMsg = null;
    this.streamDeltaFlusher.resetMessage();
    this.snapshot.isThinking = false;
  }

  flushTranslatorDone(nowIso = new Date().toISOString()): void {
    if (this.translatorPendingLine) {
      const trimmed = this.translatorPendingLine.trim();
      this.translatorPendingLine = '';
      if (trimmed && !trimmed.startsWith('```')) this.translatorCompletedLines += 1;
    }
    if (this.translatorOutputChars > 0 || this.translatorThinkingChars > 0) {
      this.snapshot.lastProgressAt = nowIso;
      this.snapshot.lastProgressSummary = formatTranslatorProgressSummary({
        phase: 'done',
        batchId: this.translatorBatchMeta.batchId,
        expectedRows: this.translatorBatchMeta.expectedRows,
        thinkingChars: this.translatorThinkingChars,
        outputChars: this.translatorOutputChars,
        completedLines: this.translatorCompletedLines,
      });
    }
  }

  private emitThrottledStreamSnapshot(runCtx: ActiveSubagentRunContext, isThinking: boolean, force: boolean, nowMs: number): void {
    if (this.isInteractiveRole) {
      const transitioned = force || this.lastInteractiveThinkingFlag !== isThinking;
      if (transitioned || nowMs - this.lastInteractiveSummaryEmitAtMs >= INTERACTIVE_DELTA_SUMMARY_EMIT_INTERVAL_MS) {
        this.lastInteractiveThinkingFlag = isThinking;
        this.lastInteractiveSummaryEmitAtMs = nowMs;
        this.tracker.emitAndPersistSnapshot(runCtx, false);
      }
    } else {
      const transitioned = this.lastTranslatorThinkingFlag !== isThinking;
      if (transitioned || nowMs - this.lastTranslatorEmitAtMs >= TRANSLATOR_PROGRESS_EMIT_INTERVAL_MS) {
        this.lastTranslatorThinkingFlag = isThinking;
        this.lastTranslatorEmitAtMs = nowMs;
        this.tracker.emitAndPersistSnapshot(runCtx, false);
      }
    }
  }

  private appendInteractiveStreamField(kind: 'text' | 'thinking', safeDelta: string, maxChars: number): boolean {
    const created = !this.currentAssistantMsg;
    const msgObj = this.ensureAssistantMsg();
    if (msgObj && safeDelta) {
      const prev = kind === 'text' ? msgObj.content : (msgObj.thinking ?? '');
      const next = clipBoundedStreamField(prev, safeDelta, maxChars);
      if (kind === 'text') {
        msgObj.content = next;
        msgObj.contentOffset = next.length;
      } else {
        msgObj.thinking = next;
        msgObj.thinkingOffset = next.length;
      }
      const added = next.slice(prev.length);
      if (added) this.streamDeltaFlusher.queue(msgObj.id, kind, added, prev.length);
    }
    return created;
  }

  private updateTranslatorProgress(
    runCtx: ActiveSubagentRunContext,
    phase: 'thinking' | 'generating',
    nowIso: string,
    nowMs: number,
    isThinking: boolean
  ): void {
    this.snapshot.lastProgressAt = nowIso;
    this.snapshot.lastProgressSummary = formatTranslatorProgressSummary({
      phase,
      batchId: this.translatorBatchMeta.batchId,
      expectedRows: this.translatorBatchMeta.expectedRows,
      thinkingChars: this.translatorThinkingChars,
      outputChars: this.translatorOutputChars,
      completedLines: this.translatorCompletedLines,
    });
    this.emitThrottledStreamSnapshot(runCtx, isThinking, false, nowMs);
  }

  private touchStreamActivity(isThinking: boolean): { nowMs: number; nowIso: string } {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    this.snapshot.lastActivityAt = nowIso;
    this.snapshot.activityState = 'waiting_model';
    this.snapshot.durationMs = Math.max(0, nowMs - this.startedAt);
    this.snapshot.isThinking = isThinking;
    return { nowMs, nowIso };
  }

  handleTextDelta(runCtx: ActiveSubagentRunContext, rawDelta: string, onDelta?: (delta: string) => void): void {
    const safeDelta = redactSecrets(rawDelta, this.getKnownSecrets?.());
    this.responseText += safeDelta;
    onDelta?.(safeDelta);
    if (runCtx.finalized) return;

    const { nowMs, nowIso } = this.touchStreamActivity(false);
    if (this.isInteractiveRole) {
      const created = this.appendInteractiveStreamField('text', safeDelta, MAX_SUBAGENT_TEXT_CHARS);
      this.snapshot.responsePreview = clipTailText(
        redactSecrets(this.responseText, this.getKnownSecrets?.()),
        MAX_RESPONSE_PREVIEW_CHARS
      );
      this.emitThrottledStreamSnapshot(runCtx, false, created, nowMs);
    } else {
      this.translatorOutputChars += rawDelta.length;
      if (rawDelta) {
        const parts = (this.translatorPendingLine + rawDelta).split(/\r?\n/);
        this.translatorPendingLine = parts.pop() ?? '';
        for (const line of parts) {
          const trimmed = line.trim();
          if (trimmed && !trimmed.startsWith('```')) this.translatorCompletedLines += 1;
        }
      }
      this.updateTranslatorProgress(runCtx, 'generating', nowIso, nowMs, false);
    }
  }

  handleThinkingDelta(runCtx: ActiveSubagentRunContext, rawDelta: string): void {
    if (runCtx.finalized) return;
    const { nowMs, nowIso } = this.touchStreamActivity(true);
    if (this.isInteractiveRole) {
      const safeThinkingDelta = redactSecrets(rawDelta, this.getKnownSecrets?.());
      const created = this.appendInteractiveStreamField('thinking', safeThinkingDelta, MAX_SUBAGENT_THINKING_CHARS);
      this.emitThrottledStreamSnapshot(runCtx, true, created, nowMs);
    } else {
      this.translatorThinkingChars += rawDelta.length;
      this.updateTranslatorProgress(runCtx, 'thinking', nowIso, nowMs, true);
    }
  }

  applyAssistantFallbackContent(content: unknown, allowNonInteractiveText = false): void {
    if (!Array.isArray(content)) return;
    const fallbackThinking = content
      .filter((b: any) => b?.type === 'thinking' && typeof b.thinking === 'string')
      .map((b: any) => b.thinking)
      .join('');
    const fallbackText = content
      .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text)
      .join('');

    if (this.isInteractiveRole) {
      if (fallbackThinking && !this.currentAssistantMsg?.thinking) {
        const target = this.ensureAssistantMsg();
        if (target) {
          target.thinking = clipBoundedStreamField(
            '',
            redactSecrets(fallbackThinking, this.getKnownSecrets?.()),
            MAX_SUBAGENT_THINKING_CHARS
          );
          target.thinkingOffset = target.thinking.length;
        }
      }
      if (fallbackText && !this.currentAssistantMsg?.content) {
        const safeText = redactSecrets(fallbackText, this.getKnownSecrets?.());
        const target = this.ensureAssistantMsg();
        if (target) {
          target.content = clipBoundedStreamField('', safeText, MAX_SUBAGENT_TEXT_CHARS);
          target.contentOffset = target.content.length;
        }
        if (!this.responseText) {
          this.responseText = safeText;
          this.snapshot.responsePreview = clipTailText(safeText, MAX_RESPONSE_PREVIEW_CHARS);
        }
      }
    } else if (allowNonInteractiveText && fallbackText && !this.responseText) {
      this.responseText = redactSecrets(fallbackText, this.getKnownSecrets?.());
    }
  }

  recordUsage(rawUsage: any, provider: string, model: string, usageKindOverride?: string): number | null {
    const normalized = accumulateSubagentUsage(this.usage, rawUsage);
    if (!normalized) return null;
    this.snapshot.usage = { ...this.usage };
    this.tracker.emitUsage(
      {
        sessionId: this.sessionId ?? null,
        taskId: this.taskId,
        role: this.roleName,
        usageKind: usageKindOverride ?? this.usageKind ?? `subagent:${this.roleName}`,
        provider,
        model,
        usage: normalized.usage,
      },
      this.onUsage
    );
    return this.usage.totalTokens;
  }

  buildMetrics(
    status: 'success' | 'error' | 'aborted',
    stopReason: string | null,
    responseChars: number,
    modelStr: string | null,
    errorMsg?: string,
    interruptKind?: SubagentInterruptKind
  ): SubagentRunMetrics {
    const sanitizedError = errorMsg ? redactSecrets(errorMsg, this.getKnownSecrets?.()) : undefined;
    return {
      timestamp: new Date().toISOString(),
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      taskId: this.taskId,
      role: this.roleName,
      model: modelStr,
      thinkingLevel: this.resolvedThinking,
      status,
      ...(interruptKind ? { interruptKind } : {}),
      stopReason,
      durationMs: Math.max(0, Date.now() - this.startedAt),
      usage: { ...this.usage },
      toolCalls: this.toolCalls,
      responseChars,
      ...(sanitizedError ? { error: sanitizedError } : {}),
    };
  }

  createRunContext(opts: {
    session: any;
    queueController?: SessionQueueController;
    emitQueueUpdate?: (runCtx: ActiveSubagentRunContext) => void;
    onBeforeFinalize?: (runCtx: ActiveSubagentRunContext, status: SubagentTaskStatus) => void;
    onAfterFinalizeStatus?: (runCtx: ActiveSubagentRunContext, status: SubagentTaskStatus, nowIso: string) => void;
  }): ActiveSubagentRunContext {
    const queueController = opts.queueController ?? new SessionQueueController();
    const runCtx: ActiveSubagentRunContext = {
      cwd: this.cwd,
      session: opts.session,
      snapshot: this.snapshot,
      recordDiagnostics: this.recordDiagnostics,
      getKnownSecrets: this.getKnownSecrets,
      onTaskUpdated: this.onTaskUpdated,
      toolOutcomeByCallId: new Map(),
      queueController,
      userSteeredNotes: [],
      pendingRestoredDraft: null,
      restoredDraftEmitted: false,
      emitQueueUpdate: () => opts.emitQueueUpdate?.(runCtx),
      lastPersistAtMs: 0,
      finalized: false,
      callsSinceProgress: 0,
      lastSoftStallRemindAt: 0,
      callsSinceDeliverable: 0,
      lastNoDeliverableRemindAt: 0,
      compactionsSinceDeliverable: 0,
      knownEngineHintDetected: false,
      recallFirstNoticed: false,
      recallLoggedInRun: false,
      tmpTextReadCount: 0,
      scratchScriptPaths: new Set(),
      deliveredSkillOrScript: false,
      finalize: (status, activityState, errorMsg) => {
        if (runCtx.finalized) return;
        runCtx.finalized = true;
        this.streamDeltaFlusher.flush();
        opts.onBeforeFinalize?.(runCtx, status);

        const nowIso = new Date().toISOString();
        this.snapshot.status = status;
        this.snapshot.activityState = activityState;
        this.snapshot.isThinking = false;
        if (!this.isInteractiveRole) this.flushTranslatorDone(nowIso);
        this.snapshot.endedAt = nowIso;
        this.snapshot.lastActivityAt = nowIso;
        this.snapshot.durationMs = Math.max(0, Date.now() - this.startedAt);
        this.snapshot.usage = { ...this.usage };
        if (errorMsg) {
          this.snapshot.error = redactSecrets(errorMsg, this.getKnownSecrets?.());
        }
        if (status === 'error' || status === 'aborted') {
          this.snapshot.interruptKind =
            this.snapshot.interruptKind ??
            classifySubagentError(this.snapshot.error || errorMsg || '', status === 'aborted').kind;
        }

        opts.onAfterFinalizeStatus?.(runCtx, status, nowIso);

        if (this.isInteractiveRole && Array.isArray(this.snapshot.messages)) {
          const lastMsg = this.snapshot.messages[this.snapshot.messages.length - 1];
          if (
            lastMsg?.role === 'assistant' &&
            lastMsg.turnTaskId === this.taskId &&
            !lastMsg.content &&
            !lastMsg.thinking &&
            (!lastMsg.tools || lastMsg.tools.length === 0)
          ) {
            this.snapshot.messages.pop();
          } else if (lastMsg?.role === 'assistant' && lastMsg.turnTaskId === this.taskId && status !== 'completed') {
            lastMsg.error = true;
          }
          if (this.currentAssistantMsg?.thinking === '') {
            delete this.currentAssistantMsg.thinking;
          }
        }

        syncSnapshotCounters(this.snapshot);
        this.tracker.unregisterActiveRun(this.taskId);
        this.recordEvent(`task_${status}`, {
          timestamp: nowIso,
          activityState,
          durationMs: this.snapshot.durationMs,
          ...(this.snapshot.interruptKind ? { interruptKind: this.snapshot.interruptKind } : {}),
          ...(this.snapshot.error ? { error: this.snapshot.error } : {}),
        });
        this.tracker.emitAndPersistSnapshot(runCtx, true);
      },
    };
    return runCtx;
  }

  start(runCtx: ActiveSubagentRunContext): void {
    this.tracker.registerActiveRun(this.taskId, runCtx);
    this.recordEvent('task_started', { timestamp: this.startedAtIso });
    this.tracker.emitAndPersistSnapshot(runCtx, true);
  }

  failAndThrow(
    runCtx: ActiveSubagentRunContext,
    opts: {
      status: 'aborted' | 'error';
      message: string;
      stopReason: string;
      responseChars: number;
      modelKey: string | null;
      existingError?: any;
      extraProps?: Record<string, unknown>;
      beforeThrow?: () => void;
    }
  ): never {
    runCtx.finalize(opts.status, opts.status, opts.message);
    const kind =
      this.snapshot.interruptKind ?? classifySubagentError(opts.message, opts.status === 'aborted').kind;
    const metrics = this.buildMetrics(
      opts.status,
      opts.stopReason,
      opts.responseChars,
      opts.modelKey,
      opts.message,
      kind
    );
    if (this.recordDiagnostics) appendSubagentDiagnostic(this.cwd, metrics);
    opts.beforeThrow?.();
    const err: any = opts.existingError ?? new Error(opts.message);
    err.metrics = metrics;
    err.taskId = this.taskId;
    err.interruptKind = kind;
    err.snapshot = cloneTaskSnapshot(this.snapshot);
    if (opts.extraProps) Object.assign(err, opts.extraProps);
    throw err;
  }

  succeed(
    runCtx: ActiveSubagentRunContext,
    trimmed: string,
    stopReason: string,
    modelKey: string | null,
    extra: Partial<SubagentRunResult>
  ): SubagentRunResult {
    runCtx.finalize('completed', 'completed');
    const metrics = this.buildMetrics('success', stopReason, trimmed.length, modelKey);
    if (this.recordDiagnostics) appendSubagentDiagnostic(this.cwd, metrics);
    return {
      taskId: this.taskId,
      text: trimmed,
      metrics,
      snapshot: cloneTaskSnapshot(this.snapshot),
      ...extra,
    };
  }
}

/**
 * Unified task snapshot tracker, event bus, and disk diagnostics store shared by both
 * the lightweight `BatchWorkerPool` and the full `InteractiveSubagentManager`, ensuring
 * frontend `SubagentTaskView` receives identical live observability regardless of engine.
 */
export class SubagentTaskTracker {
  private defaultOnTaskUpdated: SubagentTaskUpdatedListener | null = null;
  private defaultOnUsage: SubagentUsageListener | null = null;
  private defaultOnStreamDelta: SubagentStreamDeltaListener | null = null;
  private defaultOnQueueUpdated: SubagentQueueUpdatedListener | null = null;
  private defaultOnQueueRestored: SubagentQueueRestoredListener | null = null;
  private activeRuns = new Map<string, ActiveSubagentRunContext>();
  private taskAbortControllers = new Map<string, AbortController>();
  private memoryTasksByCwd = new Map<string, Map<string, SubagentTaskSnapshot>>();
  private diskTasksCacheByCwd = new Map<
    string,
    Map<string, { mtimeMs: number; size: number; snapshot: SubagentTaskSnapshot }>
  >();
  private summaryIndexByCwd = new Map<string, Map<string, CachedSubagentSummaryEntry>>();
  private loadedSummaryIndexCwds = new Set<string>();
  private compactingTasks = new Set<string>();
  private isResumableTaskFn: ((taskId: string) => boolean) | null = null;

  setResumableCheck(fn: (taskId: string) => boolean): void {
    this.isResumableTaskFn = fn;
  }

  setOnTaskUpdated(listener: SubagentTaskUpdatedListener | null): void {
    this.defaultOnTaskUpdated = listener;
  }

  setOnUsage(listener: SubagentUsageListener | null): void {
    this.defaultOnUsage = listener;
  }

  setOnStreamDelta(listener: SubagentStreamDeltaListener | null): void {
    this.defaultOnStreamDelta = listener;
  }

  setOnQueueUpdated(listener: SubagentQueueUpdatedListener | null): void {
    this.defaultOnQueueUpdated = listener;
  }

  setOnQueueRestored(listener: SubagentQueueRestoredListener | null): void {
    this.defaultOnQueueRestored = listener;
  }

  getDefaultOnTaskUpdated(): SubagentTaskUpdatedListener | null {
    return this.defaultOnTaskUpdated;
  }

  getDefaultOnStreamDelta(): SubagentStreamDeltaListener | null {
    return this.defaultOnStreamDelta;
  }

  emitUsage(event: SubagentUsageDeltaEvent, override?: SubagentUsageListener): void {
    (override ?? this.defaultOnUsage)?.(event);
  }

  emitQueueUpdated(event: SubagentQueueUpdatedEvent): void {
    this.defaultOnQueueUpdated?.(event);
  }

  emitQueueRestored(event: SubagentQueueRestoredEvent): void {
    this.defaultOnQueueRestored?.(event);
  }

  emitTaskSnapshot(
    summary: SubagentTaskSummary,
    snapshot: SubagentTaskSnapshot,
    runListener?: SubagentTaskUpdatedListener
  ): void {
    runListener?.(summary, snapshot);
    if (this.defaultOnTaskUpdated && this.defaultOnTaskUpdated !== runListener) {
      this.defaultOnTaskUpdated(summary, snapshot);
    }
  }

  isCompacting(taskId: string): boolean {
    return this.compactingTasks.has(taskId);
  }

  markCompacting(taskId: string, active: boolean): void {
    if (active) this.compactingTasks.add(taskId);
    else this.compactingTasks.delete(taskId);
  }

  registerActiveRun(taskId: string, run: ActiveSubagentRunContext): void {
    this.activeRuns.set(taskId, run);
  }

  unregisterActiveRun(taskId: string): void {
    this.activeRuns.delete(taskId);
  }

  getActiveRun(taskId: string): ActiveSubagentRunContext | undefined {
    return this.activeRuns.get(taskId);
  }

  registerAbortController(taskId: string, controller: AbortController): void {
    this.taskAbortControllers.set(taskId, controller);
  }

  unregisterAbortController(taskId: string, controller: AbortController): void {
    if (this.taskAbortControllers.get(taskId) === controller) {
      this.taskAbortControllers.delete(taskId);
    }
  }

  hasActiveTasks(): boolean {
    return this.activeRuns.size > 0 || this.taskAbortControllers.size > 0;
  }

  getMemorySnapshot(cwd: string, taskId: string): SubagentTaskSnapshot | undefined {
    return this.memoryTasksByCwd.get(normalizeWorkspaceKey(cwd))?.get(taskId);
  }

  rememberSnapshot(cwd: string, snapshot: SubagentTaskSnapshot, alreadyCloned = false): void {
    const key = normalizeWorkspaceKey(cwd);
    let map = this.memoryTasksByCwd.get(key);
    if (!map) {
      map = new Map();
      this.memoryTasksByCwd.set(key, map);
    }
    map.set(snapshot.taskId, alreadyCloned ? snapshot : cloneTaskSnapshot(snapshot));
    if (map.size > MAX_MEMORY_TASKS_PER_CWD) {
      const sorted = Array.from(map.values()).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      for (const old of sorted.slice(0, map.size - MAX_MEMORY_TASKS_PER_CWD)) {
        if (old.status !== 'running') map.delete(old.taskId);
      }
    }
  }

  emitAndPersistSnapshot(run: ActiveSubagentRunContext, forceDisk = false): void {
    if (run.budgetMaxToolCalls && run.budgetMaxToolCalls > 0) {
      run.snapshot.maxToolCalls = run.budgetMaxToolCalls;
    } else {
      delete run.snapshot.maxToolCalls;
    }
    if (run.budgetMaxStallCalls && run.budgetMaxStallCalls > 0) {
      run.snapshot.maxStallCalls = run.budgetMaxStallCalls;
      run.snapshot.callsSinceProgress = run.callsSinceProgress;
    } else {
      delete run.snapshot.maxStallCalls;
      delete run.snapshot.callsSinceProgress;
    }
    syncSnapshotCounters(run.snapshot);
    const copy = cloneTaskSnapshot(run.snapshot);
    this.rememberSnapshot(run.cwd, copy, true);
    const now = Date.now();
    if (run.recordDiagnostics && (forceDisk || now - run.lastPersistAtMs >= DELTA_PERSIST_INTERVAL_MS)) {
      run.lastPersistAtMs = now;
      persistTaskSnapshotToDisk(run.cwd, copy);
    }
    this.emitTaskSnapshot(toSubagentTaskSummary(copy), copy, run.onTaskUpdated);
  }

  setTaskResumableFlag(cwd: string, taskId: string, resumable: boolean): void {
    const snap = this.getMemorySnapshot(cwd, taskId);
    if (!snap || Boolean(snap.resumable) === resumable) return;
    snap.resumable = resumable;
    if (fs.existsSync(resolveWorkspacePaths(cwd).subagentTaskFile(taskId))) {
      persistTaskSnapshotToDisk(cwd, snap);
    }
    const copy = cloneTaskSnapshot(snap);
    this.defaultOnTaskUpdated?.(toSubagentTaskSummary(copy), copy);
  }

  markTaskProgress(cwd: string, taskId: string, summary: string, artifactPath?: string): void {
    const run = this.activeRuns.get(taskId);
    const nowIso = new Date().toISOString();
    if (run && !run.finalized) {
      run.snapshot.lastActivityAt = nowIso;
      run.snapshot.lastProgressAt = nowIso;
      run.snapshot.lastProgressSummary = summary;
      if (artifactPath && !run.snapshot.artifacts.includes(artifactPath)) {
        run.snapshot.artifacts.push(artifactPath);
      }
      appendSnapshotEvent(run.cwd, run.recordDiagnostics, run.snapshot, 'progress', {
        timestamp: nowIso,
        ...(artifactPath ? { artifact: artifactPath } : {}),
      });
      this.emitAndPersistSnapshot(run, true);
      return;
    }

    const existing = this.getMemorySnapshot(cwd, taskId);
    if (existing) {
      existing.lastProgressAt = nowIso;
      existing.lastProgressSummary = summary;
      if (artifactPath && !existing.artifacts.includes(artifactPath)) {
        existing.artifacts.push(artifactPath);
      }
      syncSnapshotCounters(existing);
      if (fs.existsSync(resolveWorkspacePaths(cwd).subagentTaskFile(taskId))) {
        persistTaskSnapshotToDisk(cwd, existing);
      }
    }
  }

  abortSessionImmediate(session: any): void {
    if (!session) return;
    for (const method of ['abortRetry', 'abortCompaction', 'abortBash'] as const) {
      try {
        session[method]?.();
      } catch {
        // Ignore intermediate abort errors
      }
    }
    try {
      void Promise.resolve(session.abort?.()).catch(() => {});
    } catch {
      // Ignore underlying abort error
    }
  }

  private abortActiveRun(run: ActiveSubagentRunContext, reason: string): RestoredDraftPayload | null {
    if (!run.pendingRestoredDraft) {
      run.pendingRestoredDraft = run.queueController.clearForRestore(run.session);
    }
    run.finalize('aborted', 'aborted', reason);
    this.abortSessionImmediate(run.session);
    return run.pendingRestoredDraft;
  }

  private abortControllerSafe(ctrl: AbortController, reason: string): boolean {
    if (ctrl.signal.aborted) return false;
    try {
      ctrl.abort(reason);
    } catch {
      // Ignore abort controller error
    }
    return true;
  }

  abortActiveTasks(reason = '主会话已手动中止任务。'): void {
    for (const run of Array.from(this.activeRuns.values())) {
      if (!run.finalized) this.abortActiveRun(run, reason);
    }
    for (const ctrl of Array.from(this.taskAbortControllers.values())) {
      this.abortControllerSafe(ctrl, reason);
    }
  }

  abortTaskWithResult(
    taskId: string,
    reason = '用户已手动中止子代理任务。'
  ): { aborted: boolean; restoredDraft: RestoredDraftPayload | null } {
    const cleanId = taskId.trim();
    if (!cleanId) return { aborted: false, restoredDraft: null };
    const run = this.activeRuns.get(cleanId);
    let restoredDraft: RestoredDraftPayload | null = null;
    let aborted = false;
    if (run && !run.finalized) {
      restoredDraft = this.abortActiveRun(run, reason);
      aborted = true;
    }
    const ctrl = this.taskAbortControllers.get(cleanId);
    if (ctrl && this.abortControllerSafe(ctrl, reason)) aborted = true;
    return { aborted, restoredDraft: restoredDraft ?? run?.pendingRestoredDraft ?? null };
  }

  normalizeLoadedSnapshot(parsed: SubagentTaskSnapshot): SubagentTaskSnapshot {
    const isActive = this.activeRuns.has(parsed.taskId);
    if (parsed.status === 'running' && !isActive) {
      parsed.status = 'error';
      parsed.interruptKind = parsed.interruptKind || 'aborted';
      parsed.activityState = 'unknown';
      parsed.isThinking = false;
      parsed.error = parsed.error || '服务已重启或连接中断，任务结束状态未知。';
      const failRunning = <T extends { status: string; isError?: boolean }>(t: T): T =>
        t.status === 'running' ? { ...t, status: 'error', isError: true } : t;
      parsed.toolCalls = (parsed.toolCalls ?? []).map(failRunning);
      if (Array.isArray(parsed.messages)) {
        parsed.messages = parsed.messages.map((m) =>
          Array.isArray(m.tools) ? { ...m, tools: m.tools.map(failRunning) } : m
        );
      }
    }
    if (!isActive) {
      delete parsed.pendingQueue;
      delete parsed.pendingQueueCount;
      delete parsed.queuedCompaction;
      if (!this.compactingTasks.has(parsed.taskId) && parsed.activityState === 'compacting') {
        parsed.activityState = parsed.status === 'completed' ? 'completed' : 'unknown';
      }
    }
    parsed.resumable = this.isResumableTaskFn ? this.isResumableTaskFn(parsed.taskId) : false;
    if (parsed.interactive === undefined) {
      parsed.interactive = parsed.role !== 'translator';
    }
    return parsed;
  }

  private normalizeLoadedSummary(raw: SubagentTaskSummary): SubagentTaskSummary {
    const summary: SubagentTaskSummary = {
      ...raw,
      ...(raw.queuedCompaction !== undefined
        ? { queuedCompaction: raw.queuedCompaction ? { ...raw.queuedCompaction } : null }
        : {}),
      ...(raw.contextUsage !== undefined
        ? { contextUsage: raw.contextUsage ? { ...raw.contextUsage } : null }
        : {}),
    };
    const isActive = this.activeRuns.has(summary.taskId);
    if (summary.status === 'running' && !isActive) {
      summary.status = 'error';
      summary.interruptKind = summary.interruptKind || 'aborted';
      summary.activityState = 'unknown';
      summary.isThinking = false;
      summary.error = summary.error || '服务已重启或连接中断，任务结束状态未知。';
    }
    if (!isActive) {
      delete summary.pendingQueueCount;
      delete summary.queuedCompaction;
      if (!this.compactingTasks.has(summary.taskId) && summary.activityState === 'compacting') {
        summary.activityState = summary.status === 'completed' ? 'completed' : 'unknown';
      }
    }
    summary.resumable = this.isResumableTaskFn ? this.isResumableTaskFn(summary.taskId) : false;
    if (summary.interactive === undefined) {
      summary.interactive = summary.role !== 'translator';
    }
    return summary;
  }

  private getOrLoadSummaryIndex(cwdKey: string, tasksDir: string): Map<string, CachedSubagentSummaryEntry> {
    let indexMap = this.summaryIndexByCwd.get(cwdKey);
    if (!indexMap) {
      indexMap = new Map();
      this.summaryIndexByCwd.set(cwdKey, indexMap);
    }
    if (this.loadedSummaryIndexCwds.has(cwdKey)) {
      return indexMap;
    }
    this.loadedSummaryIndexCwds.add(cwdKey);
    const indexPath = path.join(tasksDir, SUBAGENT_INDEX_FILENAME);
    try {
      if (fs.existsSync(indexPath)) {
        const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as PersistedSubagentIndexFile;
        if (parsed && parsed.version === SUBAGENT_INDEX_VERSION && parsed.entries && typeof parsed.entries === 'object') {
          for (const [fileName, entry] of Object.entries(parsed.entries)) {
            if (
              entry &&
              typeof entry.mtimeMs === 'number' &&
              typeof entry.size === 'number' &&
              entry.summary &&
              typeof entry.summary.taskId === 'string'
            ) {
              indexMap.set(fileName, entry);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt index; it will be rebuilt incrementally from task files
    }
    return indexMap;
  }

  private persistSummaryIndex(tasksDir: string, indexMap: Map<string, CachedSubagentSummaryEntry>): void {
    try {
      const entries: Record<string, CachedSubagentSummaryEntry> = {};
      for (const [fileName, entry] of indexMap.entries()) {
        entries[fileName] = entry;
      }
      const payload: PersistedSubagentIndexFile = {
        version: SUBAGENT_INDEX_VERSION,
        entries,
      };
      atomicWriteFile(path.join(tasksDir, SUBAGENT_INDEX_FILENAME), JSON.stringify(payload));
    } catch {
      // Index persistence is best-effort and must never fail listing
    }
  }

  private readCachedDiskSnapshot(
    cwdKey: string,
    filePath: string,
    fileName: string,
    windowOptions?: SubagentMessageWindowOptions
  ): SubagentTaskSnapshot | null {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    let diskCache = this.diskTasksCacheByCwd.get(cwdKey);
    const cached = diskCache?.get(fileName);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cloneTaskSnapshot(cached.snapshot, windowOptions);
    }
    const rawParsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as SubagentTaskSnapshot;
    if (!rawParsed?.taskId) return null;
    if (!diskCache) {
      diskCache = new Map();
      this.diskTasksCacheByCwd.set(cwdKey, diskCache);
    }
    diskCache.set(fileName, { mtimeMs: st.mtimeMs, size: st.size, snapshot: rawParsed });
    return cloneTaskSnapshot(rawParsed, windowOptions);
  }

  listTasks(cwd: string, sessionId?: string | null, options?: { limit?: number }): SubagentTaskSummary[] {
    const cwdKey = normalizeWorkspaceKey(cwd);
    const byId = new Map<string, SubagentTaskSummary>();

    for (const run of this.activeRuns.values()) {
      if (normalizeWorkspaceKey(run.cwd) === cwdKey) {
        byId.set(run.snapshot.taskId, this.normalizeLoadedSummary(toSubagentTaskSummary(run.snapshot)));
      }
    }

    const memMap = this.memoryTasksByCwd.get(cwdKey);
    if (memMap) {
      for (const snap of memMap.values()) {
        if (!byId.has(snap.taskId)) {
          byId.set(snap.taskId, this.normalizeLoadedSummary(toSubagentTaskSummary(snap)));
        }
      }
    }

    const tasksDir = resolveWorkspacePaths(cwd).subagentTasksDir;
    if (fs.existsSync(tasksDir)) {
      const seenFiles = new Set<string>();
      const summaryIndex = this.getOrLoadSummaryIndex(cwdKey, tasksDir);
      let indexDirty = false;
      try {
        for (const entry of fs.readdirSync(tasksDir, { withFileTypes: true })) {
          if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.endsWith('.json')) continue;
          seenFiles.add(entry.name);
          const taskIdFromName = entry.name.slice(0, -5);
          const filePath = path.join(tasksDir, entry.name);
          try {
            const st = fs.lstatSync(filePath);
            if (st.isSymbolicLink() || !st.isFile()) continue;
            const indexed = summaryIndex.get(entry.name);
            if (indexed && indexed.mtimeMs === st.mtimeMs && indexed.size === st.size) {
              if (!byId.has(indexed.summary.taskId)) {
                byId.set(indexed.summary.taskId, this.normalizeLoadedSummary(indexed.summary));
              }
              continue;
            }
            if (byId.has(taskIdFromName)) {
              const liveSummary = byId.get(taskIdFromName)!;
              if (liveSummary.status !== 'running') {
                summaryIndex.set(entry.name, { mtimeMs: st.mtimeMs, size: st.size, summary: liveSummary });
                indexDirty = true;
              }
              continue;
            }
            const rawParsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as SubagentTaskSnapshot;
            if (!rawParsed?.taskId) continue;
            syncSnapshotCounters(rawParsed);
            const rawSummary = toSubagentTaskSummary(rawParsed);
            summaryIndex.set(entry.name, { mtimeMs: st.mtimeMs, size: st.size, summary: rawSummary });
            indexDirty = true;
            if (!byId.has(rawSummary.taskId)) {
              byId.set(rawSummary.taskId, this.normalizeLoadedSummary(rawSummary));
            }
          } catch {
            // Skip unreadable or partially written task JSON
          }
        }
        for (const cachedKey of Array.from(summaryIndex.keys())) {
          if (!seenFiles.has(cachedKey)) {
            summaryIndex.delete(cachedKey);
            indexDirty = true;
          }
        }
        const diskCache = this.diskTasksCacheByCwd.get(cwdKey);
        if (diskCache) {
          for (const cachedKey of Array.from(diskCache.keys())) {
            if (!seenFiles.has(cachedKey)) diskCache.delete(cachedKey);
          }
        }
        if (indexDirty) {
          this.persistSummaryIndex(tasksDir, summaryIndex);
        }
      } catch {
        // Ignore directory listing failure
      }
    } else {
      this.diskTasksCacheByCwd.delete(cwdKey);
      this.summaryIndexByCwd.delete(cwdKey);
      this.loadedSummaryIndexCwds.delete(cwdKey);
    }

    const filterSession = Boolean(sessionId);
    const summaries = Array.from(byId.values())
      .filter((t) => (!filterSession ? true : t.sessionId === sessionId))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const limit = typeof options?.limit === 'number' && options.limit > 0 ? Math.floor(options.limit) : 0;
    return limit > 0 ? summaries.slice(0, limit) : summaries;
  }

  getTask(
    cwd: string,
    taskId: string,
    windowOptions?: SubagentMessageWindowOptions
  ): SubagentTaskSnapshot | null {
    const cleanId = taskId.trim();
    if (!cleanId || cleanId.includes('..') || cleanId.includes('/') || cleanId.includes('\\')) return null;

    const cwdKey = normalizeWorkspaceKey(cwd);
    const active = this.activeRuns.get(cleanId);
    if (active && normalizeWorkspaceKey(active.cwd) === cwdKey) {
      return cloneTaskSnapshot(active.snapshot, windowOptions);
    }

    const mem = this.memoryTasksByCwd.get(cwdKey)?.get(cleanId);
    if (mem) return this.normalizeLoadedSnapshot(cloneTaskSnapshot(mem, windowOptions));

    const filePath = resolveWorkspacePaths(cwd).subagentTaskFile(cleanId);
    try {
      if (!fs.existsSync(filePath)) return null;
      const parsed = this.readCachedDiskSnapshot(cwdKey, filePath, `${cleanId}.json`, windowOptions);
      if (!parsed) return null;
      const normalized = this.normalizeLoadedSnapshot(parsed);
      if (normalized.status !== 'running' && !windowOptions) {
        this.rememberSnapshot(cwd, normalized, false);
      }
      return normalized;
    } catch {
      return null;
    }
  }
}
