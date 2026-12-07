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

export interface WorkspaceState {
  active: string;
  recent: string[];
  runtimes?: WorkspaceRuntimeStatus[];
}

export function normalizeWorkspaceKey(workspace: string | null | undefined): string {
  const trimmed = (workspace || '').trim().replace(/[\\/]+$/, '');
  return trimmed.toLowerCase();
}

export function indexWorkspaceRuntimes(
  runtimes: WorkspaceRuntimeStatus[] | undefined
): Record<string, WorkspaceRuntimeStatus> {
  const map: Record<string, WorkspaceRuntimeStatus> = {};
  if (!Array.isArray(runtimes)) return map;
  for (const item of runtimes) {
    if (!item?.workspace) continue;
    map[normalizeWorkspaceKey(item.workspace)] = item;
  }
  return map;
}

let clientWorkspace: string | null = null;

export function setClientWorkspace(workspace: string | null): void {
  const trimmed = typeof workspace === 'string' ? workspace.trim() : '';
  clientWorkspace = trimmed || null;
}

export function getClientWorkspace(): string | null {
  return clientWorkspace;
}

export function getWorkspaceStreamUrl(workspace?: string | null): string {
  const target = (workspace ?? clientWorkspace ?? '').trim();
  return target
    ? `/api/turns/stream?workspace=${encodeURIComponent(target)}`
    : '/api/turns/stream';
}

function apiFetch(
  input: string,
  init?: RequestInit,
  workspaceOverride?: string | null
): Promise<Response> {
  const targetWs = (workspaceOverride !== undefined ? workspaceOverride : clientWorkspace)?.trim();
  if (!targetWs) {
    return fetch(input, init);
  }
  const headers = new Headers(init?.headers);
  if (!headers.has('X-PaperCup-Workspace')) {
    headers.set('X-PaperCup-Workspace', encodeURIComponent(targetWs));
  }
  return fetch(input, {
    ...init,
    headers,
  });
}

export type ProviderAuthSource = 'runtime' | 'stored' | 'environment' | null;

export interface ProviderStatusInfo {
  id: string;
  name: string;
  envVar?: string;
  configured: boolean;
  source: ProviderAuthSource;
  savedLocally?: boolean;
  modelCount: number;
  baseUrl?: string;
  defaultBaseUrl?: string;
  supportsBaseUrl?: boolean;
  apiKeyOptional?: boolean;
  hasApiKey?: boolean;
}

export interface ModelOption {
  key: string;
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  supportsImage?: boolean;
}

export const SUPPORTED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

export type SupportedImageMimeType = (typeof SUPPORTED_IMAGE_MIME_TYPES)[number];

export const MAX_IMAGES_PER_MESSAGE = 4;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;

export interface ChatImageAttachment {
  mimeType: SupportedImageMimeType;
  data: string;
  name?: string;
}

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelsState {
  current: string | null;
  models: ModelOption[];
  providers?: ProviderStatusInfo[];
  thinkingLevel?: ThinkingLevel;
  availableThinkingLevels?: ThinkingLevel[];
}

export type DetectionMethod =
  | 'prefix-verified'
  | 'probe'
  | 'prefix-offline'
  | 'manual-verified'
  | 'manual-offline';

export interface ApiKeyDetectionMeta {
  detectedProvider?: string;
  detectedProviderName?: string;
  detectionMethod?: DetectionMethod;
  liveModelCount?: number;
  filteredOutCount?: number;
}

export interface ApiKeyDetectPreview {
  ok: boolean;
  provider: string;
  providerName: string;
  detectionMethod: DetectionMethod;
  liveModelCount: number;
  filteredOutCount: number;
  sampleModels: string[];
}

export interface PersistedToolCall {
  callId?: string;
  tool: string;
  args?: any;
  result?: any;
  isError?: boolean;
  liveDeltaChars?: number;
  subagentTaskId?: string;
  subagentTaskIds?: string[];
  subagentRole?: string;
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

export type CompactionReason = 'manual' | 'threshold' | 'overflow';

export interface CompactionSummaryInfo {
  id: string;
  timestamp: string;
  reason: CompactionReason;
  tokensBefore: number;
  tokensAfter: number;
  summary: string;
  focus?: string;
  checkpointPath?: string;
  prunedCount?: number;
}

export interface CompactionMessageMeta {
  reason: CompactionReason;
  tokensBefore: number;
  tokensAfter: number;
  focus?: string;
  checkpointPath?: string;
}

export interface QueuedCompactionInfo {
  focus?: string;
}

export interface CompactSessionResponse {
  ok: boolean;
  status: 'compacted' | 'noop' | 'queued';
  result?: CompactionSummaryInfo;
  message?: string;
  tokenUsage?: SessionTokenUsageSnapshot;
  focus?: string;
}

export interface CompactSubagentResponse {
  ok: boolean;
  status: 'compacted' | 'noop' | 'queued';
  taskId: string;
  result?: CompactionSummaryInfo;
  message?: string;
  focus?: string;
}

const SLASH_COMPACT_RE = /^\/compact(?:\s+([\s\S]*))?$/i;

export function parseSlashCompactCommand(
  input: string
): { isCompact: true; focus?: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const match = SLASH_COMPACT_RE.exec(trimmed);
  if (!match) return null;
  const focus = (match[1] ?? '').trim();
  return focus ? { isCompact: true, focus } : { isCompact: true };
}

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

export type QueuedMessageMode = 'steer' | 'followUp';

export interface QueuedMessageItem {
  id: string;
  mode: QueuedMessageMode;
  text: string;
  createdAt: string;
  imageCount?: number;
}

export interface PendingQueueState {
  steering: QueuedMessageItem[];
  followUp: QueuedMessageItem[];
}

export interface RestoredDraftPayload {
  restoreId: string;
  text: string;
  steeringCount: number;
  restoredFollowUpCount: number;
  droppedFollowUpCount: number;
}

export interface SubagentQueueUpdatedEvent {
  taskId: string;
  threadId: string;
  sessionId: string | null;
  role: string;
  queue: PendingQueueState;
}

export interface SubagentQueueRestoredEvent {
  taskId: string;
  threadId: string;
  sessionId: string | null;
  role: string;
  restoredDraft: RestoredDraftPayload;
  reason: 'aborted' | 'error';
}

export class ApiRequestError extends Error {
  status: number;
  code?: string;
  queue?: PendingQueueState;

  constructor(message: string, status: number, code?: string, queue?: PendingQueueState) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
    this.queue = queue;
  }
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
  compaction?: CompactionMessageMeta;
}

export interface SubagentStreamDeltaEvent {
  taskId: string;
  threadId: string;
  sessionId: string | null;
  role: string;
  messageId: string;
  kind: 'thinking' | 'text';
  delta: string;
  seq?: number;
  offset?: number;
  endOffset?: number;
}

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
  queuedCompaction?: QueuedCompactionInfo | null;
  contextUsage?: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
    triggerTokens?: number;
  } | null;
  taskSummary: string;
  error?: string;
}

export interface SubagentTaskSnapshot extends SubagentTaskSummary {
  taskPrompt: string;
  maxConsecutiveFailures: number;
  artifacts: string[];
  pivotWarnings: string[];
  retryCount: number;
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    reasoningTokens?: number;
  };
  toolCalls: SubagentTaskToolEvent[];
  responsePreview: string;
  messages?: SubagentChatMessage[];
  pendingQueue?: PendingQueueState;
}

