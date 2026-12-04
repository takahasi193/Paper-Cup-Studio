/**
 * Dual Oracles for v2 GameAdapter verification:
 *   - Oracle 1 (`verifyAdapterStatic`): builds a clean original-game view (overlaying
 *     `.papercup_backup/` originals when present), validates corpus extraction sanity,
 *     generates deterministic variable-length Chinese probe patches, applies them in an
 *     isolated sandbox, re-extracts, and verifies mutated probe rows + untouched neighbors.
 *   - Oracle 2 (`runRuntimeSmokeOracle`): thin engine-agnostic wrapper over `runSmokeTest`
 *     for real process launch, screenshot capture, and crash diagnostics.
 *
 * Pure TypeScript using Node standard modules only.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseAndValidateCorpusJsonl,
  runAdapterCommand,
  runAdapterExtractToWorkspace,
  validatePatchManifestBundle,
  type AdapterCorpusRow,
  type ResolvedGameAdapter,
} from './adapter.js';
import {
  loadProjectHarnessEngineJson,
  projectHarnessDir,
  sha256Hex,
  staysInside,
} from './archives.js';
import { writebackVnCopy } from './core.js';
import { mergeLocalizedUiAssetsIntoPatchDir, type PatchArtifactEntry } from './patch.js';
import {
  auditAdapterFontCoverage,
  type AdapterFontArtifactRef,
} from './fonts.js';
import {
  displayRel,
  insideWorkspace,
  isSymlinkPath,
  loadProfile,
  loadWorkspacePatchConfig,
  realpathSafe,
  resolveWorkspaceControlPattern,
  type LocalizationProfile,
} from './profile.js';
import { extractControls } from './qa.js';
import {
  isNonDialogueConfigPath,
  runSmokeTest,
  type SmokeExecutionDriver,
  type SmokeFinding,
  type SmokeMode,
  type SmokeReport,
  type SmokeVisionBridge,
} from './smoke.js';
import { resolveWorkspacePaths } from './workspace-paths.js';

export type SmokeVisionAdapter = SmokeVisionBridge;
export { auditAdapterFontCoverage, type AdapterFontArtifactRef };

export class OracleError extends Error {}

export interface AdapterStaticProbeCheck {
  id: string;
  file: string;
  line: number;
  source: string;
  expectedTarget: string;
  readbackSource: string;
}

export interface SourceEncodingAuditSample {
  id: string;
  file: string;
  line: number;
  source: string;
  reason: string;
}

export interface SourceEncodingAuditResult {
  ok: boolean;
  warnings: string[];
  fffdRows: number;
  mojibakeRows: number;
  samples: SourceEncodingAuditSample[];
}

export interface UiTechnicalKeyAuditSample {
  id: string;
  file: string;
  line: number;
  source: string;
  category: 'prohibit_chars' | 'config_enum' | 'asset_path';
  reason: string;
}

export interface UiTechnicalKeyAuditResult {
  ok: boolean;
  warnings: string[];
  leakedRows: number;
  samples: UiTechnicalKeyAuditSample[];
}

export interface CorpusStructureAuditSample {
  id: string;
  file: string;
  line: number;
  source: string;
  category: 'unbalanced_dialogue_quotes' | 'duplicate_name_explosion';
  reason: string;
}

export interface CorpusStructureAuditResult {
  ok: boolean;
  warnings: string[];
  sayRows: number;
  unbalancedQuoteRows: number;
  unbalancedQuoteRatio: number;
  nameRows: number;
  uniqueNameSources: number;
  uniqueNameRatio: number;
  samples: CorpusStructureAuditSample[];
}

export interface AdapterVerifyStaticResult {
  schema: 1;
  verifiedAt: string;
  adapterName: string;
  engine: string;
  tier: string;
  kind: string;
  ok: boolean;
  usedBackupOriginals: boolean;
  restoredBackupFiles: string[];
  counts: {
    total: number;
    say: number;
    ui: number;
  };
  probes: AdapterStaticProbeCheck[];
  neighborsChecked: number;
  artifactsVerified: number;
  digest: string;
  verifyReportPath: string;
  savedProbePatchDir?: string;
  encodingWarnings?: string[];
  structureWarnings?: string[];
  fontWarnings?: string[];
  uiAuditWarnings?: string[];
}

export interface ExtractReadinessAuditResult {
  oracle1Verified: boolean;
  encodingWarnings: string[];
  fontWarnings: string[];
  reminders: string[];
}

/**
 * Zero-assumption, non-blocking workspace readiness check run after extraction.
 * Inspects source corpus encoding, bundled/.tft/bitmap-atlas font coverage, and
 * whether an Oracle 1 verification report exists for the active adapter, without
 * imposing any assumption on how patches will be delivered (archive/loose/hook/delta).
 */
export function auditExtractedWorkspaceReadiness(
  workspace: string,
  options: { gameDir?: string; adapterName?: string; homeDir?: string | null } = {}
): ExtractReadinessAuditResult {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const loadedProf = loadProfile(ws);
  const profile = loadedProf.profile ?? defaultSmokeLocalizationProfile();

  const rows = readCorpusRowsFromWorkspaceBuild(ws);
  const encodingWarnings =
    rows.length > 0 ? auditSourceCorpusEncoding(rows, profile.sourceLang).warnings : [];

  let resolvedGameDir = ws;
  if (options.gameDir?.trim()) {
    const candidate = path.isAbsolute(options.gameDir)
      ? path.resolve(options.gameDir)
      : path.resolve(ws, options.gameDir);
    if (!isSymlinkPath(candidate) && fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      resolvedGameDir = candidate;
    }
  }
  const emptyProbePatchDir = path.join(wsPaths.tmpDir, '__readiness_empty_probe_dir__');
  const fontWarnings = auditAdapterFontCoverage(
    resolvedGameDir,
    emptyProbePatchDir,
    [],
    profile.targetLang,
    { workspaceDir: ws }
  );

  let oracle1Verified = false;
  try {
    if (!isSymlinkPath(wsPaths.adapterVerifyFile) && fs.existsSync(wsPaths.adapterVerifyFile)) {
      const parsed = JSON.parse(fs.readFileSync(wsPaths.adapterVerifyFile, 'utf8')) as {
        ok?: unknown;
        adapterName?: unknown;
      };
      const wantedName = options.adapterName?.trim();
      oracle1Verified =
        parsed?.ok === true &&
        (!wantedName ||
          typeof parsed.adapterName !== 'string' ||
          parsed.adapterName.trim() === wantedName);
    }
  } catch {
    oracle1Verified = false;
  }

  const reminders: string[] = [];
  if (/^zh(?:[-_]|$)/i.test(profile.targetLang) && fontWarnings.length > 0) {
    reminders.push(
      '字体与字模提醒：冒烟验证中文出字时必须包含纯简体独有字（如「这/为/们/说/么/个」），严禁仅用与日文字库重合的汉字（如「漆黑一片」）代替字体覆盖检查。'
    );
  }
  if (!oracle1Verified) {
    reminders.push(
      '验证提醒（非阻塞）：标准文件替换类适配器建议运行 `vn_adapter_verify`（Oracle 1）做静默变长回读与字体审计；若采用 Hook DLL 或安装期差分（Delta）等动态注入方案，可跳过静态回读，直接通过带纯简体独有字的 `vn_smoke_test` 实机核验出字。'
    );
  }

  return {
    oracle1Verified,
    encodingWarnings,
    fontWarnings,
    reminders,
  };
}

export interface RuntimeSmokeOracleResult {
  ok: boolean;
  reportPath: string;
  patchManifestPath: string;
  targetExe: string;
  targetArch: 'x86' | 'x64' | 'unknown';
  stepsAdvanced: number;
  durationMs: number;
  screenshotPaths: string[];
  crashSummary: string | null;
  findings: SmokeFinding[];
  report: SmokeReport;
}

