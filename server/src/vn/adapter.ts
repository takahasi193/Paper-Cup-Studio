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
import { resolveFontPatchScriptPath } from './fonts.js';
import {
  buildInstallBatchScripts,
  mergeLocalizedUiAssetsIntoPatchDir,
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
} from './profile.js';
import { qaReport } from './qa.js';
import {
  RPGMAKER_ARCHIVE_KIND,
  detectRpgMakerProject,
  extractRpgMakerToWorkspace,
} from './rpgmaker.js';
import {
  auditExportDirectorySafety,
  discoverSkillPackages,
  isSafeSkillName,
} from './skill-registry.js';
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
  magic_hex?: string;
  magic_offset?: number;
}

export interface GameAdapterManifest {
  schema: 2;
  name: string;
  engine: string;
  description?: string;
  match?: GameAdapterMatchRule;
  extract: GameAdapterCommandSpec;
  build_patch: GameAdapterCommandSpec;
  control_pattern?: string;
  default_exe?: string;
  notes?: string;
  sha256_files?: Record<string, string>;
}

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

  if (errors.length > 0) {
    return { manifest: null, errors };
  }

  return {
    manifest: {
      ...(parsed as unknown as GameAdapterManifest),
      schema: 2,
      name: rawName,
      engine,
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
      'description',
      'match',
      'control_pattern',
      'default_exe',
      'notes',
      'sha256_files',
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
        'source must be non-empty, single-line (newlines escaped as \\n), and free of NUL/control garbage',
      ],
    },
    patch_manifest_json_contract: {
      schema: 1,
      format: 'papercup-delta-patch',
      required_fields: ['schema', 'format', 'artifacts'],
      artifact_fields: ['kind', 'patch_rel', 'install_rel', 'action', 'sha256', 'bytes'],
      compatible_artifact_fields: ['size_bytes'],
      note: 'format must be "papercup-delta-patch" (omitted format is normalized; mismatched non-empty strings are rejected). patch_rel must point inside out_patch_dir (e.g. files/...); install_rel is relative to game root; "bytes" is canonical ("size_bytes" also accepted).',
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
    if (source.includes('\n') || source.includes('\r')) {
      throw new AdapterError(`extract 输出第 ${idx + 1} 行 (${id}) source 包含未转义换行`);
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

export async function runAdapterExtractToWorkspace(
  workspace: string,
  adapter: ResolvedGameAdapter,
  options: { gameDir?: string; homeDir?: string | null; extraEnv?: Record<string, string>; signal?: AbortSignal } = {}
): Promise<AdapterExtractResult> {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const effectiveExtraEnv: Record<string, string> = {
    PAPERCUP_EXTRACT_MODE: 'source',
    ...(options.extraEnv ?? {}),
  };

  if (adapter.kind === 'legacy_skill' || adapter.kind === 'builtin') {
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

    const rows = parseAndValidateCorpusJsonl(corpusPath);
    const scenarioRows = rows.filter((r) => r.track === 'scenario');
    const uiRows = rows.filter((r) => r.track === 'ui');

    const scenarioText = renderJsonl(scenarioRows);
    const uiText = renderJsonl(uiRows);
    const scenarioPath = wsPaths.buildTrackFile('scenario');
    const uiPath = wsPaths.buildTrackFile('ui');
    const manifestPath = wsPaths.textManifestFile;

    atomicWriteFile(scenarioPath, scenarioText);
    atomicWriteFile(uiPath, uiText);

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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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

export async function runAdapterBuildPatchForWorkspace(
  workspace: string,
  adapter: ResolvedGameAdapter,
  options: { gameDir?: string; outPatchDir?: string; homeDir?: string | null; signal?: AbortSignal } = {}
): Promise<AdapterBuildPatchResult> {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);

  if (adapter.kind === 'legacy_skill' || adapter.kind === 'builtin') {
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
  const trackRows: Array<Record<string, unknown>> = [];
  for (const track of TRACKS) {
    const expected = manifestTrackCount(ws, track);
    const resPath = wsPaths.resultsTrackFile(track);
    if (expected !== null && expected > 0) {
      if (isSymlinkPath(resPath) || !fs.existsSync(resPath)) {
        throw new AdapterError(`${TRACK_LABELS[track]}需要 ${expected} 段译文，但缺少 ${WORKSPACE_RESULTS_REL}/${track}.jsonl`);
      }
      const rows = readResultsJsonl(resPath);
      if (rows.length < expected) {
        throw new AdapterError(`${TRACK_LABELS[track]}仅覆盖 ${rows.length}/${expected} 段，拒绝生成不完整补丁`);
      }
      trackRows.push(...rows.map((r) => ({ ...r, track: r.track || track })));
    } else if (!isSymlinkPath(resPath) && fs.existsSync(resPath) && fs.statSync(resPath).isFile()) {
      const rows = readResultsJsonl(resPath);
      trackRows.push(...rows.map((r) => ({ ...r, track: r.track || track })));
    }
  }
  if (!trackRows.length) {
    throw new AdapterError(`${WORKSPACE_RESULTS_REL}/ 目录下没有任何译文，无法构建补丁`);
  }

  const loadedProf = loadProfile(ws);
  const controlPattern =
    adapter.manifest?.control_pattern ||
    resolveWorkspaceControlPattern(ws, homeDir, adapter.engine);
  const profileForQa = loadedProf.configured && loadedProf.profile ? loadedProf.profile : null;
  const memoryForQa = profileForQa ? loadProfileMemory(ws, homeDir, profileForQa) : null;

  for (const row of trackRows) {
    const rowId = String(row.id || '未知段落');
    if (row.ok !== true) {
      throw new AdapterError(`${rowId} 未标记 ok=true，拒绝构建补丁`);
    }
    const source = typeof row.source === 'string' ? row.source : '';
    const target = typeof row.target === 'string' ? row.target : '';
    if (!source.trim() || !target.trim()) {
      throw new AdapterError(`${rowId} 缺少非空 source 或 target`);
    }
    if (target.includes('\n') || target.includes('\r')) {
      throw new AdapterError(`${rowId} 的 target 包含未转义换行`);
    }
    if (profileForQa && memoryForQa) {
      const rep = qaReport(source, target, profileForQa, memoryForQa.glossary, { controlPattern });
      if (rep.blocked) {
        throw new AdapterError(
          `QA 拦截（${rowId}）：${rep.findings.filter((f) => f.severity === 'error').map((f) => f.message).join('；')}`
        );
      }
    }
  }

  const outPatchDir = options.outPatchDir ? path.resolve(ws, options.outPatchDir) : wsPaths.patchDir;
  if (isSymlinkPath(outPatchDir)) {
    throw new AdapterError(`补丁输出目录不能是符号链接：${outPatchDir}`);
  }
  fs.mkdirSync(outPatchDir, { recursive: true });

  const gameDir = options.gameDir ? path.resolve(ws, options.gameDir) : ws;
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
      signal: options.signal,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const validated = validatePatchManifestBundle(outPatchDir);
  const addedUiAssets = mergeLocalizedUiAssetsIntoPatchDir(ws, outPatchDir, validated.artifacts);
  if (addedUiAssets.length > 0) {
    validated.artifacts.push(...addedUiAssets);
    validated.manifest.artifacts = validated.artifacts;
    atomicWriteFile(validated.manifestPath, JSON.stringify(validated.manifest, null, 2) + '\n');
  }

  const installPath = path.join(outPatchDir, 'install_patch.bat');
  const uninstallPath = path.join(outPatchDir, 'uninstall_patch.bat');

  if (isSymlinkPath(installPath) || isSymlinkPath(uninstallPath)) {
    throw new AdapterError('install_patch.bat / uninstall_patch.bat 不能是符号链接');
  }
  if (addedUiAssets.length > 0 || !fs.existsSync(installPath) || !fs.existsSync(uninstallPath)) {
    const { installBat, uninstallBat } = buildInstallBatchScripts(validated.artifacts);
    if (addedUiAssets.length > 0 || !fs.existsSync(installPath)) {
      atomicWriteFile(installPath, installBat, 'ascii');
    }
    if (addedUiAssets.length > 0 || !fs.existsSync(uninstallPath)) {
      atomicWriteFile(uninstallPath, uninstallBat, 'ascii');
    }
  }

  const manifestBytes = fs.readFileSync(validated.manifestPath);
  const createdAt =
    typeof validated.manifest.created_at === 'string' && validated.manifest.created_at.trim()
      ? validated.manifest.created_at
      : new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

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

function fileMatchesRule(filePath: string, rule: GameAdapterMatchRule): boolean {
  const exts = Array.isArray(rule.extensions)
    ? rule.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
    : [];
  const ext = path.extname(filePath).toLowerCase();
  if (exts.length > 0 && !exts.includes(ext)) return false;

  if (rule.magic_hex && rule.magic_hex.trim()) {
    const cleanHex = rule.magic_hex.trim().replace(/\s+/g, '').toLowerCase();
    if (!/^[0-9a-f]+$/.test(cleanHex) || cleanHex.length % 2 !== 0) return false;
    const expected = Buffer.from(cleanHex, 'hex');
    const offset = typeof rule.magic_offset === 'number' && rule.magic_offset >= 0 ? Math.floor(rule.magic_offset) : 0;
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(expected.length);
      const n = fs.readSync(fd, buf, 0, expected.length, offset);
      if (n < expected.length || !buf.equals(expected)) return false;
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
  return exts.length > 0 || Boolean(rule.magic_hex && rule.magic_hex.trim());
}

function workspaceMatchesAdapterRule(workspace: string, rule: GameAdapterMatchRule): boolean {
  const hasRule =
    (Array.isArray(rule.extensions) && rule.extensions.length > 0) ||
    Boolean(rule.magic_hex && rule.magic_hex.trim());
  if (!hasRule) return false;

  const MAX_SCAN = 2048;
  let seen = 0;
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
        if (fileMatchesRule(full, rule)) return true;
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
    const exactV2 =
      v2Adapters.find((a) => a.name.toLowerCase() === wanted) ??
      v2Adapters.find((a) => a.engine.toLowerCase() === wanted);
    if (exactV2) {
      if (!exactV2.verified) {
        throw new AdapterError(
          `适配器 ${exactV2.name} (${exactV2.tier}) SHA-256 完整性校验失败：${(exactV2.verificationErrors || []).join('；')}`
        );
      }
      return exactV2;
    }
  } else {
    for (const candidate of v2Adapters) {
      if (candidate.manifest?.match && workspaceMatchesAdapterRule(ws, candidate.manifest.match)) {
        if (!candidate.verified) {
          throw new AdapterError(
            `匹配到的适配器 ${candidate.name} (${candidate.tier}) SHA-256 完整性校验失败：${(candidate.verificationErrors || []).join('；')}`
          );
        }
        return candidate;
      }
    }
    // Single workspace-local v2 adapter without explicit match rules still applies to its own workspace.
    const wsLocal = v2Adapters.filter((a) => a.tier === 'workspace');
    if (wsLocal.length === 1) {
      return wsLocal[0];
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
