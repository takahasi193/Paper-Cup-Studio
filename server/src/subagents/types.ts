import crypto from 'node:crypto';
import path from 'node:path';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { Usage } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { BUILTIN_SUBAGENTS } from './roles.js';
import {
  countQueuedMessages,
  type PendingQueueState,
  type QueuedMessageMode,
  type RestoredDraftPayload,
  type SessionQueueController,
} from '../runtime/message-queue.js';
import type { ChatImageAttachment } from '../runtime/image-attachments.js';
import {
  isCompactionNoopError,
  type CompactionReason,
  type CompactionSummaryInfo,
} from '../runtime/compaction.js';
import { redactSecrets } from '../security/secrets.js';

export interface SubagentToolCallStat {
  tool: string;
  durationMs: number;
  isError: boolean;
}

export interface SubagentUsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  reasoningTokens?: number;
}

export interface SubagentContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
  triggerTokens?: number;
}

export type SubagentInterruptKind =
  | 'quota_exhausted'
  | 'rate_limited'
  | 'auth_error'
  | 'aborted'
  | 'content_blocked'
  | 'timeout'
  | 'error';

export const STATELESS_TOOLLESS_BUILTIN_ROLES = new Set([
  'translator',
  'role-checker',
  'scene-summarizer',
  'story-analyst',
]);

export const DYNAMIC_SUBAGENT_FORBIDDEN_TOOLS = new Set([
  'vn_writeback',
  'vn_accept',
  'vn_release',
  'vn_apply',
  'vn_promote_skill',
  'vn_translate_batches',
  'vn_post_qa_parallel',
  'delegate_task',
  'create_subagent',
]);

export const DYNAMIC_SUBAGENT_ALLOWED_TOOLS = new Set([
  'read',
  'ls',
  'find',
  'grep',
  'write',
  'edit',
  'bash',
  'vn_run_script',
  'vn_detect',
  'vn_status',
  'vn_qa',
  'vn_learn_skill',
  'vn_oss_tool',
  'vn_adapter_verify',
  'vn_re_inspect',
  'vn_re_lookup',
  'vn_re_trace',
  'vn_patch_font',
]);

export interface SubagentRunMetrics {
  timestamp: string;
  sessionId?: string | null;
  taskId?: string;
  role: string;
  model: string | null;
  thinkingLevel: string;
  status: 'success' | 'error' | 'aborted';
  interruptKind?: SubagentInterruptKind;
  stopReason: string | null;
  durationMs: number;
  usage: SubagentUsageStats;
  toolCalls: SubagentToolCallStat[];
  responseChars: number;
  error?: string;
}

export type SubagentTaskStatus = 'running' | 'completed' | 'error' | 'aborted';

export type SubagentActivityState =
  | 'waiting_model'
  | 'running_tool'
  | 'compacting'
  | 'completed'
  | 'error'
  | 'aborted'
  | 'unknown';

export interface SubagentTaskToolEvent {
  callId: string;
  tool: string;
  argsSummary: string;
  args?: unknown;
  status: 'running' | 'completed' | 'error' | 'aborted';
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  isError?: boolean;
  resultSummary?: string;
  savedOutputPath?: string;
  producedArtifact?: string;
}

export interface SubagentChatToolCall {
  callId: string;
  tool: string;
  args?: unknown;
  result?: string;
  isError?: boolean;
  status: 'running' | 'completed' | 'error' | 'aborted';
  durationMs?: number;
  savedOutputPath?: string;
  producedArtifact?: string;
}

export interface SubagentChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'compaction';
  content: string;
  images?: ChatImageAttachment[];
  contentOffset?: number;
  thinking?: string;
  thinkingOffset?: number;
  tools?: SubagentChatToolCall[];
  timestamp: string;
  error?: boolean;
  turnTaskId?: string;
  origin?: 'delegated' | 'direct_user';
  deliveryMode?: QueuedMessageMode;
  compaction?: {
    reason: CompactionReason;
    tokensBefore: number;
    tokensAfter: number;
    focus?: string;
    checkpointPath?: string;
  };
}

export interface SubagentUserSteerNote {
  mode: QueuedMessageMode;
  text: string;
  timestamp: string;
}

interface SubagentTaskEventBase {
  taskId: string;
  threadId: string;
  sessionId: string | null;
  role: string;
}

export interface SubagentStreamDeltaEvent extends SubagentTaskEventBase {
  messageId: string;
  kind: 'thinking' | 'text';
  delta: string;
  seq: number;
  offset: number;
  endOffset: number;
}

export type SubagentStreamDeltaListener = (event: SubagentStreamDeltaEvent) => void;

export interface SubagentQueueUpdatedEvent extends SubagentTaskEventBase {
  queue: PendingQueueState;
}

export type SubagentQueueUpdatedListener = (event: SubagentQueueUpdatedEvent) => void;

export interface SubagentQueueRestoredEvent extends SubagentTaskEventBase {
  restoredDraft: RestoredDraftPayload;
  reason: 'aborted' | 'error';
}

export type SubagentQueueRestoredListener = (event: SubagentQueueRestoredEvent) => void;