const LOW_SCENARIO_MIN_TOTAL_ROWS = 30;
const LOW_SCENARIO_MIN_SAY_ROWS = 10;
const LOW_SCENARIO_MIN_SAY_RATIO = 0.05;
const HARDLINK_MIN_BYTES = 4 * 1024 * 1024;

const VIEW_EXCLUDE_ANY_DEPTH = new Set(['.git', '.hg', '.svn', '.papercup', '.papercup_backup', 'papercup_backup']);
const VIEW_EXCLUDE_TOP = new Set([
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'patch',
  'unpacked',
  'build',
  'work',
  'results',
  'release',
  'backup',
  'backups',
]);
const VIEW_EXCLUDE_ROOT_FILES = new Set(['papercup.toml', '补丁说明.md']);
const MUTABLE_EXTS = new Set([
  '.ini', '.cfg', '.conf', '.sav', '.save', '.dat', '.cf', '.log', '.json', '.xml',
  '.toml', '.yaml', '.yml', '.txt', '.csv', '.ks', '.tjs', '.scn', '.rpy', '.rpyc',
  '.db', '.sqlite', '.sqlite3', '.reg', '.env', '.bak',
]);

function toPosix(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function stageFile(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  let sizeBytes = 0;
  try {
    sizeBytes = fs.statSync(src).size;
  } catch {
    sizeBytes = 0;
  }
  const ext = path.extname(src).toLowerCase();
  if (sizeBytes >= HARDLINK_MIN_BYTES && ext && !MUTABLE_EXTS.has(ext)) {
    try {
      fs.linkSync(src, dst);
      return;
    } catch {
      // fall back to copy
    }
  }
  fs.copyFileSync(src, dst);
}

function collectBackupFiles(backupDir: string): Map<string, string> {
  const map = new Map<string, string>();
  if (isSymlinkPath(backupDir) || !fs.existsSync(backupDir) || !fs.statSync(backupDir).isDirectory()) {
    return map;
  }
  const realBackup = realpathSafe(backupDir);
  const walk = (cur: string): void => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (isSymlinkPath(full)) continue;
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const rel = toPosix(path.relative(realBackup, full));
        if (rel) map.set(process.platform === 'win32' ? rel.toLowerCase() : rel, full);
      }
    }
  };
  walk(realBackup);
  return map;
}

function buildCleanOriginalGameView(
  sourceGameDir: string,
  destViewDir: string
): { usedBackupOriginals: boolean; restoredBackupFiles: string[] } {
  const realSource = realpathSafe(sourceGameDir);
  const backupDir = path.join(realSource, '.papercup_backup');
  const backupFiles = collectBackupFiles(backupDir);
  const restoredBackupFiles: string[] = [];
  const appliedBackupKeys = new Set<string>();

  const walk = (cur: string, depth: number): void => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (isSymlinkPath(full)) continue;
      const low = ent.name.toLowerCase();
      if (ent.isDirectory()) {
        if (VIEW_EXCLUDE_ANY_DEPTH.has(low)) continue;
        if (depth === 0 && (ent.name.startsWith('.') || VIEW_EXCLUDE_TOP.has(low))) continue;
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        if (low.endsWith('.bak')) continue;
        if (depth === 0 && VIEW_EXCLUDE_ROOT_FILES.has(low)) continue;
        const rel = toPosix(path.relative(realSource, full));
        const key = process.platform === 'win32' ? rel.toLowerCase() : rel;
        const backupSrc = backupFiles.get(key);
        const dst = path.join(destViewDir, rel);
        if (backupSrc) {
          stageFile(backupSrc, dst);
          appliedBackupKeys.add(key);
          restoredBackupFiles.push(rel);
        } else {
          stageFile(full, dst);
        }
      }
    }
  };
  walk(realSource, 0);

  // Also restore any backed-up file missing from live gameDir
  const realBackup = fs.existsSync(backupDir) && !isSymlinkPath(backupDir) ? realpathSafe(backupDir) : '';
  if (realBackup) {
    for (const [key, bSrc] of backupFiles.entries()) {
      if (appliedBackupKeys.has(key)) continue;
      const rel = toPosix(path.relative(realBackup, bSrc));
      if (!rel) continue;
      stageFile(bSrc, path.join(destViewDir, rel));
      restoredBackupFiles.push(rel);
    }
  }

  restoredBackupFiles.sort();
  return {
    usedBackupOriginals: restoredBackupFiles.length > 0,
    restoredBackupFiles,
  };
}

const INLINE_PLACEHOLDER_RE = /⟦(?:CTRL_\d+|\s*_?\d+(?:_\d+)*\s*)⟧|\{[A-Za-z_][A-Za-z0-9_.:-]*\}/g;

function extractProbePreservedTokens(core: string, controlPattern?: string | null): string[] {
  const controls = extractControls(core, controlPattern);
  const tokens = [...controls];
  const inlineMatches = core.match(INLINE_PLACEHOLDER_RE) ?? [];
  for (const tok of inlineMatches) {
    if (!tokens.some((existing) => existing.includes(tok))) {
      tokens.push(tok);
    }
  }
  return tokens;
}

function hasProbeInlineControl(text: string, controlPattern?: string | null): boolean {
  return extractProbePreservedTokens(text, controlPattern).length > 0;
}

function buildDeterministicProbeTarget(
  source: string,
  index: number,
  controlPattern?: string | null
): string {
  const bracketMarkerConflicts = (() => {
    if (!controlPattern || !controlPattern.trim()) return false;
    try {
      return new RegExp(controlPattern).test('【PCUP】');
    } catch {
      return false;
    }
  })();
  const marker = bracketMarkerConflicts ? 'PCUP ' : '【PCUP】';
  const templates = [
    `${marker}中文探针一：变长写回与重提取一致性校验测试`,
    `${marker}中文探针二：确认多段译文写回后长度变化不截断且相邻行不受影响`,
    `${marker}中文探针三：第三句边界长度探测样本`,
  ];
  let prefix = '';
  let suffix = '';
  let core = source;
  if (source.startsWith('「') && source.endsWith('」') && source.length > 2) {
    prefix = '「';
    suffix = '」';
    core = source.slice(1, -1);
  } else if (source.startsWith('『') && source.endsWith('』') && source.length > 2) {
    prefix = '『';
    suffix = '』';
    core = source.slice(1, -1);
  }
  const controlTail = extractProbePreservedTokens(core, controlPattern).join('');
  const body = templates[index % templates.length];
  let candidate = `${prefix}${body}${controlTail}${suffix}`;
  if (candidate === source || candidate.length === source.length) {
    candidate = `${prefix}${body}（变长${index + 1}）${controlTail}${suffix}`;
  }
  return candidate;
}

const NON_SAY_PRIORITY_KINDS = new Set(['name', 'choice', 'ui', 'button', 'menu']);

/**
 * Select diverse representative probe rows for Oracle 1:
 *   - Slot 1: clean `say` row (no inline controls/placeholders) if available
 *   - Slot 2: `say` row containing inline controls/placeholders (to catch adapters stripping them), else clean `say`
 *   - Slot 3: non-`say` row (`name` / `choice` / `ui` / `button` / `menu` / `system`) if present, else fallback
 */
