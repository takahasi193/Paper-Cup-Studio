import fs from 'node:fs';
import path from 'node:path';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import { atomicWriteFile, readJsonSafe, renderJsonl, sha256Hex } from '../vn/fs-safe.js';
import {
  DEFAULT_CLOUD_CONCURRENCY,
  DEFAULT_POST_QA_CHUNK_LINES,
  MAX_CLOUD_CONCURRENCY,
  readManifest,
} from '../vn/classify.js';
import { checkinVnBatch, mergeVnBatches, runVnCheckpoint } from '../vn/core.js';
import {
  WORKSPACE_BATCHES_MANIFEST_REL,
  WORKSPACE_PERSONA_REL,
  WORKSPACE_POST_QA_REPORT_REL,
  WORKSPACE_POST_QA_STATE_REL,
  WORKSPACE_STORY_TREE_REL,
  resolveWorkspacePaths,
} from '../vn/workspace-paths.js';
import {
  formatPersonaForPrompt,
  isSymlinkPath,
  loadProfile,
  loadProfileMemory,
  loadWorkspaceTranslatorOverride,
  parsePersonaMap,
  parseTomlSections,
  pickTomlString,
  resolveHomeDir,
  resolveWorkspaceControlPattern,
  type CharacterRoleTier,
  type CharacterRosterEntry,
  type LocalizationProfile,
  type LocalMtPreset,
  type ProjectMemory,
  type TranslatorMode,
} from '../vn/profile.js';
import { qaReport } from '../vn/qa.js';
import {
  bucketSummariesForFold,
  compareNaturalStrings,
  computeSpeakerStats,
  needsHierarchicalFold,
  partitionScenarioForStoryMap,
  readStoryTreeFile,
  rescueTruncatedTopLevelJsonObject,
  resolveStoryContextForQaRows,
  validateAndPartitionQaFixes,
  writeStoryTreeFile,
  type AcceptedQaFix,
  type QaRowCandidate,
  type RejectedQaFix,
  type StoryArcNode,
  type StoryMapChunk,
  type StoryMapChunkSummary,
  type StoryTreeBranch,
  type StoryTreeFile,
  type StoryTreeNode,
  type StructuredQaIssue,
} from '../vn/persona-builder.js';
import { getQaEnhanceConfigState, type QaEnhanceConfig } from '../vn/qa-enhance-config.js';
import {
  getSubagentModelsConfigState,
  type SubagentModelsConfig,
  type SubagentRoleConfigKey,
} from '../vn/subagent-config.js';
import { checkCharacterConfirmationGate, formatCharacterRosterForPrompt } from '../vn/roster.js';
import { checkPreTranslateSmokeGate } from '../vn/smoke.js';
import {
  buildTranslationUnits,
  cleanLocalModelOutput,
  computeBatchRouteStats,
  partitionIntoPackets,
  reassembleUnit,
  TranslationMemoryCache,
  type BatchRouteStats,
  type TranslationContextPair,
  type TranslationUnit,
} from '../vn/translation-packet.js';
import { isRestrictedSecretPath, redactSecrets } from '../security/secrets.js';
import {
  DEFAULT_LOCAL_TRANSLATOR_CONFIG,
  MAX_LOCAL_CONCURRENCY,
  LocalTranslatorClient,
  LocalTranslatorEndpointError,
  mergeTranslatorConfig,
  type LocalTranslatorConfig,
  type LocalUsageDelta,
} from './local-translator.js';
import {
  classifySubagentError,
  type ManagedSubagentSession,
  type SubagentInterruptKind,
  type SubagentManager,
  type SubagentTaskUpdatedListener,
  type SubagentUsageStats,
} from '../subagents/subagent-manager.js';
import { resolveBatchMaxThinkingChars } from '../subagents/batch-worker-pool.js';
import { combineAbortSignals, createEmptySubagentUsage, lookupModelInRuntime } from '../subagents/types.js';

export interface BatchManifestEntry {
  batch_id: string;
  file: string;
  track: string;
  rows: number;
  chars?: number;
  estimated_source_tokens: number;
  estimated_tokens_with_margin: number;
  files?: string[];
  scenes?: string[];
  ids?: string[];
}

export interface BatchProgressEvent {
  type: 'plan' | 'checkin' | 'checkpoint' | 'post_qa' | 'writeback' | 'build_persona';
  batchId?: string;
  completed?: number;
  total?: number;
  status?: string;
  commit?: string;
  summary?: string;
  timestamp: string;
}

export interface BuildPersonaParams {
  concurrency?: number;
  maxChunkLines?: number;
  maxSourceTokens?: number;
  overlapLines?: number;
  maxDirectChunks?: number;
  maxSkeletonTokens?: number;
  maxBucketTokens?: number;
  maxBucketItems?: number;
  personaMaxPromptChars?: number;
  force?: boolean;
}

export interface BuildPersonaSummary {
  ok: boolean;
  storyTreePath: string;
  personaPath: string;
  totalSourceRows: number;
  totalChunks: number;
  stage0Cached: boolean;
  stage1ReusedChunks: number;
  stage1ProcessedChunks: number;
  stage1FailedChunks: number;
  stage1PendingChunks: number;
  stage2Cached?: boolean;
  stage2HierarchicalFold: boolean;
  stage2FoldRounds: number;
  stage2BranchCount: number;
  stage3CharacterCount: number;
  stage3MultiPass: boolean;
  personaErrors?: string[];
  model?: string;
  durationMs: number;
  usage: SubagentUsageStats;
  subagentTaskIds?: string[];
  interrupted?: boolean;
  interruptKind?: SubagentInterruptKind;
  interruptReason?: string;
  resumable?: boolean;
}

export interface TranslateBatchesParams {
  batchIds?: string[];
  startBatch?: string;
  endBatch?: string;
  track?: string;
  includeFailed?: boolean;
  force?: boolean;
  concurrency?: number;
  sessionMaxSourceTokens?: number;
  glossary?: string;
  personaSummary?: string;
  contextSummary?: string;
  checkpointInterval?: number;
  mode?: TranslatorMode;
  escalateFailedRows?: boolean;
  packetLines?: number;
  preset?: LocalMtPreset;
  allowUnconfirmedCharacters?: boolean;
  allowSkipPreTranslateSmoke?: boolean;
}

export interface TranslateBatchesSummary {
  ok: boolean;
  mode: TranslatorMode;
  translatorModel?: string;
  totalTargeted: number;
  succeeded: number;
  failed: number;
  skipped: number;
  remainingPending?: number;
  sessionsOpened: number;
  sessionRotations: number;
  sessionMaxSourceTokens: number;
  concurrency: number;
  totalSourceTokens: number;
  durationMs: number;
  usage: SubagentUsageStats;
  cloudUsage?: SubagentUsageStats;
  localUsage?: SubagentUsageStats & { estimated?: boolean };
  routeStats?: {
    tmCache: number;
    localMt: number;
    cloudEscalated: number;
    cloudSubagent: number;
    qaFailed: number;
  };
  escalationWarning?: string;
  contentBlockedHint?: string;
  succeededBatchIds: string[];
  failedBatches: Array<{ batchId: string; error: string; errorKind?: SubagentInterruptKind }>;
  checkpointCommit?: string;
  checkpointWarning?: string;
  subagentTaskIds?: string[];
  interrupted?: boolean;
  interruptKind?: SubagentInterruptKind;
  interruptReason?: string;
  resumable?: boolean;
}

export interface PostQaParallelParams {
  track?: string;
  concurrency?: number;
  batchMaxLines?: number;
  skipRoleChecker?: boolean;
  autoApplyFixes?: boolean;
}

export interface PostQaParallelSummary {
  ok: boolean;
  deterministicPassed: number;
  deterministicFailed: number;
  affectedBatchIds: string[];
  sampleDeterministicIssues: Array<{
    batchId: string;
    track: string;
    id: string;
    source: string;
    target: string;
    findings: unknown[];
  }>;
  roleCheckerChunksReviewed: number;
  roleCheckerChunksTotal?: number;
  roleCheckerReusedChunks?: number;
  roleCheckerPendingChunks?: number;
  roleCheckerErrors: number;
  roleCheckerSkipped?: boolean;
  roleCheckerDeferredForDeterministicFix?: boolean;
  roleCheckerModel?: string;
  semanticQaComplete?: boolean;
  semanticFindings: Array<{
    track: string;
    chunkIndex: number;
    batchIds: string[];
    summary: string;
    branchId?: string;
    consistent?: boolean;
    issues?: StructuredQaIssue[];
  }>;
  autoApplyFixes?: boolean;
  appliedFixes?: AcceptedQaFix[];
  rejectedFixes?: RejectedQaFix[];
  appliedFixCount?: number;
  rejectedFixCount?: number;
  skippedIssueCount?: number;
  reportPath: string;
  statePath?: string;
  durationMs: number;
  usage: SubagentUsageStats;
  subagentTaskIds?: string[];
  interrupted?: boolean;
  interruptKind?: SubagentInterruptKind;
  interruptReason?: string;
  resumable?: boolean;
}

export interface BatchOrchestratorDeps {
  cwd: string;
  subagentManager: SubagentManager;
  model?: any;
  modelOverride?: any;
  modelRuntime?: any;
  resolveModelById?: (spec: string) => any;
  subagentModelsConfig?: SubagentModelsConfig;
  homeDir?: string | null;
  signal?: AbortSignal;
  sessionId?: string | null;
  parentCallId?: string;
  recordDiagnostics?: boolean;
  getKnownSecrets?: () => Iterable<string>;
  onDelta?: (role: string, delta: string) => void;
  onBatchProgress?: (event: BatchProgressEvent) => void;
  onTaskUpdated?: SubagentTaskUpdatedListener;
  translatorConfig?: LocalTranslatorConfig;
  localFetch?: typeof fetch;
  onLocalUsage?: (delta: LocalUsageDelta) => void;
  ensureLocalEndpointReady?: (cfg: LocalTranslatorConfig) => Promise<void>;
}

interface LocalizationContext {
  rulesText: string;
  glossaryText: string;
  personaText: string;
  characterRosterText: string;
  characters: CharacterRosterEntry[];
  glossaryMap: Record<string, string>;
}

interface PersistedPostQaChunkRecord {
  track: string;
  chunkIndex: number;
  batchIds: string[];
  contentHash: string;
  status?: 'ok';
  summary: string;
  branchId?: string;
  consistent?: boolean;
  issues?: StructuredQaIssue[];
  taskId?: string;
  updatedAt: string;
}

interface PostQaStateFile {
  version: 1;
  locHash: string;
  chunks: Record<string, PersistedPostQaChunkRecord>;
  updatedAt: string;
}

const MAX_CONTEXT_CHARS = 8000;
const TAIL_PAIR_LIMIT = 3;
const DEFAULT_PERSONA_SYNTHESIS_MAX_CHARS = 28_000;
const DEFAULT_PERSONA_MULTIPASS_SPEAKER_THRESHOLD = 25;

// ---------------------------------------------------------------------------
// Shared primitives: IO, hashing, JSON parsing, model resolution, pools, usage
// ---------------------------------------------------------------------------

const sha256Text = sha256Hex;

const asObj = (v: unknown): Record<string, any> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null;

function pickStr(obj: Record<string, any> | null | undefined, ...keys: string[]): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

const rowIdOf = (row: Record<string, any>): string => String(row.id ?? `${row.file || ''}#${row.line || ''}`);

const xmlBlock = (tag: string, body: string | undefined, fallback = ''): string => {
  const text = body?.trim() || fallback;
  return text ? `<${tag}>\n${text}\n</${tag}>` : '';
};

const atomicWriteJson = (filePath: string, data: unknown): void =>
  atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`);

const atomicWriteJsonl = (filePath: string, rows: ReadonlyArray<Record<string, any>>): void =>
  atomicWriteFile(filePath, renderJsonl(rows));

function stripJsonlFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    const lines = trimmed.split(/\r?\n/);
    if (lines.length >= 2 && lines[lines.length - 1].trim().startsWith('```')) {
      return lines.slice(1, -1).join('\n');
    }
  }
  return trimmed;
}

function parseStrictJsonObject(raw: string): Record<string, any> | null {
  const cleaned = stripJsonlFences(raw).trim();
  if (!cleaned) return null;
  const tryParse = (candidate: string): Record<string, any> | null => {
    try {
      return asObj(JSON.parse(candidate));
    } catch {
      return null;
    }
  };
  const direct = tryParse(cleaned);
  if (direct) return direct;
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  return firstBrace >= 0 && lastBrace > firstBrace ? tryParse(cleaned.slice(firstBrace, lastBrace + 1)) : null;
}

function resolveQaEnhanceEffectiveModel(
  deps: BatchOrchestratorDeps,
  qaEnhanceCfg: QaEnhanceConfig,
  options?: { requireEnabled?: boolean }
): any {
  if (deps.modelOverride) return deps.modelOverride;
  if ((!options?.requireEnabled || qaEnhanceCfg.enabled) && qaEnhanceCfg.model.trim() && deps.modelRuntime) {
    const resolved = lookupModelInRuntime(deps.modelRuntime, qaEnhanceCfg.model);
    if (resolved) return resolved;
  }
  return deps.model;
}

function resolveEffectiveSubagentModelsConfig(deps: BatchOrchestratorDeps): SubagentModelsConfig {
  return deps.subagentModelsConfig ?? getSubagentModelsConfigState(deps.cwd, deps.homeDir ?? null).effective;
}

function resolveConfiguredRoleModel(
  deps: BatchOrchestratorDeps,
  roleKey: SubagentRoleConfigKey,
  configuredSpec: string,
  fallbackModel: any
): any {
  const trimmed = configuredSpec.trim();
  if (!trimmed) return fallbackModel;
  if (deps.resolveModelById) {
    try {
      const resolved = deps.resolveModelById(trimmed);
      if (resolved) return resolved;
    } catch {
      // Fall through to warning & safe fallback
    }
  }
  if (deps.modelRuntime) {
    const resolved = lookupModelInRuntime(deps.modelRuntime, trimmed);
    if (resolved) return resolved;
  }
  console.warn(
    `[PaperCup] Subagent role '${roleKey}' configured model "${trimmed}" could not be resolved in model registry; falling back safely.`
  );
  return fallbackModel;
}

function resolveRoleThinkingOverride(
  cfg: SubagentModelsConfig,
  roleKey: SubagentRoleConfigKey
): ThinkingLevel | undefined {
  const pref = cfg.roles[roleKey].thinkingLevel;
  return pref !== 'default' ? pref : undefined;
}

function formatModelLabel(model: any): string | undefined {
  if (!model || typeof model !== 'object') return undefined;
  const provider = typeof model.provider === 'string' ? model.provider.trim() : '';
  const id = typeof model.id === 'string' ? model.id.trim() : '';
  return provider && id ? `${provider}/${id}` : id || undefined;
}

function resolveCloudConcurrency(planConfig: Record<string, any> | undefined, override?: number): number {
  const rawPlan = Number(planConfig?.concurrency);
  const fallback = Number.isFinite(rawPlan) && rawPlan > 0 ? rawPlan : DEFAULT_CLOUD_CONCURRENCY;
  return Math.max(1, Math.min(MAX_CLOUD_CONCURRENCY, Math.floor(override ?? fallback)));
}

interface PoolInterruptTracker {
  signal?: AbortSignal;
  cleanup: () => void;
  isAborted: () => boolean;
  getInterrupt: () => { kind: SubagentInterruptKind; reason: string } | null;
  trigger: (kind: SubagentInterruptKind, reason: string) => void;
}

function createPoolInterruptTracker(externalSignal?: AbortSignal): PoolInterruptTracker {
  const internalAbort = new AbortController();
  const merged = combineAbortSignals(externalSignal, internalAbort.signal);
  let interrupt: { kind: SubagentInterruptKind; reason: string } | null = null;
  return {
    signal: merged.signal,
    cleanup: merged.cleanup,
    isAborted: () => Boolean(externalSignal?.aborted || internalAbort.signal.aborted),
    getInterrupt: () => interrupt,
    trigger: (kind, reason) => {
      if (!interrupt) interrupt = { kind, reason };
      if (!internalAbort.signal.aborted) internalAbort.abort(reason);
    },
  };
}

function addUsage(acc: SubagentUsageStats, delta?: SubagentUsageStats): void {
  if (!delta) return;
  acc.input += delta.input || 0;
  acc.output += delta.output || 0;
  acc.cacheRead += delta.cacheRead || 0;
  acc.cacheWrite += delta.cacheWrite || 0;
  acc.totalTokens += delta.totalTokens || 0;
  if (typeof delta.reasoningTokens === 'number') {
    acc.reasoningTokens = (acc.reasoningTokens ?? 0) + delta.reasoningTokens;
  }
}

interface SubagentCallTracking {
  usage: SubagentUsageStats;
  secondaryUsage?: SubagentUsageStats;
  taskIds: string[];
}