export interface PersistedChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'compaction';
  content: string;
  images?: ChatImageAttachment[];
  thinking?: string;
  tools?: PersistedToolCall[];
  timestamp: string;
  error?: boolean;
  deliveryMode?: QueuedMessageMode;
  compaction?: CompactionMessageMeta;
}

export type TurnPhase = 'connecting' | 'retrying' | 'thinking' | 'tool' | 'generating';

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

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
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
    smokeVision?: TokenUsageBucket;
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
  translatorMode: TranslatorMode;
  cloudCostUsd: number;
  updatedAt: string;
}

export type CharacterGender = 'female' | 'male' | 'unknown' | 'other';
export type ChatFormStatus = 'pending' | 'submitted' | 'superseded' | 'cancelled';

export interface CharacterAlias {
  source: string;
  target: string;
}

export interface CharacterRosterFormItem {
  id: string;
  sourceName: string;
  defaultTarget: string;
  targetName: string;
  speakerIds: string[];
  aliases: CharacterAlias[];
  gender: CharacterGender;
  note?: string;
  occurrences: number;
  samples: string[];
}

export interface ChatFormExcludedItem {
  sourceName: string;
  reason?: string;
  occurrences: number;
  samples: string[];
}

export interface ChatFormRecord {
  schema: 1;
  formId: string;
  kind: 'character_roster';
  status: ChatFormStatus;
  title: string;
  description: string;
  sessionId: string | null;
  classifyDigest: string;
  createdAt: string;
  updatedAt: string;
  submittedAt?: string;
  items: CharacterRosterFormItem[];
  excludedItems?: ChatFormExcludedItem[];
  summary?: {
    total: number;
    editedCount: number;
    glossaryEntriesAdded: number;
    dismissedCount?: number;
  };
}

export interface SubmitChatFormItemPayload {
  id?: string;
  sourceName: string;
  targetName: string;
  speakerIds?: string[];
  aliases?: CharacterAlias[];
  gender?: CharacterGender;
  note?: string;
}

export interface SubmitChatFormResponse {
  ok: boolean;
  form: ChatFormRecord;
  editedCount: number;
  glossaryEntriesAdded: number;
  startedTurn: boolean;
  userPrompt?: string;
}

export interface SessionHistoryState {
  sessionId: string | null;
  persisted: boolean;
  workspace: string;
  messages: PersistedChatMessage[];
  sessions: SessionSummary[];
  isRunning?: boolean;
  isCompacting?: boolean;
  queuedCompaction?: QueuedCompactionInfo | null;
  activeTurn?: ActiveTurnSnapshot | null;
  pendingQueue?: PendingQueueState;
  activeDirectSubagentTaskId?: string | null;
  subagentTasks?: SubagentTaskSummary[];
  tokenUsage?: SessionTokenUsageSnapshot;
  chatForms?: ChatFormRecord[];
}

export interface EngineeringPlanSummary {
  model: string;
  modelFamily: string;
  batchMaxLines: number;
  batchMaxSourceTokens: number;
  sessionMaxSourceTokens: number;
  concurrency: number;
  totalRows?: number;
  estimatedSourceTokens?: number;
}

export type TranslatorMode = 'cloud_subagent' | 'local_mt';
export type LocalMtPreset = 'sakura' | 'hy-mt' | 'plain-lines';

export interface PublicLocalTranslatorConfig {
  mode: TranslatorMode;
  baseUrl: string;
  model: string;
  ollamaPath: string;
  hasApiKey: boolean;
  preset: LocalMtPreset;
  packetLines: number;
  concurrency: number;
  contextWindow: number;
  timeoutMs: number;
  escalateFailedRows: boolean;
  useTmCache: boolean;
  disableThinking: boolean;
}

export interface TranslatorWorkspaceOverride {
  mode?: TranslatorMode;
  baseUrl?: string;
  model?: string;
  ollamaPath?: string;
  preset?: LocalMtPreset;
  packetLines?: number;
  concurrency?: number;
  contextWindow?: number;
  timeoutMs?: number;
  escalateFailedRows?: boolean;
  useTmCache?: boolean;
  disableThinking?: boolean;
}

export interface LocalEndpointPresetInfo {
  id: string;
  name: string;
  baseUrl: string;
}

export interface TranslatorConfigState {
  global: PublicLocalTranslatorConfig;
  workspaceOverride: TranslatorWorkspaceOverride | null;
  effective: PublicLocalTranslatorConfig;
  endpointPresets: LocalEndpointPresetInfo[];
}

export interface TranslatorConfigUpdatePayload {
  mode?: TranslatorMode;
  baseUrl?: string;
  model?: string;
  ollamaPath?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  preset?: LocalMtPreset;
  packetLines?: number;
  concurrency?: number;
  contextWindow?: number;
  timeoutMs?: number;
  escalateFailedRows?: boolean;
  useTmCache?: boolean;
  disableThinking?: boolean;
}

export interface LocalTranslatorProbeResult {
  ok: boolean;
  baseUrl: string;
  models: Array<{ id: string; name: string }>;
  suggestedModel?: string | null;
  ollamaAutoStarted?: boolean;
  ollamaVersion?: string;
  ollamaManaged?: boolean;
  ollamaSyncSeq?: number;
}

export interface OllamaSyncOptimizations {
  flashAttention: boolean;
  kvCacheType: string;
  contextLength: number;
}

export interface OllamaSyncResult {
  attempted: boolean;
  synced: boolean;
  status: 'started' | 'restarted' | 'already_running' | 'skipped' | 'failed';
  concurrency: number;
  origin?: string;
  version?: string;
  reason?: string;
  managedByPaperCup?: boolean;
  binaryPath?: string;
  optimizations?: OllamaSyncOptimizations;
  syncSeq?: number;
  message: string;
}

export interface OllamaStatusResult {
  isLocalTarget: boolean;
  running: boolean;
  origin?: string;
  version?: string;
  binaryPath: string | null;
  binarySource: 'custom' | 'auto' | 'none';
  invalidCustomPath?: boolean;
  models: Array<{ id: string; name: string }>;
  suggestedModel: string | null;
  managedByPaperCup: boolean;
  lastSyncedConcurrency?: number;
  optimizations?: OllamaSyncOptimizations;
  reason?: string;
}

export interface OllamaStartResult {
  ok: boolean;
  ollamaSync: OllamaSyncResult;
  status: OllamaStatusResult;
  models: Array<{ id: string; name: string }>;
  suggestedModel: string | null;
}

export interface TranslatorConfigUpdateResponse extends TranslatorConfigState {
  ok: boolean;
  ollamaSync?: OllamaSyncResult;
}

export interface EngineeringRouteStats {
  tmCache: number;
  localMt: number;
  cloudEscalated: number;
  cloudSubagent: number;
}

export interface EngineeringTranslatorInfo {
  mode: TranslatorMode;
  model: string;
  preset: LocalMtPreset;
  baseUrl: string;
  concurrency?: number;
  escalateFailedRows: boolean;
  hasWorkspaceOverride: boolean;
  ollamaRunning?: boolean;
  ollamaVersion?: string;
  ollamaManaged?: boolean;
}

export interface EngineeringBatchProgress {
  totalBatches: number;
  pendingBatches: number;
  savedPendingQa: number;
  qaPassed: number;
  qaFailed: number;
  totalRows: number;
  checkedInRows: number;
  routeStats?: EngineeringRouteStats;
}