export function pickRepresentativeProbeRows(
  rows: readonly AdapterCorpusRow[],
  maxRows = 3,
  controlPattern?: string | null
): AdapterCorpusRow[] {
  if (maxRows <= 0 || rows.length === 0) return [];

  const nonConfig = rows.filter((r) => !isNonDialogueConfigPath(r.file));
  const basePool = nonConfig.length > 0 ? nonConfig : rows;

  const isClean = (s: string): boolean =>
    !/[\r\n]/.test(s) && !/[\[\]<>⟦⟧{}]/.test(s) && !hasProbeInlineControl(s, controlPattern);

  const lengthBonus = (s: string): number => {
    if (/^[「『]/.test(s) || s.length >= 8) return 20;
    if (s.length >= 4) return 10;
    return 0;
  };

  const indexed = basePool.map((row, idx) => ({ row, idx }));
  const sayItems = indexed.filter((item) => item.row.kind === 'say');
  const nonSayItems = indexed.filter((item) => item.row.kind !== 'say');

  const rankedCleanSay = [...sayItems]
    .map((item) => {
      const s = item.row.source.trim();
      const score = (isClean(s) ? 30 : 0) + lengthBonus(s);
      return { ...item, score };
    })
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  const rankedControlSay = sayItems
    .filter((item) => hasProbeInlineControl(item.row.source, controlPattern))
    .map((item) => {
      const s = item.row.source.trim();
      const tokenCount = extractProbePreservedTokens(s, controlPattern).length;
      const score = tokenCount * 10 + lengthBonus(s);
      return { ...item, score };
    })
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  const rankedNonSay = [...nonSayItems]
    .map((item) => {
      const s = item.row.source.trim();
      const kindBonus = NON_SAY_PRIORITY_KINDS.has(item.row.kind) ? 20 : 0;
      const score = kindBonus + (isClean(s) ? 15 : 0) + (s.length >= 4 ? 10 : 0);
      return { ...item, score };
    })
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  const rankedFallback = [...indexed]
    .map((item) => {
      const s = item.row.source.trim();
      const score = (item.row.kind === 'say' ? 100 : 0) + (isClean(s) ? 30 : 0) + lengthBonus(s);
      return { ...item, score };
    })
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  const selected: AdapterCorpusRow[] = [];
  const seenIds = new Set<string>();
  const pushFirstFrom = (candidates: ReadonlyArray<{ row: AdapterCorpusRow }>): boolean => {
    for (const cand of candidates) {
      if (selected.length >= maxRows) return false;
      if (seenIds.has(cand.row.id)) continue;
      seenIds.add(cand.row.id);
      selected.push(cand.row);
      return true;
    }
    return false;
  };

  // Slot 1: clean `say` row (fallback to any `say` / any row)
  if (selected.length < maxRows) {
    if (!pushFirstFrom(rankedCleanSay)) {
      pushFirstFrom(rankedFallback);
    }
  }

  // Slot 2: `say` row containing inline controls/placeholders (fallback to clean/any `say`)
  if (selected.length < maxRows) {
    if (!pushFirstFrom(rankedControlSay)) {
      pushFirstFrom(rankedCleanSay);
    }
  }

  // Slot 3: non-`say` row (`name` / `choice` / `ui` / etc.) if present, else fallback
  if (selected.length < maxRows) {
    if (!pushFirstFrom(rankedNonSay)) {
      pushFirstFrom(rankedFallback);
    }
  }

  // Fill any extra slots if maxRows > 3
  while (selected.length < maxRows) {
    if (!pushFirstFrom(rankedFallback)) break;
  }

  return selected;
}

function overlayPatchIntoSandbox(
  patchDir: string,
  sandboxDir: string,
  artifacts: readonly PatchArtifactEntry[]
): void {
  const realPatch = realpathSafe(patchDir);
  const realSandbox = realpathSafe(sandboxDir);
  for (const art of artifacts) {
    const src = staysInside(realPatch, art.patch_rel);
    const dst = staysInside(realSandbox, art.install_rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (fs.existsSync(dst)) {
      // Unlink hardlink before replacing so cleanViewDir is never mutated
      fs.unlinkSync(dst);
    }
    fs.copyFileSync(src, dst);
  }
}

function copyDirectoryTree(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const full = path.join(srcDir, ent.name);
    if (isSymlinkPath(full)) continue;
    const out = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyDirectoryTree(full, out);
    } else if (ent.isFile()) {
      fs.copyFileSync(full, out);
    }
  }
}

function readCorpusRowsFromWorkspaceBuild(ws: string): AdapterCorpusRow[] {
  const wsPaths = resolveWorkspacePaths(ws);
  const rows: AdapterCorpusRow[] = [];
  for (const track of ['scenario', 'ui'] as const) {
    const fp = wsPaths.buildTrackFile(track);
    if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) continue;
    const raw = fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, '');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line) as Record<string, unknown>;
      rows.push({
        ...obj,
        id: String(obj.id || ''),
        file: String(obj.file || ''),
        line: Number(obj.line || 1),
        scene: String(obj.scene || ''),
        speaker: String(obj.speaker || ''),
        kind: String(obj.kind || 'system'),
        source: String(obj.source || ''),
        track,
      });
    }
  }
  return rows;
}

let cachedCp932AsGbkFingerprint: Set<string> | null = null;

/**
 * Mathematically derive the set of non-JIS rare CJK characters produced when
 * Shift-JIS lead-byte 0x81 (punctuation/brackets 0x40..0x7E & 0x80..0x9F, excluding 0x7F)
 * is mis-decoded as GBK, strictly excluding every character valid in JIS X 0208 (Shift-JIS).
 */
function getCp932AsGbkFingerprintSet(): Set<string> {
  if (cachedCp932AsGbkFingerprint) return cachedCp932AsGbkFingerprint;
  const result = new Set<string>();
  const jisX0208Chars = new Set<string>([
    '両', '万', '丈', '三', '上', '下', '不', '与', '世', '中', '人',
    '丗', '並', '丱', '丼', '乂', '乕', '乗', '乢', '亀', '亂', '亅', '亊',
  ]);
  try {
    const sjisDec = new TextDecoder('shift_jis', { fatal: true });
    for (let c1 = 0x81; c1 <= 0xfc; c1++) {
      if (c1 >= 0xa0 && c1 <= 0xdf) continue;
      for (let c2 = 0x40; c2 <= 0xfc; c2++) {
        if (c2 === 0x7f) continue;
        try {
          const ch = sjisDec.decode(Uint8Array.from([c1, c2]));
          if (ch.length === 1 && ch !== '\uFFFD') {
            jisX0208Chars.add(ch);
          }
        } catch {
          // unmapped SJIS byte pair
        }
      }
    }
    const gbkDec = new TextDecoder('gbk');
    for (let b = 0x40; b <= 0x9f; b++) {
      if (b === 0x7f) continue;
      const decoded = gbkDec.decode(Uint8Array.from([0x81, b]));
      if (decoded.length === 1 && decoded !== '\uFFFD' && !jisX0208Chars.has(decoded)) {
        result.add(decoded);
      }
    }
  } catch {
    // Fallback explicit non-JIS set if runtime lacks TextDecoder('shift_jis'/'gbk')
    for (const ch of '丂丄丅丆丏丒丟丠丣丩丮丯丳丵丷乀乁乄乆乊乑乚乛乣乤乥乧乨乪乫乬乭乮乯乲乴乵乶乷乸乹乺乻乼乽乿亁亃亄亇亐亖亗亝亣亪亯亱亴亷亸亹') {
      if (!jisX0208Chars.has(ch)) result.add(ch);
    }
  }
  // Ensure core known CP932-as-GBK non-JIS markers (when not in JIS X 0208) are present
  for (const ch of '丂丠乧乽乿乶乷乸乹乺乻乼乨乫乬乭乮乯乲乴乵亁亃亄亇亐亖亝亣亪亯亰亱亴亶亷亸亹') {
    if (!jisX0208Chars.has(ch)) result.add(ch);
  }
  cachedCp932AsGbkFingerprint = result;
  return result;
}

/**
 * Audit extracted Pass-1 original source corpus for decoding corruption:
 *   1) Universal U+FFFD replacement character rate
 *   2) Japanese (`ja*`) Shift-JIS (CP932) mis-decoded as GBK statistical fingerprint
 */
