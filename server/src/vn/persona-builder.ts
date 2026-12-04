/**
 * Deterministic VN story-map partitioning, speaker statistics, hierarchical fold bucketing,
 * branch-safe QA context lookup, story tree persistence, and deterministic QA fix gating.
 *
 * Pure TypeScript using only Node standard modules (zero external npm dependencies).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  insideWorkspace,
  isSymlinkPath,
  parsePersonaMap,
  type CharacterRoleTier,
  type LocalizationProfile,
  type ProjectMemory,
} from './profile.js';
import { checkCrossRowNameConsistency, isReflowableRpgMakerRowId, qaReport } from './qa.js';
import { estimateRecordTokens, estimateTextTokens } from './tokens.js';
import { resolveWorkspacePaths } from './workspace-paths.js';

const NATURAL_COLLATOR = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const MAX_STORY_TREE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAP_MAX_LINES = 260;
const DEFAULT_MAP_MAX_SOURCE_TOKENS = 6000;
const DEFAULT_MAP_OVERLAP_LINES = 6;
const DEFAULT_FOLD_MAX_DIRECT_CHUNKS = 80;
const DEFAULT_FOLD_MAX_SKELETON_TOKENS = 24000;
const DEFAULT_BUCKET_MAX_TOKENS = 6000;
const DEFAULT_BUCKET_MAX_ITEMS = 12;

export function compareNaturalStrings(a: string, b: string): number {
  return NATURAL_COLLATOR.compare(a, b);
}

function compareNaturalStable(a: string, b: string): number {
  return NATURAL_COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export interface ScenarioRowInput {
  id?: unknown;
  file?: unknown;
  line?: unknown;
  scene?: unknown;
  speaker?: unknown;
  source?: unknown;
  target?: unknown;
  kind?: unknown;
  [key: string]: unknown;
}

export interface SpeakerStat {
  speaker: string;
  lineCount: number;
  fileCount: number;
  files: string[];
  sampleOpeningLines: string[];
}

export function computeSpeakerStats(rows: ReadonlyArray<ScenarioRowInput>): SpeakerStat[] {
  const bySpeaker = new Map<
    string,
    {
      lineCount: number;
      files: Set<string>;
      samples: string[];
      sampleSeen: Set<string>;
    }
  >();

  for (const row of rows) {
    const speaker = typeof row.speaker === 'string' ? row.speaker.trim() : '';
    if (!speaker) continue;

    let entry = bySpeaker.get(speaker);
    if (!entry) {
      entry = { lineCount: 0, files: new Set<string>(), samples: [], sampleSeen: new Set<string>() };
      bySpeaker.set(speaker, entry);
    }

    entry.lineCount += 1;
    const file = typeof row.file === 'string' ? row.file.trim() : '';
    if (file) entry.files.add(file);

    if (entry.samples.length < 3) {
      const rawSource = typeof row.source === 'string' ? row.source : String(row.source ?? '');
      const clean = rawSource.replace(/[\r\n]+/g, ' ').trim();
      if (clean) {
        const clipped = clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
        if (!entry.sampleSeen.has(clipped)) {
          entry.sampleSeen.add(clipped);
          entry.samples.push(clipped);
        }
      }
    }
  }

  const out: SpeakerStat[] = [];
  for (const [speaker, info] of bySpeaker.entries()) {
    const files = Array.from(info.files).sort(compareNaturalStable);
    out.push({
      speaker,
      lineCount: info.lineCount,
      fileCount: files.length,
      files,
      sampleOpeningLines: info.samples,
    });
  }

  out.sort(
    (a, b) =>
      b.lineCount - a.lineCount ||
      b.fileCount - a.fileCount ||
      compareNaturalStable(a.speaker, b.speaker)
  );
  return out;
}

export interface StoryMapSourceRow {
  id: string;
  file: string;
  line: number;
  scene: string;
  speaker: string;
  source: string;
}

export interface StoryMapChunk {
  chunkId: string;
  file: string;
  scenes: string[];
  lineRange: [number, number];
  rows: StoryMapSourceRow[];
  prevOverlap: StoryMapSourceRow[];
  estimatedTokens: number;
  contentHash: string;
}

export interface StoryMapPartitionOptions {
  maxLines?: number;
  maxSourceTokens?: number;
  overlapLines?: number;
}

function projectSourceRow(row: ScenarioRowInput, origIdx: number): {
  row: StoryMapSourceRow;
  origIdx: number;
  tokens: number;
} {
  const file = typeof row.file === 'string' ? row.file.trim() : '';
  const line =
    typeof row.line === 'number' && Number.isFinite(row.line) ? Math.floor(row.line) : origIdx + 1;
  const scene = typeof row.scene === 'string' ? row.scene.trim() : '';
  const speaker = typeof row.speaker === 'string' ? row.speaker.trim() : '';
  const source = typeof row.source === 'string' ? row.source : String(row.source ?? '');
  const rawId = typeof row.id === 'string' ? row.id.trim() : String(row.id ?? '').trim();
  const id = rawId || `${file || 'unknown'}:${line}:${origIdx}`;
  const projected: StoryMapSourceRow = { id, file, line, scene, speaker, source };
  const tokens = estimateRecordTokens({ source, speaker, scene });
  return { row: projected, origIdx, tokens };
}

function cloneSourceRows(rows: readonly StoryMapSourceRow[]): StoryMapSourceRow[] {
  return rows.map((r) => ({
    id: r.id,
    file: r.file,
    line: r.line,
    scene: r.scene,
    speaker: r.speaker,
    source: r.source,
  }));
}

function computeChunkHash(file: string, rows: readonly StoryMapSourceRow[]): string {
  const payload = JSON.stringify({ file, rows });
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function partitionScenarioForStoryMap(
  rows: ReadonlyArray<ScenarioRowInput>,
  options?: StoryMapPartitionOptions
): StoryMapChunk[] {
  if (!rows || rows.length === 0) return [];

  const maxLines =
    typeof options?.maxLines === 'number' && Number.isFinite(options.maxLines) && options.maxLines >= 1
      ? Math.floor(options.maxLines)
      : DEFAULT_MAP_MAX_LINES;
  const maxSourceTokens =
    typeof options?.maxSourceTokens === 'number' &&
    Number.isFinite(options.maxSourceTokens) &&
    options.maxSourceTokens >= 1
      ? Math.floor(options.maxSourceTokens)
      : DEFAULT_MAP_MAX_SOURCE_TOKENS;
  const overlapLines =
    typeof options?.overlapLines === 'number' && Number.isFinite(options.overlapLines)
      ? Math.max(0, Math.min(20, Math.floor(options.overlapLines)))
      : DEFAULT_MAP_OVERLAP_LINES;

  const byFile = new Map<string, Array<{ row: StoryMapSourceRow; origIdx: number; tokens: number }>>();
  for (let i = 0; i < rows.length; i++) {
    const projected = projectSourceRow(rows[i], i);
    const key = projected.row.file;
    let bucket = byFile.get(key);
    if (!bucket) {
      bucket = [];
      byFile.set(key, bucket);
    }
    bucket.push(projected);
  }

  const sortedFiles = Array.from(byFile.keys()).sort(compareNaturalStable);
  const chunks: StoryMapChunk[] = [];
  let seq = 0;

  for (const file of sortedFiles) {
    const fileItems = byFile.get(file)!;
    fileItems.sort((a, b) => a.row.line - b.row.line || a.origIdx - b.origIdx);

    // Group consecutive items with identical scene name to respect scene boundaries.
    const sceneRuns: Array<{
      items: Array<{ row: StoryMapSourceRow; tokens: number }>;
      tokens: number;
    }> = [];
    for (const item of fileItems) {
      const prevRun = sceneRuns[sceneRuns.length - 1];
      if (prevRun && prevRun.items[0].row.scene === item.row.scene) {
        prevRun.items.push({ row: item.row, tokens: item.tokens });
        prevRun.tokens += item.tokens;
      } else {
        sceneRuns.push({ items: [{ row: item.row, tokens: item.tokens }], tokens: item.tokens });
      }
    }

    let prevFileChunkRows: StoryMapSourceRow[] = [];
    const emitChunk = (items: Array<{ row: StoryMapSourceRow; tokens: number }>) => {
      if (items.length === 0) return;
      seq += 1;
      const chunkRows = items.map((it) => it.row);
      const estimatedTokens = items.reduce((acc, it) => acc + it.tokens, 0);
      const scenes: string[] = [];
      const sceneSeen = new Set<string>();
      let minLine = chunkRows[0].line;
      let maxLine = chunkRows[0].line;
      for (const r of chunkRows) {
        if (r.scene && !sceneSeen.has(r.scene)) {
          sceneSeen.add(r.scene);
          scenes.push(r.scene);
        }
        if (r.line < minLine) minLine = r.line;
        if (r.line > maxLine) maxLine = r.line;
      }
      const prevOverlap =
        overlapLines > 0 && prevFileChunkRows.length > 0
          ? cloneSourceRows(prevFileChunkRows.slice(-overlapLines))
          : [];
      chunks.push({
        chunkId: `chunk_${String(seq).padStart(4, '0')}`,
        file,
        scenes,
        lineRange: [minLine, maxLine],
        rows: chunkRows,
        prevOverlap,
        estimatedTokens,
        contentHash: computeChunkHash(file, chunkRows),
      });
      prevFileChunkRows = chunkRows;
    };

    let accItems: Array<{ row: StoryMapSourceRow; tokens: number }> = [];
    let accTokens = 0;

    for (const run of sceneRuns) {
      const fitsAlone = run.items.length <= maxLines && run.tokens <= maxSourceTokens;
      if (fitsAlone) {
        if (
          accItems.length > 0 &&
          (accItems.length + run.items.length > maxLines || accTokens + run.tokens > maxSourceTokens)
        ) {
          emitChunk(accItems);
          accItems = [];
          accTokens = 0;
        }
        accItems.push(...run.items);
        accTokens += run.tokens;
      } else {
        if (accItems.length > 0) {
          emitChunk(accItems);
          accItems = [];
          accTokens = 0;
        }
        let splitItems: Array<{ row: StoryMapSourceRow; tokens: number }> = [];
        let splitTokens = 0;
        for (const item of run.items) {
          if (
            splitItems.length > 0 &&
            (splitItems.length + 1 > maxLines || splitTokens + item.tokens > maxSourceTokens)
          ) {
            emitChunk(splitItems);
            splitItems = [];
            splitTokens = 0;
          }
          splitItems.push(item);
          splitTokens += item.tokens;
        }
        if (splitItems.length > 0) {
          emitChunk(splitItems);
        }
      }
    }

    if (accItems.length > 0) {
      emitChunk(accItems);
    }
  }

  return chunks;
}

export interface StoryMapChunkSummary {
  chunkId: string;
  contentHash: string;
  file: string;
  scenes: string[];
  lineRange?: [number, number];
  summary?: string;
  events?: string[] | string;
  entryState?: string;
  exitState?: string;
  activeCharacters?: string[];
  charactersPresent?: string[];
  characterMoments?: Record<string, unknown> | string[];
  addressingCues?: Record<string, unknown> | string[];
  speechCues?: Record<string, unknown> | string[];
  branchOrTwistHints?: string[];
  keyEvents?: string[];
  branchHint?: string;
  personaSignals?: Record<string, string>;
  updatedAt?: string;
}

export interface StoryArcNode {
  arcId: string;
  title: string;
  chunkIds: string[];
  files?: string[];
  summary: string;
  entryState?: string;
  exitState?: string;
  branchHint?: string;
  keyEvents?: string[];
  charactersPresent?: string[];
}

export interface StoryTreeNode {
  nodeId: string;
  title?: string;
  summary: string;
  chunkIds: string[];
  files?: string[];
  scenes?: string[];
}

export interface StoryTreeBranch {
  branchId: string;
  name: string;
  parentBranchId?: string | null;
  forkAfterChunkId?: string | null;
  forkAfterNodeId?: string | null;
  summary?: string;
  chunkIds: string[];
  files?: string[];
  nodes?: StoryTreeNode[];
}

export interface StoryTreeFile {
  schema: 1;
  worldPrimer: string;
  stage0Digest?: string;
  stage2Digest?: string;
  initialTiers: Record<string, CharacterRoleTier>;
  chunks: Record<string, StoryMapChunkSummary>;
  arcs?: StoryArcNode[];
  tree?: {
    rootBranch: string;
    branches: StoryTreeBranch[];
  };
  updatedAt: string;
}

/**
 * Checks whether the workspace `.papercup/data/vn/persona.json` exists (non-symlink)
 * and parses to at least 1 valid PersonaCard (rejecting empty `{}` files).
 */