export interface EngineeringCheckpointInfo {
  commit: string;
  stage: string;
  qaVerified: boolean;
  summary: string;
  timestamp: string;
}

export interface EngineeringPostQaSummary {
  ok: boolean;
  deterministicPassed: number;
  deterministicFailed: number;
  affectedBatchIds: string[];
  roleCheckerChunksReviewed: number;
  roleCheckerChunksTotal?: number;
  roleCheckerPendingChunks?: number;
  roleCheckerErrors?: number;
  interrupted?: boolean;
  interruptKind?: string;
}

export interface EngineeringStatus {
  workspace: string;
  engine: string;
  engineId?: string | null;
  engineName?: string | null;
  engineKnown?: boolean;
  rawStatus: string;
  hasUnpacked: boolean;
  hasBuild: boolean;
  skills?: string[];
  plan?: EngineeringPlanSummary | null;
  batchProgress?: EngineeringBatchProgress | null;
  checkpoints?: { count: number; latest: EngineeringCheckpointInfo | null } | null;
  postQa?: EngineeringPostQaSummary | null;
  translator?: EngineeringTranslatorInfo | null;
}

export interface ResolvedEngineDisplay {
  known: boolean;
  id: string | null;
  shortLabel: string | null;
  displayLabel: string;
  rawEngine: string;
}

export function resolveEngineDisplay(status: EngineeringStatus | null | undefined): ResolvedEngineDisplay {
  const rawEngine = (status?.engine || '').trim();
  if (!status) {
    return {
      known: false,
      id: null,
      shortLabel: null,
      displayLabel: '正在识别…',
      rawEngine: '',
    };
  }

  if (typeof status.engineKnown === 'boolean') {
    const structuredName = (status.engineName || status.engineId || '').trim();
    if (status.engineKnown && structuredName) {
      return {
        known: true,
        id: status.engineId ?? null,
        shortLabel: structuredName,
        displayLabel: structuredName,
        rawEngine,
      };
    }
    return {
      known: false,
      id: status.engineId ?? null,
      shortLabel: null,
      displayLabel: '未识别',
      rawEngine,
    };
  }

  // Fallback for legacy payloads without structured engine fields: split on two-space column delimiter
  const firstLine = rawEngine.split(/\r?\n/)[0]?.trim() || '';
  const isUnknown =
    !firstLine ||
    firstLine.includes('未识别') ||
    firstLine.toLowerCase().startsWith('unknown');
  if (isUnknown) {
    return {
      known: false,
      id: null,
      shortLabel: null,
      displayLabel: '未识别',
      rawEngine,
    };
  }
  const firstCol = firstLine.split(/\s{2,}/)[0]?.trim() || firstLine;
  return {
    known: true,
    id: firstCol,
    shortLabel: firstCol,
    displayLabel: firstLine.replace(/\s{2,}/g, ' · ') || firstCol,
    rawEngine,
  };
}

export async function fetchWorkspaces(signal?: AbortSignal): Promise<WorkspaceState> {
  const res = await fetch('/api/workspaces', { signal });
  if (!res.ok) throw new Error('Failed to load workspaces');
  return res.json();
}

export async function selectWorkspace(
  workspacePath: string,
  options?: { updateGlobalActive?: boolean }
): Promise<WorkspaceState> {
  const res = await apiFetch('/api/workspaces/select', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspace: workspacePath,
      ...(options?.updateGlobalActive === false ? { updateGlobalActive: false } : {}),
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to switch workspace' }));
    throw new Error(err.error || 'Failed to switch workspace');
  }
  return res.json();
}

export async function removeWorkspace(workspacePath: string): Promise<WorkspaceState> {
  const res = await apiFetch('/api/workspaces/remove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace: workspacePath }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to remove workspace' }));
    throw new Error(err.error || 'Failed to remove workspace');
  }
  return res.json();
}

export async function pickWorkspaceFolder(
  initialDir?: string
): Promise<{ ok: boolean; canceled: boolean; path: string | null }> {
  const res = await apiFetch('/api/workspaces/pick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(initialDir ? { initialDir } : {}),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to pick workspace folder' }));
    throw new Error(err.error || 'Failed to pick workspace folder');
  }
  return res.json();
}

export async function fetchWorkspaceSessions(
  workspacePath: string,
  signal?: AbortSignal
): Promise<{ workspace: string; sessions: SessionSummary[] }> {
  const query = `?workspace=${encodeURIComponent(workspacePath)}`;
  const res = await apiFetch(`/api/workspaces/sessions${query}`, { signal });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to load workspace sessions' }));
    throw new Error(err.error || 'Failed to load workspace sessions');
  }
  return res.json();
}

export async function openWorkspaceSession(
  workspacePath: string,
  sessionId: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; workspaces: WorkspaceState; session: SessionHistoryState }> {
  const res = await apiFetch('/api/workspaces/open-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace: workspacePath, sessionId }),
    signal,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to open workspace session' }));
    throw new Error(err.error || 'Failed to open workspace session');
  }
  return res.json();
}

export async function fetchEngineeringStatus(
  forceRefresh = false,
  signal?: AbortSignal
): Promise<EngineeringStatus> {
  const res = await apiFetch(
    forceRefresh ? '/api/engineering/status?refresh=1' : '/api/engineering/status',
    { signal }
  );
  if (!res.ok) throw new Error('Failed to fetch engineering status');
  return res.json();
}

export async function startTurn(
  prompt: string,
  model?: string,
  images?: ChatImageAttachment[]
): Promise<{ ok: boolean }> {
  const res = await apiFetch('/api/turns/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt,
      model,
      ...(images && images.length > 0 ? { images } : {}),
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to start turn' }));
    throw new Error(err.error || 'Failed to start turn');
  }
  return res.json();
}

export async function abortTurn(): Promise<{
  ok: boolean;
  aborted: boolean;
  restoredDraft?: RestoredDraftPayload | null;
}> {
  const res = await apiFetch('/api/turns/abort', {
    method: 'POST',
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to abort turn' }));
    throw new Error(err.error || 'Failed to abort turn');
  }
  return res.json();
}

export async function enqueueTurnMessage(
  prompt: string,
  mode: QueuedMessageMode,
  images?: ChatImageAttachment[]
): Promise<{ ok: boolean; item: QueuedMessageItem; queue: PendingQueueState }> {
  const res = await apiFetch('/api/turns/queue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt,
      mode,
      ...(images && images.length > 0 ? { images } : {}),
    }),
  });
  const body = await res.json().catch(() => ({ error: '加入待投递队列失败' }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || '加入待投递队列失败', res.status, body.code, body.queue);
  }
  return body;
}

