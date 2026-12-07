/**
 * v2 GameAdapter contract: 2-verb (`extract` + `build_patch`) game localization adapters,
 * 3-tier discovery (`workspace` -> `global` -> `repo`) with SHA-256 verification on
 * promoted tiers, safe `execFile` runner, transparent bridges for legacy 4-script skills
 * and builtin engines (`xp3`/`rpa`/`nsa`/`pe-zip`), and sanitized promotion.
 *
 * Pure TypeScript using Node standard modules only.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { config } from '../config.js';
import {
  BUILTIN_ARCHIVE_KINDS,
  scanWorkspace,
  sha256Hex,
  skillBinding,
  staysInside,
} from './archives.js';
import {
  CLASSIFIER_VERSION,
  TRACKS,
  TRACK_LABELS,
  manifestTrackCount,
  readManifest,
  readResultsJsonl,
  type TextLine,
  type TrackName,
} from './classify.js';
import { classifyVnScripts, unpackVnArchives, writebackVnCopy } from './core.js';
import {
  loadPatchedFontManifest,
  resolveFontPatchScriptPath,
  resolvePatchedFontFile,
} from './fonts.js';
import {
  buildInstallBatchScripts,
  mergeLocalizedUiAssetsIntoPatchDir,
  mergePatchedFontsIntoPatchDir,
  type PatchArtifactEntry,
  type PatchManifest,
} from './patch.js';
import {
  displayRel,
  isSymlinkPath,
  loadProfile,
  loadProfileMemory,
  realpathSafe,
  resolveHomeDir,
  resolveWorkspaceControlPattern,
  type LocalizationProfile,
  type ProjectMemory,
} from './profile.js';
import { qaReport } from './qa.js';
import {
  RPGMAKER_ARCHIVE_KIND,
  buildRpgMakerPatchBundle,
  detectRpgMakerProject,
  extractRpgMakerCorpus,
  extractRpgMakerToWorkspace,
  isRpgMakerEngine,
  mergeRpgMakerLocalizedUiAssets,
  type RpgMakerDetectionResult,
  type RpgMakerOverrideRow,
} from './rpgmaker.js';
import {
  auditExportDirectorySafety,
  discoverSkillPackages,
  isSafeSkillName,
} from './skill-registry.js';
import { hasPopulatedUiLocalizeManifest } from './ui-localize-config.js';
import { resolveReadyDirectSkill } from './workflow.js';
import {
  WORKSPACE_BUILD_REL,
  WORKSPACE_LAST_PATCH_REL,
  WORKSPACE_MANIFEST_REL,
  WORKSPACE_RESULTS_REL,
  resolveWorkspacePaths,
} from './workspace-paths.js';

const execFileAsync = promisify(execFile);

export const ADAPTER_SCHEMA_VERSION = 2;
export const ADAPTER_TIERS = ['workspace', 'global', 'repo'] as const;
export type AdapterTier = (typeof ADAPTER_TIERS)[number];
export type AdapterKind = 'v2' | 'legacy_skill' | 'builtin';

export interface GameAdapterCommandSpec {
  command: string[];
}

export interface GameAdapterMatchRule {
  extensions?: string[];
  filenames?: string[];
  magic_hex?: string;
  magic_hex_any?: string[];
  magic_offset?: number;
  companion_files?: string[];
  priority?: number;
}

export interface GameAdapterManifest {
  schema: 2;
  name: string;
  engine: string;
  version?: string;
  author?: string;
  license?: string;
  homepage?: string;
  capabilities?: string[];
  extends?: string;
  description?: string;
  match?: GameAdapterMatchRule;
  extract: GameAdapterCommandSpec;
  build_patch: GameAdapterCommandSpec;
  control_pattern?: string;
  default_exe?: string;
  custom_installer?: boolean;
  notes?: string;
  sha256_files?: Record<string, string>;
}

export type AdapterRowOwner = 'base' | 'extension';

export interface AdapterOwnersManifest {
  schema: 1;
  adapter: string;
  base: string;
  owners: Record<string, AdapterRowOwner>;
}

export const ADAPTER_OWNERS_FILENAME = 'adapter-owners.json';

export interface ResolvedGameAdapter {
  kind: AdapterKind;
  tier: AdapterTier | 'builtin';
  name: string;
  engine: string;
  directory: string;
  manifestPath?: string;
  manifest?: GameAdapterManifest;
  verified: boolean;
  verificationErrors?: string[];
  legacySkill?: {
    skillName: string;
    pipeline: 'skill' | 'direct' | 'builtin';
    directory: string;
  };
  builtinEngine?: {
    engine: string;
    archiveKind: string;
    archivePaths: string[];
  };
}

export interface InvalidGameAdapterDiagnostic {
  tier: AdapterTier;
  name: string;
  directory: string;
  manifestPath: string;
  errors: string[];
}

export interface AdapterCorpusRow extends TextLine {
  track: TrackName;
  [key: string]: unknown;
}

export interface AdapterExtractResult {
  adapter: ResolvedGameAdapter;
  engine: string;
  scenarioCount: number;
  uiCount: number;
  totalCount: number;
  files: string[];
  digest: string;
  scenarioPath: string;
  uiPath: string;
  manifestPath: string;
}

export interface AdapterBuildPatchResult {
  adapter: ResolvedGameAdapter;
  patchDir: string;
  manifestPath: string;
  manifest: PatchManifest | Record<string, unknown>;
  artifacts: PatchArtifactEntry[];
  installScript: string;
  uninstallScript: string;
  lastPatchPath: string;
}

export interface PromoteGameAdapterResult {
  adapterName: string;
  engine: string;
  targetDir: string;
  manifestPath: string;
  sha256Files: Record<string, string>;
  files: string[];
}

export class AdapterError extends Error {}

const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_CORPUS_BYTES = 64 * 1024 * 1024;
const MAX_ADAPTER_FILES = 512;
const ADAPTER_TIMEOUT_MS = 120_000;
const CONTROL_GARBAGE_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

const FORBIDDEN_PROMOTE_MANIFEST_KEYS = new Set([
  'workspace',
  'game_dir',
  'local_path',
  'direct_root',
  'source_sample',
  'source-sample',
  'source_sha256',
  'source-sha256',
]);

const SKIP_PROMOTE_NAMES = new Set([
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.git',
  '.DS_Store',
  'Thumbs.db',
]);

const MATCH_SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.papercup',
  '.papercup_backup',
  'papercup_backup',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'patch',
  'backup',
  'backups',
  'build',
  'results',
  'work',
  'release',
  'unpacked',
]);

function toPosix(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function atomicWriteFile(targetPath: string, content: string | Buffer, encoding: BufferEncoding = 'utf8'): void {
  if (isSymlinkPath(targetPath)) {
    throw new AdapterError(`拒绝写入符号链接：${targetPath}`);
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(tmp, content);
    } else {
      fs.writeFileSync(tmp, content, encoding);
    }
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    if (fs.existsSync(tmp)) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }
}

const ADAPTER_CAPABILITY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ADAPTER_MAGIC_HEX_RE = /^[0-9a-fA-F]{2,64}$/;

export function resolveExtraAdapterDirs(override?: readonly string[] | null): string[] {
  const rawList =
    override !== undefined
      ? override ?? []
      : (process.env.PAPERCUP_ADAPTER_DIRS || '')
          .split(path.delimiter)
          .map((s) => s.trim())
          .filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (isSymlinkPath(resolved) || !fs.existsSync(resolved)) continue;
    try {
      if (!fs.statSync(resolved).isDirectory()) continue;
      const real = realpathSafe(resolved);
      const key = process.platform === 'win32' ? real.toLowerCase() : real;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(real);
      }
    } catch {
      // ignore unreadable extra plugin dir
    }
  }
  return out;
}

export function resolveRepoAdaptersDir(override?: string | null): string | null {
  if (override === null) return null;
  if (typeof override === 'string' && override.trim()) {
    return path.resolve(override.trim());
  }
  const envDir = (process.env.PAPERCUP_REPO_ADAPTERS_DIR || '').trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..', '..', '..', 'adapters'),
    path.resolve(here, '..', '..', 'adapters'),
    path.resolve(process.cwd(), 'adapters'),
    path.resolve(process.cwd(), '..', 'adapters'),
  ];
  for (const cand of candidates) {
    if (!isSymlinkPath(cand) && fs.existsSync(cand)) {
      try {
        if (fs.statSync(cand).isDirectory()) {
          return realpathSafe(cand);
        }
      } catch {
        // ignore unreadable dir
      }
    }
  }
  return null;
}

function resolveToolsDir(homeDir?: string | null): string {
  const effectiveHome = homeDir === undefined ? resolveHomeDir() : homeDir;
  const base = effectiveHome && effectiveHome.trim() ? path.resolve(effectiveHome.trim()) : resolveHomeDir();
  return path.join(base, 'tools');
}

function resolveWin32ProxyBinDir(): string {
  const envDir = (process.env.PAPERCUP_WIN32_PROXY_DIR || '').trim();
  if (envDir) return path.resolve(envDir);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..', '..', 'native', 'win32-proxy', 'bin'),
    path.resolve(here, '..', '..', '..', 'native', 'win32-proxy', 'bin'),
    path.resolve(process.cwd(), 'native', 'win32-proxy', 'bin'),
    path.resolve(process.cwd(), 'server', 'native', 'win32-proxy', 'bin'),
  ];
  for (const cand of candidates) {
    if (!isSymlinkPath(cand) && fs.existsSync(cand)) {
      try {
        if (fs.statSync(cand).isDirectory()) return realpathSafe(cand);
      } catch {
        // ignore
      }
    }
  }
  return '';
}

function resolveFontPatchScriptSafe(): string {
  try {
    return resolveFontPatchScriptPath();
  } catch {
    return '';
  }
}

function isCommandSpec(val: unknown): val is GameAdapterCommandSpec {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const cmd = (val as Record<string, unknown>).command;
  return Array.isArray(cmd) && cmd.length > 0 && cmd.every((c) => typeof c === 'string' && c.length > 0);
}

function validateCommandFieldDetailed(
  field: 'extract' | 'build_patch',
  val: unknown,
  exampleArgs: string,
  errors: string[]
): void {
  const example = `{ "command": ["{python}", "{adapter_dir}/${field}.py", ${exampleArgs}] }`;
  if (val === undefined || val === null) {
    errors.push(`缺少 ${field} 字段，必须为 ${example} 格式对象`);
    return;
  }
  if (typeof val === 'string') {
    errors.push(`${field} 不能是字符串，请改为对象格式：${field}: ${example}`);
    return;
  }
  if (Array.isArray(val) || typeof val !== 'object') {
    errors.push(`${field} 必须是包含 command 字符串数组的对象，例如：${example}`);
    return;
  }
  const cmd = (val as Record<string, unknown>).command;
  if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every((c) => typeof c === 'string' && c.length > 0)) {
    errors.push(`${field}.command 必须是非空字符串数组，例如：${example}`);
  }
}

export function validateAdapterManifestDetailed(
  manifestPath: string,
  fallbackName: string
): { manifest: GameAdapterManifest | null; errors: string[] } {
  const errors: string[] = [];
  if (isSymlinkPath(manifestPath)) {
    return { manifest: null, errors: [`adapter.json 不能是符号链接：${manifestPath}`] };
  }
  if (!fs.existsSync(manifestPath)) {
    return { manifest: null, errors: [`缺少 adapter.json：${manifestPath}`] };
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(manifestPath);
  } catch (err) {
    return { manifest: null, errors: [`无法读取 adapter.json：${(err as Error).message}`] };
  }
  if (!st.isFile() || st.size <= 0 || st.size > MAX_MANIFEST_BYTES) {
    return { manifest: null, errors: [`adapter.json 不是合法非空文件或超过 ${MAX_MANIFEST_BYTES} 字节上限`] };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    return { manifest: null, errors: [`adapter.json JSON 解析失败：${(err as Error).message}`] };
  }
  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    return { manifest: null, errors: ['adapter.json 顶层必须是 JSON 对象'] };
  }
  const parsed = parsedRaw as Record<string, unknown>;

  if (parsed.schema !== ADAPTER_SCHEMA_VERSION) {
    if ('schema_version' in parsed) {
      errors.push('请使用 "schema": 2 而非 "schema_version"');
    } else {
      errors.push(`schema 必须为整数 2（当前：${JSON.stringify(parsed.schema)}）`);
    }
  }

  let rawName = fallbackName.trim().toLowerCase();
  if (parsed.name !== undefined) {
    if (typeof parsed.name !== 'string' || !parsed.name.trim()) {
      errors.push('name 必须是非空字符串');
    } else {
      rawName = parsed.name.trim().toLowerCase();
    }
  }
  if (!rawName || !isSafeSkillName(rawName)) {
    errors.push(`name 不合法（仅允许小写字母、数字和连字符，例如 my-engine）：${String(parsed.name ?? fallbackName)}`);
  }

  const engine = typeof parsed.engine === 'string' ? parsed.engine.trim().toLowerCase() : '';
  if (!engine) {
    errors.push('缺少非空 engine 字段（例如 "krkr" / "catsystem2" / "custom"）');
  }

  validateCommandFieldDetailed('extract', parsed.extract, '"{game_dir}", "{out_corpus}"', errors);
  validateCommandFieldDetailed(
    'build_patch',
    parsed.build_patch,
    '"{game_dir}", "{translated_jsonl}", "{out_patch_dir}"',
    errors
  );

  if (parsed.custom_installer !== undefined && typeof parsed.custom_installer !== 'boolean') {
    errors.push('custom_installer 必须是布尔值（true 或 false）');
  }

  if (parsed.control_pattern !== undefined) {
    if (typeof parsed.control_pattern !== 'string') {
      const actualKind = Array.isArray(parsed.control_pattern)
        ? 'array'
        : parsed.control_pattern === null
          ? 'null'
          : typeof parsed.control_pattern;
      errors.push(
        `control_pattern 必须是单个正则表达式字符串（当前类型为 ${actualKind}，不可为数组、对象或其他非字符串类型；如需匹配多种控制符请使用 "|" 合并为单个正则字符串，例如 "\\\\[[^\\\\]]+\\\\]|^[@^\\\\\\\\].*"）`
      );
    } else if (parsed.control_pattern.trim()) {
      try {
        new RegExp(parsed.control_pattern);
      } catch (err) {
        errors.push(`control_pattern 不是合法的正则表达式字符串：${(err as Error).message}`);
      }
    }
  }

  for (const metaField of ['version', 'author', 'license'] as const) {
    if (parsed[metaField] !== undefined && (typeof parsed[metaField] !== 'string' || !String(parsed[metaField]).trim())) {
      errors.push(`${metaField} 必须是非空字符串`);
    }
  }
  if (parsed.homepage !== undefined) {
    if (typeof parsed.homepage !== 'string' || !/^https:\/\/\S+$/i.test(parsed.homepage.trim())) {
      errors.push('homepage 必须是合法的 https:// URL');
    }
  }
  if (parsed.capabilities !== undefined) {
    if (
      !Array.isArray(parsed.capabilities) ||
      !parsed.capabilities.every((c) => typeof c === 'string' && ADAPTER_CAPABILITY_RE.test(c.trim()))
    ) {
      errors.push('capabilities 必须是仅含小写字母/数字/下划线/连字符的字符串数组');
    }
  }
  if (parsed.match !== undefined) {
    const m = parsed.match as Record<string, unknown>;
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      errors.push('match 必须是对象');
    } else {
      if (m.filenames !== undefined) {
        if (
          !Array.isArray(m.filenames) ||
          m.filenames.length === 0 ||
          !m.filenames.every((f) => typeof f === 'string' && Boolean(f.trim()) && !/[/\\]/.test(f))
        ) {
          errors.push('match.filenames 必须是不含路径分隔符的非空文件名数组');
        }
      }
      if (m.companion_files !== undefined) {
        if (
          !Array.isArray(m.companion_files) ||
          m.companion_files.length === 0 ||
          !m.companion_files.every((f) => typeof f === 'string' && Boolean(f.trim()) && !/[/\\]/.test(f))
        ) {
          errors.push('match.companion_files 必须是不含路径分隔符的非空文件名数组');
        }
      }
      if (m.magic_hex_any !== undefined) {
        if (
          !Array.isArray(m.magic_hex_any) ||
          m.magic_hex_any.length === 0 ||
          !m.magic_hex_any.every(
            (h) => typeof h === 'string' && ADAPTER_MAGIC_HEX_RE.test(h.trim()) && h.trim().length % 2 === 0
          )
        ) {
          errors.push('match.magic_hex_any 必须是偶数长度十六进制魔数非空数组');
        }
      }
      if (
        m.priority !== undefined &&
        (typeof m.priority !== 'number' || !Number.isInteger(m.priority) || m.priority < -100 || m.priority > 100)
      ) {
        errors.push('match.priority 必须是 -100..100 范围内的整数');
      }
    }
  }

  let normalizedExtends: string | undefined;
  if (parsed.extends !== undefined) {
    if (typeof parsed.extends !== 'string' || !parsed.extends.trim()) {
      errors.push('extends 必须是非空字符串（基础适配器或内置引擎名）');
    } else {
      const rawExt = parsed.extends.trim();
      if (rawExt.includes('/') || rawExt.includes('\\') || rawExt.includes('..')) {
        errors.push(`extends 不得包含路径分隔符或 ..：${rawExt}`);
      } else {
        const lowerExt = rawExt.toLowerCase();
        if (!isSafeSkillName(lowerExt)) {
          errors.push(`extends 名称不合法（仅允许小写字母、数字和连字符，例如 rpgmaker-mv 或 artemis-pfs）：${rawExt}`);
        } else if (rawName && lowerExt === rawName) {
          errors.push(`适配器不能继承自身（extends="${lowerExt}" 与 name 相同）`);
        } else {
          normalizedExtends = lowerExt;
        }
      }
    }
  }

  if (errors.length > 0) {
    return { manifest: null, errors };
  }

  return {
    manifest: {
      ...(parsed as unknown as GameAdapterManifest),
      schema: 2,
      name: rawName,
      engine,
      ...(normalizedExtends ? { extends: normalizedExtends } : {}),
    },
    errors: [],
  };
}

function parseAdapterManifestFile(manifestPath: string, fallbackName: string): GameAdapterManifest | null {
  return validateAdapterManifestDetailed(manifestPath, fallbackName).manifest;
}

function verifyAdapterDirectoryIntegrity(
  adapterDir: string,
  manifest: GameAdapterManifest
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (isSymlinkPath(adapterDir) || !fs.existsSync(adapterDir) || !fs.statSync(adapterDir).isDirectory()) {
    return { ok: false, errors: [`适配器目录无效或是符号链接：${adapterDir}`] };
  }
  const baseReal = realpathSafe(adapterDir);
  const diskFiles = new Map<string, string>();

  const walk = (cur: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      errors.push(`无法读取适配器目录 ${cur}：${(err as Error).message}`);
      return;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const rel = toPosix(path.relative(baseReal, full));
      if (isSymlinkPath(full)) {
        errors.push(`适配器目录包含符号链接：${rel}`);
        continue;
      }
      if (ent.isDirectory()) {
        if (ent.name === '__pycache__') continue;
        walk(full);
        continue;
      }
      if (!ent.isFile()) {
        errors.push(`适配器目录包含非普通文件：${rel}`);
        continue;
      }
      if (rel === 'adapter.json') continue;
      if (diskFiles.size >= MAX_ADAPTER_FILES) {
        errors.push(`适配器文件数量超过上限（${MAX_ADAPTER_FILES}）`);
        return;
      }
      diskFiles.set(rel, full);
    }
  };
  walk(baseReal);

  const shaMap = manifest.sha256_files;
  if (!shaMap || typeof shaMap !== 'object' || Array.isArray(shaMap)) {
    errors.push('global/repo 级适配器缺少 sha256_files 完整性清单');
    return { ok: false, errors };
  }

  const declaredKeys = new Set<string>();
  for (const [rawKey, rawHash] of Object.entries(shaMap)) {
    const rel = toPosix(rawKey);
    if (!rel || rel === 'adapter.json') {
      errors.push(`sha256_files 包含非法键：${rawKey}`);
      continue;
    }
    let resolvedFile: string;
    try {
      resolvedFile = staysInside(baseReal, rel);
    } catch {
      errors.push(`sha256_files 路径越界：${rawKey}`);
      continue;
    }
    const expected = typeof rawHash === 'string' ? rawHash.trim().toLowerCase() : '';
    if (!SHA256_RE.test(expected)) {
      errors.push(`sha256_files[${rel}] 摘要格式不合法`);
      continue;
    }
    if (isSymlinkPath(resolvedFile) || !fs.existsSync(resolvedFile) || !fs.statSync(resolvedFile).isFile()) {
      errors.push(`sha256_files 声明的文件不存在或非普通文件：${rel}`);
      continue;
    }
    const actual = sha256Hex(fs.readFileSync(resolvedFile));
    if (actual !== expected) {
      errors.push(`${rel} SHA-256 校验失败（期望 ${expected.slice(0, 12)}，实际 ${actual.slice(0, 12)}）`);
      continue;
    }
    declaredKeys.add(rel);
  }

  for (const rel of diskFiles.keys()) {
    if (!declaredKeys.has(rel)) {
      errors.push(`发现未在 sha256_files 中登记的文件：${rel}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Inspect both valid and invalid v2 adapters across the 3 tiers:
 *   1) workspace: <workspace>/.papercup/adapters/ (freely editable, no SHA-256 lockout)
 *   2) global:    <homeDir>/adapters/             (SHA-256 verified)
 *   3) repo:      <repo>/adapters/                (SHA-256 verified)
 */