export interface SubagentTaskSummary {
  taskId: string;
  threadId?: string;
  resumedFromTaskId?: string;
  sessionId: string | null;
  parentCallId?: string;
  role: string;
  model: string | null;
  thinkingLevel: string;
  status: SubagentTaskStatus;
  interruptKind?: SubagentInterruptKind;
  activityState: SubagentActivityState;
  stage: string;
  startedAt: string;
  endedAt?: string;
  lastActivityAt: string;
  lastProgressAt: string | null;
  lastProgressSummary: string | null;
  durationMs: number;
  toolCallCount: number;
  errorCount: number;
  artifactsCount: number;
  consecutiveHypothesisFailures: number;
  pivotWarningCount: number;
  resumable?: boolean;
  interactive?: boolean;
  maxToolCalls?: number;
  callsSinceProgress?: number;
  maxStallCalls?: number;
  isThinking?: boolean;
  pendingQueueCount?: number;
  userSteerCount?: number;
  compactionCount?: number;
  queuedCompaction?: { focus?: string } | null;
  contextUsage?: SubagentContextUsage | null;
  taskSummary: string;
  error?: string;
}

export interface SubagentMessageWindowMeta {
  totalCount: number;
  startIndex: number;
  endIndex: number;
  hasMore: boolean;
}

export interface SubagentMessageWindowOptions {
  limit?: number;
  before?: number;
}

export interface SubagentTaskSnapshot extends SubagentTaskSummary {
  taskPrompt: string;
  maxConsecutiveFailures: number;
  artifacts: string[];
  pivotWarnings: string[];
  retryCount: number;
  usage: SubagentUsageStats;
  toolCalls: SubagentTaskToolEvent[];
  responsePreview: string;
  messages?: SubagentChatMessage[];
  messageWindow?: SubagentMessageWindowMeta;
  pendingQueue?: PendingQueueState;
}

export type SubagentTaskUpdatedListener = (
  summary: SubagentTaskSummary,
  snapshot: SubagentTaskSnapshot
) => void;

export interface SubagentUsageDeltaEvent {
  sessionId: string | null;
  taskId: string;
  role: string;
  usageKind: string;
  provider: string;
  model: string;
  usage: Usage;
}

export type SubagentUsageListener = (event: SubagentUsageDeltaEvent) => void;

export interface SubagentSessionOptions {
  cwd: string;
  model?: any;
  modelSpec?: string;
  modelRuntime?: any;
  resolveModelById?: (spec: string) => any;
  thinkingLevel?: ThinkingLevel;
  customTools?: ToolDefinition[];
  getKnownSecrets?: () => Iterable<string>;
  onPostWriteNotice?: (relPosix: string) => string | null;
}

export interface SubagentRunCallbacks {
  onDelta?: (delta: string) => void;
  signal?: AbortSignal;
  sessionId?: string | null;
  parentCallId?: string;
  taskId?: string;
  origin?: 'delegated' | 'direct_user';
  images?: ChatImageAttachment[];
  recordDiagnostics?: boolean;
  onTaskUpdated?: SubagentTaskUpdatedListener;
  onStreamDelta?: SubagentStreamDeltaListener;
  usageKind?: string;
  onUsage?: SubagentUsageListener;
}

export interface SubagentRunOptions extends SubagentSessionOptions, SubagentRunCallbacks {
  resumeTaskId?: string;
  /** Optional raw thinking character cap for stateless batch workers (`0` disables runaway abort). */
  maxThinkingChars?: number;
}

export interface SubagentPromptRunOptions extends SubagentRunCallbacks {
  threadId?: string;
  resumedFromTaskId?: string;
  priorMessages?: SubagentChatMessage[];
  priorCompactionCount?: number;
  displayTaskPrompt?: string;
}

export interface SubagentRunResult {
  taskId: string;
  text: string;
  metrics: SubagentRunMetrics;
  snapshot: SubagentTaskSnapshot;
  resumed?: boolean;
  resumedFromTaskId?: string;
  resumeFallback?: boolean;
  resumable?: boolean;
  deliveredSkillOrScript?: boolean;
  userSteeredNotes?: SubagentUserSteerNote[];
}

export interface SubagentCompactResult {
  ok: true;
  status: 'compacted' | 'noop' | 'queued';
  taskId: string;
  result?: CompactionSummaryInfo;
  message?: string;
  focus?: string;
}

export interface ManagedSubagentSession {
  role: string;
  model: string | null;
  prompt: (task: string, runOptions?: SubagentPromptRunOptions) => Promise<SubagentRunResult>;
  compact?: (focus?: string) => Promise<{
    result: any;
    summaryInfo: CompactionSummaryInfo;
    contextUsage: SubagentContextUsage | null;
  }>;
  getContextUsage?: () => SubagentContextUsage | null;
  waitForIdle?: () => Promise<void>;
  canResume?: () => boolean;
  dispose: () => void;
}

export interface ToolOutcomeMeta {
  isError: boolean;
  resultSummary?: string;
  fullResultText?: string;
  savedOutputPath?: string;
  producedArtifact?: string;
}