export async function switchTurnQueueItemMode(
  itemId: string,
  mode: QueuedMessageMode
): Promise<{ ok: boolean; found: boolean; item?: QueuedMessageItem | null; queue: PendingQueueState }> {
  const res = await apiFetch(`/api/turns/queue/${encodeURIComponent(itemId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  const body = await res.json().catch(() => ({ error: '切换队列模式失败' }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || '切换队列模式失败', res.status, body.code, body.queue);
  }
  return body;
}

export async function removeTurnQueueItem(
  itemId: string
): Promise<{
  ok: boolean;
  found: boolean;
  removed?: QueuedMessageItem | null;
  removedImages?: ChatImageAttachment[];
  queue: PendingQueueState;
}> {
  const res = await apiFetch(`/api/turns/queue/${encodeURIComponent(itemId)}`, {
    method: 'DELETE',
  });
  const body = await res.json().catch(() => ({ error: '移除队列消息失败' }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || '移除队列消息失败', res.status, body.code, body.queue);
  }
  return body;
}

export async function clearTurnQueue(): Promise<{
  ok: boolean;
  cleared: PendingQueueState;
  restoredDraft: RestoredDraftPayload | null;
  queue: PendingQueueState;
}> {
  const res = await apiFetch('/api/turns/queue', {
    method: 'DELETE',
  });
  const body = await res.json().catch(() => ({ error: '清空队列失败' }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || '清空队列失败', res.status, body.code, body.queue);
  }
  return body;
}

export async function fetchModels(signal?: AbortSignal): Promise<ModelsState> {
  const res = await apiFetch('/api/models', { signal });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to load models' }));
    throw new Error(err.error || 'Failed to load models');
  }
  return res.json();
}

export async function selectModel(model: string): Promise<ModelsState & { ok: boolean }> {
  const res = await apiFetch('/api/models/select', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to switch model' }));
    throw new Error(err.error || 'Failed to switch model');
  }
  return res.json();
}

export async function updateProviderApiKey(
  provider: string,
  apiKey: string,
  customModel?: string,
  options?: { useStored?: boolean; baseUrl?: string; clear?: boolean }
): Promise<ModelsState & ApiKeyDetectionMeta & { ok: boolean }> {
  const res = await apiFetch('/api/models/key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider,
      apiKey,
      ...(customModel ? { customModel } : {}),
      ...(options?.useStored ? { useStored: true } : {}),
      ...(options?.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options?.clear ? { clear: true } : {}),
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to update API key' }));
    throw new Error(err.error || 'Failed to update API key');
  }
  return res.json();
}

export async function detectApiKeyProvider(apiKey: string): Promise<ApiKeyDetectPreview> {
  const res = await apiFetch('/api/models/key/detect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to detect API key provider' }));
    throw new Error(err.error || 'Failed to detect API key provider');
  }
  return res.json();
}

export async function updateThinkingLevel(
  thinkingLevel: ThinkingLevel
): Promise<ModelsState & { ok: boolean }> {
  const res = await apiFetch('/api/models/thinking', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ thinkingLevel }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to update thinking level' }));
    throw new Error(err.error || 'Failed to update thinking level');
  }
  return res.json();
}

export async function fetchTranslatorConfig(signal?: AbortSignal): Promise<TranslatorConfigState> {
  const res = await apiFetch('/api/translator/config', { signal });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to load translator configuration' }));
    throw new Error(err.error || 'Failed to load translator configuration');
  }
  return res.json();
}

export async function updateTranslatorConfig(
  payload: TranslatorConfigUpdatePayload
): Promise<TranslatorConfigUpdateResponse> {
  const res = await apiFetch('/api/translator/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to update translator configuration' }));
    throw new Error(err.error || 'Failed to update translator configuration');
  }
  return res.json();
}

export async function probeLocalTranslator(
  baseUrl: string,
  options?: string | { apiKey?: string; ollamaPath?: string; autoStartOllama?: boolean; concurrency?: number }
): Promise<LocalTranslatorProbeResult> {
  const opts = typeof options === 'string' ? { apiKey: options } : options || {};
  const res = await apiFetch('/api/translator/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl,
      ...(opts.apiKey !== undefined && opts.apiKey.trim() ? { apiKey: opts.apiKey.trim() } : {}),
      ...(opts.ollamaPath !== undefined ? { ollamaPath: opts.ollamaPath } : {}),
      ...(opts.autoStartOllama !== undefined ? { autoStartOllama: opts.autoStartOllama } : {}),
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to probe local translator endpoint' }));
    throw new Error(err.error || 'Failed to probe local translator endpoint');
  }
  return res.json();
}

export async function pickOllamaBinary(
  initialPath?: string
): Promise<{ ok: boolean; canceled: boolean; path: string | null }> {
  const res = await apiFetch('/api/translator/ollama/pick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(initialPath ? { initialPath } : {}),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to pick Ollama executable' }));
    throw new Error(err.error || 'Failed to pick Ollama executable');
  }
  return res.json();
}

export async function fetchLocalOllamaStatus(
  params?: {
    baseUrl?: string;
    ollamaPath?: string;
  },
  signal?: AbortSignal
): Promise<OllamaStatusResult> {
  const search = new URLSearchParams();
  if (params?.baseUrl) search.set('baseUrl', params.baseUrl);
  if (params?.ollamaPath !== undefined) search.set('ollamaPath', params.ollamaPath);
  const qs = search.toString();
  const res = await apiFetch(`/api/translator/ollama/status${qs ? `?${qs}` : ''}`, { signal });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to query local Ollama status' }));
    throw new Error(err.error || 'Failed to query local Ollama status');
  }
  return res.json();
}

export async function startLocalOllama(payload?: {
  baseUrl?: string;
  ollamaPath?: string;
  concurrency?: number;
  forceRestart?: boolean;
}): Promise<OllamaStartResult> {
  const res = await apiFetch('/api/translator/ollama/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to start local Ollama service' }));
    throw new Error(err.error || 'Failed to start local Ollama service');
  }
  return res.json();
}

export async function fetchSessionHistory(signal?: AbortSignal): Promise<SessionHistoryState> {
  const res = await apiFetch('/api/session/history', { signal });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to load session history' }));
    throw new Error(err.error || 'Failed to load session history');
  }
  return res.json();
}

export async function resetSession(): Promise<SessionHistoryState & { ok: boolean }> {
  const res = await apiFetch('/api/session/new', {
    method: 'POST',
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to start new session' }));
    throw new Error(err.error || 'Failed to start new session');
  }
  return res.json();
}

export async function compactSession(focus?: string): Promise<CompactSessionResponse> {
  const trimmed = focus?.trim();
  const res = await apiFetch('/api/session/compact', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(trimmed ? { focus: trimmed } : {}),
  });
  const body = await res.json().catch(() => ({ error: '压缩会话上下文失败' }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || '压缩会话上下文失败', res.status, body.code);
  }
  return body;
}

export async function selectSession(
  sessionId: string,
  signal?: AbortSignal
): Promise<SessionHistoryState & { ok: boolean }> {
  const res = await apiFetch('/api/sessions/select', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
    signal,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to switch session' }));
    throw new Error(err.error || 'Failed to switch session');
  }
  return res.json();
}

export async function deleteSession(sessionId: string): Promise<SessionHistoryState & { ok: boolean }> {
  const res = await apiFetch('/api/sessions/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to delete session' }));
    throw new Error(err.error || 'Failed to delete session');
  }
  return res.json();
}

export async function fetchSubagentTasks(sessionId?: string | null): Promise<SubagentTaskSummary[]> {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const res = await apiFetch(`/api/subagents/tasks${query}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to load subagent tasks' }));
    throw new Error(err.error || 'Failed to load subagent tasks');
  }
  const data = await res.json();
  return Array.isArray(data?.tasks) ? data.tasks : [];
}

export async function fetchSubagentTaskDetail(
  taskId: string,
  signal?: AbortSignal
): Promise<SubagentTaskSnapshot> {
  const res = await apiFetch(`/api/subagents/tasks/${encodeURIComponent(taskId)}`, { signal });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to load subagent task detail' }));
    throw new Error(err.error || 'Failed to load subagent task detail');
  }
  return res.json();
}