export function inspectGameAdapters(
  workspace: string,
  options: { homeDir?: string | null; repoAdaptersDir?: string | null } = {}
): { adapters: ResolvedGameAdapter[]; invalidAdapters: InvalidGameAdapterDiagnostic[] } {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const tierRoots: Array<{ tier: AdapterTier; dir: string }> = [
    { tier: 'workspace', dir: wsPaths.adaptersDir },
  ];

  const homeDir = options.homeDir === undefined ? resolveHomeDir() : options.homeDir;
  if (homeDir && homeDir.trim()) {
    tierRoots.push({ tier: 'global', dir: path.join(path.resolve(homeDir.trim()), 'adapters') });
  }
  for (const extraDir of resolveExtraAdapterDirs()) {
    tierRoots.push({ tier: 'global', dir: extraDir });
  }
  const repoDir = resolveRepoAdaptersDir(options.repoAdaptersDir);
  if (repoDir) {
    tierRoots.push({ tier: 'repo', dir: repoDir });
  }

  const winners: ResolvedGameAdapter[] = [];
  const invalidAdapters: InvalidGameAdapterDiagnostic[] = [];
  const seenNames = new Set<string>();

  for (const { tier, dir } of tierRoots) {
    if (isSymlinkPath(dir) || !fs.existsSync(dir)) continue;
    let entries: fs.Dirent[];
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || !ent.isDirectory()) continue;
      const adapterDir = path.join(dir, ent.name);
      const manifestPath = path.join(adapterDir, 'adapter.json');
      if (isSymlinkPath(adapterDir)) {
        invalidAdapters.push({
          tier,
          name: ent.name,
          directory: adapterDir,
          manifestPath,
          errors: [`适配器目录不能是符号链接：${adapterDir}`],
        });
        continue;
      }
      if (!isSafeSkillName(ent.name)) {
        if (fs.existsSync(manifestPath)) {
          invalidAdapters.push({
            tier,
            name: ent.name,
            directory: realpathSafe(adapterDir),
            manifestPath,
            errors: [`适配器目录名不合法（仅允许小写字母、数字和连字符）：${ent.name}`],
          });
        }
        continue;
      }
      if (!fs.existsSync(manifestPath)) {
        let hasFiles = false;
        try {
          hasFiles = fs.readdirSync(adapterDir).length > 0;
        } catch {
          hasFiles = false;
        }
        if (hasFiles) {
          invalidAdapters.push({
            tier,
            name: ent.name,
            directory: realpathSafe(adapterDir),
            manifestPath,
            errors: [`缺少 adapter.json：${manifestPath}`],
          });
        }
        continue;
      }
      const detailed = validateAdapterManifestDetailed(manifestPath, ent.name);
      if (!detailed.manifest) {
        invalidAdapters.push({
          tier,
          name: ent.name,
          directory: realpathSafe(adapterDir),
          manifestPath,
          errors: detailed.errors,
        });
        continue;
      }
      const manifest = detailed.manifest;
      const key = manifest.name.toLowerCase();
      if (seenNames.has(key)) continue;
      seenNames.add(key);

      const realDir = realpathSafe(adapterDir);
      if (tier === 'workspace') {
        winners.push({
          kind: 'v2',
          tier,
          name: manifest.name,
          engine: manifest.engine,
          directory: realDir,
          manifestPath: path.join(realDir, 'adapter.json'),
          manifest,
          verified: true,
        });
      } else {
        const integrity = verifyAdapterDirectoryIntegrity(realDir, manifest);
        winners.push({
          kind: 'v2',
          tier,
          name: manifest.name,
          engine: manifest.engine,
          directory: realDir,
          manifestPath: path.join(realDir, 'adapter.json'),
          manifest,
          verified: integrity.ok,
          ...(integrity.ok ? {} : { verificationErrors: integrity.errors }),
        });
      }
    }
  }

  return { adapters: winners, invalidAdapters };
}

/**
 * Discover valid v2 adapters across the 3 tiers (`workspace` -> `global` -> `repo`).
 */
export function discoverGameAdapters(
  workspace: string,
  options: { homeDir?: string | null; repoAdaptersDir?: string | null } = {}
): ResolvedGameAdapter[] {
  return inspectGameAdapters(workspace, options).adapters;
}

/**
 * Machine-readable v2 GameAdapter contract specification for agent self-service schema lookup.
 */
export function getGameAdapterContractSpec(): Record<string, unknown> {
  return {
    schema: ADAPTER_SCHEMA_VERSION,
    directory_layout: '.papercup/adapters/<name>/adapter.json',
    forbidden_locations: [
      '<workspace>/adapters/ (must use .papercup/adapters/<name>/)',
      'papercup.toml [vn.adapter] (not a valid config section)',
    ],
    required_fields: ['schema', 'name', 'engine', 'extract', 'build_patch'],
    optional_fields: [
      'extends',
      'version',
      'author',
      'license',
      'homepage',
      'capabilities',
      'description',
      'match',
      'control_pattern',
      'default_exe',
      'custom_installer',
      'notes',
      'sha256_files',
    ],
    match_fields: {
      extensions: 'Optional list of lowercase file extensions (e.g. [".int"])',
      filenames: 'Optional list of exact case-insensitive basenames (e.g. ["nscript.dat", "0.txt"])',
      magic_hex: 'Optional single even-length hex magic bytes at magic_offset',
      magic_hex_any: 'Optional list of alternative even-length hex magics at magic_offset',
      magic_offset: 'Optional non-negative byte offset for magic check (default 0)',
      companion_files: 'Optional list of marker basenames; at least one must co-exist in workspace to prevent false positives',
      priority: 'Optional integer (-100..100, default 0) to break ties within the same tier',
    },
    plugin_discovery_tiers: [
      '1. <workspace>/.papercup/adapters/<name>/ (workspace override, editable)',
      '2. <homeDir>/adapters/<name>/ (global user plugins, SHA-256 verified)',
      '3. PAPERCUP_ADAPTER_DIRS (optional path-delimited external plugin dirs, SHA-256 verified)',
      '4. <repo>/adapters/<name>/ (community PR built-in plugins, SHA-256 verified)',
    ],
    minimal_adapter_json: {
      schema: 2,
      name: 'my-engine',
      engine: 'my-engine',
      description: 'Extract and patch <engine> scripts',
      match: {
        extensions: ['.ext'],
        magic_hex: '4d414749',
        magic_offset: 0,
      },
      extract: {
        command: ['{python}', '{adapter_dir}/extract.py', '{game_dir}', '{out_corpus}'],
      },
      build_patch: {
        command: ['{python}', '{adapter_dir}/build_patch.py', '{game_dir}', '{translated_jsonl}', '{out_patch_dir}'],
      },
    },
    command_placeholders: {
      '{python}': 'Configured Paper Cup Python executable',
      '{adapter_dir}': 'Resolved directory containing adapter.json',
      '{tools_dir}': 'Global Paper Cup cached tools directory (<homeDir>/tools)',
      '{game_dir}': 'Target game directory (clean original view during Oracle 1)',
      '{out_corpus}': 'Output JSONL path written by extract',
      '{translated_jsonl}': 'Input JSONL path read by build_patch',
      '{out_patch_dir}': 'Output patch directory written by build_patch',
    },
    env_vars: {
      PAPERCUP_EXTRACT_MODE:
        '"source" (decode strictly with original game encoding; NEVER guess GBK on JP source) | "verify_readback" (Oracle 2nd-pass readback on patched sandbox)',
      PAPERCUP_VERIFY_PATCHED_FILES:
        'JSON array of install_rel paths overlaid in Oracle Pass 2 sandbox (when PAPERCUP_EXTRACT_MODE=verify_readback)',
      PAPERCUP_TARGET_ENCODING:
        'Configured target encoding when explicitly set (e.g. gbk, cp932, utf-8)',
      PAPERCUP_CHAR_REMAP_PATH:
        'Path to .papercup/data/vn/fonts/char_remap.json when slot remapping is active (read data["char_map"])',
      PAPERCUP_WORKSPACE: 'Workspace root directory',
      PAPERCUP_ADAPTER_DIR: 'Active adapter directory',
      PAPERCUP_TOOLS_DIR: 'Global Paper Cup tools cache directory',
      PAPERCUP_PYTHON: 'Configured Python path',
      PAPERCUP_WIN32_PROXY_DIR: 'Directory containing prebuilt x86/x64 win32-proxy DLLs',
      PAPERCUP_FONT_PATCH_SCRIPT: 'Path to patch_font.py',
      PAPERCUP_BASE_CORPUS:
        'When adapter declares "extends", read-only path to Base adapter extracted JSONL corpus during extension extract (emit ONLY delta rows — do NOT echo unchanged Base rows)',
      PAPERCUP_BASE_PATCH_DIR:
        'When adapter declares "extends" and Base produced patch files, path to isolated Base patch dir (contains patch_manifest.json mapping install_rel -> patch_rel) so extension build_patch can layer edits without clobbering',
    },
    extends_composition: {
      max_depth: 2,
      targets: 'builtin engines (e.g. rpgmaker-mv, rpgmaker-mz, kirikiri, renpy) or v2 adapters across workspace/global/repo',
      extract_merge:
        'Base extracts first; extension receives read-only PAPERCUP_BASE_CORPUS and should emit ONLY delta rows (new IDs, modified overrides, explicit {"_override":true} writeback takeovers, or {"id":"<base-id>","_exclude":true}). Do not echo unchanged Base rows without "_override":true (unchanged echoes keep base ownership). Ownership is persisted to .papercup/data/build/adapter-owners.json.',
      build_patch_merge:
        'Translated rows are partitioned by ownership (base vs extension). Base runs into isolated basePatchDir when it has >=1 row; extension receives PAPERCUP_BASE_PATCH_DIR when Base ran; artifacts merge deterministically with extension overriding Base on identical install_rel.',
    },
    extract_jsonl_row_contract: {
      required_fields: ['id', 'file', 'line', 'kind', 'source'],
      optional_fields: ['track', 'speaker', 'scene'],
      kind_values: ['say', 'choice', 'name', 'button', 'menu', 'system'],
      track_default: 'track defaults to "scenario" when kind === "say", otherwise "ui"',
      rules: [
        'id must be unique and non-empty across the corpus',
        'file must be a relative POSIX path inside the game/unpacked root (no .. or absolute path)',
        'line must be a positive integer >= 1',
        'source must be non-empty and free of NUL/binary control chars (real multiline strings JSON-encoded as \\n or \\r\\n inside one JSONL line, as well as literal \\\\n tokens, are both allowed)',
      ],
    },
    patch_manifest_json_contract: {
      schema: 1,
      format: 'papercup-delta-patch',
      required_fields: ['schema', 'format', 'artifacts'],
      artifact_fields: ['kind', 'patch_rel', 'install_rel', 'action', 'sha256', 'bytes'],
      compatible_artifact_fields: ['size_bytes'],
      action_rule:
        'Use action="replace" ONLY when the target file already exists as a loose file on disk at install_rel; use action="add" for newly added files or loose-file overrides of files that originally live inside an archive.',
      note: 'format must be "papercup-delta-patch" (omitted format is normalized; mismatched non-empty strings are rejected). patch_rel must point inside out_patch_dir (e.g. files/...); install_rel is relative to game root; "bytes" is canonical ("size_bytes" also accepted). Unless custom_installer=true, Paper Cup automatically generates safe SHA-256-verified install_patch.bat and uninstall_patch.bat.',
    },
    patched_fonts_manifest: {
      path: '.papercup/data/vn/fonts/manifest.json',
      array_field: 'entries',
      item_fields: {
        install_rel: 'Target game-relative install path (e.g. font/NotoSansJP-Medium.ttf)',
        patched_rel: 'Source file path relative to .papercup/data/vn/fonts/ (e.g. files/font/NotoSansJP-Medium.ttf)',
      },
      resolve_rule:
        'Read data["entries"] (NOT files or artifacts); join <workspace>/.papercup/data/vn/fonts/ with entry["patched_rel"] and emit to <out_patch_dir>/files/<entry["install_rel"]>.',
    },
    encoding_strategy_tree: {
      source_decode_invariant:
        'When PAPERCUP_EXTRACT_MODE=source (or unset), decode strictly with the game original encoding; never fall back to GBK on Shift-JIS/UTF-8 Japanese originals.',
      pathways: {
        A_gbk_proxy:
          'Engine uses native MBCS/GDI without hardcoded Shift-JIS lead-byte bounds -> encode patch text as GBK + bundle Win32 Proxy Hook (codepage=936, charset=134).',
        B_sjis_slot_remap:
          'Old engine hardcodes Shift-JIS IsSJISLeadByte (0x81-0x9F / 0xE0-0xFC) or breaks on GBK 0xA1-0xDF -> keep Shift-JIS byte shell via vn_patch_font(remapMode="sjis_fullwidth_slots") + char_remap.json["char_map"] + optional private PCupFont proxy load (codepage=0, charset=0).',
        C_hybrid_structured:
          'Structured scripts with Shift-JIS syntax delimiters/commands + free dialogue payloads -> preserve outer syntax bytes in CP932 while handling display text via Pathway A or B.',
      },
    },
  };
}

const PROTECTED_ADAPTER_ENV_KEYS = new Set([
  'PATH',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'USERPROFILE',
  'HOME',
  'SYSTEMDRIVE',
  'PATHEXT',
  'PYTHONIOENCODING',
  'PYTHONDONTWRITEBYTECODE',
  'PAPERCUP_WORKSPACE',
  'PAPERCUP_ADAPTER_DIR',
  'PAPERCUP_TOOLS_DIR',
  'PAPERCUP_PYTHON',
  'PAPERCUP_WIN32_PROXY_DIR',
  'PAPERCUP_FONT_PATCH_SCRIPT',
  'PAPERCUP_UI_LOCALIZE_MANIFEST',
]);
const SENSITIVE_ENV_KEY_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE)/i;
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function buildSanitizedAdapterEnv(params: {
  workspace: string;
  adapterDir: string;
  toolsDir: string;
  extraEnv?: Record<string, string>;
}): Record<string, string> {
  const allowKeys = [
    'PATH',
    'Path',
    'SYSTEMROOT',
    'SystemRoot',
    'COMSPEC',
    'ComSpec',
    'WINDIR',
    'windir',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'USERPROFILE',
    'HOME',
    'SystemDrive',
    'PATHEXT',
  ];
  const env: Record<string, string> = {
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PAPERCUP_WORKSPACE: params.workspace,
    PAPERCUP_ADAPTER_DIR: params.adapterDir,
    PAPERCUP_TOOLS_DIR: params.toolsDir,
    PAPERCUP_PYTHON: config.pythonPath,
    PAPERCUP_WIN32_PROXY_DIR: resolveWin32ProxyBinDir(),
    PAPERCUP_FONT_PATCH_SCRIPT: resolveFontPatchScriptSafe(),
    PAPERCUP_UI_LOCALIZE_MANIFEST: resolveWorkspacePaths(params.workspace).uiLocalizeManifestFile,
  };
  for (const k of allowKeys) {
    if (process.env[k]) env[k] = process.env[k]!;
  }
  if (params.extraEnv) {
    for (const [rawKey, rawVal] of Object.entries(params.extraEnv)) {
      const k = rawKey.trim();
      if (!k || !VALID_ENV_KEY_RE.test(k)) {
        throw new AdapterError(`非法的适配器环境变量名：${rawKey}`);
      }
      if (SENSITIVE_ENV_KEY_RE.test(k)) {
        throw new AdapterError(`禁止通过 extraEnv 注入敏感环境变量：${k}`);
      }
      if (PROTECTED_ADAPTER_ENV_KEYS.has(k.toUpperCase())) {
        continue;
      }
      if (typeof rawVal === 'string') {
        env[k] = rawVal;
      }
    }
  }
  return env;
}

