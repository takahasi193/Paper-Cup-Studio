import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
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
  type PersonaCard,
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
import {
  checkCharacterConfirmationGate,
  formatCharacterRosterForPrompt,
} from '../vn/roster.js';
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

const MAX_CONTEXT_CHARS = 8000;
const TAIL_PAIR_LIMIT = 3;
const DEFAULT_PERSONA_SYNTHESIS_MAX_CHARS = 48_000;

function emptyUsage(): SubagentUsageStats {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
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

function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`);
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function atomicWriteJsonl(filePath: string, rows: ReadonlyArray<Record<string, any>>): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`);
  const payload = rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : '');
  fs.writeFileSync(tmpPath, payload, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function parseStrictJsonObject(raw: string): Record<string, any> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const cleaned = stripJsonlFences(trimmed).trim();
  const tryParse = (candidate: string): Record<string, any> | null => {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, any>;
      }
    } catch {
      // Ignore parse failure
    }
    return null;
  };
  const direct = tryParse(cleaned);
  if (direct) return direct;
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return tryParse(cleaned.slice(firstBrace, lastBrace + 1));
  }
  return null;
}

function resolveModelFromRuntimeSpec(runtime: any, spec: string): any {
  const configured = spec.trim();
  if (!runtime || !configured) return undefined;
  const lower = configured.toLowerCase();
  const available: readonly any[] = runtime.getAvailableSnapshot?.() ?? [];
  const exact = available.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower);
  if (exact) return exact;
  const bare = available.filter((m) => String(m.id).toLowerCase() === lower);
  if (bare.length === 1) return bare[0];
  const slash = configured.indexOf('/');
  if (slash > 0 && slash < configured.length - 1 && typeof runtime.getModel === 'function') {
    try {
      return runtime.getModel(configured.slice(0, slash), configured.slice(slash + 1));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function resolveQaEnhanceEffectiveModel(
  deps: BatchOrchestratorDeps,
  qaEnhanceCfg: QaEnhanceConfig,
  options?: { requireEnabled?: boolean }
): any {
  if (deps.modelOverride) return deps.modelOverride;
  const shouldUseConfigured = options?.requireEnabled ? qaEnhanceCfg.enabled : true;
  if (shouldUseConfigured && qaEnhanceCfg.model.trim() && deps.modelRuntime) {
    const resolved = resolveModelFromRuntimeSpec(deps.modelRuntime, qaEnhanceCfg.model);
    if (resolved) return resolved;
  }
  return deps.model;
}

function resolveEffectiveSubagentModelsConfig(deps: BatchOrchestratorDeps): SubagentModelsConfig {
  return (
    deps.subagentModelsConfig ??
    getSubagentModelsConfigState(deps.cwd, deps.homeDir ?? null).effective
  );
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
    const resolved = resolveModelFromRuntimeSpec(deps.modelRuntime, trimmed);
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
  if (provider && id) return `${provider}/${id}`;
  return id || undefined;
}

function mergePoolSignals(a?: AbortSignal, b?: AbortSignal): { signal?: AbortSignal; cleanup: () => void } {
  if (!a && !b) return { signal: undefined, cleanup: () => {} };
  if (a && !b) return { signal: a, cleanup: () => {} };
  if (!a && b) return { signal: b, cleanup: () => {} };
  const ctrl = new AbortController();
  const forward = (src: AbortSignal) => {
    if (!ctrl.signal.aborted) {
      ctrl.abort((src as any).reason);
    }
  };
  if (a!.aborted) {
    forward(a!);
    return { signal: ctrl.signal, cleanup: () => {} };
  }
  if (b!.aborted) {
    forward(b!);
    return { signal: ctrl.signal, cleanup: () => {} };
  }
  const onA = () => forward(a!);
  const onB = () => forward(b!);
  a!.addEventListener('abort', onA, { once: true });
  b!.addEventListener('abort', onB, { once: true });
  return {
    signal: ctrl.signal,
    cleanup: () => {
      a!.removeEventListener('abort', onA);
      b!.removeEventListener('abort', onB);
    },
  };
}

function createPoolInterruptTracker(externalSignal?: AbortSignal) {
  const internalAbort = new AbortController();
  const merged = mergePoolSignals(externalSignal, internalAbort.signal);
  let interrupt: { kind: SubagentInterruptKind; reason: string } | null = null;
  const trigger = (kind: SubagentInterruptKind, reason: string) => {
    if (!interrupt) {
      interrupt = { kind, reason };
    }
    if (!internalAbort.signal.aborted) {
      internalAbort.abort(reason);
    }
  };
  return {
    signal: merged.signal,
    cleanup: merged.cleanup,
    isAborted: () => Boolean(externalSignal?.aborted || internalAbort.signal.aborted),
    getInterrupt: () => interrupt,
    trigger,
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

function resolveInsideWorkspace(cwd: string, relPath: string): string | null {
  if (!relPath || isRestrictedSecretPath(relPath, cwd)) return null;
  const base = path.resolve(cwd);
  const resolved = path.resolve(base, relPath);
  const cmpBase = process.platform === 'win32' ? base.toLowerCase() : base;
  const cmpResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const sep = process.platform === 'win32' ? '\\' : path.sep;
  if (cmpResolved !== cmpBase && !cmpResolved.startsWith(`${cmpBase}${sep}`)) {
    return null;
  }
  try {
    if (fs.existsSync(resolved) && fs.lstatSync(resolved).isSymbolicLink()) {
      return null;
    }
  } catch {
    return null;
  }
  return resolved;
}

function readJsonFileSafe<T = any>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath) || fs.lstatSync(filePath).isSymbolicLink()) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseLocalizationToml(tomlText: string): Record<string, string> {
  const section = parseTomlSections(tomlText)['vn.localization'] || {};
  const result: Record<string, string> = {};
  for (const key of [
    'source_lang',
    'target_lang',
    'narrative_pov',
    'player_address',
    'mixed_rules',
    'glossary_file',
    'persona_file',
  ]) {
    const val = pickTomlString(section, key);
    if (val !== undefined) {
      result[key] = val;
    }
  }
  return result;
}

function readBoundedContextFile(cwd: string, relPath?: string): string {
  if (!relPath) return '';
  const abs = resolveInsideWorkspace(cwd, relPath.trim());
  if (!abs || !fs.existsSync(abs)) return '';
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return '';
    const content = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '').trim();
    if (content.length <= MAX_CONTEXT_CHARS) return content;
    return `${content.slice(0, MAX_CONTEXT_CHARS)}\n...(truncated)`;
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
  const full = entries
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k} => ${v}`)
    .join('\n');
  if (full.length <= MAX_CONTEXT_CHARS || (!options?.activeText && !options?.activeSpeakers)) {
    return full;
  }
  const speakerSet = new Set<string>();
  if (options?.activeSpeakers) {
    for (const s of options.activeSpeakers) {
      if (s.trim()) speakerSet.add(s.trim());
    }
  }
  const activeText = options?.activeText || '';
  const matched = entries.filter(([k]) => speakerSet.has(k) || (activeText && activeText.includes(k)));
  if (!matched.length) return '';
  return matched
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k} => ${v}`)
    .join('\n');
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
  const characterRosterText = formatCharacterRosterForPrompt(characters);

  const glossaryText =
    glossaryOverride !== undefined
      ? glossaryOverride.trim()
      : formatGlossaryMapForPrompt(safe.memory.glossary) ||
        readBoundedContextFile(cwd, parsed.glossary_file);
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
    characterRosterText,
    characters,
    glossaryMap: safe.memory.glossary,
  };
}

function readJsonlRecords(absPath: string): Array<Record<string, any>> {
  const raw = fs.readFileSync(absPath, 'utf8').replace(/^\uFEFF/, '');
  const rows: Array<Record<string, any>> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    rows.push(JSON.parse(trimmed));
  }
  return rows;
}

function buildCompactBatchInputJsonl(rows: Array<Record<string, any>>): string {
  return rows
    .map((row) => {
      const compact: Record<string, unknown> = {
        id: row.id ?? `${row.file || ''}#${row.line || ''}`,
      };
      if (row.speaker) compact.speaker = row.speaker;
      if (row.scene) compact.scene = row.scene;
      compact.source = row.source ?? '';
      return JSON.stringify(compact);
    })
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
    const found = allBatches.findIndex((b) => b.batch_id === params.startBatch!.trim());
    if (found < 0) throw new Error(`startBatch '${params.startBatch}' not found in ${WORKSPACE_BATCHES_MANIFEST_REL}.`);
    startIdx = found;
  }
  if (params.endBatch?.trim()) {
    const found = allBatches.findIndex((b) => b.batch_id === params.endBatch!.trim());
    if (found < 0) throw new Error(`endBatch '${params.endBatch}' not found in ${WORKSPACE_BATCHES_MANIFEST_REL}.`);
    endIdx = found;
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
      const outPath = wsPaths.batchOutFile(entry.batch_id);
      const progEntry = progressBatches[entry.batch_id];
      const hasFile = fs.existsSync(outPath);
      const status = String(progEntry?.status || '');
      if (hasFile && (status === 'saved_pending_qa' || status === 'qa_passed' || (!params.includeFailed && status === 'qa_failed'))) {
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
  const activeSpeakers = sourceRows
    ? sourceRows.map((r) => String(r.speaker ?? '').trim()).filter(Boolean)
    : undefined;
  const activeText = sourceRows
    ? sourceRows.map((r) => String(r.source ?? '')).join('\n')
    : compactJsonl;
  const batchRosterText = loc.characters.length
    ? formatCharacterRosterForPrompt(loc.characters, { activeSpeakers, activeText })
    : loc.characterRosterText;
  const isLargeGlossary = loc.glossaryText.length > MAX_CONTEXT_CHARS && Object.keys(loc.glossaryMap).length > 0;
  const batchGlossaryText = isLargeGlossary
    ? formatGlossaryMapForPrompt(loc.glossaryMap, { activeSpeakers, activeText })
    : loc.glossaryText;

  if (includeFullPreamble) {
    if (loc.rulesText) parts.push(`<localization_rules>\n${loc.rulesText}\n</localization_rules>`);
    if (batchRosterText) parts.push(`<character_roster>\n${batchRosterText}\n</character_roster>`);
    if (batchGlossaryText) parts.push(`<glossary>\n${batchGlossaryText}\n</glossary>`);
    if (loc.personaText) parts.push(`<persona>\n${loc.personaText}\n</persona>`);
    if (contextSummary?.trim()) parts.push(`<context>\n${contextSummary.trim()}\n</context>`);
  } else {
    if (loc.characters.length > 80 && batchRosterText) {
      parts.push(`<character_roster>\n${batchRosterText}\n</character_roster>`);
    }
    if (isLargeGlossary && batchGlossaryText) {
      parts.push(`<glossary>\n${batchGlossaryText}\n</glossary>`);
    }
  }
  if (tailPairs.length > 0) {
    const tailText = tailPairs
      .map((p) => `${p.speaker ? `[${p.speaker}] ` : ''}${p.source} => ${p.target}`)
      .join('\n');
    parts.push(`<adjacent_context>\n${tailText}\n</adjacent_context>`);
  }
  if (retryError) {
    parts.push(
      `<retry_notice>\nPrevious output failed validation: ${retryError}\nReturn STRICT JSONL only, one {"id":...,"target":...} object per line in the exact same ID count and order, no empty targets, no raw newlines inside strings.\n</retry_notice>`
    );
  }
  parts.push(
    `Translate batch ${entry.batch_id} (track=${entry.track}, rows=${entry.rows}). Output ONLY JSONL lines with "id" and "target":\n<batch id="${entry.batch_id}" track="${entry.track}" rows="${entry.rows}">\n${compactJsonl}\n</batch>`
  );
  return parts.join('\n\n');
}

function loadSafeLocalization(
  cwd: string,
  glossaryOverride?: string,
  homeDirOverride?: string | null
): { profile: LocalizationProfile; memory: ProjectMemory } {
  const homeDir = homeDirOverride ?? resolveHomeDir();
  const loaded = loadProfile(cwd);
  const profile: LocalizationProfile = loaded.profile ?? {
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
      const parsed = JSON.parse(glossaryOverride);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && k.trim() && v.trim()) {
            memory.glossary[k.trim()] = v.trim();
          }
        }
      }
    } catch {
      // Non-JSON override is still injected via prompt text when escalating
    }
  }
  return { profile, memory };
}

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