export interface ActiveSubagentRunContext {
  cwd: string;
  session: any;
  snapshot: SubagentTaskSnapshot;
  recordDiagnostics: boolean;
  getKnownSecrets?: () => Iterable<string>;
  onTaskUpdated?: SubagentTaskUpdatedListener;
  toolOutcomeByCallId: Map<string, ToolOutcomeMeta>;
  queueController: SessionQueueController;
  userSteeredNotes: SubagentUserSteerNote[];
  pendingRestoredDraft: RestoredDraftPayload | null;
  restoredDraftEmitted: boolean;
  emitQueueUpdate: () => void;
  lastPersistAtMs: number;
  finalized: boolean;
  researchGuardrailsEnabled?: boolean;
  budgetMaxToolCalls?: number;
  budgetHardStopFailures?: number;
  budgetMaxStallCalls?: number;
  budgetMaxNoDeliverableCompactions?: number;
  budgetMaxTokens?: number;
  callsSinceProgress: number;
  lastStallTurnKey?: string;
  lastSoftStallRemindAt: number;
  callsSinceDeliverable: number;
  lastDeliverableTurnKey?: string;
  lastNoDeliverableRemindAt: number;
  compactionsSinceDeliverable: number;
  pendingCompactionWarning?: string;
  knownEngineHintDetected: boolean;
  recallFirstNoticed: boolean;
  recallLoggedInRun: boolean;
  tmpTextReadCount: number;
  scratchScriptPaths: Set<string>;
  deliveredSkillOrScript: boolean;
  budgetResumable?: boolean;
  budgetAbortReason?: string;
  budgetTimer?: ReturnType<typeof setTimeout>;
  queuedCompaction?: { focus?: string } | null;
  finalize: (status: SubagentTaskStatus, activityState: SubagentActivityState, errorMsg?: string) => void;
}

export interface ResumableSubagentEntry {
  taskId: string;
  role: string;
  cwd: string;
  cwdKey: string;
  modelKey: string | null;
  managed: ManagedSubagentSession;
  resumeCount: number;
  createdAtMs: number;
  ttlTimer?: ReturnType<typeof setTimeout>;
}

export interface SubagentPolicyToolContext {
  cwd: string;
  toolCallId: string;
  toolName: string;
  params: Record<string, any>;
  textOut: string;
  isFailure: boolean;
  rawRes: any;
  savedOutputPath?: string;
  producedArtifact?: string;
  progressSummary?: string;
  run: ActiveSubagentRunContext;
  triggerHardStop: (stopMessage: string) => void;
}

export interface SubagentPolicyToolNotices {
  pivotNotice?: string | null;
  budgetNotice?: string | null;
  efficiencyNotice?: string | null;
}

export interface SubagentPolicyHook {
  readonly id: string;
  appliesTo(roleName: string, allowedTools?: readonly string[]): boolean;
  initializeRun(run: ActiveSubagentRunContext, cwd: string, roleName: string): void;
  beforeToolExecute?(run: ActiveSubagentRunContext, toolCallId: string): { stopMessage: string } | null;
  afterToolExecute?(ctx: SubagentPolicyToolContext): SubagentPolicyToolNotices;
  onUsageRecorded?(run: ActiveSubagentRunContext, totalTokens: number): { stopMessage?: string } | null;
  onCompactionEnded?(
    run: ActiveSubagentRunContext,
    totalTokens: number
  ): { stopMessage?: string; warning?: string } | null;
  onUserSteered?(run: ActiveSubagentRunContext): void;
  disposeRun?(run: ActiveSubagentRunContext): void;
}

export const TOOL_CALL_MARKUP_RE = /<tool_call\b|<\/tool_call>|<function\s*=|<\/function>|<invoke\b/i;
export const MAX_TASK_PROMPT_CHARS = 4000;
export const MAX_RESPONSE_PREVIEW_CHARS = 12000;
export const MAX_RESULT_SUMMARY_CHARS = 800;
export const MAX_ARGS_STRING_CHARS = 1200;
export const DELTA_PERSIST_INTERVAL_MS = 800;
export const MAX_MEMORY_TASKS_PER_CWD = 120;
export const DEFAULT_RESUMABLE_SESSION_TTL_MS = 10 * 60 * 1000;
export const MAX_RESUMABLE_SESSIONS = 6;
export const MAX_RESUMES_PER_TASK = 3;
export const MAX_SUBAGENT_NO_DELIVERABLE_ROUNDS = 3;
export const MAX_SUBAGENT_THINKING_CHARS = 16 * 1024;
export const MAX_SUBAGENT_TOOL_RESULT_CHARS = 8 * 1024;
export const MAX_SUBAGENT_TEXT_CHARS = 24 * 1024;
export const MAX_SUBAGENT_MESSAGES = 80;
export const SUBAGENT_STREAM_THROTTLE_MS = 90;
export const STREAM_TRUNCATION_MARKER = '\n…[已按上限裁剪]';
export const TRANSLATOR_PROGRESS_EMIT_INTERVAL_MS = 500;
export const INTERACTIVE_DELTA_SUMMARY_EMIT_INTERVAL_MS = 500;

const BUILTIN_ROLE_NAMES_LOWER = new Set(Object.keys(BUILTIN_SUBAGENTS).map((name) => name.toLowerCase()));