async function runTrackedSubagent(
  deps: BatchOrchestratorDeps,
  tracking: SubagentCallTracking,
  opts: {
    role: string;
    prompt: string;
    model: any;
    thinkingLevel?: ThinkingLevel;
    maxThinkingChars?: number;
    signal?: AbortSignal;
    usageKind: string;
  }
) {
  try {
    const res = await deps.subagentManager.runSubagentWithMetrics(opts.role, opts.prompt, {
      cwd: deps.cwd,
      model: opts.model,
      modelRuntime: deps.modelRuntime,
      resolveModelById: deps.resolveModelById,
      ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
      ...(opts.maxThinkingChars !== undefined ? { maxThinkingChars: opts.maxThinkingChars } : {}),
      signal: opts.signal,
      sessionId: deps.sessionId,
      parentCallId: deps.parentCallId,
      recordDiagnostics: deps.recordDiagnostics,
      getKnownSecrets: deps.getKnownSecrets,
      onDelta: (d) => deps.onDelta?.(opts.role, d),
      onTaskUpdated: deps.onTaskUpdated,
      usageKind: opts.usageKind,
    });
    tracking.taskIds.push(res.taskId);
    addUsage(tracking.usage, res.metrics.usage);
    if (tracking.secondaryUsage) addUsage(tracking.secondaryUsage, res.metrics.usage);
    return res;
  } catch (err: any) {
    if (err?.taskId) tracking.taskIds.push(String(err.taskId));
    addUsage(tracking.usage, err?.metrics?.usage);
    if (tracking.secondaryUsage) addUsage(tracking.secondaryUsage, err?.metrics?.usage);
    throw err;
  }
}

function isThinkingRunawayError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as Record<string, unknown>;
  return (
    rec.thinkingRunaway === true ||
    String(rec.stopReason ?? '').toLowerCase() === 'thinking_runaway' ||
    String((rec.metrics as Record<string, unknown> | undefined)?.stopReason ?? '').toLowerCase() === 'thinking_runaway'
  );
}

function downgradeThinkingForRetry(level: ThinkingLevel | undefined): ThinkingLevel | undefined {
  return level && level !== 'off' ? 'off' : level;
}

async function runTrackedSubagentWithThinkingGuard(
  deps: BatchOrchestratorDeps,
  tracking: SubagentCallTracking,
  opts: {
    role: string;
    prompt: string;
    model: any;
    thinkingLevel?: ThinkingLevel;
    signal?: AbortSignal;
    usageKind: string;
    retryNotice?: string;
    shouldRetryResult?: (res: Awaited<ReturnType<typeof runTrackedSubagent>>) => boolean;
  }
) {
  const retryNotice =
    opts.retryNotice ??
    '<retry_notice>\nPrevious attempt hit the thinking or output length limit. Stop lengthy reasoning immediately and output compact, valid closed STRICT JSON ONLY.\n</retry_notice>';
  const runCompactRetry = () =>
    runTrackedSubagent(deps, tracking, {
      role: opts.role,
      prompt: `${opts.prompt}\n\n${retryNotice}`,
      model: opts.model,
      thinkingLevel: downgradeThinkingForRetry(opts.thinkingLevel),
      maxThinkingChars: resolveBatchMaxThinkingChars(opts.role) * 2,
      signal: opts.signal,
      usageKind: opts.usageKind,
    });

  try {
    const firstRes = await runTrackedSubagent(deps, tracking, opts);
    if (opts.shouldRetryResult?.(firstRes) && !opts.signal?.aborted && !deps.signal?.aborted) {
      return await runCompactRetry();
    }
    return firstRes;
  } catch (err: any) {
    if (isThinkingRunawayError(err) && !opts.signal?.aborted && !deps.signal?.aborted) {
      return await runCompactRetry();
    }
    throw err;
  }
}

function classifyTrackedError(
  err: any,
  deps: BatchOrchestratorDeps,
  extraAborted = false
): { safeErr: string; kind: SubagentInterruptKind; fatalForPool: boolean } {
  const safeErr = redactSecrets(String(err?.message || err), deps.getKnownSecrets?.());
  const cls = classifySubagentError(
    safeErr,
    Boolean(deps.signal?.aborted || extraAborted || err?.metrics?.status === 'aborted')
  );
  return { safeErr, kind: cls.kind, fatalForPool: cls.fatalForPool };
}

async function runConcurrentItems<T>(
  items: readonly T[],
  concurrency: number,
  externalSignal: AbortSignal | undefined,
  abortMessage: string,
  handler: (item: T, index: number, tracker: PoolInterruptTracker) => Promise<void>
): Promise<PoolInterruptTracker> {
  const tracker = createPoolInterruptTracker(externalSignal);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      if (externalSignal?.aborted) {
        tracker.trigger('aborted', abortMessage);
        break;
      }
      if (tracker.isAborted()) break;
      const idx = cursor++;
      if (idx >= items.length) break;
      await handler(items[idx], idx, tracker);
    }
  };
  try {
    if (items.length > 0) {
      await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
    }
  } finally {
    tracker.cleanup();
  }
  return tracker;
}

