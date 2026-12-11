/**
 * Shared API data types, constants, pure helpers, and ApiRequestError.
 */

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
  return (workspace || '').trim().replace(/[\\/]+$/, '').toLowerCase();
}

export function indexWorkspaceRuntimes(
  runtimes: WorkspaceRuntimeStatus[] | undefined
): Record<string, WorkspaceRuntimeStatus> {
  const map: Record<string, WorkspaceRuntimeStatus> = {};
  if (!Array.isArray(runtimes)) return map;
  for (const item of runtimes) if (item?.workspace) map[normalizeWorkspaceKey(item.workspace)] = item;
  return map;
}

export function lookupWorkspaceMapEntry<T>(map: Record<string, T>, wsPath: string): T | undefined {
  if (map[wsPath]) return map[wsPath];
  const targetKey = normalizeWorkspaceKey(wsPath);
  if (!targetKey) return undefined;
  if (map[targetKey]) return map[targetKey];
  for (const [k, v] of Object.entries(map)) {
    if (normalizeWorkspaceKey(k) === targetKey) return v;
  }
  return undefined;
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

export const SUPPORTED_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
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

export interface CompactionMessageMeta {
  reason: CompactionReason;
  tokensBefore: number;
  tokensAfter: number;
  focus?: string;
  checkpointPath?: string;
}

export interface CompactionSummaryInfo extends CompactionMessageMeta {
  id: string;
  timestamp: string;
  summary: string;
  prunedCount?: number;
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

export interface CompactSubagentResponse extends Omit<CompactSessionResponse, 'tokenUsage'> {
  taskId: string;
}

const SLASH_COMPACT_RE = /^\/compact(?:\s+([\s\S]*))?$/i;

export function parseSlashCompactCommand(input: string): { isCompact: true; focus?: string } | null {
  const trimmed = input.trim();
  const match = trimmed ? SLASH_COMPACT_RE.exec(trimmed) : null;
  if (!match) return null;
  const focus = (match[1] ?? '').trim();
  return focus ? { isCompact: true, focus } : { isCompact: true };
}

export interface SubagentChatToolCall {
  callId: string;
  tool: string;
  args?: unknown;
  result?: string;
  isError?: boolean;
  status: SubagentTaskStatus;
  durationMs?: number;
  savedOutputPath?: string;
  producedArtifact?: string;
}

export interface SubagentTaskToolEvent extends Omit<SubagentChatToolCall, 'result'> {
  argsSummary: string;
  startedAt: string;
  endedAt?: string;
  resultSummary?: string;
}

export type QueuedMessageMode = 'steer' | 'followUp';

export interface MessageWindowMeta {
  totalCount: number;
  startIndex: number;
  endIndex: number;
  hasMore: boolean;
}

export interface MessageWindowOptions {
  limit?: number;
  before?: number;
}

export interface QueuedMessageItem {
  id: string;
  mode: QueuedMessageMode;
  text: string;
  createdAt: string;
  imageCount?: number;
  tag?: string;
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

interface SubagentEventBase {
  taskId: string;
  threadId: string;
  sessionId: string | null;
  role: string;
}

export interface SubagentQueueUpdatedEvent extends SubagentEventBase {
  queue: PendingQueueState;
}

export interface SubagentQueueRestoredEvent extends SubagentEventBase {
  restoredDraft: RestoredDraftPayload;
  reason: 'aborted' | 'error';
}

export interface SubagentStreamDeltaEvent extends SubagentEventBase {
  messageId: string;
  kind: 'thinking' | 'text';
  delta: string;
  seq?: number;
  offset?: number;
  endOffset?: number;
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

interface BaseChatMessage<TTool> {
  id: string;
  role: 'user' | 'assistant' | 'compaction';
  content: string;
  images?: ChatImageAttachment[];
  thinking?: string;
  tools?: TTool[];
  timestamp: string;
  error?: boolean;
  deliveryMode?: QueuedMessageMode;
  compaction?: CompactionMessageMeta;
}

export interface PersistedChatMessage extends BaseChatMessage<PersistedToolCall> {}

export interface SubagentChatMessage extends BaseChatMessage<SubagentChatToolCall> {
  contentOffset?: number;
  thinkingOffset?: number;
  turnTaskId?: string;
  origin?: 'delegated' | 'direct_user';
}

interface ContextUsageInfo {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
  triggerTokens?: number;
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
  contextUsage?: ContextUsageInfo | null;
  taskSummary: string;
  error?: string;
}

export interface SubagentTaskSnapshot extends SubagentTaskSummary {
  taskPrompt: string;
  maxConsecutiveFailures: number;
  artifacts: string[];
  pivotWarnings: string[];
  retryCount: number;
  usage: Omit<TokenUsageBucket, 'calls' | 'estimated'>;
  toolCalls: SubagentTaskToolEvent[];
  responsePreview: string;
  messages?: SubagentChatMessage[];
  messageWindow?: MessageWindowMeta;
  pendingQueue?: PendingQueueState;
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
  contextUsage: ContextUsageInfo | null;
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
  queuedTurn?: boolean;
  replacedQueuedItem?: boolean;
  deferredReason?: string;
  userPrompt?: string;
}

export interface SessionHistoryState {
  sessionId: string | null;
  persisted: boolean;
  workspace: string;
  messages: PersistedChatMessage[];
  messageWindow?: MessageWindowMeta;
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

interface ConfigScopeState<T, O = Partial<T>> {
  global: T;
  workspaceOverride: O | null;
  effective: T;
}

interface ModelIdName {
  id: string;
  name: string;
}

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

export type TranslatorWorkspaceOverride = Partial<Omit<PublicLocalTranslatorConfig, 'hasApiKey'>>;

export interface LocalEndpointPresetInfo extends ModelIdName {
  baseUrl: string;
}

export interface TranslatorConfigState
  extends ConfigScopeState<PublicLocalTranslatorConfig, TranslatorWorkspaceOverride> {
  endpointPresets: LocalEndpointPresetInfo[];
}

export interface TranslatorConfigUpdatePayload extends TranslatorWorkspaceOverride {
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface LocalTranslatorProbeResult {
  ok: boolean;
  baseUrl: string;
  models: ModelIdName[];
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
  models: ModelIdName[];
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
  models: ModelIdName[];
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
  if (!status) return { known: false, id: null, shortLabel: null, displayLabel: '正在识别…', rawEngine: '' };

  if (typeof status.engineKnown === 'boolean') {
    const structuredName = (status.engineName || status.engineId || '').trim();
    return status.engineKnown && structuredName
      ? { known: true, id: status.engineId ?? null, shortLabel: structuredName, displayLabel: structuredName, rawEngine }
      : { known: false, id: status.engineId ?? null, shortLabel: null, displayLabel: '未识别', rawEngine };
  }

  const firstLine = rawEngine.split(/\r?\n/)[0]?.trim() || '';
  if (!firstLine || firstLine.includes('未识别') || firstLine.toLowerCase().startsWith('unknown')) {
    return { known: false, id: null, shortLabel: null, displayLabel: '未识别', rawEngine };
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

export interface SmokeTestConfig {
  enabled: boolean;
  visionEnabled: boolean;
  muteAudio: boolean;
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

export interface SmokeConfigState extends ConfigScopeState<SmokeTestConfig> {
  tools: SmokeToolStatus;
}

export interface QaEnhanceConfig {
  enabled: boolean;
  model: string;
  autoApplyFixes: boolean;
  maxMapChunkLines: number;
}

export type QaEnhanceWorkspaceOverride = Partial<QaEnhanceConfig>;
export interface QaEnhanceConfigState extends ConfigScopeState<QaEnhanceConfig, QaEnhanceWorkspaceOverride> {}

export type UiLocalizeFontStyle = 'sans' | 'serif' | 'round';

export interface UiLocalizeConfig {
  enabled: boolean;
  include: string;
  fontStyle: UiLocalizeFontStyle;
  verifyInSmoke: boolean;
}

export type UiLocalizeWorkspaceOverride = Partial<UiLocalizeConfig>;
export interface UiLocalizeConfigState extends ConfigScopeState<UiLocalizeConfig, UiLocalizeWorkspaceOverride> {}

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

export interface SubagentModelsConfigState
  extends ConfigScopeState<SubagentModelsConfig, SubagentModelsWorkspaceOverride> {
  roleDefaults: Record<SubagentRoleConfigKey, SubagentRoleDefaultInfo>;
}

export interface SubagentRoleModelUpdate {
  model?: string | null;
  thinkingLevel?: SubagentThinkingPreference | null;
}

export interface SubagentModelsConfigUpdatePayload {
  roles: Partial<Record<SubagentRoleConfigKey, SubagentRoleModelUpdate>>;
}

export type ToolExecutionMode = 'headless' | 'assisted_gui' | 'manual_import';
export type ToolStage = 'unpack_archive' | 'decode_script';

export interface WorkbenchDetectionReport {
  checkedAt: string;
  container: {
    engineId: string | null;
    engineName: string | null;
    engineKnown: boolean;
    confidence: 'high' | 'medium' | 'low';
    archiveHits: Array<{ engine: string; path: string; kind: string; version: string; extra: Record<string, string | number> }>;
    fingerprintHints: Array<{ engine: string; displayName: string; confidence: 'high' | 'medium'; evidence: string[] }>;
    primaryExe: { name: string | null; rel: string | null; arch: 'x86' | 'x64' | 'unknown'; size: number };
    unknownCount: number;
    unpackedSummary: { exists: boolean; fileCount: number; totalBytes: number; importedSource?: string };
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
    probes: Array<{ id: 'python' | 'fonttools' | 'mingw-x86' | 'mingw-x64'; available: boolean; path?: string; version?: string; detail?: string }>;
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

interface CorpusStats {
  total: number;
  translated: number;
  untranslated: number;
  qaIssues: number;
}

export interface WorkbenchCorpusResponse {
  total: number;
  filteredTotal: number;
  page: number;
  pageSize: number;
  stats: CorpusStats;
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
  corpusStats: CorpusStats | null;
  summaryCounts: { scenarioTotal: number; uiTotal: number; batchesTotal: number };
  smokeReport: WorkbenchSmokeReportSummary | null;
  releaseSummary: WorkbenchReleaseSummary;
  translateJob: WorkbenchTranslateJobState;
  prompts: { packAndSmoke: string; releasePackage: string };
}

export interface BatchProgressEvent {
  type?: 'plan' | 'checkin' | 'checkpoint' | 'post_qa' | 'writeback' | 'build_persona';
  batchId?: string;
  completed?: number;
  total?: number;
  status?: string;
  commit?: string;
  summary?: string;
  timestamp?: string;
}

export interface LivePostQaProgress {
  completed: number;
  total: number;
  summary?: string;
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
  smokeMode: 'boot' | 'direct_scene' | null;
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
  muted: boolean;
}

export type LiveSmokeInputAction =
  | { type: 'click'; xNorm: number; yNorm: number; button?: 'left' | 'right'; foreground?: boolean }
  | { type: 'key'; key: LiveSmokeKeyName; foreground?: boolean }
  | { type: 'capture' };