function hasTraversalSegments(token: string): boolean {
  const parts = token.replace(/\\/g, '/').split('/');
  return parts.some((p) => p === '..');
}

function resolveCommandArgToken(
  rawToken: string,
  subs: Record<string, string>,
  adapterDir: string,
  toolsDir: string
): string {
  if (rawToken.includes('\x00')) {
    throw new AdapterError('适配器命令参数包含非法 NUL 字节');
  }
  const usedAdapterPlaceholder = rawToken.includes('{adapter_dir}');
  const usedToolsPlaceholder = rawToken.includes('{tools_dir}');
  let out = rawToken;
  for (const [k, v] of Object.entries(subs)) {
    out = out.split(k).join(v);
  }
  if (out.includes('\x00')) {
    throw new AdapterError('适配器命令展开后包含非法 NUL 字节');
  }
  if (usedAdapterPlaceholder) {
    if (hasTraversalSegments(rawToken)) {
      throw new AdapterError(`适配器命令包含越界路径：${rawToken}`);
    }
    const normOut = path.resolve(out);
    const normAdapter = realpathSafe(adapterDir);
    if (normOut !== normAdapter) {
      const rel = path.relative(normAdapter, normOut);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new AdapterError(`适配器参数越界离开 adapter_dir：${rawToken}`);
      }
      staysInside(normAdapter, rel);
      if (isSymlinkPath(normOut)) {
        throw new AdapterError(`适配器参数引用符号链接：${rawToken}`);
      }
    }
    return normOut;
  }
  if (usedToolsPlaceholder) {
    if (hasTraversalSegments(rawToken)) {
      throw new AdapterError(`适配器命令包含越界路径：${rawToken}`);
    }
    const normOut = path.resolve(out);
    const normTools = path.resolve(toolsDir);
    if (normOut !== normTools) {
      const rel = path.relative(normTools, normOut);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new AdapterError(`适配器参数越界离开 tools_dir：${rawToken}`);
      }
      if (isSymlinkPath(normOut)) {
        throw new AdapterError(`适配器参数引用符号链接：${rawToken}`);
      }
    }
    return normOut;
  }
  if (!rawToken.startsWith('{') && (rawToken.includes('/') || rawToken.includes('\\')) && hasTraversalSegments(rawToken)) {
    throw new AdapterError(`适配器命令包含路径穿越（..）：${rawToken}`);
  }
  return out;
}

export async function runAdapterCommand(params: {
  workspace: string;
  adapter: ResolvedGameAdapter;
  phase: 'extract' | 'build_patch';
  gameDir: string;
  outCorpus?: string;
  translatedJsonl?: string;
  outPatchDir?: string;
  homeDir?: string | null;
  extraEnv?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string }> {
  const ws = realpathSafe(params.workspace);
  const { adapter } = params;
  if (adapter.kind !== 'v2' || !adapter.manifest) {
    throw new AdapterError(`适配器 ${adapter.name} 不是 v2 命令适配器`);
  }
  if (isSymlinkPath(adapter.directory) || !fs.existsSync(adapter.directory) || !fs.statSync(adapter.directory).isDirectory()) {
    throw new AdapterError(`适配器目录不存在或是符号链接：${adapter.directory}`);
  }
  if (adapter.tier === 'global' || adapter.tier === 'repo') {
    const integrity = verifyAdapterDirectoryIntegrity(adapter.directory, adapter.manifest);
    if (!integrity.ok) {
      throw new AdapterError(
        `${adapter.tier} 适配器 ${adapter.name} SHA-256 完整性校验失败，拒绝执行：${integrity.errors.join('；')}`
      );
    }
  }

  const absGameDir = path.resolve(params.gameDir);
  if (isSymlinkPath(absGameDir) || !fs.existsSync(absGameDir) || !fs.statSync(absGameDir).isDirectory()) {
    throw new AdapterError(`游戏目录不存在或是符号链接：${params.gameDir}`);
  }
  const realGameDir = realpathSafe(absGameDir);
  const toolsDir = resolveToolsDir(params.homeDir);

  for (const [label, target] of [
    ['out_corpus', params.outCorpus],
    ['translated_jsonl', params.translatedJsonl],
    ['out_patch_dir', params.outPatchDir],
  ] as const) {
    if (target && isSymlinkPath(target)) {
      throw new AdapterError(`${label} 不能是符号链接：${target}`);
    }
  }

  const cmdSpec = params.phase === 'extract' ? adapter.manifest.extract : adapter.manifest.build_patch;
  if (!cmdSpec?.command?.length) {
    throw new AdapterError(`适配器 ${adapter.name} 缺少 ${params.phase}.command`);
  }

  const subs: Record<string, string> = {
    '{game_dir}': realGameDir,
    '{out_corpus}': params.outCorpus ? path.resolve(params.outCorpus) : '',
    '{translated_jsonl}': params.translatedJsonl ? path.resolve(params.translatedJsonl) : '',
    '{out_patch_dir}': params.outPatchDir ? path.resolve(params.outPatchDir) : '',
    '{adapter_dir}': adapter.directory,
    '{tools_dir}': toolsDir,
    '{python}': config.pythonPath,
  };

  const resolvedTokens = cmdSpec.command.map((tok) =>
    resolveCommandArgToken(tok, subs, adapter.directory, toolsDir)
  );
  let executable = resolvedTokens[0];
  const args = resolvedTokens.slice(1);

  const rawCmd0 = cmdSpec.command[0].trim();
  if (rawCmd0 === 'python' || rawCmd0 === 'python3' || rawCmd0 === '{python}') {
    executable = config.pythonPath;
  } else if (rawCmd0 === 'node') {
    executable = process.execPath;
  } else if (!rawCmd0.startsWith('{') && (rawCmd0.includes('/') || rawCmd0.includes('\\'))) {
    if (path.isAbsolute(rawCmd0)) {
      throw new AdapterError(`适配器命令禁止硬编码绝对可执行路径：${rawCmd0}`);
    }
    executable = staysInside(adapter.directory, rawCmd0);
    if (isSymlinkPath(executable) || !fs.existsSync(executable) || !fs.statSync(executable).isFile()) {
      throw new AdapterError(`适配器可执行文件不存在或是符号链接：${rawCmd0}`);
    }
  } else if (isSymlinkPath(executable)) {
    throw new AdapterError(`适配器可执行文件不能是符号链接：${executable}`);
  }

  for (const arg of args) {
    if ((arg.endsWith('.py') || arg.endsWith('.js') || arg.endsWith('.mjs')) && fs.existsSync(arg) && isSymlinkPath(arg)) {
      throw new AdapterError(`适配器脚本参数不能是符号链接：${arg}`);
    }
  }

  const env = buildSanitizedAdapterEnv({
    workspace: ws,
    adapterDir: adapter.directory,
    toolsDir,
    extraEnv: params.extraEnv,
  });

  try {
    const res = await execFileAsync(executable, args, {
      cwd: adapter.directory,
      env,
      timeout: params.timeoutMs ?? ADAPTER_TIMEOUT_MS,
      signal: params.signal,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      shell: false,
    });
    return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
  } catch (err) {
    const e = err as { killed?: boolean; code?: number | string; stderr?: string; stdout?: string; message?: string };
    if (e.killed) {
      throw new AdapterError(`适配器 ${adapter.name} (${params.phase}) 执行超时`);
    }
    const detail = String(e.stderr?.trim() || e.stdout?.trim() || e.message || '').slice(0, 800);
    throw new AdapterError(
      `适配器 ${adapter.name} (${params.phase}) 执行失败（退出码 ${e.code ?? 1}）${detail ? `：${detail}` : ''}`
    );
  }
}

export function parseAndValidateCorpusJsonl(corpusPath: string): AdapterCorpusRow[] {
  if (isSymlinkPath(corpusPath) || !fs.existsSync(corpusPath) || !fs.statSync(corpusPath).isFile()) {
    throw new AdapterError(`语料文件不存在或是符号链接：${corpusPath}`);
  }
  const st = fs.statSync(corpusPath);
  if (st.size <= 0 || st.size > MAX_CORPUS_BYTES) {
    throw new AdapterError(`语料文件为空或超过大小上限：${corpusPath}`);
  }
  const raw = fs.readFileSync(corpusPath, 'utf8').replace(/^\uFEFF/, '');
  const rows: AdapterCorpusRow[] = [];
  const seenIds = new Set<string>();

  raw.split(/\r?\n/).forEach((line, idx) => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new AdapterError(`extract 输出第 ${idx + 1} 行不是合法 JSON：${(err as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AdapterError(`extract 输出第 ${idx + 1} 行必须是 JSON 对象`);
    }
    const rec = parsed as Record<string, unknown>;
    const id =
      typeof rec.id === 'string'
        ? rec.id.trim()
        : typeof rec.id === 'number' && Number.isFinite(rec.id)
          ? String(rec.id)
          : '';
    if (!id) {
      throw new AdapterError(`extract 输出第 ${idx + 1} 行缺少非空 id`);
    }
    if (seenIds.has(id)) {
      throw new AdapterError(`extract 输出存在重复 id：${id}`);
    }
    seenIds.add(id);

    const source = typeof rec.source === 'string' ? rec.source : '';
    if (!source.trim()) {
      throw new AdapterError(`extract 输出第 ${idx + 1} 行 (${id}) source 为空`);
    }
    if (CONTROL_GARBAGE_RE.test(source)) {
      throw new AdapterError(`extract 输出第 ${idx + 1} 行 (${id}) source 包含 NUL 或二进制控制字符`);
    }

    const rawKind = typeof rec.kind === 'string' ? rec.kind.trim().toLowerCase() : '';
    if (!rawKind) {
      throw new AdapterError(`extract 输出第 ${idx + 1} 行 (${id}) 缺少非空 kind`);
    }

    const rawTrack = typeof rec.track === 'string' ? rec.track.trim().toLowerCase() : '';
    const track: TrackName =
      rawTrack === 'scenario' || rawTrack === 'ui'
        ? rawTrack
        : rawKind === 'say'
          ? 'scenario'
          : 'ui';

    const lineNum = rec.line;
    if (typeof lineNum !== 'number' || !Number.isInteger(lineNum) || lineNum < 1) {
      throw new AdapterError(`extract 输出第 ${idx + 1} 行 (${id}) 缺少有效的正整数 line 字段`);
    }

    const relFile = typeof rec.file === 'string' ? toPosix(rec.file.trim()) : '';
    if (
      !relFile ||
      relFile.includes('\x00') ||
      /^[A-Za-z]:/.test(relFile) ||
      relFile.startsWith('/') ||
      relFile.split('/').some((seg) => !seg || seg === '.' || seg === '..')
    ) {
      throw new AdapterError(`extract 输出第 ${idx + 1} 行 (${id}) file 路径不合法：${String(rec.file ?? '')}`);
    }

    const speaker = typeof rec.speaker === 'string' ? rec.speaker : '';
    const scene = typeof rec.scene === 'string' ? rec.scene : '';
    rows.push({
      ...rec,
      id,
      file: relFile,
      line: lineNum,
      scene,
      speaker,
      kind: rawKind,
      source,
      track,
    });
  });

  if (rows.length === 0) {
    throw new AdapterError('extract 未输出任何有效文本行');
  }
  return rows;
}

function renderJsonl(rows: readonly Record<string, unknown>[]): string {
  if (!rows.length) return '';
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

function stableJsonPretty(obj: Record<string, unknown>): string {
  const sortVal = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(sortVal);
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = sortVal((v as Record<string, unknown>)[k]);
    }
    return out;
  };
  return JSON.stringify(sortVal(obj), null, 2) + '\n';
}

function countNonEmptyJsonlRows(filePath: string): number {
  if (isSymlinkPath(filePath) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return 0;
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim()).length;
}

function defaultFallbackLocalizationProfile(): LocalizationProfile {
  return {
    narrativePov: 'third',
    playerAddress: '',
    mixedRules: '',
    sourceLang: 'ja',
    targetLang: 'zh-CN',
    maxLenRatio: 0,
    maxLenAbs: 0,
    requireGlossary: false,
    residueCheck: false,
    glossaryFile: '',
    personaFile: '',
  };
}

function defaultFallbackProjectMemory(): ProjectMemory {
  return {
    glossary: {},
    persona: {},
    lessons: [],
    personaErrors: [],
  };
}

function normInstallRelKey(rel: string): string {
  const cleaned = toPosix(rel);
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function parseSingleCorpusRecord(
  rec: Record<string, unknown>,
  lineNo: number,
  label: string
): AdapterCorpusRow {
  const id =
    typeof rec.id === 'string'
      ? rec.id.trim()
      : typeof rec.id === 'number' && Number.isFinite(rec.id)
        ? String(rec.id)
        : '';
  if (!id) {
    throw new AdapterError(`${label} 第 ${lineNo} 行缺少非空 id`);
  }

  const source = typeof rec.source === 'string' ? rec.source : '';
  if (!source.trim()) {
    throw new AdapterError(`${label} 第 ${lineNo} 行 (${id}) source 为空`);
  }
  if (CONTROL_GARBAGE_RE.test(source)) {
    throw new AdapterError(`${label} 第 ${lineNo} 行 (${id}) source 包含 NUL 或二进制控制字符`);
  }

  const rawKind = typeof rec.kind === 'string' ? rec.kind.trim().toLowerCase() : '';
  if (!rawKind) {
    throw new AdapterError(`${label} 第 ${lineNo} 行 (${id}) 缺少非空 kind`);
  }

  const rawTrack = typeof rec.track === 'string' ? rec.track.trim().toLowerCase() : '';
  const track: TrackName =
    rawTrack === 'scenario' || rawTrack === 'ui'
      ? rawTrack
      : rawKind === 'say'
        ? 'scenario'
        : 'ui';

  const lineNum = rec.line;
  if (typeof lineNum !== 'number' || !Number.isInteger(lineNum) || lineNum < 1) {
    throw new AdapterError(`${label} 第 ${lineNo} 行 (${id}) 缺少有效的正整数 line 字段`);
  }

  const relFile = typeof rec.file === 'string' ? toPosix(rec.file.trim()) : '';
  if (
    !relFile ||
    relFile.includes('\x00') ||
    /^[A-Za-z]:/.test(relFile) ||
    relFile.startsWith('/') ||
    relFile.split('/').some((seg) => !seg || seg === '.' || seg === '..')
  ) {
    throw new AdapterError(`${label} 第 ${lineNo} 行 (${id}) file 路径不合法：${String(rec.file ?? '')}`);
  }

  const speaker = typeof rec.speaker === 'string' ? rec.speaker : '';
  const scene = typeof rec.scene === 'string' ? rec.scene : '';
  const cleanedRec: Record<string, unknown> = { ...rec };
  delete cleanedRec._exclude;
  return {
    ...cleanedRec,
    id,
    file: relFile,
    line: lineNum,
    scene,
    speaker,
    kind: rawKind,
    source,
    track,
  };
}

function parseExtensionOverlayJsonl(corpusPath: string): {
  rows: AdapterCorpusRow[];
  excludedIds: Set<string>;
  explicitOverrideIds: Set<string>;
} {
  if (isSymlinkPath(corpusPath) || !fs.existsSync(corpusPath) || !fs.statSync(corpusPath).isFile()) {
    throw new AdapterError(`扩展适配器语料文件不存在或是符号链接：${corpusPath}`);
  }
  const st = fs.statSync(corpusPath);
  if (st.size > MAX_CORPUS_BYTES) {
    throw new AdapterError(`扩展适配器语料文件超过大小上限：${corpusPath}`);
  }
  if (st.size === 0) {
    return { rows: [], excludedIds: new Set<string>(), explicitOverrideIds: new Set<string>() };
  }

  const raw = fs.readFileSync(corpusPath, 'utf8').replace(/^\uFEFF/, '');
  const rows: AdapterCorpusRow[] = [];
  const excludedIds = new Set<string>();
  const explicitOverrideIds = new Set<string>();
  const seenIds = new Set<string>();

  raw.split(/\r?\n/).forEach((line, idx) => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new AdapterError(`extension extract 输出第 ${idx + 1} 行不是合法 JSON：${(err as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AdapterError(`extension extract 输出第 ${idx + 1} 行必须是 JSON 对象`);
    }
    const rec = parsed as Record<string, unknown>;
    const id =
      typeof rec.id === 'string'
        ? rec.id.trim()
        : typeof rec.id === 'number' && Number.isFinite(rec.id)
          ? String(rec.id)
          : '';
    if (!id) {
      throw new AdapterError(`extension extract 输出第 ${idx + 1} 行缺少非空 id`);
    }
    if (seenIds.has(id)) {
      throw new AdapterError(`extension extract 输出存在重复 id：${id}`);
    }
    seenIds.add(id);

    if (rec._exclude !== undefined && typeof rec._exclude !== 'boolean') {
      throw new AdapterError(`extension extract 输出第 ${idx + 1} 行 (${id}) _exclude 必须是布尔值`);
    }
    if (rec._exclude === true) {
      excludedIds.add(id);
      return;
    }
    if (rec._override !== undefined && typeof rec._override !== 'boolean') {
      throw new AdapterError(`extension extract 输出第 ${idx + 1} 行 (${id}) _override 必须是布尔值`);
    }
    if (rec._override === true) {
      explicitOverrideIds.add(id);
    }
    const cleanRec = rec._override !== undefined ? { ...rec } : rec;
    if ('_override' in cleanRec) delete cleanRec._override;

    rows.push(parseSingleCorpusRecord(cleanRec, idx + 1, 'extension extract 输出'));
  });

  return { rows, excludedIds, explicitOverrideIds };
}

function resolveBuiltinAdapterByName(
  baseName: string,
  gameDir: string,
  homeDir?: string | null
): ResolvedGameAdapter | null {
  const wanted = baseName.trim().toLowerCase();
  const realGame = realpathSafe(gameDir);

  if (
    wanted === 'rpgmaker-mv' ||
    wanted === 'rpgmaker-mz' ||
    wanted === 'rpgmaker' ||
    wanted === RPGMAKER_ARCHIVE_KIND
  ) {
    const rpgm = detectRpgMakerProject(realGame, { scanPluginClues: false });
    if (
      rpgm &&
      (wanted === 'rpgmaker' || wanted === RPGMAKER_ARCHIVE_KIND || wanted === rpgm.engine.toLowerCase())
    ) {
      return {
        kind: 'builtin',
        tier: 'builtin',
        name: rpgm.engine,
        engine: rpgm.engine,
        directory: realGame,
        verified: true,
        builtinEngine: {
          engine: rpgm.engine,
          archiveKind: RPGMAKER_ARCHIVE_KIND,
          archivePaths: [rpgm.systemJsonRel],
        },
      };
    }
    return null;
  }

  const scan = scanWorkspace(realGame, homeDir ?? null);
  const builtinHits = scan.hits.filter(
    (h) =>
      BUILTIN_ARCHIVE_KINDS.has(h.kind) &&
      (h.engine.toLowerCase() === wanted || h.kind.toLowerCase() === wanted)
  );
  if (builtinHits.length > 0) {
    const primary = builtinHits[0];
    return {
      kind: 'builtin',
      tier: 'builtin',
      name: primary.engine,
      engine: primary.engine,
      directory: realGame,
      verified: true,
      builtinEngine: {
        engine: primary.engine,
        archiveKind: primary.kind,
        archivePaths: builtinHits.map((h) => h.path),
      },
    };
  }
  return null;
}

/**
 * Resolve the base adapter declared by `adapter.manifest.extends` across
 * `workspace` / `global` / `repo` v2 tiers and `builtin` engines.
 * Enforces: no self-inheritance, no cycles, missing base rejected, max inheritance depth 2 (Base + Extension).
 */
export function resolveAdapterBase(
  workspace: string,
  adapter: ResolvedGameAdapter,
  options: {
    gameDir?: string;
    homeDir?: string | null;
    repoAdaptersDir?: string | null;
  } = {}
): ResolvedGameAdapter | null {
  if (adapter.kind !== 'v2' || !adapter.manifest?.extends) {
    return null;
  }
  const rawExtends = adapter.manifest.extends.trim();
  if (!rawExtends || rawExtends.includes('/') || rawExtends.includes('\\') || rawExtends.includes('..')) {
    throw new AdapterError(`适配器 ${adapter.name} 的 extends 配置不合法：${adapter.manifest.extends}`);
  }
  const baseName = rawExtends.toLowerCase();
  if (!isSafeSkillName(baseName)) {
    throw new AdapterError(`适配器 ${adapter.name} 的 extends 名称不合法：${rawExtends}`);
  }
  const selfName = adapter.name.trim().toLowerCase();
  if (baseName === selfName) {
    throw new AdapterError(`适配器 ${adapter.name} 不能继承自身（extends="${baseName}"）`);
  }

  const ws = realpathSafe(workspace);
  const gameDir = options.gameDir ? realpathSafe(path.resolve(ws, options.gameDir)) : ws;
  const homeDir = options.homeDir === undefined ? resolveHomeDir() : options.homeDir;

  const { adapters: v2Adapters, invalidAdapters } = inspectGameAdapters(ws, {
    homeDir,
    repoAdaptersDir: options.repoAdaptersDir,
  });

  const findV2ByNameOrEngine = (target: string, excludeName?: string): ResolvedGameAdapter | undefined => {
    const exactName = v2Adapters.find(
      (a) => a.name.toLowerCase() === target && (!excludeName || a.name.toLowerCase() !== excludeName)
    );
    if (exactName) return exactName;
    return v2Adapters.find(
      (a) => a.engine.toLowerCase() === target && (!excludeName || a.name.toLowerCase() !== excludeName)
    );
  };

  const baseV2 = findV2ByNameOrEngine(baseName, selfName);
  if (baseV2) {
    if (!baseV2.verified) {
      throw new AdapterError(
        `基础适配器 ${baseV2.name} (${baseV2.tier}) SHA-256 完整性校验失败：${(baseV2.verificationErrors || []).join('；')}`
      );
    }
    if (baseV2.manifest?.extends) {
      // Walk chain to distinguish cyclic inheritance vs depth > 2 (Base + Extension max)
      const chain: string[] = [selfName, baseV2.name.toLowerCase()];
      const visited = new Set<string>(chain);
      let nextName: string | undefined = baseV2.manifest.extends.trim().toLowerCase();
      while (nextName) {
        if (visited.has(nextName)) {
          chain.push(nextName);
          throw new AdapterError(`检测到适配器循环继承：${chain.join(' -> ')}`);
        }
        chain.push(nextName);
        visited.add(nextName);
        const hop = findV2ByNameOrEngine(nextName);
        nextName = hop?.manifest?.extends?.trim().toLowerCase();
        if (chain.length > 16) break;
      }
      throw new AdapterError(
        `适配器继承层级超过上限（最多支持 2 层：Base + Extension）：${chain.join(' -> ')}`
      );
    }
    return baseV2;
  }

  const baseBuiltin = resolveBuiltinAdapterByName(baseName, gameDir, homeDir);
  if (baseBuiltin) {
    return baseBuiltin;
  }

  const matchedInvalid = invalidAdapters.filter(
    (inv) =>
      inv.name.toLowerCase() === baseName || path.basename(inv.directory).toLowerCase() === baseName
  );
  if (matchedInvalid.length > 0) {
    throw new AdapterError(
      formatInvalidAdaptersMessage(matchedInvalid, `基础适配器 "${baseName}" 配置无效，无法加载：`)
    );
  }

  throw new AdapterError(
    `找不到基础适配器 "${baseName}"（已检索 workspace / global / repo v2 适配器及目标目录匹配的内置引擎）`
  );
}

function stageGameDirForIsolatedBaseWork(sourceDir: string, destDir: string): void {
  const realSrc = realpathSafe(sourceDir);
  fs.mkdirSync(destDir, { recursive: true });
  const walk = (cur: string, depth: number): void => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (isSymlinkPath(full)) continue;
      const low = ent.name.toLowerCase();
      if (ent.isDirectory()) {
        if (MATCH_SKIP_DIRS.has(low) || (depth === 0 && ent.name.startsWith('.'))) continue;
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        if (low.endsWith('.bak')) continue;
        const rel = path.relative(realSrc, full);
        const dst = path.join(destDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(full, dst);
      }
    }
  };
  walk(realSrc, 0);
}

function readBuildCorpusRowsFromDir(dirPath: string): AdapterCorpusRow[] {
  const paths = resolveWorkspacePaths(dirPath);
  const rows: AdapterCorpusRow[] = [];
  for (const track of TRACKS) {
    const fp = paths.buildTrackFile(track);
    if (isSymlinkPath(fp) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) continue;
    const raw = fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, '');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line) as Record<string, unknown>;
      rows.push({
        ...rec,
        id: String(rec.id || ''),
        file: String(rec.file || ''),
        line: Number(rec.line || 1),
        scene: String(rec.scene || ''),
        speaker: String(rec.speaker || ''),
        kind: String(rec.kind || 'system'),
        source: String(rec.source || ''),
        track,
      });
    }
  }
  return rows;
}