export async function sendSubagentMessage(
  taskId: string,
  message: string,
  images?: ChatImageAttachment[]
): Promise<{ ok: boolean; taskId: string; threadId: string; status: 'started' }> {
  const res = await apiFetch(`/api/subagents/tasks/${encodeURIComponent(taskId)}/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      ...(images && images.length > 0 ? { images } : {}),
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '发送子代理消息失败' }));
    throw new Error(err.error || '发送子代理消息失败');
  }
  return res.json();
}

export async function abortSubagentTask(
  taskId: string
): Promise<{ ok: boolean; aborted: boolean; restoredDraft?: RestoredDraftPayload | null }> {
  const res = await apiFetch(`/api/subagents/tasks/${encodeURIComponent(taskId)}/abort`, {
    method: 'POST',
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '中止子代理任务失败' }));
    throw new Error(err.error || '中止子代理任务失败');
  }
  return res.json();
}

export async function enqueueSubagentMessage(
  taskId: string,
  message: string,
  mode: QueuedMessageMode,
  images?: ChatImageAttachment[]
): Promise<{ ok: boolean; taskId: string; threadId: string; item: QueuedMessageItem; queue: PendingQueueState }> {
  const res = await apiFetch(`/api/subagents/tasks/${encodeURIComponent(taskId)}/queue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      mode,
      ...(images && images.length > 0 ? { images } : {}),
    }),
  });
  const body = await res.json().catch(() => ({ error: '加入子代理待投递队列失败' }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || '加入子代理待投递队列失败', res.status, body.code, body.queue);
  }
  return body;
}

export async function switchSubagentQueueItemMode(
  taskId: string,
  itemId: string,
  mode: QueuedMessageMode
): Promise<{ ok: boolean; found: boolean; item?: QueuedMessageItem | null; queue: PendingQueueState }> {
  const res = await apiFetch(
    `/api/subagents/tasks/${encodeURIComponent(taskId)}/queue/${encodeURIComponent(itemId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    }
  );
  const body = await res.json().catch(() => ({ error: '切换子代理队列模式失败' }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || '切换子代理队列模式失败', res.status, body.code, body.queue);
  }
  return body;
}

export async function removeSubagentQueueItem(
  taskId: string,
  itemId: string
): Promise<{
  ok: boolean;
  found: boolean;
  removed?: QueuedMessageItem | null;
  removedImages?: ChatImageAttachment[];
  queue: PendingQueueState;
}> {
  const res = await apiFetch(
    `/api/subagents/tasks/${encodeURIComponent(taskId)}/queue/${encodeURIComponent(itemId)}`,
    {
      method: 'DELETE',
    }
  );
  const body = await res.json().catch(() => ({ error: '移除子代理队列消息失败' }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || '移除子代理队列消息失败', res.status, body.code, body.queue);
  }
  return body;
}

export async function clearSubagentQueue(taskId: string): Promise<{
  ok: boolean;
  taskId: string;
  threadId: string;
  cleared: PendingQueueState;
  restoredDraft: RestoredDraftPayload | null;
  queue: PendingQueueState;
}> {
  const res = await apiFetch(`/api/subagents/tasks/${encodeURIComponent(taskId)}/queue`, {
    method: 'DELETE',
  });
  const body = await res.json().catch(() => ({ error: '清空子代理队列失败' }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || '清空子代理队列失败', res.status, body.code, body.queue);
  }
  return body;
}

export async function compactSubagent(
  taskId: string,
  focus?: string
): Promise<CompactSubagentResponse> {
  const trimmed = focus?.trim();
  const res = await apiFetch(`/api/subagents/${encodeURIComponent(taskId)}/compact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(trimmed ? { focus: trimmed } : {}),
  });
  const body = await res.json().catch(() => ({ error: '压缩子代理上下文失败' }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || '压缩子代理上下文失败', res.status, body.code);
  }
  return body;
}

export interface SmokeTestConfig {
  enabled: boolean;
  visionEnabled: boolean;
  textractorPath: string;
  localeEmulatorPath: string;
  timeoutSec: number;
  advanceSteps: number;
  maxScreenshots: number;
  maxRepairRounds: number;
}

export interface SmokeToolStatus {
  platformSupported: boolean;
  textractor: {
    configured: boolean;
    available: boolean;
    x86Path: string | null;
    x64Path: string | null;
    fallbackPath: string | null;
    note: string;
  };
  localeEmulator: {
    configured: boolean;
    available: boolean;
    leProcPath: string | null;
    note: string;
  };
}

export interface SmokeConfigState {
  global: SmokeTestConfig;
  workspaceOverride: Partial<SmokeTestConfig> | null;
  effective: SmokeTestConfig;
  tools: SmokeToolStatus;
}

export async function fetchSmokeConfig(): Promise<SmokeConfigState> {
  const res = await apiFetch('/api/smoke/config');
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '读取冒烟测试配置失败' }));
    throw new Error(err.error || '读取冒烟测试配置失败');
  }
  return res.json();
}

export async function updateSmokeConfig(
  patch: Partial<SmokeTestConfig>
): Promise<SmokeConfigState & { ok: boolean }> {
  const res = await apiFetch('/api/smoke/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '保存冒烟测试配置失败' }));
    throw new Error(err.error || '保存冒烟测试配置失败');
  }
  return res.json();
}

export async function pickSmokeToolBinary(
  tool: 'textractor' | 'locale_emulator',
  initialPath?: string
): Promise<{ ok: boolean; canceled: boolean; path: string | null }> {
  const res = await apiFetch('/api/smoke/pick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool, ...(initialPath ? { initialPath } : {}) }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '选择工具路径失败' }));
    throw new Error(err.error || '选择工具路径失败');
  }
  return res.json();
}

export interface QaEnhanceConfig {
  enabled: boolean;
  model: string;
  autoApplyFixes: boolean;
  maxMapChunkLines: number;
}

export interface QaEnhanceWorkspaceOverride {
  enabled?: boolean;
  model?: string;
  autoApplyFixes?: boolean;
  maxMapChunkLines?: number;
}

export interface QaEnhanceConfigState {
  global: QaEnhanceConfig;
  workspaceOverride: QaEnhanceWorkspaceOverride | null;
  effective: QaEnhanceConfig;
}

export async function fetchQaEnhanceConfig(signal?: AbortSignal): Promise<QaEnhanceConfigState> {
  const res = await apiFetch('/api/qa-enhance/config', { signal });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '读取翻译质量增强配置失败' }));
    throw new Error(err.error || '读取翻译质量增强配置失败');
  }
  return res.json();
}

export async function updateQaEnhanceConfig(
  payload: Partial<QaEnhanceConfig>
): Promise<QaEnhanceConfigState & { ok: boolean }> {
  const res = await apiFetch('/api/qa-enhance/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '保存翻译质量增强配置失败' }));
    throw new Error(err.error || '保存翻译质量增强配置失败');
  }
  return res.json();
}

export type UiLocalizeFontStyle = 'sans' | 'serif' | 'round';

export interface UiLocalizeConfig {
  enabled: boolean;
  include: string;
  fontStyle: UiLocalizeFontStyle;
  verifyInSmoke: boolean;
}

export interface UiLocalizeWorkspaceOverride {
  enabled?: boolean;
  include?: string;
  fontStyle?: UiLocalizeFontStyle;
  verifyInSmoke?: boolean;
}