export function validateDynamicSubagentInput(
  rawName: string,
  rawAllowedTools?: readonly string[]
): { ok: true; name: string; allowedTools: string[] } | { ok: false; error: string } {
  const name = String(rawName ?? '').trim();
  if (!name) return { ok: false, error: 'Subagent role name cannot be empty.' };
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) {
    return {
      ok: false,
      error: `Invalid subagent role name '${name}': use 1-64 alphanumeric, '-' or '_' characters.`,
    };
  }
  if (BUILTIN_ROLE_NAMES_LOWER.has(name.toLowerCase())) {
    return {
      ok: false,
      error: `Cannot overwrite built-in subagent role '${name}'. Choose a distinct custom role name.`,
    };
  }
  const normalizedTools: string[] = [];
  const seen = new Set<string>();
  const forbidden: string[] = [];
  const unapproved: string[] = [];
  for (const rawTool of rawAllowedTools ?? []) {
    const tool = String(rawTool ?? '').trim();
    if (!tool || seen.has(tool)) continue;
    seen.add(tool);
    if (DYNAMIC_SUBAGENT_FORBIDDEN_TOOLS.has(tool)) forbidden.push(tool);
    else if (!DYNAMIC_SUBAGENT_ALLOWED_TOOLS.has(tool)) unapproved.push(tool);
    else normalizedTools.push(tool);
  }
  if (forbidden.length > 0) {
    return {
      ok: false,
      error: `Disallowed privileged tool(s) for dynamic subagent '${name}': ${forbidden.join(', ')}.`,
    };
  }
  if (unapproved.length > 0) {
    return {
      ok: false,
      error: `Tool(s) not in dynamic subagent allowlist for '${name}': ${unapproved.join(', ')}. Allowed: ${Array.from(DYNAMIC_SUBAGENT_ALLOWED_TOOLS).join(', ')}.`,
    };
  }
  return { ok: true, name, allowedTools: normalizedTools };
}

export function classifySubagentError(
  message: string,
  isAborted = false
): { kind: SubagentInterruptKind; fatalForPool: boolean } {
  const raw = String(message || '').trim();
  const lower = raw.toLowerCase();
  if (
    /insufficient[\s_-]*(?:balance|quota)|setlimitexceeded|exceeded your current quota|quota[\s_-]*exceeded|resource[\s_-]*exhausted|credit[\s_-]*balance|billing|(?:http|status|code|error)\s*[:=]?\s*402\b|\b402\s+payment\b|余额不足|额度(?:已用尽|不足)|配额(?:已用尽|不足)|账户欠费/i.test(
      raw
    )
  ) {
    return { kind: 'quota_exhausted', fatalForPool: true };
  }
  if (
    /(?:http|status|code|error)\s*[:=]?\s*(?:401|403)\b|\b(?:401|403)\s+(?:unauthorized|forbidden)\b|\bunauthorized\b|invalid[\s_-]*api[\s_-]*key|authentication\s+failed|api[\s_-]*key.*(?:invalid|expired|revoked|permission)|(?:鉴权|认证)失败|无效.*api[\s_-]*key/i.test(
      raw
    )
  ) {
    return { kind: 'auth_error', fatalForPool: true };
  }
  if (
    isAborted ||
    /\b(?:subagent execution aborted|request aborted|request was aborted|operation was aborted|this operation was aborted|turn aborted|batch translation aborted|post-qa review aborted|aborted by user)\b|已(?:手动)?中止|强制停止/i.test(
      raw
    )
  ) {
    return { kind: 'aborted', fatalForPool: true };
  }
  if (/rate[\s_-]*limit|too many requests|(?:http|status|code|error)\s*[:=]?\s*429\b|\b429\s+too many\b/i.test(lower)) {
    return { kind: 'rate_limited', fatalForPool: false };
  }
  if (
    /inappropriate content|content moderation|content_filter|data_inspection_failed|usage guidelines|policy violation|request blocked|i can'?t translate this|cannot translate this|i have to stop here|sexual content involving|unsafe content|safety policy/i.test(
      lower
    )
  ) {
    return { kind: 'content_blocked', fatalForPool: false };
  }
  if (/timeout|timed out|connect timeout|econnreset|etimedout|other side closed/i.test(lower)) {
    return { kind: 'timeout', fatalForPool: false };
  }
  return { kind: 'error', fatalForPool: false };
}

export function resolveAbortReason(signal?: AbortSignal, ...fallbacks: Array<string | undefined>): string {
  const rawReason = (signal as any)?.reason;
  const signalText =
    typeof rawReason === 'string'
      ? rawReason.trim()
      : rawReason instanceof Error
        ? rawReason.message.trim()
        : '';
  const meaningfulSignal =
    signalText && !/^(?:abort(?:error)?|this operation was aborted)$/i.test(signalText) ? signalText : '';
  for (const candidate of [meaningfulSignal, ...fallbacks]) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    if (trimmed) {
      return /\babort|中止|熔断|上限|超时/i.test(trimmed) ? trimmed : `Subagent execution aborted: ${trimmed}`;
    }
  }
  return 'Subagent execution aborted.';
}