async function extractSingleBaseAdapterRows(params: {
  workspace: string;
  baseAdapter: ResolvedGameAdapter;
  gameDir: string;
  outBaseCorpusPath: string;
  homeDir?: string | null;
  oracleHomeDir?: string;
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
}): Promise<AdapterCorpusRow[]> {
  const { workspace, baseAdapter, gameDir, outBaseCorpusPath, homeDir, oracleHomeDir, extraEnv, signal } = params;

  if (baseAdapter.kind === 'v2') {
    await runAdapterCommand({
      workspace,
      adapter: baseAdapter,
      phase: 'extract',
      gameDir,
      outCorpus: outBaseCorpusPath,
      homeDir,
      extraEnv,
      signal,
    });
    return parseAndValidateCorpusJsonl(outBaseCorpusPath);
  }

  if (baseAdapter.kind === 'builtin' && baseAdapter.builtinEngine?.archiveKind === RPGMAKER_ARCHIVE_KIND) {
    const extracted = extractRpgMakerCorpus(gameDir);
    const rows: AdapterCorpusRow[] = extracted.rows.map((r) => ({
      ...r,
      track: r.track === 'scenario' || r.track === 'ui' ? r.track : r.kind === 'say' ? 'scenario' : 'ui',
    }));
    atomicWriteFile(outBaseCorpusPath, renderJsonl(rows));
    return rows;
  }

  // Other builtin archive engines (xp3/rpa/nsa/pe-zip/rgss): run in isolated temp work dir so gameDir is never mutated
  const baseWorkDir = path.join(path.dirname(outBaseCorpusPath), 'base_extract_work');
  stageGameDirForIsolatedBaseWork(gameDir, baseWorkDir);
  const effectiveHome = oracleHomeDir ?? homeDir;
  await unpackVnArchives(baseWorkDir, { engine: baseAdapter.engine, homeDir: effectiveHome }, signal);
  await classifyVnScripts(baseWorkDir, {
    engine: baseAdapter.engine,
    homeDir: effectiveHome,
    extraEnv,
  });
  const rows = readBuildCorpusRowsFromDir(baseWorkDir);
  atomicWriteFile(outBaseCorpusPath, renderJsonl(rows));
  return rows;
}

export interface ComposedExtractRowsResult {
  baseAdapter: ResolvedGameAdapter;
  baseRows: AdapterCorpusRow[];
  mergedRows: AdapterCorpusRow[];
  owners: Record<string, AdapterRowOwner>;
  excludedCount: number;
}

/**
 * Execute composed extraction for an adapter declaring `extends`:
 *   1) Run Base extract into isolated temp `base_corpus.jsonl`
 *   2) Run Extension extract with `PAPERCUP_BASE_CORPUS` (preserving `PAPERCUP_EXTRACT_MODE` / extraEnv)
 *   3) Deterministically merge `Base + Extension overrides/additions - _exclude` and compute per-ID ownership
 */