export interface UiLocalizeConfigState {
  global: UiLocalizeConfig;
  workspaceOverride: UiLocalizeWorkspaceOverride | null;
  effective: UiLocalizeConfig;
}

export async function fetchUiLocalizeConfig(signal?: AbortSignal): Promise<UiLocalizeConfigState> {
  const res = await apiFetch('/api/ui-localize/config', { signal });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '读取 UI 美术汉化配置失败' }));
    throw new Error(err.error || '读取 UI 美术汉化配置失败');
  }
  return res.json();
}

export async function updateUiLocalizeConfig(
  payload: Partial<UiLocalizeConfig>
): Promise<UiLocalizeConfigState & { ok: boolean }> {
  const res = await apiFetch('/api/ui-localize/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '保存 UI 美术汉化配置失败' }));
    throw new Error(err.error || '保存 UI 美术汉化配置失败');
  }
  return res.json();
}

export const SUBAGENT_ROLE_CONFIG_KEYS = [
  'translator',
  'role-checker',
  'scene-summarizer',
  'story-analyst',
  'custom',
] as const;

export type SubagentRoleConfigKey = (typeof SUBAGENT_ROLE_CONFIG_KEYS)[number];

export const SUBAGENT_THINKING_PREFERENCES = [
  'default',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type SubagentThinkingPreference = (typeof SUBAGENT_THINKING_PREFERENCES)[number];

export interface SubagentRoleModelConfig {
  model: string;
  thinkingLevel: SubagentThinkingPreference;
}

export interface SubagentModelsConfig {
  roles: Record<SubagentRoleConfigKey, SubagentRoleModelConfig>;
}

export type SubagentModelsWorkspaceOverride = Partial<
  Record<SubagentRoleConfigKey, Partial<SubagentRoleModelConfig>>
>;

export interface SubagentRoleDefaultInfo {
  role: SubagentRoleConfigKey;
  defaultThinkingLevel: ThinkingLevel | null;
  fallbackModelSource: 'main' | 'qa_enhance_or_main';
}

export interface SubagentModelsConfigState {
  global: SubagentModelsConfig;
  workspaceOverride: SubagentModelsWorkspaceOverride | null;
  effective: SubagentModelsConfig;
  roleDefaults: Record<SubagentRoleConfigKey, SubagentRoleDefaultInfo>;
}

export interface SubagentRoleModelUpdate {
  model?: string | null;
  thinkingLevel?: SubagentThinkingPreference | null;
}

export interface SubagentModelsConfigUpdatePayload {
  roles: Partial<Record<SubagentRoleConfigKey, SubagentRoleModelUpdate>>;
}

export async function fetchSubagentModelsConfig(
  signal?: AbortSignal
): Promise<SubagentModelsConfigState> {
  const res = await apiFetch('/api/config/subagents', { signal });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '读取子 Agent 模型配置失败' }));
    throw new Error(err.error || '读取子 Agent 模型配置失败');
  }
  return res.json();
}

export async function updateSubagentModelsConfig(
  patch: SubagentModelsConfigUpdatePayload
): Promise<SubagentModelsConfigState & { ok: boolean }> {
  const res = await apiFetch('/api/config/subagents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '保存子 Agent 模型配置失败' }));
    throw new Error(err.error || '保存子 Agent 模型配置失败');
  }
  return res.json();
}

export async function fetchChatForms(
  signal?: AbortSignal
): Promise<{ forms: ChatFormRecord[]; roster: unknown }> {
  const res = await apiFetch('/api/vn/forms', { signal });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '读取角色确认表单失败' }));
    throw new Error(err.error || '读取角色确认表单失败');
  }
  return res.json();
}