export function hasPopulatedWorkspacePersonaFile(workspace: string): boolean {
  const wsPaths = resolveWorkspacePaths(workspace);
  const filePath = wsPaths.personaFile;
  if (isSymlinkPath(filePath) || !fs.existsSync(filePath)) return false;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_STORY_TREE_BYTES) return false;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const { cards } = parsePersonaMap(raw as Record<string, unknown>);
    return Object.keys(cards).length > 0;
  } catch {
    return false;
  }
}

/**
 * Deterministically rescues complete top-level `"key": <valid-json-value>` entries from a
 * truncated JSON object (e.g. when an LLM hits output max_tokens mid-response).
 * Never synthesizes or guesses the incomplete trailing entry.
 */
export function rescueTruncatedTopLevelJsonObject(rawText: string): Record<string, unknown> {
  const cleaned = String(rawText ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  let start = cleaned.indexOf('{');
  if (start < 0) return {};

  const parseFrom = (text: string, openIdx: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    let i = openIdx + 1;
    const len = text.length;

    const skipWs = () => {
      while (i < len && /\s/.test(text[i])) i++;
    };

    const readJsonStringEnd = (pos: number): number => {
      if (pos >= len || text[pos] !== '"') return -1;
      let p = pos + 1;
      let esc = false;
      while (p < len) {
        const ch = text[p];
        if (esc) {
          esc = false;
        } else if (ch === '\\') {
          esc = true;
        } else if (ch === '"') {
          return p;
        }
        p++;
      }
      return -1;
    };

    while (i < len) {
      skipWs();
      if (i >= len || text[i] === '}') break;
      if (text[i] === ',') {
        i++;
        continue;
      }
      if (text[i] !== '"') break;

      const keyEnd = readJsonStringEnd(i);
      if (keyEnd < 0) break;
      let key: string;
      try {
        key = JSON.parse(text.slice(i, keyEnd + 1));
      } catch {
        break;
      }
      i = keyEnd + 1;
      skipWs();
      if (i >= len || text[i] !== ':') break;
      i++;
      skipWs();
      if (i >= len) break;

      const valStart = i;
      const firstCh = text[i];
      let valEnd = -1;

      if (firstCh === '{' || firstCh === '[') {
        let depth = 0;
        let inStr = false;
        let esc = false;
        while (i < len) {
          const ch = text[i];
          if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
          } else {
            if (ch === '"') inStr = true;
            else if (ch === '{' || ch === '[') depth++;
            else if (ch === '}' || ch === ']') {
              depth--;
              if (depth === 0) {
                valEnd = i;
                i++;
                break;
              }
            }
          }
          i++;
        }
        if (valEnd < 0) break;
      } else if (firstCh === '"') {
        valEnd = readJsonStringEnd(i);
        if (valEnd < 0) break;
        i = valEnd + 1;
      } else {
        while (i < len && text[i] !== ',' && text[i] !== '}' && !/\s/.test(text[i])) i++;
        valEnd = i - 1;
      }

      const rawSlice = text.slice(valStart, valEnd + 1);
      try {
        out[key] = JSON.parse(rawSlice);
      } catch {
        break;
      }
    }
    return out;
  };

  const top = parseFrom(cleaned, start);
  if (Object.keys(top).length > 0) {
    for (const wrapper of ['personas', 'persona', 'characters']) {
      const inner = top[wrapper];
      if (inner && typeof inner === 'object' && !Array.isArray(inner) && Object.keys(top).length === 1) {
        return inner as Record<string, unknown>;
      }
    }
    return top;
  }

  // Handle truncated wrapper like `{"personas": { "charA": {...}, "charB": ...`
  const wrapperMatch = /^\{\s*"(?:personas|persona|characters)"\s*:\s*\{/i.exec(cleaned.slice(start));
  if (wrapperMatch) {
    const innerOpen = start + wrapperMatch[0].length - 1;
    return parseFrom(cleaned, innerOpen);
  }
  return {};
}

export function readStoryTreeFile(workspace: string): StoryTreeFile | null {
  const wsPaths = resolveWorkspacePaths(workspace);
  const filePath = wsPaths.storyTreeFile;
  if (isSymlinkPath(filePath) || !fs.existsSync(filePath)) return null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > MAX_STORY_TREE_BYTES) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      parsed.schema !== 1 ||
      !parsed.chunks ||
      typeof parsed.chunks !== 'object' ||
      Array.isArray(parsed.chunks)
    ) {
      return null;
    }
    return parsed as unknown as StoryTreeFile;
  } catch {
    return null;
  }
}