export function extractTranslatorBatchMeta(taskPrompt: string): { batchId?: string; expectedRows?: number } {
  const match = /<batch\b([^>]*)>/i.exec(String(taskPrompt || ''));
  if (!match) return {};
  const attrs = match[1] || '';
  const batchId = /\bid=["']([^"']+)["']/i.exec(attrs)?.[1]?.trim() || undefined;
  const rowsMatch = /\brows=["'](\d+)["']/i.exec(attrs);
  const parsedRows = rowsMatch ? Number(rowsMatch[1]) : NaN;
  const expectedRows = Number.isFinite(parsedRows) && parsedRows > 0 ? parsedRows : undefined;
  return {
    ...(batchId ? { batchId } : {}),
    ...(expectedRows !== undefined ? { expectedRows } : {}),
  };
}

export function formatTranslatorProgressSummary(state: {
  phase: 'thinking' | 'generating' | 'done';
  batchId?: string;
  expectedRows?: number;
  thinkingChars: number;
  outputChars: number;
  completedLines: number;
}): string {
  const prefix = state.batchId ? `${state.batchId} · ` : '';
  const lineLabel = state.expectedRows
    ? `${state.completedLines}/${state.expectedRows} 行`
    : `${state.completedLines} 行`;
  if (state.phase === 'thinking') {
    return `${prefix}思考中（已生成 ${state.thinkingChars} 字符）`;
  }
  if (state.phase === 'generating') {
    return `${prefix}生成译文中（已译 ${lineLabel} · ${state.outputChars} 字符）`;
  }
  const thinkSuffix = state.thinkingChars > 0 ? ` · 思考 ${state.thinkingChars} 字` : '';
  return `${prefix}已返回译文（${lineLabel} · ${state.outputChars} 字符${thinkSuffix}）`;
}

export function addNumber(target: number, value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? target + value : target;
}

export function createEmptySubagentUsage(): SubagentUsageStats {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
}

export function formatModelKey(model: any, fallback: string | null = null): string | null {
  if (model?.provider && model?.id) return `${model.provider}/${model.id}`;
  if (typeof model?.id === 'string' && model.id) return model.id;
  return fallback;
}

export function resolveEffectiveModel(
  roleName: string,
  profileModel: string | undefined,
  options: { model?: any; modelSpec?: string; resolveModelById?: (spec: string) => any; modelRuntime?: any }
): any {
  return (
    (options.modelSpec ? resolveModelSpec(options.modelSpec, options, `role '${roleName}'`) : undefined) ??
    options.model ??
    (profileModel ? resolveModelSpec(profileModel, options, `role '${roleName}' profile`) : undefined)
  );
}

export function resolveRelativeArtifact(cwd: string, rawPath: unknown): string | undefined {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return undefined;
  const trimmed = rawPath.trim();
  const base = path.resolve(cwd);
  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(base, trimmed);
  const rel = path.relative(base, abs);
  return (!rel || rel.startsWith('..') || path.isAbsolute(rel) ? trimmed : rel).replace(/\\/g, '/');
}

export function normalizeWorkspaceKey(cwd: string): string {
  const resolved = path.resolve(cwd);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function generateTaskId(roleName: string): string {
  const safeRole = roleName.replace(/[^A-Za-z0-9_-]+/g, '_') || 'subagent';
  return `subtask-${safeRole}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
}

export function clipText(text: string, maxChars: number): string {
  return !text || text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

export function clipTailText(text: string, maxChars: number): string {
  return !text || text.length <= maxChars ? text : `…${text.slice(-maxChars)}`;
}

export function clipBoundedStreamField(current: string, delta: string, maxChars: number): string {
  if (!delta || current.endsWith(STREAM_TRUNCATION_MARKER)) return current;
  const combined = current + delta;
  if (combined.length <= maxChars) return combined;
  return `${combined.slice(0, Math.max(0, maxChars - STREAM_TRUNCATION_MARKER.length))}${STREAM_TRUNCATION_MARKER}`;
}

export function inferSubagentStage(roleName: string, toolName?: string, args?: unknown): string {
  if (roleName === 'translator') return 'translate';
  if (roleName === 'role-checker') return 'review';
  if (!toolName) return 'starting';
  if (toolName === 'vn_detect') return 'detect';
  if (toolName === 'vn_learn_skill') return 'verify_skill';
  if (toolName === 'vn_re_lookup' || toolName === 'web_search' || toolName === 'web_fetch') return 'research';
  if (toolName === 'vn_re_inspect' || toolName === 'vn_re_trace') return 'inspect';
  if (toolName === 'write' || toolName === 'edit') {
    const p = typeof (args as any)?.path === 'string' ? (args as any).path.replace(/\\/g, '/') : '';
    if (p.includes('.papercup/research')) return 'document_research';
    return p.endsWith('.py') ? 'script_write' : 'write_file';
  }
  if (toolName === 'bash' || toolName === 'read' || toolName === 'ls' || toolName === 'find') return 'inspect';
  return toolName;
}

export { isCompactionNoopError };

export function normalizeUsageRecord(rawUsage: any): {
  usage: Usage;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  reasoning?: number;
} | null {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  const input = addNumber(0, rawUsage.input);
  const output = addNumber(0, rawUsage.output);
  const cacheRead = addNumber(0, rawUsage.cacheRead);
  const cacheWrite = addNumber(0, rawUsage.cacheWrite);
  const componentTotal = input + output + cacheRead + cacheWrite;
  const rawTotal = addNumber(0, rawUsage.totalTokens);
  const totalTokens = rawTotal > 0 ? Math.max(rawTotal, componentTotal) : componentTotal;
  if (totalTokens <= 0 && componentTotal <= 0) return null;
  const rawReasoning = rawUsage.reasoning ?? rawUsage.reasoningTokens;
  const reasoning =
    typeof rawReasoning === 'number' && Number.isFinite(rawReasoning) && rawReasoning >= 0
      ? rawReasoning
      : undefined;
  const rawCost = rawUsage.cost && typeof rawUsage.cost === 'object' ? rawUsage.cost : {};
  const usage: Usage = {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(reasoning !== undefined ? { reasoning } : {}),
    totalTokens,
    cost: {
      input: addNumber(0, rawCost.input),
      output: addNumber(0, rawCost.output),
      cacheRead: addNumber(0, rawCost.cacheRead),
      cacheWrite: addNumber(0, rawCost.cacheWrite),
      total: addNumber(0, rawCost.total),
    },
  };
  return { usage, input, output, cacheRead, cacheWrite, totalTokens, reasoning };
}

export function accumulateSubagentUsage(
  target: SubagentUsageStats,
  rawUsage: any
): ReturnType<typeof normalizeUsageRecord> {
  const normalized = normalizeUsageRecord(rawUsage);
  if (!normalized) return null;
  target.input += normalized.input;
  target.output += normalized.output;
  target.cacheRead += normalized.cacheRead;
  target.cacheWrite += normalized.cacheWrite;
  target.totalTokens += normalized.totalTokens;
  if (normalized.reasoning !== undefined) {
    target.reasoningTokens = (target.reasoningTokens ?? 0) + normalized.reasoning;
  }
  return normalized;
}

export function cloneChatMessages(messages?: SubagentChatMessage[]): SubagentChatMessage[] | undefined {
  if (!Array.isArray(messages)) return undefined;
  return messages.map((m) => ({
    ...m,
    ...(Array.isArray(m.images) && m.images.length > 0 ? { images: m.images.map((img) => ({ ...img })) } : {}),
    ...(m.role === 'assistant'
      ? {
          contentOffset: m.content.length,
          ...(m.thinking !== undefined ? { thinkingOffset: m.thinking.length } : {}),
        }
      : {}),
    ...(Array.isArray(m.tools) ? { tools: m.tools.map((t) => ({ ...t })) } : {}),
    ...(m.compaction ? { compaction: { ...m.compaction } } : {}),
  }));
}

export function pushBoundedChatMessage(
  messages: SubagentChatMessage[],
  next: SubagentChatMessage
): SubagentChatMessage[] {
  const updated = [...messages, next];
  return updated.length <= MAX_SUBAGENT_MESSAGES ? updated : updated.slice(-MAX_SUBAGENT_MESSAGES);
}

export function appendCompactionMessageToSnapshot(
  snapshot: SubagentTaskSnapshot,
  taskId: string,
  summaryInfo: CompactionSummaryInfo,
  fallbackIso: string,
  useLegacyFallback = false
): void {
  const existingMsgs = Array.isArray(snapshot.messages)
    ? snapshot.messages
    : useLegacyFallback
      ? buildLegacyFallbackMessages(snapshot)
      : [];
  if (existingMsgs.some((m) => m.id === summaryInfo.id)) return;
  snapshot.messages = pushBoundedChatMessage(existingMsgs, {
    id: summaryInfo.id,
    role: 'compaction',
    content: summaryInfo.summary,
    timestamp: summaryInfo.timestamp || fallbackIso,
    turnTaskId: taskId,
    compaction: {
      reason: summaryInfo.reason,
      tokensBefore: summaryInfo.tokensBefore,
      tokensAfter: summaryInfo.tokensAfter,
      ...(summaryInfo.focus ? { focus: summaryInfo.focus } : {}),
      ...(summaryInfo.checkpointPath ? { checkpointPath: summaryInfo.checkpointPath } : {}),
    },
  });
}

export function buildLegacyFallbackMessages(snapshot: SubagentTaskSnapshot): SubagentChatMessage[] {
  const out: SubagentChatMessage[] = [];
  if (snapshot.taskPrompt) {
    out.push({
      id: `${snapshot.taskId}-legacy-u`,
      role: 'user',
      content: snapshot.taskPrompt,
      timestamp: snapshot.startedAt,
      turnTaskId: snapshot.taskId,
      origin: 'delegated',
    });
  }
  const hasTools = Array.isArray(snapshot.toolCalls) && snapshot.toolCalls.length > 0;
  if (snapshot.responsePreview || snapshot.error || hasTools) {
    out.push({
      id: `${snapshot.taskId}-legacy-a`,
      role: 'assistant',
      content: snapshot.responsePreview || snapshot.error || '已完成任务。',
      ...(hasTools
        ? {
            tools: snapshot.toolCalls.map((tc) => ({
              callId: tc.callId,
              tool: tc.tool,
              ...(tc.args !== undefined ? { args: tc.args } : {}),
              ...(tc.resultSummary ? { result: tc.resultSummary } : {}),
              ...(tc.isError ? { isError: tc.isError } : {}),
              status: tc.status,
              ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {}),
              ...(tc.savedOutputPath ? { savedOutputPath: tc.savedOutputPath } : {}),
              ...(tc.producedArtifact ? { producedArtifact: tc.producedArtifact } : {}),
            })),
          }
        : {}),
      timestamp: snapshot.endedAt || snapshot.lastActivityAt,
      error: snapshot.status === 'error' || snapshot.status === 'aborted',
      turnTaskId: snapshot.taskId,
    });
  }
  return out;
}

export function buildCompactResumeContextNote(
  requestedResumeId: string,
  priorSnap: SubagentTaskSnapshot | null
): string {
  const lines = [
    `[Note: previous session ${requestedResumeId} expired or unavailable; starting a fresh session — read saved artifacts in .papercup/research/ once.]`,
  ];
  if (!priorSnap) return lines[0];
  if (priorSnap.artifacts.length > 0) {
    lines.push(`Prior artifacts: ${priorSnap.artifacts.slice(-10).join(', ')}`);
  }
  const priorMsgs =
    Array.isArray(priorSnap.messages) && priorSnap.messages.length > 0
      ? priorSnap.messages
      : buildLegacyFallbackMessages(priorSnap);
  const recent = priorMsgs.slice(-4);
  if (recent.length > 0) {
    lines.push('Recent prior exchanges:');
    for (const m of recent) {
      const label = m.role === 'user' ? 'User' : m.role === 'compaction' ? 'Compaction' : 'Assistant';
      const body = clipText(String(m.content || '').replace(/\s+/g, ' ').trim(), 700);
      if (body) lines.push(`- ${label}: ${body}`);
    }
  }
  return clipText(lines.join('\n'), 3500);
}

export function extractUserMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n');
}

export function formatUserSteeredSubagentNote(
  notes?: readonly SubagentUserSteerNote[],
  getKnownSecrets?: () => Iterable<string>
): string {
  if (!notes || notes.length === 0) return '';
  const secrets = getKnownSecrets?.();
  const compactParts = notes.slice(-3).map((n) => {
    const tag = n.mode === 'steer' ? 'steer' : 'followUp';
    return `${tag}:${clipText(redactSecrets(n.text.replace(/\s+/g, ' ').trim(), secrets), 80)}`;
  });
  return `\n[user_steered_subagent count=${notes.length} notes="${clipText(compactParts.join(' | '), 240)}"]`;
}

export function toSubagentTaskSummary(snapshot: SubagentTaskSnapshot): SubagentTaskSummary {
  const errorCount = snapshot.toolCalls.filter((t) => t.status === 'error' || t.isError).length;
  const pendingQueueCount =
    typeof snapshot.pendingQueueCount === 'number'
      ? snapshot.pendingQueueCount
      : countQueuedMessages(snapshot.pendingQueue);
  return {
    taskId: snapshot.taskId,
    ...(snapshot.threadId ? { threadId: snapshot.threadId } : {}),
    ...(snapshot.resumedFromTaskId ? { resumedFromTaskId: snapshot.resumedFromTaskId } : {}),
    sessionId: snapshot.sessionId,
    ...(snapshot.parentCallId ? { parentCallId: snapshot.parentCallId } : {}),
    role: snapshot.role,
    model: snapshot.model,
    thinkingLevel: snapshot.thinkingLevel,
    status: snapshot.status,
    ...(snapshot.interruptKind ? { interruptKind: snapshot.interruptKind } : {}),
    activityState: snapshot.activityState,
    stage: snapshot.stage,
    startedAt: snapshot.startedAt,
    ...(snapshot.endedAt ? { endedAt: snapshot.endedAt } : {}),
    lastActivityAt: snapshot.lastActivityAt,
    lastProgressAt: snapshot.lastProgressAt,
    lastProgressSummary: snapshot.lastProgressSummary,
    durationMs: snapshot.durationMs,
    toolCallCount: snapshot.toolCalls.length,
    errorCount,
    artifactsCount: snapshot.artifacts.length,
    consecutiveHypothesisFailures: snapshot.consecutiveHypothesisFailures,
    pivotWarningCount: snapshot.pivotWarnings.length,
    ...(typeof snapshot.resumable === 'boolean' ? { resumable: snapshot.resumable } : {}),
    ...(typeof snapshot.interactive === 'boolean' ? { interactive: snapshot.interactive } : {}),
    ...(typeof snapshot.maxToolCalls === 'number' && snapshot.maxToolCalls > 0
      ? { maxToolCalls: snapshot.maxToolCalls }
      : {}),
    ...(typeof snapshot.callsSinceProgress === 'number' &&
    typeof snapshot.maxStallCalls === 'number' &&
    snapshot.maxStallCalls > 0
      ? { callsSinceProgress: snapshot.callsSinceProgress, maxStallCalls: snapshot.maxStallCalls }
      : {}),
    ...(typeof snapshot.isThinking === 'boolean' ? { isThinking: snapshot.isThinking } : {}),
    ...(pendingQueueCount > 0 ? { pendingQueueCount } : {}),
    ...(typeof snapshot.userSteerCount === 'number' && snapshot.userSteerCount > 0
      ? { userSteerCount: snapshot.userSteerCount }
      : {}),
    ...(typeof snapshot.compactionCount === 'number' && snapshot.compactionCount > 0
      ? { compactionCount: snapshot.compactionCount }
      : {}),
    ...(snapshot.queuedCompaction !== undefined
      ? { queuedCompaction: snapshot.queuedCompaction ? { ...snapshot.queuedCompaction } : null }
      : {}),
    ...(snapshot.contextUsage !== undefined
      ? { contextUsage: snapshot.contextUsage ? { ...snapshot.contextUsage } : null }
      : {}),
    taskSummary: clipText(snapshot.taskPrompt.replace(/\s+/g, ' ').trim(), 160),
    ...(snapshot.error ? { error: snapshot.error } : {}),
  };
}

export function findLatestCompactionCheckpointPath(snapshot?: SubagentTaskSnapshot): string | undefined {
  const msgs = snapshot?.messages;
  if (!Array.isArray(msgs) || msgs.length === 0) return undefined;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (
      m?.role === 'compaction' &&
      typeof m.compaction?.checkpointPath === 'string' &&
      m.compaction.checkpointPath.trim()
    ) {
      return m.compaction.checkpointPath.trim();
    }
  }
  return undefined;
}

export function formatSubagentFailureText(
  roleName: string,
  status: 'error' | 'aborted',
  interruptKind: SubagentInterruptKind,
  safeMsg: string,
  taskId: string,
  snapshot?: SubagentTaskSnapshot,
  resumable = false
): string {
  const header = `Subagent ${roleName} ${status === 'aborted' ? 'aborted' : 'failed'}: ${safeMsg}`;
  if (!snapshot) return header;
  const latestCheckpoint = findLatestCompactionCheckpointPath(snapshot);
  const metaParts = [
    `taskId=${taskId}`,
    `status=${status}`,
    `kind=${interruptKind}`,
    `stage=${snapshot.stage}`,
    `toolCalls=${snapshot.toolCalls.length}`,
    `durationMs=${snapshot.durationMs}`,
    ...(resumable ? ['resumable=true', `resumeTaskId=${taskId}`] : []),
  ];
  const lines = [header, '[subagent_interruption_summary]', metaParts.join(' ')];
  if (snapshot.lastProgressSummary) lines.push(`progress=${clipText(snapshot.lastProgressSummary, 240)}`);
  if (snapshot.artifacts.length > 0) lines.push(`artifacts=${snapshot.artifacts.slice(0, 10).join(', ')}`);
  if (latestCheckpoint) {
    lines.push(
      `compactionCheckpoint=${latestCheckpoint}`,
      'checkpointNote=Latest compaction checkpoint may contain newer verified byte-oracle progress not yet flushed into .papercup/research/; read it before deciding or constraining any resume.'
    );
  }
  if (roleName !== 'translator' && snapshot.responsePreview) {
    lines.push(`responseTail=${clipTailText(snapshot.responsePreview.replace(/\s+/g, ' ').trim(), 240)}`);
  }
  lines.push(
    resumable
      ? `next=Session cache preserved; resume in-place via delegate_task(role="${roleName}", resumeTaskId="${taskId}", task="...") or report the interruption upward if user decision is needed.`
      : 'next=Report this interruption upward; when resuming, continue directly from persisted progress/artifacts rather than manually re-probing or replacing this subagent.',
    '[/subagent_interruption_summary]'
  );
  return lines.join('\n');
}

function isValidTranslatorJsonl(trimmed: string): boolean {
  let body = trimmed;
  if (body.startsWith('```')) {
    const fenced = body.split(/\r?\n/);
    if (fenced.length >= 2 && fenced[fenced.length - 1].trim().startsWith('```')) {
      body = fenced.slice(1, -1).join('\n').trim();
    }
  }
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  for (const line of lines) {
    if (!line.startsWith('{') || !line.endsWith('}')) return false;
    try {
      const obj = JSON.parse(line);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.id === undefined || typeof obj.target !== 'string') {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function detectInvalidToollessOutput(roleName: string, text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return `Subagent '${roleName}' returned an empty response.`;
  if (roleName === 'translator' && isValidTranslatorJsonl(trimmed)) return null;
  if (TOOL_CALL_MARKUP_RE.test(trimmed)) {
    return `Subagent '${roleName}' has no tools enabled (allowedTools=[]) and returned raw tool-call markup instead of text. Pass the complete source text or JSONL inline in delegate_task.task instead of file paths.`;
  }
  return null;
}

export function lookupModelInRuntime(runtime: any, spec: string): any {
  const trimmed = spec.trim();
  if (!runtime || !trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const available: readonly any[] = runtime.getAvailableSnapshot?.() ?? [];
  const exact = available.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower);
  if (exact) return exact;
  const bare = available.filter((m) => String(m.id).toLowerCase() === lower);
  if (bare.length === 1) return bare[0];
  const slash = trimmed.indexOf('/');
  if (slash > 0 && slash < trimmed.length - 1 && typeof runtime.getModel === 'function') {
    try {
      return runtime.getModel(trimmed.slice(0, slash), trimmed.slice(slash + 1)) ?? undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function resolveModelSpec(
  spec: string | undefined,
  resolvers: { resolveModelById?: (spec: string) => any; modelRuntime?: any },
  contextLabel: string
): any {
  const trimmed = typeof spec === 'string' ? spec.trim() : '';
  if (!trimmed) return undefined;
  const warnFallback = () => {
    console.warn(
      `[PaperCup] Subagent ${contextLabel} model "${trimmed}" could not be resolved in model registry; falling back to default.`
    );
    return undefined;
  };
  if (resolvers.resolveModelById) {
    try {
      const resolved = resolvers.resolveModelById(trimmed);
      if (resolved) return resolved;
    } catch {
      // Fall through to warning & safe fallback
    }
    return warnFallback();
  }
  return lookupModelInRuntime(resolvers.modelRuntime, trimmed) ?? warnFallback();
}

export function combineAbortSignals(
  a?: AbortSignal,
  b?: AbortSignal
): { signal?: AbortSignal; cleanup: () => void } {
  const noop = () => {};
  if (!a && !b) return { signal: undefined, cleanup: noop };
  if (!b) return { signal: a, cleanup: noop };
  if (!a) return { signal: b, cleanup: noop };
  const controller = new AbortController();
  const forward = (src: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort((src as any).reason);
  };
  if (a.aborted || b.aborted) {
    forward(a.aborted ? a : b);
    return { signal: controller.signal, cleanup: noop };
  }
  const onA = () => forward(a);
  const onB = () => forward(b);
  a.addEventListener('abort', onA, { once: true });
  b.addEventListener('abort', onB, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      a.removeEventListener('abort', onA);
      b.removeEventListener('abort', onB);
    },
  };
}