export async function extractComposedCorpusRows(params: {
  workspace: string;
  adapterSearchWorkspace?: string;
  adapter: ResolvedGameAdapter;
  gameDir: string;
  homeDir?: string | null;
  repoAdaptersDir?: string | null;
  oracleHomeDir?: string;
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
}): Promise<ComposedExtractRowsResult> {
  const searchWs = realpathSafe(params.adapterSearchWorkspace ?? params.workspace);
  const baseAdapter = resolveAdapterBase(searchWs, params.adapter, {
    gameDir: params.gameDir,
    homeDir: params.homeDir,
    repoAdaptersDir: params.repoAdaptersDir,
  });
  if (!baseAdapter) {
    throw new AdapterError(`适配器 ${params.adapter.name} 未声明 extends`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-adapter-compose-ext-'));
  const baseCorpusPath = path.join(tmpDir, 'base_corpus.jsonl');
  const extCorpusPath = path.join(tmpDir, 'ext_corpus.jsonl');

  try {
    const baseRows = await extractSingleBaseAdapterRows({
      workspace: params.workspace,
      baseAdapter,
      gameDir: params.gameDir,
      outBaseCorpusPath: baseCorpusPath,
      homeDir: params.homeDir,
      oracleHomeDir: params.oracleHomeDir,
      extraEnv: params.extraEnv,
      signal: params.signal,
    });

    await runAdapterCommand({
      workspace: params.workspace,
      adapter: params.adapter,
      phase: 'extract',
      gameDir: params.gameDir,
      outCorpus: extCorpusPath,
      homeDir: params.homeDir,
      extraEnv: {
        ...(params.extraEnv ?? {}),
        PAPERCUP_BASE_CORPUS: baseCorpusPath,
      },
      signal: params.signal,
    });

    const { rows: extRows, excludedIds, explicitOverrideIds } = parseExtensionOverlayJsonl(extCorpusPath);
    const baseById = new Map(baseRows.map((r) => [r.id, r]));
    const extOverrideById = new Map<string, AdapterCorpusRow>();
    const extAdditions: AdapterCorpusRow[] = [];

    const isUnchangedBaseEcho = (bRow: AdapterCorpusRow, eRow: AdapterCorpusRow): boolean =>
      bRow.file === eRow.file &&
      bRow.line === eRow.line &&
      bRow.kind === eRow.kind &&
      bRow.source === eRow.source &&
      String(bRow.speaker ?? '') === String(eRow.speaker ?? '') &&
      bRow.track === eRow.track;

    for (const extRow of extRows) {
      const bRow = baseById.get(extRow.id);
      if (bRow) {
        if (explicitOverrideIds.has(extRow.id) || !isUnchangedBaseEcho(bRow, extRow)) {
          extOverrideById.set(extRow.id, extRow);
        }
      } else {
        extAdditions.push(extRow);
      }
    }

    const mergedRows: AdapterCorpusRow[] = [];
    const owners: Record<string, AdapterRowOwner> = {};
    let excludedCount = 0;

    for (const bRow of baseRows) {
      if (excludedIds.has(bRow.id)) {
        excludedCount += 1;
        continue;
      }
      const overrideRow = extOverrideById.get(bRow.id);
      if (overrideRow) {
        mergedRows.push(overrideRow);
        owners[bRow.id] = 'extension';
      } else {
        mergedRows.push(bRow);
        owners[bRow.id] = 'base';
      }
    }
    for (const addRow of extAdditions) {
      mergedRows.push(addRow);
      owners[addRow.id] = 'extension';
    }

    if (mergedRows.length === 0) {
      throw new AdapterError('组合适配器 extract 合并后未输出任何有效文本行');
    }

    return {
      baseAdapter,
      baseRows,
      mergedRows,
      owners,
      excludedCount,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function readAdapterOwnersManifest(workspace: string): AdapterOwnersManifest | null {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const ownersPath = path.join(wsPaths.buildDir, ADAPTER_OWNERS_FILENAME);
  if (isSymlinkPath(ownersPath) || !fs.existsSync(ownersPath)) return null;
  try {
    const st = fs.statSync(ownersPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CORPUS_BYTES) return null;
    const raw = JSON.parse(fs.readFileSync(ownersPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (
      !raw ||
      typeof raw !== 'object' ||
      raw.schema !== 1 ||
      typeof raw.adapter !== 'string' ||
      typeof raw.base !== 'string' ||
      !raw.owners ||
      typeof raw.owners !== 'object' ||
      Array.isArray(raw.owners)
    ) {
      return null;
    }
    const owners: Record<string, AdapterRowOwner> = {};
    for (const [k, v] of Object.entries(raw.owners as Record<string, unknown>)) {
      if (v === 'base' || v === 'extension') {
        owners[k] = v;
      }
    }
    return {
      schema: 1,
      adapter: raw.adapter,
      base: raw.base,
      owners,
    };
  } catch {
    return null;
  }
}

export async function runComposedAdapterBuildPatch(params: {
  workspace: string;
  adapterSearchWorkspace?: string;
  adapter: ResolvedGameAdapter;
  gameDir: string;
  trackRows: ReadonlyArray<Record<string, unknown>>;
  outPatchDir: string;
  homeDir?: string | null;
  repoAdaptersDir?: string | null;
  oracleHomeDir?: string;
  explicitOwners?: Readonly<Record<string, AdapterRowOwner>>;
  profileForBase?: LocalizationProfile | null;
  memoryForBase?: ProjectMemory | null;
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
}): Promise<{ baseAdapter: ResolvedGameAdapter; baseRowCount: number; extensionRowCount: number }> {
  const ws = realpathSafe(params.workspace);
  const searchWs = realpathSafe(params.adapterSearchWorkspace ?? ws);
  const baseAdapter = resolveAdapterBase(searchWs, params.adapter, {
    gameDir: params.gameDir,
    homeDir: params.homeDir,
    repoAdaptersDir: params.repoAdaptersDir,
  });
  if (!baseAdapter) {
    throw new AdapterError(`适配器 ${params.adapter.name} 未声明 extends`);
  }

  let owners: Record<string, AdapterRowOwner> | null = null;
  if (params.explicitOwners) {
    owners = { ...params.explicitOwners };
  } else {
    const persisted = readAdapterOwnersManifest(ws);
    if (
      persisted &&
      persisted.adapter.toLowerCase() === params.adapter.name.toLowerCase() &&
      persisted.base.toLowerCase() === baseAdapter.name.toLowerCase()
    ) {
      owners = persisted.owners;
    }
  }
  if (!owners) {
    const extracted = await extractComposedCorpusRows({
      workspace: ws,
      adapterSearchWorkspace: searchWs,
      adapter: params.adapter,
      gameDir: params.gameDir,
      homeDir: params.homeDir,
      repoAdaptersDir: params.repoAdaptersDir,
      oracleHomeDir: params.oracleHomeDir,
      extraEnv: { PAPERCUP_EXTRACT_MODE: 'source' },
      signal: params.signal,
    });
    owners = extracted.owners;
  }

  const baseRows: Array<Record<string, unknown>> = [];
  const extRows: Array<Record<string, unknown>> = [];
  for (const row of params.trackRows) {
    const id = String(row.id ?? '').trim();
    if (owners[id] === 'base') {
      baseRows.push(row);
    } else {
      extRows.push(row);
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-adapter-compose-patch-'));
  const basePatchDir = path.join(tmpDir, 'base_patch');
  const extPatchDir = path.join(tmpDir, 'ext_patch');

  try {
    let baseValidated: ReturnType<typeof validatePatchManifestBundle> | null = null;
    if (baseRows.length > 0) {
      fs.mkdirSync(basePatchDir, { recursive: true });
      if (baseAdapter.kind === 'v2') {
        const baseTranslatedPath = path.join(tmpDir, 'base_translated.jsonl');
        atomicWriteFile(baseTranslatedPath, renderJsonl(baseRows));
        await runAdapterCommand({
          workspace: ws,
          adapter: baseAdapter,
          phase: 'build_patch',
          gameDir: params.gameDir,
          translatedJsonl: baseTranslatedPath,
          outPatchDir: basePatchDir,
          homeDir: params.homeDir,
          extraEnv: params.extraEnv,
          signal: params.signal,
        });
      } else if (
        baseAdapter.kind === 'builtin' &&
        baseAdapter.builtinEngine?.archiveKind === RPGMAKER_ARCHIVE_KIND
      ) {
        const effectiveProfile = params.profileForBase ?? defaultFallbackLocalizationProfile();
        const effectiveMemory = params.memoryForBase ?? defaultFallbackProjectMemory();
        const overrideRows: RpgMakerOverrideRow[] = baseRows.map((r) => {
          const rawTarget = String(r.target ?? '');
          const escapedTarget = rawTarget.replace(/\r\n/g, '\\n').replace(/\r|\n/g, '\\n');
          const track: TrackName = r.track === 'ui' ? 'ui' : 'scenario';
          return {
            id: String(r.id ?? ''),
            file: String(r.file ?? ''),
            source: String(r.source ?? ''),
            target: escapedTarget,
            kind: typeof r.kind === 'string' ? r.kind : undefined,
            track,
          };
        });
        buildRpgMakerPatchBundle(ws, effectiveProfile, effectiveMemory, {
          gameDir: params.gameDir,
          dest: basePatchDir,
          force: true,
          overrideRows,
          skipLastPatchMeta: true,
        });
      } else {
        // Other builtin archive engines: build isolated patch in temp stage
        const baseWorkDir = path.join(tmpDir, 'base_patch_work');
        stageGameDirForIsolatedBaseWork(params.gameDir, baseWorkDir);
        const effectiveHome = params.oracleHomeDir ?? params.homeDir;
        await unpackVnArchives(baseWorkDir, { engine: baseAdapter.engine, homeDir: effectiveHome }, params.signal);
        await classifyVnScripts(baseWorkDir, {
          engine: baseAdapter.engine,
          homeDir: effectiveHome,
          extraEnv: { PAPERCUP_EXTRACT_MODE: 'source' },
        });
        const workPaths = resolveWorkspacePaths(baseWorkDir);
        const allBaseRows = readBuildCorpusRowsFromDir(baseWorkDir);
        const byId = new Map(baseRows.map((r) => [String(r.id ?? ''), r]));
        fs.mkdirSync(workPaths.resultsDir, { recursive: true });
        for (const tr of TRACKS) {
          const trRows = allBaseRows.filter((r) => r.track === tr);
          if (!trRows.length) continue;
          const outTrRows = trRows.map((r) => byId.get(r.id) ?? { ...r, target: r.source, ok: true });
          atomicWriteFile(workPaths.resultsTrackFile(tr), renderJsonl(outTrRows));
        }
        const effectiveProfile = params.profileForBase ?? defaultFallbackLocalizationProfile();
        atomicWriteFile(
          workPaths.papercupTomlFile,
          [
            '[vn.localization]',
            `narrative_pov = ${JSON.stringify(effectiveProfile.narrativePov)}`,
            `source_lang = ${JSON.stringify(effectiveProfile.sourceLang)}`,
            `target_lang = ${JSON.stringify(effectiveProfile.targetLang)}`,
            'max_len_ratio = 0',
            'max_len_abs = 0',
            'require_glossary = false',
            'residue_check = false',
            '',
          ].join('\n')
        );
        await writebackVnCopy(
          baseWorkDir,
          { dest: basePatchDir, force: true, homeDir: effectiveHome },
          params.signal
        );
      }
      baseValidated = validatePatchManifestBundle(basePatchDir);
    }

    let extValidated: ReturnType<typeof validatePatchManifestBundle> | null = null;
    if (extRows.length > 0 || baseRows.length === 0) {
      fs.mkdirSync(extPatchDir, { recursive: true });
      const extTranslatedPath = path.join(tmpDir, 'ext_translated.jsonl');
      atomicWriteFile(extTranslatedPath, renderJsonl(extRows));
      const extEnv: Record<string, string> = {
        ...(params.extraEnv ?? {}),
        ...(baseValidated ? { PAPERCUP_BASE_PATCH_DIR: basePatchDir } : {}),
      };
      await runAdapterCommand({
        workspace: ws,
        adapter: params.adapter,
        phase: 'build_patch',
        gameDir: params.gameDir,
        translatedJsonl: extTranslatedPath,
        outPatchDir: extPatchDir,
        homeDir: params.homeDir,
        extraEnv: Object.keys(extEnv).length > 0 ? extEnv : undefined,
        signal: params.signal,
      });
      extValidated = validatePatchManifestBundle(extPatchDir);
    }

    // Deterministically merge Base + Extension artifacts (Extension overrides Base on identical normalized install_rel)
    interface StagedArtifact {
      sourceDir: string;
      entry: PatchArtifactEntry;
    }
    const mergedByInstallKey = new Map<string, StagedArtifact>();
    const orderedKeys: string[] = [];

    const addLayer = (layerDir: string, layerArtifacts: readonly PatchArtifactEntry[]) => {
      for (const entry of layerArtifacts) {
        const key = normInstallRelKey(entry.install_rel);
        if (!mergedByInstallKey.has(key)) {
          orderedKeys.push(key);
        }
        mergedByInstallKey.set(key, { sourceDir: layerDir, entry });
      }
    };
    if (baseValidated && extValidated) {
      // Detect base vs extension nested-root install_rel prefix mismatch early
      const basePrefixes = new Set<string>();
      for (const ba of baseValidated.artifacts) {
        if (ba.action !== 'replace') continue;
        const parts = ba.install_rel.replace(/\\/g, '/').split('/').filter(Boolean);
        for (let i = 1; i < parts.length; i++) {
          basePrefixes.add(parts.slice(0, i).join('/'));
        }
      }
      if (basePrefixes.size > 0) {
        for (const ea of extValidated.artifacts) {
          if (ea.action !== 'replace') continue;
          const eRel = ea.install_rel.replace(/\\/g, '/').replace(/^\/+/, '');
          const atGameDir = path.join(params.gameDir, ...eRel.split('/'));
          if (fs.existsSync(atGameDir)) continue;
          for (const pref of basePrefixes) {
            const prefixed = `${pref}/${eRel}`;
            const cand = path.join(params.gameDir, ...prefixed.split('/'));
            if (!isSymlinkPath(cand) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              throw new AdapterError(
                `组合适配器前后层 install_rel 前缀不一致：扩展层产物「${eRel}」缺少基座使用的嵌套目录前缀，实际原文件位于「${prefixed}」；请修正扩展适配器输出的 install_rel 前缀与基座保持一致。`
              );
            }
          }
        }
      }
    }
    if (baseValidated) addLayer(basePatchDir, baseValidated.artifacts);
    if (extValidated) addLayer(extPatchDir, extValidated.artifacts);

    if (orderedKeys.length === 0) {
      throw new AdapterError('组合适配器未产生任何补丁产物');
    }

    fs.mkdirSync(params.outPatchDir, { recursive: true });
    const finalArtifacts: PatchArtifactEntry[] = [];
    for (const key of orderedKeys) {
      const item = mergedByInstallKey.get(key)!;
      const srcAbs = staysInside(item.sourceDir, item.entry.patch_rel);
      const canonicalPatchRel = item.entry.patch_rel.startsWith('files/')
        ? item.entry.patch_rel
        : `files/${item.entry.install_rel}`;
      const dstAbs = staysInside(params.outPatchDir, canonicalPatchRel);
      const buf = fs.readFileSync(srcAbs);
      atomicWriteFile(dstAbs, buf);
      finalArtifacts.push({
        ...item.entry,
        patch_rel: canonicalPatchRel,
        sha256: sha256Hex(buf),
        bytes: buf.length,
      });
    }

    // Preserve custom installer scripts from extension patch dir when custom_installer === true
    if (params.adapter.manifest?.custom_installer === true && extValidated) {
      for (const batName of ['install_patch.bat', 'uninstall_patch.bat']) {
        const srcBat = path.join(extPatchDir, batName);
        if (!isSymlinkPath(srcBat) && fs.existsSync(srcBat) && fs.statSync(srcBat).isFile()) {
          atomicWriteFile(path.join(params.outPatchDir, batName), fs.readFileSync(srcBat));
        }
      }
    }

    const baseManifestMeta = baseValidated?.manifest ?? {};
    const extManifestMeta = extValidated?.manifest ?? {};
    const unionStringLists = (a: unknown, b: unknown): string[] | undefined => {
      const merged = new Set<string>();
      for (const list of [a, b]) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (typeof item === 'string' && item.trim()) merged.add(item.trim());
        }
      }
      return merged.size > 0 ? Array.from(merged).sort() : undefined;
    };
    const mergedUiConsumed = unionStringLists(baseManifestMeta.ui_localize_consumed, extManifestMeta.ui_localize_consumed);
    const mergedUiRels = unionStringLists(baseManifestMeta.merged_ui_install_rels, extManifestMeta.merged_ui_install_rels);
    const mergedFontsConsumed = unionStringLists(baseManifestMeta.fonts_consumed, extManifestMeta.fonts_consumed);
    const mergedManifest: Record<string, unknown> = {
      ...baseManifestMeta,
      ...extManifestMeta,
      ...(baseManifestMeta.ui_localize_handled === true || extManifestMeta.ui_localize_handled === true
        ? { ui_localize_handled: true }
        : {}),
      ...(mergedUiConsumed ? { ui_localize_consumed: mergedUiConsumed } : {}),
      ...(mergedUiRels ? { merged_ui_install_rels: mergedUiRels } : {}),
      ...(baseManifestMeta.fonts_handled === true || extManifestMeta.fonts_handled === true
        ? { fonts_handled: true }
        : {}),
      ...(mergedFontsConsumed ? { fonts_consumed: mergedFontsConsumed } : {}),
      schema: 1,
      format: 'papercup-delta-patch',
      engine: params.adapter.engine,
      created_at:
        (typeof extManifestMeta.created_at === 'string' && extManifestMeta.created_at.trim()
          ? extManifestMeta.created_at
          : typeof baseManifestMeta.created_at === 'string' && baseManifestMeta.created_at.trim()
            ? baseManifestMeta.created_at
            : new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')),
      artifacts: finalArtifacts,
    };
    atomicWriteFile(
      path.join(params.outPatchDir, 'patch_manifest.json'),
      JSON.stringify(mergedManifest, null, 2) + '\n'
    );

    return {
      baseAdapter,
      baseRowCount: baseRows.length,
      extensionRowCount: extRows.length,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function runAdapterExtractToWorkspace(
  workspace: string,
  adapter: ResolvedGameAdapter,
  options: {
    gameDir?: string;
    homeDir?: string | null;
    repoAdaptersDir?: string | null;
    extraEnv?: Record<string, string>;
    signal?: AbortSignal;
  } = {}
): Promise<AdapterExtractResult> {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const ownersPath = path.join(wsPaths.buildDir, ADAPTER_OWNERS_FILENAME);
  const removeStaleOwners = () => {
    if (!isSymlinkPath(ownersPath) && fs.existsSync(ownersPath)) {
      try {
        if (fs.statSync(ownersPath).isFile()) fs.rmSync(ownersPath, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  };
  const effectiveExtraEnv: Record<string, string> = {
    PAPERCUP_EXTRACT_MODE: 'source',
    ...(options.extraEnv ?? {}),
  };

  if (adapter.kind === 'legacy_skill' || adapter.kind === 'builtin') {
    removeStaleOwners();
    if (adapter.kind === 'builtin' && adapter.builtinEngine?.archiveKind === RPGMAKER_ARCHIVE_KIND) {
      const extracted = extractRpgMakerToWorkspace(ws, { gameDir: options.gameDir });
      return {
        adapter,
        engine: extracted.engine,
        scenarioCount: extracted.scenarioRows.length,
        uiCount: extracted.uiRows.length,
        totalCount: extracted.rows.length,
        files: extracted.files,
        digest: extracted.digest,
        scenarioPath: extracted.scenarioPath,
        uiPath: extracted.uiPath,
        manifestPath: extracted.manifestPath,
      };
    }
    const needsUnpack =
      adapter.kind === 'builtin' || adapter.legacySkill?.pipeline === 'skill';
    if (needsUnpack) {
      await unpackVnArchives(ws, { engine: adapter.engine, homeDir: options.homeDir }, options.signal);
    }
    await classifyVnScripts(ws, {
      engine: adapter.engine,
      homeDir: options.homeDir,
      extraEnv: effectiveExtraEnv,
    });
    const scenPath = wsPaths.buildTrackFile('scenario');
    const uiPath = wsPaths.buildTrackFile('ui');
    const manifest = readManifest(ws) ?? {};
    const scenarioCount = countNonEmptyJsonlRows(scenPath);
    const uiCount = countNonEmptyJsonlRows(uiPath);
    return {
      adapter,
      engine: String(manifest.engine || adapter.engine),
      scenarioCount,
      uiCount,
      totalCount: scenarioCount + uiCount,
      files: Array.isArray(manifest.files) ? manifest.files.map(String) : [],
      digest: String(manifest.digest || ''),
      scenarioPath: scenPath,
      uiPath,
      manifestPath: wsPaths.textManifestFile,
    };
  }

  const gameDir = options.gameDir ? path.resolve(ws, options.gameDir) : ws;
  let rows: AdapterCorpusRow[];
  let ownersManifest: AdapterOwnersManifest | null = null;

  if (adapter.manifest?.extends) {
    const composed = await extractComposedCorpusRows({
      workspace: ws,
      adapter,
      gameDir,
      homeDir: options.homeDir,
      repoAdaptersDir: options.repoAdaptersDir,
      extraEnv: effectiveExtraEnv,
      signal: options.signal,
    });
    rows = composed.mergedRows;
    ownersManifest = {
      schema: 1,
      adapter: adapter.name,
      base: composed.baseAdapter.name,
      owners: composed.owners,
    };
  } else {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-adapter-extract-'));
    const corpusPath = path.join(tmpDir, 'corpus.jsonl');
    try {
      await runAdapterCommand({
        workspace: ws,
        adapter,
        phase: 'extract',
        gameDir,
        outCorpus: corpusPath,
        homeDir: options.homeDir,
        extraEnv: effectiveExtraEnv,
        signal: options.signal,
      });
      rows = parseAndValidateCorpusJsonl(corpusPath);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const scenarioRows = rows.filter((r) => r.track === 'scenario');
  const uiRows = rows.filter((r) => r.track === 'ui');

  const scenarioText = renderJsonl(scenarioRows);
  const uiText = renderJsonl(uiRows);
  const scenarioPath = wsPaths.buildTrackFile('scenario');
  const uiPath = wsPaths.buildTrackFile('ui');
  const manifestPath = wsPaths.textManifestFile;

  atomicWriteFile(scenarioPath, scenarioText);
  atomicWriteFile(uiPath, uiText);
  if (ownersManifest) {
    atomicWriteFile(ownersPath, JSON.stringify(ownersManifest, null, 2) + '\n');
  } else {
    removeStaleOwners();
  }

  const payload = Buffer.concat([
    Buffer.from(scenarioText, 'utf8'),
    Buffer.from('\n', 'utf8'),
    Buffer.from(uiText, 'utf8'),
  ]);
  const digest = sha256Hex(payload);
  const files = Array.from(new Set(rows.map((r) => r.file))).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );

  const manifestPayload: Record<string, unknown> = {
    classifier: CLASSIFIER_VERSION,
    digest,
    engine: adapter.engine,
    files,
    profile: adapter.name,
    scenario: scenarioRows.length,
    ui: uiRows.length,
    warnings: [],
  };
  atomicWriteFile(manifestPath, stableJsonPretty(manifestPayload));

  return {
    adapter,
    engine: adapter.engine,
    scenarioCount: scenarioRows.length,
    uiCount: uiRows.length,
    totalCount: rows.length,
    files,
    digest,
    scenarioPath,
    uiPath,
    manifestPath,
  };
}

export function validatePatchManifestBundle(patchDir: string): {
  manifestPath: string;
  manifest: Record<string, unknown>;
  artifacts: PatchArtifactEntry[];
} {
  const absPatchDir = path.resolve(patchDir);
  if (isSymlinkPath(absPatchDir) || !fs.existsSync(absPatchDir) || !fs.statSync(absPatchDir).isDirectory()) {
    throw new AdapterError(`补丁输出目录不存在或是符号链接：${patchDir}`);
  }
  const manifestPath = path.join(absPatchDir, 'patch_manifest.json');
  if (isSymlinkPath(manifestPath) || !fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
    throw new AdapterError(`补丁目录缺少 patch_manifest.json：${absPatchDir}`);
  }
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
  } catch (err) {
    throw new AdapterError(`patch_manifest.json 不是合法 JSON：${(err as Error).message}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || !Array.isArray(manifest.artifacts)) {
    throw new AdapterError('patch_manifest.json 缺少有效的 artifacts 数组');
  }
  if (
    manifest.format === undefined ||
    manifest.format === null ||
    (typeof manifest.format === 'string' && manifest.format.trim() === '')
  ) {
    manifest.format = 'papercup-delta-patch';
  } else if (typeof manifest.format !== 'string' || manifest.format !== 'papercup-delta-patch') {
    throw new AdapterError(
      `patch_manifest.json format 无效（期望 "papercup-delta-patch"，实际 ${JSON.stringify(manifest.format)}）`
    );
  }
  if (manifest.artifacts.length === 0) {
    throw new AdapterError('patch_manifest.json artifacts 为空，拒绝空补丁');
  }

  const artifacts: PatchArtifactEntry[] = [];
  for (const rawArt of manifest.artifacts) {
    if (!rawArt || typeof rawArt !== 'object' || Array.isArray(rawArt)) {
      throw new AdapterError('patch_manifest.json 包含无效的 artifact 项');
    }
    const art = rawArt as Record<string, unknown>;
    const patchRel = typeof art.patch_rel === 'string' ? toPosix(art.patch_rel) : '';
    const installRel = typeof art.install_rel === 'string' ? toPosix(art.install_rel) : '';
    if (!patchRel || !installRel) {
      throw new AdapterError('patch_manifest.json artifact 缺少 patch_rel 或 install_rel');
    }
    const srcAbs = staysInside(absPatchDir, patchRel);
    staysInside('.', installRel);
    if (isSymlinkPath(srcAbs) || !fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isFile()) {
      throw new AdapterError(`patch_manifest.json 引用的产物文件不存在或是符号链接：${patchRel}`);
    }
    const buf = fs.readFileSync(srcAbs);
    const expectedBytes =
      typeof art.bytes === 'number'
        ? art.bytes
        : typeof art.size_bytes === 'number'
          ? art.size_bytes
          : undefined;
    if (expectedBytes !== undefined && expectedBytes !== buf.length) {
      throw new AdapterError(`产物文件大小与清单不符（${patchRel}：期望 ${expectedBytes}，实际 ${buf.length}）`);
    }
    if (typeof art.sha256 === 'string' && art.sha256.trim()) {
      const actualSha = sha256Hex(buf);
      if (actualSha !== art.sha256.trim().toLowerCase()) {
        throw new AdapterError(`产物文件 SHA-256 与清单不符（${patchRel}）`);
      }
    }
    artifacts.push({
      kind: (typeof art.kind === 'string' ? art.kind : 'replace_file') as PatchArtifactEntry['kind'],
      patch_rel: patchRel,
      install_rel: installRel,
      action: art.action === 'add' ? 'add' : 'replace',
      sha256: typeof art.sha256 === 'string' && art.sha256.trim() ? art.sha256.trim().toLowerCase() : sha256Hex(buf),
      bytes: expectedBytes ?? buf.length,
      ...(typeof art.source_archive === 'string' ? { source_archive: art.source_archive } : {}),
      ...(typeof art.changed_files === 'number' ? { changed_files: art.changed_files } : {}),
    });
  }

  return { manifestPath, manifest, artifacts };
}

function resolveWorkspaceTranslatedJsonl(ws: string, rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.includes('\x00')) {
    throw new AdapterError(`translatedJsonl 路径不合法：${rawInput}`);
  }
  const lexicalTarget = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(ws, trimmed);
  const lexicalRel = path.relative(ws, lexicalTarget);
  if (!lexicalRel || lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
    throw new AdapterError(`translatedJsonl 必须位于工作区内且不得越界：${rawInput}`);
  }
  let cur = ws;
  for (const seg of lexicalRel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    if (isSymlinkPath(cur)) {
      throw new AdapterError(`translatedJsonl 不能包含符号链接：${rawInput}`);
    }
  }
  let resolved: string;
  try {
    resolved = staysInside(ws, lexicalRel);
  } catch {
    throw new AdapterError(`translatedJsonl 必须位于工作区内且不得越界：${rawInput}`);
  }
  if (isSymlinkPath(resolved) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new AdapterError(`translatedJsonl 文件不存在或是符号链接：${rawInput}`);
  }
  const st = fs.statSync(resolved);
  if (st.size <= 0 || st.size > MAX_CORPUS_BYTES) {
    throw new AdapterError(`translatedJsonl 文件为空或超过大小上限：${rawInput}`);
  }
  return resolved;
}

function readCustomPartialTranslatedJsonl(filePath: string): Array<Record<string, unknown>> {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const rows: Array<Record<string, unknown>> = [];
  raw.split(/\r?\n/).forEach((line, idx) => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new AdapterError(`translatedJsonl 第 ${idx + 1} 行不是合法 JSON：${(err as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AdapterError(`translatedJsonl 第 ${idx + 1} 行必须是 JSON 对象`);
    }
    rows.push(parsed as Record<string, unknown>);
  });
  return rows;
}

function expandEncryptedUiDedupeArtifacts(
  existingArtifacts: readonly PatchArtifactEntry[]
): PatchArtifactEntry[] {
  let extras: PatchArtifactEntry[] | null = null;
  for (const art of existingArtifacts) {
    const clean = toPosix(art.install_rel);
    if (!/\.(?:rpgmvp|png_)$/i.test(clean)) continue;
    const pngRel = clean.replace(/\.(?:rpgmvp|png_)$/i, '.png');
    const aliases = new Set<string>([pngRel]);
    const imgMatch = /(?:^|\/)(img\/.+)$/i.exec(pngRel);
    if (imgMatch && imgMatch[1]) {
      aliases.add(imgMatch[1]);
      const withoutImg = imgMatch[1].replace(/^img\//i, '');
      if (withoutImg) aliases.add(withoutImg);
    }
    if (!extras) extras = [...existingArtifacts];
    for (const alias of aliases) {
      extras.push({ ...art, install_rel: alias });
    }
  }
  return extras ?? (existingArtifacts as PatchArtifactEntry[]);
}

function hasWorkspaceStagedPatchAssets(
  workspace: string,
  options: { includeSubsetFonts?: boolean } = {}
): boolean {
  try {
    if (hasPopulatedUiLocalizeManifest(workspace).ready) return true;
  } catch {
    // ignore unreadable ui manifest
  }
  try {
    const fontManifest = loadPatchedFontManifest(workspace);
    for (const entry of fontManifest.entries) {
      if (!options.includeSubsetFonts && entry.mode === 'subset') continue;
      if (resolvePatchedFontFile(workspace, entry)) return true;
    }
  } catch {
    // ignore unreadable font manifest
  }
  return false;
}

function hasLeadingRelPrefix(rel: string, prefix: string): boolean {
  if (!prefix) return false;
  const cleanRel = toPosix(rel);
  const cleanPref = toPosix(prefix).replace(/\/+$/g, '');
  if (!cleanPref) return false;
  const r = process.platform === 'win32' ? cleanRel.toLowerCase() : cleanRel;
  const p = process.platform === 'win32' ? cleanPref.toLowerCase() : cleanPref;
  return r === p || r.startsWith(`${p}/`);
}

function prependRelPrefixIfMissing(rel: string, prefix: string): string {
  const cleanRel = toPosix(rel);
  const cleanPref = toPosix(prefix).replace(/\/+$/g, '');
  if (!cleanPref || hasLeadingRelPrefix(cleanRel, cleanPref)) return cleanRel;
  return `${cleanPref}/${cleanRel}`;
}

/**
 * Shared helper for prefixing workspace-root-relative `manifest.hook.target_exe` and
 * `manifest.hook.config_file` when an adapter ran against a subdirectory `gameDir` (`sourceGameRel`).
 */
export function prefixManifestHookPathsForGameRel(
  manifest: Record<string, unknown>,
  sourceGameRel: string,
  workspace: string,
  gameDir: string
): void {
  const cleanPref = toPosix(sourceGameRel).replace(/\/+$/g, '');
  if (!cleanPref) return;
  const hookObj = manifest.hook;
  if (!hookObj || typeof hookObj !== 'object' || Array.isArray(hookObj)) return;
  const hookRec = hookObj as Record<string, unknown>;

  if (typeof hookRec.target_exe === 'string' && hookRec.target_exe.trim()) {
    const rawExe = toPosix(hookRec.target_exe.trim());
    if (
      !hasLeadingRelPrefix(rawExe, cleanPref) &&
      !fs.existsSync(path.join(workspace, ...rawExe.split('/'))) &&
      fs.existsSync(path.join(gameDir, ...rawExe.split('/')))
    ) {
      hookRec.target_exe = prependRelPrefixIfMissing(rawExe, cleanPref);
    }
  }

  if (typeof hookRec.config_file === 'string' && hookRec.config_file.trim()) {
    const rawCfg = toPosix(hookRec.config_file.trim());
    if (!hasLeadingRelPrefix(rawCfg, cleanPref)) {
      const existsAtWsRoot = fs.existsSync(path.join(workspace, ...rawCfg.split('/')));
      const existsInGameDir = fs.existsSync(path.join(gameDir, ...rawCfg.split('/')));
      if (!existsAtWsRoot || existsInGameDir) {
        hookRec.config_file = prependRelPrefixIfMissing(rawCfg, cleanPref);
      }
    }
  }
}

function collectManifestConsumedUiRels(manifest: Record<string, unknown> | null | undefined): string[] {
  if (!manifest || typeof manifest !== 'object') return [];
  const out = new Set<string>();
  for (const field of ['ui_localize_consumed', 'merged_ui_install_rels'] as const) {
    const raw = manifest[field];
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) {
        out.add(toPosix(item.trim()));
      }
    }
  }
  return Array.from(out);
}

/**
 * Shared post-`build_patch` font + UI asset auto-merge pipeline used identically by both
 * `runAdapterBuildPatchForWorkspace` (`adapter.ts`) and `verifyAdapterStatic` (`oracles.ts`).
 *
 * Honors adapter opt-out / consumed contracts (`ui_localize_handled`, `ui_localize_consumed`,
 * `merged_ui_install_rels`, `fonts_handled`, `fonts_consumed`), resolves nested `engineRootRel`
 * prefixes, and routes RPG Maker MV/MZ projects through `.rpgmvp`/`.png_` encryption + dedup.
 */
export function mergePostBuildPatchAssets(params: {
  workspace: string;
  patchDir: string;
  gameDir: string;
  manifest: Record<string, unknown>;
  artifacts: PatchArtifactEntry[];
  adapterEngine?: string;
  resolvedBase?: ResolvedGameAdapter | null;
  engineRootRel?: string;
  origCheckDir?: string;
  stripInstallPrefix?: string;
}): {
  addedFonts: PatchArtifactEntry[];
  addedUiAssets: PatchArtifactEntry[];
  addedCount: number;
} {
  const ws = realpathSafe(params.workspace);
  const addedFonts = mergePatchedFontsIntoPatchDir(ws, params.patchDir, params.artifacts, {
    gameDir: params.gameDir,
    engineRootRel: params.engineRootRel,
    manifest: params.manifest,
    origCheckDir: params.origCheckDir,
    stripInstallPrefix: params.stripInstallPrefix,
  });
  if (addedFonts.length > 0) {
    params.artifacts.push(...addedFonts);
  }

  let addedUiAssets: PatchArtifactEntry[] = [];
  if (params.manifest.ui_localize_handled !== true) {
    const isRpgMakerComposedOrTarget =
      (params.resolvedBase?.kind === 'builtin' &&
        params.resolvedBase.builtinEngine?.archiveKind === RPGMAKER_ARCHIVE_KIND) ||
      isRpgMakerEngine(params.resolvedBase?.engine) ||
      isRpgMakerEngine(params.adapterEngine);
    let rpgmDetection: RpgMakerDetectionResult | null = null;
    try {
      rpgmDetection = detectRpgMakerProject(params.gameDir, { scanPluginClues: false });
    } catch {
      rpgmDetection = null;
    }
    const useRpgMakerUiMerge = Boolean(
      rpgmDetection && (isRpgMakerComposedOrTarget || rpgmDetection.hasEncryptedImages)
    );

    if (useRpgMakerUiMerge) {
      const consumedRels = collectManifestConsumedUiRels(params.manifest);
      const dedupArtifacts: PatchArtifactEntry[] = [...params.artifacts];
      const prefixToStrip = params.engineRootRel || params.stripInstallPrefix || '';
      if (prefixToStrip) {
        for (const art of params.artifacts) {
          if (hasLeadingRelPrefix(art.install_rel, prefixToStrip)) {
            const stripped = toPosix(art.install_rel).slice(prefixToStrip.replace(/\/+$/g, '').length + 1);
            if (stripped) dedupArtifacts.push({ ...art, install_rel: stripped });
          }
        }
      }
      for (const rel of consumedRels) {
        dedupArtifacts.push({
          kind: 'ui_asset',
          patch_rel: `files/${rel}`,
          install_rel: rel,
          action: 'add',
          sha256: '',
          bytes: 0,
        });
        if (prefixToStrip && hasLeadingRelPrefix(rel, prefixToStrip)) {
          const stripped = toPosix(rel).slice(prefixToStrip.replace(/\/+$/g, '').length + 1);
          if (stripped) {
            dedupArtifacts.push({
              kind: 'ui_asset',
              patch_rel: `files/${stripped}`,
              install_rel: stripped,
              action: 'add',
              sha256: '',
              bytes: 0,
            });
          }
        }
      }
      const rawRpgmUi = mergeRpgMakerLocalizedUiAssets(ws, params.patchDir, dedupArtifacts, {
        gameDir: params.gameDir,
        detection: rpgmDetection,
      });
      if (params.engineRootRel && !params.stripInstallPrefix) {
        addedUiAssets = rawRpgmUi.map((art) => ({
          ...art,
          install_rel: prependRelPrefixIfMissing(art.install_rel, params.engineRootRel!),
        }));
      } else {
        addedUiAssets = rawRpgmUi;
      }
    } else {
      addedUiAssets = mergeLocalizedUiAssetsIntoPatchDir(
        ws,
        params.patchDir,
        expandEncryptedUiDedupeArtifacts(params.artifacts),
        {
          gameDir: params.gameDir,
          engineRootRel: params.engineRootRel,
          manifest: params.manifest,
          origCheckDir: params.origCheckDir,
          stripInstallPrefix: params.stripInstallPrefix,
        }
      );
    }
  }

  if (addedUiAssets.length > 0) {
    params.artifacts.push(...addedUiAssets);
  }
  return {
    addedFonts,
    addedUiAssets,
    addedCount: addedFonts.length + addedUiAssets.length,
  };
}

export async function runAdapterBuildPatchForWorkspace(
  workspace: string,
  adapter: ResolvedGameAdapter,
  options: {
    gameDir?: string;
    outPatchDir?: string;
    homeDir?: string | null;
    repoAdaptersDir?: string | null;
    partial?: boolean;
    translatedJsonl?: string;
    skipLengthQa?: boolean;
    signal?: AbortSignal;
  } = {}
): Promise<AdapterBuildPatchResult> {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const isPartial = options.partial === true;
  const rawTranslatedJsonl = options.translatedJsonl?.trim() || '';

  if (rawTranslatedJsonl && !isPartial) {
    throw new AdapterError('指定 translatedJsonl 需要同时设置 partial=true');
  }

  if (adapter.kind === 'legacy_skill' || adapter.kind === 'builtin') {
    const isBuiltinRpgMaker =
      adapter.kind === 'builtin' && adapter.builtinEngine?.archiveKind === RPGMAKER_ARCHIVE_KIND;
    if (isPartial) {
      if (!isBuiltinRpgMaker) {
        throw new AdapterError('partial=true 局部补丁构建仅支持 v2 适配器或内置 RPG Maker MV/MZ 引擎');
      }
      const homeDirForBuiltin = options.homeDir === undefined ? resolveHomeDir() : options.homeDir;
      let manifestTotalCountBuiltin: number | undefined;
      let hasManifestCountsBuiltin = false;
      let sumManifestExpectedBuiltin = 0;
      for (const track of TRACKS) {
        const expected = manifestTrackCount(ws, track);
        if (expected !== null && expected >= 0) {
          hasManifestCountsBuiltin = true;
          sumManifestExpectedBuiltin += expected;
        }
      }
      if (hasManifestCountsBuiltin) {
        manifestTotalCountBuiltin = sumManifestExpectedBuiltin;
      }

      const hasStagedAssetsBuiltin = hasWorkspaceStagedPatchAssets(ws, { includeSubsetFonts: true });
      const rawBuiltinRows: Array<Record<string, unknown>> = [];
      if (rawTranslatedJsonl) {
        const customJsonlPath = resolveWorkspaceTranslatedJsonl(ws, rawTranslatedJsonl);
        rawBuiltinRows.push(...readCustomPartialTranslatedJsonl(customJsonlPath));
        if (!rawBuiltinRows.length && !hasStagedAssetsBuiltin) {
          throw new AdapterError(`translatedJsonl 不包含任何有效译文行：${rawTranslatedJsonl}`);
        }
      } else {
        for (const track of TRACKS) {
          const resPath = wsPaths.resultsTrackFile(track);
          if (!isSymlinkPath(resPath) && fs.existsSync(resPath) && fs.statSync(resPath).isFile()) {
            const rows = readResultsJsonl(resPath);
            rawBuiltinRows.push(...rows.map((r) => ({ ...r, track: r.track || track })));
          }
        }
        if (!rawBuiltinRows.length && !hasStagedAssetsBuiltin) {
          throw new AdapterError(`${WORKSPACE_RESULTS_REL}/ 目录下没有任何译文，无法构建补丁`);
        }
      }

      const loadedProfBuiltin = loadProfile(ws);
      const profileBuiltin = loadedProfBuiltin.configured && loadedProfBuiltin.profile
        ? loadedProfBuiltin.profile
        : defaultFallbackLocalizationProfile();
      const memoryBuiltin = loadedProfBuiltin.configured && loadedProfBuiltin.profile
        ? loadProfileMemory(ws, homeDirForBuiltin, loadedProfBuiltin.profile)
        : defaultFallbackProjectMemory();
      const controlPatternBuiltin = resolveWorkspaceControlPattern(ws, homeDirForBuiltin, adapter.engine);

      const overrideRows: RpgMakerOverrideRow[] = [];
      for (const row of rawBuiltinRows) {
        const rowId = String(row.id || '未知段落');
        if (row.ok === false) {
          throw new AdapterError(`${rowId} 标记 ok=false，拒绝构建补丁`);
        }
        const source = typeof row.source === 'string' ? row.source : '';
        const target =
          typeof row.target === 'string' && row.target.trim()
            ? row.target
            : typeof row.translated === 'string' && row.translated.trim()
              ? row.translated
              : typeof row.translation === 'string' && row.translation.trim()
                ? row.translation
                : typeof row.target === 'string'
                  ? row.target
                  : '';
        if (CONTROL_GARBAGE_RE.test(source) || CONTROL_GARBAGE_RE.test(target)) {
          throw new AdapterError(`${rowId} 的 target 包含 NUL 或二进制控制字符`);
        }
        // partial=true: skip untouched / empty / identity rows without running QA on them
        if (!source.trim() || !target.trim() || target === source) {
          continue;
        }
        if (loadedProfBuiltin.configured && loadedProfBuiltin.profile) {
          const qaProfileBuiltin =
            options.skipLengthQa === true
              ? { ...loadedProfBuiltin.profile, maxLenRatio: 0, maxLenAbs: 0 }
              : loadedProfBuiltin.profile;
          const rep = qaReport(source, target, qaProfileBuiltin, memoryBuiltin.glossary, {
            controlPattern: controlPatternBuiltin,
          });
          if (rep.blocked) {
            throw new AdapterError(
              `QA 拦截（${rowId}）：${rep.findings.filter((f) => f.severity === 'error').map((f) => f.message).join('；')}`
            );
          }
        }
        const escapedTarget = target.replace(/\r\n/g, '\\n').replace(/\r|\n/g, '\\n');
        overrideRows.push({
          id: rowId,
          file: String(row.file ?? ''),
          source,
          target: escapedTarget,
          kind: typeof row.kind === 'string' ? row.kind : undefined,
          track: row.track === 'ui' ? 'ui' : 'scenario',
        });
      }
      if (overrideRows.length === 0 && !hasStagedAssetsBuiltin) {
        throw new AdapterError(
          'partial=true 局部补丁构建失败：未检测到任何包含有效变更译文（target 非空且不等于 source）的行，且工作区没有可打包的 UI 图片或字体资产'
        );
      }

      const outPatchDirBuiltin = options.outPatchDir ? path.resolve(ws, options.outPatchDir) : wsPaths.patchDir;
      const gameDirBuiltin = options.gameDir ? path.resolve(ws, options.gameDir) : ws;
      const builtBuiltin = buildRpgMakerPatchBundle(ws, profileBuiltin, memoryBuiltin, {
        gameDir: gameDirBuiltin,
        dest: outPatchDirBuiltin,
        force: true,
        overrideRows,
        skipLastPatchMeta: true,
      });

      const builtManifestPath = String(builtBuiltin.manifest_path || path.join(outPatchDirBuiltin, 'patch_manifest.json'));
      const builtPatchDir = String(builtBuiltin.patch_dir || outPatchDirBuiltin);
      const manifestObj = JSON.parse(
        fs.readFileSync(builtManifestPath, 'utf8').replace(/^\uFEFF/, '')
      ) as PatchManifest;
      manifestObj.scope = 'partial';
      manifestObj.translated_count = overrideRows.length;
      if (manifestTotalCountBuiltin !== undefined) {
        manifestObj.total_count = manifestTotalCountBuiltin;
      }
      atomicWriteFile(builtManifestPath, JSON.stringify(manifestObj, null, 2) + '\n');

      const manifestBytesBuiltin = fs.readFileSync(builtManifestPath);
      const createdAtBuiltin =
        typeof manifestObj.created_at === 'string' && manifestObj.created_at.trim()
          ? manifestObj.created_at
          : new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      atomicWriteFile(
        wsPaths.lastPatchFile,
        JSON.stringify(
          {
            manifest_path: builtManifestPath,
            patch_dir: builtPatchDir,
            sha256: sha256Hex(manifestBytesBuiltin),
            created_at: createdAtBuiltin,
          },
          null,
          2
        ) + '\n'
      );

      return {
        adapter,
        patchDir: builtPatchDir,
        manifestPath: builtManifestPath,
        manifest: manifestObj,
        artifacts: Array.isArray(manifestObj.artifacts) ? manifestObj.artifacts : [],
        installScript: String(builtBuiltin.install_script || path.join(builtPatchDir, 'install_patch.bat')),
        uninstallScript: String(builtBuiltin.uninstall_script || path.join(builtPatchDir, 'uninstall_patch.bat')),
        lastPatchPath: wsPaths.lastPatchFile,
      };
    }
    const res = await writebackVnCopy(ws, { dest: options.outPatchDir, homeDir: options.homeDir }, options.signal);
    const patchDir = String(res.patch_dir || wsPaths.patchDir);
    const manifestPath = String(res.manifest_path || path.join(patchDir, 'patch_manifest.json'));
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')) as PatchManifest;
    return {
      adapter,
      patchDir,
      manifestPath,
      manifest,
      artifacts: Array.isArray(manifest.artifacts) ? manifest.artifacts : [],
      installScript: String(res.install_script || path.join(patchDir, 'install_patch.bat')),
      uninstallScript: String(res.uninstall_script || path.join(patchDir, 'uninstall_patch.bat')),
      lastPatchPath: wsPaths.lastPatchFile,
    };
  }

  const homeDir = options.homeDir === undefined ? resolveHomeDir() : options.homeDir;
  let manifestTotalCount: number | undefined;
  let hasManifestCounts = false;
  let sumManifestExpected = 0;
  for (const track of TRACKS) {
    const expected = manifestTrackCount(ws, track);
    if (expected !== null && expected >= 0) {
      hasManifestCounts = true;
      sumManifestExpected += expected;
    }
  }
  if (hasManifestCounts) {
    manifestTotalCount = sumManifestExpected;
  }

  const gameDirForResolve = options.gameDir ? path.resolve(ws, options.gameDir) : ws;
  const resolvedBase = adapter.manifest?.extends
    ? resolveAdapterBase(ws, adapter, {
        gameDir: gameDirForResolve,
        homeDir,
        repoAdaptersDir: options.repoAdaptersDir,
      })
    : null;
  const isRpgMakerComposedOrTarget =
    (resolvedBase?.kind === 'builtin' && resolvedBase.builtinEngine?.archiveKind === RPGMAKER_ARCHIVE_KIND) ||
    isRpgMakerEngine(resolvedBase?.engine) ||
    isRpgMakerEngine(adapter.engine);
  const hasStagedAssets =
    isPartial && hasWorkspaceStagedPatchAssets(ws, { includeSubsetFonts: isRpgMakerComposedOrTarget });

  const rawRows: Array<Record<string, unknown>> = [];
  if (isPartial && rawTranslatedJsonl) {
    const customJsonlPath = resolveWorkspaceTranslatedJsonl(ws, rawTranslatedJsonl);
    rawRows.push(...readCustomPartialTranslatedJsonl(customJsonlPath));
    if (!rawRows.length && !hasStagedAssets) {
      throw new AdapterError(`translatedJsonl 不包含任何有效译文行：${rawTranslatedJsonl}`);
    }
  } else {
    for (const track of TRACKS) {
      const expected = manifestTrackCount(ws, track);
      const resPath = wsPaths.resultsTrackFile(track);
      if (!isPartial && expected !== null && expected > 0) {
        if (isSymlinkPath(resPath) || !fs.existsSync(resPath)) {
          throw new AdapterError(`${TRACK_LABELS[track]}需要 ${expected} 段译文，但缺少 ${WORKSPACE_RESULTS_REL}/${track}.jsonl`);
        }
        const rows = readResultsJsonl(resPath);
        if (rows.length < expected) {
          throw new AdapterError(`${TRACK_LABELS[track]}仅覆盖 ${rows.length}/${expected} 段，拒绝生成不完整补丁`);
        }
        rawRows.push(...rows.map((r) => ({ ...r, track: r.track || track })));
      } else if (!isSymlinkPath(resPath) && fs.existsSync(resPath) && fs.statSync(resPath).isFile()) {
        const rows = readResultsJsonl(resPath);
        rawRows.push(...rows.map((r) => ({ ...r, track: r.track || track })));
      }
    }
    if (!rawRows.length && !hasStagedAssets) {
      throw new AdapterError(`${WORKSPACE_RESULTS_REL}/ 目录下没有任何译文，无法构建补丁`);
    }
  }

  const loadedProf = loadProfile(ws);
  const rawAdapterControlPattern: unknown = adapter.manifest?.control_pattern;
  if (rawAdapterControlPattern !== undefined && typeof rawAdapterControlPattern !== 'string') {
    throw new AdapterError(
      `适配器 ${adapter.name} 的 control_pattern 必须是单个正则表达式字符串（当前类型为 ${Array.isArray(rawAdapterControlPattern) ? 'array' : typeof rawAdapterControlPattern}；请使用 "|" 合并多个正则而非传数组或对象）`
    );
  }
  const rawBaseControlPattern: unknown = resolvedBase?.manifest?.control_pattern;
  if (rawBaseControlPattern !== undefined && typeof rawBaseControlPattern !== 'string') {
    throw new AdapterError(
      `基础适配器 ${resolvedBase?.name ?? 'base'} 的 control_pattern 必须是单个正则表达式字符串（当前类型为 ${Array.isArray(rawBaseControlPattern) ? 'array' : typeof rawBaseControlPattern}；请使用 "|" 合并多个正则而非传数组或对象）`
    );
  }
  const controlPattern =
    (typeof rawAdapterControlPattern === 'string' && rawAdapterControlPattern.trim()
      ? rawAdapterControlPattern
      : undefined) ||
    (typeof rawBaseControlPattern === 'string' && rawBaseControlPattern.trim()
      ? rawBaseControlPattern
      : undefined) ||
    resolveWorkspaceControlPattern(ws, homeDir, resolvedBase?.engine || adapter.engine);
  const profileForQa = loadedProf.configured && loadedProf.profile ? loadedProf.profile : null;
  const memoryForQa = profileForQa ? loadProfileMemory(ws, homeDir, profileForQa) : null;

  const trackRows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i];
    const rowId =
      typeof row.id === 'string'
        ? row.id.trim()
        : typeof row.id === 'number' && Number.isFinite(row.id)
          ? String(row.id)
          : '';
    if (!rowId) {
      throw new AdapterError(`第 ${i + 1} 行缺少非空 id，拒绝构建补丁`);
    }
    if (isPartial) {
      if (row.ok === false) {
        throw new AdapterError(`${rowId} 显式标记 ok=false，拒绝构建补丁`);
      }
    } else if (row.ok !== true) {
      throw new AdapterError(`${rowId} 未标记 ok=true，拒绝构建补丁`);
    }
    const source = typeof row.source === 'string' ? row.source : '';
    const target =
      typeof row.target === 'string' && row.target.trim()
        ? row.target
        : isPartial && typeof row.translated === 'string' && row.translated.trim()
          ? row.translated
          : isPartial && typeof row.translation === 'string' && row.translation.trim()
            ? row.translation
            : typeof row.target === 'string'
              ? row.target
              : '';
    if (CONTROL_GARBAGE_RE.test(source) || CONTROL_GARBAGE_RE.test(target)) {
      throw new AdapterError(`${rowId} 的 source 或 target 包含 NUL 或二进制控制字符`);
    }
    if (isPartial) {
      // partial=true: filter strictly to rows carrying an actual changed translation and skip QA on untouched rows
      if (!source.trim() || !target.trim() || target === source) {
        continue;
      }
    } else if (!source.trim() || !target.trim()) {
      throw new AdapterError(`${rowId} 缺少非空 source 或 target`);
    }
    if (profileForQa && memoryForQa) {
      const effectiveProfileForQa =
        options.skipLengthQa === true
          ? { ...profileForQa, maxLenRatio: 0, maxLenAbs: 0 }
          : profileForQa;
      const rep = qaReport(source, target, effectiveProfileForQa, memoryForQa.glossary, { controlPattern });
      if (rep.blocked) {
        throw new AdapterError(
          `QA 拦截（${rowId}）：${rep.findings.filter((f) => f.severity === 'error').map((f) => f.message).join('；')}`
        );
      }
    }
    trackRows.push({
      ...row,
      id: rowId,
      source,
      target,
      ok: row.ok === undefined ? true : row.ok,
    });
  }
  if (isPartial && trackRows.length === 0 && !hasStagedAssets) {
    throw new AdapterError(
      'partial=true 局部补丁构建失败：未检测到任何包含有效变更译文（target 非空且不等于 source）的行，且工作区没有可打包的 UI 图片或字体资产'
    );
  }

  const outPatchDir = options.outPatchDir ? path.resolve(ws, options.outPatchDir) : wsPaths.patchDir;
  if (isSymlinkPath(outPatchDir)) {
    throw new AdapterError(`补丁输出目录不能是符号链接：${outPatchDir}`);
  }
  fs.mkdirSync(outPatchDir, { recursive: true });

  const gameDir = options.gameDir ? path.resolve(ws, options.gameDir) : ws;
  const rawSourceGameRel = path.relative(ws, gameDir).replace(/\\/g, '/');
  const sourceGameRel =
    rawSourceGameRel &&
    rawSourceGameRel !== '.' &&
    !rawSourceGameRel.startsWith('..') &&
    !path.isAbsolute(rawSourceGameRel)
      ? rawSourceGameRel.replace(/^\/+|\/+$/g, '')
      : '';
  const gameRootExtraEnv = sourceGameRel ? { PAPERCUP_GAME_ROOT_REL: sourceGameRel } : undefined;

  if (adapter.manifest?.extends) {
    await runComposedAdapterBuildPatch({
      workspace: ws,
      adapter,
      gameDir,
      trackRows,
      outPatchDir,
      homeDir,
      repoAdaptersDir: options.repoAdaptersDir,
      profileForBase: profileForQa,
      memoryForBase: memoryForQa,
      extraEnv: gameRootExtraEnv,
      signal: options.signal,
    });
  } else {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-adapter-patch-'));
    const combinedPath = path.join(tmpDir, 'translated.jsonl');

    try {
      atomicWriteFile(combinedPath, renderJsonl(trackRows));
      await runAdapterCommand({
        workspace: ws,
        adapter,
        phase: 'build_patch',
        gameDir,
        translatedJsonl: combinedPath,
        outPatchDir,
        homeDir,
        extraEnv: gameRootExtraEnv,
        signal: options.signal,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const validated = validatePatchManifestBundle(outPatchDir);
  let prefixedArtifactCount = 0;
  if (sourceGameRel) {
    for (const art of validated.artifacts) {
      if (!hasLeadingRelPrefix(art.install_rel, sourceGameRel)) {
        art.install_rel = prependRelPrefixIfMissing(art.install_rel, sourceGameRel);
        prefixedArtifactCount += 1;
      }
    }
    prefixManifestHookPathsForGameRel(validated.manifest, sourceGameRel, ws, gameDir);
  }
  const { addedCount: addedAssetsCount } = mergePostBuildPatchAssets({
    workspace: ws,
    patchDir: outPatchDir,
    gameDir,
    manifest: validated.manifest,
    artifacts: validated.artifacts,
    adapterEngine: adapter.engine,
    resolvedBase,
    engineRootRel: sourceGameRel || undefined,
  });
  const addedMergedCount = addedAssetsCount + prefixedArtifactCount;
  // Always persist normalized artifacts (with sha256 & bytes) and format so install_patch.bat verification is guaranteed consistent.
  validated.manifest.artifacts = validated.artifacts;
  if (isPartial) {
    validated.manifest.scope = 'partial';
    validated.manifest.translated_count = trackRows.length;
    if (manifestTotalCount !== undefined) {
      validated.manifest.total_count = manifestTotalCount;
    }
  }

  const installPath = path.join(outPatchDir, 'install_patch.bat');
  const uninstallPath = path.join(outPatchDir, 'uninstall_patch.bat');

  if (isSymlinkPath(installPath) || isSymlinkPath(uninstallPath)) {
    throw new AdapterError('install_patch.bat / uninstall_patch.bat 不能是符号链接');
  }
  const useCustomInstaller = adapter.manifest?.custom_installer === true;
  if (
    !useCustomInstaller ||
    addedMergedCount > 0 ||
    !fs.existsSync(installPath) ||
    !fs.existsSync(uninstallPath)
  ) {
    const { installBat, uninstallBat } = buildInstallBatchScripts(validated.artifacts);
    if (!useCustomInstaller || addedMergedCount > 0 || !fs.existsSync(installPath)) {
      atomicWriteFile(installPath, installBat, 'ascii');
    }
    if (!useCustomInstaller || addedMergedCount > 0 || !fs.existsSync(uninstallPath)) {
      atomicWriteFile(uninstallPath, uninstallBat, 'ascii');
    }
  }
  if (!useCustomInstaller || !validated.manifest.install_scripts) {
    validated.manifest.install_scripts = {
      windows_install: 'install_patch.bat',
      windows_uninstall: 'uninstall_patch.bat',
    };
  }

  atomicWriteFile(validated.manifestPath, JSON.stringify(validated.manifest, null, 2) + '\n');

  const manifestBytes = fs.readFileSync(validated.manifestPath);
  const createdAt =
    typeof validated.manifest.created_at === 'string' && validated.manifest.created_at.trim()
      ? validated.manifest.created_at
      : new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  const relOutToTmp = path.relative(wsPaths.tmpDir, path.resolve(outPatchDir));
  const isOutUnderTmp = Boolean(
    relOutToTmp && !relOutToTmp.startsWith('..') && !path.isAbsolute(relOutToTmp)
  );
  if (!isOutUnderTmp) {
    atomicWriteFile(
      wsPaths.lastPatchFile,
      JSON.stringify(
        {
          manifest_path: validated.manifestPath,
          patch_dir: outPatchDir,
          sha256: sha256Hex(manifestBytes),
          created_at: createdAt,
        },
        null,
        2
      ) + '\n'
    );
  }

  return {
    adapter,
    patchDir: outPatchDir,
    manifestPath: validated.manifestPath,
    manifest: validated.manifest,
    artifacts: validated.artifacts,
    installScript: installPath,
    uninstallScript: uninstallPath,
    lastPatchPath: wsPaths.lastPatchFile,
  };
}

function collectRuleMagicBuffers(rule: GameAdapterMatchRule): Buffer[] {
  const rawHexes: string[] = [];
  if (rule.magic_hex && rule.magic_hex.trim()) {
    rawHexes.push(rule.magic_hex.trim());
  }
  if (Array.isArray(rule.magic_hex_any)) {
    for (const h of rule.magic_hex_any) {
      if (typeof h === 'string' && h.trim()) rawHexes.push(h.trim());
    }
  }
  const buffers: Buffer[] = [];
  for (const raw of rawHexes) {
    const cleanHex = raw.replace(/\s+/g, '').toLowerCase();
    if (!/^[0-9a-f]+$/.test(cleanHex) || cleanHex.length % 2 !== 0) continue;
    buffers.push(Buffer.from(cleanHex, 'hex'));
  }
  return buffers;
}

function fileMatchesRule(
  filePath: string,
  rule: GameAdapterMatchRule,
  precomputed?: { exts: string[]; filenames: Set<string>; magics: Buffer[]; maxMagicLen: number }
): boolean {
  const exts =
    precomputed?.exts ??
    (Array.isArray(rule.extensions)
      ? rule.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
      : []);
  const filenames =
    precomputed?.filenames ??
    new Set(
      Array.isArray(rule.filenames)
        ? rule.filenames.map((f) => f.trim().toLowerCase()).filter(Boolean)
        : []
    );
  const magics = precomputed?.magics ?? collectRuleMagicBuffers(rule);
  const maxMagicLen = precomputed?.maxMagicLen ?? magics.reduce((m, b) => Math.max(m, b.length), 0);

  if (exts.length === 0 && filenames.size === 0 && magics.length === 0) return false;

  if (filenames.size > 0) {
    const base = path.basename(filePath).toLowerCase();
    if (!filenames.has(base)) return false;
  }
  if (exts.length > 0) {
    const ext = path.extname(filePath).toLowerCase();
    if (!exts.includes(ext)) return false;
  }

  if (magics.length > 0) {
    const offset = typeof rule.magic_offset === 'number' && rule.magic_offset >= 0 ? Math.floor(rule.magic_offset) : 0;
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(maxMagicLen);
      const n = fs.readSync(fd, buf, 0, maxMagicLen, offset);
      const matchedMagic = magics.some((expected) => n >= expected.length && buf.subarray(0, expected.length).equals(expected));
      if (!matchedMagic) return false;
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }
  return true;
}

function workspaceMatchesAdapterRule(workspace: string, rule: GameAdapterMatchRule): boolean {
  const exts = Array.isArray(rule.extensions)
    ? rule.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
    : [];
  const filenames = new Set(
    Array.isArray(rule.filenames)
      ? rule.filenames.map((f) => f.trim().toLowerCase()).filter(Boolean)
      : []
  );
  const magics = collectRuleMagicBuffers(rule);
  const maxMagicLen = magics.reduce((m, b) => Math.max(m, b.length), 0);
  if (exts.length === 0 && filenames.size === 0 && magics.length === 0) return false;

  const companions = new Set(
    Array.isArray(rule.companion_files)
      ? rule.companion_files.map((f) => f.trim().toLowerCase()).filter(Boolean)
      : []
  );
  const precomputed = { exts, filenames, magics, maxMagicLen };

  const MAX_SCAN = 2048;
  let seen = 0;
  let fileMatched = false;
  let companionMatched = companions.size === 0;

  const walk = (dir: string, depth: number): boolean => {
    if (depth > 6 || seen >= MAX_SCAN) return false;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return false;
    }
    for (const ent of entries) {
      if (seen >= MAX_SCAN) return false;
      const full = path.join(dir, ent.name);
      if (isSymlinkPath(full)) continue;
      if (ent.isDirectory()) {
        if (ent.name.startsWith('.') || MATCH_SKIP_DIRS.has(ent.name.toLowerCase())) continue;
        if (walk(full, depth + 1)) return true;
      } else if (ent.isFile()) {
        seen += 1;
        if (!companionMatched && companions.has(ent.name.toLowerCase())) {
          companionMatched = true;
        }
        if (!fileMatched && fileMatchesRule(full, rule, precomputed)) {
          fileMatched = true;
        }
        if (fileMatched && companionMatched) return true;
      }
    }
    return false;
  };
  return walk(workspace, 0);
}

function formatInvalidAdaptersMessage(
  invalidAdapters: readonly InvalidGameAdapterDiagnostic[],
  prefix: string
): string {
  const details = invalidAdapters
    .map((inv) => `- [${inv.tier}] ${inv.manifestPath}: ${inv.errors.join('；')}`)
    .join('\n');
  return `${prefix}\n${details}\n请按上述提示修复 adapter.json（或先调用 vn_adapter_run(action="schema") 获取完整 v2 契约规范）。`;
}

/**
 * Transparent compatibility bridge resolving the active adapter for a workspace:
 *   1) Explicit or auto-matched v2 `adapter.json` across 3 tiers
 *   2) Legacy 4-script skill wrapped as `kind: 'legacy_skill'`
 *   3) Builtin archive engine (`xp3`/`rpa`/`nsa`/`pe-zip`) wrapped as `kind: 'builtin'`
 */
export function resolveWorkspaceGameAdapter(
  workspace: string,
  options: { adapterName?: string; homeDir?: string | null; repoAdaptersDir?: string | null } = {}
): ResolvedGameAdapter | null {
  const ws = realpathSafe(workspace);
  const homeDir = options.homeDir === undefined ? resolveHomeDir() : options.homeDir;
  const wanted = (options.adapterName ?? '').trim().toLowerCase();

  // 1) v2 adapters across 3 tiers
  const { adapters: v2Adapters, invalidAdapters } = inspectGameAdapters(ws, {
    homeDir,
    repoAdaptersDir: options.repoAdaptersDir,
  });

  if (wanted) {
    // Exact name match always wins; only match by engine when the v2 adapter does NOT declare `extends: wanted`
    // (otherwise an explicit request for the base engine name would be hijacked by its extension).
    const exactV2 =
      v2Adapters.find((a) => a.name.toLowerCase() === wanted) ??
      v2Adapters.find(
        (a) =>
          a.engine.toLowerCase() === wanted &&
          a.manifest?.extends?.trim().toLowerCase() !== wanted
      );
    if (exactV2) {
      if (!exactV2.verified) {
        throw new AdapterError(
          `适配器 ${exactV2.name} (${exactV2.tier}) SHA-256 完整性校验失败：${(exactV2.verificationErrors || []).join('；')}`
        );
      }
      return exactV2;
    }
  } else {
    // Prefer extension adapters ahead of their base, preserving tier order (workspace > global > repo)
    // and sorting by descending match.priority within each (tier, extends) bucket.
    const tierRank = (tier: ResolvedGameAdapter['tier']): number =>
      tier === 'workspace' ? 0 : tier === 'global' ? 1 : tier === 'repo' ? 2 : 3;
    const orderedCandidates = [...v2Adapters].sort((a, b) => {
      const aExt = a.manifest?.extends ? 0 : 1;
      const bExt = b.manifest?.extends ? 0 : 1;
      if (aExt !== bExt) return aExt - bExt;
      const tDiff = tierRank(a.tier) - tierRank(b.tier);
      if (tDiff !== 0) return tDiff;
      const aPrio = typeof a.manifest?.match?.priority === 'number' ? a.manifest.match.priority : 0;
      const bPrio = typeof b.manifest?.match?.priority === 'number' ? b.manifest.match.priority : 0;
      if (aPrio !== bPrio) return bPrio - aPrio;
      return a.name.localeCompare(b.name);
    });
    for (const candidate of orderedCandidates) {
      if (candidate.manifest?.match && workspaceMatchesAdapterRule(ws, candidate.manifest.match)) {
        if (!candidate.verified) {
          throw new AdapterError(
            `匹配到的适配器 ${candidate.name} (${candidate.tier}) SHA-256 完整性校验失败：${(candidate.verificationErrors || []).join('；')}`
          );
        }
        return candidate;
      }
    }
    // Single workspace-local v2 adapter (or single leaf extension over another workspace adapter) applies to its workspace.
    const wsLocal = v2Adapters.filter((a) => a.tier === 'workspace');
    if (wsLocal.length === 1) {
      return wsLocal[0];
    }
    if (wsLocal.length > 1) {
      const extendedTargets = new Set(
        wsLocal
          .map((a) => a.manifest?.extends?.trim().toLowerCase())
          .filter((x): x is string => Boolean(x))
      );
      if (extendedTargets.size > 0) {
        const leaves = wsLocal.filter(
          (a) =>
            !extendedTargets.has(a.name.toLowerCase()) &&
            !extendedTargets.has(a.engine.toLowerCase())
        );
        if (leaves.length === 1) {
          return leaves[0];
        }
      }
    }
  }

  // 2) Legacy 4-script skill compatibility bridge
  const scan = scanWorkspace(ws, homeDir);
  if (wanted) {
    const pkgs = discoverSkillPackages(ws, { homeDir });
    const matchedPkg = pkgs.find(
      (p) => p.skillName.toLowerCase() === wanted || p.engine.toLowerCase() === wanted
    );
    if (matchedPkg) {
      const binding = skillBinding(ws, homeDir, matchedPkg.engine);
      if (binding.state === 'ready' && binding.directory) {
        const pipe = String(matchedPkg.engineJson?.pipeline || 'skill').trim().toLowerCase();
        return {
          kind: 'legacy_skill',
          tier: matchedPkg.tier,
          name: matchedPkg.skillName,
          engine: matchedPkg.engine,
          directory: binding.directory,
          verified: true,
          legacySkill: {
            skillName: matchedPkg.skillName,
            pipeline: (pipe === 'direct' || pipe === 'builtin' ? pipe : 'skill'),
            directory: binding.directory,
          },
        };
      }
    }
  } else {
    for (const hit of scan.hits) {
      const binding = skillBinding(ws, homeDir, hit.engine, hit.kind);
      const useSkill =
        binding.state === 'ready' &&
        binding.directory &&
        (!BUILTIN_ARCHIVE_KINDS.has(hit.kind) || Boolean(binding.overrideBuiltin));
      if (useSkill && binding.directory) {
        return {
          kind: 'legacy_skill',
          tier: binding.tier ?? 'workspace',
          name: binding.skillName || `engine-${hit.engine}`,
          engine: hit.engine,
          directory: binding.directory,
          verified: true,
          legacySkill: {
            skillName: binding.skillName || `engine-${hit.engine}`,
            pipeline: 'skill',
            directory: binding.directory,
          },
        };
      }
    }
    const directSkill = resolveReadyDirectSkill(ws, homeDir);
    if (directSkill) {
      const binding = skillBinding(ws, homeDir, directSkill.engine);
      if (binding.state === 'ready' && binding.directory) {
        return {
          kind: 'legacy_skill',
          tier: binding.tier ?? 'workspace',
          name: binding.skillName || `engine-${directSkill.engine}`,
          engine: directSkill.engine,
          directory: binding.directory,
          verified: true,
          legacySkill: {
            skillName: binding.skillName || `engine-${directSkill.engine}`,
            pipeline: 'direct',
            directory: binding.directory,
          },
        };
      }
    }
  }

  // 3) Builtin engine compatibility bridge (xp3 / rpa / nsa / pe-zip)
  const builtinHits = scan.hits.filter((h) => BUILTIN_ARCHIVE_KINDS.has(h.kind));
  if (wanted) {
    const matched = builtinHits.filter(
      (h) => h.engine.toLowerCase() === wanted || h.kind.toLowerCase() === wanted
    );
    if (matched.length > 0) {
      return {
        kind: 'builtin',
        tier: 'builtin',
        name: matched[0].engine,
        engine: matched[0].engine,
        directory: ws,
        verified: true,
        builtinEngine: {
          engine: matched[0].engine,
          archiveKind: matched[0].kind,
          archivePaths: matched.map((h) => h.path),
        },
      };
    }
  } else if (builtinHits.length > 0) {
    const primary = builtinHits[0];
    return {
      kind: 'builtin',
      tier: 'builtin',
      name: primary.engine,
      engine: primary.engine,
      directory: ws,
      verified: true,
      builtinEngine: {
        engine: primary.engine,
        archiveKind: primary.kind,
        archivePaths: builtinHits.filter((h) => h.engine === primary.engine).map((h) => h.path),
      },
    };
  }

  // 4) Builtin direct-JSON engines (RPG Maker MV / MZ)
  const rpgm = detectRpgMakerProject(ws, { scanPluginClues: false });
  if (rpgm) {
    const matchesWanted =
      !wanted ||
      wanted === rpgm.engine ||
      wanted === 'rpgmaker' ||
      wanted === RPGMAKER_ARCHIVE_KIND;
    if (matchesWanted) {
      return {
        kind: 'builtin',
        tier: 'builtin',
        name: rpgm.engine,
        engine: rpgm.engine,
        directory: ws,
        verified: true,
        builtinEngine: {
          engine: rpgm.engine,
          archiveKind: RPGMAKER_ARCHIVE_KIND,
          archivePaths: [rpgm.systemJsonRel],
        },
      };
    }
  }

  if (wanted) {
    const matchedInvalid = invalidAdapters.filter(
      (inv) =>
        inv.name.toLowerCase() === wanted ||
        path.basename(inv.directory).toLowerCase() === wanted
    );
    if (matchedInvalid.length > 0) {
      throw new AdapterError(
        formatInvalidAdaptersMessage(matchedInvalid, `适配器 "${options.adapterName}" 配置无效，无法加载：`)
      );
    }
  } else if (invalidAdapters.length > 0) {
    const wsInvalid = invalidAdapters.filter((inv) => inv.tier === 'workspace');
    const targetInvalid = wsInvalid.length > 0 ? wsInvalid : invalidAdapters;
    throw new AdapterError(
      formatInvalidAdaptersMessage(targetInvalid, '检测到无效的 v2 适配器配置（adapter.json），请修正后重试：')
    );
  }

  return null;
}

function copyAdapterDirForPromote(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP_PROMOTE_NAMES.has(ent.name)) continue;
    const full = path.join(srcDir, ent.name);
    if (isSymlinkPath(full)) {
      throw new AdapterError(`源适配器包含符号链接，拒绝晋升：${ent.name}`);
    }
    const out = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyAdapterDirForPromote(full, out);
    } else if (ent.isFile()) {
      const low = ent.name.toLowerCase();
      if (low.endsWith('.pyc') || low.endsWith('.pyo') || low.endsWith('.bak')) continue;
      fs.copyFileSync(full, out);
    }
  }
}

function computeAdapterSha256Files(dirPath: string): { sha256Files: Record<string, string>; files: string[] } {
  const baseReal = realpathSafe(dirPath);
  const sha256Files: Record<string, string> = {};
  const files: string[] = [];

  const walk = (cur: string): void => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, ent.name);
      if (isSymlinkPath(full)) {
        throw new AdapterError(`发现符号链接：${ent.name}`);
      }
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const rel = toPosix(path.relative(baseReal, full));
        files.push(rel);
        if (rel === 'adapter.json') continue;
        sha256Files[rel] = sha256Hex(fs.readFileSync(full));
      }
    }
  };
  walk(baseReal);
  files.sort();
  return { sha256Files, files };
}

/**
 * Sanitize and promote a workspace adapter (`.papercup/adapters/<name>/`) to
 * global (`<homeDir>/adapters/<name>/`) or explicit `outDir`, embedding `sha256_files`
 * and enforcing `auditExportDirectorySafety`.
 */
export function promoteGameAdapter(
  workspace: string,
  adapterName: string,
  options: { homeDir?: string | null; outDir?: string; overwrite?: boolean } = {}
): PromoteGameAdapterResult {
  const cleanName = adapterName.trim().toLowerCase();
  if (!cleanName || !isSafeSkillName(cleanName)) {
    throw new AdapterError(`适配器名称不合法：${adapterName}`);
  }
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const srcDir = wsPaths.adapterDir(cleanName);
  if (isSymlinkPath(srcDir) || !fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
    throw new AdapterError(`工作区适配器不存在或是符号链接：${displayRel(srcDir, ws)}`);
  }

  const srcManifestPath = path.join(srcDir, 'adapter.json');
  const manifest = parseAdapterManifestFile(srcManifestPath, cleanName);
  if (!manifest) {
    throw new AdapterError(`工作区适配器缺少有效的 adapter.json (schema=2)：${displayRel(srcManifestPath, ws)}`);
  }

  let targetDir: string;
  if (options.outDir && options.outDir.trim()) {
    targetDir = path.resolve(options.outDir.trim());
  } else {
    const homeDir = options.homeDir === undefined ? resolveHomeDir() : options.homeDir;
    if (!homeDir || !homeDir.trim()) {
      throw new AdapterError('无法确定 global adapters 目录（homeDir 为空且未指定 outDir）');
    }
    targetDir = path.join(path.resolve(homeDir.trim()), 'adapters', cleanName);
  }
  if (isSymlinkPath(targetDir)) {
    throw new AdapterError(`目标目录不能是符号链接：${targetDir}`);
  }
  if (fs.existsSync(targetDir) && !options.overwrite) {
    const existing = fs.readdirSync(targetDir);
    if (existing.length > 0) {
      throw new AdapterError(`目标目录已存在且非空：${targetDir}（设置 overwrite=true 才会覆盖）`);
    }
  }

  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-adapter-promote-'));
  try {
    copyAdapterDirForPromote(srcDir, stagingDir);

    const sanitized = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
    for (const key of Object.keys(sanitized)) {
      if (FORBIDDEN_PROMOTE_MANIFEST_KEYS.has(key.toLowerCase())) {
        delete sanitized[key];
      }
    }
    delete sanitized.sha256_files;

    const { sha256Files } = computeAdapterSha256Files(stagingDir);
    sanitized.schema = ADAPTER_SCHEMA_VERSION;
    sanitized.name = cleanName;
    sanitized.engine = manifest.engine;
    sanitized.sha256_files = sha256Files;

    atomicWriteFile(path.join(stagingDir, 'adapter.json'), JSON.stringify(sanitized, null, 2) + '\n');

    const audit = auditExportDirectorySafety(stagingDir);
    if (!audit.ok) {
      throw new AdapterError(`适配器安全审计未通过，拒绝晋升/导出：${audit.errors.join('；')}`);
    }

    if (fs.existsSync(targetDir) && options.overwrite) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    fs.mkdirSync(targetDir, { recursive: true });
    copyAdapterDirForPromote(stagingDir, targetDir);

    const { files } = computeAdapterSha256Files(targetDir);
    return {
      adapterName: cleanName,
      engine: manifest.engine,
      targetDir,
      manifestPath: path.join(targetDir, 'adapter.json'),
      sha256Files,
      files,
    };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