export function auditSourceCorpusEncoding(
  rows: readonly AdapterCorpusRow[],
  sourceLang = 'ja'
): SourceEncodingAuditResult {
  const samples: SourceEncodingAuditSample[] = [];
  const sampleIds = new Set<string>();
  const pushSample = (row: AdapterCorpusRow, reason: string) => {
    if (samples.length >= 5 || sampleIds.has(row.id)) return;
    sampleIds.add(row.id);
    samples.push({
      id: row.id,
      file: row.file,
      line: row.line,
      source: row.source.slice(0, 120),
      reason,
    });
  };

  let fffdRows = 0;
  for (const row of rows) {
    if (row.source.includes('\uFFFD')) {
      fffdRows += 1;
      pushSample(row, '包含 U+FFFD 解码替换符 ()');
    }
  }

  const fffdTriggered =
    rows.length > 0 &&
    (fffdRows >= 3 || fffdRows / rows.length >= 0.005 || (rows.length < 20 && fffdRows >= 1));

  let mojibakeRows = 0;
  let multiHitRows = 0;
  const isJapanese = /^ja(?:\b|[-_])/i.test((sourceLang || '').trim());
  const targetPool = rows.filter((r) => r.kind === 'say' || r.kind === 'name');

  if (isJapanese && rows.length > 0) {
    const fpSet = getCp932AsGbkFingerprintSet();
    const targetIds = new Set(targetPool.map((r) => r.id));
    for (const row of rows) {
      let hits = 0;
      let adjacentPair = false;
      let prevHit = false;
      for (const ch of row.source) {
        if (fpSet.has(ch)) {
          hits += 1;
          if (prevHit) adjacentPair = true;
          prevHit = true;
        } else {
          prevHit = false;
        }
      }
      const isMulti = adjacentPair || hits >= 2;
      if ((targetIds.has(row.id) && hits >= 1) || isMulti) {
        mojibakeRows += 1;
        if (isMulti) multiHitRows += 1;
        pushSample(row, '疑似 Shift-JIS (CP932) 被误按 GBK 解码');
      }
    }
  }

  const mojibakeTriggered =
    isJapanese &&
    mojibakeRows >= 3 &&
    (mojibakeRows / Math.max(1, targetPool.length) >= 0.005 || multiHitRows >= 2);

  const warnings: string[] = [];
  if (fffdTriggered) {
    warnings.push(
      `原版语料解码异常：共 ${fffdRows}/${rows.length} 行包含 U+FFFD 替换符（），说明 extract 使用了错误的源编码。`
    );
  }
  if (mojibakeTriggered) {
    warnings.push(
      `原版日语语料疑似将 Shift-JIS (CP932) 误按 GBK 解码：命中 ${mojibakeRows} 行非 JIS 生僻特征字符（如 丂/乵/乶/乭）。`
    );
  }

  return {
    ok: warnings.length === 0,
    warnings,
    fffdRows,
    mojibakeRows,
    samples,
  };
}

const CONFIG_ENUM_LITERAL_RE = /^(?:none|auto|true|false|on|off)$/i;
const RAW_ASSET_PATH_RE =
  /^[A-Za-z0-9_./\\:@()-]+(?:\s[A-Za-z0-9_.-]+)*\.(?:ttf|otf|ttc|png|lua|ini|cfg|toml|json|dll|ogg|wav|bmp|jpg|jpeg|webp)$/i;
const CONFIG_KEY_KEYWORD_RE =
  /(?:^|[.:/_-])(?:cfg|config|conf|ini|opt|options|setting|settings|param|params|flag|flags|env|debug|kinsoku|prohibit|indent|shader|render|alpha|blend|align|charset|encoding|codepage|fullscreen|windowed|vsync|fps|enable|disable|mode|type|style|shadow|outline|antialias|volume|speed)(?:$|[.:/_-])/i;
const SCRIPT_EXT_SUFFIX_RE = /\.(?:txt|ks|tjs|scn|rpy|lua|gdat|dat|bin)$/i;

function isConfigLikeIdentifier(rawId: string): boolean {
  const trimmed = (rawId || '').trim();
  if (!trimmed) return false;
  const stripped = trimmed.replace(/(?::\d+|#\d+)$/, '');
  if (!stripped) return false;
  if (CONFIG_KEY_KEYWORD_RE.test(stripped)) return true;
  if (
    /^(?:\[[^\]]+\]\.)?[A-Za-z][A-Za-z0-9_]*\.[A-Za-z0-9_]+$/.test(stripped) &&
    !SCRIPT_EXT_SUFFIX_RE.test(stripped)
  ) {
    return true;
  }
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(stripped)) return true;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(stripped)) return true;
  return false;
}

function isProhibitOrPunctuationLeak(trimmed: string): boolean {
  const chars = [...trimmed];
  if (chars.length < 6) return false;
  if (/[\u4E00-\u9FFF\u3400-\u4DBF]/.test(trimmed)) return false;
  if (/[A-Za-z0-9]/.test(trimmed)) return false;

  const punctCount = (trimmed.match(/[\p{P}\p{S}]/gu) ?? []).length;
  const remaining = trimmed.replace(
    /[\p{P}\p{S}\sぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶーヽヾゝゞ〃仝々〆〇]/gu,
    ''
  );
  if (remaining.length === 0) return true;
  return punctCount >= 3 && remaining.length <= 2;
}

/**
 * Audit `track === 'ui'` rows for leaked engine configuration strings:
 *   1) Prohibit/indent/punctuation-only strings (length >= 6)
 *   2) Config enum literals (`none`/`auto`/`true`/`false`/`on`/`off`) paired with config-like IDs/files
 *   3) Raw asset paths (`.ttf`, `.otf`, `.ttc`, `.png`, `.lua`, `.ini`, etc.)
 */
export function auditUiTechnicalKeyLeakage(rows: readonly AdapterCorpusRow[]): UiTechnicalKeyAuditResult {
  const samples: UiTechnicalKeyAuditSample[] = [];
  const sampleIds = new Set<string>();
  const categoryCounts: Record<UiTechnicalKeyAuditSample['category'], number> = {
    prohibit_chars: 0,
    config_enum: 0,
    asset_path: 0,
  };
  let leakedRows = 0;

  const recordLeak = (
    row: AdapterCorpusRow,
    category: UiTechnicalKeyAuditSample['category'],
    reason: string
  ) => {
    leakedRows += 1;
    categoryCounts[category] += 1;
    if (samples.length < 10 && !sampleIds.has(row.id)) {
      sampleIds.add(row.id);
      samples.push({
        id: row.id,
        file: row.file,
        line: row.line,
        source: row.source.slice(0, 120),
        category,
        reason,
      });
    }
  };

  for (const row of rows) {
    const track = row.track || (row.kind === 'say' ? 'scenario' : 'ui');
    if (track !== 'ui') continue;

    const trimmed = row.source.trim();
    if (!trimmed) continue;

    if (isProhibitOrPunctuationLeak(trimmed)) {
      recordLeak(row, 'prohibit_chars', '疑似引擎禁则/标点/缩进配置串误入 UI 轨道');
      continue;
    }

    if (
      CONFIG_ENUM_LITERAL_RE.test(trimmed) &&
      (isNonDialogueConfigPath(row.file) || isConfigLikeIdentifier(row.id) || isConfigLikeIdentifier(row.scene || ''))
    ) {
      recordLeak(row, 'config_enum', `疑似引擎配置枚举值 "${trimmed}" 误入 UI 轨道`);
      continue;
    }

    if (trimmed.length <= 160 && RAW_ASSET_PATH_RE.test(trimmed)) {
      recordLeak(row, 'asset_path', `疑似资源文件路径 "${trimmed}" 误入 UI 轨道`);
    }
  }

  const warnings: string[] = [];
  if (categoryCounts.prohibit_chars > 0) {
    const sampleStr = samples
      .filter((s) => s.category === 'prohibit_chars')
      .slice(0, 3)
      .map((s) => `${s.id} (${s.source.slice(0, 24)})`)
      .join('、');
    warnings.push(
      `UI 轨道疑漏出 ${categoryCounts.prohibit_chars} 条禁则/纯标点假名配置串（样本：${sampleStr}），请检查 extract 是否误提取了引擎排版配置。`
    );
  }
  if (categoryCounts.config_enum > 0) {
    const sampleStr = samples
      .filter((s) => s.category === 'config_enum')
      .slice(0, 3)
      .map((s) => `${s.id}=${s.source}`)
      .join('、');
    warnings.push(
      `UI 轨道疑漏出 ${categoryCounts.config_enum} 条配置枚举字面量（样本：${sampleStr}），请过滤配置文件或技术键。`
    );
  }
  if (categoryCounts.asset_path > 0) {
    const sampleStr = samples
      .filter((s) => s.category === 'asset_path')
      .slice(0, 3)
      .map((s) => `${s.id} (${s.source})`)
      .join('、');
    warnings.push(
      `UI 轨道疑漏出 ${categoryCounts.asset_path} 条原始资源文件路径（样本：${sampleStr}），翻译这些路径会导致资源加载失败。`
    );
  }

  return {
    ok: warnings.length === 0,
    warnings,
    leakedRows,
    samples,
  };
}

