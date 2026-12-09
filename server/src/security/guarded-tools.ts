import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import {
  expandEnvVarForms,
  expandHomeVariables,
  expandWin32MsysPath,
  getSystemReadAllowlistDirs,
  isInsideAllowlistDirs,
  isInsideDir,
  isPathInsideWorkspace,
  isRealDirectory,
  isRestrictedSecretPath,
  isSymlinkLeaf,
  normalizeShellPath,
  realpathOrResolve,
  resolveRealPathWithAncestors,
} from './path-guard.js';
import { redactSecrets, redactUnknownValue } from './redaction.js';
import {
  detectBlockedBashHeredocCommand,
  detectBlockedExternalWriteCommand,
  detectBlockedHostMutationCommand,
  detectBlockedHostSearchCommand,
  detectBlockedProcessControlCommand,
  detectBlockedSecretCommand,
  extractBashWriteTargets,
} from './shell-policy.js';

export const DEFAULT_MAX_INLINE_OUTPUT_CHARS = 16384;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
export const DEFAULT_HARD_STOP_CONSECUTIVE_FAILURES = 0;
export const DEFAULT_MAX_REVERSER_TOOL_CALLS = 0;
export const DEFAULT_MAX_REVERSER_DURATION_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_REVERSER_STALL_CALLS = 0;
export const DEFAULT_MAX_REVERSER_NO_DELIVERABLE_COMPACTIONS = 3;
export const DEFAULT_MAX_REVERSER_TOKENS = 0;
export const DEFAULT_ALLOW_RE_LOOKUP = true;
export const DEFAULT_REVERSER_BASH_TIMEOUT_SEC = 60;
export const DEFAULT_MAIN_BASH_TIMEOUT_SEC = 90;
export const DEFAULT_MAIN_BASH_MAX_TIMEOUT_SEC = 300;

export interface VnResearchConfig {
  maxToolOutputChars: number;
  maxConsecutiveFailures: number;
  hardStopConsecutiveFailures: number;
  maxReverserToolCalls: number;
  maxReverserDurationMs: number;
  maxReverserStallCalls: number;
  maxReverserNoDeliverableCompactions: number;
  maxReverserTokens: number;
  allowReLookup: boolean;
  reverserBashTimeoutSec: number;
  mainBashTimeoutSec: number;
}

export interface ProtectedAssetPolicy {
  /** Workspace-relative POSIX path to merged results directory (default: `.papercup/data/results`). */
  resultsDirRel: string;
  /** Workspace-relative POSIX path to per-batch output directory referenced in guard hints (default: `.papercup/tmp/work/out`). */
  workOutDirRel: string;
  /** Workspace-relative POSIX path where oversized tool outputs are spilled (default: `.papercup/tmp/diagnostics/tool-outputs`). */
  toolOutputsDirRel: string;
  /** Top-level workspace directory names excluded from game asset protection (lowercase). */
  excludedTopDirs: ReadonlySet<string>;
  /** Maximum directory traversal depth when snapshotting workspace assets (default: 8). */
  maxScanDepth: number;
  /** Check whether a workspace-relative POSIX path is excluded from game asset protection. */
  isExcludedFromGameProtection(relPosix: string): boolean;
  /** Check whether a workspace-relative POSIX path is a protected merged results file. */
  isProtectedResultsFile(relPosix: string): boolean;
  /** Check whether a workspace-relative POSIX path is the merged results directory itself. */
  isResultsDir(relPosix: string): boolean;
  /** Check whether a workspace-relative POSIX path is a protected game binary (e.g. `.exe` / `.dll`). */
  isProtectedGameBinary(relPosix: string): boolean;
  /** Check whether a workspace-relative POSIX path is a protected game font (e.g. `.ttf` / `.otf` / `.ttc`). */
  isProtectedGameFont(relPosix: string): boolean;
  /** Check whether a workspace-relative POSIX path matches a static protected game archive rule. */
  isProtectedGameArchive(relPosix: string): boolean;
  /**
   * Optional per-file detector for archives not covered by static extension rules alone
   * (e.g. Unity `*_Data/*.assets`, `nscript.dat`, or harness `engine.json` custom matchers).
   */
  isAdditionalProtectedArchiveFile?: (realCwd: string, relPosix: string, homeDir: string | null) => boolean;
  /**
   * Optional batch detector returning additional workspace-relative POSIX paths of protected
   * archives inside `realCwd`.
   */
  detectWorkspaceArchives?: (realCwd: string, homeDir: string | null) => string[];
  /**
   * Optional loader for the project harness `engine.json` metadata used to guard adopted
   * `.papercup/skills/engine-<name>/` files against in-place mutation.
   */
  loadProjectHarnessEngineJson?: (realCwd: string, homeDir: string | null) => Record<string, unknown> | null;
  /**
   * Optional reader for `[vn.research]` workspace/environment tuning config.
   */
  readResearchConfig?: (cwd?: string) => VnResearchConfig;
}

export interface GuardedBuiltinToolsOptions {
  bashPath?: string;
  getKnownSecrets?: () => Iterable<string>;
  maxInlineOutputChars?: number;
  defaultBashTimeoutSec?: number;
  maxBashTimeoutSec?: number;
  homeDir?: string | null;
  skillReadRoots?: readonly string[];
  agentRole?: 'main' | 'subagent';
  supportsImageInput?: () => boolean;
  onPostWriteNotice?: (relPosix: string) => string | null;
  assetPolicy?: ProtectedAssetPolicy;
}

const RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|bmp|gif)$/i;

export type ProtectedFileCategory = 'results' | 'game_archive' | 'game_binary' | 'game_font';

export interface ProtectedFileSnapshotEntry {
  rel: string;
  size: number;
  mtimeMs: number;
  category: ProtectedFileCategory;
  sampleHash?: string;
}

export interface ProtectedFileMutation {
  rel: string;
  category: ProtectedFileCategory;
  change: 'modified' | 'deleted' | 'created';
  beforeSize?: number;
  afterSize?: number;
  restored?: boolean;
}

/**
 * Only exclude VCS, dependency, virtual-env, and Paper Cup's own internal/patch/unpacked dirs.
 * Do NOT blanket-exempt top-level `release/`, `build/`, `work/`, `results/`, or `classify-src/`:
 * Paper Cup never writes `.exe`/`.dll` or original game archives there, while real games may ship
 * executables or archives under `release/Game.exe` or `build/data.xp3`.
 */
export const PROTECTED_SKIP_TOP_DIRS = new Set([
  '.papercup', '.git', '.hg', '.svn', 'node_modules', '__pycache__', '.venv', 'venv', 'patch',
]);

const DEFAULT_RESULTS_DIR_REL = '.papercup/data/results';
const DEFAULT_WORK_OUT_DIR_REL = '.papercup/tmp/work/out';
const DEFAULT_TOOL_OUTPUTS_DIR_REL = '.papercup/tmp/diagnostics/tool-outputs';
const DEFAULT_PROFILE_TOML_REL = '.papercup/data/vn/profile.toml';
const DEFAULT_WORKSPACE_TOML_REL = 'papercup.toml';
const DEFAULT_MAX_SCAN_DEPTH = 8;

const SKILL_POINTER = 'skill';
const SKILL_DIGEST = 'skill-sha256';
const UNPACK_DIGEST = 'unpack-sha256';
const REPACK_DIGEST = 'repack-sha256';
const EXTRACT_DIGEST = 'extract-sha256';
const APPLY_DIGEST = 'apply-sha256';

const PROTECTED_FULL_HASH_MAX_BYTES = 4 * 1024 * 1024;
const PROTECTED_SAMPLE_CHUNK_BYTES = 64 * 1024;
const MAX_SINGLE_RESULTS_BACKUP_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_RESULTS_BACKUP_BYTES = 128 * 1024 * 1024;
const MAX_SINGLE_FONT_BACKUP_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_FONT_BACKUP_BYTES = 96 * 1024 * 1024;

const WORKSPACE_SLUG_BAD_RE = /[^A-Za-z0-9._-]+/g;
const DATA_DIR_RE = /^.+_data$/;
const RPA_LINE_RE = /^RPA-(2\.0|3\.0|3\.2) ([0-9A-Fa-f]{8,16})(?: ([0-9A-Fa-f]{8}))?(?:\r?\n|$)/;
const XP3_MAGIC = Buffer.from([0x58, 0x50, 0x33, 0x0d, 0x0a, 0x20, 0x0a, 0x1a, 0x8b, 0x67, 0x01]);
const KIF_MAGIC = Buffer.from([0x4b, 0x49, 0x46, 0x00]);
const RGSS_MAGIC = Buffer.from('RGSSAD\0', 'ascii');
const ENGINE_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_CUSTOM_ENGINES = new Set(['renpy', 'kirikiri', 'nscripter']);

export function resolveRelUnderRoot(root: string, relPosix: string): string {
  const segs = relPosix.replace(/\\/g, '/').split('/').filter(Boolean);
  return path.join(root, ...segs);
}