export function writeStoryTreeFile(workspace: string, doc: StoryTreeFile): string {
  const wsPaths = resolveWorkspacePaths(workspace);
  const filePath = wsPaths.storyTreeFile;
  const safePath = insideWorkspace(workspace, filePath);
  if (!safePath) {
    throw new Error(`Refusing to write story_tree.json outside workspace: ${filePath}`);
  }
  if (isSymlinkPath(filePath) || isSymlinkPath(wsPaths.vnDir)) {
    throw new Error(`Refusing to write symlink story_tree.json: ${filePath}`);
  }
  fs.mkdirSync(path.dirname(safePath), { recursive: true });
  const payload: StoryTreeFile = {
    ...doc,
    schema: 1,
    updatedAt: doc.updatedAt || new Date().toISOString(),
  };
  const tmpPath = `${safePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, safePath);
  return safePath;
}

function formatChunkSummaryText(summary: StoryMapChunkSummary): string {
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

function estimateSummaryTokens(summary: StoryMapChunkSummary): number {
  const parts: string[] = [
    summary.chunkId,
    summary.file,
    formatChunkSummaryText(summary),
    ...(summary.scenes ?? []),
    ...(summary.keyEvents ?? []),
    ...(summary.charactersPresent ?? []),
    ...(summary.activeCharacters ?? []),
    ...(summary.branchOrTwistHints ?? []),
  ];
  if (summary.entryState) parts.push(summary.entryState);
  if (summary.exitState) parts.push(summary.exitState);
  if (summary.branchHint) parts.push(summary.branchHint);
  if (summary.personaSignals) {
    for (const [k, v] of Object.entries(summary.personaSignals)) {
      parts.push(`${k}:${v}`);
    }
  }
  return estimateTextTokens(parts.join(' ')) + 12;
}

function normalizeSummaryList(
  summaries: readonly StoryMapChunkSummary[] | Record<string, StoryMapChunkSummary>
): StoryMapChunkSummary[] {
  return Array.isArray(summaries) ? [...summaries] : Object.values(summaries || {});
}

export function needsHierarchicalFold(
  summaries: readonly StoryMapChunkSummary[] | Record<string, StoryMapChunkSummary>,
  options?: { maxDirectChunks?: number; maxSkeletonTokens?: number }
): boolean {
  const list = normalizeSummaryList(summaries);
  const maxDirectChunks =
    typeof options?.maxDirectChunks === 'number' &&
    Number.isFinite(options.maxDirectChunks) &&
    options.maxDirectChunks >= 1
      ? Math.floor(options.maxDirectChunks)
      : DEFAULT_FOLD_MAX_DIRECT_CHUNKS;
  const maxSkeletonTokens =
    typeof options?.maxSkeletonTokens === 'number' &&
    Number.isFinite(options.maxSkeletonTokens) &&
    options.maxSkeletonTokens >= 1
      ? Math.floor(options.maxSkeletonTokens)
      : DEFAULT_FOLD_MAX_SKELETON_TOKENS;

  if (list.length > maxDirectChunks) return true;
  let totalTokens = 0;
  for (const s of list) {
    totalTokens += estimateSummaryTokens(s);
    if (totalTokens > maxSkeletonTokens) return true;
  }
  return false;
}

export interface StoryFoldBucket {
  bucketId: string;
  prefix: string;
  files: string[];
  summaries: StoryMapChunkSummary[];
  estimatedTokens: number;
}

function extractFileGroupPrefix(rawFile: string): string {
  const normalized = rawFile.replace(/\\/g, '/').trim();
  if (!normalized) return 'default';
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash > 0) {
    return normalized.slice(0, lastSlash).toLowerCase();
  }
  const dot = normalized.lastIndexOf('.');
  const stem = (dot > 0 ? normalized.slice(0, dot) : normalized).toLowerCase();
  const sepIdx = stem.search(/[_-]/);
  if (sepIdx > 0) {
    return stem.slice(0, sepIdx);
  }
  const alphaMatch = /^([a-z\u3040-\u30ff\u4e00-\u9fff]+)/i.exec(stem);
  if (alphaMatch && alphaMatch[1]) {
    return alphaMatch[1];
  }
  return stem || 'default';
}

export function bucketSummariesForFold(
  summaries: readonly StoryMapChunkSummary[] | Record<string, StoryMapChunkSummary>,
  options?: { maxBucketTokens?: number; maxBucketItems?: number }
): StoryFoldBucket[] {
  const list = normalizeSummaryList(summaries);
  if (list.length === 0) return [];

  const maxBucketTokens =
    typeof options?.maxBucketTokens === 'number' &&
    Number.isFinite(options.maxBucketTokens) &&
    options.maxBucketTokens >= 1
      ? Math.floor(options.maxBucketTokens)
      : DEFAULT_BUCKET_MAX_TOKENS;
  const maxBucketItems =
    typeof options?.maxBucketItems === 'number' &&
    Number.isFinite(options.maxBucketItems) &&
    options.maxBucketItems >= 1
      ? Math.floor(options.maxBucketItems)
      : DEFAULT_BUCKET_MAX_ITEMS;

  list.sort(
    (a, b) => compareNaturalStable(a.file, b.file) || compareNaturalStable(a.chunkId, b.chunkId)
  );

  // Step 1: group same-file split chunks together first.
  const fileGroups: Array<{
    file: string;
    prefix: string;
    items: Array<{ summary: StoryMapChunkSummary; tokens: number }>;
    tokens: number;
  }> = [];
  for (const s of list) {
    const tokens = estimateSummaryTokens(s);
    const prev = fileGroups[fileGroups.length - 1];
    if (prev && prev.file === s.file) {
      prev.items.push({ summary: s, tokens });
      prev.tokens += tokens;
    } else {
      fileGroups.push({
        file: s.file,
        prefix: extractFileGroupPrefix(s.file),
        items: [{ summary: s, tokens }],
        tokens,
      });
    }
  }

  // Step 2: pack adjacent same-prefix groups into bounded buckets; split oversized single-file groups cleanly.
  const buckets: StoryFoldBucket[] = [];
  let seq = 0;
  let curPrefix = '';
  let curItems: Array<{ summary: StoryMapChunkSummary; tokens: number }> = [];
  let curTokens = 0;

  const flushBucket = () => {
    if (curItems.length === 0) return;
    seq += 1;
    const files: string[] = [];
    const seenFiles = new Set<string>();
    const outSummaries: StoryMapChunkSummary[] = [];
    for (const it of curItems) {
      outSummaries.push(it.summary);
      if (it.summary.file && !seenFiles.has(it.summary.file)) {
        seenFiles.add(it.summary.file);
        files.push(it.summary.file);
      }
    }
    buckets.push({
      bucketId: `bucket_${String(seq).padStart(4, '0')}`,
      prefix: curPrefix || 'default',
      files,
      summaries: outSummaries,
      estimatedTokens: curTokens,
    });
    curItems = [];
    curTokens = 0;
  };

  for (const group of fileGroups) {
    if (curItems.length > 0 && group.prefix !== curPrefix) {
      flushBucket();
    }
    curPrefix = group.prefix;

    const fitsInEmpty = group.items.length <= maxBucketItems && group.tokens <= maxBucketTokens;
    if (fitsInEmpty) {
      if (
        curItems.length > 0 &&
        (curItems.length + group.items.length > maxBucketItems ||
          curTokens + group.tokens > maxBucketTokens)
      ) {
        flushBucket();
        curPrefix = group.prefix;
      }
      curItems.push(...group.items);
      curTokens += group.tokens;
    } else {
      if (curItems.length > 0) {
        flushBucket();
        curPrefix = group.prefix;
      }
      for (const item of group.items) {
        if (
          curItems.length > 0 &&
          (curItems.length + 1 > maxBucketItems || curTokens + item.tokens > maxBucketTokens)
        ) {
          flushBucket();
          curPrefix = group.prefix;
        }
        curItems.push(item);
        curTokens += item.tokens;
      }
      flushBucket();
    }
  }

  flushBucket();
  return buckets;
}

export interface QaStoryContext {
  branchId?: string;
  branchName?: string;
  precedingSummaries: string[];
}

interface TimelineEntry {
  nodeId: string;
  chunkIds: string[];
  files: string[];
  scenes: string[];
  summary: string;
}

function buildBranchTimeline(
  branch: StoryTreeBranch,
  chunkMap: Record<string, StoryMapChunkSummary>
): TimelineEntry[] {
  if (Array.isArray(branch.nodes) && branch.nodes.length > 0) {
    return branch.nodes.map((node) => {
      const chunkIds = Array.isArray(node.chunkIds) ? node.chunkIds.filter(Boolean) : [];
      const files = new Set<string>(Array.isArray(node.files) ? node.files.filter(Boolean) : []);
      const scenes = new Set<string>(Array.isArray(node.scenes) ? node.scenes.filter(Boolean) : []);
      let summary = typeof node.summary === 'string' ? node.summary.trim() : '';
      const chunkSummaries: string[] = [];
      for (const cid of chunkIds) {
        const ch = chunkMap[cid];
        if (!ch) continue;
        if (ch.file) files.add(ch.file);
        for (const sc of ch.scenes ?? []) {
          if (sc) scenes.add(sc);
        }
        const chText = formatChunkSummaryText(ch);
        if (!summary && chText) {
          chunkSummaries.push(chText);
        }
      }
      if (!summary && chunkSummaries.length > 0) {
        summary = chunkSummaries.join(' ');
      }
      return {
        nodeId: node.nodeId,
        chunkIds,
        files: Array.from(files),
        scenes: Array.from(scenes),
        summary,
      };
    });
  }

  const out: TimelineEntry[] = [];
  for (const cid of branch.chunkIds ?? []) {
    const ch = chunkMap[cid];
    if (!ch) {
      out.push({ nodeId: cid, chunkIds: [cid], files: [], scenes: [], summary: '' });
      continue;
    }
    out.push({
      nodeId: ch.chunkId,
      chunkIds: [ch.chunkId],
      files: ch.file ? [ch.file] : [],
      scenes: [...(ch.scenes ?? [])],
      summary: formatChunkSummaryText(ch),
    });
  }
  return out;
}

function entryMatchesTargets(
  entry: TimelineEntry,
  matchedChunkIds: ReadonlySet<string>,
  rowFiles: ReadonlySet<string>,
  rowScenes: ReadonlySet<string>
): number {
  let score = 0;
  for (const cid of entry.chunkIds) {
    if (matchedChunkIds.has(cid)) score += 10;
  }
  const hasFile = entry.files.some((f) => rowFiles.has(f));
  const hasScene = rowScenes.size > 0 && entry.scenes.some((s) => rowScenes.has(s));
  if (hasFile && hasScene) score += 6;
  else if (hasFile) score += 3;
  else if (hasScene) score += 1;
  return score;
}

export function resolveStoryContextForQaRows(
  storyTree: StoryTreeFile | null,
  rows: ReadonlyArray<{ id?: unknown; file?: unknown; scene?: unknown }>
): QaStoryContext {
  if (!storyTree || !rows || rows.length === 0) {
    return { precedingSummaries: [] };
  }

  const rowFiles = new Set<string>();
  const rowScenes = new Set<string>();
  for (const r of rows) {
    const f = typeof r.file === 'string' ? r.file.trim() : '';
    const s = typeof r.scene === 'string' ? r.scene.trim() : '';
    if (f) rowFiles.add(f);
    if (s) rowScenes.add(s);
  }
  if (rowFiles.size === 0 && rowScenes.size === 0) {
    return { precedingSummaries: [] };
  }

  const chunkMap = storyTree.chunks ?? {};
  const allChunks = Object.values(chunkMap).sort(
    (a, b) => compareNaturalStable(a.file, b.file) || compareNaturalStable(a.chunkId, b.chunkId)
  );

  // Find chunks matching target rows: prefer file+scene match, then file match, then scene match.
  let matchedChunks = allChunks.filter(
    (ch) =>
      rowFiles.has(ch.file) &&
      (rowScenes.size === 0 || ch.scenes.length === 0 || ch.scenes.some((sc) => rowScenes.has(sc)))
  );
  if (matchedChunks.length === 0 && rowFiles.size > 0) {
    matchedChunks = allChunks.filter((ch) => rowFiles.has(ch.file));
  }
  if (matchedChunks.length === 0 && rowScenes.size > 0) {
    matchedChunks = allChunks.filter((ch) => ch.scenes.some((sc) => rowScenes.has(sc)));
  }
  const matchedChunkIds = new Set(matchedChunks.map((c) => c.chunkId));

  const branches = storyTree.tree?.branches ?? [];
  if (branches.length > 0) {
    const rootBranchId = storyTree.tree?.rootBranch || '';
    const branchById = new Map<string, StoryTreeBranch>();
    const timelineByBranch = new Map<string, TimelineEntry[]>();
    for (const b of branches) {
      branchById.set(b.branchId, b);
      timelineByBranch.set(b.branchId, buildBranchTimeline(b, chunkMap));
    }

    let bestBranch: StoryTreeBranch | null = null;
    let bestScore = 0;
    for (const branch of branches) {
      const timeline = timelineByBranch.get(branch.branchId) ?? [];
      let branchScore = 0;
      for (const entry of timeline) {
        branchScore += entryMatchesTargets(entry, matchedChunkIds, rowFiles, rowScenes);
      }
      if (branchScore === 0 && Array.isArray(branch.files)) {
        if (branch.files.some((f) => rowFiles.has(f))) {
          branchScore = 2;
        }
      }
      const preferOverBest =
        branchScore > bestScore ||
        (branchScore > 0 &&
          branchScore === bestScore &&
          bestBranch?.branchId === rootBranchId &&
          branch.branchId !== rootBranchId);
      if (preferOverBest) {
        bestScore = branchScore;
        bestBranch = branch;
      }
    }

    if (bestBranch) {
      // Walk strictly upward along parentBranchId (never visiting sibling branches).
      const chain: StoryTreeBranch[] = [];
      const visited = new Set<string>();
      let cur: StoryTreeBranch | undefined = bestBranch;
      while (cur && !visited.has(cur.branchId)) {
        visited.add(cur.branchId);
        chain.push(cur);
        const parentId: string | undefined = cur.parentBranchId?.trim();
        cur = parentId ? branchById.get(parentId) : undefined;
      }
      chain.reverse();

      const lineageEntries: TimelineEntry[] = [];
      for (let i = 0; i < chain.length; i++) {
        const branch = chain[i];
        const timeline = timelineByBranch.get(branch.branchId) ?? [];
        const nextChild = i + 1 < chain.length ? chain[i + 1] : null;
        if (nextChild) {
          const forkNodeId = nextChild.forkAfterNodeId?.trim() || '';
          const forkChunkId = nextChild.forkAfterChunkId?.trim() || '';
          let cutoff = timeline.length - 1;
          if (forkNodeId) {
            const idx = timeline.findIndex((e) => e.nodeId === forkNodeId);
            if (idx >= 0) cutoff = idx;
          } else if (forkChunkId) {
            const idx = timeline.findIndex((e) => e.chunkIds.includes(forkChunkId));
            if (idx >= 0) cutoff = idx;
          }
          for (let j = 0; j <= cutoff && j < timeline.length; j++) {
            lineageEntries.push(timeline[j]);
          }
        } else {
          lineageEntries.push(...timeline);
        }
      }

      let firstMatchIdx = -1;
      for (let i = 0; i < lineageEntries.length; i++) {
        if (entryMatchesTargets(lineageEntries[i], matchedChunkIds, rowFiles, rowScenes) > 0) {
          firstMatchIdx = i;
          break;
        }
      }

      const precedingSummaries: string[] = [];
      const seenSummaries = new Set<string>();
      const endIdx = firstMatchIdx >= 0 ? firstMatchIdx : lineageEntries.length;
      for (let i = endIdx - 1; i >= 0 && precedingSummaries.length < 2; i--) {
        const text = lineageEntries[i].summary.trim();
        if (text && !seenSummaries.has(text)) {
          seenSummaries.add(text);
          precedingSummaries.unshift(text);
        }
      }

      return {
        branchId: bestBranch.branchId,
        branchName: bestBranch.name,
        precedingSummaries,
      };
    }
  }

  // Fallback when storyTree.tree is absent: use naturally ordered chunks with strict branchHint isolation.
  if (matchedChunks.length === 0) {
    return { precedingSummaries: [] };
  }
  const firstMatched = matchedChunks[0];
  const targetHint = firstMatched.branchHint?.trim() || '';
  const firstIdx = allChunks.findIndex((c) => c.chunkId === firstMatched.chunkId);
  const precedingSummaries: string[] = [];
  const seenSummaries = new Set<string>();
  for (let i = firstIdx - 1; i >= 0 && precedingSummaries.length < 2; i--) {
    const ch = allChunks[i];
    const chHint = ch.branchHint?.trim() || '';
    const branchCompatible =
      !chHint || chHint === 'common' || (targetHint !== '' && chHint === targetHint);
    if (!branchCompatible) continue;
    const text = formatChunkSummaryText(ch);
    if (text && !seenSummaries.has(text)) {
      seenSummaries.add(text);
      precedingSummaries.unshift(text);
    }
  }

  return {
    ...(targetHint ? { branchId: targetHint } : {}),
    precedingSummaries,
  };
}

export type QaIssueSeverity = 'high' | 'medium' | 'low';

export interface StructuredQaIssue {
  id?: string;
  rowId?: string;
  severity: QaIssueSeverity | (string & {});
  category?: string;
  reason: string;
  suggestedTarget?: string;
}

export interface QaRowCandidate {
  id: string;
  source: string;
  target: string;
  kind?: string;
  speaker?: string;
  file?: string;
  line?: number;
  scene?: string;
}

export interface AcceptedQaFix {
  rowId: string;
  issue: StructuredQaIssue;
  previousTarget: string;
  suggestedTarget: string;
}

export interface RejectedQaFix {
  rowId: string;
  issue: StructuredQaIssue;
  suggestedTarget?: string;
  reasons: string[];
}

export interface QaFixValidationResult {
  acceptedFixes: AcceptedQaFix[];
  rejectedFixes: RejectedQaFix[];
  skippedIssues: StructuredQaIssue[];
}

const DEFAULT_ALLOWED_QA_SEVERITIES: ReadonlySet<string> = new Set(['high']);

/**
 * General invariant: when source text encodes line breaks as two-character literal `\n`
 * control tokens (and contains no raw LF/CR characters), LLMs emitting JSON frequently
 * single-escape `\n`, which JSON.parse decodes into raw LF/CRLF. Normalize raw line breaks
 * back to literal `\n` ONLY in this unambiguous case before running deterministic qaReport
 * (which still strictly enforces exact control-token count and order).
 */
export function normalizeSuggestedTargetNewlines(source: string, suggestedTarget: string): string {
  const sourceHasLiteralNewline = source.includes('\\n');
  const sourceHasRawNewline = /[\r\n]/.test(source);
  if (sourceHasLiteralNewline && !sourceHasRawNewline && /[\r\n]/.test(suggestedTarget)) {
    return suggestedTarget.replace(/\r\n|\r|\n/g, '\\n');
  }
  return suggestedTarget;
}

export function validateAndPartitionQaFixes(
  issues: ReadonlyArray<StructuredQaIssue>,
  rowLookup: ReadonlyMap<string, QaRowCandidate> | Record<string, QaRowCandidate>,
  profile: LocalizationProfile,
  memory: ProjectMemory,
  options?: {
    controlPattern?: string | null;
    allowedSeverities?: ReadonlySet<string>;
  }
): QaFixValidationResult {
  const allowedSeverities = new Set(
    Array.from(options?.allowedSeverities ?? DEFAULT_ALLOWED_QA_SEVERITIES).map((s) =>
      String(s).trim().toLowerCase()
    )
  );
  const controlPattern = options?.controlPattern;

  const isRowMap = rowLookup instanceof Map;
  const getRow = (rowId: string): QaRowCandidate | undefined =>
    isRowMap
      ? (rowLookup as ReadonlyMap<string, QaRowCandidate>).get(rowId)
      : (rowLookup as Record<string, QaRowCandidate>)[rowId];

  const allRows: QaRowCandidate[] = isRowMap
    ? Array.from((rowLookup as ReadonlyMap<string, QaRowCandidate>).values())
    : Object.values(rowLookup as Record<string, QaRowCandidate>);

  const acceptedFixes: AcceptedQaFix[] = [];
  const rejectedFixes: RejectedQaFix[] = [];
  const skippedIssues: StructuredQaIssue[] = [];

  const stage1Passed: Array<{
    rowId: string;
    issue: StructuredQaIssue;
    row: QaRowCandidate;
    suggestedTarget: string;
  }> = [];
  const seenRowIds = new Set<string>();

  for (const issue of issues) {
    const severity = String(issue.severity ?? '').trim().toLowerCase();
    if (!allowedSeverities.has(severity)) {
      skippedIssues.push(issue);
      continue;
    }

    const suggestedTarget = typeof issue.suggestedTarget === 'string' ? issue.suggestedTarget : '';
    if (!suggestedTarget.trim()) {
      skippedIssues.push(issue);
      continue;
    }

    const rowId = String(issue.id ?? issue.rowId ?? '').trim();
    const row = rowId ? getRow(rowId) : undefined;
    if (!row) {
      rejectedFixes.push({
        rowId,
        issue,
        suggestedTarget,
        reasons: [`找不到目标行：${rowId || '(empty)'}`],
      });
      continue;
    }

    const normalizedTarget = normalizeSuggestedTargetNewlines(row.source, suggestedTarget);

    if (normalizedTarget === row.target) {
      skippedIssues.push(issue);
      continue;
    }

    if (seenRowIds.has(rowId)) {
      rejectedFixes.push({
        rowId,
        issue,
        suggestedTarget: normalizedTarget,
        reasons: [`同一行存在重复的自动修复建议：${rowId}`],
      });
      continue;
    }
    seenRowIds.add(rowId);

    const report = qaReport(row.source, normalizedTarget, profile, memory.glossary, {
      controlPattern,
      allowLineReflow: isReflowableRpgMakerRowId(rowId, controlPattern),
    });
    if (report.blocked) {
      const errorReasons = report.findings
        .filter((f) => f.severity === 'error')
        .map((f) => `[${f.severity}] ${f.rule}: ${f.message}`);
      rejectedFixes.push({
        rowId,
        issue,
        suggestedTarget: normalizedTarget,
        reasons: errorReasons.length > 0 ? errorReasons : report.lines(),
      });
      continue;
    }

    stage1Passed.push({ rowId, issue, row, suggestedTarget: normalizedTarget });
  }

  if (stage1Passed.length === 0) {
    return { acceptedFixes, rejectedFixes, skippedIssues };
  }

  const candidateTargetById = new Map<string, string>();
  for (const cand of stage1Passed) {
    candidateTargetById.set(cand.rowId, cand.suggestedTarget);
  }

  const candidateRows = allRows.map((row) => {
    const nextTarget = candidateTargetById.get(row.id);
    return nextTarget !== undefined ? { ...row, target: nextTarget } : row;
  });

  const crossRowFindings = checkCrossRowNameConsistency(candidateRows, {
    characters: memory.characters,
    controlPattern,
  });

  for (const cand of stage1Passed) {
    const rowFindings = (crossRowFindings.get(cand.rowId) ?? []).filter(
      (f) => f.severity === 'error'
    );
    if (rowFindings.length > 0) {
      rejectedFixes.push({
        rowId: cand.rowId,
        issue: cand.issue,
        suggestedTarget: cand.suggestedTarget,
        reasons: rowFindings.map((f) => `[${f.severity}] ${f.rule}: ${f.message}`),
      });
      continue;
    }

    acceptedFixes.push({
      rowId: cand.rowId,
      issue: cand.issue,
      previousTarget: cand.row.target,
      suggestedTarget: cand.suggestedTarget,
    });
  }

  return { acceptedFixes, rejectedFixes, skippedIssues };
}