const STRUCTURE_MIN_SAY_ROWS = 50;
const STRUCTURE_MIN_UNBALANCED_QUOTES = 10;
const STRUCTURE_MAX_UNBALANCED_RATIO = 0.05;
const STRUCTURE_MIN_NAME_ROWS = 100;
const STRUCTURE_MAX_UNIQUE_NAME_RATIO = 0.15;

function hasUnbalancedJapaneseQuote(trimmed: string): boolean {
  if (!trimmed) return false;
  return (
    (trimmed.startsWith('「') && !trimmed.includes('」')) ||
    (trimmed.endsWith('」') && !trimmed.includes('「')) ||
    (trimmed.startsWith('『') && !trimmed.includes('』')) ||
    (trimmed.endsWith('』') && !trimmed.includes('『'))
  );
}

/**
 * Audit extracted corpus structural quality for common AST/block extraction defects:
 *   1) Unmerged dialogue fragmentation (inline tags like ruby/font/wait splitting a single quote into partial `say` rows)
 *   2) Duplicate `name` row explosion (emitting one `kind="name"` row per spoken line instead of `say.speaker` or deduplication)
 */
export function auditCorpusStructureQuality(
  rows: readonly AdapterCorpusRow[]
): CorpusStructureAuditResult {
  const warnings: string[] = [];
  const samples: CorpusStructureAuditSample[] = [];
  const sayRowsList = rows.filter((r) => r.kind === 'say');
  const unbalancedMatches: AdapterCorpusRow[] = [];

  for (const row of sayRowsList) {
    const trimmed = String(row.source ?? '').trim();
    if (hasUnbalancedJapaneseQuote(trimmed)) {
      unbalancedMatches.push(row);
    }
  }

  const sayRows = sayRowsList.length;
  const unbalancedQuoteRows = unbalancedMatches.length;
  const unbalancedQuoteRatio = sayRows > 0 ? unbalancedQuoteRows / sayRows : 0;

  if (
    sayRows >= STRUCTURE_MIN_SAY_ROWS &&
    unbalancedQuoteRows >= STRUCTURE_MIN_UNBALANCED_QUOTES &&
    unbalancedQuoteRatio >= STRUCTURE_MAX_UNBALANCED_RATIO
  ) {
    const pct = (unbalancedQuoteRatio * 100).toFixed(1);
    for (const row of unbalancedMatches.slice(0, 6)) {
      samples.push({
        id: row.id,
        file: row.file,
        line: row.line,
        source: row.source.slice(0, 120),
        category: 'unbalanced_dialogue_quotes',
        reason: '对话引语开闭括号不成对，疑似行内标签（ruby/font/wait/换行）把单句对白拆碎',
      });
    }
    warnings.push(
      `检测到疑似未合并的碎句对白拆行（unbalanced_dialogue_quotes=${unbalancedQuoteRows}/${sayRows}，占比 ${pct}% >= 5.0%）：大量 kind="say" 行以「/『 开头却无闭合或以 」/』 结尾却无开头，通常是因为行内 ruby/font/wait/rt2 等控制标签将整句对白切分成了多条独立条目。请在脚本块级抽取阶段拼接完整段内文本后再输出单条 say（内联标注按规范保留或剥除），不要逐段产出残片行。`
    );
  }

  const nameRowsList = rows.filter((r) => r.kind === 'name');
  const nameCounts = new Map<string, { count: number; firstRow: AdapterCorpusRow }>();
  for (const row of nameRowsList) {
    const key = String(row.source ?? '').trim();
    if (!key) continue;
    const prev = nameCounts.get(key);
    if (prev) {
      prev.count += 1;
    } else {
      nameCounts.set(key, { count: 1, firstRow: row });
    }
  }

  const nameRows = nameRowsList.length;
  const uniqueNameSources = nameCounts.size;
  const uniqueNameRatio = nameRows > 0 ? uniqueNameSources / nameRows : 1;

  if (nameRows >= STRUCTURE_MIN_NAME_ROWS && uniqueNameRatio <= STRUCTURE_MAX_UNIQUE_NAME_RATIO) {
    const topDupes = [...nameCounts.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 4);
    for (const [speakerText, info] of topDupes) {
      samples.push({
        id: info.firstRow.id,
        file: info.firstRow.file,
        line: info.firstRow.line,
        source: speakerText.slice(0, 120),
        category: 'duplicate_name_explosion',
        reason: `重复出现 ${info.count} 次的 kind="name" 说话人条`,
      });
    }
    const pct = (uniqueNameRatio * 100).toFixed(1);
    const dupeDesc = topDupes.map(([name, info]) => `「${name}」×${info.count}`).join('、');
    warnings.push(
      `检测到说话人条目重复膨胀（name=${nameRows} 行仅含 ${uniqueNameSources} 个唯一角色名，去重率 ${pct}% <= 15.0%；高频样本：${dupeDesc}）：请改用 kind="say" 行的 speaker 字段关联角色名（或按唯一角色名去重输出后再于 build_patch 回填各处引用），严禁为每句对白重复产出冗余的 kind="name" 语料行。`
    );
  }

  return {
    ok: warnings.length === 0,
    warnings,
    sayRows,
    unbalancedQuoteRows,
    unbalancedQuoteRatio,
    nameRows,
    uniqueNameSources,
    uniqueNameRatio,
    samples,
  };
}

function stripTomlSection(tomlText: string, sectionHeader: string): string {
  const lines = tomlText.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[[^\]]+\]$/.test(trimmed)) {
      skipping = trimmed.toLowerCase() === sectionHeader.toLowerCase();
      if (skipping) continue;
    }
    if (!skipping) kept.push(line);
  }
  return kept.join('\n').trim();
}

function stageLocalizationConfigForOracleView(sourceWs: string, targetViewDir: string): void {
  const srcPaths = resolveWorkspacePaths(sourceWs);
  const dstPaths = resolveWorkspacePaths(targetViewDir);
  const loaded = loadProfile(sourceWs);
  const srcLang = loaded.profile?.sourceLang || 'ja';
  const tgtLang = loaded.profile?.targetLang || 'zh-CN';
  const pov = loaded.profile?.narrativePov || 'third';

  let otherToml = '';
  if (!isSymlinkPath(srcPaths.papercupTomlFile) && fs.existsSync(srcPaths.papercupTomlFile) && fs.statSync(srcPaths.papercupTomlFile).isFile()) {
    otherToml = stripTomlSection(fs.readFileSync(srcPaths.papercupTomlFile, 'utf8'), '[vn.localization]');
  }

  const probeToml = [
    '[vn.localization]',
    `narrative_pov = ${JSON.stringify(pov)}`,
    `source_lang = ${JSON.stringify(srcLang)}`,
    `target_lang = ${JSON.stringify(tgtLang)}`,
    'max_len_ratio = 0',
    'max_len_abs = 0',
    'require_glossary = false',
    'residue_check = false',
    '',
    ...(otherToml ? [otherToml, ''] : []),
  ].join('\n');

  fs.writeFileSync(dstPaths.papercupTomlFile, probeToml, 'utf8');
}