function resolveInsideWorkspace(cwd: string, relPath: string): string | null {
  if (!relPath || isRestrictedSecretPath(relPath, cwd)) return null;
  const base = path.resolve(cwd);
  const resolved = path.resolve(base, relPath);
  const cmpBase = process.platform === 'win32' ? base.toLowerCase() : base;
  const cmpResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const sep = process.platform === 'win32' ? '\\' : path.sep;
  if (cmpResolved !== cmpBase && !cmpResolved.startsWith(`${cmpBase}${sep}`)) return null;
  try {
    if (fs.existsSync(resolved) && fs.lstatSync(resolved).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  return resolved;
}

const readJsonFileSafe = readJsonSafe;

function readJsonlRecords(absPath: string): Array<Record<string, any>> {
  const raw = fs.readFileSync(absPath, 'utf8').replace(/^\uFEFF/, '');
  const rows: Array<Record<string, any>> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) rows.push(JSON.parse(trimmed));
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Localization context & prompt formatting helpers
// ---------------------------------------------------------------------------

function parseLocalizationToml(tomlText: string): Record<string, string> {
  const section = parseTomlSections(tomlText)['vn.localization'] || {};
  const result: Record<string, string> = {};
  for (const key of ['source_lang', 'target_lang', 'narrative_pov', 'player_address', 'mixed_rules', 'glossary_file', 'persona_file']) {
    const val = pickTomlString(section, key);
    if (val !== undefined) result[key] = val;
  }
  return result;
}

function readBoundedContextFile(cwd: string, relPath?: string): string {
  if (!relPath) return '';
  const abs = resolveInsideWorkspace(cwd, relPath.trim());
  if (!abs || !fs.existsSync(abs)) return '';
  try {
    if (!fs.statSync(abs).isFile()) return '';
    const content = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '').trim();
    return content.length <= MAX_CONTEXT_CHARS ? content : `${content.slice(0, MAX_CONTEXT_CHARS)}\n...(truncated)`;
  } catch {
    return '';
  }
}

function formatGlossaryMapForPrompt(
  glossary: Record<string, string>,
  options?: { activeText?: string; activeSpeakers?: Iterable<string> }
): string {
  const entries = Object.entries(glossary).filter(([k, v]) => k.trim() && v.trim());
  if (!entries.length) return '';
  const format = (list: Array<[string, string]>) =>
    list.sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k} => ${v}`).join('\n');
  const full = format(entries);
  if (full.length <= MAX_CONTEXT_CHARS || (!options?.activeText && !options?.activeSpeakers)) return full;
  const speakerSet = new Set<string>();
  for (const s of options?.activeSpeakers ?? []) {
    if (s.trim()) speakerSet.add(s.trim());
  }
  const activeText = options?.activeText || '';
  const matched = entries.filter(([k]) => speakerSet.has(k) || (activeText && activeText.includes(k)));
  return matched.length ? format(matched) : '';
}

function loadSafeLocalization(
  cwd: string,
  glossaryOverride?: string,
  homeDirOverride?: string | null
): { profile: LocalizationProfile; memory: ProjectMemory } {
  const homeDir = homeDirOverride ?? resolveHomeDir();
  const profile: LocalizationProfile = loadProfile(cwd).profile ?? {
    narrativePov: 'third',
    playerAddress: '',
    mixedRules: '',
    sourceLang: 'ja',
    targetLang: 'zh',
    maxLenRatio: 0,
    maxLenAbs: 0,
    requireGlossary: false,
    residueCheck: true,
    glossaryFile: '',
    personaFile: '',
  };
  let memory: ProjectMemory = { glossary: {}, persona: {}, lessons: [], personaErrors: [] };
  try {
    memory = loadProfileMemory(cwd, homeDir, profile);
  } catch {
    // Keep empty memory when optional glossary/persona files are unreadable
  }
  if (glossaryOverride?.trim()) {
    try {
      const parsed = asObj(JSON.parse(glossaryOverride));
      if (parsed) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && k.trim() && v.trim()) memory.glossary[k.trim()] = v.trim();
        }
      }
    } catch {
      // Non-JSON override is still injected via prompt text when escalating
    }
  }
  return { profile, memory };
}

function loadLocalizationContext(
  cwd: string,
  glossaryOverride?: string,
  personaOverride?: string,
  homeDirOverride?: string | null
): LocalizationContext {
  const safe = loadSafeLocalization(cwd, glossaryOverride, homeDirOverride);
  const loadedProfile = loadProfile(cwd).profile;
  const parsed = loadedProfile
    ? {
        source_lang: loadedProfile.sourceLang,
        target_lang: loadedProfile.targetLang,
        narrative_pov: loadedProfile.narrativePov,
        player_address: loadedProfile.playerAddress,
        mixed_rules: loadedProfile.mixedRules,
        glossary_file: loadedProfile.glossaryFile,
        persona_file: loadedProfile.personaFile,
      }
    : (() => {
        const tomlPath = path.join(cwd, 'papercup.toml');
        if (fs.existsSync(tomlPath) && !fs.lstatSync(tomlPath).isSymbolicLink()) {
          try {
            return parseLocalizationToml(fs.readFileSync(tomlPath, 'utf8'));
          } catch {
            return {} as Record<string, string>;
          }
        }
        return {} as Record<string, string>;
      })();

  const rulePairs = [
    parsed.source_lang && parsed.target_lang ? `language=${parsed.source_lang}->${parsed.target_lang}` : '',
    parsed.narrative_pov ? `narrative_pov=${parsed.narrative_pov}` : '',
    parsed.player_address ? `player_address=${parsed.player_address}` : '',
    parsed.mixed_rules ? `mixed_rules=${parsed.mixed_rules}` : '',
  ].filter(Boolean);

  const characters = safe.memory.characters ?? [];
  const glossaryText =
    glossaryOverride !== undefined
      ? glossaryOverride.trim()
      : formatGlossaryMapForPrompt(safe.memory.glossary) || readBoundedContextFile(cwd, parsed.glossary_file);
  const personaText =
    personaOverride !== undefined
      ? personaOverride.trim()
      : readBoundedContextFile(cwd, parsed.persona_file) ||
        (Object.keys(safe.memory.persona).length > 0
          ? JSON.stringify(safe.memory.persona, null, 2).slice(0, MAX_CONTEXT_CHARS)
          : '');

  return {
    rulesText: rulePairs.join('; '),
    glossaryText,
    personaText,
    characterRosterText: formatCharacterRosterForPrompt(characters),
    characters,
    glossaryMap: safe.memory.glossary,
  };
}

function buildCompactBatchInputJsonl(rows: Array<Record<string, any>>): string {
  return rows
    .map((row) =>
      JSON.stringify({
        id: rowIdOf(row),
        ...(row.speaker ? { speaker: row.speaker } : {}),
        ...(row.scene ? { scene: row.scene } : {}),
        source: row.source ?? '',
      })
    )
    .join('\n');
}

function selectTargetBatches(
  allBatches: BatchManifestEntry[],
  progressBatches: Record<string, any>,
  cwd: string,
  params: TranslateBatchesParams
): { targeted: BatchManifestEntry[]; skipped: number } {
  const trackFilter = params.track?.trim();
  const explicitSet = params.batchIds?.length ? new Set(params.batchIds.map((b) => b.trim()).filter(Boolean)) : null;
  const wsPaths = resolveWorkspacePaths(cwd);

  let startIdx = 0;
  let endIdx = allBatches.length - 1;
  if (params.startBatch?.trim()) {
    startIdx = allBatches.findIndex((b) => b.batch_id === params.startBatch!.trim());
    if (startIdx < 0) throw new Error(`startBatch '${params.startBatch}' not found in ${WORKSPACE_BATCHES_MANIFEST_REL}.`);
  }
  if (params.endBatch?.trim()) {
    endIdx = allBatches.findIndex((b) => b.batch_id === params.endBatch!.trim());
    if (endIdx < 0) throw new Error(`endBatch '${params.endBatch}' not found in ${WORKSPACE_BATCHES_MANIFEST_REL}.`);
  }
  if (endIdx < startIdx) {
    throw new Error(`Invalid batch range: endBatch '${params.endBatch}' appears before startBatch '${params.startBatch}'.`);
  }

  const targeted: BatchManifestEntry[] = [];
  let skipped = 0;
  for (let i = startIdx; i <= endIdx; i++) {
    const entry = allBatches[i];
    if (explicitSet && !explicitSet.has(entry.batch_id)) continue;
    if (trackFilter && entry.track !== trackFilter) continue;
    if (!params.force) {
      const status = String(progressBatches[entry.batch_id]?.status || '');
      if (
        fs.existsSync(wsPaths.batchOutFile(entry.batch_id)) &&
        (status === 'saved_pending_qa' || status === 'qa_passed' || (!params.includeFailed && status === 'qa_failed'))
      ) {
        skipped++;
        continue;
      }
    }
    targeted.push(entry);
  }

  if (explicitSet) {
    const knownIds = new Set(allBatches.map((b) => b.batch_id));
    for (const wanted of explicitSet) {
      if (!knownIds.has(wanted)) {
        throw new Error(`Requested batchId '${wanted}' does not exist in ${WORKSPACE_BATCHES_MANIFEST_REL}.`);
      }
    }
  }
  return { targeted, skipped };
}

function buildTranslatorPrompt(
  entry: BatchManifestEntry,
  compactJsonl: string,
  loc: LocalizationContext,
  includeFullPreamble: boolean,
  tailPairs: Array<{ speaker?: string; source: string; target: string }>,
  contextSummary?: string,
  retryError?: string,
  sourceRows?: Array<Record<string, any>>
): string {
  const parts: string[] = [];
  const activeSpeakers = sourceRows?.map((r) => String(r.speaker ?? '').trim()).filter(Boolean);
  const activeText = sourceRows ? sourceRows.map((r) => String(r.source ?? '')).join('\n') : compactJsonl;
  const batchRosterText = loc.characters.length
    ? formatCharacterRosterForPrompt(loc.characters, { activeSpeakers, activeText })
    : loc.characterRosterText;
  const isLargeGlossary = loc.glossaryText.length > MAX_CONTEXT_CHARS && Object.keys(loc.glossaryMap).length > 0;
  const batchGlossaryText = isLargeGlossary
    ? formatGlossaryMapForPrompt(loc.glossaryMap, { activeSpeakers, activeText })
    : loc.glossaryText;

  if (includeFullPreamble) {
    parts.push(
      xmlBlock('localization_rules', loc.rulesText),
      xmlBlock('character_roster', batchRosterText),
      xmlBlock('glossary', batchGlossaryText),
      xmlBlock('persona', loc.personaText),
      xmlBlock('context', contextSummary)
    );
  } else {
    if (loc.characters.length > 80) parts.push(xmlBlock('character_roster', batchRosterText));
    if (isLargeGlossary) parts.push(xmlBlock('glossary', batchGlossaryText));
  }
  if (tailPairs.length > 0) {
    parts.push(
      xmlBlock(
        'adjacent_context',
        tailPairs.map((p) => `${p.speaker ? `[${p.speaker}] ` : ''}${p.source} => ${p.target}`).join('\n')
      )
    );
  }
  if (retryError) {
    parts.push(
      xmlBlock(
        'retry_notice',
        `Previous output failed validation: ${retryError}\nReturn STRICT JSONL only, one {"id":...,"target":...} object per line in the exact same ID count and order, no empty targets, no raw newlines inside strings.`
      )
    );
  }
  parts.push(
    `Translate batch ${entry.batch_id} (track=${entry.track}, rows=${entry.rows}). Output ONLY JSONL lines with "id" and "target":\n<batch id="${entry.batch_id}" track="${entry.track}" rows="${entry.rows}">\n${compactJsonl}\n</batch>`
  );
  return parts.filter(Boolean).join('\n\n');
}

function parseCloudRepairMap(rawText: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of stripJsonlFences(rawText).split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t);
      if (obj && typeof obj === 'object' && obj.id !== undefined && typeof obj.target === 'string') {
        const tgt = obj.target.replace(/\s*[\r\n]+\s*/g, ' ').trim();
        if (tgt) map.set(String(obj.id), tgt);
      }
    } catch {
      // Ignore unparseable line in partial repair output
    }
  }
  return map;
}

function buildRowEscalationPrompt(
  entry: BatchManifestEntry,
  units: TranslationUnit[],
  failedUnits: TranslationUnit[],
  loc: LocalizationContext,
  contextSummary?: string
): string {
  const failedSet = new Set(failedUnits.map((u) => u.id));
  const contextRows: string[] = [];
  for (let i = 0; i < units.length; i++) {
    if (!failedSet.has(units[i].id)) continue;
    for (const neighborIdx of [i - 2, i - 1, i + 1, i + 2]) {
      const nb = units[neighborIdx];
      if (!nb || failedSet.has(nb.id) || !nb.finalTarget?.trim()) continue;
      contextRows.push(`${nb.speaker ? `[${nb.speaker}] ` : ''}${nb.originalSource} => ${nb.finalTarget}`);
    }
  }
  const uniqueContextRows = Array.from(new Set(contextRows)).slice(0, 12);
  const compactFailedJsonl = failedUnits
    .map((u) =>
      JSON.stringify({
        id: u.id,
        ...(u.speaker ? { speaker: u.speaker } : {}),
        ...(u.scene ? { scene: u.scene } : {}),
        source: u.originalSource,
        previous_target: u.finalTarget || '',
        qa_errors: (u.qaFindings || []).map((f) => `[${f.rule}] ${f.message}`),
      })
    )
    .join('\n');

  const escRoster = loc.characters.length
    ? formatCharacterRosterForPrompt(loc.characters, {
        activeSpeakers: failedUnits.map((u) => u.speaker).filter(Boolean),
        activeText: failedUnits.map((u) => u.originalSource).join('\n'),
      })
    : loc.characterRosterText;

  return [
    xmlBlock('localization_rules', loc.rulesText),
    xmlBlock('character_roster', escRoster),
    xmlBlock('glossary', loc.glossaryText),
    xmlBlock('persona', loc.personaText),
    xmlBlock('context', contextSummary),
    xmlBlock('adjacent_context', uniqueContextRows.join('\n')),
    `Repair ONLY the ${failedUnits.length} failed lines from batch ${entry.batch_id} (track=${entry.track}). Preserve all control tags and glossary terms verbatim. Output ONLY JSONL lines with "id" and "target":\n<batch id="${entry.batch_id}" track="${entry.track}" rows="${failedUnits.length}">\n${compactFailedJsonl}\n</batch>`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

function batchCostValue(entry: BatchManifestEntry): number {
  const withMargin = Number(entry.estimated_tokens_with_margin);
  if (Number.isFinite(withMargin) && withMargin > 0) return withMargin;
  const raw = Number(entry.estimated_source_tokens);
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

// ---------------------------------------------------------------------------
// Pipeline 1: runTranslateBatches (local_mt + cloud_subagent)
// ---------------------------------------------------------------------------

export async function runTranslateBatches(
  deps: BatchOrchestratorDeps,
  params: TranslateBatchesParams = {}
): Promise<TranslateBatchesSummary> {
  const startedAt = Date.now();
  const { cwd, subagentManager } = deps;
  const wsPaths = resolveWorkspacePaths(cwd);

  const manifest = readJsonFileSafe<{ batches?: BatchManifestEntry[] }>(wsPaths.batchesManifestFile);
  if (!manifest?.batches?.length) {
    throw new Error(`${WORKSPACE_BATCHES_MANIFEST_REL} missing or empty. Run vn_plan with generateBatches=true first.`);
  }

  const gate = checkCharacterConfirmationGate(cwd, { allowUnconfirmedCharacters: params.allowUnconfirmedCharacters });
  if (!gate.allowed) {
    throw new Error(gate.reason || '翻译前角色译名尚未确认锁定，请先发送并提交角色译名确认表单。');
  }

  const preSmokeGate = checkPreTranslateSmokeGate(cwd, {
    homeDir: resolveHomeDir(),
    allowSkipPreTranslateSmoke: params.allowSkipPreTranslateSmoke,
  });
  if (!preSmokeGate.allowed) {
    throw new Error(
      preSmokeGate.reason ||
        '自定义技能在全量批译前必须先通过批译前探针冒烟测试（vn_smoke_live 或 vn_smoke_test(preTranslateProbe=true)）。'
    );
  }

  const planConfig = readJsonFileSafe<{ config?: Record<string, any> }>(wsPaths.planFile)?.config ?? {};
  const progressBatches = readJsonFileSafe<{ batches?: Record<string, any> }>(wsPaths.progressFile)?.batches ?? {};

  const effectiveTranslatorConfig = mergeTranslatorConfig(
    deps.translatorConfig ?? DEFAULT_LOCAL_TRANSLATOR_CONFIG,
    loadWorkspaceTranslatorOverride(cwd),
    {
      ...(params.mode !== undefined ? { mode: params.mode } : {}),
      ...(params.escalateFailedRows !== undefined ? { escalateFailedRows: params.escalateFailedRows } : {}),
      ...(params.packetLines !== undefined ? { packetLines: params.packetLines } : {}),
      ...(params.preset !== undefined ? { preset: params.preset } : {}),
    }
  );
  const activeMode: TranslatorMode = effectiveTranslatorConfig.mode;
  const sessionMaxSourceTokens = Math.max(
    100,
    Math.floor(params.sessionMaxSourceTokens ?? Number(planConfig.session_max_source_tokens || 24000))
  );
  const concurrency =
    activeMode === 'local_mt'
      ? Math.max(1, Math.min(MAX_LOCAL_CONCURRENCY, Math.floor(params.concurrency ?? effectiveTranslatorConfig.concurrency)))
      : resolveCloudConcurrency(planConfig, params.concurrency);
  const checkpointInterval = params.checkpointInterval === undefined ? 10 : Math.max(0, Math.floor(params.checkpointInterval));

  const { targeted, skipped } = selectTargetBatches(manifest.batches, progressBatches, cwd, params);

  if (activeMode === 'cloud_subagent') {
    for (const batch of targeted) {
      const cost = Math.max(1, Number(batch.estimated_tokens_with_margin || batch.estimated_source_tokens || 1));
      if (cost > sessionMaxSourceTokens) {
        throw new Error(
          `Batch ${batch.batch_id} requires ${cost} estimated tokens (with margin), exceeding sessionMaxSourceTokens (${sessionMaxSourceTokens}). Run vn_plan to split smaller batches or raise sessionMaxSourceTokens.`
        );
      }
    }
  }

  const usage = createEmptySubagentUsage();
  const cloudUsage = createEmptySubagentUsage();
  const localUsage: SubagentUsageStats & { estimated?: boolean } = createEmptySubagentUsage();
  const subagentModelsCfg = resolveEffectiveSubagentModelsConfig(deps);
  const translatorModel = resolveConfiguredRoleModel(deps, 'translator', subagentModelsCfg.roles.translator.model, deps.model);
  const translatorThinkingOverride = resolveRoleThinkingOverride(subagentModelsCfg, 'translator');
  const modelKey = translatorModel?.provider && translatorModel?.id ? `${translatorModel.provider}/${translatorModel.id}` : '';
  const translatorModelLabel = activeMode === 'local_mt' ? effectiveTranslatorConfig.model || '' : modelKey || undefined;
  const summaryRouteStats = { tmCache: 0, localMt: 0, cloudEscalated: 0, cloudSubagent: 0, qaFailed: 0 };
  const totalTargeted = targeted.length;

  if (totalTargeted === 0) {
    return {
      ok: true,
      mode: activeMode,
      ...(translatorModelLabel ? { translatorModel: translatorModelLabel } : {}),
      totalTargeted: 0,
      succeeded: 0,
      failed: 0,
      skipped,
      sessionsOpened: 0,
      sessionRotations: 0,
      sessionMaxSourceTokens,
      concurrency,
      totalSourceTokens: 0,
      durationMs: Date.now() - startedAt,
      usage,
      cloudUsage,
      localUsage,
      routeStats: summaryRouteStats,
      succeededBatchIds: [],
      failedBatches: [],
    };
  }

  if (activeMode === 'local_mt') {
    if (!effectiveTranslatorConfig.baseUrl) {
      throw new LocalTranslatorEndpointError('本地翻译模式已启用，但未配置本地模型端点 URL（baseUrl）。');
    }
    if (!effectiveTranslatorConfig.model) {
      throw new LocalTranslatorEndpointError('本地翻译模式已启用，但未选择本地翻译模型名称（model）。');
    }
    await deps.ensureLocalEndpointReady?.(effectiveTranslatorConfig);
  }

  const loc = loadLocalizationContext(cwd, params.glossary, params.personaSummary);
  let nextIndex = 0;
  let sessionsOpened = 0;
  let sessionRotations = 0;
  let totalSourceTokens = 0;
  const succeededBatchIds: string[] = [];
  const failedBatches: Array<{ batchId: string; error: string; errorKind?: SubagentInterruptKind }> = [];
  const subagentTaskIds: string[] = [];
  let checkpointCommit: string | undefined;
  let checkpointWarning: string | undefined;
  let escalationWarning: string | undefined;
  let cloudEscalationDisabled = false;
  let lastCheckpointAtCount = 0;
  let gitLock = Promise.resolve();
  const poolTracker = createPoolInterruptTracker(deps.signal);
  const tracking: SubagentCallTracking = { usage, secondaryUsage: cloudUsage, taskIds: subagentTaskIds };

  const maybeCreateCheckpoint = async (stageLabel: string) => {
    gitLock = gitLock.then(async () => {
      try {
        const cpRes = await runVnCheckpoint(cwd, { action: 'save', stage: 'batch', summary: stageLabel });
        if (cpRes.commit) checkpointCommit = String(cpRes.commit);
        deps.onBatchProgress?.({
          type: 'checkpoint',
          commit: checkpointCommit,
          summary: stageLabel,
          timestamp: new Date().toISOString(),
        });
      } catch (err: any) {
        checkpointWarning = String(err?.message || err);
      }
    });
    await gitLock;
  };

  const recordBatchCheckinProgress = async (batchId: string) => {
    deps.onBatchProgress?.({
      type: 'checkin',
      batchId,
      completed: succeededBatchIds.length,
      total: totalTargeted,
      status: 'saved_pending_qa',
      timestamp: new Date().toISOString(),
    });
    if (checkpointInterval > 0 && succeededBatchIds.length - lastCheckpointAtCount >= checkpointInterval) {
      lastCheckpointAtCount = succeededBatchIds.length;
      await maybeCreateCheckpoint(`saved ${succeededBatchIds.length}/${totalTargeted} batches`);
    }
  };

  const claimNextBatch = (): BatchManifestEntry | null => {
    if (deps.signal?.aborted) {
      poolTracker.trigger('aborted', 'Batch translation aborted.');
      return null;
    }
    if (poolTracker.isAborted()) return null;
    const idx = nextIndex++;
    return idx < targeted.length ? targeted[idx] : null;
  };

  const laneCount = Math.min(concurrency, totalTargeted);

  if (activeMode === 'local_mt') {
    const safeLoc = loadSafeLocalization(cwd, params.glossary);
    const manifestEngine = String(readManifest(cwd)?.engine || '');
    const controlPattern = resolveWorkspaceControlPattern(cwd, resolveHomeDir(), manifestEngine || undefined) || '';
    const tmCache = effectiveTranslatorConfig.useTmCache ? new TranslationMemoryCache() : null;
    tmCache?.seedFromWorkspaceOutDir(cwd, safeLoc.profile, safeLoc.memory.glossary, controlPattern);

    const escalateUnits = async (
      entry: BatchManifestEntry,
      units: TranslationUnit[],
      failedUnits: TranslationUnit[]
    ): Promise<void> => {
      if (cloudEscalationDisabled || failedUnits.length === 0 || poolTracker.isAborted()) return;
      if (!translatorModel && !deps.modelRuntime) {
        escalationWarning ||= '未配置云端主模型，无法执行失败行云端升舱修复（已保留本地译文）。';
        return;
      }
      try {
        const res = await runTrackedSubagentWithThinkingGuard(deps, tracking, {
          role: 'translator',
          prompt: buildRowEscalationPrompt(entry, units, failedUnits, loc, params.contextSummary),
          model: translatorModel,
          thinkingLevel: translatorThinkingOverride,
          signal: poolTracker.signal,
          usageKind: 'subagent:cloud_escalation',
        });
        const repairMap = parseCloudRepairMap(res.text);
        for (const failedUnit of failedUnits) {
          const repaired = repairMap.get(failedUnit.id);
          if (!repaired) continue;
          const rep = qaReport(failedUnit.originalSource, repaired, safeLoc.profile, safeLoc.memory.glossary, { controlPattern });
          failedUnit.route = 'cloud_escalated';
          failedUnit.finalTarget = repaired;
          failedUnit.qaOk = !rep.blocked;
          failedUnit.qaFindings = rep.findings;
        }
      } catch (err: any) {
        const cls = classifyTrackedError(err, deps, poolTracker.isAborted());
        if (deps.signal?.aborted) {
          poolTracker.trigger('aborted', cls.safeErr || 'Batch translation aborted.');
          return;
        }
        if (poolTracker.isAborted()) return;
        if (cls.fatalForPool) cloudEscalationDisabled = true;
        escalationWarning = `云端升舱修复不可用（${cls.safeErr}），已降级保留本地译文。`;
      }
    };

    const runLocalLane = async () => {
      const localClient = new LocalTranslatorClient(effectiveTranslatorConfig, deps.localFetch, deps.onLocalUsage);
      let tailContext: TranslationContextPair[] = [];

      while (true) {
        const entry = claimNextBatch();
        if (!entry) break;
        const absBatchFile = resolveInsideWorkspace(cwd, entry.file);
        if (!absBatchFile || !fs.existsSync(absBatchFile)) {
          failedBatches.push({ batchId: entry.batch_id, error: `Missing batch source file: ${entry.file}` });
          continue;
        }

        const sourceRows = readJsonlRecords(absBatchFile);
        const track: 'scenario' | 'ui' = entry.track === 'ui' ? 'ui' : 'scenario';
        const units = buildTranslationUnits(sourceRows, track, {
          profile: safeLoc.profile,
          glossary: safeLoc.memory.glossary,
          controlPattern,
          tmCache,
        });

        const pendingIndices: number[] = [];
        const pendingUnits: TranslationUnit[] = [];
        const deferredDupIndices: number[] = [];
        const seenBatchTmKeys = new Set<string>();
        for (let i = 0; i < units.length; i++) {
          if (units[i].route !== 'pending') continue;
          const tmKey = tmCache ? tmCache.getKey(units[i]) : null;
          if (tmKey && seenBatchTmKeys.has(tmKey)) {
            deferredDupIndices.push(i);
            continue;
          }
          if (tmKey) seenBatchTmKeys.add(tmKey);
          pendingIndices.push(i);
          pendingUnits.push(units[i]);
        }

        const processLocalGroup = async (
          targetIndices: number[],
          targetUnits: TranslationUnit[]
        ): Promise<'ok' | 'continue' | 'break'> => {
          if (targetUnits.length === 0) return 'ok';
          const packets = partitionIntoPackets(
            targetUnits,
            entry.batch_id,
            track,
            effectiveTranslatorConfig.packetLines,
            {
              profile: safeLoc.profile,
              glossary: safeLoc.memory.glossary,
              persona: safeLoc.memory.persona,
              characters: safeLoc.memory.characters,
              controlPattern,
              initialPrevContext: tailContext,
            }
          );

          let unitCursor = 0;
          const batchSlidingPairs: TranslationContextPair[] = [...tailContext];
          for (const packet of packets) {
            if (poolTracker.isAborted()) {
              failedBatches.push({
                batchId: entry.batch_id,
                error: poolTracker.getInterrupt()?.reason || 'Batch translation aborted.',
              });
              return poolTracker.getInterrupt() ? 'break' : 'continue';
            }
            packet.context.prevContext =
              effectiveTranslatorConfig.contextWindow > 0
                ? batchSlidingPairs.slice(-effectiveTranslatorConfig.contextWindow)
                : [];
            try {
              const localRes = await localClient.translatePacketWithBinarySplit(packet, poolTracker.signal);
              addUsage(usage, { ...localRes.usage, cacheRead: 0, cacheWrite: 0 });
              addUsage(localUsage, { ...localRes.usage, cacheRead: 0, cacheWrite: 0 });
              if (localRes.usage.estimated) localUsage.estimated = true;

              for (let k = 0; k < packet.units.length; k++) {
                const origIdx = targetIndices[unitCursor++];
                const rawTarget = localRes.targets[k] ?? '';
                const updated = reassembleUnit(units[origIdx], rawTarget, safeLoc.profile, safeLoc.memory.glossary, { controlPattern });
                units[origIdx] = updated;
                if (updated.qaOk && updated.finalTarget?.trim()) {
                  batchSlidingPairs.push({
                    ...(updated.speaker ? { speaker: updated.speaker } : {}),
                    source: updated.cleanSource,
                    target: cleanLocalModelOutput(rawTarget, updated) || updated.finalTarget,
                  });
                }
              }
            } catch (err: any) {
              const safeErr = redactSecrets(String(err?.message || err), [
                effectiveTranslatorConfig.apiKey,
                ...(deps.getKnownSecrets?.() ?? []),
              ]);
              if (deps.signal?.aborted) poolTracker.trigger('aborted', safeErr || 'Batch translation aborted.');
              else if (err instanceof LocalTranslatorEndpointError) poolTracker.trigger('error', safeErr);
              failedBatches.push({ batchId: entry.batch_id, error: safeErr });
              return poolTracker.getInterrupt() ? 'break' : 'continue';
            }
          }

          const failedGroupUnits = targetIndices
            .map((idx) => units[idx])
            .filter((u) => u.route === 'local_mt' && u.qaOk === false);
          if (effectiveTranslatorConfig.escalateFailedRows && failedGroupUnits.length > 0) {
            await escalateUnits(entry, units, failedGroupUnits);
            if (deps.signal?.aborted || poolTracker.isAborted()) {
              failedBatches.push({
                batchId: entry.batch_id,
                error: poolTracker.getInterrupt()?.reason || 'Batch translation aborted.',
              });
              return 'break';
            }
          }
          if (tmCache) {
            for (const idx of targetIndices) {
              if (units[idx].route === 'local_mt' || units[idx].route === 'cloud_escalated') {
                tmCache.remember(units[idx]);
              }
            }
          }
          return 'ok';
        };

        const firstOutcome = await processLocalGroup(pendingIndices, pendingUnits);
        if (firstOutcome === 'break') break;
        if (firstOutcome === 'continue') continue;

        if (deferredDupIndices.length > 0) {
          const unresolvedIndices: number[] = [];
          const unresolvedUnits: TranslationUnit[] = [];
          for (const idx of deferredDupIndices) {
            const hit = tmCache?.lookup(units[idx], safeLoc.profile, safeLoc.memory.glossary, controlPattern);
            if (hit) units[idx] = hit;
            else {
              unresolvedIndices.push(idx);
              unresolvedUnits.push(units[idx]);
            }
          }
          const dupOutcome = await processLocalGroup(unresolvedIndices, unresolvedUnits);
          if (dupOutcome === 'break') break;
          if (dupOutcome === 'continue') continue;
        }

        const emptyUnit = units.find((u) => !(u.finalTarget || '').trim());
        if (emptyUnit) {
          failedBatches.push({
            batchId: entry.batch_id,
            error: `本地翻译在行 ${emptyUnit.id} 返回空译文且未能修复，跳过入库。`,
          });
          continue;
        }

        const batchStats: BatchRouteStats = computeBatchRouteStats(units, 'local_mt');
        try {
          checkinVnBatch(cwd, entry.batch_id, {
            entries: units.map((u) => ({ id: u.id, target: u.finalTarget! })),
            model: `local:${effectiveTranslatorConfig.model}`,
            sessionSeq: 0,
            mode: 'local_mt',
            routeStats: batchStats,
          });
          summaryRouteStats.tmCache += batchStats.tm_cache;
          summaryRouteStats.localMt += batchStats.local_mt;
          summaryRouteStats.cloudEscalated += batchStats.cloud_escalated;
          summaryRouteStats.cloudSubagent += batchStats.cloud_subagent;
          summaryRouteStats.qaFailed += batchStats.qa_failed;
          totalSourceTokens += Number(entry.estimated_source_tokens || 0);
          succeededBatchIds.push(entry.batch_id);

          if (effectiveTranslatorConfig.contextWindow > 0) {
            tailContext = units
              .filter((u) => Boolean(u.finalTarget?.trim()))
              .slice(-effectiveTranslatorConfig.contextWindow)
              .map((u) => ({
                ...(u.speaker ? { speaker: u.speaker } : {}),
                source: u.cleanSource,
                target: u.rawLocalTarget
                  ? cleanLocalModelOutput(u.rawLocalTarget, u) || u.finalTarget || ''
                  : u.finalTarget || '',
              }));
          }
          await recordBatchCheckinProgress(entry.batch_id);
        } catch (err: any) {
          failedBatches.push({
            batchId: entry.batch_id,
            error: redactSecrets(String(err?.message || err), deps.getKnownSecrets?.()),
          });
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: laneCount }, () => runLocalLane()));
    } finally {
      poolTracker.cleanup();
    }
  } else {
    const runOneLane = async () => {
      let laneSession: ManagedSubagentSession | null = null;
      let laneUsedTokens = 0;
      let laneSessionSeq = 0;
      let laneFreshSession = true;
      let tailPairs: Array<{ speaker?: string; source: string; target: string }> = [];

      const openRotatedSession = async (): Promise<ManagedSubagentSession> => {
        if (laneSession) {
          laneSession.dispose();
          laneSession = null;
          sessionRotations++;
        }
        sessionsOpened++;
        laneSessionSeq = sessionsOpened;
        laneUsedTokens = 0;
        laneFreshSession = true;
        return subagentManager.createManagedSubagentSession('translator', {
          cwd,
          model: translatorModel,
          modelRuntime: deps.modelRuntime,
          resolveModelById: deps.resolveModelById,
          ...(translatorThinkingOverride ? { thinkingLevel: translatorThinkingOverride } : {}),
          getKnownSecrets: deps.getKnownSecrets,
        });
      };

      try {
        while (true) {
          const entry = claimNextBatch();
          if (!entry) break;
          const absBatchFile = resolveInsideWorkspace(cwd, entry.file);
          if (!absBatchFile || !fs.existsSync(absBatchFile)) {
            failedBatches.push({ batchId: entry.batch_id, error: `Missing batch source file: ${entry.file}` });
            continue;
          }

          const sourceRows = readJsonlRecords(absBatchFile);
          const compactJsonl = buildCompactBatchInputJsonl(sourceRows);
          const batchCost = Math.max(1, Number(batchCostValue(entry)));

          if (!laneSession || (laneUsedTokens > 0 && laneUsedTokens + batchCost > sessionMaxSourceTokens)) {
            laneSession = await openRotatedSession();
          }

          let checkedIn = false;
          let recordedFailure = false;
          let lastError = '';
          let lastErrorKind: SubagentInterruptKind | undefined;
          for (let attempt = 0; attempt < 2; attempt++) {
            if (poolTracker.isAborted()) {
              if (deps.signal?.aborted) poolTracker.trigger('aborted', 'Batch translation aborted.');
              break;
            }
            if (attempt > 0) laneSession = await openRotatedSession();
            const promptText = buildTranslatorPrompt(
              entry,
              compactJsonl,
              loc,
              laneFreshSession,
              tailPairs,
              params.contextSummary,
              attempt > 0 ? lastError : undefined,
              sourceRows
            );
            laneFreshSession = false;

            let runRes;
            try {
              runRes = await laneSession!.prompt(promptText, {
                onDelta: (d) => deps.onDelta?.('translator', d),
                signal: poolTracker.signal,
                sessionId: deps.sessionId,
                parentCallId: deps.parentCallId,
                recordDiagnostics: deps.recordDiagnostics,
                onTaskUpdated: deps.onTaskUpdated,
                usageKind: 'subagent:translator',
              });
              subagentTaskIds.push(runRes.taskId);
              addUsage(usage, runRes.metrics.usage);
              addUsage(cloudUsage, runRes.metrics.usage);
            } catch (err: any) {
              if (err?.taskId) subagentTaskIds.push(String(err.taskId));
              addUsage(usage, err?.metrics?.usage);
              addUsage(cloudUsage, err?.metrics?.usage);
              const cls = classifyTrackedError(err, deps);
              lastError = cls.safeErr;
              lastErrorKind = cls.kind;
              if (deps.signal?.aborted || cls.fatalForPool) {
                const kind: SubagentInterruptKind = deps.signal?.aborted ? 'aborted' : cls.kind;
                const reason = lastError || 'Batch translation interrupted.';
                poolTracker.trigger(kind, reason);
                failedBatches.push({ batchId: entry.batch_id, error: reason, errorKind: kind });
                recordedFailure = true;
                break;
              }
              if (cls.kind === 'content_blocked') break;
              continue;
            }

            try {
              checkinVnBatch(cwd, entry.batch_id, {
                raw: runRes.text,
                model: modelKey,
                sessionSeq: laneSessionSeq,
                mode: 'cloud_subagent',
                routeStats: { tm_cache: 0, local_mt: 0, cloud_escalated: 0, cloud_subagent: sourceRows.length, qa_failed: 0 },
              });
              summaryRouteStats.cloudSubagent += sourceRows.length;
              checkedIn = true;
              laneUsedTokens += batchCost;
              totalSourceTokens += Number(entry.estimated_source_tokens || 0);
              succeededBatchIds.push(entry.batch_id);
              subagentManager.markTaskProgress(cwd, runRes.taskId, `保存批次 ${entry.batch_id}`, wsPaths.batchOutRel(entry.batch_id));

              const outFile = wsPaths.batchOutFile(entry.batch_id);
              if (fs.existsSync(outFile)) {
                tailPairs = readJsonlRecords(outFile)
                  .slice(-TAIL_PAIR_LIMIT)
                  .map((r) => ({
                    ...(r.speaker ? { speaker: String(r.speaker) } : {}),
                    source: String(r.source ?? ''),
                    target: String(r.target ?? ''),
                  }));
              }
              await recordBatchCheckinProgress(entry.batch_id);
              break;
            } catch (err: any) {
              lastError = redactSecrets(String(err?.message || err).trim() || 'checkin validation failed', deps.getKnownSecrets?.());
              const cls = classifySubagentError(lastError, false);
              lastErrorKind = cls.kind;
              if (cls.kind === 'content_blocked') break;
            }
          }

          if (!checkedIn && !recordedFailure) {
            if (poolTracker.isAborted()) {
              const existingInt = poolTracker.getInterrupt();
              const reason = lastError || existingInt?.reason || 'Batch translation aborted.';
              poolTracker.trigger(existingInt?.kind ?? 'aborted', reason);
              failedBatches.push({ batchId: entry.batch_id, error: reason, errorKind: existingInt?.kind ?? 'aborted' });
              break;
            }
            failedBatches.push({
              batchId: entry.batch_id,
              error: lastError || 'Unknown batch checkin error',
              ...(lastErrorKind ? { errorKind: lastErrorKind } : {}),
            });
          }
          if (poolTracker.getInterrupt()) break;
        }
      } finally {
        laneSession?.dispose();
      }
    };

    try {
      await Promise.all(Array.from({ length: laneCount }, () => runOneLane()));
    } finally {
      poolTracker.cleanup();
    }
  }

  if (checkpointInterval > 0 && succeededBatchIds.length > lastCheckpointAtCount) {
    await maybeCreateCheckpoint(`completed run: ${succeededBatchIds.length} batches saved (pending-qa)`);
  }

  const interruptInfo = poolTracker.getInterrupt();
  const interrupted = Boolean(interruptInfo || deps.signal?.aborted);
  const remainingPending = Math.max(0, totalTargeted - succeededBatchIds.length - failedBatches.length);
  const contentBlockedIds =
    activeMode === 'cloud_subagent'
      ? failedBatches.filter((f) => f.errorKind === 'content_blocked').map((f) => f.batchId)
      : [];
  const contentBlockedHint = contentBlockedIds.length
    ? `批次 ${contentBlockedIds.join('、')} 触发了模型/网关内容审查拒答（content_blocked）。若作品属全年龄向或疑似误拒，请精简 contextSummary（移除多余年龄/年级或敏感修饰词）或切换本地翻译模型后仅对失败批次重试，避免同上下文反复重试空耗额度。`
    : undefined;

  return {
    ok: failedBatches.length === 0 && !interrupted && remainingPending === 0,
    mode: activeMode,
    ...(translatorModelLabel ? { translatorModel: translatorModelLabel } : {}),
    totalTargeted,
    succeeded: succeededBatchIds.length,
    failed: failedBatches.length,
    skipped,
    remainingPending,
    sessionsOpened,
    sessionRotations,
    sessionMaxSourceTokens,
    concurrency: laneCount,
    totalSourceTokens,
    durationMs: Date.now() - startedAt,
    usage,
    cloudUsage,
    localUsage,
    routeStats: summaryRouteStats,
    ...(escalationWarning ? { escalationWarning } : {}),
    ...(contentBlockedHint ? { contentBlockedHint } : {}),
    succeededBatchIds,
    failedBatches,
    ...(checkpointCommit ? { checkpointCommit } : {}),
    ...(checkpointWarning ? { checkpointWarning } : {}),
    ...(subagentTaskIds.length > 0 ? { subagentTaskIds } : {}),
    ...(interrupted
      ? {
          interrupted: true,
          interruptKind: interruptInfo?.kind ?? 'aborted',
          interruptReason:
            interruptInfo?.reason ??
            (activeMode === 'local_mt' ? 'Local translation interrupted.' : 'Batch translation interrupted.'),
          resumable: remainingPending > 0 || failedBatches.length > 0,
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Pipeline 2: runBuildPersona (Stage 0 -> Stage 1 -> Stage 2 -> Stage 3)
// ---------------------------------------------------------------------------

function normalizeRoleTierValue(raw: unknown): CharacterRoleTier | undefined {
  if (typeof raw !== 'string') return undefined;
  const low = raw.trim().toLowerCase();
  return low === 'main' || low === 'supporting' || low === 'minor' ? low : undefined;
}

function summarizeChunkText(summary: StoryMapChunkSummary): string {
  if (typeof summary.summary === 'string' && summary.summary.trim()) return summary.summary.trim();
  if (typeof summary.events === 'string' && summary.events.trim()) return summary.events.trim();
  if (Array.isArray(summary.events) && summary.events.length > 0) {
    return summary.events.map((e) => String(e ?? '').trim()).filter(Boolean).join('；');
  }
  return '';
}

const hasUsableChunkSummary = (summary: StoryMapChunkSummary | undefined): boolean =>
  Boolean(summary && summarizeChunkText(summary).length > 0);

function formatSourceRowsJsonl(
  rows: ReadonlyArray<{ id: string; file?: string; line: number; scene: string; speaker: string; source: string }>
): string {
  return rows
    .map((r) =>
      JSON.stringify({
        id: r.id,
        ...(r.file ? { file: r.file } : {}),
        line: r.line,
        ...(r.scene ? { scene: r.scene } : {}),
        ...(r.speaker ? { speaker: r.speaker } : {}),
        source: r.source,
      })
    )
    .join('\n');
}

const normalizeStringArray = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.map((v) => String(v ?? '').trim()).filter(Boolean) : [];

function normalizeChunkSummaryResponse(chunk: StoryMapChunk, rawText: string): StoryMapChunkSummary {
  const parsed = parseStrictJsonObject(rawText);
  if (!parsed) {
    const fallback = rawText.trim();
    return {
      chunkId: chunk.chunkId,
      contentHash: chunk.contentHash,
      file: chunk.file,
      scenes: [...chunk.scenes],
      lineRange: chunk.lineRange,
      summary: fallback,
      events: fallback ? [fallback] : [],
      updatedAt: new Date().toISOString(),
    };
  }

  const eventsList = Array.isArray(parsed.events)
    ? normalizeStringArray(parsed.events)
    : typeof parsed.events === 'string' && parsed.events.trim()
      ? [parsed.events.trim()]
      : normalizeStringArray(parsed.keyEvents);
  const summaryText = pickStr(parsed, 'summary') || eventsList.join('；') || rawText.trim();
  const activeCharacters = Array.from(
    new Set([...normalizeStringArray(parsed.activeCharacters), ...normalizeStringArray(parsed.charactersPresent)])
  );
  const branchOrTwistHints = normalizeStringArray(parsed.branchOrTwistHints);
  const entryState = pickStr(parsed, 'entryState');
  const exitState = pickStr(parsed, 'exitState');
  const branchHint = pickStr(parsed, 'branchHint');

  return {
    chunkId: chunk.chunkId,
    contentHash: chunk.contentHash,
    file: chunk.file,
    scenes: [...chunk.scenes],
    lineRange: chunk.lineRange,
    summary: summaryText,
    ...(eventsList.length > 0 ? { events: eventsList, keyEvents: eventsList } : {}),
    ...(entryState ? { entryState } : {}),
    ...(exitState ? { exitState } : {}),
    ...(activeCharacters.length > 0 ? { activeCharacters, charactersPresent: activeCharacters } : {}),
    ...(parsed.characterMoments !== undefined ? { characterMoments: parsed.characterMoments } : {}),
    ...(parsed.addressingCues !== undefined ? { addressingCues: parsed.addressingCues } : {}),
    ...(parsed.speechCues !== undefined ? { speechCues: parsed.speechCues } : {}),
    ...(branchOrTwistHints.length > 0 ? { branchOrTwistHints } : {}),
    ...(branchHint ? { branchHint } : {}),
    updatedAt: new Date().toISOString(),
  };
}

function buildSkeletonView(summary: StoryMapChunkSummary): Record<string, unknown> {
  const chars = summary.activeCharacters?.length ? summary.activeCharacters : summary.charactersPresent ?? [];
  return {
    id: summary.chunkId,
    file: summary.file,
    ...(summary.scenes?.length ? { scenes: summary.scenes } : {}),
    summary: summarizeChunkText(summary),
    ...(summary.entryState ? { entryState: summary.entryState } : {}),
    ...(summary.exitState ? { exitState: summary.exitState } : {}),
    ...(chars.length > 0 ? { activeCharacters: chars } : {}),
    ...(summary.branchOrTwistHints?.length ? { branchOrTwistHints: summary.branchOrTwistHints } : {}),
    ...(summary.branchHint ? { branchHint: summary.branchHint } : {}),
  };
}

function expandChunkIds(
  rawIds: unknown,
  arcToChunkIds: ReadonlyMap<string, string[]>,
  validChunkIds: ReadonlySet<string>
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string) => {
    const expanded = arcToChunkIds.get(id);
    if (expanded?.length) {
      for (const child of expanded) addId(child);
      return;
    }
    if (!seen.has(id) && (validChunkIds.size === 0 || validChunkIds.has(id))) {
      seen.add(id);
      out.push(id);
    }
  };
  for (const id of normalizeStringArray(rawIds)) addId(id);
  return out;
}

function normalizeStoryTreeResponse(
  rawText: string,
  orderedSummaries: readonly StoryMapChunkSummary[],
  arcToChunkIds: ReadonlyMap<string, string[]>
): NonNullable<StoryTreeFile['tree']> {
  const chunkById = new Map(orderedSummaries.map((s) => [s.chunkId, s]));
  const validChunkIds = new Set(chunkById.keys());

  const parsed = parseStrictJsonObject(rawText);
  const rawBranches: Record<string, any>[] = [];
  let rootBranch = pickStr(parsed, 'rootBranch') || 'common';

  const commonObj = asObj(parsed?.common);
  if (commonObj) {
    rawBranches.push({
      branchId: pickStr(commonObj, 'branchId') || rootBranch,
      name: pickStr(commonObj, 'name') || '共通线',
      parentBranchId: null,
      ...commonObj,
    });
  }
  if (Array.isArray(parsed?.branches)) {
    for (const b of parsed.branches) {
      const obj = asObj(b);
      if (obj) rawBranches.push(obj);
    }
  }

  const branches: StoryTreeBranch[] = [];
  const seenBranchIds = new Set<string>();

  for (let i = 0; i < rawBranches.length; i++) {
    const rb = rawBranches[i];
    const branchId = pickStr(rb, 'branchId', 'id') || (i === 0 ? rootBranch : `branch_${i}`);
    if (seenBranchIds.has(branchId)) continue;
    seenBranchIds.add(branchId);

    const name = pickStr(rb, 'name') || (branchId === rootBranch ? '共通线' : branchId);
    const nodes: StoryTreeNode[] = [];
    const branchChunkIds = new Set<string>(expandChunkIds(rb.chunkIds, arcToChunkIds, validChunkIds));
    const branchFiles = new Set<string>(normalizeStringArray(rb.files));

    if (Array.isArray(rb.nodes)) {
      for (let nIdx = 0; nIdx < rb.nodes.length; nIdx++) {
        const rn = asObj(rb.nodes[nIdx]);
        if (!rn) continue;
        const nodeId = pickStr(rn, 'nodeId', 'id') || `${branchId}_node_${nIdx + 1}`;
        const nChunkIds = expandChunkIds(rn.chunkIds, arcToChunkIds, validChunkIds);
        const nFiles = new Set<string>(normalizeStringArray(rn.files));
        const nScenes = new Set<string>(normalizeStringArray(rn.scenes));
        for (const cid of nChunkIds) {
          branchChunkIds.add(cid);
          const ch = chunkById.get(cid);
          if (ch?.file) {
            nFiles.add(ch.file);
            branchFiles.add(ch.file);
          }
          for (const sc of ch?.scenes ?? []) if (sc) nScenes.add(sc);
        }
        const nSummary =
          pickStr(rn, 'summary') ||
          nChunkIds.map((cid) => (chunkById.get(cid) ? summarizeChunkText(chunkById.get(cid)!) : '')).filter(Boolean).join(' ');
        const title = pickStr(rn, 'title');
        nodes.push({
          nodeId,
          ...(title ? { title } : {}),
          summary: nSummary,
          chunkIds: nChunkIds,
          ...(nFiles.size > 0 ? { files: Array.from(nFiles) } : {}),
          ...(nScenes.size > 0 ? { scenes: Array.from(nScenes) } : {}),
        });
      }
    }

    for (const cid of branchChunkIds) {
      const ch = chunkById.get(cid);
      if (ch?.file) branchFiles.add(ch.file);
    }

    const rawForkChunk = pickStr(rb, 'forkAfterChunkId');
    let forkAfterChunkId: string | null | undefined;
    if (rawForkChunk) {
      const expanded = expandChunkIds([rawForkChunk], arcToChunkIds, validChunkIds);
      forkAfterChunkId = expanded.length > 0 ? expanded[expanded.length - 1] : rawForkChunk;
    } else if (rb.forkAfterChunkId === null) {
      forkAfterChunkId = null;
    }

    const parentBranchId =
      branchId === rootBranch ? null : pickStr(rb, 'parentBranchId') ?? (rb.parentBranchId === null ? null : rootBranch);
    const forkAfterNodeId = pickStr(rb, 'forkAfterNodeId') ?? (rb.forkAfterNodeId === null ? null : undefined);
    const summary = pickStr(rb, 'summary');

    branches.push({
      branchId,
      name,
      parentBranchId,
      ...(forkAfterChunkId !== undefined ? { forkAfterChunkId } : {}),
      ...(forkAfterNodeId !== undefined ? { forkAfterNodeId } : {}),
      ...(summary ? { summary } : {}),
      chunkIds: Array.from(branchChunkIds),
      ...(branchFiles.size > 0 ? { files: Array.from(branchFiles) } : {}),
      ...(nodes.length > 0 ? { nodes } : {}),
    });
  }

  if (branches.length === 0) {
    branches.push({
      branchId: 'common',
      name: '共通线',
      parentBranchId: null,
      chunkIds: orderedSummaries.map((s) => s.chunkId),
      files: Array.from(new Set(orderedSummaries.map((s) => s.file).filter(Boolean))),
      nodes: orderedSummaries.map((s) => ({
        nodeId: s.chunkId,
        summary: summarizeChunkText(s),
        chunkIds: [s.chunkId],
        ...(s.file ? { files: [s.file] } : {}),
        ...(s.scenes?.length ? { scenes: [...s.scenes] } : {}),
      })),
    });
    rootBranch = 'common';
  } else if (!branches.some((b) => b.branchId === rootBranch)) {
    rootBranch = branches[0].branchId;
    branches[0].parentBranchId = null;
  }

  return { rootBranch, branches };
}

function extractRawPersonaPayload(rawText: string): Record<string, unknown> {
  const parsed = parseStrictJsonObject(rawText);
  if (!parsed) return {};
  return asObj(parsed.personas) ?? asObj(parsed.persona) ?? asObj(parsed.characters) ?? parsed;
}

function mergeBranchPersonaDelta(
  target: Record<string, unknown>,
  branchId: string,
  delta: Record<string, unknown>
): void {
  const tagBranchEntries = (arr: unknown): any[] =>
    Array.isArray(arr)
      ? arr
          .map(asObj)
          .filter((o): o is Record<string, any> => Boolean(o))
          .map((obj) => ({ ...obj, branch: pickStr(obj, 'branch') || branchId }))
      : [];

  for (const [charName, rawVal] of Object.entries(delta)) {
    const key = charName.trim();
    const patch = asObj(rawVal);
    if (!key || !patch) continue;

    const nextStages = tagBranchEntries(patch.stages);
    const nextTwists = tagBranchEntries(patch.twists);
    const baseObj = asObj(target[key]);
    if (!baseObj) {
      target[key] = {
        ...patch,
        ...(nextStages.length > 0 ? { stages: nextStages } : {}),
        ...(nextTwists.length > 0 ? { twists: nextTwists } : {}),
      };
      continue;
    }

    const patchAddr = asObj(patch.addressMap);
    const mergedAddressMap = patchAddr ? { ...(asObj(baseObj.addressMap) ?? {}), ...patchAddr } : baseObj.addressMap;
    const mergedSamples = Array.from(
      new Set([...normalizeStringArray(baseObj.sampleLines), ...normalizeStringArray(patch.sampleLines)])
    ).slice(0, 4);

    target[key] = {
      ...baseObj,
      ...(mergedAddressMap ? { addressMap: mergedAddressMap } : {}),
      ...(mergedSamples.length > 0 ? { sampleLines: mergedSamples } : {}),
      stages: [...(Array.isArray(baseObj.stages) ? baseObj.stages : []), ...nextStages],
      twists: [...(Array.isArray(baseObj.twists) ? baseObj.twists : []), ...nextTwists],
    };
  }
}

export async function runBuildPersona(
  deps: BatchOrchestratorDeps,
  params: BuildPersonaParams = {}
): Promise<BuildPersonaSummary> {
  const startedAt = Date.now();
  const { cwd } = deps;
  const usage = createEmptySubagentUsage();
  const subagentTaskIds: string[] = [];
  const tracking: SubagentCallTracking = { usage, taskIds: subagentTaskIds };

  const wsPaths = resolveWorkspacePaths(cwd);
  // Source-only hard isolation: ONLY read .papercup/data/build/scenario.jsonl (NEVER results/ or work/out/)
  const scenarioBuildFile = wsPaths.buildTrackFile('scenario');
  if (!fs.existsSync(scenarioBuildFile) || isSymlinkPath(scenarioBuildFile)) {
    throw new Error(`Missing source track ${scenarioBuildFile}. Run vn_classify or vn_adapter_run(action="extract") first.`);
  }

  const rawScenarioRows = readJsonlRecords(scenarioBuildFile);
  if (rawScenarioRows.length === 0) {
    throw new Error('Scenario build track (.papercup/data/build/scenario.jsonl) is empty.');
  }

  const qaEnhanceCfg = getQaEnhanceConfigState(cwd, deps.homeDir ?? null).effective;
  const qaFallbackModel = resolveQaEnhanceEffectiveModel(deps, qaEnhanceCfg, { requireEnabled: false });
  const subagentModelsCfg = resolveEffectiveSubagentModelsConfig(deps);
  const storyAnalystModel = resolveConfiguredRoleModel(
    deps,
    'story-analyst',
    subagentModelsCfg.roles['story-analyst'].model,
    qaFallbackModel
  );
  const sceneSummarizerModel = resolveConfiguredRoleModel(
    deps,
    'scene-summarizer',
    subagentModelsCfg.roles['scene-summarizer'].model,
    qaFallbackModel
  );
  const storyAnalystThinkingOverride = resolveRoleThinkingOverride(subagentModelsCfg, 'story-analyst');
  const sceneSummarizerThinkingOverride = resolveRoleThinkingOverride(subagentModelsCfg, 'scene-summarizer');
  const modelLabel = formatModelLabel(storyAnalystModel);

  const maxChunkLines = Math.max(1, Math.min(800, Math.floor(params.maxChunkLines ?? qaEnhanceCfg.maxMapChunkLines)));
  const planConfig = readJsonFileSafe<{ config?: Record<string, any> }>(wsPaths.planFile)?.config;
  const concurrency = resolveCloudConcurrency(planConfig, params.concurrency);

  const chunks = partitionScenarioForStoryMap(rawScenarioRows, {
    maxLines: maxChunkLines,
    ...(params.maxSourceTokens !== undefined ? { maxSourceTokens: params.maxSourceTokens } : {}),
    ...(params.overlapLines !== undefined ? { overlapLines: params.overlapLines } : {}),
  });
  const projectedRows = chunks.flatMap((c) => c.rows);
  const speakerStats = computeSpeakerStats(
    projectedRows.map(({ id, file, line, scene, speaker, source }) => ({ id, file, line, scene, speaker, source }))
  );
  const sortedFiles = Array.from(new Set(chunks.map((c) => c.file).filter(Boolean))).sort(compareNaturalStrings);
  const loc = loadLocalizationContext(cwd, undefined, undefined, deps.homeDir);

  const existingTree = params.force ? null : readStoryTreeFile(cwd);
  const storyTree: StoryTreeFile = existingTree
    ? {
        schema: 1,
        worldPrimer: existingTree.worldPrimer || '',
        ...(existingTree.stage0Digest ? { stage0Digest: existingTree.stage0Digest } : {}),
        initialTiers: { ...(existingTree.initialTiers ?? {}) },
        chunks: { ...(existingTree.chunks ?? {}) },
        ...(existingTree.arcs ? { arcs: [...existingTree.arcs] } : {}),
        ...(existingTree.tree ? { tree: existingTree.tree } : {}),
        updatedAt: existingTree.updatedAt || new Date().toISOString(),
      }
    : { schema: 1, worldPrimer: '', initialTiers: {}, chunks: {}, updatedAt: new Date().toISOString() };

  const runStoryAnalyst = (
    prompt: string,
    opts?: {
      thinkingLevel?: ThinkingLevel;
      maxThinkingChars?: number;
      signal?: AbortSignal;
      retryOnTruncatedJson?: boolean;
    }
  ) => {
    const effectiveThinking = opts?.thinkingLevel ?? storyAnalystThinkingOverride;
    if (opts?.maxThinkingChars !== undefined) {
      return runTrackedSubagent(deps, tracking, {
        role: 'story-analyst',
        prompt,
        model: storyAnalystModel,
        thinkingLevel: effectiveThinking,
        maxThinkingChars: opts.maxThinkingChars,
        signal: opts.signal ?? deps.signal,
        usageKind: 'subagent:story-analyst',
      });
    }
    return runTrackedSubagentWithThinkingGuard(deps, tracking, {
      role: 'story-analyst',
      prompt,
      model: storyAnalystModel,
      thinkingLevel: effectiveThinking,
      signal: opts?.signal ?? deps.signal,
      usageKind: 'subagent:story-analyst',
      ...(opts?.retryOnTruncatedJson
        ? {
            shouldRetryResult: (res) =>
              res.metrics?.stopReason === 'length' && !parseStrictJsonObject(res.text),
          }
        : {}),
    });
  };

  let stage0Cached = false;
  let stage1ReusedChunks = 0;
  let stage1ProcessedChunks = 0;
  let stage1FailedChunks = 0;
  let stage1PendingChunks = chunks.length;
  let stage2Cached: boolean | undefined;
  let stage2HierarchicalFold = false;
  let stage2FoldRounds = 0;
  let stage3MultiPass = false;
  let stage3CharacterCount = 0;

  const buildSummary = (overrides: Partial<BuildPersonaSummary> = {}): BuildPersonaSummary => ({
    ok: false,
    storyTreePath: WORKSPACE_STORY_TREE_REL,
    personaPath: WORKSPACE_PERSONA_REL,
    totalSourceRows: projectedRows.length,
    totalChunks: chunks.length,
    stage0Cached,
    stage1ReusedChunks,
    stage1ProcessedChunks,
    stage1FailedChunks,
    stage1PendingChunks,
    ...(stage2Cached !== undefined ? { stage2Cached } : {}),
    stage2HierarchicalFold,
    stage2FoldRounds,
    stage2BranchCount: storyTree.tree?.branches?.length ?? 0,
    stage3CharacterCount,
    stage3MultiPass,
    ...(modelLabel ? { model: modelLabel } : {}),
    durationMs: Date.now() - startedAt,
    usage,
    ...(subagentTaskIds.length > 0 ? { subagentTaskIds } : {}),
    ...overrides,
  });

  const makeErrorEarlyReturn = (err: any, label: string): BuildPersonaSummary => {
    const cls = classifyTrackedError(err, deps);
    return buildSummary({
      interrupted: true,
      interruptKind: deps.signal?.aborted ? 'aborted' : cls.kind,
      interruptReason: `${label}: ${cls.safeErr}`,
      resumable: true,
    });
  };

  const formatSpeakerStatsJson = (limit: number) =>
    JSON.stringify(
      speakerStats.slice(0, limit).map((s) => ({
        speaker: s.speaker,
        lineCount: s.lineCount,
        fileCount: s.fileCount,
        samples: s.sampleOpeningLines,
      })),
      null,
      2
    );

  // Stage 0: World Primer & initial character tier hints
  const openingRows = projectedRows.slice(0, 200);
  const stage0Digest = sha256Text(
    JSON.stringify({
      opening: openingRows,
      files: sortedFiles,
      roster: loc.characterRosterText,
      glossary: loc.glossaryText,
      speakers: speakerStats.slice(0, 40).map((s) => [s.speaker, s.lineCount, s.fileCount]),
    })
  );

  if (!params.force && storyTree.worldPrimer.trim() && storyTree.stage0Digest === stage0Digest) {
    stage0Cached = true;
  } else {
    if (deps.signal?.aborted) {
      return buildSummary({
        interrupted: true,
        interruptKind: 'aborted',
        interruptReason: 'Build persona aborted before Stage 0.',
        resumable: true,
      });
    }
    const stage0Prompt = [
      'TASK: STAGE_0_WORLD_PRIMER',
      xmlBlock('character_roster', loc.characterRosterText),
      xmlBlock('glossary', loc.glossaryText),
      `<script_files count="${sortedFiles.length}">\n${sortedFiles.slice(0, 200).join('\n')}\n</script_files>`,
      xmlBlock('speaker_stats', formatSpeakerStatsJson(50)),
      `<opening_source_lines count="${openingRows.length}">\n${formatSourceRowsJsonl(openingRows)}\n</opening_source_lines>`,
      'Produce STRICT JSON ONLY: {"worldPrimer": "150-350 Chinese chars summarizing world setting, premise, protagonist role, and key factions/locations", "initialTiers": {"<characterName>": "main" | "supporting" | "minor"}}.',
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const res = await runStoryAnalyst(stage0Prompt, { retryOnTruncatedJson: true });
      const parsed = parseStrictJsonObject(res.text);
      const rawTiers = asObj(parsed?.initialTiers) ?? asObj(parsed?.initial_tiers) ?? {};
      const tiers: Record<string, CharacterRoleTier> = {};
      for (const [k, v] of Object.entries(rawTiers)) {
        const tier = normalizeRoleTierValue(v);
        if (k.trim() && tier) tiers[k.trim()] = tier;
      }
      storyTree.worldPrimer = pickStr(parsed, 'worldPrimer', 'world_primer') || res.text.trim();
      storyTree.initialTiers = tiers;
      storyTree.stage0Digest = stage0Digest;
      storyTree.updatedAt = new Date().toISOString();
      writeStoryTreeFile(cwd, storyTree);
    } catch (err: any) {
      return makeErrorEarlyReturn(err, 'Stage 0 failed');
    }
  }

  // Stage 1: Concurrent scene-summarizer pool with fixed prefix & resume cache
  const tierLines = Object.entries(storyTree.initialTiers).map(([name, tier]) => `${name}: ${tier}`).join('\n');
  const fixedStage1Prefix = [
    xmlBlock('world_primer', storyTree.worldPrimer, '(empty)'),
    xmlBlock('initial_character_tiers', tierLines),
    xmlBlock('character_roster', loc.characterRosterText),
    xmlBlock('glossary', loc.glossaryText),
  ]
    .filter(Boolean)
    .join('\n\n');

  const validChunkIds = new Set(chunks.map((c) => c.chunkId));
  let prunedOldChunks = false;
  for (const key of Object.keys(storyTree.chunks)) {
    if (!validChunkIds.has(key)) {
      delete storyTree.chunks[key];
      prunedOldChunks = true;
    }
  }

  const todoChunks: StoryMapChunk[] = [];
  for (const chunk of chunks) {
    const cached = storyTree.chunks[chunk.chunkId];
    if (!params.force && cached && cached.contentHash === chunk.contentHash && hasUsableChunkSummary(cached)) {
      stage1ReusedChunks++;
    } else {
      if (cached) {
        delete storyTree.chunks[chunk.chunkId];
        prunedOldChunks = true;
      }
      todoChunks.push(chunk);
    }
  }

  let treeWriteLock = Promise.resolve();
  const enqueuePersistTree = () => {
    storyTree.updatedAt = new Date().toISOString();
    const snapshot: StoryTreeFile = { ...storyTree, chunks: { ...storyTree.chunks }, initialTiers: { ...storyTree.initialTiers } };
    treeWriteLock = treeWriteLock.then(() => {
      writeStoryTreeFile(cwd, snapshot);
    });
    return treeWriteLock;
  };
  if (prunedOldChunks) void enqueuePersistTree();

  const stage1Tracker = await (async () => {
    try {
      return await runConcurrentItems(
        todoChunks,
        concurrency,
        deps.signal,
        'Build persona Stage 1 aborted.',
        async (chunk, _idx, tracker) => {
          const chunkPrompt = [
            fixedStage1Prefix,
            chunk.prevOverlap.length > 0
              ? `<prev_overlap note="context only, do not re-summarize">\n${formatSourceRowsJsonl(chunk.prevOverlap)}\n</prev_overlap>`
              : '',
            `<source_chunk id="${chunk.chunkId}" file="${chunk.file}" scenes="${chunk.scenes.join(',')}" lines="${chunk.lineRange[0]}-${chunk.lineRange[1]}">\n${formatSourceRowsJsonl(chunk.rows)}\n</source_chunk>`,
            'Summarize this read-only source chunk as STRICT JSON ONLY: {"events": [...], "entryState": "...", "exitState": "...", "activeCharacters": [...], "characterMoments": [...], "addressingCues": [...], "speechCues": [...], "branchOrTwistHints": [...]}.',
          ]
            .filter(Boolean)
            .join('\n\n');
          try {
            const res = await runTrackedSubagentWithThinkingGuard(deps, tracking, {
              role: 'scene-summarizer',
              prompt: chunkPrompt,
              model: sceneSummarizerModel,
              thinkingLevel: sceneSummarizerThinkingOverride,
              signal: tracker.signal,
              usageKind: 'subagent:scene-summarizer',
              shouldRetryResult: (r) => r.metrics?.stopReason === 'length' && !parseStrictJsonObject(r.text),
            });
            storyTree.chunks[chunk.chunkId] = normalizeChunkSummaryResponse(chunk, res.text);
            stage1ProcessedChunks++;
            void enqueuePersistTree();
            deps.onBatchProgress?.({
              type: 'build_persona',
              completed: stage1ReusedChunks + stage1ProcessedChunks,
              total: chunks.length,
              status: 'stage1_map',
              summary: `Story map ${stage1ReusedChunks + stage1ProcessedChunks}/${chunks.length}`,
              timestamp: new Date().toISOString(),
            });
          } catch (err: any) {
            const cls = classifyTrackedError(err, deps);
            stage1FailedChunks++;
            if (deps.signal?.aborted || cls.fatalForPool) {
              tracker.trigger(deps.signal?.aborted ? 'aborted' : cls.kind, cls.safeErr || 'Build persona Stage 1 interrupted.');
            }
          }
        }
      );
    } finally {
      await treeWriteLock;
    }
  })();

  stage1PendingChunks = Math.max(0, todoChunks.length - stage1ProcessedChunks);
  const stage1Interrupt = stage1Tracker.getInterrupt();
  if (stage1Interrupt || deps.signal?.aborted || stage1PendingChunks > 0 || stage1FailedChunks > 0) {
    return buildSummary({
      interrupted: Boolean(stage1Interrupt || deps.signal?.aborted),
      ...(stage1Interrupt || deps.signal?.aborted
        ? {
            interruptKind: stage1Interrupt?.kind ?? 'aborted',
            interruptReason: stage1Interrupt?.reason ?? 'Build persona Stage 1 interrupted.',
          }
        : {}),
      resumable: true,
    });
  }

  const orderedSummaries: StoryMapChunkSummary[] = chunks
    .map((c) => storyTree.chunks[c.chunkId])
    .filter((s): s is StoryMapChunkSummary => Boolean(s));

  // Stage 2: Story Tree (direct OR iterative hierarchical Arc Merge folding)
  const foldOpts = {
    ...(params.maxDirectChunks !== undefined ? { maxDirectChunks: params.maxDirectChunks } : {}),
    ...(params.maxSkeletonTokens !== undefined ? { maxSkeletonTokens: params.maxSkeletonTokens } : {}),
  };
  const bucketOpts = {
    ...(params.maxBucketTokens !== undefined ? { maxBucketTokens: params.maxBucketTokens } : {}),
    ...(params.maxBucketItems !== undefined ? { maxBucketItems: params.maxBucketItems } : {}),
  };
  const willFold = needsHierarchicalFold(orderedSummaries, foldOpts);
  const stage2Digest = sha256Text(
    JSON.stringify({ stage0Digest, chunks: orderedSummaries.map((s) => [s.chunkId, s.contentHash]), willFold, foldOpts, bucketOpts })
  );
  const existingTreeCoversAllChunks = (() => {
    if (!storyTree.tree?.branches?.length) return false;
    const covered = new Set<string>();
    for (const b of storyTree.tree.branches) {
      for (const cid of b.chunkIds ?? []) covered.add(cid);
      for (const n of b.nodes ?? []) for (const cid of n.chunkIds ?? []) covered.add(cid);
    }
    return orderedSummaries.every((s) => covered.has(s.chunkId));
  })();
  const legacyTreeCompatible =
    !storyTree.stage2Digest &&
    existingTreeCoversAllChunks &&
    Object.keys(foldOpts).length === 0 &&
    Object.keys(bucketOpts).length === 0 &&
    (!willFold || Boolean(storyTree.arcs?.length));

  stage2Cached = false;
  if (!params.force && storyTree.tree?.branches?.length && (storyTree.stage2Digest === stage2Digest || legacyTreeCompatible)) {
    stage2Cached = true;
    stage2HierarchicalFold = Boolean(storyTree.arcs?.length);
    if (storyTree.stage2Digest !== stage2Digest) {
      storyTree.stage2Digest = stage2Digest;
      storyTree.updatedAt = new Date().toISOString();
      writeStoryTreeFile(cwd, storyTree);
    }
  } else {
    let currentForTree: StoryMapChunkSummary[] = orderedSummaries;
    const arcToChunkIds = new Map<string, string[]>();

    if (needsHierarchicalFold(currentForTree, foldOpts)) {
      stage2HierarchicalFold = true;
      while (needsHierarchicalFold(currentForTree, foldOpts) && stage2FoldRounds < 6) {
        const buckets = bucketSummariesForFold(currentForTree, bucketOpts);
        if (buckets.length === 0 || (stage2FoldRounds > 0 && buckets.length >= currentForTree.length)) break;
        const roundNum = ++stage2FoldRounds;
        const foldedResults: Array<{ arc: StoryArcNode; summary: StoryMapChunkSummary } | null> = new Array(buckets.length).fill(null);
        let foldFailed = 0;

        const foldTracker = await runConcurrentItems(
          buckets,
          concurrency,
          deps.signal,
          'Build persona Stage 2 fold aborted.',
          async (bucket, bIdx, tracker) => {
            const arcId = `arc_r${roundNum}_${String(bIdx + 1).padStart(4, '0')}`;
            const foldPrompt = [
              'TASK: STAGE_2_ARC_MERGE',
              xmlBlock('world_primer', storyTree.worldPrimer, '(empty)'),
              xmlBlock('character_roster', loc.characterRosterText),
              `<arc_bucket id="${arcId}" prefix="${bucket.prefix}" files="${bucket.files.join(',')}">\n${JSON.stringify(bucket.summaries.map(buildSkeletonView), null, 2)}\n</arc_bucket>`,
              'Fold these sequential summaries into ONE deduplicated arc summary, accurately chaining entryState (from first item) -> exitState (from last item) and preserving branch/twist hints. Return STRICT JSON ONLY: {"title": "...", "summary": "...", "events": [...], "entryState": "...", "exitState": "...", "activeCharacters": [...], "branchHint": "...", "branchOrTwistHints": [...]}.',
            ]
              .filter(Boolean)
              .join('\n\n');

            try {
              const res = await runStoryAnalyst(foldPrompt, { signal: tracker.signal, retryOnTruncatedJson: true });
              const parsed = parseStrictJsonObject(res.text);
              const memberChunkIds = expandChunkIds(bucket.summaries.map((s) => s.chunkId), arcToChunkIds, validChunkIds);
              arcToChunkIds.set(arcId, memberChunkIds);
              const mergedScenes = Array.from(new Set(bucket.summaries.flatMap((s) => s.scenes ?? []).filter(Boolean)));
              const events = Array.isArray(parsed?.events)
                ? normalizeStringArray(parsed.events)
                : normalizeStringArray(parsed?.keyEvents);
              const sumText = pickStr(parsed, 'summary') || events.join('；') || res.text.trim();
              const entryState = pickStr(parsed, 'entryState') || bucket.summaries[0]?.entryState;
              const exitState = pickStr(parsed, 'exitState') || bucket.summaries[bucket.summaries.length - 1]?.exitState;
              const activeChars = Array.from(
                new Set([...normalizeStringArray(parsed?.activeCharacters), ...normalizeStringArray(parsed?.charactersPresent)])
              );
              const twistHints = normalizeStringArray(parsed?.branchOrTwistHints);
              const branchHint = pickStr(parsed, 'branchHint');
              const title = pickStr(parsed, 'title') || arcId;

              foldedResults[bIdx] = {
                arc: {
                  arcId,
                  title,
                  chunkIds: memberChunkIds,
                  files: [...bucket.files],
                  summary: sumText,
                  ...(entryState ? { entryState } : {}),
                  ...(exitState ? { exitState } : {}),
                  ...(branchHint ? { branchHint } : {}),
                  ...(events.length > 0 ? { keyEvents: events } : {}),
                  ...(activeChars.length > 0 ? { charactersPresent: activeChars } : {}),
                },
                summary: {
                  chunkId: arcId,
                  contentHash: sha256Text(arcId + sumText),
                  file: bucket.files[0] || bucket.prefix,
                  scenes: mergedScenes,
                  summary: sumText,
                  ...(events.length > 0 ? { events, keyEvents: events } : {}),
                  ...(entryState ? { entryState } : {}),
                  ...(exitState ? { exitState } : {}),
                  ...(activeChars.length > 0 ? { activeCharacters: activeChars, charactersPresent: activeChars } : {}),
                  ...(twistHints.length > 0 ? { branchOrTwistHints: twistHints } : {}),
                  ...(branchHint ? { branchHint } : {}),
                  updatedAt: new Date().toISOString(),
                },
              };
            } catch (err: any) {
              const cls = classifyTrackedError(err, deps);
              foldFailed++;
              if (deps.signal?.aborted || cls.fatalForPool) {
                tracker.trigger(deps.signal?.aborted ? 'aborted' : cls.kind, cls.safeErr);
              }
            }
          }
        );

        const foldInterrupt = foldTracker.getInterrupt();
        if (foldInterrupt || deps.signal?.aborted || foldFailed > 0 || foldedResults.some((r) => !r)) {
          stage2Cached = undefined;
          return buildSummary({
            interrupted: Boolean(foldInterrupt || deps.signal?.aborted),
            ...(foldInterrupt || deps.signal?.aborted
              ? {
                  interruptKind: foldInterrupt?.kind ?? 'aborted',
                  interruptReason: foldInterrupt?.reason ?? 'Build persona Stage 2 fold interrupted.',
                }
              : {}),
            resumable: true,
          });
        }

        storyTree.arcs = foldedResults.map((r) => r!.arc);
        currentForTree = foldedResults.map((r) => r!.summary);
        storyTree.updatedAt = new Date().toISOString();
        writeStoryTreeFile(cwd, storyTree);
      }
    }

    if (deps.signal?.aborted) {
      stage2Cached = undefined;
      return buildSummary({
        interrupted: true,
        interruptKind: 'aborted',
        interruptReason: 'Build persona aborted before Stage 2 tree build.',
        resumable: true,
      });
    }

    const stage2Prompt = [
      'TASK: STAGE_2_STORY_TREE',
      xmlBlock('world_primer', storyTree.worldPrimer, '(empty)'),
      xmlBlock('character_roster', loc.characterRosterText),
      `<skeleton_summaries count="${currentForTree.length}">\n${JSON.stringify(currentForTree.map(buildSkeletonView), null, 2)}\n</skeleton_summaries>`,
      'Synthesize the visual novel Story Tree with a common trunk ("common") and parallel heroine/ending branches ("branches[]"). Keep branch-specific chunks strictly inside their own branch (set parentBranchId="common" and forkAfterChunkId when branching). Return STRICT JSON ONLY: {"rootBranch": "common", "branches": [{"branchId": "common", "name": "共通线", "parentBranchId": null, "forkAfterChunkId": null, "summary": "...", "chunkIds": [...], "files": [...], "nodes": [{"nodeId": "...", "title": "...", "summary": "...", "chunkIds": [...]}]}]}.',
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const res = await runStoryAnalyst(stage2Prompt, { retryOnTruncatedJson: true });
      storyTree.tree = normalizeStoryTreeResponse(res.text, orderedSummaries, arcToChunkIds);
      storyTree.stage2Digest = stage2Digest;
      storyTree.updatedAt = new Date().toISOString();
      writeStoryTreeFile(cwd, storyTree);
    } catch (err: any) {
      return makeErrorEarlyReturn(err, 'Stage 2 Story Tree failed');
    }
  }

  // Stage 3: Holistic Joint Persona Reduce (auto-fallback to common + per-branch)
  const chunkToBranch = new Map<string, string>();
  const rootBranchId = storyTree.tree?.rootBranch || 'common';
  for (const branch of storyTree.tree?.branches ?? []) {
    const assign = (cid: string) => {
      if (!chunkToBranch.has(cid) || branch.branchId !== rootBranchId) chunkToBranch.set(cid, branch.branchId);
    };
    for (const cid of branch.chunkIds ?? []) assign(cid);
    for (const node of branch.nodes ?? []) for (const cid of node.chunkIds ?? []) assign(cid);
  }

  const cueRecords = orderedSummaries
    .map((s) => {
      if (
        s.characterMoments === undefined &&
        s.addressingCues === undefined &&
        s.speechCues === undefined &&
        !s.branchOrTwistHints?.length
      ) {
        return null;
      }
      return {
        chunkId: s.chunkId,
        branchId: chunkToBranch.get(s.chunkId) ?? s.branchHint ?? rootBranchId,
        file: s.file,
        ...(s.scenes?.length ? { scenes: s.scenes } : {}),
        ...(s.characterMoments !== undefined ? { characterMoments: s.characterMoments } : {}),
        ...(s.addressingCues !== undefined ? { addressingCues: s.addressingCues } : {}),
        ...(s.speechCues !== undefined ? { speechCues: s.speechCues } : {}),
        ...(s.branchOrTwistHints?.length ? { branchOrTwistHints: s.branchOrTwistHints } : {}),
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  const compactSpeakerStats = formatSpeakerStatsJson(60);
  const personaSchemaHint = [
    'Return STRICT JSON ONLY mapping each character key (PREFER the exact original source speaker name from <speaker_stats> / <character_roster>, e.g. source name rather than translated alias) to its Persona Card:',
    '- For "main" or "supporting" characters (keep every field concise so the entire JSON fits well within output token limits): {"base": "<=80 Chinese chars persona/voice baseline", "roleTier": "main"|"supporting", "firstPerson": "Chinese/source first-person pronoun", "speechStyle": "<=60 chars tone/register/catchphrases", "addressMap": {"<OtherChar>": "<locked Chinese address form>"}, "sampleLines": ["at most 2 short verbatim source quotes"], "stages": [{"fromScene": "...", "voice": "...", "branch": "common|<branchId>"}], "twists": [{"atScene": "...", "note": "...", "reveals": "...", "branch": "common|<branchId>"}]}.',
    '- For "minor" characters (mob, one-off NPC, or composite multi-speaker tags like "A＆B"): output ONLY TWO FIELDS {"base": "<=30 Chinese chars brief note>", "roleTier": "minor"} — DO NOT include firstPerson, speechStyle, addressMap, sampleLines, stages, or twists for minor characters.',
    '- Ensure mutually consistent addressMap across main/supporting characters, tag every route-specific stage/twist with its exact branchId, keep reasoning concise, and guarantee valid closed JSON.',
  ].join('\n');

  const stage3CommonPrefix = [
    xmlBlock('world_primer', storyTree.worldPrimer, '(empty)'),
    xmlBlock('character_roster', loc.characterRosterText),
    xmlBlock('glossary', loc.glossaryText),
    xmlBlock('speaker_stats', compactSpeakerStats),
  ].filter(Boolean);

  const holisticPrompt = [
    'TASK: STAGE_3_HOLISTIC_PERSONA',
    ...stage3CommonPrefix,
    xmlBlock('story_tree', JSON.stringify(storyTree.tree)),
    `<character_cues count="${cueRecords.length}">\n${JSON.stringify(cueRecords)}\n</character_cues>`,
    personaSchemaHint,
  ].join('\n\n');

  const maxPersonaPromptChars = Math.max(4000, Math.floor(params.personaMaxPromptChars ?? DEFAULT_PERSONA_SYNTHESIS_MAX_CHARS));
  const stage3Branches = storyTree.tree?.branches ?? [];
  const shouldUseMultiPass =
    holisticPrompt.length > maxPersonaPromptChars ||
    (params.personaMaxPromptChars === undefined &&
      speakerStats.length > DEFAULT_PERSONA_MULTIPASS_SPEAKER_THRESHOLD &&
      stage3Branches.length > 1);
  let rawPersonaMap: Record<string, unknown> = {};
  const stage3Warnings: string[] = [];

  try {
    if (!shouldUseMultiPass) {
      const res = await runStoryAnalyst(holisticPrompt);
      rawPersonaMap = extractRawPersonaPayload(res.text);

      if (Object.keys(rawPersonaMap).length === 0 && !deps.signal?.aborted) {
        const retryPrompt = [
          holisticPrompt,
          '<retry_notice>\nPrevious Stage 3 response was truncated or invalid JSON (likely hit output token limit). Output ULTRA-COMPACT strict JSON ONLY: keep every "minor" character strictly to {"base":"...","roleTier":"minor"}, keep "main"/"supporting" descriptions concise (1 sentence each, <=2 sampleLines, only essential stages/twists), minimize reasoning, and ensure the JSON object is completely closed.\n</retry_notice>',
        ].join('\n\n');
        const retryRes = await runStoryAnalyst(retryPrompt, {
          thinkingLevel: downgradeThinkingForRetry(storyAnalystThinkingOverride),
          maxThinkingChars: resolveBatchMaxThinkingChars('story-analyst') * 2,
        });
        rawPersonaMap = extractRawPersonaPayload(retryRes.text);

        if (Object.keys(rawPersonaMap).length === 0) {
          const rescuedRetry = rescueTruncatedTopLevelJsonObject(retryRes.text);
          const rescuedFirst = rescueTruncatedTopLevelJsonObject(res.text);
          const retryCount = Object.keys(parsePersonaMap(rescuedRetry).cards).length;
          const firstCount = Object.keys(parsePersonaMap(rescuedFirst).cards).length;
          if (Math.max(retryCount, firstCount) > 0) {
            rawPersonaMap = retryCount >= firstCount ? rescuedRetry : rescuedFirst;
            stage3Warnings.push(
              `Stage 3 JSON 被输出上限截断，已安全抢救 ${Math.max(retryCount, firstCount)} 位角色的完整人设卡（未包含截断尾项）。`
            );
          }
        }
      }
    } else {
      stage3MultiPass = true;
      const branches = stage3Branches;
      const rootBranchObj = branches.find((b) => b.branchId === rootBranchId) ?? branches[0];
      const childBranches = branches.filter((b) => b.branchId !== (rootBranchObj?.branchId ?? rootBranchId));
      const commonCues = cueRecords.filter((c) => c.branchId === rootBranchId || c.branchId === rootBranchObj?.branchId);

      const commonPrompt = [
        'TASK: STAGE_3_COMMON_BASE_PERSONA',
        ...stage3CommonPrefix,
        `<common_branch>\n${JSON.stringify(rootBranchObj ?? {})}\n</common_branch>`,
        `<character_cues branch="${rootBranchId}" count="${commonCues.length}">\n${JSON.stringify(commonCues).slice(0, maxPersonaPromptChars)}\n</character_cues>`,
        personaSchemaHint,
      ].join('\n\n');

      const baseRes = await runStoryAnalyst(commonPrompt, { retryOnTruncatedJson: true });
      rawPersonaMap = extractRawPersonaPayload(baseRes.text);
      if (Object.keys(rawPersonaMap).length === 0) {
        const rescuedBase = rescueTruncatedTopLevelJsonObject(baseRes.text);
        if (Object.keys(parsePersonaMap(rescuedBase).cards).length > 0) {
          rawPersonaMap = rescuedBase;
          stage3Warnings.push('Stage 3 共通线人设 JSON 发生截断，已安全抢救完整条目。');
        }
      }

      if (childBranches.length > 0) {
        const basePersonaSnapshot = JSON.stringify(rawPersonaMap).slice(0, Math.floor(maxPersonaPromptChars * 0.45));
        const branchDeltas: Array<Record<string, unknown> | null> = new Array(childBranches.length).fill(null);
        let firstBranchError: unknown = null;

        const branchTracker = await runConcurrentItems(
          childBranches,
          concurrency,
          deps.signal,
          'Build persona Stage 3 aborted.',
          async (child, bIdx, tracker) => {
            const branchCues = cueRecords.filter((c) => c.branchId === child.branchId);
            const branchPrompt = [
              `TASK: STAGE_3_BRANCH_PERSONA_DELTA (branchId="${child.branchId}")`,
              xmlBlock('world_primer', storyTree.worldPrimer, '(empty)'),
              xmlBlock('character_roster', loc.characterRosterText),
              `<existing_base_personas>\n${basePersonaSnapshot}\n</existing_base_personas>`,
              `<branch_story>\n${JSON.stringify(child)}\n</branch_story>`,
              `<character_cues branch="${child.branchId}" count="${branchCues.length}">\n${JSON.stringify(branchCues).slice(0, Math.floor(maxPersonaPromptChars * 0.45))}\n</character_cues>`,
              `Produce STRICT JSON ONLY mapping characters affected in branch "${child.branchId}" to their branch-specific stages/twists (EVERY stage/twist MUST include "branch": "${child.branchId}") plus any new addressMap entries or newly introduced characters. Keep minor characters strictly to {"base":"...","roleTier":"minor"}.`,
            ]
              .filter(Boolean)
              .join('\n\n');

            try {
              const branchRes = await runStoryAnalyst(branchPrompt, {
                signal: tracker.signal,
                retryOnTruncatedJson: true,
              });
              let branchDelta = extractRawPersonaPayload(branchRes.text);
              if (Object.keys(branchDelta).length === 0) branchDelta = rescueTruncatedTopLevelJsonObject(branchRes.text);
              branchDeltas[bIdx] = branchDelta;
            } catch (err: any) {
              if (!firstBranchError) firstBranchError = err;
              const cls = classifyTrackedError(err, deps);
              tracker.trigger(deps.signal?.aborted ? 'aborted' : cls.kind, cls.safeErr || 'Build persona Stage 3 branch failed.');
            }
          }
        );

        const branchInterrupt = branchTracker.getInterrupt();
        if (firstBranchError) throw firstBranchError;
        if (branchInterrupt || deps.signal?.aborted) {
          throw new Error(branchInterrupt?.reason || 'Build persona Stage 3 aborted.');
        }

        for (let i = 0; i < childBranches.length; i++) {
          const delta = branchDeltas[i];
          if (delta) mergeBranchPersonaDelta(rawPersonaMap, childBranches[i].branchId, delta);
        }
      }
    }
  } catch (err: any) {
    return makeErrorEarlyReturn(err, 'Stage 3 Persona synthesis failed');
  }

  const parsedPersona = parsePersonaMap(rawPersonaMap);
  const allPersonaErrors = [...stage3Warnings, ...parsedPersona.errors];
  stage3CharacterCount = Object.keys(parsedPersona.cards).length;
  if (stage3CharacterCount > 0) {
    if (isSymlinkPath(wsPaths.personaFile) || isSymlinkPath(wsPaths.vnDir)) {
      throw new Error(`Refusing to write symlink persona.json: ${wsPaths.personaFile}`);
    }
    atomicWriteJson(wsPaths.personaFile, parsedPersona.cards);
  }

  const result = buildSummary({
    ok: stage3CharacterCount > 0,
    ...(allPersonaErrors.length > 0 ? { personaErrors: allPersonaErrors } : {}),
    ...(stage3CharacterCount === 0
      ? {
          interruptReason:
            'Stage 3 persona synthesis returned 0 valid character cards (output may have been truncated or invalid JSON); empty persona.json was NOT written. Re-run vn_build_persona to resume directly from cached Stage 0/1/2.',
          resumable: true,
        }
      : {}),
  });

  deps.onBatchProgress?.({
    type: 'build_persona',
    completed: chunks.length,
    total: chunks.length,
    status: result.ok ? 'completed' : 'warning',
    summary: `Built story tree (${result.stage2BranchCount} branches) & persona (${stage3CharacterCount} characters)`,
    timestamp: new Date().toISOString(),
  });
  return result;
}

// ---------------------------------------------------------------------------
// Pipeline 3: runPostQaParallel (deterministic QA + role-checker + autoApply)
// ---------------------------------------------------------------------------

function parseRoleCheckerOutput(rawText: string): {
  parsed: boolean;
  consistent?: boolean;
  issues: StructuredQaIssue[];
  summary: string;
} {
  const obj = parseStrictJsonObject(rawText);
  if (!obj || (typeof obj.consistent !== 'boolean' && !Array.isArray(obj.issues))) {
    return { parsed: false, issues: [], summary: rawText };
  }

  const issues: StructuredQaIssue[] = [];
  for (const item of Array.isArray(obj.issues) ? obj.issues : []) {
    const rec = asObj(item);
    if (!rec) continue;
    const id = pickStr(rec, 'id', 'rowId') || '';
    const reason = pickStr(rec, 'reason') || '';
    if (!id && !reason) continue;
    const rawSeverity = typeof rec.severity === 'string' ? rec.severity.trim().toLowerCase() : 'medium';
    const severity = rawSeverity === 'high' || rawSeverity === 'medium' || rawSeverity === 'low' ? rawSeverity : 'medium';
    const category = pickStr(rec, 'category');
    const suggestedTarget = typeof rec.suggestedTarget === 'string' ? rec.suggestedTarget : undefined;
    issues.push({
      ...(id ? { id } : {}),
      severity,
      ...(category ? { category } : {}),
      reason: reason || 'Semantic consistency mismatch',
      ...(suggestedTarget !== undefined ? { suggestedTarget } : {}),
    });
  }

  const consistent = typeof obj.consistent === 'boolean' ? obj.consistent : issues.length === 0;
  const summary =
    consistent && issues.length === 0
      ? 'consistent'
      : `Found ${issues.length} issue(s): ${issues
          .slice(0, 6)
          .map((it) => `[${it.severity}${it.category ? `/${it.category}` : ''}] ${it.id ?? it.rowId ?? '?'}: ${it.reason}`)
          .join('; ')}`;
  return { parsed: true, consistent, issues, summary };
}

function sliceRowsBySceneBoundary(
  rows: ReadonlyArray<Record<string, any>>,
  chunkSize: number
): Array<Array<Record<string, any>>> {
  if (rows.length === 0) return [];
  const flushThreshold = Math.max(1, Math.floor(chunkSize / 2));
  const slices: Array<Array<Record<string, any>>> = [];
  let current: Array<Record<string, any>> = [];
  for (const row of rows) {
    if (current.length > 0) {
      const prev = current[current.length - 1];
      const boundaryChanged =
        String(prev.file ?? '') !== String(row.file ?? '') || String(prev.scene ?? '') !== String(row.scene ?? '');
      if (current.length >= chunkSize || (boundaryChanged && current.length >= flushThreshold)) {
        slices.push(current);
        current = [];
      }
    }
    current.push(row);
  }
  if (current.length > 0) slices.push(current);
  return slices;
}

export async function runPostQaParallel(
  deps: BatchOrchestratorDeps,
  params: PostQaParallelParams = {}
): Promise<PostQaParallelSummary> {
  const startedAt = Date.now();
  const { cwd } = deps;
  const usage = createEmptySubagentUsage();
  const subagentTaskIds: string[] = [];
  const tracking: SubagentCallTracking = { usage, taskIds: subagentTaskIds };
  const wsPaths = resolveWorkspacePaths(cwd);

  let mergeJson = mergeVnBatches(cwd, { track: params.track?.trim() || undefined });
  const manifest = readJsonFileSafe<{ batches?: BatchManifestEntry[] }>(wsPaths.batchesManifestFile);
  const idToBatch = new Map<string, string>();
  for (const b of manifest?.batches ?? []) {
    for (const id of b.ids ?? []) idToBatch.set(String(id), b.batch_id);
  }

  const collectMergedSnapshot = (mergeRes: ReturnType<typeof mergeVnBatches>) => {
    const affectedBatchSet = new Set<string>();
    const sampleDeterministicIssues: PostQaParallelSummary['sampleDeterministicIssues'] = [];
    const mergedTracks: Array<{ track: string; rows: Array<Record<string, any>> }> = [];

    for (const t of mergeRes.tracks) {
      const trackName = String(t.track || '');
      const resultsFile = wsPaths.resultsTrackFile(trackName);
      if (!fs.existsSync(resultsFile)) continue;
      const rows = readJsonlRecords(resultsFile);
      mergedTracks.push({ track: trackName, rows });
      for (const row of rows) {
        if (row.ok !== false) continue;
        const rowId = rowIdOf(row);
        const batchId = idToBatch.get(rowId) || 'unknown';
        if (batchId !== 'unknown') affectedBatchSet.add(batchId);
        if (sampleDeterministicIssues.length < 40) {
          sampleDeterministicIssues.push({
            batchId,
            track: trackName,
            id: rowId,
            source: String(row.source ?? ''),
            target: String(row.target ?? ''),
            findings: Array.isArray(row.findings) ? row.findings : [],
          });
        }
      }
    }
    return { affectedBatchSet, sampleDeterministicIssues, mergedTracks };
  };

  let { affectedBatchSet, sampleDeterministicIssues, mergedTracks } = collectMergedSnapshot(mergeJson);

  const planConfig = readJsonFileSafe<{ config?: Record<string, any> }>(wsPaths.planFile)?.config;
  const concurrency = resolveCloudConcurrency(planConfig, params.concurrency);
  const chunkSize = Math.max(1, Math.min(400, Math.floor(params.batchMaxLines ?? DEFAULT_POST_QA_CHUNK_LINES)));

  const qaEnhanceCfg = getQaEnhanceConfigState(cwd, deps.homeDir ?? null).effective;
  const qaFallbackModel = resolveQaEnhanceEffectiveModel(deps, qaEnhanceCfg, { requireEnabled: true });
  const subagentModelsCfg = resolveEffectiveSubagentModelsConfig(deps);
  const roleCheckerModel = resolveConfiguredRoleModel(
    deps,
    'role-checker',
    subagentModelsCfg.roles['role-checker'].model,
    qaFallbackModel
  );
  const roleCheckerThinkingOverride = resolveRoleThinkingOverride(subagentModelsCfg, 'role-checker');
  const roleCheckerModelLabel = formatModelLabel(roleCheckerModel);
  const effectiveAutoApply =
    params.autoApplyFixes !== undefined
      ? Boolean(params.autoApplyFixes)
      : Boolean(qaEnhanceCfg.enabled && qaEnhanceCfg.autoApplyFixes);

  const safeLoc = loadSafeLocalization(cwd, undefined, deps.homeDir);
  const loc = loadLocalizationContext(cwd, undefined, undefined, deps.homeDir);
  const storyTree = readStoryTreeFile(cwd);
  const storyTreeHash = storyTree
    ? sha256Text(JSON.stringify({ worldPrimer: storyTree.worldPrimer ?? '', tree: storyTree.tree ?? null, chunks: Object.keys(storyTree.chunks ?? {}).sort() }))
    : '';
  const locHash = sha256Text(`${loc.rulesText}\0${loc.characterRosterText}\0${loc.glossaryText}\0${loc.personaText}\0${storyTreeHash}`);

  interface QaReviewChunk {
    key: string;
    track: string;
    chunkIndex: number;
    rows: Array<Record<string, any>>;
    batchIds: string[];
    branchId?: string;
    storyContextText: string;
    personaPromptText: string;
    contentHash: string;
  }

  const buildQaReviewChunks = (
    tracks: Array<{ track: string; rows: Array<Record<string, any>> }>
  ): { chunks: QaReviewChunk[]; trackChunkCounts: Map<string, number> } => {
    const chunks: QaReviewChunk[] = [];
    const counts = new Map<string, number>();
    for (const item of tracks) {
      const slices = sliceRowsBySceneBoundary(item.rows, chunkSize);
      for (let idx = 0; idx < slices.length; idx++) {
        const slice = slices[idx];
        const batchIds = Array.from(new Set(slice.map((r) => idToBatch.get(rowIdOf(r))).filter((v): v is string => Boolean(v))));
        const storyCtx = resolveStoryContextForQaRows(storyTree, slice);
        const storyContextParts: string[] = [];
        if (storyTree?.worldPrimer?.trim()) storyContextParts.push(`世界观：${storyTree.worldPrimer.trim()}`);
        if (storyCtx.branchId || storyCtx.branchName) {
          const label = storyCtx.branchName
            ? storyCtx.branchId && storyCtx.branchName !== storyCtx.branchId
              ? `${storyCtx.branchName} (${storyCtx.branchId})`
              : storyCtx.branchName
            : storyCtx.branchId!;
          storyContextParts.push(`当前分支：${label}`);
        }
        if (storyCtx.precedingSummaries.length > 0) {
          storyContextParts.push(`前情提要：\n${storyCtx.precedingSummaries.map((s, i) => `${i + 1}. ${s}`).join('\n')}`);
        }

        const personaPromptText =
          Object.keys(safeLoc.memory.persona).length > 0
            ? formatPersonaForPrompt(safeLoc.memory.persona, {
                activeSpeakers: slice.map((r) => String(r.speaker ?? '').trim()).filter(Boolean),
                activeText: slice.map((r) => `${String(r.source ?? '')}\n${String(r.target ?? '')}`).join('\n'),
                characters: loc.characters,
                branch: storyCtx.branchId,
                maxChars: MAX_CONTEXT_CHARS,
              })
            : loc.personaText;

        const rowSig = slice
          .map((r) => `${rowIdOf(r)}\0${String(r.file ?? '')}\0${String(r.speaker ?? '')}\0${String(r.scene ?? '')}\0${String(r.source ?? '')}\0${String(r.target ?? '')}`)
          .join('\n');
        chunks.push({
          key: `${item.track}:${idx}`,
          track: item.track,
          chunkIndex: idx,
          rows: slice,
          batchIds,
          ...(storyCtx.branchId ? { branchId: storyCtx.branchId } : {}),
          storyContextText: storyContextParts.join('\n'),
          personaPromptText,
          contentHash: sha256Text(`${item.track}\0${locHash}\0${storyTreeHash}\0${storyCtx.branchId ?? ''}\0${sha256Text(personaPromptText)}\0${rowSig}`),
        });
      }
      counts.set(item.track, slices.length);
    }
    return { chunks, trackChunkCounts: counts };
  };

  const { chunks: allChunks, trackChunkCounts } = buildQaReviewChunks(mergedTracks);

  const stateAbs = wsPaths.postQaStateFile;
  const existingState = readJsonFileSafe<PostQaStateFile>(stateAbs);
  const persistedChunks: Record<string, PersistedPostQaChunkRecord> =
    existingState?.version === 1 && asObj(existingState.chunks) ? { ...existingState.chunks } : {};

  let stateMutated = false;
  for (const key of Object.keys(persistedChunks)) {
    const rec = persistedChunks[key];
    const limit = trackChunkCounts.get(rec?.track);
    if (limit !== undefined && (rec.chunkIndex < 0 || rec.chunkIndex >= limit)) {
      delete persistedChunks[key];
      stateMutated = true;
    }
  }

  const semanticFindings: PostQaParallelSummary['semanticFindings'] = [];
  const todoChunks: QaReviewChunk[] = [];
  let reusedCount = 0;

  for (const chunk of allChunks) {
    const cached = persistedChunks[chunk.key];
    const isReusableSuccess = Boolean(
      cached &&
        cached.contentHash === chunk.contentHash &&
        cached.summary &&
        (cached.status === 'ok' || (cached.status === undefined && !cached.summary.startsWith('ERROR (')))
    );
    if (isReusableSuccess && cached) {
      reusedCount++;
      semanticFindings.push({
        track: chunk.track,
        chunkIndex: chunk.chunkIndex,
        batchIds: chunk.batchIds,
        summary: cached.summary,
        ...(cached.branchId || chunk.branchId ? { branchId: cached.branchId ?? chunk.branchId } : {}),
        ...(typeof cached.consistent === 'boolean' ? { consistent: cached.consistent } : {}),
        ...(Array.isArray(cached.issues) ? { issues: cached.issues } : {}),
      });
    } else {
      if (cached) {
        delete persistedChunks[chunk.key];
        stateMutated = true;
      }
      todoChunks.push(chunk);
    }
  }

  let stateWriteLock = Promise.resolve();
  const enqueuePersistState = () => {
    const payload: PostQaStateFile = { version: 1, locHash, chunks: { ...persistedChunks }, updatedAt: new Date().toISOString() };
    stateWriteLock = stateWriteLock.then(() => {
      try {
        atomicWriteJson(stateAbs, payload);
      } catch {
        // Non-fatal state write failure; caller still gets returned summary
      }
    });
    return stateWriteLock;
  };
  if (stateMutated) enqueuePersistState();

  const initialDeterministicFailed = Number(mergeJson.total_failed || 0);
  const deferredForDeterministicFix =
    !params.skipRoleChecker && initialDeterministicFailed > 0 && todoChunks.length > 0;

  let roleCheckerErrors = 0;
  let newlySucceeded = 0;
  const emitPostQaChunkProgress = () => {
    const completed = reusedCount + newlySucceeded;
    deps.onBatchProgress?.({
      type: 'post_qa',
      completed,
      total: allChunks.length,
      status: 'running',
      summary: `语义审校进行中 ${completed}/${allChunks.length}${roleCheckerErrors > 0 ? `（异常 ${roleCheckerErrors}）` : ''}`,
      timestamp: new Date().toISOString(),
    });
  };
  const poolTracker = await (async () => {
    try {
      if (!params.skipRoleChecker && !deferredForDeterministicFix && todoChunks.length > 0) {
        emitPostQaChunkProgress();
        return await runConcurrentItems(
          todoChunks,
          concurrency,
          deps.signal,
          'Post-QA review aborted.',
          async (chunk, _idx, tracker) => {
            let prevFile = '';
            let prevScene = '';
            const payloadLines = chunk.rows
              .map((r) => {
                const fileVal = String(r.file ?? '');
                const sceneVal = String(r.scene ?? '');
                const emitFile = fileVal && fileVal !== prevFile;
                const emitScene = sceneVal && sceneVal !== prevScene;
                if (fileVal) prevFile = fileVal;
                if (sceneVal) prevScene = sceneVal;
                return JSON.stringify({
                  id: rowIdOf(r),
                  ...(emitFile ? { file: fileVal } : {}),
                  ...(r.speaker ? { speaker: r.speaker } : {}),
                  ...(emitScene ? { scene: sceneVal } : {}),
                  source: r.source ?? '',
                  target: r.target ?? '',
                });
              })
              .join('\n');

            const chunkRosterText = loc.characters.length
              ? formatCharacterRosterForPrompt(loc.characters, {
                  activeSpeakers: chunk.rows.map((r) => String(r.speaker ?? '').trim()).filter(Boolean),
                  activeText: chunk.rows.map((r) => String(r.source ?? '')).join('\n'),
                })
              : loc.characterRosterText;
            const reviewTask = [
              xmlBlock('story_context', chunk.storyContextText),
              xmlBlock('character_roster', chunkRosterText),
              xmlBlock('glossary', loc.glossaryText, '(empty)'),
              xmlBlock('persona', chunk.personaPromptText, '(empty)'),
              `Review track=${chunk.track} chunk=${chunk.chunkIndex} (${chunk.rows.length} lines). Report ONLY clear actionable defects (skip clean lines; do NOT narrate line-by-line). Return STRICT JSON ONLY {"consistent": boolean, "issues": [{"id": "...", "category": "persona_voice"|"addressing"|"register"|"glossary"|"character_name", "severity": "high"|"medium"|"low", "reason": "...", "suggestedTarget": "..."}]}:\n${payloadLines}`,
            ]
              .filter(Boolean)
              .join('\n\n');

            const isTruncatedRoleCheckerJson = (
              res: Awaited<ReturnType<typeof runTrackedSubagent>>,
              parsed: ReturnType<typeof parseRoleCheckerOutput>
            ): boolean => {
              if (parsed.parsed) return false;
              const trimmed = res.text.trim();
              return (
                res.metrics?.stopReason === 'length' ||
                trimmed.startsWith('{') ||
                trimmed.startsWith('```')
              );
            };

            try {
              const res = await runTrackedSubagentWithThinkingGuard(deps, tracking, {
                role: 'role-checker',
                prompt: reviewTask,
                model: roleCheckerModel,
                thinkingLevel: roleCheckerThinkingOverride,
                signal: tracker.signal,
                usageKind: 'subagent:role-checker',
                retryNotice:
                  '<retry_notice>\nPrevious review hit thinking/output limit or returned truncated JSON. Skip clean lines without line-by-line reasoning and return compact closed STRICT JSON with ONLY clear high-severity defects (or {"consistent":true,"issues":[]} if clean).\n</retry_notice>',
                shouldRetryResult: (r) => isTruncatedRoleCheckerJson(r, parseRoleCheckerOutput(r.text)),
              });
              const parsedReview = parseRoleCheckerOutput(res.text);
              if (isTruncatedRoleCheckerJson(res, parsedReview)) {
                throw new Error(
                  `role-checker returned truncated/malformed JSON (stopReason=${res.metrics?.stopReason ?? 'unknown'}, chars=${res.text.length})`
                );
              }
              newlySucceeded++;
              const finding = {
                track: chunk.track,
                chunkIndex: chunk.chunkIndex,
                batchIds: chunk.batchIds,
                summary: parsedReview.summary,
                ...(chunk.branchId ? { branchId: chunk.branchId } : {}),
                ...(parsedReview.parsed ? { consistent: parsedReview.consistent, issues: parsedReview.issues } : {}),
              };
              persistedChunks[chunk.key] = {
                ...finding,
                contentHash: chunk.contentHash,
                status: 'ok',
                taskId: res.taskId,
                updatedAt: new Date().toISOString(),
              };
              void enqueuePersistState();
              semanticFindings.push(finding);
              emitPostQaChunkProgress();
            } catch (err: any) {
              const cls = classifyTrackedError(err, deps);
              roleCheckerErrors++;
              semanticFindings.push({
                track: chunk.track,
                chunkIndex: chunk.chunkIndex,
                batchIds: chunk.batchIds,
                summary: `ERROR (${cls.kind}): ${cls.safeErr}`,
                ...(chunk.branchId ? { branchId: chunk.branchId } : {}),
              });
              emitPostQaChunkProgress();
              if (deps.signal?.aborted || cls.fatalForPool) {
                tracker.trigger(deps.signal?.aborted ? 'aborted' : cls.kind, cls.safeErr || 'Post-QA review interrupted.');
              }
            }
          }
        );
      }
      const idleTracker = createPoolInterruptTracker(deps.signal);
      if (deps.signal?.aborted) idleTracker.trigger('aborted', 'Post-QA review aborted.');
      idleTracker.cleanup();
      return idleTracker;
    } finally {
      await stateWriteLock;
    }
  })();

  // Optional autoApplyFixes: deterministic anti-degradation gate + atomic batch_out patch + re-merge
  const appliedFixes: AcceptedQaFix[] = [];
  const rejectedFixes: RejectedQaFix[] = [];
  let skippedIssueCount = 0;
  const allStructuredIssues = semanticFindings.flatMap((f) => (Array.isArray(f.issues) ? f.issues : []));

  if (effectiveAutoApply && allStructuredIssues.length > 0) {
    const rowLookup = new Map<string, QaRowCandidate>();
    for (const item of mergedTracks) {
      for (const row of item.rows) {
        const rowId = rowIdOf(row);
        rowLookup.set(rowId, {
          id: rowId,
          source: String(row.source ?? ''),
          target: String(row.target ?? ''),
          ...(row.kind ? { kind: String(row.kind) } : {}),
          ...(row.speaker ? { speaker: String(row.speaker) } : {}),
          ...(row.file ? { file: String(row.file) } : {}),
          ...(typeof row.line === 'number' ? { line: row.line } : {}),
          ...(row.scene ? { scene: String(row.scene) } : {}),
        });
      }
    }

    const controlPattern =
      resolveWorkspaceControlPattern(cwd, deps.homeDir ?? resolveHomeDir(), String(readManifest(cwd)?.engine || '') || undefined) || '';
    const partitioned = validateAndPartitionQaFixes(allStructuredIssues, rowLookup, safeLoc.profile, safeLoc.memory, { controlPattern });
    rejectedFixes.push(...partitioned.rejectedFixes);
    skippedIssueCount = partitioned.skippedIssues.length;

    if (partitioned.acceptedFixes.length > 0) {
      const fixesByBatch = new Map<string, Map<string, AcceptedQaFix>>();
      const pushRejected = (fix: AcceptedQaFix, reason: string) =>
        rejectedFixes.push({ rowId: fix.rowId, issue: fix.issue, suggestedTarget: fix.suggestedTarget, reasons: [reason] });

      for (const fix of partitioned.acceptedFixes) {
        const batchId = idToBatch.get(fix.rowId);
        if (!batchId) {
          pushRejected(fix, `无法映射行 ${fix.rowId} 到批次输出文件，已跳过自动写回`);
          continue;
        }
        const batchOutFile = wsPaths.batchOutFile(batchId);
        if (!fs.existsSync(batchOutFile) || isSymlinkPath(batchOutFile)) {
          pushRejected(fix, `找不到可写回的批次输出文件：${wsPaths.batchOutRel(batchId)}`);
          continue;
        }
        let batchMap = fixesByBatch.get(batchId);
        if (!batchMap) {
          batchMap = new Map<string, AcceptedQaFix>();
          fixesByBatch.set(batchId, batchMap);
        }
        batchMap.set(fix.rowId, fix);
      }

      let anyBatchUpdated = false;
      for (const [batchId, rowFixes] of fixesByBatch.entries()) {
        const outFile = wsPaths.batchOutFile(batchId);
        const appliedInBatch = new Set<string>();
        const updatedRows = readJsonlRecords(outFile).map((row) => {
          const rowId = rowIdOf(row);
          const fix = rowFixes.get(rowId);
          if (!fix) return row;
          appliedInBatch.add(rowId);
          return { ...row, target: fix.suggestedTarget };
        });

        for (const [rowId, fix] of rowFixes.entries()) {
          if (appliedInBatch.has(rowId)) appliedFixes.push(fix);
          else pushRejected(fix, `批次文件 ${wsPaths.batchOutRel(batchId)} 中未找到行 ${rowId}`);
        }
        if (appliedInBatch.size > 0) {
          atomicWriteJsonl(outFile, updatedRows);
          anyBatchUpdated = true;
        }
      }

      if (anyBatchUpdated) {
        mergeJson = mergeVnBatches(cwd, { track: params.track?.trim() || undefined });
        ({ affectedBatchSet, sampleDeterministicIssues, mergedTracks } = collectMergedSnapshot(mergeJson));
        // Sync persisted chunk contentHash after autoApplyFixes mutates batch_out so subsequent
        // resumes only re-review failed or externally edited chunks instead of self-invalidating.
        const appliedRowIds = new Set(appliedFixes.map((f) => f.rowId));
        const { chunks: refreshedChunks } = buildQaReviewChunks(mergedTracks);
        let refreshedState = false;
        for (const updatedChunk of refreshedChunks) {
          const cached = persistedChunks[updatedChunk.key];
          if (
            cached &&
            cached.status === 'ok' &&
            cached.contentHash !== updatedChunk.contentHash &&
            updatedChunk.rows.some((r) => appliedRowIds.has(rowIdOf(r)))
          ) {
            const remainingIssues = Array.isArray(cached.issues)
              ? cached.issues.filter((iss) => !appliedRowIds.has(String(iss.id ?? iss.rowId ?? '').trim()))
              : undefined;
            persistedChunks[updatedChunk.key] = {
              ...cached,
              contentHash: updatedChunk.contentHash,
              ...(remainingIssues !== undefined ? { issues: remainingIssues } : {}),
              updatedAt: new Date().toISOString(),
            };
            refreshedState = true;
          }
        }
        if (refreshedState) {
          await enqueuePersistState();
        }
        deps.onBatchProgress?.({
          type: 'post_qa',
          completed: reusedCount + newlySucceeded,
          total: allChunks.length,
          status: 'running',
          summary: `已自动应用 ${appliedFixes.length} 条审校修复并重新合并语料`,
          timestamp: new Date().toISOString(),
        });
      }
    }
  }

  const totalChunks = allChunks.length;
  const reviewedChunks = reusedCount + newlySucceeded;
  const pendingChunks = Math.max(0, todoChunks.length - newlySucceeded);
  const interruptInfo = poolTracker.getInterrupt();
  const interrupted = Boolean(interruptInfo || deps.signal?.aborted);
  const deterministicPassed = Number(mergeJson.total_passed || 0);
  const deterministicFailed = Number(mergeJson.total_failed || 0);

  const reportPayload: PostQaParallelSummary = {
    ok: params.skipRoleChecker
      ? deterministicFailed === 0 && !interrupted
      : deterministicFailed === 0 && roleCheckerErrors === 0 && !interrupted && pendingChunks === 0,
    deterministicPassed,
    deterministicFailed,
    affectedBatchIds: Array.from(affectedBatchSet).sort(),
    sampleDeterministicIssues,
    roleCheckerChunksReviewed: reviewedChunks,
    roleCheckerChunksTotal: totalChunks,
    roleCheckerReusedChunks: reusedCount,
    roleCheckerPendingChunks: pendingChunks,
    roleCheckerErrors,
    ...(params.skipRoleChecker ? { roleCheckerSkipped: true } : {}),
    ...(deferredForDeterministicFix ? { roleCheckerDeferredForDeterministicFix: true } : {}),
    ...(roleCheckerModelLabel ? { roleCheckerModel: roleCheckerModelLabel } : {}),
    semanticQaComplete: totalChunks === 0 || (!interrupted && pendingChunks === 0 && roleCheckerErrors === 0),
    semanticFindings: semanticFindings.sort((a, b) =>
      a.track === b.track ? a.chunkIndex - b.chunkIndex : a.track.localeCompare(b.track)
    ),
    autoApplyFixes: effectiveAutoApply,
    appliedFixes,
    rejectedFixes,
    appliedFixCount: appliedFixes.length,
    rejectedFixCount: rejectedFixes.length,
    ...(skippedIssueCount > 0 ? { skippedIssueCount } : {}),
    reportPath: WORKSPACE_POST_QA_REPORT_REL,
    statePath: WORKSPACE_POST_QA_STATE_REL,
    durationMs: Date.now() - startedAt,
    usage,
    ...(subagentTaskIds.length > 0 ? { subagentTaskIds } : {}),
    ...(interrupted
      ? {
          interrupted: true,
          interruptKind: interruptInfo?.kind ?? 'aborted',
          interruptReason: interruptInfo?.reason ?? 'Post-QA review interrupted.',
          resumable: pendingChunks > 0,
        }
      : roleCheckerErrors > 0 || (pendingChunks > 0 && !params.skipRoleChecker)
        ? { resumable: pendingChunks > 0 }
        : {}),
  };
  atomicWriteJson(wsPaths.postQaReportFile, reportPayload);

  deps.onBatchProgress?.({
    type: 'post_qa',
    completed: reviewedChunks,
    total: totalChunks,
    summary: `QA: ${deterministicPassed} passed, ${deterministicFailed} failed; semantic ${reviewedChunks}/${totalChunks}${appliedFixes.length > 0 ? `; auto-fixed ${appliedFixes.length}` : ''}`,
    status: reportPayload.ok ? 'qa_passed' : interrupted ? 'interrupted' : 'qa_failed',
    timestamp: new Date().toISOString(),
  });
  return reportPayload;
}