function parseCloudRepairMap(rawText: string): Map<string, string> {
  const map = new Map<string, string>();
  const cleaned = stripJsonlFences(rawText);
  for (const line of cleaned.split(/\r?\n/)) {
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
      if (neighborIdx < 0 || neighborIdx >= units.length) continue;
      const nb = units[neighborIdx];
      if (failedSet.has(nb.id) || !nb.finalTarget?.trim()) continue;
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

  const parts: string[] = [];
  if (loc.rulesText) parts.push(`<localization_rules>\n${loc.rulesText}\n</localization_rules>`);
  const escRoster = loc.characters.length
    ? formatCharacterRosterForPrompt(loc.characters, {
        activeSpeakers: failedUnits.map((u) => u.speaker).filter(Boolean),
        activeText: failedUnits.map((u) => u.originalSource).join('\n'),
      })
    : loc.characterRosterText;
  if (escRoster) parts.push(`<character_roster>\n${escRoster}\n</character_roster>`);
  if (loc.glossaryText) parts.push(`<glossary>\n${loc.glossaryText}\n</glossary>`);
  if (loc.personaText) parts.push(`<persona>\n${loc.personaText}\n</persona>`);
  if (contextSummary?.trim()) parts.push(`<context>\n${contextSummary.trim()}\n</context>`);
  if (uniqueContextRows.length > 0) {
    parts.push(`<adjacent_context>\n${uniqueContextRows.join('\n')}\n</adjacent_context>`);
  }
  parts.push(
    `Repair ONLY the ${failedUnits.length} failed lines from batch ${entry.batch_id} (track=${entry.track}). Preserve all control tags and glossary terms verbatim. Output ONLY JSONL lines with "id" and "target":\n<batch id="${entry.batch_id}" track="${entry.track}" rows="${failedUnits.length}">\n${compactFailedJsonl}\n</batch>`
  );
  return parts.join('\n\n');
}

export async function runTranslateBatches(
  deps: BatchOrchestratorDeps,
  params: TranslateBatchesParams = {}
): Promise<TranslateBatchesSummary> {
  const startedAt = Date.now();
  const { cwd, subagentManager } = deps;

  const wsPaths = resolveWorkspacePaths(cwd);
  const manifest = readJsonFileSafe<{ batches?: BatchManifestEntry[] }>(
    wsPaths.batchesManifestFile
  );
  if (!manifest || !Array.isArray(manifest.batches) || manifest.batches.length === 0) {
    throw new Error(`${WORKSPACE_BATCHES_MANIFEST_REL} missing or empty. Run vn_plan with generateBatches=true first.`);
  }

  const gate = checkCharacterConfirmationGate(cwd, {
    allowUnconfirmedCharacters: params.allowUnconfirmedCharacters,
  });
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
        '自定义技能在全量批译前必须先通过 vn_smoke_test(preTranslateProbe=true) 单条微改冒烟测试。'
    );
  }

  const planData = readJsonFileSafe<{ config?: Record<string, any> }>(wsPaths.planFile);
  const planConfig = planData?.config ?? {};
  const progressData = readJsonFileSafe<{ batches?: Record<string, any> }>(wsPaths.progressFile);
  const progressBatches = progressData?.batches ?? {};

  const wsOverride = loadWorkspaceTranslatorOverride(cwd);
  const effectiveTranslatorConfig = mergeTranslatorConfig(
    deps.translatorConfig ?? DEFAULT_LOCAL_TRANSLATOR_CONFIG,
    wsOverride,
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
  const rawPlanConcurrency = Number(planConfig.concurrency);
  const fallbackCloudConcurrency =
    Number.isFinite(rawPlanConcurrency) && rawPlanConcurrency > 0
      ? rawPlanConcurrency
      : DEFAULT_CLOUD_CONCURRENCY;
  const concurrency =
    activeMode === 'local_mt'
      ? Math.max(1, Math.min(8, Math.floor(params.concurrency ?? effectiveTranslatorConfig.concurrency)))
      : Math.max(
          1,
          Math.min(MAX_CLOUD_CONCURRENCY, Math.floor(params.concurrency ?? fallbackCloudConcurrency))
        );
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

  const usage = emptyUsage();
  const cloudUsage = emptyUsage();
  const localUsage: SubagentUsageStats & { estimated?: boolean } = emptyUsage();
  const subagentModelsCfg = resolveEffectiveSubagentModelsConfig(deps);
  const translatorModel = resolveConfiguredRoleModel(
    deps,
    'translator',
    subagentModelsCfg.roles.translator.model,
    deps.model
  );
  const translatorThinkingOverride = resolveRoleThinkingOverride(subagentModelsCfg, 'translator');
  const modelKey =
    translatorModel?.provider && translatorModel?.id
      ? `${translatorModel.provider}/${translatorModel.id}`
      : '';
  const translatorModelLabel =
    activeMode === 'local_mt' ? effectiveTranslatorConfig.model || '' : modelKey || undefined;
  const summaryRouteStats = {
    tmCache: 0,
    localMt: 0,
    cloudEscalated: 0,
    cloudSubagent: 0,
    qaFailed: 0,
  };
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

  const maybeCreateCheckpoint = async (stageLabel: string) => {
    gitLock = gitLock.then(async () => {
      try {
        const cpRes = await runVnCheckpoint(cwd, {
          action: 'save',
          stage: 'batch',
          summary: stageLabel,
        });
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

  const laneCount = Math.min(concurrency, totalTargeted);

  if (activeMode === 'local_mt') {
    const safeLoc = loadSafeLocalization(cwd, params.glossary);
    const manifestEngine = String(readManifest(cwd)?.engine || '');
    const controlPattern =
      resolveWorkspaceControlPattern(cwd, resolveHomeDir(), manifestEngine || undefined) || '';

    const tmCache = effectiveTranslatorConfig.useTmCache ? new TranslationMemoryCache() : null;
    if (tmCache) {
      tmCache.seedFromWorkspaceOutDir(cwd, safeLoc.profile, safeLoc.memory.glossary, controlPattern);
    }

    const escalateUnits = async (
      entry: BatchManifestEntry,
      units: TranslationUnit[],
      failedUnits: TranslationUnit[]
    ): Promise<void> => {
      if (cloudEscalationDisabled || failedUnits.length === 0 || poolTracker.isAborted()) return;
      if (!translatorModel && !deps.modelRuntime) {
        escalationWarning =
          escalationWarning || '未配置云端主模型，无法执行失败行云端升舱修复（已保留本地译文）。';
        return;
      }

      const repairPrompt = buildRowEscalationPrompt(
        entry,
        units,
        failedUnits,
        loc,
        params.contextSummary
      );
      try {
        const res = await subagentManager.runSubagentWithMetrics('translator', repairPrompt, {
          cwd,
          model: translatorModel,
          modelRuntime: deps.modelRuntime,
          resolveModelById: deps.resolveModelById,
          ...(translatorThinkingOverride ? { thinkingLevel: translatorThinkingOverride } : {}),
          signal: poolTracker.signal,
          sessionId: deps.sessionId,
          parentCallId: deps.parentCallId,
          recordDiagnostics: deps.recordDiagnostics,
          getKnownSecrets: deps.getKnownSecrets,
          onDelta: (d) => deps.onDelta?.('translator', d),
          onTaskUpdated: deps.onTaskUpdated,
          usageKind: 'subagent:cloud_escalation',
        });
        subagentTaskIds.push(res.taskId);
        addUsage(usage, res.metrics.usage);
        addUsage(cloudUsage, res.metrics.usage);
        const repairMap = parseCloudRepairMap(res.text);
        for (const failedUnit of failedUnits) {
          const repaired = repairMap.get(failedUnit.id);
          if (!repaired) continue;
          const rep = qaReport(
            failedUnit.originalSource,
            repaired,
            safeLoc.profile,
            safeLoc.memory.glossary,
            { controlPattern }
          );
          failedUnit.route = 'cloud_escalated';
          failedUnit.finalTarget = repaired;
          failedUnit.qaOk = !rep.blocked;
          failedUnit.qaFindings = rep.findings;
        }
      } catch (err: any) {
        if (err?.taskId) subagentTaskIds.push(String(err.taskId));
        addUsage(usage, err?.metrics?.usage);
        addUsage(cloudUsage, err?.metrics?.usage);
        const safeErr = redactSecrets(String(err?.message || err), deps.getKnownSecrets?.());
        const cls = classifySubagentError(
          safeErr,
          Boolean(deps.signal?.aborted || poolTracker.isAborted() || err?.metrics?.status === 'aborted')
        );
        if (deps.signal?.aborted) {
          poolTracker.trigger('aborted', safeErr || 'Batch translation aborted.');
          return;
        }
        if (poolTracker.isAborted()) {
          return;
        }
        if (cls.fatalForPool) {
          cloudEscalationDisabled = true;
        }
        escalationWarning = `云端升舱修复不可用（${safeErr}），已降级保留本地译文。`;
      }
    };

    const runLocalLane = async () => {
      const localClient = new LocalTranslatorClient(
        effectiveTranslatorConfig,
        deps.localFetch,
        deps.onLocalUsage
      );
      let tailContext: TranslationContextPair[] = [];

      while (true) {
        if (deps.signal?.aborted) {
          poolTracker.trigger('aborted', 'Batch translation aborted.');
          break;
        }
        if (poolTracker.isAborted()) break;
        const currentIdx = nextIndex++;
        if (currentIdx >= targeted.length) break;
        const entry = targeted[currentIdx];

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

        const translatePendingGroup = async (
          targetIndices: number[],
          targetUnits: TranslationUnit[]
        ): Promise<string | null> => {
          if (targetUnits.length === 0) return null;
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
          for (let pIdx = 0; pIdx < packets.length; pIdx++) {
            if (poolTracker.isAborted()) {
              return poolTracker.getInterrupt()?.reason || 'Batch translation aborted.';
            }
            const packet = packets[pIdx];
            packet.context.prevContext =
              effectiveTranslatorConfig.contextWindow > 0
                ? batchSlidingPairs.slice(-effectiveTranslatorConfig.contextWindow)
                : [];
            try {
              const localRes = await localClient.translatePacketWithBinarySplit(
                packet,
                poolTracker.signal
              );
              usage.input += localRes.usage.input;
              usage.output += localRes.usage.output;
              usage.totalTokens += localRes.usage.totalTokens;
              localUsage.input += localRes.usage.input;
              localUsage.output += localRes.usage.output;
              localUsage.totalTokens += localRes.usage.totalTokens;
              if (localRes.usage.estimated) {
                localUsage.estimated = true;
              }

              for (let k = 0; k < packet.units.length; k++) {
                const origIdx = targetIndices[unitCursor++];
                const rawTarget = localRes.targets[k] ?? '';
                const updated = reassembleUnit(
                  units[origIdx],
                  rawTarget,
                  safeLoc.profile,
                  safeLoc.memory.glossary,
                  { controlPattern }
                );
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
              if (deps.signal?.aborted) {
                poolTracker.trigger('aborted', safeErr || 'Batch translation aborted.');
              } else if (err instanceof LocalTranslatorEndpointError) {
                // Fail-fast: never silently fall back to full cloud translation
                poolTracker.trigger('error', safeErr);
              }
              return safeErr;
            }
          }
          return null;
        };

        const batchFailedError = await translatePendingGroup(pendingIndices, pendingUnits);

        if (batchFailedError) {
          failedBatches.push({ batchId: entry.batch_id, error: batchFailedError });
          if (poolTracker.getInterrupt()) break;
          continue;
        }

        const failedUnits = units.filter((u) => u.route === 'local_mt' && u.qaOk === false);
        if (effectiveTranslatorConfig.escalateFailedRows && failedUnits.length > 0) {
          await escalateUnits(entry, units, failedUnits);
          if (deps.signal?.aborted) {
            failedBatches.push({ batchId: entry.batch_id, error: 'Batch translation aborted.' });
            break;
          }
        }

        if (tmCache) {
          for (const unit of units) {
            if (unit.route === 'local_mt' || unit.route === 'cloud_escalated') {
              tmCache.remember(unit);
            }
          }
        }

        if (deferredDupIndices.length > 0) {
          const unresolvedIndices: number[] = [];
          const unresolvedUnits: TranslationUnit[] = [];
          for (const idx of deferredDupIndices) {
            const hit = tmCache
              ? tmCache.lookup(units[idx], safeLoc.profile, safeLoc.memory.glossary, controlPattern)
              : null;
            if (hit) {
              units[idx] = hit;
            } else {
              unresolvedIndices.push(idx);
              unresolvedUnits.push(units[idx]);
            }
          }
          if (unresolvedUnits.length > 0) {
            const dupErr = await translatePendingGroup(unresolvedIndices, unresolvedUnits);
            if (dupErr) {
              failedBatches.push({ batchId: entry.batch_id, error: dupErr });
              if (poolTracker.getInterrupt()) break;
              continue;
            }
            const dupFailedUnits = unresolvedIndices
              .map((idx) => units[idx])
              .filter((u) => u.route === 'local_mt' && u.qaOk === false);
            if (effectiveTranslatorConfig.escalateFailedRows && dupFailedUnits.length > 0) {
              await escalateUnits(entry, units, dupFailedUnits);
              if (deps.signal?.aborted || poolTracker.isAborted()) {
                failedBatches.push({
                  batchId: entry.batch_id,
                  error: poolTracker.getInterrupt()?.reason || 'Batch translation aborted.',
                });
                break;
              }
            }
            if (tmCache) {
              for (const idx of unresolvedIndices) {
                const unit = units[idx];
                if (unit.route === 'local_mt' || unit.route === 'cloud_escalated') {
                  tmCache.remember(unit);
                }
              }
            }
          }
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

          deps.onBatchProgress?.({
            type: 'checkin',
            batchId: entry.batch_id,
            completed: succeededBatchIds.length,
            total: totalTargeted,
            status: 'saved_pending_qa',
            timestamp: new Date().toISOString(),
          });

          if (checkpointInterval > 0 && succeededBatchIds.length - lastCheckpointAtCount >= checkpointInterval) {
            lastCheckpointAtCount = succeededBatchIds.length;
            await maybeCreateCheckpoint(`saved ${succeededBatchIds.length}/${totalTargeted} batches`);
          }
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

    if (checkpointInterval > 0 && succeededBatchIds.length > lastCheckpointAtCount) {
      await maybeCreateCheckpoint(`completed run: ${succeededBatchIds.length} batches saved (pending-qa)`);
    }

    const interruptInfo = poolTracker.getInterrupt();
    const interrupted = Boolean(interruptInfo || deps.signal?.aborted);
    const remainingPending = Math.max(0, totalTargeted - succeededBatchIds.length - failedBatches.length);

    return {
      ok: failedBatches.length === 0 && !interrupted && remainingPending === 0,
      mode: 'local_mt',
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
      succeededBatchIds,
      failedBatches,
      ...(checkpointCommit ? { checkpointCommit } : {}),
      ...(checkpointWarning ? { checkpointWarning } : {}),
      ...(subagentTaskIds.length > 0 ? { subagentTaskIds } : {}),
      ...(interrupted
        ? {
            interrupted: true,
            interruptKind: interruptInfo?.kind ?? 'aborted',
            interruptReason: interruptInfo?.reason ?? 'Local translation interrupted.',
            resumable: remainingPending > 0 || failedBatches.length > 0,
          }
        : {}),
    };
  }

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
        if (deps.signal?.aborted) {
          poolTracker.trigger('aborted', 'Batch translation aborted.');
          break;
        }
        if (poolTracker.isAborted()) {
          break;
        }
        const currentIdx = nextIndex++;
        if (currentIdx >= targeted.length) break;
        const entry = targeted[currentIdx];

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
            if (deps.signal?.aborted) {
              poolTracker.trigger('aborted', 'Batch translation aborted.');
            }
            break;
          }
          if (attempt > 0) {
            laneSession = await openRotatedSession();
          }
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
            lastError = redactSecrets(String(err?.message || err), deps.getKnownSecrets?.());
            const cls = classifySubagentError(
              lastError,
              Boolean(deps.signal?.aborted || err?.metrics?.status === 'aborted')
            );
            lastErrorKind = cls.kind;
            if (deps.signal?.aborted || cls.fatalForPool) {
              const kind: SubagentInterruptKind = deps.signal?.aborted ? 'aborted' : cls.kind;
              const reason = lastError || 'Batch translation interrupted.';
              poolTracker.trigger(kind, reason);
              failedBatches.push({ batchId: entry.batch_id, error: reason, errorKind: kind });
              recordedFailure = true;
              break;
            }
            if (cls.kind === 'content_blocked') {
              break;
            }
            continue;
          }

          try {
            const batchRouteStats: BatchRouteStats = {
              tm_cache: 0,
              local_mt: 0,
              cloud_escalated: 0,
              cloud_subagent: sourceRows.length,
              qa_failed: 0,
            };
            checkinVnBatch(cwd, entry.batch_id, {
              raw: runRes.text,
              model: modelKey,
              sessionSeq: laneSessionSeq,
              mode: 'cloud_subagent',
              routeStats: batchRouteStats,
            });
            summaryRouteStats.cloudSubagent += sourceRows.length;
            checkedIn = true;
            laneUsedTokens += batchCost;
            totalSourceTokens += Number(entry.estimated_source_tokens || 0);
            succeededBatchIds.push(entry.batch_id);
            subagentManager.markTaskProgress(
              cwd,
              runRes.taskId,
              `保存批次 ${entry.batch_id}`,
              wsPaths.batchOutRel(entry.batch_id)
            );

            // Update adjacent context tail using newly persisted .papercup/tmp/work/out/batch_xxx.jsonl
            const outFile = wsPaths.batchOutFile(entry.batch_id);
            if (fs.existsSync(outFile)) {
              const persisted = readJsonlRecords(outFile);
              tailPairs = persisted.slice(-TAIL_PAIR_LIMIT).map((r) => ({
                ...(r.speaker ? { speaker: String(r.speaker) } : {}),
                source: String(r.source ?? ''),
                target: String(r.target ?? ''),
              }));
            }

            deps.onBatchProgress?.({
              type: 'checkin',
              batchId: entry.batch_id,
              completed: succeededBatchIds.length,
              total: totalTargeted,
              status: 'saved_pending_qa',
              timestamp: new Date().toISOString(),
            });

            if (checkpointInterval > 0 && succeededBatchIds.length - lastCheckpointAtCount >= checkpointInterval) {
              lastCheckpointAtCount = succeededBatchIds.length;
              await maybeCreateCheckpoint(`saved ${succeededBatchIds.length}/${totalTargeted} batches`);
            }
            break;
          } catch (err: any) {
            lastError = redactSecrets(
              String(err?.message || err).trim() || 'checkin validation failed',
              deps.getKnownSecrets?.()
            );
            const cls = classifySubagentError(lastError, false);
            lastErrorKind = cls.kind;
            if (cls.kind === 'content_blocked') {
              break;
            }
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
        if (poolTracker.getInterrupt()) {
          break;
        }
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

  if (checkpointInterval > 0 && succeededBatchIds.length > lastCheckpointAtCount) {
    await maybeCreateCheckpoint(`completed run: ${succeededBatchIds.length} batches saved (pending-qa)`);
  }

  const interruptInfo = poolTracker.getInterrupt();
  const interrupted = Boolean(interruptInfo || deps.signal?.aborted);
  const remainingPending = Math.max(0, totalTargeted - succeededBatchIds.length - failedBatches.length);

  const contentBlockedIds = failedBatches
    .filter((f) => f.errorKind === 'content_blocked')
    .map((f) => f.batchId);
  const contentBlockedHint = contentBlockedIds.length
    ? `批次 ${contentBlockedIds.join('、')} 触发了模型/网关内容审查拒答（content_blocked）。若作品属全年龄向或疑似误拒，请精简 contextSummary（移除多余年龄/年级或敏感修饰词）或切换本地翻译模型后仅对失败批次重试，避免同上下文反复重试空耗额度。`
    : undefined;

  return {
    ok: failedBatches.length === 0 && !interrupted && remainingPending === 0,
    mode: 'cloud_subagent',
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
          interruptReason: interruptInfo?.reason ?? 'Batch translation interrupted.',
          resumable: remainingPending > 0 || failedBatches.length > 0,
        }
      : {}),
  };
}

function batchCostValue(entry: BatchManifestEntry): number {
  const withMargin = Number(entry.estimated_tokens_with_margin);
  if (Number.isFinite(withMargin) && withMargin > 0) return withMargin;
  const raw = Number(entry.estimated_source_tokens);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return 1;
}

function normalizeRoleTierValue(raw: unknown): CharacterRoleTier | undefined {
  if (typeof raw !== 'string') return undefined;
  const low = raw.trim().toLowerCase();
  if (low === 'main' || low === 'supporting' || low === 'minor') return low;
  return undefined;
}

function summarizeChunkText(summary: StoryMapChunkSummary): string {
  if (typeof summary.summary === 'string' && summary.summary.trim()) {
    return summary.summary.trim();
  }
  if (typeof summary.events === 'string' && summary.events.trim()) {
    return summary.events.trim();
  }
  if (Array.isArray(summary.events) && summary.events.length > 0) {
    return summary.events
      .map((e) => String(e ?? '').trim())
      .filter(Boolean)
      .join('；');
  }
  return '';
}

function hasUsableChunkSummary(summary: StoryMapChunkSummary | undefined): boolean {
  if (!summary) return false;
  return summarizeChunkText(summary).length > 0;
}

function formatSourceRowsJsonl(rows: ReadonlyArray<{ id: string; file?: string; line: number; scene: string; speaker: string; source: string }>): string {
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

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((v) => String(v ?? '').trim()).filter(Boolean);
}

function normalizeChunkSummaryResponse(
  chunk: StoryMapChunk,
  rawText: string
): StoryMapChunkSummary {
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
  const summaryText =
    typeof parsed.summary === 'string' && parsed.summary.trim()
      ? parsed.summary.trim()
      : eventsList.join('；') || rawText.trim();
  const activeCharacters = Array.from(
    new Set([
      ...normalizeStringArray(parsed.activeCharacters),
      ...normalizeStringArray(parsed.charactersPresent),
    ])
  );
  const branchOrTwistHints = normalizeStringArray(parsed.branchOrTwistHints);
  const entryState = typeof parsed.entryState === 'string' ? parsed.entryState.trim() : '';
  const exitState = typeof parsed.exitState === 'string' ? parsed.exitState.trim() : '';
  const branchHint = typeof parsed.branchHint === 'string' ? parsed.branchHint.trim() : '';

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
    ...(activeCharacters.length > 0
      ? { activeCharacters, charactersPresent: activeCharacters }
      : {}),
    ...(parsed.characterMoments !== undefined ? { characterMoments: parsed.characterMoments } : {}),
    ...(parsed.addressingCues !== undefined ? { addressingCues: parsed.addressingCues } : {}),
    ...(parsed.speechCues !== undefined ? { speechCues: parsed.speechCues } : {}),
    ...(branchOrTwistHints.length > 0 ? { branchOrTwistHints } : {}),
    ...(branchHint ? { branchHint } : {}),
    updatedAt: new Date().toISOString(),
  };
}

function buildSkeletonView(summary: StoryMapChunkSummary): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: summary.chunkId,
    file: summary.file,
    ...(summary.scenes?.length ? { scenes: summary.scenes } : {}),
    summary: summarizeChunkText(summary),
  };
  if (summary.entryState) out.entryState = summary.entryState;
  if (summary.exitState) out.exitState = summary.exitState;
  const chars = summary.activeCharacters?.length
    ? summary.activeCharacters
    : summary.charactersPresent ?? [];
  if (chars.length > 0) out.activeCharacters = chars;
  if (summary.branchOrTwistHints?.length) out.branchOrTwistHints = summary.branchOrTwistHints;
  if (summary.branchHint) out.branchHint = summary.branchHint;
  return out;
}

function expandChunkIds(
  rawIds: unknown,
  arcToChunkIds: ReadonlyMap<string, string[]>,
  validChunkIds: ReadonlySet<string>
): string[] {
  const list = normalizeStringArray(rawIds);
  const out: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string) => {
    const expanded = arcToChunkIds.get(id);
    if (expanded && expanded.length > 0) {
      for (const child of expanded) {
        addId(child);
      }
      return;
    }
    if (!seen.has(id) && (validChunkIds.size === 0 || validChunkIds.has(id))) {
      seen.add(id);
      out.push(id);
    }
  };
  for (const id of list) {
    addId(id);
  }
  return out;
}

function normalizeStoryTreeResponse(
  rawText: string,
  orderedSummaries: readonly StoryMapChunkSummary[],
  arcToChunkIds: ReadonlyMap<string, string[]>
): NonNullable<StoryTreeFile['tree']> {
  const chunkById = new Map<string, StoryMapChunkSummary>();
  const validChunkIds = new Set<string>();
  for (const s of orderedSummaries) {
    chunkById.set(s.chunkId, s);
    validChunkIds.add(s.chunkId);
  }

  const parsed = parseStrictJsonObject(rawText);
  const rawBranches: Record<string, any>[] = [];
  let rootBranch = 'common';

  if (parsed) {
    if (typeof parsed.rootBranch === 'string' && parsed.rootBranch.trim()) {
      rootBranch = parsed.rootBranch.trim();
    }
    if (parsed.common && typeof parsed.common === 'object' && !Array.isArray(parsed.common)) {
      const commonObj = parsed.common as Record<string, any>;
      rawBranches.push({
        branchId: typeof commonObj.branchId === 'string' && commonObj.branchId.trim() ? commonObj.branchId.trim() : rootBranch,
        name: typeof commonObj.name === 'string' && commonObj.name.trim() ? commonObj.name.trim() : '共通线',
        parentBranchId: null,
        ...commonObj,
      });
    }
    if (Array.isArray(parsed.branches)) {
      for (const b of parsed.branches) {
        if (b && typeof b === 'object' && !Array.isArray(b)) {
          rawBranches.push(b as Record<string, any>);
        }
      }
    }
  }

  const branches: StoryTreeBranch[] = [];
  const seenBranchIds = new Set<string>();

  for (let i = 0; i < rawBranches.length; i++) {
    const rb = rawBranches[i];
    const branchId =
      typeof rb.branchId === 'string' && rb.branchId.trim()
        ? rb.branchId.trim()
        : typeof rb.id === 'string' && rb.id.trim()
          ? rb.id.trim()
          : i === 0
            ? rootBranch
            : `branch_${i}`;
    if (seenBranchIds.has(branchId)) continue;
    seenBranchIds.add(branchId);

    const name =
      typeof rb.name === 'string' && rb.name.trim()
        ? rb.name.trim()
        : branchId === rootBranch
          ? '共通线'
          : branchId;

    const nodes: StoryTreeNode[] = [];
    const branchChunkIds = new Set<string>(expandChunkIds(rb.chunkIds, arcToChunkIds, validChunkIds));
    const branchFiles = new Set<string>(normalizeStringArray(rb.files));

    if (Array.isArray(rb.nodes)) {
      for (let nIdx = 0; nIdx < rb.nodes.length; nIdx++) {
        const rn = rb.nodes[nIdx];
        if (!rn || typeof rn !== 'object') continue;
        const nodeId =
          typeof rn.nodeId === 'string' && rn.nodeId.trim()
            ? rn.nodeId.trim()
            : typeof rn.id === 'string' && rn.id.trim()
              ? rn.id.trim()
              : `${branchId}_node_${nIdx + 1}`;
        const nChunkIds = expandChunkIds(rn.chunkIds, arcToChunkIds, validChunkIds);
        const nFiles = new Set<string>(normalizeStringArray(rn.files));
        const nScenes = new Set<string>(normalizeStringArray(rn.scenes));
        for (const cid of nChunkIds) {
          branchChunkIds.add(cid);
          const ch = chunkById.get(cid);
          if (ch) {
            if (ch.file) {
              nFiles.add(ch.file);
              branchFiles.add(ch.file);
            }
            for (const sc of ch.scenes ?? []) {
              if (sc) nScenes.add(sc);
            }
          }
        }
        const nSummary =
          typeof rn.summary === 'string' && rn.summary.trim()
            ? rn.summary.trim()
            : nChunkIds
                .map((cid) => {
                  const ch = chunkById.get(cid);
                  return ch ? summarizeChunkText(ch) : '';
                })
                .filter(Boolean)
                .join(' ');
        nodes.push({
          nodeId,
          ...(typeof rn.title === 'string' && rn.title.trim() ? { title: rn.title.trim() } : {}),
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

    let forkAfterChunkId: string | null | undefined;
    if (typeof rb.forkAfterChunkId === 'string' && rb.forkAfterChunkId.trim()) {
      const expanded = expandChunkIds([rb.forkAfterChunkId.trim()], arcToChunkIds, validChunkIds);
      forkAfterChunkId = expanded.length > 0 ? expanded[expanded.length - 1] : rb.forkAfterChunkId.trim();
    } else if (rb.forkAfterChunkId === null) {
      forkAfterChunkId = null;
    }

    const parentBranchId =
      branchId === rootBranch
        ? null
        : typeof rb.parentBranchId === 'string' && rb.parentBranchId.trim()
          ? rb.parentBranchId.trim()
          : rb.parentBranchId === null
            ? null
            : rootBranch;

    branches.push({
      branchId,
      name,
      parentBranchId,
      ...(forkAfterChunkId !== undefined ? { forkAfterChunkId } : {}),
      ...(typeof rb.forkAfterNodeId === 'string' && rb.forkAfterNodeId.trim()
        ? { forkAfterNodeId: rb.forkAfterNodeId.trim() }
        : rb.forkAfterNodeId === null
          ? { forkAfterNodeId: null }
          : {}),
      ...(typeof rb.summary === 'string' && rb.summary.trim() ? { summary: rb.summary.trim() } : {}),
      chunkIds: Array.from(branchChunkIds),
      ...(branchFiles.size > 0 ? { files: Array.from(branchFiles) } : {}),
      ...(nodes.length > 0 ? { nodes } : {}),
    });
  }

  if (branches.length === 0) {
    const allChunkIds = orderedSummaries.map((s) => s.chunkId);
    const allFiles = Array.from(new Set(orderedSummaries.map((s) => s.file).filter(Boolean)));
    branches.push({
      branchId: 'common',
      name: '共通线',
      parentBranchId: null,
      chunkIds: allChunkIds,
      files: allFiles,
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
  if (parsed.personas && typeof parsed.personas === 'object' && !Array.isArray(parsed.personas)) {
    return parsed.personas as Record<string, unknown>;
  }
  if (parsed.persona && typeof parsed.persona === 'object' && !Array.isArray(parsed.persona)) {
    return parsed.persona as Record<string, unknown>;
  }
  if (parsed.characters && typeof parsed.characters === 'object' && !Array.isArray(parsed.characters)) {
    return parsed.characters as Record<string, unknown>;
  }
  return parsed;
}

function mergeBranchPersonaDelta(
  target: Record<string, unknown>,
  branchId: string,
  delta: Record<string, unknown>
): void {
  for (const [charName, rawVal] of Object.entries(delta)) {
    const key = charName.trim();
    if (!key || !rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
    const patch = rawVal as Record<string, any>;
    const existingRaw = target[key];

    const tagBranchEntries = (arr: unknown): any[] => {
      if (!Array.isArray(arr)) return [];
      return arr
        .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
        .map((item) => {
          const obj = item as Record<string, any>;
          return {
            ...obj,
            branch: typeof obj.branch === 'string' && obj.branch.trim() ? obj.branch.trim() : branchId,
          };
        });
    };

    const nextStages = tagBranchEntries(patch.stages);
    const nextTwists = tagBranchEntries(patch.twists);

    if (!existingRaw || typeof existingRaw !== 'object' || Array.isArray(existingRaw)) {
      target[key] = {
        ...patch,
        ...(nextStages.length > 0 ? { stages: nextStages } : {}),
        ...(nextTwists.length > 0 ? { twists: nextTwists } : {}),
      };
      continue;
    }

    const baseObj = existingRaw as Record<string, any>;
    const mergedStages = [...(Array.isArray(baseObj.stages) ? baseObj.stages : []), ...nextStages];
    const mergedTwists = [...(Array.isArray(baseObj.twists) ? baseObj.twists : []), ...nextTwists];
    const mergedAddressMap =
      patch.addressMap && typeof patch.addressMap === 'object' && !Array.isArray(patch.addressMap)
        ? {
            ...(baseObj.addressMap && typeof baseObj.addressMap === 'object' ? baseObj.addressMap : {}),
            ...patch.addressMap,
          }
        : baseObj.addressMap;
    const mergedSamples = Array.from(
      new Set([
        ...normalizeStringArray(baseObj.sampleLines),
        ...normalizeStringArray(patch.sampleLines),
      ])
    ).slice(0, 4);

    target[key] = {
      ...baseObj,
      ...(mergedAddressMap ? { addressMap: mergedAddressMap } : {}),
      ...(mergedSamples.length > 0 ? { sampleLines: mergedSamples } : {}),
      stages: mergedStages,
      twists: mergedTwists,
    };
  }
}

export async function runBuildPersona(
  deps: BatchOrchestratorDeps,
  params: BuildPersonaParams = {}
): Promise<BuildPersonaSummary> {
  const startedAt = Date.now();
  const { cwd, subagentManager } = deps;
  const usage = emptyUsage();
  const subagentTaskIds: string[] = [];

  const wsPaths = resolveWorkspacePaths(cwd);
  // Source-only hard isolation: ONLY read .papercup/data/build/scenario.jsonl (NEVER results/ or work/out/)
  const scenarioBuildFile = wsPaths.buildTrackFile('scenario');
  if (!fs.existsSync(scenarioBuildFile) || isSymlinkPath(scenarioBuildFile)) {
    throw new Error(
      `Missing source track ${scenarioBuildFile}. Run vn_classify or vn_adapter_run(action="extract") first.`
    );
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
  const sceneSummarizerThinkingOverride = resolveRoleThinkingOverride(
    subagentModelsCfg,
    'scene-summarizer'
  );
  const modelLabel = formatModelLabel(storyAnalystModel);

  const maxChunkLines = Math.max(
    1,
    Math.min(500, Math.floor(params.maxChunkLines ?? qaEnhanceCfg.maxMapChunkLines))
  );

  const planData = readJsonFileSafe<{ config?: Record<string, any> }>(wsPaths.planFile);
  const rawPlanConcurrency = Number(planData?.config?.concurrency);
  const fallbackConcurrency =
    Number.isFinite(rawPlanConcurrency) && rawPlanConcurrency > 0
      ? rawPlanConcurrency
      : DEFAULT_CLOUD_CONCURRENCY;
  const concurrency = Math.max(
    1,
    Math.min(MAX_CLOUD_CONCURRENCY, Math.floor(params.concurrency ?? fallbackConcurrency))
  );

  // partitionScenarioForStoryMap projects ONLY { id, file, line, scene, speaker, source } (no target!)
  const chunks = partitionScenarioForStoryMap(rawScenarioRows, {
    maxLines: maxChunkLines,
    ...(params.maxSourceTokens !== undefined ? { maxSourceTokens: params.maxSourceTokens } : {}),
    ...(params.overlapLines !== undefined ? { overlapLines: params.overlapLines } : {}),
  });
  const projectedRows = chunks.flatMap((c) => c.rows);
  const speakerStats = computeSpeakerStats(
    projectedRows.map((r) => ({
      id: r.id,
      file: r.file,
      line: r.line,
      scene: r.scene,
      speaker: r.speaker,
      source: r.source,
    }))
  );
  const sortedFiles = Array.from(new Set(chunks.map((c) => c.file).filter(Boolean))).sort(
    compareNaturalStrings
  );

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
    : {
        schema: 1,
        worldPrimer: '',
        initialTiers: {},
        chunks: {},
        updatedAt: new Date().toISOString(),
      };

  const makeEarlyReturn = (overrides: Partial<BuildPersonaSummary>): BuildPersonaSummary => ({
    ok: false,
    storyTreePath: WORKSPACE_STORY_TREE_REL,
    personaPath: WORKSPACE_PERSONA_REL,
    totalSourceRows: projectedRows.length,
    totalChunks: chunks.length,
    stage0Cached: false,
    stage1ReusedChunks: 0,
    stage1ProcessedChunks: 0,
    stage1FailedChunks: 0,
    stage1PendingChunks: chunks.length,
    stage2HierarchicalFold: false,
    stage2FoldRounds: 0,
    stage2BranchCount: storyTree.tree?.branches?.length ?? 0,
    stage3CharacterCount: 0,
    stage3MultiPass: false,
    ...(modelLabel ? { model: modelLabel } : {}),
    durationMs: Date.now() - startedAt,
    usage,
    ...(subagentTaskIds.length > 0 ? { subagentTaskIds } : {}),
    ...overrides,
  });

  // -------------------------------------------------------------------------
  // Stage 0: World Primer & initial character tier hints (single story-analyst)
  // -------------------------------------------------------------------------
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

  let stage0Cached = false;
  if (!params.force && storyTree.worldPrimer.trim() && storyTree.stage0Digest === stage0Digest) {
    stage0Cached = true;
  } else {
    if (deps.signal?.aborted) {
      return makeEarlyReturn({
        interrupted: true,
        interruptKind: 'aborted',
        interruptReason: 'Build persona aborted before Stage 0.',
        resumable: true,
      });
    }
    const speakerStatsText = JSON.stringify(
      speakerStats.slice(0, 50).map((s) => ({
        speaker: s.speaker,
        lineCount: s.lineCount,
        fileCount: s.fileCount,
        samples: s.sampleOpeningLines,
      })),
      null,
      2
    );
    const stage0Prompt = [
      'TASK: STAGE_0_WORLD_PRIMER',
      loc.characterRosterText ? `<character_roster>\n${loc.characterRosterText}\n</character_roster>` : '',
      loc.glossaryText ? `<glossary>\n${loc.glossaryText}\n</glossary>` : '',
      `<script_files count="${sortedFiles.length}">\n${sortedFiles.slice(0, 200).join('\n')}\n</script_files>`,
      `<speaker_stats>\n${speakerStatsText}\n</speaker_stats>`,
      `<opening_source_lines count="${openingRows.length}">\n${formatSourceRowsJsonl(openingRows)}\n</opening_source_lines>`,
      'Produce STRICT JSON ONLY: {"worldPrimer": "150-350 Chinese chars summarizing world setting, premise, protagonist role, and key factions/locations", "initialTiers": {"<characterName>": "main" | "supporting" | "minor"}}.',
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const res = await subagentManager.runSubagentWithMetrics('story-analyst', stage0Prompt, {
        cwd,
        model: storyAnalystModel,
        modelRuntime: deps.modelRuntime,
        resolveModelById: deps.resolveModelById,
        ...(storyAnalystThinkingOverride ? { thinkingLevel: storyAnalystThinkingOverride } : {}),
        signal: deps.signal,
        sessionId: deps.sessionId,
        parentCallId: deps.parentCallId,
        recordDiagnostics: deps.recordDiagnostics,
        getKnownSecrets: deps.getKnownSecrets,
        onDelta: (d) => deps.onDelta?.('story-analyst', d),
        onTaskUpdated: deps.onTaskUpdated,
        usageKind: 'subagent:story-analyst',
      });
      subagentTaskIds.push(res.taskId);
      addUsage(usage, res.metrics.usage);
      const parsed = parseStrictJsonObject(res.text);
      const primer =
        typeof parsed?.worldPrimer === 'string' && parsed.worldPrimer.trim()
          ? parsed.worldPrimer.trim()
          : typeof parsed?.world_primer === 'string' && parsed.world_primer.trim()
            ? parsed.world_primer.trim()
            : res.text.trim();
      const rawTiers =
        parsed?.initialTiers && typeof parsed.initialTiers === 'object' && !Array.isArray(parsed.initialTiers)
          ? (parsed.initialTiers as Record<string, unknown>)
          : parsed?.initial_tiers && typeof parsed.initial_tiers === 'object' && !Array.isArray(parsed.initial_tiers)
            ? (parsed.initial_tiers as Record<string, unknown>)
            : {};
      const tiers: Record<string, CharacterRoleTier> = {};
      for (const [k, v] of Object.entries(rawTiers)) {
        const tier = normalizeRoleTierValue(v);
        if (k.trim() && tier) tiers[k.trim()] = tier;
      }
      storyTree.worldPrimer = primer;
      storyTree.initialTiers = tiers;
      storyTree.stage0Digest = stage0Digest;
      storyTree.updatedAt = new Date().toISOString();
      writeStoryTreeFile(cwd, storyTree);
    } catch (err: any) {
      if (err?.taskId) subagentTaskIds.push(String(err.taskId));
      addUsage(usage, err?.metrics?.usage);
      const safeErr = redactSecrets(String(err?.message || err), deps.getKnownSecrets?.());
      const cls = classifySubagentError(
        safeErr,
        Boolean(deps.signal?.aborted || err?.metrics?.status === 'aborted')
      );
      return makeEarlyReturn({
        interrupted: true,
        interruptKind: deps.signal?.aborted ? 'aborted' : cls.kind,
        interruptReason: `Stage 0 failed: ${safeErr}`,
        resumable: true,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Stage 1: Concurrent scene-summarizer pool with fixed prefix & resume cache
  // -------------------------------------------------------------------------
  const tierLines = Object.entries(storyTree.initialTiers)
    .map(([name, tier]) => `${name}: ${tier}`)
    .join('\n');
  const fixedStage1Prefix = [
    `<world_primer>\n${storyTree.worldPrimer || '(empty)'}\n</world_primer>`,
    tierLines ? `<initial_character_tiers>\n${tierLines}\n</initial_character_tiers>` : '',
    loc.characterRosterText ? `<character_roster>\n${loc.characterRosterText}\n</character_roster>` : '',
    loc.glossaryText ? `<glossary>\n${loc.glossaryText}\n</glossary>` : '',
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
  let stage1ReusedChunks = 0;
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
    const snapshot: StoryTreeFile = {
      ...storyTree,
      chunks: { ...storyTree.chunks },
      initialTiers: { ...storyTree.initialTiers },
    };
    treeWriteLock = treeWriteLock.then(() => {
      writeStoryTreeFile(cwd, snapshot);
    });
    return treeWriteLock;
  };

  if (prunedOldChunks) {
    void enqueuePersistTree();
  }

  let stage1ProcessedChunks = 0;
  let stage1FailedChunks = 0;
  let chunkCursor = 0;
  const stage1Tracker = createPoolInterruptTracker(deps.signal);

  const runStage1Worker = async () => {
    while (true) {
      if (deps.signal?.aborted) {
        stage1Tracker.trigger('aborted', 'Build persona Stage 1 aborted.');
        break;
      }
      if (stage1Tracker.isAborted()) break;
      const idx = chunkCursor++;
      if (idx >= todoChunks.length) break;
      const chunk = todoChunks[idx];

      const overlapBlock =
        chunk.prevOverlap.length > 0
          ? `<prev_overlap note="context only, do not re-summarize">\n${formatSourceRowsJsonl(chunk.prevOverlap)}\n</prev_overlap>`
          : '';
      const chunkPrompt = [
        fixedStage1Prefix,
        overlapBlock,
        `<source_chunk id="${chunk.chunkId}" file="${chunk.file}" scenes="${chunk.scenes.join(',')}" lines="${chunk.lineRange[0]}-${chunk.lineRange[1]}">\n${formatSourceRowsJsonl(chunk.rows)}\n</source_chunk>`,
        'Summarize this read-only source chunk as STRICT JSON ONLY: {"events": [...], "entryState": "...", "exitState": "...", "activeCharacters": [...], "characterMoments": [...], "addressingCues": [...], "speechCues": [...], "branchOrTwistHints": [...]}.',
      ]
        .filter(Boolean)
        .join('\n\n');

      try {
        const res = await subagentManager.runSubagentWithMetrics('scene-summarizer', chunkPrompt, {
          cwd,
          model: sceneSummarizerModel,
          modelRuntime: deps.modelRuntime,
          resolveModelById: deps.resolveModelById,
          ...(sceneSummarizerThinkingOverride ? { thinkingLevel: sceneSummarizerThinkingOverride } : {}),
          signal: stage1Tracker.signal,
          sessionId: deps.sessionId,
          parentCallId: deps.parentCallId,
          recordDiagnostics: deps.recordDiagnostics,
          getKnownSecrets: deps.getKnownSecrets,
          onDelta: (d) => deps.onDelta?.('scene-summarizer', d),
          onTaskUpdated: deps.onTaskUpdated,
          usageKind: 'subagent:scene-summarizer',
        });
        subagentTaskIds.push(res.taskId);
        addUsage(usage, res.metrics.usage);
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
        if (err?.taskId) subagentTaskIds.push(String(err.taskId));
        addUsage(usage, err?.metrics?.usage);
        const safeErr = redactSecrets(String(err?.message || err), deps.getKnownSecrets?.());
        const cls = classifySubagentError(
          safeErr,
          Boolean(deps.signal?.aborted || err?.metrics?.status === 'aborted')
        );
        stage1FailedChunks++;
        if (deps.signal?.aborted || cls.fatalForPool) {
          const kind: SubagentInterruptKind = deps.signal?.aborted ? 'aborted' : cls.kind;
          stage1Tracker.trigger(kind, safeErr || 'Build persona Stage 1 interrupted.');
          break;
        }
      }
    }
  };

  try {
    if (todoChunks.length > 0) {
      await Promise.all(
        Array.from({ length: Math.min(concurrency, todoChunks.length) }, () => runStage1Worker())
      );
    }
  } finally {
    stage1Tracker.cleanup();
    await treeWriteLock;
  }

  const stage1PendingChunks = Math.max(0, todoChunks.length - stage1ProcessedChunks);
  const stage1Interrupt = stage1Tracker.getInterrupt();
  if (stage1Interrupt || deps.signal?.aborted || stage1PendingChunks > 0 || stage1FailedChunks > 0) {
    return makeEarlyReturn({
      stage0Cached,
      stage1ReusedChunks,
      stage1ProcessedChunks,
      stage1FailedChunks,
      stage1PendingChunks,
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

  // -------------------------------------------------------------------------
  // Stage 2: Story Tree (direct OR iterative hierarchical Arc Merge folding)
  // -------------------------------------------------------------------------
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
    JSON.stringify({
      stage0Digest,
      chunks: orderedSummaries.map((s) => [s.chunkId, s.contentHash]),
      willFold,
      foldOpts,
      bucketOpts,
    })
  );
  const existingTreeCoversAllChunks = (() => {
    if (!storyTree.tree || !Array.isArray(storyTree.tree.branches) || storyTree.tree.branches.length === 0) {
      return false;
    }
    const covered = new Set<string>();
    for (const b of storyTree.tree.branches) {
      for (const cid of b.chunkIds ?? []) covered.add(cid);
      for (const n of b.nodes ?? []) {
        for (const cid of n.chunkIds ?? []) covered.add(cid);
      }
    }
    return orderedSummaries.every((s) => covered.has(s.chunkId));
  })();
  const hasExplicitFoldOverrides =
    Object.keys(foldOpts).length > 0 || Object.keys(bucketOpts).length > 0;
  const legacyTreeCompatible =
    !storyTree.stage2Digest &&
    existingTreeCoversAllChunks &&
    !hasExplicitFoldOverrides &&
    (!willFold || (Array.isArray(storyTree.arcs) && storyTree.arcs.length > 0));

  let stage2Cached = false;
  let stage2HierarchicalFold = false;
  let stage2FoldRounds = 0;

  if (
    !params.force &&
    storyTree.tree &&
    Array.isArray(storyTree.tree.branches) &&
    storyTree.tree.branches.length > 0 &&
    (storyTree.stage2Digest === stage2Digest || legacyTreeCompatible)
  ) {
    stage2Cached = true;
    stage2HierarchicalFold = Boolean(storyTree.arcs && storyTree.arcs.length > 0);
    if (storyTree.stage2Digest !== stage2Digest) {
      storyTree.stage2Digest = stage2Digest;
      storyTree.updatedAt = new Date().toISOString();
      writeStoryTreeFile(cwd, storyTree);
    }
  } else {
  let currentForTree: StoryMapChunkSummary[] = orderedSummaries;
  const arcToChunkIds = new Map<string, string[]>();
  let latestArcs: StoryArcNode[] = [];

  if (needsHierarchicalFold(currentForTree, foldOpts)) {
    stage2HierarchicalFold = true;
    while (needsHierarchicalFold(currentForTree, foldOpts) && stage2FoldRounds < 6) {
      const buckets = bucketSummariesForFold(currentForTree, bucketOpts);
      if (buckets.length === 0 || (stage2FoldRounds > 0 && buckets.length >= currentForTree.length)) {
        break;
      }
      stage2FoldRounds++;
      const roundNum = stage2FoldRounds;
      const foldedResults: Array<{ arc: StoryArcNode; summary: StoryMapChunkSummary } | null> = new Array(
        buckets.length
      ).fill(null);
      let bucketCursor = 0;
      const foldTracker = createPoolInterruptTracker(deps.signal);
      let foldFailed = 0;

      const runFoldWorker = async () => {
        while (true) {
          if (deps.signal?.aborted) {
            foldTracker.trigger('aborted', 'Build persona Stage 2 fold aborted.');
            break;
          }
          if (foldTracker.isAborted()) break;
          const bIdx = bucketCursor++;
          if (bIdx >= buckets.length) break;
          const bucket = buckets[bIdx];
          const arcId = `arc_r${roundNum}_${String(bIdx + 1).padStart(4, '0')}`;

          const foldPrompt = [
            'TASK: STAGE_2_ARC_MERGE',
            `<world_primer>\n${storyTree.worldPrimer || '(empty)'}\n</world_primer>`,
            loc.characterRosterText ? `<character_roster>\n${loc.characterRosterText}\n</character_roster>` : '',
            `<arc_bucket id="${arcId}" prefix="${bucket.prefix}" files="${bucket.files.join(',')}">\n${JSON.stringify(bucket.summaries.map(buildSkeletonView), null, 2)}\n</arc_bucket>`,
            'Fold these sequential summaries into ONE deduplicated arc summary, accurately chaining entryState (from first item) -> exitState (from last item) and preserving branch/twist hints. Return STRICT JSON ONLY: {"title": "...", "summary": "...", "events": [...], "entryState": "...", "exitState": "...", "activeCharacters": [...], "branchHint": "...", "branchOrTwistHints": [...]}.',
          ]
            .filter(Boolean)
            .join('\n\n');

          try {
            const res = await subagentManager.runSubagentWithMetrics('story-analyst', foldPrompt, {
              cwd,
              model: storyAnalystModel,
              modelRuntime: deps.modelRuntime,
              resolveModelById: deps.resolveModelById,
              ...(storyAnalystThinkingOverride ? { thinkingLevel: storyAnalystThinkingOverride } : {}),
              signal: foldTracker.signal,
              sessionId: deps.sessionId,
              parentCallId: deps.parentCallId,
              recordDiagnostics: deps.recordDiagnostics,
              getKnownSecrets: deps.getKnownSecrets,
              onDelta: (d) => deps.onDelta?.('story-analyst', d),
              onTaskUpdated: deps.onTaskUpdated,
              usageKind: 'subagent:story-analyst',
            });
            subagentTaskIds.push(res.taskId);
            addUsage(usage, res.metrics.usage);
            const parsed = parseStrictJsonObject(res.text);
            const memberChunkIds = expandChunkIds(
              bucket.summaries.map((s) => s.chunkId),
              arcToChunkIds,
              validChunkIds
            );
            arcToChunkIds.set(arcId, memberChunkIds);
            const mergedScenes = Array.from(
              new Set(bucket.summaries.flatMap((s) => s.scenes ?? []).filter(Boolean))
            );
            const events = Array.isArray(parsed?.events)
              ? normalizeStringArray(parsed.events)
              : normalizeStringArray(parsed?.keyEvents);
            const sumText =
              typeof parsed?.summary === 'string' && parsed.summary.trim()
                ? parsed.summary.trim()
                : events.join('；') || res.text.trim();
            const entryState =
              typeof parsed?.entryState === 'string' && parsed.entryState.trim()
                ? parsed.entryState.trim()
                : bucket.summaries[0]?.entryState;
            const exitState =
              typeof parsed?.exitState === 'string' && parsed.exitState.trim()
                ? parsed.exitState.trim()
                : bucket.summaries[bucket.summaries.length - 1]?.exitState;
            const activeChars = Array.from(
              new Set([
                ...normalizeStringArray(parsed?.activeCharacters),
                ...normalizeStringArray(parsed?.charactersPresent),
              ])
            );
            const twistHints = normalizeStringArray(parsed?.branchOrTwistHints);
            const branchHint =
              typeof parsed?.branchHint === 'string' && parsed.branchHint.trim()
                ? parsed.branchHint.trim()
                : undefined;
            const title =
              typeof parsed?.title === 'string' && parsed.title.trim() ? parsed.title.trim() : arcId;

            const arcNode: StoryArcNode = {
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
            };
            const foldedSummary: StoryMapChunkSummary = {
              chunkId: arcId,
              contentHash: sha256Text(arcId + sumText),
              file: bucket.files[0] || bucket.prefix,
              scenes: mergedScenes,
              summary: sumText,
              ...(events.length > 0 ? { events, keyEvents: events } : {}),
              ...(entryState ? { entryState } : {}),
              ...(exitState ? { exitState } : {}),
              ...(activeChars.length > 0
                ? { activeCharacters: activeChars, charactersPresent: activeChars }
                : {}),
              ...(twistHints.length > 0 ? { branchOrTwistHints: twistHints } : {}),
              ...(branchHint ? { branchHint } : {}),
              updatedAt: new Date().toISOString(),
            };
            foldedResults[bIdx] = { arc: arcNode, summary: foldedSummary };
          } catch (err: any) {
            if (err?.taskId) subagentTaskIds.push(String(err.taskId));
            addUsage(usage, err?.metrics?.usage);
            const safeErr = redactSecrets(String(err?.message || err), deps.getKnownSecrets?.());
            const cls = classifySubagentError(
              safeErr,
              Boolean(deps.signal?.aborted || err?.metrics?.status === 'aborted')
            );
            foldFailed++;
            if (deps.signal?.aborted || cls.fatalForPool) {
              foldTracker.trigger(deps.signal?.aborted ? 'aborted' : cls.kind, safeErr);
              break;
            }
          }
        }
      };

      try {
        await Promise.all(
          Array.from({ length: Math.min(concurrency, buckets.length) }, () => runFoldWorker())
        );
      } finally {
        foldTracker.cleanup();
      }

      const foldInterrupt = foldTracker.getInterrupt();
      if (foldInterrupt || deps.signal?.aborted || foldFailed > 0 || foldedResults.some((r) => !r)) {
        return makeEarlyReturn({
          stage0Cached,
          stage1ReusedChunks,
          stage1ProcessedChunks,
          stage1FailedChunks: 0,
          stage1PendingChunks: 0,
          stage2HierarchicalFold,
          stage2FoldRounds,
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

      latestArcs = foldedResults.map((r) => r!.arc);
      currentForTree = foldedResults.map((r) => r!.summary);
      storyTree.arcs = latestArcs;
      storyTree.updatedAt = new Date().toISOString();
      writeStoryTreeFile(cwd, storyTree);
    }
  }

  // Final Stage 2 single story-analyst call to build Story Tree (common + branches[])
  if (deps.signal?.aborted) {
    return makeEarlyReturn({
      stage0Cached,
      stage1ReusedChunks,
      stage1ProcessedChunks,
      stage1FailedChunks: 0,
      stage1PendingChunks: 0,
      stage2HierarchicalFold,
      stage2FoldRounds,
      interrupted: true,
      interruptKind: 'aborted',
      interruptReason: 'Build persona aborted before Stage 2 tree build.',
      resumable: true,
    });
  }

  const stage2Prompt = [
    'TASK: STAGE_2_STORY_TREE',
    `<world_primer>\n${storyTree.worldPrimer || '(empty)'}\n</world_primer>`,
    loc.characterRosterText ? `<character_roster>\n${loc.characterRosterText}\n</character_roster>` : '',
    `<skeleton_summaries count="${currentForTree.length}">\n${JSON.stringify(currentForTree.map(buildSkeletonView), null, 2)}\n</skeleton_summaries>`,
    'Synthesize the visual novel Story Tree with a common trunk ("common") and parallel heroine/ending branches ("branches[]"). Keep branch-specific chunks strictly inside their own branch (set parentBranchId="common" and forkAfterChunkId when branching). Return STRICT JSON ONLY: {"rootBranch": "common", "branches": [{"branchId": "common", "name": "共通线", "parentBranchId": null, "forkAfterChunkId": null, "summary": "...", "chunkIds": [...], "files": [...], "nodes": [{"nodeId": "...", "title": "...", "summary": "...", "chunkIds": [...]}]}]}.',
  ]
    .filter(Boolean)
    .join('\n\n');

  try {
    const res = await subagentManager.runSubagentWithMetrics('story-analyst', stage2Prompt, {
      cwd,
      model: storyAnalystModel,
      modelRuntime: deps.modelRuntime,
      resolveModelById: deps.resolveModelById,
      ...(storyAnalystThinkingOverride ? { thinkingLevel: storyAnalystThinkingOverride } : {}),
      signal: deps.signal,
      sessionId: deps.sessionId,
      parentCallId: deps.parentCallId,
      recordDiagnostics: deps.recordDiagnostics,
      getKnownSecrets: deps.getKnownSecrets,
      onDelta: (d) => deps.onDelta?.('story-analyst', d),
      onTaskUpdated: deps.onTaskUpdated,
      usageKind: 'subagent:story-analyst',
    });
    subagentTaskIds.push(res.taskId);
    addUsage(usage, res.metrics.usage);
    storyTree.tree = normalizeStoryTreeResponse(res.text, orderedSummaries, arcToChunkIds);
    storyTree.stage2Digest = stage2Digest;
    storyTree.updatedAt = new Date().toISOString();
    writeStoryTreeFile(cwd, storyTree);
  } catch (err: any) {
    if (err?.taskId) subagentTaskIds.push(String(err.taskId));
    addUsage(usage, err?.metrics?.usage);
    const safeErr = redactSecrets(String(err?.message || err), deps.getKnownSecrets?.());
    const cls = classifySubagentError(
      safeErr,
      Boolean(deps.signal?.aborted || err?.metrics?.status === 'aborted')
    );
    return makeEarlyReturn({
      stage0Cached,
      stage1ReusedChunks,
      stage1ProcessedChunks,
      stage1FailedChunks: 0,
      stage1PendingChunks: 0,
      stage2Cached: false,
      stage2HierarchicalFold,
      stage2FoldRounds,
      interrupted: true,
      interruptKind: deps.signal?.aborted ? 'aborted' : cls.kind,
      interruptReason: `Stage 2 Story Tree failed: ${safeErr}`,
      resumable: true,
    });
  }
  }

  // -------------------------------------------------------------------------
  // Stage 3: Holistic Joint Persona Reduce (auto-fallback to common + per-branch)
  // -------------------------------------------------------------------------
  const chunkToBranch = new Map<string, string>();
  const rootBranchId = storyTree.tree?.rootBranch || 'common';
  for (const branch of storyTree.tree?.branches ?? []) {
    for (const cid of branch.chunkIds ?? []) {
      if (!chunkToBranch.has(cid) || branch.branchId !== rootBranchId) {
        chunkToBranch.set(cid, branch.branchId);
      }
    }
    for (const node of branch.nodes ?? []) {
      for (const cid of node.chunkIds ?? []) {
        if (!chunkToBranch.has(cid) || branch.branchId !== rootBranchId) {
          chunkToBranch.set(cid, branch.branchId);
        }
      }
    }
  }

  const cueRecords = orderedSummaries
    .map((s) => {
      const hasCues =
        s.characterMoments !== undefined ||
        s.addressingCues !== undefined ||
        s.speechCues !== undefined ||
        (s.branchOrTwistHints && s.branchOrTwistHints.length > 0);
      if (!hasCues) return null;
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

  const compactSpeakerStats = JSON.stringify(
    speakerStats.slice(0, 60).map((s) => ({
      speaker: s.speaker,
      lineCount: s.lineCount,
      fileCount: s.fileCount,
      samples: s.sampleOpeningLines,
    })),
    null,
    2
  );
  const compactTreeJson = JSON.stringify(storyTree.tree, null, 2);
  const personaSchemaHint = [
    'Return STRICT JSON ONLY mapping each character key (PREFER the exact original source speaker name from <speaker_stats> / <character_roster>, e.g. source name rather than translated alias) to its Persona Card:',
    '- For "main" or "supporting" characters (keep every field concise so the entire JSON fits well within output token limits): {"base": "<=80 Chinese chars persona/voice baseline", "roleTier": "main"|"supporting", "firstPerson": "Chinese/source first-person pronoun", "speechStyle": "<=60 chars tone/register/catchphrases", "addressMap": {"<OtherChar>": "<locked Chinese address form>"}, "sampleLines": ["at most 2 short verbatim source quotes"], "stages": [{"fromScene": "...", "voice": "...", "branch": "common|<branchId>"}], "twists": [{"atScene": "...", "note": "...", "reveals": "...", "branch": "common|<branchId>"}]}.',
    '- For "minor" characters (mob, one-off NPC, or composite multi-speaker tags like "A＆B"): output ONLY TWO FIELDS {"base": "<=30 Chinese chars brief note>", "roleTier": "minor"} — DO NOT include firstPerson, speechStyle, addressMap, sampleLines, stages, or twists for minor characters.',
    '- Ensure mutually consistent addressMap across main/supporting characters, tag every route-specific stage/twist with its exact branchId, keep reasoning concise, and guarantee valid closed JSON.',
  ].join('\n');

  const holisticPrompt = [
    'TASK: STAGE_3_HOLISTIC_PERSONA',
    `<world_primer>\n${storyTree.worldPrimer || '(empty)'}\n</world_primer>`,
    loc.characterRosterText ? `<character_roster>\n${loc.characterRosterText}\n</character_roster>` : '',
    loc.glossaryText ? `<glossary>\n${loc.glossaryText}\n</glossary>` : '',
    `<speaker_stats>\n${compactSpeakerStats}\n</speaker_stats>`,
    `<story_tree>\n${compactTreeJson}\n</story_tree>`,
    `<character_cues count="${cueRecords.length}">\n${JSON.stringify(cueRecords, null, 2)}\n</character_cues>`,
    personaSchemaHint,
  ]
    .filter(Boolean)
    .join('\n\n');

  const maxPersonaPromptChars = Math.max(
    4000,
    Math.floor(params.personaMaxPromptChars ?? DEFAULT_PERSONA_SYNTHESIS_MAX_CHARS)
  );
  let stage3MultiPass = false;
  let rawPersonaMap: Record<string, unknown> = {};
  const stage3Warnings: string[] = [];

  try {
    if (holisticPrompt.length <= maxPersonaPromptChars) {
      const res = await subagentManager.runSubagentWithMetrics('story-analyst', holisticPrompt, {
        cwd,
        model: storyAnalystModel,
        modelRuntime: deps.modelRuntime,
        resolveModelById: deps.resolveModelById,
        thinkingLevel: storyAnalystThinkingOverride ?? 'medium',
        signal: deps.signal,
        sessionId: deps.sessionId,
        parentCallId: deps.parentCallId,
        recordDiagnostics: deps.recordDiagnostics,
        getKnownSecrets: deps.getKnownSecrets,
        onDelta: (d) => deps.onDelta?.('story-analyst', d),
        onTaskUpdated: deps.onTaskUpdated,
        usageKind: 'subagent:story-analyst',
      });
      subagentTaskIds.push(res.taskId);
      addUsage(usage, res.metrics.usage);
      rawPersonaMap = extractRawPersonaPayload(res.text);

      // Automatic compact retry with thinkingLevel='low' if holistic JSON failed/truncated
      if (Object.keys(rawPersonaMap).length === 0 && !deps.signal?.aborted) {
        const retryPrompt = [
          holisticPrompt,
          '<retry_notice>\nPrevious Stage 3 response was truncated or invalid JSON (likely hit output token limit). Output ULTRA-COMPACT strict JSON ONLY: keep every "minor" character strictly to {"base":"...","roleTier":"minor"}, keep "main"/"supporting" descriptions concise (1 sentence each, <=2 sampleLines, only essential stages/twists), minimize reasoning, and ensure the JSON object is completely closed.\n</retry_notice>',
        ].join('\n\n');
        const retryRes = await subagentManager.runSubagentWithMetrics('story-analyst', retryPrompt, {
          cwd,
          model: storyAnalystModel,
          modelRuntime: deps.modelRuntime,
          resolveModelById: deps.resolveModelById,
          thinkingLevel: storyAnalystThinkingOverride ?? 'low',
          signal: deps.signal,
          sessionId: deps.sessionId,
          parentCallId: deps.parentCallId,
          recordDiagnostics: deps.recordDiagnostics,
          getKnownSecrets: deps.getKnownSecrets,
          onDelta: (d) => deps.onDelta?.('story-analyst', d),
          onTaskUpdated: deps.onTaskUpdated,
          usageKind: 'subagent:story-analyst',
        });
        subagentTaskIds.push(retryRes.taskId);
        addUsage(usage, retryRes.metrics.usage);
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
      const branches = storyTree.tree?.branches ?? [];
      const rootBranchObj = branches.find((b) => b.branchId === rootBranchId) ?? branches[0];
      const childBranches = branches.filter((b) => b.branchId !== (rootBranchObj?.branchId ?? rootBranchId));
      const commonCues = cueRecords.filter(
        (c) => c.branchId === rootBranchId || c.branchId === rootBranchObj?.branchId
      );

      const commonPrompt = [
        'TASK: STAGE_3_COMMON_BASE_PERSONA',
        `<world_primer>\n${storyTree.worldPrimer || '(empty)'}\n</world_primer>`,
        loc.characterRosterText ? `<character_roster>\n${loc.characterRosterText}\n</character_roster>` : '',
        loc.glossaryText ? `<glossary>\n${loc.glossaryText}\n</glossary>` : '',
        `<speaker_stats>\n${compactSpeakerStats}\n</speaker_stats>`,
        `<common_branch>\n${JSON.stringify(rootBranchObj ?? {}, null, 2)}\n</common_branch>`,
        `<character_cues branch="${rootBranchId}" count="${commonCues.length}">\n${JSON.stringify(commonCues, null, 2).slice(0, maxPersonaPromptChars)}\n</character_cues>`,
        personaSchemaHint,
      ]
        .filter(Boolean)
        .join('\n\n');

      const baseRes = await subagentManager.runSubagentWithMetrics('story-analyst', commonPrompt, {
        cwd,
        model: storyAnalystModel,
        modelRuntime: deps.modelRuntime,
        resolveModelById: deps.resolveModelById,
        thinkingLevel: storyAnalystThinkingOverride ?? 'medium',
        signal: deps.signal,
        sessionId: deps.sessionId,
        parentCallId: deps.parentCallId,
        recordDiagnostics: deps.recordDiagnostics,
        getKnownSecrets: deps.getKnownSecrets,
        onDelta: (d) => deps.onDelta?.('story-analyst', d),
        onTaskUpdated: deps.onTaskUpdated,
        usageKind: 'subagent:story-analyst',
      });
      subagentTaskIds.push(baseRes.taskId);
      addUsage(usage, baseRes.metrics.usage);
      rawPersonaMap = extractRawPersonaPayload(baseRes.text);
      if (Object.keys(rawPersonaMap).length === 0) {
        const rescuedBase = rescueTruncatedTopLevelJsonObject(baseRes.text);
        if (Object.keys(parsePersonaMap(rescuedBase).cards).length > 0) {
          rawPersonaMap = rescuedBase;
          stage3Warnings.push('Stage 3 共通线人设 JSON 发生截断，已安全抢救完整条目。');
        }
      }

      for (const child of childBranches) {
        if (deps.signal?.aborted) {
          throw new Error('Build persona Stage 3 aborted.');
        }
        const branchCues = cueRecords.filter((c) => c.branchId === child.branchId);
        const branchPrompt = [
          `TASK: STAGE_3_BRANCH_PERSONA_DELTA (branchId="${child.branchId}")`,
          `<world_primer>\n${storyTree.worldPrimer || '(empty)'}\n</world_primer>`,
          loc.characterRosterText ? `<character_roster>\n${loc.characterRosterText}\n</character_roster>` : '',
          `<existing_base_personas>\n${JSON.stringify(rawPersonaMap, null, 2).slice(0, Math.floor(maxPersonaPromptChars * 0.45))}\n</existing_base_personas>`,
          `<branch_story>\n${JSON.stringify(child, null, 2)}\n</branch_story>`,
          `<character_cues branch="${child.branchId}" count="${branchCues.length}">\n${JSON.stringify(branchCues, null, 2).slice(0, Math.floor(maxPersonaPromptChars * 0.45))}\n</character_cues>`,
          `Produce STRICT JSON ONLY mapping characters affected in branch "${child.branchId}" to their branch-specific stages/twists (EVERY stage/twist MUST include "branch": "${child.branchId}") plus any new addressMap entries or newly introduced characters. Keep minor characters strictly to {"base":"...","roleTier":"minor"}.`,
        ]
          .filter(Boolean)
          .join('\n\n');

        const branchRes = await subagentManager.runSubagentWithMetrics('story-analyst', branchPrompt, {
          cwd,
          model: storyAnalystModel,
          modelRuntime: deps.modelRuntime,
          resolveModelById: deps.resolveModelById,
          thinkingLevel: storyAnalystThinkingOverride ?? 'medium',
          signal: deps.signal,
          sessionId: deps.sessionId,
          parentCallId: deps.parentCallId,
          recordDiagnostics: deps.recordDiagnostics,
          getKnownSecrets: deps.getKnownSecrets,
          onDelta: (d) => deps.onDelta?.('story-analyst', d),
          onTaskUpdated: deps.onTaskUpdated,
          usageKind: 'subagent:story-analyst',
        });
        subagentTaskIds.push(branchRes.taskId);
        addUsage(usage, branchRes.metrics.usage);
        let branchDelta = extractRawPersonaPayload(branchRes.text);
        if (Object.keys(branchDelta).length === 0) {
          branchDelta = rescueTruncatedTopLevelJsonObject(branchRes.text);
        }
        mergeBranchPersonaDelta(rawPersonaMap, child.branchId, branchDelta);
      }
    }
  } catch (err: any) {
    if (err?.taskId) subagentTaskIds.push(String(err.taskId));
    addUsage(usage, err?.metrics?.usage);
    const safeErr = redactSecrets(String(err?.message || err), deps.getKnownSecrets?.());
    const cls = classifySubagentError(
      safeErr,
      Boolean(deps.signal?.aborted || err?.metrics?.status === 'aborted')
    );
    return makeEarlyReturn({
      stage0Cached,
      stage1ReusedChunks,
      stage1ProcessedChunks,
      stage1FailedChunks: 0,
      stage1PendingChunks: 0,
      stage2Cached,
      stage2HierarchicalFold,
      stage2FoldRounds,
      stage2BranchCount: storyTree.tree?.branches?.length ?? 0,
      stage3MultiPass,
      interrupted: true,
      interruptKind: deps.signal?.aborted ? 'aborted' : cls.kind,
      interruptReason: `Stage 3 Persona synthesis failed: ${safeErr}`,
      resumable: true,
    });
  }

  const parsedPersona = parsePersonaMap(rawPersonaMap);
  const allPersonaErrors = [...stage3Warnings, ...parsedPersona.errors];
  const stage3CharacterCount = Object.keys(parsedPersona.cards).length;
  if (stage3CharacterCount > 0) {
    if (isSymlinkPath(wsPaths.personaFile) || isSymlinkPath(wsPaths.vnDir)) {
      throw new Error(`Refusing to write symlink persona.json: ${wsPaths.personaFile}`);
    }
    atomicWriteJson(wsPaths.personaFile, parsedPersona.cards);
  }

  const result: BuildPersonaSummary = {
    ok: stage3CharacterCount > 0,
    storyTreePath: WORKSPACE_STORY_TREE_REL,
    personaPath: WORKSPACE_PERSONA_REL,
    totalSourceRows: projectedRows.length,
    totalChunks: chunks.length,
    stage0Cached,
    stage1ReusedChunks,
    stage1ProcessedChunks,
    stage1FailedChunks: 0,
    stage1PendingChunks: 0,
    stage2Cached,
    stage2HierarchicalFold,
    stage2FoldRounds,
    stage2BranchCount: storyTree.tree?.branches?.length ?? 0,
    stage3CharacterCount,
    stage3MultiPass,
    ...(allPersonaErrors.length > 0 ? { personaErrors: allPersonaErrors } : {}),
    ...(stage3CharacterCount === 0
      ? {
          interruptReason:
            'Stage 3 persona synthesis returned 0 valid character cards (output may have been truncated or invalid JSON); empty persona.json was NOT written. Re-run vn_build_persona to resume directly from cached Stage 0/1/2.',
          resumable: true,
        }
      : {}),
    ...(modelLabel ? { model: modelLabel } : {}),
    durationMs: Date.now() - startedAt,
    usage,
    ...(subagentTaskIds.length > 0 ? { subagentTaskIds } : {}),
  };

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

function parseRoleCheckerOutput(rawText: string): {
  parsed: boolean;
  consistent?: boolean;
  issues: StructuredQaIssue[];
  summary: string;
} {
  const obj = parseStrictJsonObject(rawText);
  if (!obj || (typeof obj.consistent !== 'boolean' && !Array.isArray(obj.issues))) {
    return {
      parsed: false,
      issues: [],
      summary: rawText,
    };
  }

  const rawIssues = Array.isArray(obj.issues) ? obj.issues : [];
  const issues: StructuredQaIssue[] = [];
  for (const item of rawIssues) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, any>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : typeof rec.rowId === 'string' ? rec.rowId.trim() : '';
    const reason = typeof rec.reason === 'string' ? rec.reason.trim() : '';
    if (!id && !reason) continue;
    const rawSeverity = typeof rec.severity === 'string' ? rec.severity.trim().toLowerCase() : 'medium';
    const severity =
      rawSeverity === 'high' || rawSeverity === 'medium' || rawSeverity === 'low' ? rawSeverity : 'medium';
    const category = typeof rec.category === 'string' && rec.category.trim() ? rec.category.trim() : undefined;
    const suggestedTarget =
      typeof rec.suggestedTarget === 'string' ? rec.suggestedTarget : undefined;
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

  return {
    parsed: true,
    consistent,
    issues,
    summary,
  };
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
        String(prev.file ?? '') !== String(row.file ?? '') ||
        String(prev.scene ?? '') !== String(row.scene ?? '');
      if (current.length >= chunkSize || (boundaryChanged && current.length >= flushThreshold)) {
        slices.push(current);
        current = [];
      }
    }
    current.push(row);
  }
  if (current.length > 0) {
    slices.push(current);
  }
  return slices;
}

export async function runPostQaParallel(
  deps: BatchOrchestratorDeps,
  params: PostQaParallelParams = {}
): Promise<PostQaParallelSummary> {
  const startedAt = Date.now();
  const { cwd, subagentManager } = deps;
  const usage = emptyUsage();

  let mergeJson = mergeVnBatches(cwd, {
    track: params.track?.trim() || undefined,
  });

  const wsPaths = resolveWorkspacePaths(cwd);
  const manifest = readJsonFileSafe<{ batches?: BatchManifestEntry[] }>(
    wsPaths.batchesManifestFile
  );
  const idToBatch = new Map<string, string>();
  for (const b of manifest?.batches ?? []) {
    for (const id of b.ids ?? []) {
      idToBatch.set(String(id), b.batch_id);
    }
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
        if (row.ok === false) {
          const rowId = String(row.id ?? `${row.file || ''}#${row.line || ''}`);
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
    }
    return { affectedBatchSet, sampleDeterministicIssues, mergedTracks };
  };

  let { affectedBatchSet, sampleDeterministicIssues, mergedTracks } = collectMergedSnapshot(mergeJson);

  const planData = readJsonFileSafe<{ config?: Record<string, any> }>(wsPaths.planFile);
  const rawPostQaPlanConcurrency = Number(planData?.config?.concurrency);
  const fallbackPostQaConcurrency =
    Number.isFinite(rawPostQaPlanConcurrency) && rawPostQaPlanConcurrency > 0
      ? rawPostQaPlanConcurrency
      : DEFAULT_CLOUD_CONCURRENCY;
  const concurrency = Math.max(
    1,
    Math.min(MAX_CLOUD_CONCURRENCY, Math.floor(params.concurrency ?? fallbackPostQaConcurrency))
  );
  const chunkSize = Math.max(
    1,
    Math.min(200, Math.floor(params.batchMaxLines ?? DEFAULT_POST_QA_CHUNK_LINES))
  );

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
    ? sha256Text(
        JSON.stringify({
          worldPrimer: storyTree.worldPrimer ?? '',
          tree: storyTree.tree ?? null,
          chunks: Object.keys(storyTree.chunks ?? {}).sort(),
        })
      )
    : '';
  const locHash = sha256Text(
    `${loc.rulesText}\0${loc.characterRosterText}\0${loc.glossaryText}\0${loc.personaText}\0${storyTreeHash}`
  );
  const stateRel = WORKSPACE_POST_QA_STATE_REL;
  const stateAbs = wsPaths.postQaStateFile;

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

  const allChunks: QaReviewChunk[] = [];
  const trackChunkCounts = new Map<string, number>();
  for (const item of mergedTracks) {
    const slices = sliceRowsBySceneBoundary(item.rows, chunkSize);
    for (let idx = 0; idx < slices.length; idx++) {
      const slice = slices[idx];
      const batchIds = Array.from(
        new Set(
          slice
            .map((r) => idToBatch.get(String(r.id ?? `${r.file || ''}#${r.line || ''}`)))
            .filter((v): v is string => Boolean(v))
        )
      );
      const storyCtx = resolveStoryContextForQaRows(storyTree, slice);
      const storyContextParts: string[] = [];
      if (storyTree?.worldPrimer?.trim()) {
        storyContextParts.push(`世界观：${storyTree.worldPrimer.trim()}`);
      }
      if (storyCtx.branchId || storyCtx.branchName) {
        const label = storyCtx.branchName
          ? storyCtx.branchId && storyCtx.branchName !== storyCtx.branchId
            ? `${storyCtx.branchName} (${storyCtx.branchId})`
            : storyCtx.branchName
          : storyCtx.branchId!;
        storyContextParts.push(`当前分支：${label}`);
      }
      if (storyCtx.precedingSummaries.length > 0) {
        storyContextParts.push(
          `前情提要：\n${storyCtx.precedingSummaries.map((s, i) => `${i + 1}. ${s}`).join('\n')}`
        );
      }
      const storyContextText = storyContextParts.join('\n');

      const activeSpeakers = slice.map((r) => String(r.speaker ?? '').trim()).filter(Boolean);
      const activeText = slice
        .map((r) => `${String(r.source ?? '')}\n${String(r.target ?? '')}`)
        .join('\n');
      const personaPromptText =
        Object.keys(safeLoc.memory.persona).length > 0
          ? formatPersonaForPrompt(safeLoc.memory.persona, {
              activeSpeakers,
              activeText,
              characters: loc.characters,
              branch: storyCtx.branchId,
              maxChars: MAX_CONTEXT_CHARS,
            })
          : loc.personaText;

      const rowSig = slice
        .map(
          (r) =>
            `${String(r.id ?? `${r.file || ''}#${r.line || ''}`)}\0${String(r.file ?? '')}\0${String(r.speaker ?? '')}\0${String(r.scene ?? '')}\0${String(r.source ?? '')}\0${String(r.target ?? '')}`
        )
        .join('\n');
      const key = `${item.track}:${idx}`;
      allChunks.push({
        key,
        track: item.track,
        chunkIndex: idx,
        rows: slice,
        batchIds,
        ...(storyCtx.branchId ? { branchId: storyCtx.branchId } : {}),
        storyContextText,
        personaPromptText,
        contentHash: sha256Text(
          `${item.track}\0${locHash}\0${storyTreeHash}\0${storyCtx.branchId ?? ''}\0${sha256Text(personaPromptText)}\0${rowSig}`
        ),
      });
    }
    trackChunkCounts.set(item.track, slices.length);
  }

  const existingState = readJsonFileSafe<PostQaStateFile>(stateAbs);
  const persistedChunks: Record<string, PersistedPostQaChunkRecord> =
    existingState?.version === 1 && existingState.chunks && typeof existingState.chunks === 'object'
      ? { ...existingState.chunks }
      : {};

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
  const subagentTaskIds: string[] = [];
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
    const payload: PostQaStateFile = {
      version: 1,
      locHash,
      chunks: { ...persistedChunks },
      updatedAt: new Date().toISOString(),
    };
    stateWriteLock = stateWriteLock.then(() => {
      try {
        atomicWriteJson(stateAbs, payload);
      } catch {
        // Non-fatal state write failure; caller still gets returned summary
      }
    });
    return stateWriteLock;
  };

  if (stateMutated) {
    enqueuePersistState();
  }

  let roleCheckerErrors = 0;
  let newlySucceeded = 0;
  let todoCursor = 0;
  const poolTracker = createPoolInterruptTracker(deps.signal);

  const runReviewWorker = async () => {
    while (true) {
      if (deps.signal?.aborted) {
        poolTracker.trigger('aborted', 'Post-QA review aborted.');
        break;
      }
      if (poolTracker.isAborted()) {
        break;
      }
      const idx = todoCursor++;
      if (idx >= todoChunks.length) break;
      const chunk = todoChunks[idx];
      const payloadLines = chunk.rows
        .map((r) =>
          JSON.stringify({
            id: r.id ?? `${r.file || ''}#${r.line || ''}`,
            ...(r.file ? { file: r.file } : {}),
            ...(r.speaker ? { speaker: r.speaker } : {}),
            ...(r.scene ? { scene: r.scene } : {}),
            source: r.source ?? '',
            target: r.target ?? '',
          })
        )
        .join('\n');

      const chunkRosterText = loc.characters.length
        ? formatCharacterRosterForPrompt(loc.characters, {
            activeSpeakers: chunk.rows.map((r) => String(r.speaker ?? '').trim()).filter(Boolean),
            activeText: chunk.rows.map((r) => String(r.source ?? '')).join('\n'),
          })
        : loc.characterRosterText;
      const reviewTask = [
        chunk.storyContextText ? `<story_context>\n${chunk.storyContextText}\n</story_context>` : '',
        chunkRosterText ? `<character_roster>\n${chunkRosterText}\n</character_roster>` : '',
        loc.glossaryText ? `<glossary>\n${loc.glossaryText}\n</glossary>` : '<glossary>(empty)</glossary>',
        chunk.personaPromptText ? `<persona>\n${chunk.personaPromptText}\n</persona>` : '<persona>(empty)</persona>',
        `Review track=${chunk.track} chunk=${chunk.chunkIndex} (${chunk.rows.length} lines). Return STRICT JSON ONLY {"consistent": boolean, "issues": [{"id": "...", "category": "persona_voice"|"addressing"|"register"|"glossary"|"character_name", "severity": "high"|"medium"|"low", "reason": "...", "suggestedTarget": "..."}]}:\n${payloadLines}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      try {
        const res = await subagentManager.runSubagentWithMetrics('role-checker', reviewTask, {
          cwd,
          model: roleCheckerModel,
          modelRuntime: deps.modelRuntime,
          resolveModelById: deps.resolveModelById,
          ...(roleCheckerThinkingOverride ? { thinkingLevel: roleCheckerThinkingOverride } : {}),
          signal: poolTracker.signal,
          sessionId: deps.sessionId,
          parentCallId: deps.parentCallId,
          recordDiagnostics: deps.recordDiagnostics,
          getKnownSecrets: deps.getKnownSecrets,
          onDelta: (d) => deps.onDelta?.('role-checker', d),
          onTaskUpdated: deps.onTaskUpdated,
          usageKind: 'subagent:role-checker',
        });
        subagentTaskIds.push(res.taskId);
        addUsage(usage, res.metrics.usage);
        newlySucceeded++;
        const parsedReview = parseRoleCheckerOutput(res.text);
        persistedChunks[chunk.key] = {
          track: chunk.track,
          chunkIndex: chunk.chunkIndex,
          batchIds: chunk.batchIds,
          contentHash: chunk.contentHash,
          status: 'ok',
          summary: parsedReview.summary,
          ...(chunk.branchId ? { branchId: chunk.branchId } : {}),
          ...(parsedReview.parsed
            ? { consistent: parsedReview.consistent, issues: parsedReview.issues }
            : {}),
          taskId: res.taskId,
          updatedAt: new Date().toISOString(),
        };
        void enqueuePersistState();
        semanticFindings.push({
          track: chunk.track,
          chunkIndex: chunk.chunkIndex,
          batchIds: chunk.batchIds,
          summary: parsedReview.summary,
          ...(chunk.branchId ? { branchId: chunk.branchId } : {}),
          ...(parsedReview.parsed
            ? { consistent: parsedReview.consistent, issues: parsedReview.issues }
            : {}),
        });
      } catch (err: any) {
        if (err?.taskId) subagentTaskIds.push(String(err.taskId));
        addUsage(usage, err?.metrics?.usage);
        const safeErr = redactSecrets(String(err?.message || err), deps.getKnownSecrets?.());
        const cls = classifySubagentError(
          safeErr,
          Boolean(deps.signal?.aborted || err?.metrics?.status === 'aborted')
        );
        roleCheckerErrors++;
        semanticFindings.push({
          track: chunk.track,
          chunkIndex: chunk.chunkIndex,
          batchIds: chunk.batchIds,
          summary: `ERROR (${cls.kind}): ${safeErr}`,
          ...(chunk.branchId ? { branchId: chunk.branchId } : {}),
        });
        if (deps.signal?.aborted || cls.fatalForPool) {
          const kind: SubagentInterruptKind = deps.signal?.aborted ? 'aborted' : cls.kind;
          poolTracker.trigger(kind, safeErr || 'Post-QA review interrupted.');
          break;
        }
      }
    }
  };

  try {
    if (!params.skipRoleChecker && todoChunks.length > 0) {
      await Promise.all(Array.from({ length: Math.min(concurrency, todoChunks.length) }, () => runReviewWorker()));
    } else if (deps.signal?.aborted) {
      poolTracker.trigger('aborted', 'Post-QA review aborted.');
    }
  } finally {
    poolTracker.cleanup();
    await stateWriteLock;
  }

  // -------------------------------------------------------------------------
  // Optional autoApplyFixes: deterministic anti-degradation gate + atomic batch_out patch + re-merge
  // -------------------------------------------------------------------------
  const appliedFixes: AcceptedQaFix[] = [];
  const rejectedFixes: RejectedQaFix[] = [];
  let skippedIssueCount = 0;

  const allStructuredIssues: StructuredQaIssue[] = [];
  for (const finding of semanticFindings) {
    if (Array.isArray(finding.issues) && finding.issues.length > 0) {
      allStructuredIssues.push(...finding.issues);
    }
  }

  if (effectiveAutoApply && allStructuredIssues.length > 0) {
    const rowLookup = new Map<string, QaRowCandidate>();
    for (const item of mergedTracks) {
      for (const row of item.rows) {
        const rowId = String(row.id ?? `${row.file || ''}#${row.line || ''}`);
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

    const manifestEngine = String(readManifest(cwd)?.engine || '');
    const controlPattern =
      resolveWorkspaceControlPattern(
        cwd,
        deps.homeDir ?? resolveHomeDir(),
        manifestEngine || undefined
      ) || '';

    const partitioned = validateAndPartitionQaFixes(
      allStructuredIssues,
      rowLookup,
      safeLoc.profile,
      safeLoc.memory,
      { controlPattern }
    );
    rejectedFixes.push(...partitioned.rejectedFixes);
    skippedIssueCount = partitioned.skippedIssues.length;

    if (partitioned.acceptedFixes.length > 0) {
      const fixesByBatch = new Map<string, Map<string, AcceptedQaFix>>();
      for (const fix of partitioned.acceptedFixes) {
        const batchId = idToBatch.get(fix.rowId);
        if (!batchId) {
          rejectedFixes.push({
            rowId: fix.rowId,
            issue: fix.issue,
            suggestedTarget: fix.suggestedTarget,
            reasons: [`无法映射行 ${fix.rowId} 到批次输出文件，已跳过自动写回`],
          });
          continue;
        }
        const batchOutFile = wsPaths.batchOutFile(batchId);
        if (!fs.existsSync(batchOutFile) || isSymlinkPath(batchOutFile)) {
          rejectedFixes.push({
            rowId: fix.rowId,
            issue: fix.issue,
            suggestedTarget: fix.suggestedTarget,
            reasons: [`找不到可写回的批次输出文件：${wsPaths.batchOutRel(batchId)}`],
          });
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
        const batchRows = readJsonlRecords(outFile);
        const appliedInBatch = new Set<string>();
        const updatedRows = batchRows.map((row) => {
          const rowId = String(row.id ?? `${row.file || ''}#${row.line || ''}`);
          const fix = rowFixes.get(rowId);
          if (!fix) return row;
          appliedInBatch.add(rowId);
          return {
            ...row,
            target: fix.suggestedTarget,
          };
        });

        for (const [rowId, fix] of rowFixes.entries()) {
          if (appliedInBatch.has(rowId)) {
            appliedFixes.push(fix);
          } else {
            rejectedFixes.push({
              rowId: fix.rowId,
              issue: fix.issue,
              suggestedTarget: fix.suggestedTarget,
              reasons: [`批次文件 ${wsPaths.batchOutRel(batchId)} 中未找到行 ${rowId}`],
            });
          }
        }

        if (appliedInBatch.size > 0) {
          atomicWriteJsonl(outFile, updatedRows);
          anyBatchUpdated = true;
        }
      }

      if (anyBatchUpdated) {
        // Re-run mergeVnBatches to refresh .papercup/data/results/<track>.jsonl safely (NEVER mutating results directly)
        mergeJson = mergeVnBatches(cwd, {
          track: params.track?.trim() || undefined,
        });
        ({ affectedBatchSet, sampleDeterministicIssues, mergedTracks } = collectMergedSnapshot(mergeJson));
      }
    }
  }

  const totalChunks = allChunks.length;
  const reviewedChunks = reusedCount + newlySucceeded;
  const pendingChunks = Math.max(0, todoChunks.length - newlySucceeded);
  const interruptInfo = poolTracker.getInterrupt();
  const interrupted = Boolean(interruptInfo || deps.signal?.aborted);
  const semanticQaComplete = totalChunks === 0 || (!interrupted && pendingChunks === 0 && roleCheckerErrors === 0);

  const reportRel = WORKSPACE_POST_QA_REPORT_REL;
  const reportAbs = wsPaths.postQaReportFile;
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
    ...(roleCheckerModelLabel ? { roleCheckerModel: roleCheckerModelLabel } : {}),
    semanticQaComplete,
    semanticFindings: semanticFindings.sort((a, b) =>
      a.track === b.track ? a.chunkIndex - b.chunkIndex : a.track.localeCompare(b.track)
    ),
    autoApplyFixes: effectiveAutoApply,
    appliedFixes,
    rejectedFixes,
    appliedFixCount: appliedFixes.length,
    rejectedFixCount: rejectedFixes.length,
    ...(skippedIssueCount > 0 ? { skippedIssueCount } : {}),
    reportPath: reportRel,
    statePath: stateRel,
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
        ? {
            resumable: pendingChunks > 0,
          }
        : {}),
  };
  atomicWriteJson(reportAbs, reportPayload);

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