export async function submitChatForm(
  formId: string,
  payload: {
    items: SubmitChatFormItemPayload[];
    dismissedNames?: string[];
    autoContinue?: boolean;
    model?: string;
  }
): Promise<SubmitChatFormResponse> {
  const res = await apiFetch(`/api/vn/forms/${encodeURIComponent(formId)}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({ error: '提交角色译名表单失败' }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || '提交角色译名表单失败', res.status, body.code);
  }
  return body;
}

export async function cancelChatFormRequest(
  formId: string
): Promise<{ ok: boolean; form: ChatFormRecord }> {
  const res = await apiFetch(`/api/vn/forms/${encodeURIComponent(formId)}/cancel`, {
    method: 'POST',
  });
  const body = await res.json().catch(() => ({ error: '取消角色确认表单失败' }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || '取消角色确认表单失败', res.status, body.code);
  }
  return body;
}

/* ========================= Integrated Workbench API ========================= */

export type ToolExecutionMode = 'headless' | 'assisted_gui' | 'manual_import';
export type ToolStage = 'unpack_archive' | 'decode_script';

export interface WorkbenchDetectionReport {
  checkedAt: string;
  container: {
    engineId: string | null;
    engineName: string | null;
    engineKnown: boolean;
    confidence: 'high' | 'medium' | 'low';
    archiveHits: Array<{
      engine: string;
      path: string;
      kind: string;
      version: string;
      extra: Record<string, string | number>;
    }>;
    fingerprintHints: Array<{
      engine: string;
      displayName: string;
      confidence: 'high' | 'medium';
      evidence: string[];
    }>;
    primaryExe: {
      name: string | null;
      rel: string | null;
      arch: 'x86' | 'x64' | 'unknown';
      size: number;
    };
    unknownCount: number;
    unpackedSummary: {
      exists: boolean;
      fileCount: number;
      totalBytes: number;
      importedSource?: string;
    };
  };
  payload: {
    hasUnpackedFiles: boolean;
    totalFiles: number;
    counts: {
      kag_ks: number;
      renpy_rpy: number;
      renpy_rpyc: number;
      psb_scn: number;
      artemis_ast: number;
      vntextpatch_scripts?: number;
      json_scripts: number;
      plain_txt: number;
      unknown_binary: number;
    };
    dominantFormat: string;
    needsSecondaryDecode: 'freemote-psb' | 'unrpyc' | 'vntextpatch' | null;
    readyForBuiltinClassify: boolean;
    sampleScriptPaths: string[];
  };
  hostTooling: {
    checkedAt: string;
    probes: Array<{
      id: 'python' | 'fonttools' | 'mingw-x86' | 'mingw-x64';
      available: boolean;
      path?: string;
      version?: string;
      detail?: string;
    }>;
  };
}

export interface WorkbenchToolProvider {
  id: string;
  name: string;
  stage: ToolStage;
  executionMode: ToolExecutionMode;
  description: string;
  supportedEngines: string[];
  priority: number;
  recommended: boolean;
  recommendedReason?: string;
  curatedToolId?: string;
  installed: boolean;
  installable: boolean;
  executablePath?: string;
  source?: 'builtin' | 'cache' | 'custom_dir';
  customBoundDir?: string;
  bindable?: boolean;
  installWarning?: string;
  guideSteps?: string[];
}

export interface WorkbenchQaFinding {
  rule: string;
  severity: 'error' | 'warning';
  message: string;
}

export interface WorkbenchCorpusRow {
  id: string;
  track: 'scenario' | 'ui';
  file: string;
  line: number;
  scene: string;
  speaker: string;
  kind: string;
  source: string;
  target: string;
  translated: boolean;
  qaIssues: WorkbenchQaFinding[];
}

export interface WorkbenchCorpusResponse {
  total: number;
  filteredTotal: number;
  page: number;
  pageSize: number;
  stats: {
    total: number;
    translated: number;
    untranslated: number;
    qaIssues: number;
  };
  rows: WorkbenchCorpusRow[];
}

export interface WorkbenchTranslateJobState {
  status: 'idle' | 'running' | 'completed' | 'error' | 'aborted';
  startedAt: string | null;
  endedAt: string | null;
  workspace: string | null;
  summary: {
    ok?: boolean;
    mode?: string;
    totalTargeted?: number;
    succeeded?: number;
    failed?: number;
    skipped?: number;
    durationMs?: number;
  } | null;
  error: string | null;
}

export interface WorkbenchSmokeScreenshot {
  label: string;
  step: number;
  filename: string;
  kind: 'frames' | 'failures';
  url: string;
  width: number;
  height: number;
}

export interface WorkbenchSmokeReportSummary {
  createdAt: string;
  ok: boolean;
  summary: string;
  targetExe: string;
  targetArch: string;
  stepsAdvanced: number;
  durationMs: number;
  errorCount: number;
  warningCount: number;
  unverifiedRender?: boolean;
  vision?: {
    status: 'checked' | 'skipped';
    reason?: string;
    defects: Array<{ severity: 'error' | 'warning'; kind: string; description: string; frame?: string }>;
  };
  findings: Array<{ ruleId: string; severity: 'error' | 'warning'; message: string }>;
  screenshotUrls: WorkbenchSmokeScreenshot[];
}

export interface WorkbenchReleaseSummary {
  patchManifestExists: boolean;
  patchFileCount: number;
  artifacts: Array<{ target: string; kind: string; bytes: number }>;
  acceptanceOk: boolean | null;
  acceptanceSummary: string | null;
  guideMarkdown: string;
  guideSource: string | null;
  zipFiles: Array<{ name: string; rel: string; bytes: number; updatedAt: string }>;
}

export interface WorkbenchState {
  workspace: string;
  detection: WorkbenchDetectionReport;
  toolProviders: WorkbenchToolProvider[];
  engineeringStatus: EngineeringStatus;
  formsState: {
    forms: ChatFormRecord[];
    roster: {
      schema: 1;
      status: 'draft' | 'locked';
      classifyDigest: string;
      updatedAt: string;
      confirmedAt?: string;
      characters: Array<{ id: string; sourceName: string; targetName: string }>;
    } | null;
  };
  corpusStats: { total: number; translated: number; untranslated: number; qaIssues: number } | null;
  summaryCounts: { scenarioTotal: number; uiTotal: number; batchesTotal: number };
  smokeReport: WorkbenchSmokeReportSummary | null;
  releaseSummary: WorkbenchReleaseSummary;
  translateJob: WorkbenchTranslateJobState;
  prompts: {
    packAndSmoke: string;
    releasePackage: string;
  };
}

async function readApiResponse<T>(res: Response, fallbackMsg: string): Promise<T> {
  const body = await res.json().catch(() => ({ error: fallbackMsg }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || fallbackMsg, res.status, body.code);
  }
  return body as T;
}

export async function fetchWorkbenchState(
  forceRefresh = false,
  signal?: AbortSignal
): Promise<WorkbenchState> {
  const res = await apiFetch(`/api/workbench/state${forceRefresh ? '?refresh=1' : ''}`, { signal });
  return readApiResponse(res, '获取工作台状态失败');
}

export async function detectWorkbench(): Promise<{ ok: boolean; detection: WorkbenchDetectionReport }> {
  const res = await apiFetch('/api/workbench/detect', { method: 'POST' });
  return readApiResponse(res, '执行两阶段引擎识别失败');
}

export async function installWorkbenchTool(toolId: string): Promise<{ ok: boolean; toolId: string }> {
  const res = await apiFetch(`/api/workbench/tools/${encodeURIComponent(toolId)}/install`, {
    method: 'POST',
  });
  return readApiResponse(res, '安装开源工具失败');
}

export async function runWorkbenchTool(toolId: string): Promise<{
  ok: boolean;
  toolId: string;
  summary: string;
  outputDir: string;
  payload: WorkbenchDetectionReport['payload'];
}> {
  const res = await apiFetch(`/api/workbench/tools/${encodeURIComponent(toolId)}/run`, {
    method: 'POST',
  });
  return readApiResponse(res, '运行解包/解码工具失败');
}

export async function launchWorkbenchGuiTool(toolId: string): Promise<{
  ok: boolean;
  launched: boolean;
  toolId: string;
  executablePath: string;
  outputDir: string;
  guideSteps: string[];
}> {
  const res = await apiFetch(`/api/workbench/tools/${encodeURIComponent(toolId)}/launch`, {
    method: 'POST',
  });
  return readApiResponse(res, '拉起外部图形工具失败');
}

export async function pickWorkbenchToolDir(
  initialDir?: string
): Promise<{ ok: boolean; canceled: boolean; path: string | null }> {
  const res = await apiFetch('/api/workbench/tools/pick-dir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(initialDir ? { initialDir } : {}),
  });
  return readApiResponse(res, '选择本机工具目录失败');
}

export async function bindWorkbenchLocalTool(
  toolId: string,
  dirPath: string
): Promise<{
  ok: boolean;
  toolId: string;
  bindingGroup: string;
  boundDir: string;
  detectedExecutables: string[];
}> {
  const res = await apiFetch(`/api/workbench/tools/${encodeURIComponent(toolId)}/bind-local`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dirPath }),
  });
  return readApiResponse(res, '绑定本机工具目录失败');
}

export async function unbindWorkbenchLocalTool(toolId: string): Promise<{
  ok: boolean;
  toolId: string;
  bindingGroup: string;
}> {
  const res = await apiFetch(`/api/workbench/tools/${encodeURIComponent(toolId)}/bind-local`, {
    method: 'DELETE',
  });
  return readApiResponse(res, '解绑本机工具目录失败');
}

export async function pickWorkbenchImportDir(
  initialDir?: string
): Promise<{ ok: boolean; canceled: boolean; path: string | null }> {
  const res = await apiFetch('/api/workbench/unpack/pick-import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(initialDir ? { initialDir } : {}),
  });
  return readApiResponse(res, '选择外部解包目录失败');
}

export async function importWorkbenchUnpackedDir(sourceDir: string): Promise<{
  ok: boolean;
  sourceDir: string;
  destDir: string;
  fileCount: number;
  totalBytes: number;
  payload: WorkbenchDetectionReport['payload'];
}> {
  const res = await apiFetch('/api/workbench/unpack/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceDir }),
  });
  return readApiResponse(res, '导入已解包目录失败');
}

export async function extractWorkbenchScripts(engine?: string): Promise<{
  ok: boolean;
  text: string;
  counts: { scenarioTotal: number; uiTotal: number; batchesTotal: number };
}> {
  const res = await apiFetch('/api/workbench/extract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(engine ? { engine } : {}),
  });
  return readApiResponse(res, '提取脚本文本失败');
}

export async function prepareWorkbenchRoster(): Promise<{
  ok: boolean;
  extracted: { status: string; totalCharacters: number; lockedCount: number };
  form: ChatFormRecord | null;
}> {
  const res = await apiFetch('/api/workbench/roster/prepare', { method: 'POST' });
  return readApiResponse(res, '生成角色确认表失败');
}

export async function planWorkbenchTranslation(force = false): Promise<{ ok: boolean }> {
  const res = await apiFetch('/api/workbench/plan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force, generateBatches: true }),
  });
  return readApiResponse(res, '生成翻译批次计划失败');
}

export async function startWorkbenchTranslation(
  params: { track?: 'scenario' | 'ui'; includeFailed?: boolean; force?: boolean } = {}
): Promise<{ ok: boolean; started: boolean; job: WorkbenchTranslateJobState }> {
  const res = await apiFetch('/api/workbench/translate/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return readApiResponse(res, '启动 LLM 批译失败');
}

export async function abortWorkbenchTranslation(): Promise<{
  ok: boolean;
  aborted: boolean;
  job: WorkbenchTranslateJobState;
}> {
  const res = await apiFetch('/api/workbench/translate/abort', { method: 'POST' });
  return readApiResponse(res, '停止批译失败');
}

export async function fetchWorkbenchCorpus(params: {
  track?: 'all' | 'scenario' | 'ui';
  filter?: 'all' | 'translated' | 'untranslated' | 'qa_issue';
  search?: string;
  page?: number;
  pageSize?: number;
} = {}): Promise<WorkbenchCorpusResponse> {
  const q = new URLSearchParams();
  if (params.track) q.set('track', params.track);
  if (params.filter) q.set('filter', params.filter);
  if (params.search) q.set('search', params.search);
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('pageSize', String(params.pageSize));
  const res = await apiFetch(`/api/workbench/corpus?${q.toString()}`);
  return readApiResponse(res, '获取双语对照语料失败');
}

export async function updateWorkbenchCorpusRow(params: {
  id: string;
  track: 'scenario' | 'ui';
  target: string;
}): Promise<{ ok: boolean; row: WorkbenchCorpusRow }> {
  const res = await apiFetch('/api/workbench/corpus/row', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return readApiResponse(res, '保存译文修改失败');
}

export async function runWorkbenchQa(track?: 'scenario' | 'ui'): Promise<{
  ok: boolean;
  stats: WorkbenchCorpusResponse['stats'];
  mergeNotice: string | null;
}> {
  const res = await apiFetch('/api/workbench/qa', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(track ? { track } : {}),
  });
  return readApiResponse(res, '运行确定性 QA 失败');
}

export async function runWorkbenchSmokeTest(params: {
  smokeMode?: 'boot' | 'direct_scene' | 'auto';
  skipVision?: boolean;
} = {}): Promise<{ ok: boolean; report: WorkbenchSmokeReportSummary }> {
  const res = await apiFetch('/api/workbench/smoke/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return readApiResponse(res, '运行真机冒烟失败');
}

export type LiveSmokeStatus = 'idle' | 'starting' | 'running' | 'exited' | 'error';
export type LiveSmokeSourceMode = 'auto' | 'patched' | 'raw';
export type LiveSmokeKeyName =
  | 'enter'
  | 'space'
  | 'escape'
  | 'ctrl'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'tab'
  | 'backspace';

export interface LiveSmokeState {
  sessionId: string | null;
  status: LiveSmokeStatus;
  mode: 'patched' | 'raw' | null;
  exeRel: string | null;
  windowTitle: string | null;
  pid: number | null;
  width: number;
  height: number;
  captureMethod: string | null;
  frameSeq: number;
  lastFrameAt: string | null;
  startedAt: string | null;
  error: string | null;
  viewerCount: number;
  pausedStream: boolean;
}

export type LiveSmokeInputAction =
  | {
      type: 'click';
      xNorm: number;
      yNorm: number;
      button?: 'left' | 'right';
      foreground?: boolean;
    }
  | {
      type: 'key';
      key: LiveSmokeKeyName;
      foreground?: boolean;
    }
  | {
      type: 'capture';
    };

export function getLiveSmokeStreamUrl(workspace?: string | null, cacheBust?: string | number): string {
  const target = (workspace ?? clientWorkspace ?? '').trim();
  const params = new URLSearchParams();
  if (target) params.set('workspace', target);
  if (cacheBust !== undefined) params.set('v', String(cacheBust));
  const qs = params.toString();
  return qs ? `/api/workbench/smoke/live/stream?${qs}` : '/api/workbench/smoke/live/stream';
}

export async function fetchLiveSmokeState(): Promise<{ ok: boolean; state: LiveSmokeState }> {
  const res = await apiFetch('/api/workbench/smoke/live/state');
  return readApiResponse(res, '获取实时游戏视口状态失败');
}

export async function startLiveSmoke(params: {
  mode?: LiveSmokeSourceMode;
  exe?: string;
} = {}): Promise<{ ok: boolean; state: LiveSmokeState }> {
  const res = await apiFetch('/api/workbench/smoke/live/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return readApiResponse(res, '启动实时游戏视口失败');
}

export async function stopLiveSmoke(): Promise<{ ok: boolean; state: LiveSmokeState }> {
  const res = await apiFetch('/api/workbench/smoke/live/stop', {
    method: 'POST',
  });
  return readApiResponse(res, '停止实时游戏视口失败');
}

export async function sendLiveSmokeInput(
  action: LiveSmokeInputAction
): Promise<{ ok: boolean; state: LiveSmokeState }> {
  const res = await apiFetch('/api/workbench/smoke/live/input', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(action),
  });
  return readApiResponse(res, '向实时游戏窗口发送操作失败');
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function captureLiveSmokeImageAttachment(): Promise<{
  attachment: ChatImageAttachment;
  seq: number;
  width: number;
  height: number;
  captureMethod: string;
}> {
  const res = await apiFetch('/api/workbench/smoke/live/frame?fresh=1&format=png');
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    let msg = '抓取实时游戏截图失败';
    try {
      const parsed = JSON.parse(errText);
      if (parsed?.error) msg = String(parsed.error);
    } catch {
      if (errText.trim()) msg = errText.trim();
    }
    throw new Error(msg);
  }
  const buf = await res.arrayBuffer();
  const rawMime = (res.headers.get('Content-Type') || 'image/png').split(';')[0].trim().toLowerCase();
  const mimeType: SupportedImageMimeType =
    rawMime === 'image/jpeg' || rawMime === 'image/webp' || rawMime === 'image/gif'
      ? rawMime
      : 'image/png';
  const seq = Number(res.headers.get('X-Frame-Seq') || 0);
  const width = Number(res.headers.get('X-Frame-Width') || 0);
  const height = Number(res.headers.get('X-Frame-Height') || 0);
  const captureMethod = res.headers.get('X-Capture-Method') || 'unknown';
  const ext = mimeType === 'image/jpeg' ? 'jpg' : 'png';
  return {
    attachment: {
      data: arrayBufferToBase64(buf),
      mimeType,
      name: `smoke-live-${seq || Date.now()}.${ext}`,
    },
    seq,
    width,
    height,
    captureMethod,
  };
}

export async function buildWorkbenchReleaseZip(): Promise<{
  ok: boolean;
  zipPath: string;
  zipRel: string;
  fileCount: number;
  totalBytes: number;
}> {
  const res = await apiFetch('/api/workbench/release/zip', { method: 'POST' });
  return readApiResponse(res, '打包发布 ZIP 失败');
}

export async function openWorkbenchFolder(
  target: 'workspace' | 'unpacked' | 'patch' | 'release'
): Promise<{ ok: boolean; path: string }> {
  const res = await apiFetch('/api/workbench/open-folder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target }),
  });
  return readApiResponse(res, '打开目录失败');
}