function cleanRelPosix(relPosix: string): string {
  return relPosix.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function cleanTrimmedRelPosix(relPosix: string): string {
  return relPosix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function resolveEffectiveHomeDir(homeDir?: string | null): string | null {
  return homeDir === undefined ? resolveDefaultHomeDir() : homeDir;
}

function readSmallJsonObject(absPath: string, maxBytes = 32 * 1024): Record<string, unknown> | null {
  try {
    if (isSymlinkLeaf(absPath) || !fs.existsSync(absPath)) return null;
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > maxBytes) return null;
    const parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function resolveDefaultHomeDir(): string {
  const override = (process.env.PAPERCUP_HOME || '').trim();
  if (override) return path.resolve(override);
  const home = (process.env.USERPROFILE || process.env.HOME || os.homedir()).trim();
  return path.join(home, '.papercup');
}

function slugifyWorkspaceName(name: string): string {
  const cleaned = name.replace(WORKSPACE_SLUG_BAD_RE, '_').replace(/^[._-]+|[._-]+$/g, '');
  return cleaned || 'project';
}

function normCaseForWorkspaceHash(p: string): string {
  return process.platform === 'win32' ? p.replace(/\//g, '\\').toLowerCase() : p;
}

function resolveProjectHarnessDir(workspace: string, homeDir: string | null): string {
  const resolved = realpathOrResolve(workspace);
  if (!homeDir) {
    return path.join(resolved, '.papercup', 'harness');
  }
  const digest = crypto
    .createHash('sha256')
    .update(normCaseForWorkspaceHash(resolved), 'utf8')
    .digest('hex')
    .slice(0, 8);
  return path.join(homeDir, 'projects', `${slugifyWorkspaceName(path.basename(resolved))}_${digest}`, 'harness');
}

function loadDefaultProjectHarnessEngineJson(
  workspace: string,
  homeDir: string | null
): Record<string, unknown> | null {
  return readSmallJsonObject(path.join(resolveProjectHarnessDir(workspace, homeDir), 'engine.json'));
}

interface CustomArchiveMatcher {
  extensions: string[];
  magicBytes: Buffer;
  magicOffset: number;
}

function parseCustomArchiveMatcher(profile: Record<string, unknown> | null): CustomArchiveMatcher | null {
  if (!profile) return null;
  const name = String(profile.name || '').trim().toLowerCase();
  if (!name || !ENGINE_NAME_RE.test(name) || RESERVED_CUSTOM_ENGINES.has(name)) return null;
  const pipeline = String(profile.pipeline || '').trim().toLowerCase();
  if (pipeline === 'builtin') return null;
  const rawMatch = profile.match;
  if (!rawMatch || typeof rawMatch !== 'object' || Array.isArray(rawMatch)) return null;
  const m = rawMatch as Record<string, unknown>;
  const extensions: string[] = [];
  if (Array.isArray(m.extensions)) {
    for (const item of m.extensions) {
      if (typeof item !== 'string') return null;
      const ext = item.trim().toLowerCase();
      if (!ext.startsWith('.') || ext === '.' || ext === '..' || /[/\\ ]/.test(ext)) return null;
      if (!extensions.includes(ext)) extensions.push(ext);
    }
  }
  let magicBytes = Buffer.alloc(0);
  if (typeof m.magic_hex === 'string' && m.magic_hex.trim()) {
    const hex = m.magic_hex.trim().toLowerCase();
    if (hex.length % 2 !== 0 || hex.length > 64 || !/^[0-9a-f]+$/.test(hex)) return null;
    magicBytes = Buffer.from(hex, 'hex');
  }
  const offset = typeof m.magic_offset === 'number' && Number.isInteger(m.magic_offset) ? m.magic_offset : 0;
  if (offset < 0 || offset > 4096) return null;
  if (extensions.length === 0 && magicBytes.length === 0) return null;
  if (magicBytes.length === 0 && extensions.length > 0 && extensions.every((e) => e === '.exe')) return null;
  return { extensions, magicBytes, magicOffset: offset };
}

function loadCustomArchiveMatchers(
  realCwd: string,
  homeDir: string | null,
  engineJsonLoader: (ws: string, home: string | null) => Record<string, unknown> | null
): CustomArchiveMatcher[] {
  const matchers: CustomArchiveMatcher[] = [];
  const projMatcher = parseCustomArchiveMatcher(engineJsonLoader(realCwd, homeDir));
  if (projMatcher) matchers.push(projMatcher);
  if (homeDir) {
    const legacyRoot = path.join(homeDir, 'engines');
    try {
      if (isRealDirectory(legacyRoot)) {
        for (const ent of fs.readdirSync(legacyRoot, { withFileTypes: true })) {
          if (!ent.isDirectory() || !ENGINE_NAME_RE.test(ent.name)) continue;
          const engDir = path.join(legacyRoot, ent.name);
          if (isSymlinkLeaf(engDir)) continue;
          const parsed = readSmallJsonObject(path.join(engDir, 'engine.json'));
          if (parsed) {
            const m = parseCustomArchiveMatcher({ name: ent.name, ...parsed });
            if (m) matchers.push(m);
          }
        }
      }
    } catch {
      // ignore unreadable engines dir
    }
  }
  return matchers;
}

function readFileSliceSafe(absPath: string, offset: number, length: number): Buffer | null {
  try {
    if (isSymlinkLeaf(absPath)) return null;
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size <= offset) return null;
    const toRead = Math.min(length, st.size - offset);
    if (toRead <= 0) return null;
    const fd = fs.openSync(absPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(toRead);
      const n = fs.readSync(fd, buf, 0, toRead, offset);
      return n > 0 ? buf.subarray(0, n) : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function matchesCustomArchiveMatcher(
  absPath: string,
  extLower: string,
  head: Buffer | null,
  matcher: CustomArchiveMatcher
): boolean {
  if (matcher.extensions.length > 0 && !matcher.extensions.includes(extLower)) {
    return false;
  }
  if (matcher.magicBytes.length === 0) {
    return head !== null;
  }
  if (matcher.magicOffset === 0 && head && head.length >= matcher.magicBytes.length) {
    return head.subarray(0, matcher.magicBytes.length).equals(matcher.magicBytes);
  }
  const slice = readFileSliceSafe(absPath, matcher.magicOffset, matcher.magicBytes.length);
  return slice !== null && slice.length >= matcher.magicBytes.length && slice.equals(matcher.magicBytes);
}

function isDefaultAdditionalArchiveFile(
  realCwd: string,
  relPosix: string,
  matchers: readonly CustomArchiveMatcher[]
): boolean {
  const clean = cleanRelPosix(relPosix);
  if (!clean || isExcludedFromGameProtection(clean)) return false;
  const baseLower = path.basename(clean).toLowerCase();
  const extLower = path.extname(baseLower);
  if (extLower === '.bak') return false;

  const absPath = resolveRelUnderRoot(realCwd, clean);
  if (isSymlinkLeaf(absPath) || !fs.existsSync(absPath)) return false;

  if (baseLower === 'nscript.dat') return true;

  const parentLower = path.basename(path.dirname(absPath)).toLowerCase();
  if (
    DATA_DIR_RE.test(parentLower) &&
    (baseLower === 'resources.assets' ||
      baseLower === 'globalgamemanagers' ||
      (baseLower.startsWith('sharedassets') && baseLower.endsWith('.assets')))
  ) {
    return true;
  }

  if (extLower === '.wolf') {
    if (baseLower === 'data.wolf') {
      try {
        const siblings = fs.readdirSync(path.dirname(absPath));
        if (siblings.some((n) => n.toLowerCase() === 'game.exe')) return true;
      } catch {
        // ignore unreadable sibling dir
      }
    }
  }

  const head = readFileSliceSafe(absPath, 0, 64);
  if (!head || head.length === 0) return false;

  if (extLower === '.rgssad' || extLower === '.rgss2a' || extLower === '.rgss3a') {
    if (head.length >= 8 && head.subarray(0, 7).equals(RGSS_MAGIC)) return true;
  }
  if (head.length >= 7 && head.subarray(0, 7).toString('ascii') === 'UnityFS') {
    return true;
  }
  if (head.length >= XP3_MAGIC.length && head.subarray(0, XP3_MAGIC.length).equals(XP3_MAGIC)) {
    return true;
  }
  if (RPA_LINE_RE.test(head.toString('latin1'))) {
    return true;
  }
  if (extLower === '.int' && head.length >= 4 && head.subarray(0, 4).equals(KIF_MAGIC)) {
    return true;
  }

  for (const matcher of matchers) {
    if (matchesCustomArchiveMatcher(absPath, extLower, head, matcher)) {
      return true;
    }
  }
  return false;
}

export function normRelKey(relPosix: string): string {
  const clean = cleanRelPosix(relPosix).replace(/\/+$/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function isProtectedResultsJsonlRel(relPosix: string, resultsDirRel = DEFAULT_RESULTS_DIR_REL): boolean {
  const clean = cleanRelPosix(relPosix);
  const prefix = `${cleanTrimmedRelPosix(resultsDirRel)}/`;
  return clean.toLowerCase().startsWith(prefix.toLowerCase()) && clean.toLowerCase().endsWith('.jsonl') && clean.length > prefix.length + 6;
}

function isResultsDirRel(relPosix: string, resultsDirRel = DEFAULT_RESULTS_DIR_REL): boolean {
  return cleanRelPosix(relPosix).replace(/\/+$/, '').toLowerCase() === cleanTrimmedRelPosix(resultsDirRel).toLowerCase();
}

function isExcludedFromGameProtection(
  relPosix: string,
  excludedTopDirs: ReadonlySet<string> = PROTECTED_SKIP_TOP_DIRS
): boolean {
  const clean = cleanRelPosix(relPosix);
  if (!clean) return false;
  const seg0 = clean.split('/')[0].toLowerCase();
  return seg0.startsWith('.') || excludedTopDirs.has(seg0) || /^unpacked(?:$|[0-9._-])/i.test(seg0);
}

function isProtectedGameBinaryRel(relPosix: string): boolean {
  const clean = cleanRelPosix(relPosix);
  return !isExcludedFromGameProtection(clean) && /\.(?:exe|dll)$/i.test(clean);
}

export function isProtectedGameFontRel(relPosix: string): boolean {
  const clean = cleanRelPosix(relPosix);
  return !isExcludedFromGameProtection(clean) && /\.(?:ttf|otf|ttc)$/i.test(clean);
}

const PROTECTED_GAME_ARCHIVE_EXT_RE =
  /\.(?:(?:pfs|xp3|arc)(?:\.\d{3})?|rpa|nsa|pac|pck|cpk|int|ypf|mpk|gar|sar|asar|pak)$/i;

export function isProtectedGameArchiveRel(relPosix: string): boolean {
  const clean = cleanRelPosix(relPosix);
  return !isExcludedFromGameProtection(clean) && PROTECTED_GAME_ARCHIVE_EXT_RE.test(clean);
}

function isStaticProtectedGameFile(policy: ProtectedAssetPolicy, relPosix: string): boolean {
  return (
    policy.isProtectedGameBinary(relPosix) ||
    policy.isProtectedGameFont(relPosix) ||
    policy.isProtectedGameArchive(relPosix)
  );
}

export const DEFAULT_PROTECTED_ASSET_POLICY: ProtectedAssetPolicy = {
  resultsDirRel: DEFAULT_RESULTS_DIR_REL,
  workOutDirRel: DEFAULT_WORK_OUT_DIR_REL,
  toolOutputsDirRel: DEFAULT_TOOL_OUTPUTS_DIR_REL,
  excludedTopDirs: PROTECTED_SKIP_TOP_DIRS,
  maxScanDepth: DEFAULT_MAX_SCAN_DEPTH,
  isExcludedFromGameProtection: (relPosix) => isExcludedFromGameProtection(relPosix, PROTECTED_SKIP_TOP_DIRS),
  isProtectedResultsFile: (relPosix) => isProtectedResultsJsonlRel(relPosix, DEFAULT_RESULTS_DIR_REL),
  isResultsDir: (relPosix) => isResultsDirRel(relPosix, DEFAULT_RESULTS_DIR_REL),
  isProtectedGameBinary: isProtectedGameBinaryRel,
  isProtectedGameFont: isProtectedGameFontRel,
  isProtectedGameArchive: isProtectedGameArchiveRel,
  isAdditionalProtectedArchiveFile: (realCwd, relPosix, homeDir) => {
    const matchers = loadCustomArchiveMatchers(realCwd, homeDir, loadDefaultProjectHarnessEngineJson);
    return isDefaultAdditionalArchiveFile(realCwd, relPosix, matchers);
  },
  loadProjectHarnessEngineJson: loadDefaultProjectHarnessEngineJson,
  readResearchConfig: (cwd) => readDefaultVnResearchConfig(cwd),
};

function resolveWorkspaceRelPosix(rawPath: string, cwd: string): string | null {
  if (!rawPath || !cwd) return null;
  const expanded = expandHomeVariables(rawPath.trim());
  if (!expanded) return null;
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
  const realTarget = resolveRealPathWithAncestors(resolved);
  const realCwd = realpathOrResolve(cwd);
  const rel = path.relative(realCwd, realTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return cleanRelPosix(rel).replace(/\/+$/, '');
}

function globToRegExp(globPosix: string): RegExp {
  let out = '^';
  const n = globPosix.length;
  for (let i = 0; i < n; i++) {
    const ch = globPosix[i];
    if (ch === '*') {
      if (i + 1 < n && globPosix[i + 1] === '*') {
        // `**/` matches zero or more directories; bare `**` matches anything
        if (i + 2 < n && globPosix[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      continue;
    }
    if (ch === '[') {
      const close = globPosix.indexOf(']', i + 1);
      if (close > i + 1) {
        let body = globPosix.slice(i + 1, close);
        if (body.startsWith('!')) {
          body = `^${body.slice(1)}`;
        }
        // Escape backslashes inside character class
        body = body.replace(/\\/g, '\\\\');
        out += `[${body}]`;
        i = close;
        continue;
      }
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  out += '$';
  return new RegExp(out, process.platform === 'win32' ? 'i' : '');
}

function computeProtectedSampleHash(
  absPath: string,
  size: number,
  category: ProtectedFileCategory
): string | undefined {
  try {
    const hash = crypto.createHash('sha256');
    hash.update(`v1:${size}:`);
    if (category === 'results' || size <= PROTECTED_FULL_HASH_MAX_BYTES) {
      hash.update(fs.readFileSync(absPath));
      return hash.digest('hex');
    }
    const fd = fs.openSync(absPath, 'r');
    try {
      const chunkLen = Math.min(PROTECTED_SAMPLE_CHUNK_BYTES, size);
      const buf = Buffer.allocUnsafe(chunkLen);
      const offsets = [
        0,
        Math.max(0, Math.floor((size - chunkLen) / 2)),
        Math.max(0, size - chunkLen),
      ];
      for (const offset of offsets) {
        const readBytes = fs.readSync(fd, buf, 0, chunkLen, offset);
        hash.update(buf.subarray(0, readBytes));
      }
      return hash.digest('hex');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function protectedResultsBlockMessage(
  target: string,
  toolLabel: string,
  policy: ProtectedAssetPolicy = DEFAULT_PROTECTED_ASSET_POLICY
): string {
  return `Security guard: 禁止通过 ${toolLabel} 直接修改、覆盖或删除译文汇总文件 "${target}"。${policy.resultsDirRel}/*.jsonl 只能由 vn_merge / vn_post_qa_parallel / vn_translate_batches 生成；如需修改译文，请修改 ${policy.workOutDirRel}/ 中的对应批次文件后重新合并。`;
}

function protectedGameFileBlockMessage(target: string, toolLabel: string): string {
  return `Security guard: 禁止通过 ${toolLabel} 直接修改、覆盖或删除游戏原始文件 "${target}"（封包 / .exe / .dll / 字体）。请勿直接改动游戏原始目录；字库补字请直接使用 vn_patch_font 生成隔离修补字体，生成补丁请使用 vn_adapter_run(action="build_patch") 或 vn_writeback（如确需替换或还原游戏文件，请在对话中向用户说明原因并由用户自行操作或使用 install_patch.bat）。`;
}

/**
 * Snapshot all protected files inside the active workspace:
 * - `results/*.jsonl` (authoritative merged localization outputs)
 * - game archives (static extensions, known VN layouts, or harness custom matchers) outside excluded dirs
 * - `*.exe` / `*.dll` binaries and `*.ttf` / `*.otf` / `*.ttc` fonts outside excluded dirs
 */
export function collectProtectedWorkspaceSnapshot(
  cwd: string,
  homeDir?: string | null,
  assetPolicy: ProtectedAssetPolicy = DEFAULT_PROTECTED_ASSET_POLICY
): Map<string, ProtectedFileSnapshotEntry> {
  const snap = new Map<string, ProtectedFileSnapshotEntry>();
  if (!cwd) return snap;
  const realCwd = realpathOrResolve(cwd);
  if (!fs.existsSync(realCwd)) return snap;

  const recordFile = (absPath: string, relPosix: string, category: ProtectedFileCategory) => {
    try {
      if (isSymlinkLeaf(absPath)) return;
      const st = fs.statSync(absPath);
      if (!st.isFile()) return;
      const key = normRelKey(relPosix);
      if (!snap.has(key)) {
        const sampleHash = computeProtectedSampleHash(absPath, st.size, category);
        snap.set(key, {
          rel: relPosix,
          size: st.size,
          mtimeMs: st.mtimeMs,
          category,
          ...(sampleHash ? { sampleHash } : {}),
        });
      }
    } catch {
      // ignore vanished or unreadable file
    }
  };

  // 1. Existing results/**/*.jsonl
  const resultsDir = resolveRelUnderRoot(realCwd, assetPolicy.resultsDirRel);
  if (!isSymlinkLeaf(resultsDir) && fs.existsSync(resultsDir)) {
    const walkResults = (dir: string, depth: number) => {
      if (depth > 3) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (isSymlinkLeaf(full)) continue;
        if (ent.isDirectory()) {
          walkResults(full, depth + 1);
        } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.jsonl')) {
          const rel = path.relative(realCwd, full).replace(/\\/g, '/');
          recordFile(full, rel, 'results');
        }
      }
    };
    walkResults(resultsDir, 0);
  }

  const resolvedHome = resolveEffectiveHomeDir(homeDir);

  // 2. Optional caller-supplied batch archive detector
  if (assetPolicy.detectWorkspaceArchives) {
    try {
      for (const rawRel of assetPolicy.detectWorkspaceArchives(realCwd, resolvedHome)) {
        const rel = rawRel.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!rel || assetPolicy.isExcludedFromGameProtection(rel)) continue;
        recordFile(resolveRelUnderRoot(realCwd, rel), rel, 'game_archive');
      }
    } catch {
      // non-fatal if custom detector fails
    }
  }

  // Preload custom matchers once when using the default policy's additional archive check
  const defaultMatchers =
    assetPolicy === DEFAULT_PROTECTED_ASSET_POLICY
      ? loadCustomArchiveMatchers(
          realCwd,
          resolvedHome,
          assetPolicy.loadProjectHarnessEngineJson ?? loadDefaultProjectHarnessEngineJson
        )
      : null;

  // 3. Game archives, binaries (*.exe / *.dll), and original game fonts (*.ttf / *.otf / *.ttc)
  const walkGameAssets = (dir: string, depth: number) => {
    if (depth > assetPolicy.maxScanDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (isSymlinkLeaf(full)) continue;
      const rel = path.relative(realCwd, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        if (depth === 0 && assetPolicy.isExcludedFromGameProtection(ent.name)) continue;
        if (ent.name.startsWith('.')) continue;
        walkGameAssets(full, depth + 1);
      } else if (ent.isFile()) {
        if (assetPolicy.isExcludedFromGameProtection(rel)) continue;
        if (assetPolicy.isProtectedGameBinary(rel)) {
          recordFile(full, rel, 'game_binary');
        } else if (assetPolicy.isProtectedGameFont(rel)) {
          recordFile(full, rel, 'game_font');
        } else if (assetPolicy.isProtectedGameArchive(rel)) {
          recordFile(full, rel, 'game_archive');
        } else if (
          defaultMatchers !== null
            ? isDefaultAdditionalArchiveFile(realCwd, rel, defaultMatchers)
            : assetPolicy.isAdditionalProtectedArchiveFile?.(realCwd, rel, resolvedHome) === true
        ) {
          recordFile(full, rel, 'game_archive');
        }
      }
    }
  };
  walkGameAssets(realCwd, 0);

  return snap;
}

export function diffProtectedWorkspaceSnapshots(
  before: Map<string, ProtectedFileSnapshotEntry>,
  after: Map<string, ProtectedFileSnapshotEntry>
): ProtectedFileMutation[] {
  const mutations: ProtectedFileMutation[] = [];
  for (const [key, b] of before.entries()) {
    const a = after.get(key);
    if (!a) {
      mutations.push({
        rel: b.rel,
        category: b.category,
        change: 'deleted',
        beforeSize: b.size,
      });
    } else if (
      a.size !== b.size ||
      Math.abs(a.mtimeMs - b.mtimeMs) > 0.5 ||
      (b.sampleHash !== undefined && a.sampleHash !== undefined && a.sampleHash !== b.sampleHash)
    ) {
      mutations.push({
        rel: b.rel,
        category: b.category,
        change: 'modified',
        beforeSize: b.size,
        afterSize: a.size,
      });
    }
  }
  for (const [key, a] of after.entries()) {
    if (!before.has(key)) {
      mutations.push({
        rel: a.rel,
        category: a.category,
        change: 'created',
        afterSize: a.size,
      });
    }
  }
  mutations.sort((x, y) => x.rel.localeCompare(y.rel));
  return mutations;
}

const ADOPTED_SKILL_FILE_RE =
  /^\.papercup\/skills\/(engine-([a-z0-9]+(?:-[a-z0-9]+)*))\/(SKILL\.md|unpack\.py|repack\.py|extract\.py|apply\.py)$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SKILL_FILE_DIGEST_KEY: Record<string, string> = {
  'skill.md': SKILL_DIGEST,
  'unpack.py': UNPACK_DIGEST,
  'repack.py': REPACK_DIGEST,
  'extract.py': EXTRACT_DIGEST,
  'apply.py': APPLY_DIGEST,
};

function detectAdoptedSkillInPlaceMutation(
  relPosix: string,
  rawPath: string,
  realCwd: string,
  toolLabel: 'write' | 'edit',
  resolvedHome: string | null,
  assetPolicy: ProtectedAssetPolicy = DEFAULT_PROTECTED_ASSET_POLICY
): string | null {
  const m = ADOPTED_SKILL_FILE_RE.exec(relPosix);
  if (!m) return null;
  const skillName = m[1].toLowerCase();
  const engineName = m[2].toLowerCase();
  const fileName = m[3];
  const engineJsonLoader = assetPolicy.loadProjectHarnessEngineJson ?? loadDefaultProjectHarnessEngineJson;
  const engineJson = engineJsonLoader(realCwd, resolvedHome);
  if (!engineJson) return null;

  const ejName = typeof engineJson.name === 'string' ? engineJson.name.trim().toLowerCase() : '';
  const ejSkill =
    typeof engineJson[SKILL_POINTER] === 'string' ? String(engineJson[SKILL_POINTER]).trim().toLowerCase() : '';
  if (ejName !== engineName && ejSkill !== skillName) return null;

  const digestKey = SKILL_FILE_DIGEST_KEY[fileName.toLowerCase()];
  const hasAdoptedDigest =
    (typeof engineJson[SKILL_DIGEST] === 'string' && SHA256_HEX_RE.test(engineJson[SKILL_DIGEST])) ||
    (digestKey !== undefined &&
      typeof engineJson[digestKey] === 'string' &&
      SHA256_HEX_RE.test(String(engineJson[digestKey])));
  if (!hasAdoptedDigest) return null;

  return `Security guard: 禁止通过 ${toolLabel} 直接原位修改已签入的技能文件 "${rawPath}"（这会破坏 ${skillName} 与 harness engine.json 的 SHA-256 摘要校验）。请将草稿写入 .papercup/tmp/${engineName}/（如 .papercup/tmp/${engineName}/${fileName}）修改验证后，再通过 vn_learn_skill(..., overwrite=true) 原子重新验证并发布。`;
}

/**
 * Guard for `write` / `edit` tools against modifying `results/*.jsonl`, detected or extension-matched
 * game archives, game directory `*.exe` / `*.dll`, original game fonts (`*.ttf` / `*.otf` / `*.ttc`),
 * or already-adopted `.papercup/skills/engine-<name>/` files.
 */
export function detectBlockedProtectedFilePath(
  rawPath: string,
  cwd: string,
  toolLabel: 'write' | 'edit',
  homeDir?: string | null,
  assetPolicy: ProtectedAssetPolicy = DEFAULT_PROTECTED_ASSET_POLICY
): string | null {
  const rel = resolveWorkspaceRelPosix(rawPath, cwd);
  if (!rel) return null;
  if (assetPolicy.isProtectedResultsFile(rel)) {
    return protectedResultsBlockMessage(rawPath, toolLabel, assetPolicy);
  }
  if (isStaticProtectedGameFile(assetPolicy, rel)) {
    return protectedGameFileBlockMessage(rawPath, toolLabel);
  }
  try {
    const realCwd = realpathOrResolve(cwd);
    const resolvedHome = resolveEffectiveHomeDir(homeDir);
    const adoptedSkillReason = detectAdoptedSkillInPlaceMutation(
      rel,
      rawPath,
      realCwd,
      toolLabel,
      resolvedHome,
      assetPolicy
    );
    if (adoptedSkillReason) return adoptedSkillReason;
    if (!assetPolicy.isExcludedFromGameProtection(rel)) {
      if (assetPolicy.isAdditionalProtectedArchiveFile?.(realCwd, rel, resolvedHome)) {
        return protectedGameFileBlockMessage(rawPath, toolLabel);
      }
      if (assetPolicy.detectWorkspaceArchives) {
        const targetKey = normRelKey(rel);
        const hits = assetPolicy.detectWorkspaceArchives(realCwd, resolvedHome);
        if (hits.some((h) => normRelKey(h) === targetKey)) {
          return protectedGameFileBlockMessage(rawPath, toolLabel);
        }
      }
    }
  } catch {
    // ignore scan errors
  }
  return null;
}

/**
 * Heuristic pre-execution guard for `bash` commands targeting `results/*.jsonl`,
 * detected game archives, game directory `*.exe` / `*.dll`, or game fonts `*.ttf` / `*.otf` / `*.ttc`
 * (including directory copy targets, glob wildcards, and deleting/moving ancestor directories).
 */
export function detectBlockedProtectedBashCommand(
  command: string,
  cwd: string,
  snapshot: Map<string, ProtectedFileSnapshotEntry> = new Map(),
  assetPolicy: ProtectedAssetPolicy = DEFAULT_PROTECTED_ASSET_POLICY
): string | null {
  if (!command || typeof command !== 'string' || !cwd) return null;
  const targets = extractBashWriteTargets(command, cwd);
  if (!targets.length) return null;

  const checkRelCandidate = (relPosix: string, rawDisplay: string): string | null => {
    if (!relPosix) return null;
    if (assetPolicy.isProtectedResultsFile(relPosix)) {
      return protectedResultsBlockMessage(rawDisplay, 'bash', assetPolicy);
    }
    if (isStaticProtectedGameFile(assetPolicy, relPosix)) {
      return protectedGameFileBlockMessage(rawDisplay, 'bash');
    }
    const exact = snapshot.get(normRelKey(relPosix));
    if (exact) {
      return exact.category === 'results'
        ? protectedResultsBlockMessage(rawDisplay, 'bash', assetPolicy)
        : protectedGameFileBlockMessage(rawDisplay, 'bash');
    }
    if (relPosix.includes('*') || relPosix.includes('?') || /\[[^\]]+\]/.test(relPosix)) {
      const resultsPrefix = `${cleanTrimmedRelPosix(assetPolicy.resultsDirRel)}/`;
      if (
        relPosix.toLowerCase().startsWith(resultsPrefix.toLowerCase()) &&
        /(?:\.jsonl|\*|\[[^\]]+\])/i.test(relPosix.slice(resultsPrefix.length))
      ) {
        return protectedResultsBlockMessage(rawDisplay, 'bash', assetPolicy);
      }
      if (
        !assetPolicy.isExcludedFromGameProtection(relPosix) &&
        /\.(?:exe|dll|ttf|otf|ttc|xp3|rpa|nsa|pac|arc|pck|cpk|int|ypf|mpk|gar|sar|asar|pak|pfs)$/i.test(relPosix)
      ) {
        return protectedGameFileBlockMessage(rawDisplay, 'bash');
      }
      const re = globToRegExp(relPosix);
      for (const entry of snapshot.values()) {
        if (re.test(entry.rel)) {
          return entry.category === 'results'
            ? protectedResultsBlockMessage(rawDisplay, 'bash', assetPolicy)
            : protectedGameFileBlockMessage(rawDisplay, 'bash');
        }
      }
    }
    return null;
  };

  for (const target of targets) {
    const rel = resolveWorkspaceRelPosix(target.resolved, cwd);
    if (rel === null) continue;

    // 1. Direct file / wildcard match
    const directErr = checkRelCandidate(rel, target.raw);
    if (directErr) return directErr;

    // 2. Deleting or moving the `results/` dir or any ancestor directory containing protected files
    if (target.kind === 'delete_or_move') {
      if (assetPolicy.isResultsDir(rel)) {
        return protectedResultsBlockMessage(target.raw, 'bash', assetPolicy);
      }
      const prefix = rel ? `${normRelKey(rel)}/` : '';
      for (const [key, entry] of snapshot.entries()) {
        if (!prefix || key.startsWith(prefix)) {
          return entry.category === 'results'
            ? protectedResultsBlockMessage(target.raw, 'bash', assetPolicy)
            : protectedGameFileBlockMessage(target.raw, 'bash');
        }
      }
    }

    // 3. Expanding copy/move source basenames into destination directory (e.g. `cp shadow.jsonl results/` or `cp bak/data.pac gyakumajyo_try/`)
    if (target.sourceBasenames && target.sourceBasenames.length > 0) {
      const destEndsSlash = /[\\/]$/.test(target.expanded);
      let destIsDir = destEndsSlash || assetPolicy.isResultsDir(rel);
      if (!destIsDir) {
        try {
          destIsDir = fs.existsSync(target.resolved) && fs.statSync(target.resolved).isDirectory();
        } catch {
          destIsDir = false;
        }
      }
      if (destIsDir) {
        for (const base of target.sourceBasenames) {
          const candRel = rel ? `${rel}/${base}` : base;
          const err = checkRelCandidate(candRel, `${target.raw} (${base})`);
          if (err) return err;
        }
      }
    }
  }

  return null;
}

export interface ProtectedBackupEntry {
  absPath: string;
  rel: string;
  content: Buffer;
}

export interface ProtectedRunBackups {
  resultsBackups: Map<string, ProtectedBackupEntry>;
  fontBackups: Map<string, ProtectedBackupEntry>;
}

interface BashProtectedRunState extends ProtectedRunBackups {
  snapshot: Map<string, ProtectedFileSnapshotEntry>;
  clampedTimeout?: {
    rawTimeout: number;
    cappedTimeout: number;
  };
}

function captureCategoryBackups(
  cwd: string,
  snapshot: Map<string, ProtectedFileSnapshotEntry>,
  category: ProtectedFileCategory,
  maxSingleBytes: number,
  maxTotalBytes: number
): Map<string, ProtectedBackupEntry> {
  const backups = new Map<string, ProtectedBackupEntry>();
  const realCwd = realpathOrResolve(cwd);
  let totalBytes = 0;
  for (const [key, entry] of snapshot.entries()) {
    if (entry.category !== category) continue;
    if (entry.size > maxSingleBytes || totalBytes + entry.size > maxTotalBytes) {
      continue;
    }
    const absPath = resolveRelUnderRoot(realCwd, entry.rel);
    try {
      if (isSymlinkLeaf(absPath)) continue;
      const content = fs.readFileSync(absPath);
      if (content.length > maxSingleBytes || totalBytes + content.length > maxTotalBytes) continue;
      backups.set(key, { absPath, rel: entry.rel, content });
      totalBytes += content.length;
    } catch {
      // ignore unreadable file
    }
  }
  return backups;
}

export function captureProtectedRunBackups(
  cwd: string,
  snapshot: Map<string, ProtectedFileSnapshotEntry>
): ProtectedRunBackups {
  return {
    resultsBackups: captureCategoryBackups(
      cwd,
      snapshot,
      'results',
      MAX_SINGLE_RESULTS_BACKUP_BYTES,
      MAX_TOTAL_RESULTS_BACKUP_BYTES
    ),
    fontBackups: captureCategoryBackups(
      cwd,
      snapshot,
      'game_font',
      MAX_SINGLE_FONT_BACKUP_BYTES,
      MAX_TOTAL_FONT_BACKUP_BYTES
    ),
  };
}

function atomicRestoreBackupFile(backup: ProtectedBackupEntry): boolean {
  try {
    const parentDir = path.dirname(backup.absPath);
    fs.mkdirSync(parentDir, { recursive: true });
    if (isSymlinkLeaf(parentDir)) return false;
    if (isSymlinkLeaf(backup.absPath)) {
      fs.unlinkSync(backup.absPath);
    }
    const tmpPath = `${backup.absPath}.papercup-restore-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, backup.content);
    try {
      fs.renameSync(tmpPath, backup.absPath);
    } catch {
      // Windows fallback if destination is briefly locked
      fs.copyFileSync(tmpPath, backup.absPath);
      fs.rmSync(tmpPath, { force: true });
    }
    return true;
  } catch {
    return false;
  }
}

export function rollbackMutatedProtectedFiles(
  cwd: string,
  mutations: ProtectedFileMutation[],
  backups: ProtectedRunBackups,
  assetPolicy: ProtectedAssetPolicy = DEFAULT_PROTECTED_ASSET_POLICY
): void {
  const realCwd = realpathOrResolve(cwd);
  const realResultsRoot = resolveRelUnderRoot(realCwd, assetPolicy.resultsDirRel);
  const normResultsRoot =
    process.platform === 'win32'
      ? `${realResultsRoot.replace(/[\\/]+$/, '').toLowerCase()}\\`
      : `${realResultsRoot.replace(/[\\/]+$/, '')}${path.sep}`;

  for (const m of mutations) {
    if (m.category !== 'results' && m.category !== 'game_font') continue;
    const key = normRelKey(m.rel);
    if (m.change === 'modified' || m.change === 'deleted') {
      const backup =
        m.category === 'results' ? backups.resultsBackups.get(key) : backups.fontBackups.get(key);
      if (backup && atomicRestoreBackupFile(backup)) {
        m.restored = true;
      }
    } else if (m.change === 'created' && m.category === 'results') {
      // Keep `created` auto-cleanup strictly scoped to `results/` so unrelated user files are never deleted.
      try {
        const absPath = path.resolve(realCwd, m.rel);
        const normAbs = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
        if (normAbs.startsWith(normResultsRoot)) {
          fs.rmSync(absPath, { force: true });
          m.restored = true;
        }
      } catch {
        // ignore removal failure
      }
    }
  }
}

export function formatProtectedMutationWarning(
  mutations: ProtectedFileMutation[],
  sourceLabel = 'bash 命令'
): string {
  const kindLabels: Record<ProtectedFileCategory, string> = {
    results: '译文汇总',
    game_archive: '游戏封包',
    game_font: '游戏字体',
    game_binary: '游戏二进制',
  };
  const lines = mutations.map((m) => {
    const kindLabel = kindLabels[m.category];
    if (m.change === 'deleted') {
      return `- ${m.rel}（${kindLabel}，已被删除；原大小 ${m.beforeSize ?? 0} B${m.restored ? '；已自动原子回滚还原' : ''}）`;
    }
    if (m.change === 'created') {
      return `- ${m.rel}（${kindLabel}，被非法新建；大小 ${m.afterSize ?? 0} B${m.restored ? '；已自动清理' : ''}）`;
    }
    return `- ${m.rel}（${kindLabel}，已被修改；size ${m.beforeSize ?? 0} -> ${m.afterSize ?? 0} B${m.restored ? '；已自动原子回滚还原' : ''}）`;
  });
  return [
    '[⚠️ 安全核对告警 / PROTECTED FILE MUTATION DETECTED]',
    `检测到本次 ${sourceLabel}绕过写前拦截修改了以下受保护文件（请立即向用户如实报告并停止继续直接改写）：`,
    ...lines,
    '---',
  ].join('\n');
}

/**
 * @deprecated v2 compatibility stub. The main agent is now a full general coding agent and is
 * allowed to write, edit, and run reverse-engineering, PE analysis, font, and adapter scripts
 * inside the workspace. Original game `.exe`/`.dll`/archive/font files remain strictly protected
 * by `detectBlockedProtectedFilePath` and `detectBlockedProtectedBashCommand`.
 */
export function detectBlockedMainAgentReverseOrFontAction(
  _toolName: 'write' | 'edit' | 'bash',
  _params: { path?: string; content?: string; newText?: string; command?: string },
  _cwd: string
): string | null {
  return null;
}

function parseIntWithMin(raw: unknown, min: number): number | undefined {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim()
        ? Number(raw.trim())
        : Number.NaN;
  return Number.isFinite(num) && num >= min ? Math.floor(num) : undefined;
}

const parsePositiveInt = (raw: unknown): number | undefined => parseIntWithMin(raw, 1);
const parseNonNegativeInt = (raw: unknown): number | undefined => parseIntWithMin(raw, 0);

function parseBooleanFlag(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw === 1) return true;
    if (raw === 0) return false;
    return undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  return undefined;
}

function stripTomlComment(line: string): string {
  let quote = '';
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && !escaped) {
        escaped = true;
        continue;
      }
      escaped = false;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlValue(raw: string): unknown {
  const s = raw.trim();
  if (!s) return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return JSON.parse(s);
      } catch {
        return s.slice(1, -1);
      }
    }
    return s.slice(1, -1);
  }
  if (/^[+-]?\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isNaN(n)) return n;
  }
  return s;
}

function parseTomlSections(text: string): Record<string, Record<string, unknown>> {
  const sections: Record<string, Record<string, unknown>> = {};
  let currentSection = '';
  const cleaned = text.replace(/^\uFEFF/, '');
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      currentSection = line.slice(1, -1).trim();
      if (!sections[currentSection]) sections[currentSection] = {};
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    const val = parseTomlValue(line.slice(eq + 1));
    if (!sections[currentSection]) sections[currentSection] = {};
    sections[currentSection][key] = val;
  }
  return sections;
}

function readLocalWorkspaceTomlSection(workspace: string, section: string): Record<string, unknown> | null {
  const candidates = [
    resolveRelUnderRoot(workspace, DEFAULT_PROFILE_TOML_REL),
    resolveRelUnderRoot(workspace, DEFAULT_WORKSPACE_TOML_REL),
  ];
  for (const cand of candidates) {
    if (isSymlinkLeaf(cand) || !fs.existsSync(cand)) continue;
    try {
      if (!fs.statSync(cand).isFile()) continue;
      const raw = fs.readFileSync(cand, 'utf8');
      const tbl = parseTomlSections(raw)[section];
      if (!tbl || Object.keys(tbl).length === 0) continue;
      return tbl;
    } catch {
      // Ignore unreadable override file
    }
  }
  return null;
}

const VN_RESEARCH_FIELD_SPECS: ReadonlyArray<{
  key: keyof VnResearchConfig;
  tomlKey: string;
  envKey: string;
  parse: (raw: unknown) => number | boolean | undefined;
}> = [
  { key: 'maxToolOutputChars', tomlKey: 'max_tool_output_chars', envKey: 'PAPERCUP_MAX_TOOL_OUTPUT_CHARS', parse: parsePositiveInt },
  { key: 'maxConsecutiveFailures', tomlKey: 'max_consecutive_failures', envKey: 'PAPERCUP_MAX_CONSECUTIVE_FAILURES', parse: parsePositiveInt },
  { key: 'hardStopConsecutiveFailures', tomlKey: 'hard_stop_consecutive_failures', envKey: 'PAPERCUP_REVERSER_HARD_STOP_FAILURES', parse: parseNonNegativeInt },
  { key: 'maxReverserToolCalls', tomlKey: 'max_reverser_tool_calls', envKey: 'PAPERCUP_REVERSER_MAX_TOOL_CALLS', parse: parseNonNegativeInt },
  { key: 'maxReverserDurationMs', tomlKey: 'max_reverser_duration_ms', envKey: 'PAPERCUP_REVERSER_MAX_DURATION_MS', parse: parseNonNegativeInt },
  { key: 'maxReverserStallCalls', tomlKey: 'max_reverser_stall_calls', envKey: 'PAPERCUP_REVERSER_MAX_STALL_CALLS', parse: parseNonNegativeInt },
  { key: 'maxReverserNoDeliverableCompactions', tomlKey: 'max_reverser_no_deliverable_compactions', envKey: 'PAPERCUP_REVERSER_MAX_NO_DELIVERABLE_COMPACTIONS', parse: parseNonNegativeInt },
  { key: 'maxReverserTokens', tomlKey: 'max_reverser_tokens', envKey: 'PAPERCUP_REVERSER_MAX_TOKENS', parse: parseNonNegativeInt },
  { key: 'allowReLookup', tomlKey: 'allow_re_lookup', envKey: 'PAPERCUP_RE_LOOKUP_ENABLED', parse: parseBooleanFlag },
  { key: 'reverserBashTimeoutSec', tomlKey: 'reverser_bash_timeout_sec', envKey: 'PAPERCUP_REVERSER_BASH_TIMEOUT_SEC', parse: parsePositiveInt },
  { key: 'mainBashTimeoutSec', tomlKey: 'main_bash_timeout_sec', envKey: 'PAPERCUP_MAIN_BASH_TIMEOUT_SEC', parse: parsePositiveInt },
];

function readDefaultVnResearchConfig(cwd?: string): VnResearchConfig {
  const cfg: VnResearchConfig = {
    maxToolOutputChars: DEFAULT_MAX_INLINE_OUTPUT_CHARS,
    maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
    hardStopConsecutiveFailures: DEFAULT_HARD_STOP_CONSECUTIVE_FAILURES,
    maxReverserToolCalls: DEFAULT_MAX_REVERSER_TOOL_CALLS,
    maxReverserDurationMs: DEFAULT_MAX_REVERSER_DURATION_MS,
    maxReverserStallCalls: DEFAULT_MAX_REVERSER_STALL_CALLS,
    maxReverserNoDeliverableCompactions: DEFAULT_MAX_REVERSER_NO_DELIVERABLE_COMPACTIONS,
    maxReverserTokens: DEFAULT_MAX_REVERSER_TOKENS,
    allowReLookup: DEFAULT_ALLOW_RE_LOOKUP,
    reverserBashTimeoutSec: DEFAULT_REVERSER_BASH_TIMEOUT_SEC,
    mainBashTimeoutSec: DEFAULT_MAIN_BASH_TIMEOUT_SEC,
  };

  const tbl = cwd ? readLocalWorkspaceTomlSection(cwd, 'vn.research') : null;
  for (const spec of VN_RESEARCH_FIELD_SPECS) {
    const tomlVal = tbl ? spec.parse(tbl[spec.tomlKey]) : undefined;
    if (tomlVal !== undefined) (cfg as unknown as Record<string, unknown>)[spec.key] = tomlVal;
    const envVal = spec.parse(process.env[spec.envKey]);
    if (envVal !== undefined) (cfg as unknown as Record<string, unknown>)[spec.key] = envVal;
  }

  if (cfg.hardStopConsecutiveFailures > 0) {
    cfg.hardStopConsecutiveFailures = Math.max(cfg.maxConsecutiveFailures, cfg.hardStopConsecutiveFailures);
  }
  return cfg;
}

/**
 * Reads `[vn.research]` tuning thresholds from `<cwd>/papercup.toml` with env fallbacks.
 */
export function readVnResearchConfig(
  cwd?: string,
  assetPolicy?: ProtectedAssetPolicy
): VnResearchConfig {
  if (assetPolicy?.readResearchConfig) {
    return assetPolicy.readResearchConfig(cwd);
  }
  return readDefaultVnResearchConfig(cwd);
}

function blockedToolResult(message: string) {
  return {
    content: [{ type: 'text' as const, text: message }],
    details: { blocked: true, reason: message },
    isError: true,
  };
}

function saveLargeToolOutput(
  cwd: string,
  toolName: string,
  fullText: string,
  assetPolicy: ProtectedAssetPolicy = DEFAULT_PROTECTED_ASSET_POLICY
): string | null {
  try {
    if (!cwd || !fs.existsSync(cwd)) return null;
    const outDir = resolveRelUnderRoot(cwd, assetPolicy.toolOutputsDirRel);
    fs.mkdirSync(outDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const safeTool = toolName.replace(/[^A-Za-z0-9_-]+/g, '_') || 'tool';
    const shortId = crypto.randomBytes(3).toString('hex');
    const fileName = `${ts}-${safeTool}-${shortId}.log`;
    fs.writeFileSync(path.join(outDir, fileName), fullText, 'utf8');
    return `${cleanTrimmedRelPosix(assetPolicy.toolOutputsDirRel)}/${fileName}`;
  } catch {
    return null;
  }
}

function buildTruncatedOutputSummary(
  fullText: string,
  maxInlineChars: number,
  savedRelPath: string | null
): { summary: string; totalChars: number; totalLines: number } {
  const totalChars = fullText.length;
  const totalLines = fullText ? fullText.split(/\r?\n/).length : 0;
  const headLimit = Math.min(6000, Math.max(200, Math.floor(maxInlineChars * 0.5)));
  const tailLimit = Math.min(4000, Math.max(150, Math.floor(maxInlineChars * 0.3)));
  const locationNote = savedRelPath
    ? `full redacted log saved to ${savedRelPath}`
    : 'diagnostics file unavailable';

  if (totalChars <= headLimit + tailLimit + 200) {
    const clipped = fullText.slice(0, Math.max(200, maxInlineChars - 240));
    const summary = `[Output truncated (${totalChars} chars, ${totalLines} lines > ${maxInlineChars} chars); ${locationNote}]\n\n${clipped}`;
    return { summary, totalChars, totalLines };
  }

  const head = fullText.slice(0, headLimit);
  const tail = fullText.slice(-tailLimit);
  const omitted = totalChars - headLimit - tailLimit;
  const summary = [
    `[Output exceeded inline limit (${totalChars} chars, ${totalLines} lines > ${maxInlineChars} chars); ${locationNote}]`,
    '',
    `--- HEAD (${head.length} chars) ---`,
    head,
    '',
    `--- OMITTED ${omitted} chars (${locationNote}) ---`,
    '',
    `--- TAIL (${tail.length} chars) ---`,
    tail,
  ].join('\n');

  return { summary, totalChars, totalLines };
}

function spillOversizedToolResult(
  cwd: string,
  toolName: string,
  res: any,
  maxInlineChars: number,
  assetPolicy: ProtectedAssetPolicy = DEFAULT_PROTECTED_ASSET_POLICY
): any {
  if (!res || typeof res !== 'object') return res;
  const content: any[] = Array.isArray(res.content) ? res.content : [];
  const textParts = content.filter((part) => part && part.type === 'text' && typeof part.text === 'string');
  const joinedText = textParts.map((part) => part.text).join('\n');
  const structuredOut =
    res.structuredContent && typeof res.structuredContent.output === 'string'
      ? res.structuredContent.output
      : '';
  const candidateFullText = structuredOut.length > joinedText.length ? structuredOut : joinedText;

  if (candidateFullText.length <= maxInlineChars) {
    return res;
  }

  const savedRelPath = saveLargeToolOutput(cwd, toolName, candidateFullText, assetPolicy);
  const { summary, totalChars, totalLines } = buildTruncatedOutputSummary(
    candidateFullText,
    maxInlineChars,
    savedRelPath
  );
  const nonTextParts = content.filter((part) => !part || part.type !== 'text');
  const baseDetails = res.details && typeof res.details === 'object' ? res.details : {};

  return {
    ...res,
    content: [{ type: 'text' as const, text: summary }, ...nonTextParts],
    ...(res.structuredContent && typeof res.structuredContent === 'object'
      ? {
          structuredContent: {
            ...res.structuredContent,
            output: summary,
            truncated: true,
            ...(savedRelPath ? { full_output_path: savedRelPath } : {}),
          },
        }
      : {}),
    details: {
      ...baseDetails,
      truncated: true,
      totalChars,
      totalLines,
      ...(savedRelPath ? { savedOutputPath: savedRelPath } : {}),
    },
  };
}

function prependProtectedMutationWarning(res: any, mutations: ProtectedFileMutation[]): any {
  if (!mutations.length) return res;
  const warningText = formatProtectedMutationWarning(mutations);
  if (!res || typeof res !== 'object') {
    return res;
  }
  const content: any[] = Array.isArray(res.content) ? res.content : [];
  const nextContent =
    content.length > 0 && content[0]?.type === 'text' && typeof content[0].text === 'string'
      ? [{ ...content[0], text: `${warningText}\n${content[0].text}` }, ...content.slice(1)]
      : [{ type: 'text' as const, text: warningText }, ...content];
  const baseDetails = res.details && typeof res.details === 'object' ? res.details : {};
  return {
    ...res,
    isError: true,
    content: nextContent,
    ...(res.structuredContent && typeof res.structuredContent === 'object'
      ? {
          structuredContent: {
            ...res.structuredContent,
            ...(typeof res.structuredContent.output === 'string'
              ? { output: `${warningText}\n${res.structuredContent.output}` }
              : {}),
            protected_file_mutations: mutations,
          },
        }
      : {}),
    details: {
      ...baseDetails,
      protectedFileMutations: mutations,
    },
  };
}

function wrapToolWithGuard(
  cwd: string,
  def: ToolDefinition<any, any>,
  guardFn: ((params: any) => string | null) | null,
  getKnownSecrets?: () => Iterable<string>,
  explicitMaxInlineChars?: number,
  beforeExecute?: (params: any) => any,
  lifecycle?: {
    beforeRun?: (params: any) => { blockedReason?: string; state?: unknown };
    afterRun?: (res: any, state: unknown) => any;
    onThrow?: (errMsg: string, state: unknown) => string;
  },
  assetPolicy: ProtectedAssetPolicy = DEFAULT_PROTECTED_ASSET_POLICY
): ToolDefinition<any, any> {
  return {
    ...def,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      if (guardFn) {
        const reason = guardFn(params);
        if (reason) {
          return blockedToolResult(reason);
        }
      }
      let runState: unknown;
      if (lifecycle?.beforeRun) {
        const pre = lifecycle.beforeRun(params);
        if (pre?.blockedReason) {
          return blockedToolResult(pre.blockedReason);
        }
        runState = pre?.state;
      }
      const effectiveParams = beforeExecute ? beforeExecute(params) : params;
      let rawRes: any;
      try {
        rawRes = await def.execute(toolCallId, effectiveParams, signal, onUpdate, ctx);
      } catch (err: any) {
        let safeMsg = redactSecrets(String(err?.message || err), getKnownSecrets?.());
        if (lifecycle?.onThrow) {
          safeMsg = lifecycle.onThrow(safeMsg, runState);
        }
        throw new Error(safeMsg);
      }
      const redacted = redactUnknownValue(rawRes, getKnownSecrets?.());
      const maxInlineChars =
        parsePositiveInt(explicitMaxInlineChars) ?? readVnResearchConfig(cwd, assetPolicy).maxToolOutputChars;
      const spilled = spillOversizedToolResult(cwd, def.name, redacted, maxInlineChars, assetPolicy);
      return lifecycle?.afterRun ? lifecycle.afterRun(spilled, runState) : spilled;
    },
  };
}

function expandSystemPathCandidate(rawPath: string): string {
  let expanded = expandHomeVariables(rawPath.trim());
  if (process.platform === 'win32') {
    const winRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    expanded = expandEnvVarForms(expanded, 'SystemRoot', winRoot);
    expanded = expandEnvVarForms(expanded, 'WINDIR', winRoot);
    expanded = expandWin32MsysPath(expanded);
  }
  return expanded;
}

function resolveSystemReadCandidateAbs(rawPath: string, cwd: string): string {
  const expanded = expandSystemPathCandidate(rawPath);
  if (!expanded) return '';
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
}

/**
 * Check whether `targetAbs` resolves inside the read-only system allowlist:
 * - OS system font dirs (`%SystemRoot%\Fonts`, `/System/Library/Fonts`, `/Library/Fonts`, `/usr/share/fonts`)
 * - Paper Cup global tool cache (`<homeDir>/tools`)
 * - Paper Cup global adapters (`<homeDir>/adapters`)
 * Always runs `isRestrictedSecretPath` first and rejects symlinks escaping outside allowlisted dirs.
 */
export function isPathInsideSystemReadAllowlist(
  targetAbs: string,
  homeDir?: string | null
): boolean {
  if (!targetAbs || typeof targetAbs !== 'string') return false;
  const expanded = expandSystemPathCandidate(targetAbs);
  if (!expanded || !path.isAbsolute(expanded)) return false;
  const resolvedHome = resolveEffectiveHomeDir(homeDir);
  return isInsideAllowlistDirs(path.resolve(expanded), getSystemReadAllowlistDirs(resolvedHome));
}

function resolveRealSkillRoots(skillReadRoots?: readonly string[]): string[] {
  if (!skillReadRoots || skillReadRoots.length === 0) return [];
  const realRoots: string[] = [];
  for (const root of skillReadRoots) {
    const cleanRoot = String(root ?? '').trim();
    if (!cleanRoot || !fs.existsSync(cleanRoot)) continue;
    try {
      const realRoot = fs.realpathSync(cleanRoot);
      if (fs.statSync(realRoot).isDirectory()) realRoots.push(realRoot);
    } catch {
      continue;
    }
  }
  return realRoots;
}

/**
 * Resolve `rawPath` (including symlinks/junctions) and check whether it stays inside any
 * explicit `skillReadRoots` directory.
 */
export function isPathInsideSkillReadRoots(
  rawPath: string,
  cwd: string,
  skillReadRoots?: readonly string[]
): boolean {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed || !skillReadRoots?.length) return false;
  const realTarget = resolveRealPathWithAncestors(normalizeShellPath(trimmed, cwd));
  return resolveRealSkillRoots(skillReadRoots).some((realRoot) => isInsideDir(realTarget, realRoot));
}

function resolveSkillFallbackEntry(
  rawPath: string,
  cwd: string,
  skillReadRoots: readonly string[] | undefined,
  kind: 'file' | 'dir'
): string | null {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed || !skillReadRoots?.length) return null;

  const directResolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(cwd, trimmed);
  if (fs.existsSync(directResolved) || isSymlinkLeaf(directResolved)) {
    return null;
  }

  const normalized = trimmed.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  const segments = normalized ? normalized.split('/').filter((seg) => seg.length > 0) : [];
  if (segments.length === 0) return null;

  for (const realRoot of resolveRealSkillRoots(skillReadRoots)) {
    const rootBaseLow = path.basename(realRoot).toLowerCase();

    let suffixSegs: string[] | null = null;
    let lastMatchIdx = -1;
    for (let i = 0; i < segments.length; i++) {
      if (segments[i].toLowerCase() === rootBaseLow) lastMatchIdx = i;
    }
    if (lastMatchIdx >= 0 && lastMatchIdx < segments.length - 1) {
      suffixSegs = segments.slice(lastMatchIdx + 1);
    } else if (kind === 'dir' && lastMatchIdx === segments.length - 1 && !segments.includes('..')) {
      suffixSegs = [];
    } else if (!segments.includes('..')) {
      const firstLow = segments[0].toLowerCase();
      if (kind === 'file' ? (segments.length === 1 && firstLow === 'skill.md') || firstLow === 'references' : firstLow === 'references') {
        suffixSegs = segments;
      }
    }

    if (suffixSegs === null || (kind === 'file' && suffixSegs.length === 0)) continue;
    if (suffixSegs.some((seg) => seg === '..' || seg === '.' || seg.includes(':'))) continue;

    const candidate = suffixSegs.length > 0 ? path.resolve(realRoot, ...suffixSegs) : realRoot;
    if (!fs.existsSync(candidate)) continue;
    let realCandidate: string;
    try {
      realCandidate = fs.realpathSync(candidate);
      const st = fs.statSync(realCandidate);
      if (kind === 'file' ? !st.isFile() : !st.isDirectory()) continue;
    } catch {
      continue;
    }

    if (kind === 'file') {
      const relFromRoot = path.relative(realRoot, realCandidate);
      if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) continue;
    } else if (!isInsideDir(realCandidate, realRoot)) {
      continue;
    }
    if (!isRestrictedSecretPath(realCandidate, cwd)) return realCandidate;
  }

  return null;
}

export function resolveSkillReadFallbackPath(
  rawPath: string,
  cwd: string,
  skillReadRoots?: readonly string[]
): string | null {
  return resolveSkillFallbackEntry(rawPath, cwd, skillReadRoots, 'file');
}

function resolveNormalizedSkillReadPath(
  rawPath: string,
  cwd: string,
  skillReadRoots?: readonly string[]
): string | null {
  if (!rawPath || !isPathInsideSkillReadRoots(rawPath, cwd, skillReadRoots)) {
    return null;
  }
  const realTarget = resolveRealPathWithAncestors(normalizeShellPath(rawPath, cwd));
  return isRestrictedSecretPath(realTarget, cwd) ? null : realTarget;
}

function isAllowedReadTarget(
  p: string,
  cwd: string,
  kind: 'file' | 'dir',
  homeDir: string | null | undefined,
  skillReadRoots?: readonly string[]
): boolean {
  const systemCandidate = p ? resolveSystemReadCandidateAbs(p, cwd) : '';
  return (
    isPathInsideWorkspace(p, cwd) ||
    isPathInsideSkillReadRoots(p, cwd, skillReadRoots) ||
    isPathInsideSystemReadAllowlist(systemCandidate, homeDir) ||
    Boolean(resolveSkillFallbackEntry(p, cwd, skillReadRoots, kind))
  );
}

function checkDirectoryReadGuard(
  rawPath: string,
  cwd: string,
  verb: 'listing' | 'searching',
  homeDir: string | null | undefined,
  skillReadRoots?: readonly string[]
): string | null {
  const p = String(rawPath ?? '').trim();
  if (!p) return null;
  if (isRestrictedSecretPath(p, cwd)) {
    return `Security guard: ${verb} credential directory "${p}" is prohibited.`;
  }
  if (!isAllowedReadTarget(p, cwd, 'dir', homeDir, skillReadRoots)) {
    return `Security guard: ${verb} directory "${p}" outside active workspace is prohibited. Use workspace-relative paths or active skill directories.`;
  }
  return null;
}

function resolveReadToolParams<T extends Record<string, any>>(
  params: T,
  cwd: string,
  homeDir: string | null | undefined,
  skillReadRoots: readonly string[] | undefined,
  kind: 'file' | 'dir'
): T {
  const raw = String(params?.path ?? '');
  const p = kind === 'dir' ? raw.trim() : raw;
  if (!p) return params;
  const fallback = resolveSkillFallbackEntry(p, cwd, skillReadRoots, kind);
  if (fallback) return { ...params, path: fallback };
  if (isPathInsideWorkspace(p, cwd)) return params;
  const skillResolved = resolveNormalizedSkillReadPath(p, cwd, skillReadRoots);
  if (skillResolved) return { ...params, path: skillResolved };
  if (kind === 'file' && isPathInsideSkillReadRoots(p, cwd, skillReadRoots)) return params;
  const systemCandidate = resolveSystemReadCandidateAbs(p, cwd);
  if (systemCandidate && isPathInsideSystemReadAllowlist(systemCandidate, homeDir)) {
    return { ...params, path: systemCandidate };
  }
  return params;
}

export function createGuardedBuiltinToolDefinitions(
  cwd: string,
  toolNames: readonly string[],
  options?: GuardedBuiltinToolsOptions
): ToolDefinition<any, any>[] {
  const getKnownSecrets = options?.getKnownSecrets;
  const maxInline = options?.maxInlineOutputChars;
  const maxBashTimeoutSec = parsePositiveInt(options?.maxBashTimeoutSec);
  const rawDefaultBashTimeoutSec = parsePositiveInt(options?.defaultBashTimeoutSec);
  const defaultBashTimeoutSec =
    rawDefaultBashTimeoutSec !== undefined
      ? maxBashTimeoutSec !== undefined
        ? Math.min(rawDefaultBashTimeoutSec, maxBashTimeoutSec)
        : rawDefaultBashTimeoutSec
      : maxBashTimeoutSec;
  const homeDir = options?.homeDir;
  const skillReadRoots = options?.skillReadRoots;
  const supportsImageInput = options?.supportsImageInput;
  const assetPolicy = options?.assetPolicy ?? DEFAULT_PROTECTED_ASSET_POLICY;
  const defs: ToolDefinition<any, any>[] = [];

  const makeWorkspaceWriteGuard = (verb: 'editing' | 'writing', toolLabel: 'edit' | 'write') => (params: any) => {
    const p = String(params?.path ?? '');
    if (isRestrictedSecretPath(p, cwd)) {
      return `Security guard: ${verb} credential/secret file "${p}" is prohibited.`;
    }
    if (!isPathInsideWorkspace(p, cwd)) {
      return `Security guard: ${verb} path "${p}" outside active workspace is prohibited. Use workspace-relative paths.`;
    }
    return detectBlockedProtectedFilePath(p, cwd, toolLabel, homeDir, assetPolicy);
  };

  for (const name of toolNames) {
    if (name === 'read') {
      const def = createReadToolDefinition(cwd);
      defs.push(
        wrapToolWithGuard(
          cwd,
          def,
          (params) => {
            const p = String(params?.path ?? '');
            if (isRestrictedSecretPath(p, cwd)) {
              return `Security guard: reading credential/secret file "${params?.path}" is prohibited.`;
            }
            if (!isAllowedReadTarget(p, cwd, 'file', homeDir, skillReadRoots)) {
              return `Security guard: reading path "${params?.path}" outside active workspace is prohibited. Use workspace-relative paths or active skill directories.`;
            }
            if (supportsImageInput && RASTER_IMAGE_EXT_RE.test(p.trim()) && !supportsImageInput()) {
              return (
                `Model capability guard: reading raster image "${params?.path}" is blocked because the current active model does not support image input (supportsImage=false). ` +
                `Do not read binary image files directly; inspect structured diagnostics in smoke/report.json and driver.stdout.log, or rely on vision_model via vn_smoke_test.`
              );
            }
            return null;
          },
          getKnownSecrets,
          maxInline,
          (params) => resolveReadToolParams(params, cwd, homeDir, skillReadRoots, 'file'),
          undefined,
          assetPolicy
        )
      );
    } else if (name === 'edit') {
      defs.push(
        wrapToolWithGuard(
          cwd,
          createEditToolDefinition(cwd),
          makeWorkspaceWriteGuard('editing', 'edit'),
          getKnownSecrets,
          maxInline,
          undefined,
          undefined,
          assetPolicy
        )
      );
    } else if (name === 'write') {
      const def = createWriteToolDefinition(cwd);
      const onPostWriteNotice = options?.onPostWriteNotice;
      defs.push(
        wrapToolWithGuard(
          cwd,
          def,
          makeWorkspaceWriteGuard('writing', 'write'),
          getKnownSecrets,
          maxInline,
          undefined,
          onPostWriteNotice
            ? {
                beforeRun: (params) => ({
                  state: resolveWorkspaceRelPosix(String(params?.path ?? ''), cwd),
                }),
                afterRun: (res, state) => {
                  const relPosix = typeof state === 'string' ? state : '';
                  if (!relPosix || !res || typeof res !== 'object' || res.isError) {
                    return res;
                  }
                  const notice = onPostWriteNotice(relPosix);
                  if (!notice || typeof notice !== 'string' || !notice.trim()) {
                    return res;
                  }
                  const content: any[] = Array.isArray(res.content) ? res.content : [];
                  let lastTextIdx = -1;
                  for (let i = content.length - 1; i >= 0; i--) {
                    if (content[i]?.type === 'text' && typeof content[i].text === 'string') {
                      lastTextIdx = i;
                      break;
                    }
                  }
                  const nextContent =
                    lastTextIdx >= 0
                      ? content.map((part, idx) =>
                          idx === lastTextIdx ? { ...part, text: `${part.text}\n\n${notice}` } : part
                        )
                      : [...content, { type: 'text' as const, text: notice }];
                  return {
                    ...res,
                    content: nextContent,
                    ...(res.structuredContent &&
                    typeof res.structuredContent === 'object' &&
                    typeof res.structuredContent.output === 'string'
                      ? {
                          structuredContent: {
                            ...res.structuredContent,
                            output: `${res.structuredContent.output}\n\n${notice}`,
                          },
                        }
                      : {}),
                  };
                },
              }
            : undefined,
          assetPolicy
        )
      );
    } else if (name === 'bash') {
      const def = createBashToolDefinition(cwd, {
        ...(options?.bashPath ? { shellPath: options.bashPath } : {}),
        exposeSessionEnvironment: false,
      });
      const resolveBashTimeout = (
        params: unknown
      ): { effectiveTimeout?: number; clampedTimeout?: { rawTimeout: number; cappedTimeout: number } } => {
        const rawTimeout =
          params && typeof params === 'object' ? Number((params as Record<string, unknown>).timeout) : Number.NaN;
        if (Number.isFinite(rawTimeout) && rawTimeout > 0) {
          if (maxBashTimeoutSec !== undefined && rawTimeout > maxBashTimeoutSec) {
            return {
              effectiveTimeout: maxBashTimeoutSec,
              clampedTimeout: { rawTimeout, cappedTimeout: maxBashTimeoutSec },
            };
          }
          return { effectiveTimeout: rawTimeout };
        }
        return defaultBashTimeoutSec !== undefined ? { effectiveTimeout: defaultBashTimeoutSec } : {};
      };
      const formatTimeoutClampNotice = (clamped: { rawTimeout: number; cappedTimeout: number }): string =>
        `（显式超时 ${clamped.rawTimeout}s 已按安全上限裁剪为 ${clamped.cappedTimeout}s）`;
      const collectAndRollbackMutations = (runState: BashProtectedRunState | undefined): ProtectedFileMutation[] => {
        if (!runState || !(runState.snapshot instanceof Map)) return [];
        const mutations = diffProtectedWorkspaceSnapshots(
          runState.snapshot,
          collectProtectedWorkspaceSnapshot(cwd, homeDir, assetPolicy)
        );
        if (mutations.length > 0) {
          rollbackMutatedProtectedFiles(cwd, mutations, runState, assetPolicy);
        }
        return mutations;
      };
      defs.push(
        wrapToolWithGuard(
          cwd,
          def,
          (params) => {
            const cmd = String(params?.command ?? '');
            const reason =
              detectBlockedSecretCommand(cmd, cwd) ??
              detectBlockedHostMutationCommand(cmd, cwd) ??
              detectBlockedHostSearchCommand(cmd, cwd, { skillReadRoots }) ??
              detectBlockedBashHeredocCommand(cmd) ??
              detectBlockedProcessControlCommand(cmd, cwd) ??
              detectBlockedExternalWriteCommand(cmd, cwd);
            return reason ? `Security guard: ${reason}` : null;
          },
          getKnownSecrets,
          maxInline,
          defaultBashTimeoutSec !== undefined || maxBashTimeoutSec !== undefined
            ? (params) => {
                const { effectiveTimeout } = resolveBashTimeout(params);
                if (effectiveTimeout === undefined) return params;
                if (!params || typeof params !== 'object') return { timeout: effectiveTimeout };
                return { ...(params as Record<string, unknown>), timeout: effectiveTimeout };
              }
            : undefined,
          {
            beforeRun: (params) => {
              const cmd = String(params?.command ?? '');
              const beforeSnap = collectProtectedWorkspaceSnapshot(cwd, homeDir, assetPolicy);
              const blockedReason = detectBlockedProtectedBashCommand(cmd, cwd, beforeSnap, assetPolicy);
              if (blockedReason) return { blockedReason };
              const { clampedTimeout } = resolveBashTimeout(params);
              const runState: BashProtectedRunState = {
                snapshot: beforeSnap,
                ...captureProtectedRunBackups(cwd, beforeSnap),
                ...(clampedTimeout ? { clampedTimeout } : {}),
              };
              return { state: runState };
            },
            afterRun: (res, state) => {
              const runState = state as BashProtectedRunState | undefined;
              let nextRes = res;
              if (
                runState?.clampedTimeout &&
                nextRes &&
                typeof nextRes === 'object' &&
                nextRes.isError &&
                Array.isArray(nextRes.content)
              ) {
                const notice = formatTimeoutClampNotice(runState.clampedTimeout);
                nextRes = {
                  ...nextRes,
                  content: nextRes.content.map((item: any) =>
                    item?.type === 'text' &&
                    typeof item.text === 'string' &&
                    /(?:timed?\s*out|timeout)/i.test(item.text) &&
                    !item.text.includes(notice)
                      ? { ...item, text: `${item.text}${notice}` }
                      : item
                  ),
                };
              }
              const mutations = collectAndRollbackMutations(runState);
              return mutations.length > 0 ? prependProtectedMutationWarning(nextRes, mutations) : nextRes;
            },
            onThrow: (errMsg, state) => {
              const runState = state as BashProtectedRunState | undefined;
              let outMsg = errMsg;
              if (runState?.clampedTimeout && /(?:timed?\s*out|timeout)/i.test(outMsg)) {
                outMsg = `${outMsg}${formatTimeoutClampNotice(runState.clampedTimeout)}`;
              }
              const mutations = collectAndRollbackMutations(runState);
              return mutations.length > 0 ? `${formatProtectedMutationWarning(mutations)}\n${outMsg}` : outMsg;
            },
          },
          assetPolicy
        )
      );
    } else if (name === 'ls' || name === 'find') {
      const def = name === 'ls' ? createLsToolDefinition(cwd) : createFindToolDefinition(cwd);
      const verb = name === 'ls' ? 'listing' : 'searching';
      defs.push(
        wrapToolWithGuard(
          cwd,
          def,
          (params) => checkDirectoryReadGuard(params?.path, cwd, verb, homeDir, skillReadRoots),
          getKnownSecrets,
          maxInline,
          (params) => resolveReadToolParams(params, cwd, homeDir, skillReadRoots, 'dir'),
          undefined,
          assetPolicy
        )
      );
    }
  }

  return defs;
}

const CUSTOM_TOOL_SPILLOVER_WRAPPED = Symbol('papercup.customToolSpilloverWrapped');
const DEFAULT_CUSTOM_TOOL_MAX_OUTPUT_CHARS = 48_000;

export interface CustomToolSpilloverOptions {
  getKnownSecrets?: () => Iterable<string>;
  maxInlineChars?: number;
  assetPolicy?: ProtectedAssetPolicy;
}

/**
 * Wraps custom tools (e.g. `vn_*`, reverser, toolbox, subagent tools) with secret redaction
 * and oversized text spillover to `.papercup/tmp/diagnostics/tool-outputs/` so no single
 * custom tool payload can blow up the model context window.
 */
export function wrapCustomToolsWithOutputSpillover<T extends ToolDefinition<any>>(
  cwd: string,
  tools: readonly T[],
  options?: CustomToolSpilloverOptions
): T[] {
  const assetPolicy = options?.assetPolicy ?? DEFAULT_PROTECTED_ASSET_POLICY;
  const researchCfg = readVnResearchConfig(cwd, assetPolicy);
  const envCustomMax = parsePositiveInt(process.env.PAPERCUP_MAX_CUSTOM_TOOL_OUTPUT_CHARS);
  const maxInline = Math.max(
    4000,
    options?.maxInlineChars ??
      envCustomMax ??
      Math.max(researchCfg.maxToolOutputChars * 3, DEFAULT_CUSTOM_TOOL_MAX_OUTPUT_CHARS)
  );
  const getKnownSecrets = options?.getKnownSecrets;

  return tools.map((tool) => {
    if (!tool || typeof tool.execute !== 'function' || (tool as any)[CUSTOM_TOOL_SPILLOVER_WRAPPED]) {
      return tool;
    }
    const wrapped: T = {
      ...tool,
      execute: async (toolCallId: string, params: any, signal: any, onUpdate: any, ctx: any) => {
        const res = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
        const redacted = redactUnknownValue(res, getKnownSecrets?.());
        return spillOversizedToolResult(cwd, tool.name, redacted, maxInline, assetPolicy);
      },
    };
    (wrapped as any)[CUSTOM_TOOL_SPILLOVER_WRAPPED] = true;
    return wrapped;
  });
}