function stageLegacySkillForOracleDir(
  sourceWs: string,
  sourceHomeDir: string | null | undefined,
  adapter: ResolvedGameAdapter,
  targetDir: string,
  oracleHomeDir: string
): void {
  if (adapter.kind !== 'legacy_skill' || !adapter.legacySkill) return;
  const skillName = adapter.legacySkill.skillName;
  if (adapter.tier === 'workspace') {
    const dstSkill = path.join(targetDir, '.papercup', 'skills', skillName);
    copyDirectoryTree(adapter.directory, dstSkill);
  } else if (adapter.tier === 'global') {
    const dstSkill = path.join(oracleHomeDir, 'skills', skillName);
    copyDirectoryTree(adapter.directory, dstSkill);
    if (sourceHomeDir) {
      const srcEngineDir = path.join(path.resolve(sourceHomeDir), 'engines', adapter.engine);
      if (!isSymlinkPath(srcEngineDir) && fs.existsSync(srcEngineDir) && fs.statSync(srcEngineDir).isDirectory()) {
        copyDirectoryTree(srcEngineDir, path.join(oracleHomeDir, 'engines', adapter.engine));
      }
    }
  }
  const harnessJson = loadProjectHarnessEngineJson(sourceWs, sourceHomeDir ?? null);
  if (harnessJson) {
    const dstHarnessDir = projectHarnessDir(targetDir, oracleHomeDir);
    fs.mkdirSync(dstHarnessDir, { recursive: true });
    fs.writeFileSync(path.join(dstHarnessDir, 'engine.json'), JSON.stringify(harnessJson, null, 2) + '\n', 'utf8');
  }
}

/**
 * Oracle 1: Static roundtrip & corpus sanity verifier for v2 (and bridged) GameAdapters.
 */
export async function verifyAdapterStatic(
  workspace: string,
  adapter: ResolvedGameAdapter,
  options: {
    gameDir?: string;
    confirmLowScenarioCoverage?: boolean;
    confirmEncodingAnomaly?: boolean;
    confirmCorpusStructure?: boolean;
    saveProbePatch?: boolean;
    homeDir?: string | null;
    signal?: AbortSignal;
  } = {}
): Promise<AdapterVerifyStaticResult> {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const sourceGameDir = options.gameDir ? path.resolve(ws, options.gameDir) : ws;
  if (isSymlinkPath(sourceGameDir) || !fs.existsSync(sourceGameDir) || !fs.statSync(sourceGameDir).isDirectory()) {
    throw new OracleError(`游戏目录不存在或是符号链接：${sourceGameDir}`);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-oracle1-'));
  const oracleHomeDir = path.join(tmpRoot, 'oracle_home');
  const oracleWorkspaceDir = path.join(tmpRoot, 'oracle_ws');
  const cleanViewDir = path.join(tmpRoot, 'clean_game');
  const sandboxDir = path.join(tmpRoot, 'sandbox_game');
  const probePatchDir = path.join(tmpRoot, 'probe_patch');
  const origCorpusPath = path.join(tmpRoot, 'orig_corpus.jsonl');
  const probeJsonlPath = path.join(tmpRoot, 'probe.jsonl');
  const reCorpusPath = path.join(tmpRoot, 're_corpus.jsonl');

  try {
    fs.mkdirSync(oracleHomeDir, { recursive: true });
    fs.mkdirSync(oracleWorkspaceDir, { recursive: true });
    fs.mkdirSync(cleanViewDir, { recursive: true });
    const backupInfo = buildCleanOriginalGameView(sourceGameDir, cleanViewDir);
    if (adapter.kind === 'legacy_skill') {
      stageLegacySkillForOracleDir(ws, options.homeDir, adapter, cleanViewDir, oracleHomeDir);
    }

    const extractFromDir = async (
      targetDir: string,
      outJsonl: string,
      extraEnv: Record<string, string>
    ): Promise<AdapterCorpusRow[]> => {
      if (adapter.kind === 'v2') {
        await runAdapterCommand({
          workspace: oracleWorkspaceDir,
          adapter,
          phase: 'extract',
          gameDir: targetDir,
          outCorpus: outJsonl,
          homeDir: options.homeDir,
          extraEnv,
          signal: options.signal,
        });
        return parseAndValidateCorpusJsonl(outJsonl);
      }
      // Bridged legacy_skill / builtin: extract in an isolated copy of targetDir using isolated oracleHomeDir
      await runAdapterExtractToWorkspace(targetDir, adapter, {
        gameDir: targetDir,
        homeDir: oracleHomeDir,
        extraEnv,
        signal: options.signal,
      });
      return readCorpusRowsFromWorkspaceBuild(targetDir);
    };

    const origRows = await extractFromDir(cleanViewDir, origCorpusPath, {
      PAPERCUP_EXTRACT_MODE: 'source',
    });
    if (!origRows.length) {
      throw new OracleError('Oracle 1 失败：extract 未抽出任何文本行');
    }

    const loadedProfile = loadProfile(ws).profile;
    const encodingAudit = auditSourceCorpusEncoding(origRows, loadedProfile?.sourceLang ?? 'ja');
    if (!encodingAudit.ok && !options.confirmEncodingAnomaly) {
      const sampleText = encodingAudit.samples
        .map((s) => `- [${s.id}] ${s.file}:${s.line} (${s.reason}): ${s.source}`)
        .join('\n');
      throw new OracleError(
        `Oracle 1 失败（原版语料编码体检未通过）：\n${encodingAudit.warnings.join('\n')}\n样本：\n${sampleText}\n` +
          `修复要求：PAPERCUP_EXTRACT_MODE=source 下必须严格按原游戏编码（如 Shift-JIS/CP932 或 UTF-8）解码，严禁用 CP932/GBK 双解码猜测日文原版！` +
          `若确认这些字符为游戏原本故意使用的文本，可传 confirmEncodingAnomaly=true 放行。`
      );
    }

    const sayRows = origRows.filter((r) => r.kind === 'say');
    const uiRows = origRows.filter((r) => r.kind !== 'say');
    if (!options.confirmLowScenarioCoverage) {
      if (sayRows.length === 0) {
        throw new OracleError(
          `Oracle 1 失败：未检测到任何剧情对话行（kind="say"；共 ${origRows.length} 行）。若该游戏确实无常规剧情对话，请传 confirmLowScenarioCoverage=true`
        );
      }
      if (
        origRows.length >= LOW_SCENARIO_MIN_TOTAL_ROWS &&
        (sayRows.length < LOW_SCENARIO_MIN_SAY_ROWS || sayRows.length / origRows.length < LOW_SCENARIO_MIN_SAY_RATIO)
      ) {
        const pct = ((sayRows.length / origRows.length) * 100).toFixed(1);
        throw new OracleError(
          `Oracle 1 失败：剧情对话占比过低（say=${sayRows.length}/${origRows.length}，${pct}%），可能漏抽主线剧本；若确认无误请传 confirmLowScenarioCoverage=true`
        );
      }
    }

    const structureAudit = auditCorpusStructureQuality(origRows);
    if (!structureAudit.ok && !options.confirmCorpusStructure) {
      const sampleText = structureAudit.samples
        .map((s) => `- [${s.id}] ${s.file}:${s.line} (${s.category}): ${s.source} — ${s.reason}`)
        .join('\n');
      throw new OracleError(
        `Oracle 1 失败（抽取语料结构质量体检未通过）：\n${structureAudit.warnings.join('\n')}\n样本：\n${sampleText}\n` +
          `若确认上述分布属于该游戏固有结构（而非提取器拆行或重复抽取缺陷），可传 confirmCorpusStructure=true 放行。`
      );
    }

    const controlPattern =
      adapter.manifest?.control_pattern ??
      resolveWorkspaceControlPattern(ws, options.homeDir ?? null, adapter.engine);
    const uiAudit = auditUiTechnicalKeyLeakage(origRows);
    const pickedRows = pickRepresentativeProbeRows(origRows, 3, controlPattern);
    if (!pickedRows.length) {
      throw new OracleError('Oracle 1 失败：未能选出任何探针行');
    }

    const probeEntries = pickedRows.map((row, idx) => {
      const expectedTarget = buildDeterministicProbeTarget(row.source, idx, controlPattern);
      return {
        origRow: row,
        expectedTarget,
        probeRow: {
          ...row,
          target: expectedTarget,
          ok: true,
        },
      };
    });

    fs.mkdirSync(probePatchDir, { recursive: true });
    if (adapter.kind === 'v2') {
      fs.writeFileSync(
        probeJsonlPath,
        probeEntries.map((p) => JSON.stringify(p.probeRow)).join('\n') + '\n',
        'utf8'
      );
      await runAdapterCommand({
        workspace: ws,
        adapter,
        phase: 'build_patch',
        gameDir: cleanViewDir,
        translatedJsonl: probeJsonlPath,
        outPatchDir: probePatchDir,
        homeDir: options.homeDir,
        signal: options.signal,
      });
    } else {
      // Bridged legacy_skill / builtin: stage results in cleanViewDir and build patch using isolated oracleHomeDir
      const cleanPaths = resolveWorkspacePaths(cleanViewDir);
      fs.mkdirSync(cleanPaths.resultsDir, { recursive: true });
      const scenProbes = probeEntries.filter((p) => p.origRow.track === 'scenario').map((p) => p.probeRow);
      const uiProbes = probeEntries.filter((p) => p.origRow.track === 'ui').map((p) => p.probeRow);
      const origByTrack = {
        scenario: origRows.filter((r) => r.track === 'scenario'),
        ui: origRows.filter((r) => r.track === 'ui'),
      };
      const probeById = new Map(probeEntries.map((p) => [p.origRow.id, p.probeRow]));
      for (const tr of ['scenario', 'ui'] as const) {
        if (origByTrack[tr].length === 0) continue;
        const rowsForTrack = origByTrack[tr].map((r) => probeById.get(r.id) ?? { ...r, target: r.source, ok: true });
        fs.writeFileSync(
          cleanPaths.resultsTrackFile(tr),
          rowsForTrack.map((r) => JSON.stringify(r)).join('\n') + '\n',
          'utf8'
        );
      }
      if (!scenProbes.length && !uiProbes.length) {
        throw new OracleError('Oracle 1 失败：无法构造探针译文轨道');
      }
      stageLocalizationConfigForOracleView(ws, cleanViewDir);
      await writebackVnCopy(
        cleanViewDir,
        { dest: probePatchDir, force: true, homeDir: oracleHomeDir },
        options.signal
      );
    }

    const validatedPatch = validatePatchManifestBundle(probePatchDir);
    const addedUiAssets = mergeLocalizedUiAssetsIntoPatchDir(ws, probePatchDir, validatedPatch.artifacts);
    if (addedUiAssets.length > 0) {
      validatedPatch.artifacts.push(...addedUiAssets);
      validatedPatch.manifest.artifacts = validatedPatch.artifacts;
      fs.writeFileSync(validatedPatch.manifestPath, JSON.stringify(validatedPatch.manifest, null, 2) + '\n', 'utf8');
    }
    const fontWarnings = auditAdapterFontCoverage(
      cleanViewDir,
      probePatchDir,
      validatedPatch.artifacts,
      loadedProfile?.targetLang ?? 'zh-CN',
      { workspaceDir: ws }
    );

    // Stage cleanViewDir -> sandboxDir, overlay probePatchDir, then re-extract with verify_readback env
    fs.mkdirSync(sandboxDir, { recursive: true });
    buildCleanOriginalGameView(cleanViewDir, sandboxDir);
    if (adapter.kind === 'legacy_skill') {
      stageLegacySkillForOracleDir(ws, options.homeDir, adapter, sandboxDir, oracleHomeDir);
    }
    overlayPatchIntoSandbox(probePatchDir, sandboxDir, validatedPatch.artifacts);

    let targetEncodingCfg = '';
    try {
      const patchCfg = loadWorkspacePatchConfig(ws);
      if (patchCfg.encoding && patchCfg.encoding !== 'auto') {
        targetEncodingCfg = patchCfg.encoding;
      }
    } catch {
      targetEncodingCfg = '';
    }
    const pass2ExtraEnv: Record<string, string> = {
      PAPERCUP_EXTRACT_MODE: 'verify_readback',
      PAPERCUP_VERIFY_PATCHED_FILES: JSON.stringify(validatedPatch.artifacts.map((a) => a.install_rel)),
      ...(targetEncodingCfg ? { PAPERCUP_TARGET_ENCODING: targetEncodingCfg } : {}),
    };

    const reRows = await extractFromDir(sandboxDir, reCorpusPath, pass2ExtraEnv);
    if (reRows.length !== origRows.length) {
      throw new OracleError(
        `Oracle 1 失败：变长探针写回并应用后重跑 extract 行数发生变化（原 ${origRows.length} 行 -> 现 ${reRows.length} 行）`
      );
    }

    const reById = new Map<string, AdapterCorpusRow>();
    const reByFileLine = new Map<string, AdapterCorpusRow>();
    for (const r of reRows) {
      reById.set(r.id, r);
      const flKey = `${r.file}#${r.line}`;
      if (!reByFileLine.has(flKey)) reByFileLine.set(flKey, r);
    }

    const mutatedIds = new Set<string>();
    const probeResults: AdapterStaticProbeCheck[] = [];
    for (const item of probeEntries) {
      mutatedIds.add(item.origRow.id);
      const reRow =
        reById.get(item.origRow.id) ??
        reByFileLine.get(`${item.origRow.file}#${item.origRow.line}`);
      if (!reRow) {
        throw new OracleError(
          `Oracle 1 失败：补丁应用后重提取丢失探针行 id=${item.origRow.id} (${item.origRow.file}:${item.origRow.line})`
        );
      }
      if (reRow.source !== item.expectedTarget) {
        throw new OracleError(
          `Oracle 1 失败：探针行 id=${item.origRow.id} 写回后读回内容不匹配（期望「${item.expectedTarget}」，实际「${reRow.source}」）`
        );
      }
      probeResults.push({
        id: item.origRow.id,
        file: item.origRow.file,
        line: item.origRow.line,
        source: item.origRow.source,
        expectedTarget: item.expectedTarget,
        readbackSource: reRow.source,
      });
    }

    // Sample untouched neighbor rows around each mutated probe row + boundary rows
    const neighborIndices = new Set<number>();
    const origIdxById = new Map(origRows.map((r, i) => [r.id, i]));
    for (const item of probeEntries) {
      const idx = origIdxById.get(item.origRow.id);
      if (idx === undefined) continue;
      for (const delta of [-2, -1, 1, 2]) {
        const nIdx = idx + delta;
        if (nIdx >= 0 && nIdx < origRows.length && !mutatedIds.has(origRows[nIdx].id)) {
          neighborIndices.add(nIdx);
        }
      }
    }
    for (const boundaryIdx of [0, origRows.length - 1]) {
      if (boundaryIdx >= 0 && boundaryIdx < origRows.length && !mutatedIds.has(origRows[boundaryIdx].id)) {
        neighborIndices.add(boundaryIdx);
      }
    }

    let neighborsChecked = 0;
    for (const nIdx of [...neighborIndices].sort((a, b) => a - b)) {
      const orig = origRows[nIdx];
      const after = reById.get(orig.id);
      if (!after || after.source !== orig.source) {
        throw new OracleError(
          `Oracle 1 失败：未修改的相邻行 id=${orig.id} (${orig.file}:${orig.line}) 发生损坏或偏移（期望「${orig.source.slice(0, 40)}」，实际「${String(after?.source ?? '<missing>').slice(0, 40)}」）`
        );
      }
      neighborsChecked += 1;
    }

    let savedProbePatchDir: string | undefined;
    if (options.saveProbePatch) {
      const destProbeDir = path.join(wsPaths.tmpDir, 'adapter-probe', adapter.name);
      if (!isSymlinkPath(destProbeDir) && fs.existsSync(destProbeDir)) {
        fs.rmSync(destProbeDir, { recursive: true, force: true });
      }
      copyDirectoryTree(probePatchDir, destProbeDir);
      savedProbePatchDir = displayRel(destProbeDir, ws);
    }

    const digestPayload = JSON.stringify({
      adapterName: adapter.name,
      engine: adapter.engine,
      counts: { total: origRows.length, say: sayRows.length, ui: uiRows.length },
      probes: probeResults,
      neighborsChecked,
      artifactsVerified: validatedPatch.artifacts.length,
    });
    const digest = crypto.createHash('sha256').update(digestPayload, 'utf8').digest('hex');

    const result: AdapterVerifyStaticResult = {
      schema: 1,
      verifiedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      adapterName: adapter.name,
      engine: adapter.engine,
      tier: adapter.tier,
      kind: adapter.kind,
      ok: true,
      usedBackupOriginals: backupInfo.usedBackupOriginals,
      restoredBackupFiles: backupInfo.restoredBackupFiles,
      counts: {
        total: origRows.length,
        say: sayRows.length,
        ui: uiRows.length,
      },
      probes: probeResults,
      neighborsChecked,
      artifactsVerified: validatedPatch.artifacts.length,
      digest,
      verifyReportPath: displayRel(wsPaths.adapterVerifyFile, ws),
      ...(savedProbePatchDir ? { savedProbePatchDir } : {}),
      ...(!encodingAudit.ok && options.confirmEncodingAnomaly
        ? { encodingWarnings: encodingAudit.warnings }
        : {}),
      ...(!structureAudit.ok && options.confirmCorpusStructure
        ? { structureWarnings: structureAudit.warnings }
        : {}),
      ...(fontWarnings.length > 0 ? { fontWarnings } : {}),
      ...(uiAudit.warnings.length > 0 ? { uiAuditWarnings: uiAudit.warnings } : {}),
    };

    if (isSymlinkPath(wsPaths.adapterVerifyFile)) {
      throw new OracleError(`验证报告路径不能是符号链接：${wsPaths.adapterVerifyFile}`);
    }
    fs.mkdirSync(path.dirname(wsPaths.adapterVerifyFile), { recursive: true });
    const tmpVerify = `${wsPaths.adapterVerifyFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpVerify, JSON.stringify(result, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpVerify, wsPaths.adapterVerifyFile);

    return result;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function defaultSmokeLocalizationProfile(): LocalizationProfile {
  return {
    narrativePov: 'third',
    playerAddress: '',
    mixedRules: '',
    sourceLang: 'ja',
    targetLang: 'zh-CN',
    maxLenRatio: 0,
    maxLenAbs: 0,
    requireGlossary: false,
    residueCheck: true,
    glossaryFile: '',
    personaFile: '',
  };
}

function resolveOraclePatchManifestPath(ws: string, explicitPatchDir?: string): string {
  const wsPaths = resolveWorkspacePaths(ws);
  if (explicitPatchDir && explicitPatchDir.trim()) {
    const absDir = path.isAbsolute(explicitPatchDir.trim())
      ? path.resolve(explicitPatchDir.trim())
      : path.resolve(ws, explicitPatchDir.trim());
    return path.join(absDir, 'patch_manifest.json');
  }
  if (!isSymlinkPath(wsPaths.patchManifestFile) && fs.existsSync(wsPaths.patchManifestFile)) {
    return wsPaths.patchManifestFile;
  }
  if (!isSymlinkPath(wsPaths.adapterVerifyFile) && fs.existsSync(wsPaths.adapterVerifyFile)) {
    try {
      const verifyData = JSON.parse(fs.readFileSync(wsPaths.adapterVerifyFile, 'utf8')) as {
        savedProbePatchDir?: string;
      };
      if (typeof verifyData.savedProbePatchDir === 'string' && verifyData.savedProbePatchDir.trim()) {
        const probeManifest = path.resolve(ws, verifyData.savedProbePatchDir, 'patch_manifest.json');
        if (!isSymlinkPath(probeManifest) && fs.existsSync(probeManifest)) {
          return probeManifest;
        }
      }
    } catch {
      // ignore unreadable adapter-verify.json
    }
  }
  return wsPaths.patchManifestFile;
}

/**
 * Oracle 2: Engine-agnostic runtime smoke oracle wrapping `runSmokeTest` against
 * `patchDir/patch_manifest.json` (defaulting to `patch/patch_manifest.json` or Oracle 1's saved probe patch).
 */
export async function runRuntimeSmokeOracle(
  workspace: string,
  options: {
    patchDir?: string;
    smokeMode?: SmokeMode;
    sceneJumpOverlay?: string;
    exeOverride?: string;
    homeDir?: string | null;
    skipVision?: boolean;
    verifyUiLocalization?: boolean;
    strictSilent?: boolean;
    useLocaleEmulator?: boolean;
    timeoutSec?: number;
    driver?: SmokeExecutionDriver;
    vision?: SmokeVisionAdapter;
    signal?: AbortSignal;
  } = {}
): Promise<RuntimeSmokeOracleResult> {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const patchManifestPath = resolveOraclePatchManifestPath(ws, options.patchDir);
  const probeRoot = path.resolve(wsPaths.tmpDir, 'adapter-probe');
  const relToProbe = path.relative(probeRoot, path.resolve(patchManifestPath));
  const isSavedProbePatch = Boolean(
    relToProbe && !relToProbe.startsWith('..') && !path.isAbsolute(relToProbe)
  );
  const smokeMode: SmokeMode = options.smokeMode ?? 'boot';
  const loadedProf = loadProfile(ws);
  const profile = loadedProf.profile ?? defaultSmokeLocalizationProfile();

  const outcome = await runSmokeTest(ws, profile, {
    homeDir: options.homeDir,
    patchManifestPath,
    smokeMode,
    ...(options.sceneJumpOverlay ? { sceneJumpOverlay: options.sceneJumpOverlay } : {}),
    ...(isSavedProbePatch ? { probeModeOverride: 'pre_translate' as const } : {}),
    exeOverride: options.exeOverride,
    skipVision: options.skipVision,
    ...(typeof options.verifyUiLocalization === 'boolean'
      ? { verifyUiLocalization: options.verifyUiLocalization }
      : {}),
    ...(typeof options.strictSilent === 'boolean' ? { strictSilent: options.strictSilent } : {}),
    useLocaleEmulator: options.useLocaleEmulator,
    timeoutSec: options.timeoutSec,
    driver: options.driver,
    vision: options.vision,
    signal: options.signal,
  });

  const { report, reportPath } = outcome;
  const crashParts: string[] = [];
  if (report.crash) {
    if (report.crash.exceptionCode) crashParts.push(`exception=${report.crash.exceptionCode}`);
    if (report.crash.faultingModule) crashParts.push(`module=${report.crash.faultingModule}`);
    if (report.crash.faultOffset) crashParts.push(`offset=${report.crash.faultOffset}`);
    if (report.crash.exitCode !== undefined && report.crash.exitCode !== null) {
      crashParts.push(`exitCode=${report.crash.exitCode}`);
    }
  }
  const crashSummary = crashParts.length
    ? crashParts.join(', ')
    : report.findings.find((f) => f.ruleId === 'runtime.crash' || f.ruleId === 'runtime.error_dialog')?.message ?? null;

  return {
    ok: report.ok,
    reportPath: displayRel(reportPath, ws),
    patchManifestPath: report.patchManifestPath,
    targetExe: report.targetExe,
    targetArch: report.targetArch,
    stepsAdvanced: report.stepsAdvanced,
    durationMs: report.durationMs,
    screenshotPaths: report.screenshots.map((s) => s.path),
    crashSummary,
    findings: report.findings,
    report,
  };
}
