/**
 * v2 GameAdapter contract: 2-verb (`extract` + `build_patch`) game localization adapters,
 * 3-tier discovery (`workspace` -> `global` -> `repo`) with SHA-256 verification on
 * promoted tiers, safe `execFile` runner, transparent bridges for legacy 4-script skills
 * and builtin engines (`xp3`/`rpa`/`nsa`/`pe-zip`), and sanitized promotion.
 *
 * Pure TypeScript using Node standard modules only.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { config } from '../config.js';
import {
  CONTAINER_PATCH_PS1_NAME,
  ContainerPatchError,
  deriveContainerPatchId,
  normalizeAndValidateContainerPatches,
  type ContainerPatchSpec,
} from './container-patch.js';
import {
  BUILTIN_ARCHIVE_KINDS,
  scanWorkspace,
  skillBinding,
} from './archives.js';
import {
  DEFAULT_STAGE_EXCLUDE_DIRS,
  atomicWriteFile,
  buildSanitizedChildEnv,
  readJsonObjectSafe,
  renderJsonl,
  safeIsDir,
  safeIsFile,
  sha256Hex,
  stableJsonPretty,
  staysInside,
  toPosixRel as toPosix,
} from './fs-safe.js';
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
import {
  classifyVnScripts,
  unpackVnArchives,
  writebackLegacyOrBuiltinPatch,
} from './pipeline-ops.js';
import {
  loadPatchedFontManifest,
  resolveFontPatchScriptPath,
  resolvePatchedFontFile,
} from './fonts.js';
import {
  SCRIPT_OVERLAY_MODES,
  UI_ASSET_MODES,
  buildInstallBatchScripts,
  inspectPrimaryGameExe,
  isKeyCoveredWithPrefixes,
  mergeLocalizedUiAssetsIntoPatchDir,
  mergePatchedFontsIntoPatchDir,
  resolveInstallRelWithNestedPrefix,
  resolveNestedMergeContext,
  type PatchArtifactEntry,
  type PatchManifest,
  type ScriptOverlayMode,
  type UiAssetMode,
} from './patch-utils.js';
import {
  chooseProxyDllName,
  mergePatchIniSection,
  normalizeProxyDllName,
  readPeMachineArch,
  resolvePrebuiltProxyDll,
  type ProxyDllName,
} from './win32-proxy.js';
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
import { resolveReadyDirectSkill } from './fs-ops.js';
import {
  WORKSPACE_RESULTS_REL,
  resolveWorkspacePaths,
} from './workspace-paths.js';

export { SCRIPT_OVERLAY_MODES, UI_ASSET_MODES, type ScriptOverlayMode, type UiAssetMode };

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

export type GameAdapterMatchSpec = GameAdapterMatchRule | GameAdapterMatchRule[];

export interface GameAdapterManifest {
  schema: 2;
  name: string;
  engine: string;
  version?: string;
  author?: string;
  license?: string;
  homepage?: string;
  capabilities?: string[];
  script_overlay_mode?: ScriptOverlayMode;
  ui_asset_mode?: UiAssetMode;
  extends?: string;
  description?: string;
  match?: GameAdapterMatchSpec;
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
  extractMeta?: Record<string, unknown>;
}

export interface AdapterBuildPatchResult {
  adapter: ResolvedGameAdapter;
  patchDir: string;
  manifestPath: string;
  manifest: PatchManifest | Record<string, unknown>;
  artifacts: PatchArtifactEntry[];
  containerPatches?: ContainerPatchSpec[];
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
  'workspace', 'game_dir', 'local_path', 'direct_root', 'source_sample', 'source-sample', 'source_sha256', 'source-sha256',
]);
const SKIP_PROMOTE_NAMES = new Set(['__pycache__', '.pytest_cache', '.mypy_cache', '.git', '.DS_Store', 'Thumbs.db']);
const MATCH_SKIP_DIRS = new Set([
  ...DEFAULT_STAGE_EXCLUDE_DIRS, '.papercup_backup', 'papercup_backup', 'backup', 'backups',
]);
const ADAPTER_WRITE_OPTS = {
  onSymlink: (p: string) => new AdapterError(`拒绝写入符号链接：${p}`),
};
const ADAPTER_WRITE_ASCII_OPTS = { ...ADAPTER_WRITE_OPTS, encoding: 'ascii' as const };
const ADAPTER_CAPABILITY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ADAPTER_MAGIC_HEX_RE = /^[0-9a-fA-F]{2,64}$/;
const isoNowSec = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const normalizeRowId = (raw: unknown): string =>
  typeof raw === 'string' ? raw.trim() : typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : '';

function makeBuiltinAdapter(
  engine: string,
  archiveKind: string,
  archivePaths: string[],
  directory: string
): ResolvedGameAdapter {
  return {
    kind: 'builtin',
    tier: 'builtin',
    name: engine,
    engine,
    directory,
    verified: true,
    builtinEngine: { engine, archiveKind, archivePaths },
  };
}

function makeLegacySkillAdapter(
  tier: AdapterTier,
  skillName: string,
  engine: string,
  pipeline: 'skill' | 'direct' | 'builtin',
  directory: string
): ResolvedGameAdapter {
  return {
    kind: 'legacy_skill',
    tier,
    name: skillName,
    engine,
    directory,
    verified: true,
    legacySkill: { skillName, pipeline, directory },
  };
}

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
    if (!safeIsDir(resolved)) continue;
    const real = realpathSafe(resolved);
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(real);
    }
  }
  return out;
}

export function resolveRepoAdaptersDir(override?: string | null): string | null {
  if (override === null) return null;
  if (typeof override === 'string' && override.trim()) return path.resolve(override.trim());
  const envDir = (process.env.PAPERCUP_REPO_ADAPTERS_DIR || '').trim();
  if (envDir) return path.resolve(envDir);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..', '..', '..', 'adapters'),
    path.resolve(here, '..', '..', 'adapters'),
    path.resolve(process.cwd(), 'adapters'),
    path.resolve(process.cwd(), '..', 'adapters'),
  ];
  const hit = candidates.find(safeIsDir);
  return hit ? realpathSafe(hit) : null;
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
  const hit = candidates.find(safeIsDir);
  return hit ? realpathSafe(hit) : '';
}

function resolveFontPatchScriptSafe(): string {
  try {
    return resolveFontPatchScriptPath();
  } catch {
    return '';
  }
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
  for (const [field, allowed] of [
    ['script_overlay_mode', SCRIPT_OVERLAY_MODES],
    ['ui_asset_mode', UI_ASSET_MODES],
  ] as const) {
    if (
      parsed[field] !== undefined &&
      (typeof parsed[field] !== 'string' || !(allowed as readonly string[]).includes(String(parsed[field]).trim()))
    ) {
      errors.push(`${field} 必须是 ${allowed.join(' | ')} 之一（当前：${JSON.stringify(parsed[field])}）`);
    }
  }
  const validateSingleMatchRule = (rawRule: unknown, label: string): void => {
    if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
      errors.push(`${label} 必须是对象`);
      return;
    }
    const m = rawRule as Record<string, unknown>;
    if (
      m.extensions !== undefined &&
      (!Array.isArray(m.extensions) ||
        m.extensions.length === 0 ||
        !m.extensions.every((e) => typeof e === 'string' && Boolean(e.trim()) && !/[/\\]/.test(e)))
    ) {
      errors.push(`${label}.extensions 必须是不含路径分隔符的非空扩展名数组`);
    }
    for (const listField of ['filenames', 'companion_files'] as const) {
      const val = m[listField];
      if (
        val !== undefined &&
        (!Array.isArray(val) || val.length === 0 || !val.every((f) => typeof f === 'string' && Boolean(f.trim()) && !/[/\\]/.test(f)))
      ) {
        errors.push(`${label}.${listField} 必须是不含路径分隔符的非空文件名数组`);
      }
    }
    if (
      m.magic_hex !== undefined &&
      (typeof m.magic_hex !== 'string' || !ADAPTER_MAGIC_HEX_RE.test(m.magic_hex.trim()) || m.magic_hex.trim().length % 2 !== 0)
    ) {
      errors.push(`${label}.magic_hex 必须是偶数长度十六进制魔数字符串`);
    }
    if (
      m.magic_hex_any !== undefined &&
      (!Array.isArray(m.magic_hex_any) ||
        m.magic_hex_any.length === 0 ||
        !m.magic_hex_any.every((h) => typeof h === 'string' && ADAPTER_MAGIC_HEX_RE.test(h.trim()) && h.trim().length % 2 === 0))
    ) {
      errors.push(`${label}.magic_hex_any 必须是偶数长度十六进制魔数非空数组`);
    }
    if (
      m.magic_offset !== undefined &&
      (typeof m.magic_offset !== 'number' || !Number.isInteger(m.magic_offset) || m.magic_offset < 0)
    ) {
      errors.push(`${label}.magic_offset 必须是非负整数`);
    }
    if (
      m.priority !== undefined &&
      (typeof m.priority !== 'number' || !Number.isInteger(m.priority) || m.priority < -100 || m.priority > 100)
    ) {
      errors.push(`${label}.priority 必须是 -100..100 范围内的整数`);
    }
  };
  if (parsed.match !== undefined) {
    if (Array.isArray(parsed.match)) {
      if (parsed.match.length === 0) {
        errors.push('match 为数组时必须至少包含一条匹配规则');
      } else {
        parsed.match.forEach((branch, idx) => validateSingleMatchRule(branch, `match[${idx}]`));
      }
    } else {
      validateSingleMatchRule(parsed.match, 'match');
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
  if (!safeIsDir(adapterDir)) {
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
      const integrity = tier === 'workspace' ? { ok: true, errors: [] as string[] } : verifyAdapterDirectoryIntegrity(realDir, manifest);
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
      'script_overlay_mode',
      'ui_asset_mode',
      'description',
      'match',
      'control_pattern',
      'default_exe',
      'custom_installer',
      'notes',
      'sha256_files',
    ],
    delivery_capability_fields: {
      script_overlay_mode: 'Optional: "loose_files" (default) | "archive_overlay" | "replace_archive" — declares how runtime scripts are overlaid',
      ui_asset_mode: 'Optional: "platform_loose" (default) | "adapter_packed" — declares whether UI images are merged loose by platform or packed by adapter',
    },
    match_fields: {
      note: 'match accepts either a single rule object or a non-empty array of alternative rule objects (OR matching, e.g. packed archive branch OR loose-files branch); fields within each rule are AND-ed.',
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
      PAPERCUP_FONT_FAMILY:
        'Resolved private/custom font family name from .papercup/data/vn/fonts/manifest.json (private_family / family_name) when staged, so adapters can update engine font configs without hardcoding Microsoft YaHei',
      PAPERCUP_UI_LOCALIZE_MANIFEST:
        'Path to .papercup/data/vn/ui-localize/manifest.json (staged localized UI assets) for adapters with ui_asset_mode="adapter_packed"',
      PAPERCUP_GAME_ROOT_REL:
        'Relative POSIX path from workspace root to nested game root when applicable (empty/omitted for workspace root)',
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
      PAPERCUP_SCENE_JUMP_OVERLAY_DIR:
        'Smoke-only temporary override directory (e.g. .papercup/tmp/scene-jump) passed ONLY when sceneJumpOverlayDir is explicitly provided by smoke probe building; NEVER set during official build_patch/release. Archive adapters pack matching files into the smoke overlay archive and emit scene_jump_overlay_handled / scene_jump_overlay_consumed in patch_manifest.json',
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
      optional_manifest_fields: [
        'container_patches',
        'hook',
        'ui_localize_handled',
        'ui_localize_consumed',
        'fonts_handled',
        'fonts_consumed',
        'scene_jump_overlay_handled',
        'scene_jump_overlay_consumed',
      ],
      extract_stdout_meta:
        'Optional: extract may print a single-line JSON summary object to stdout (e.g. script_dialect, archive_fonts, archive_bitmap_fonts); Paper Cup surfaces it automatically as extractMeta in vn_adapter_verify and vn_adapter_run(action="extract").',
      container_patches_contract: {
        purpose:
          'Preferred zero-bloat mechanism for monolithic archives without native overlay loading (e.g. Electron resources/app.asar or large proprietary containers). Distributes only KB-level modified entries and patches the container in-place at install time while backing up ONLY original header + replaced entries (zero full-archive .bak disk doubling).',
        supported_formats: ['asar', 'custom'],
        item_fields: {
          id: 'Optional safe identifier (auto-derived from target_rel if omitted)',
          target_rel: 'Game-root-relative path to target container (e.g. resources/app.asar)',
          format: '"asar" (built-in streaming TS + zero-dependency PS 5.1 engine) | "custom" (adapter-bundled PS1 handler)',
          entries: 'Non-empty array of { patch_rel, entry_path, action: "replace"|"add", sha256, bytes }',
          patcher_rel: 'Required for format="custom": patch-relative path to self-contained .ps1 script implementing -Action apply|restore -GameDir -PatchDir -TargetRel -BackupDir -SpecPath',
          patcher_sha256: 'Optional/verified 64-hex SHA-256 of patcher_rel',
        },
        rules: [
          'When container_patches is non-empty, artifacts may be empty ([]).',
          'NEVER bundle multi-GB repacked app.asar into patch/files/ or back up a full copy (.bak) of the target container; Oracle 1 enforces an anti-bloat gate rejecting full-container backups.',
          'For ASAR entries marked "unpacked": true in the original header, patch <target>.unpacked/<entry_path> as a regular artifacts[] replace_file entry instead.',
        ],
      },
      action_rule:
        'Use action="replace" ONLY when the target file already exists as a loose file on disk at install_rel; use action="add" for newly added files or loose-file overrides of files that originally live inside an archive.',
      note: 'format must be "papercup-delta-patch" (omitted format is normalized; mismatched non-empty strings are rejected). patch_rel must point inside out_patch_dir (e.g. files/...); install_rel is relative to game root; "bytes" is canonical ("size_bytes" also accepted). Unless custom_installer=true, Paper Cup automatically generates safe SHA-256-verified install_patch.bat, uninstall_patch.bat, and (when container_patches is non-empty) patch_containers.ps1.',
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
          'Old engine hardcodes Shift-JIS IsSJISLeadByte (0x81-0x9F / 0xE0-0xFC) or breaks on GBK 0xA1-0xDF -> keep Shift-JIS byte shell via vn_patch_font(remapMode="sjis_fullwidth_slots") + char_remap.json["char_map"] + optional private PCupFont proxy load (codepage=0, charset=128 via RuntimeAssembler).',
        C_hybrid_structured:
          'Structured scripts with Shift-JIS syntax delimiters/commands + free dialogue payloads -> preserve outer syntax bytes in CP932 while handling display text via Pathway A or B.',
      },
    },
  };
}

const PROTECTED_ADAPTER_ENV_KEYS = new Set([
  'PATH', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL',
  'USERPROFILE', 'HOME', 'SYSTEMDRIVE', 'PATHEXT', 'PYTHONIOENCODING', 'PYTHONDONTWRITEBYTECODE',
  'PAPERCUP_WORKSPACE', 'PAPERCUP_ADAPTER_DIR', 'PAPERCUP_TOOLS_DIR', 'PAPERCUP_PYTHON',
  'PAPERCUP_WIN32_PROXY_DIR', 'PAPERCUP_FONT_PATCH_SCRIPT', 'PAPERCUP_UI_LOCALIZE_MANIFEST',
  'PAPERCUP_SCENE_JUMP_OVERLAY_DIR',
]);
const SENSITIVE_ENV_KEY_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE)/i;
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function buildSanitizedAdapterEnv(params: {
  workspace: string;
  adapterDir: string;
  toolsDir: string;
  extraEnv?: Record<string, string>;
  sceneJumpOverlayDir?: string;
}): Record<string, string> {
  const env = buildSanitizedChildEnv({
    PYTHONDONTWRITEBYTECODE: '1',
    PAPERCUP_WORKSPACE: params.workspace,
    PAPERCUP_ADAPTER_DIR: params.adapterDir,
    PAPERCUP_TOOLS_DIR: params.toolsDir,
    PAPERCUP_PYTHON: config.pythonPath,
    PAPERCUP_WIN32_PROXY_DIR: resolveWin32ProxyBinDir(),
    PAPERCUP_FONT_PATCH_SCRIPT: resolveFontPatchScriptSafe(),
    PAPERCUP_UI_LOCALIZE_MANIFEST: resolveWorkspacePaths(params.workspace).uiLocalizeManifestFile,
    ...(params.sceneJumpOverlayDir ? { PAPERCUP_SCENE_JUMP_OVERLAY_DIR: params.sceneJumpOverlayDir } : {}),
  });
  if (params.extraEnv) {
    for (const [rawKey, rawVal] of Object.entries(params.extraEnv)) {
      const k = rawKey.trim();
      if (!k || !VALID_ENV_KEY_RE.test(k)) throw new AdapterError(`非法的适配器环境变量名：${rawKey}`);
      if (SENSITIVE_ENV_KEY_RE.test(k)) throw new AdapterError(`禁止通过 extraEnv 注入敏感环境变量：${k}`);
      if (!PROTECTED_ADAPTER_ENV_KEYS.has(k.toUpperCase()) && typeof rawVal === 'string') env[k] = rawVal;
    }
  }
  return env;
}

function resolveWorkspaceCharRemapPath(workspace: string): string | null {
  const remapPath = path.join(resolveWorkspacePaths(workspace).fontsDataDir, 'char_remap.json');
  return safeIsFile(remapPath) ? remapPath : null;
}

interface ResolvedWorkspaceFontEntry {
  installRel: string;
  patchedRel: string;
  privateFamily: string;
  requiresProxyLoad: boolean;
  mode?: string;
  sha256: string;
  bytes: number;
  rawEntry: ReturnType<typeof loadPatchedFontManifest>['entries'][number] | null;
}

function readWorkspacePatchedFontEntries(workspace: string): ResolvedWorkspaceFontEntry[] {
  const manifestPath = resolveWorkspacePaths(workspace).fontsManifestFile;
  const raw = readJsonObjectSafe<Record<string, unknown>>(manifestPath, MAX_MANIFEST_BYTES);
  const rawEntries = raw && Array.isArray(raw.entries) ? raw.entries : [];
  if (!rawEntries.length) return [];

  const parsedEntries = loadPatchedFontManifest(workspace).entries;
  const parsedByInstall = new Map(parsedEntries.map((ent) => [normInstallRelKey(ent.install_rel), ent]));

  const out: ResolvedWorkspaceFontEntry[] = [];
  for (const item of rawEntries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const installRel = typeof rec.install_rel === 'string' ? toPosix(rec.install_rel.trim()) : '';
    const patchedRel = typeof rec.patched_rel === 'string' ? toPosix(rec.patched_rel.trim()) : '';
    if (!installRel || !patchedRel) continue;
    const rawPrivate = [rec.private_family, rec.family_name, rec.css_family]
      .find((v): v is string => typeof v === 'string' && Boolean(v.trim()))
      ?.trim() ?? '';
    const requiresProxyLoad = rec.requires_proxy_load === true;
    const parsed = parsedByInstall.get(normInstallRelKey(installRel)) ?? null;
    out.push({
      installRel,
      patchedRel,
      privateFamily: rawPrivate || (requiresProxyLoad ? 'PCupFont' : ''),
      requiresProxyLoad,
      mode: typeof rec.mode === 'string' ? rec.mode.trim().toLowerCase() : parsed?.mode,
      sha256: typeof rec.sha256 === 'string' ? rec.sha256.trim().toLowerCase() : parsed?.sha256 ?? '',
      bytes: typeof rec.bytes === 'number' && Number.isFinite(rec.bytes) ? rec.bytes : parsed?.bytes ?? 0,
      rawEntry: parsed,
    });
  }
  return out;
}

/**
 * Resolve the active private/custom font family name from `.papercup/data/vn/fonts/manifest.json`
 * (`private_family` / `family_name` / `css_family`, prioritizing `requires_proxy_load=true` entries)
 * so v2 `build_patch` adapters can update engine font configs without hardcoding `Microsoft YaHei`.
 */
export function resolveWorkspaceFontFamily(workspace: string): string | null {
  const entries = readWorkspacePatchedFontEntries(workspace);
  const sanitizeFamily = (val: string): string | null => val.replace(/[\r\n\x00]/g, '').trim() || null;
  const pick = (pred: (e: ResolvedWorkspaceFontEntry) => boolean, fallback = ''): string | null => {
    for (const ent of entries) {
      if (!pred(ent)) continue;
      const fam = sanitizeFamily(ent.privateFamily || fallback);
      if (fam) return fam;
    }
    return null;
  };
  return (
    pick((e) => e.requiresProxyLoad && e.mode !== 'subset', 'PCupFont') ??
    pick((e) => e.mode !== 'subset' && Boolean(e.privateFamily)) ??
    pick((e) => Boolean(e.privateFamily))
  );
}

function resolveWorkspaceRuntimeAdapterEnv(
  workspace: string,
  phase: 'extract' | 'build_patch',
  callerExtraEnv?: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  const extractMode = (callerExtraEnv?.PAPERCUP_EXTRACT_MODE || '').trim().toLowerCase();
  if (phase === 'build_patch' || extractMode === 'verify_readback') {
    const remapPath = resolveWorkspaceCharRemapPath(workspace);
    if (remapPath) {
      out.PAPERCUP_CHAR_REMAP_PATH = remapPath;
    }
  }
  if (phase === 'build_patch') {
    const fontFamily = resolveWorkspaceFontFamily(workspace);
    if (fontFamily) {
      out.PAPERCUP_FONT_FAMILY = fontFamily;
    }
  }
  return out;
}

/**
 * Resolve declarative script overlay and UI asset delivery modes for a resolved game adapter,
 * with safe backwards-compatible defaults (`loose_files` / `platform_loose`) when omitted.
 */
export function resolveGameAdapterDeliveryModes(
  adapter: ResolvedGameAdapter | null | undefined
): {
  scriptOverlayMode: ScriptOverlayMode;
  uiAssetMode: UiAssetMode;
} {
  if (!adapter) {
    return { scriptOverlayMode: 'loose_files', uiAssetMode: 'platform_loose' };
  }
  if (adapter.kind === 'v2') {
    const manifest = adapter.manifest;
    const rawOverlay = manifest?.script_overlay_mode;
    let scriptOverlayMode: ScriptOverlayMode;
    if (rawOverlay && (SCRIPT_OVERLAY_MODES as readonly string[]).includes(rawOverlay)) {
      scriptOverlayMode = rawOverlay;
    } else {
      const caps = new Set((manifest?.capabilities ?? []).map((c) => c.trim().toLowerCase()));
      if (caps.has('incremental_overlay')) {
        scriptOverlayMode = 'archive_overlay';
      } else if (caps.has('encrypted_archive')) {
        scriptOverlayMode = 'replace_archive';
      } else {
        scriptOverlayMode = 'loose_files';
      }
    }

    const rawUiMode = manifest?.ui_asset_mode;
    let uiAssetMode: UiAssetMode;
    if (rawUiMode && (UI_ASSET_MODES as readonly string[]).includes(rawUiMode)) {
      uiAssetMode = rawUiMode;
    } else {
      const caps = new Set((manifest?.capabilities ?? []).map((c) => c.trim().toLowerCase()));
      uiAssetMode = caps.has('ui_image_codec') ? 'adapter_packed' : 'platform_loose';
    }
    return { scriptOverlayMode, uiAssetMode };
  }
  if (adapter.kind === 'builtin') {
    const archiveKind = (adapter.builtinEngine?.archiveKind || '').trim().toLowerCase();
    if (archiveKind === 'rpa' || archiveKind === RPGMAKER_ARCHIVE_KIND) {
      return { scriptOverlayMode: 'loose_files', uiAssetMode: 'platform_loose' };
    }
    if (archiveKind === 'xp3') {
      return { scriptOverlayMode: 'archive_overlay', uiAssetMode: 'platform_loose' };
    }
    return { scriptOverlayMode: 'replace_archive', uiAssetMode: 'platform_loose' };
  }
  const pipeline = adapter.legacySkill?.pipeline ?? 'skill';
  return {
    scriptOverlayMode: pipeline === 'direct' ? 'loose_files' : 'replace_archive',
    uiAssetMode: 'platform_loose',
  };
}

function hasTraversalSegments(token: string): boolean {
  const parts = token.replace(/\\/g, '/').split('/');
  return parts.some((p) => p === '..');
}

function assertPlaceholderSubpath(
  rawToken: string,
  expandedOut: string,
  rootDir: string,
  rootLabel: string,
  checkStaysInside: boolean
): string {
  if (hasTraversalSegments(rawToken)) throw new AdapterError(`适配器命令包含越界路径：${rawToken}`);
  const normOut = path.resolve(expandedOut);
  const normRoot = checkStaysInside ? realpathSafe(rootDir) : path.resolve(rootDir);
  if (normOut !== normRoot) {
    const rel = path.relative(normRoot, normOut);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new AdapterError(`适配器参数越界离开 ${rootLabel}：${rawToken}`);
    }
    if (checkStaysInside) staysInside(normRoot, rel);
    if (isSymlinkPath(normOut)) throw new AdapterError(`适配器参数引用符号链接：${rawToken}`);
  }
  return normOut;
}

function resolveCommandArgToken(
  rawToken: string,
  subs: Record<string, string>,
  adapterDir: string,
  toolsDir: string
): string {
  if (rawToken.includes('\x00')) throw new AdapterError('适配器命令参数包含非法 NUL 字节');
  let out = rawToken;
  for (const [k, v] of Object.entries(subs)) out = out.split(k).join(v);
  if (out.includes('\x00')) throw new AdapterError('适配器命令展开后包含非法 NUL 字节');
  if (rawToken.includes('{adapter_dir}')) return assertPlaceholderSubpath(rawToken, out, adapterDir, 'adapter_dir', true);
  if (rawToken.includes('{tools_dir}')) return assertPlaceholderSubpath(rawToken, out, toolsDir, 'tools_dir', false);
  if (!rawToken.startsWith('{') && (rawToken.includes('/') || rawToken.includes('\\')) && hasTraversalSegments(rawToken)) {
    throw new AdapterError(`适配器命令包含路径穿越（..）：${rawToken}`);
  }
  return out;
}

function resolveSafeWorkspaceTarget(ws: string, rawInput: string, label: string, kind: 'dir' | 'file'): string {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.includes('\x00')) throw new AdapterError(`${label} 路径不合法：${rawInput}`);
  const lexicalTarget = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(ws, trimmed);
  const lexicalRel = path.relative(ws, lexicalTarget);
  if (!lexicalRel || lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
    throw new AdapterError(`${label} 必须位于工作区内且不得越界：${rawInput}`);
  }
  let cur = ws;
  for (const seg of lexicalRel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    if (isSymlinkPath(cur)) throw new AdapterError(`${label} 不能包含符号链接：${rawInput}`);
  }
  let resolved: string;
  try {
    resolved = staysInside(ws, lexicalRel);
  } catch {
    throw new AdapterError(`${label} 必须位于工作区内且不得越界：${rawInput}`);
  }
  if (kind === 'dir') {
    if (!safeIsDir(resolved)) throw new AdapterError(`${label} 目录不存在或是符号链接：${rawInput}`);
    return realpathSafe(resolved);
  }
  if (!safeIsFile(resolved)) throw new AdapterError(`${label} 文件不存在或是符号链接：${rawInput}`);
  return resolved;
}

function resolveValidatedSceneJumpOverlayDir(ws: string, rawDir?: string): string | undefined {
  return rawDir?.trim() ? resolveSafeWorkspaceTarget(ws, rawDir, 'sceneJumpOverlayDir', 'dir') : undefined;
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
  /** Smoke-only scene-jump overlay directory (ONLY honored in phase="build_patch", validated inside workspace). */
  sceneJumpOverlayDir?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string }> {
  const ws = realpathSafe(params.workspace);
  const { adapter } = params;
  if (adapter.kind !== 'v2' || !adapter.manifest) {
    throw new AdapterError(`适配器 ${adapter.name} 不是 v2 命令适配器`);
  }
  if (!safeIsDir(adapter.directory)) {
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
  if (!safeIsDir(absGameDir)) {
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
    if (!safeIsFile(executable)) {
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

  const validatedSceneJumpDir =
    params.phase === 'build_patch'
      ? resolveValidatedSceneJumpOverlayDir(ws, params.sceneJumpOverlayDir)
      : undefined;

  const env = buildSanitizedAdapterEnv({
    workspace: ws,
    adapterDir: adapter.directory,
    toolsDir,
    sceneJumpOverlayDir: validatedSceneJumpDir,
    extraEnv: {
      ...resolveWorkspaceRuntimeAdapterEnv(ws, params.phase, params.extraEnv),
      ...(params.extraEnv ?? {}),
    },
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

function parseJsonlObjectLines(
  raw: string,
  label: string,
  onRecord: (rec: Record<string, unknown>, id: string, lineNo: number) => void
): void {
  const seenIds = new Set<string>();
  raw.split(/\r?\n/).forEach((line, idx) => {
    if (!line.trim()) return;
    const lineNo = idx + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new AdapterError(`${label}第 ${lineNo} 行不是合法 JSON：${(err as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AdapterError(`${label}第 ${lineNo} 行必须是 JSON 对象`);
    }
    const rec = parsed as Record<string, unknown>;
    const id =
      typeof rec.id === 'string'
        ? rec.id.trim()
        : typeof rec.id === 'number' && Number.isFinite(rec.id)
          ? String(rec.id)
          : '';
    if (!id) throw new AdapterError(`${label}第 ${lineNo} 行缺少非空 id`);
    if (seenIds.has(id)) throw new AdapterError(`${label}存在重复 id：${id}`);
    seenIds.add(id);
    onRecord(rec, id, lineNo);
  });
}

export function parseAndValidateCorpusJsonl(corpusPath: string): AdapterCorpusRow[] {
  if (!safeIsFile(corpusPath)) {
    throw new AdapterError(`语料文件不存在或是符号链接：${corpusPath}`);
  }
  const st = fs.statSync(corpusPath);
  if (st.size <= 0 || st.size > MAX_CORPUS_BYTES) {
    throw new AdapterError(`语料文件为空或超过大小上限：${corpusPath}`);
  }
  const raw = fs.readFileSync(corpusPath, 'utf8').replace(/^\uFEFF/, '');
  const rows: AdapterCorpusRow[] = [];
  parseJsonlObjectLines(raw, 'extract 输出', (rec, _id, lineNo) => {
    rows.push(parseSingleCorpusRecord(rec, lineNo, 'extract 输出', false));
  });
  if (rows.length === 0) throw new AdapterError('extract 未输出任何有效文本行');
  return rows;
}

function countNonEmptyJsonlRows(filePath: string): number {
  if (!safeIsFile(filePath)) return 0;
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim()).length;
}

export function defaultFallbackLocalizationProfile(): LocalizationProfile {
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
  return { glossary: {}, persona: {}, lessons: [], personaErrors: [] };
}

function normInstallRelKey(rel: string): string {
  const cleaned = toPosix(rel);
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function parseSingleCorpusRecord(
  rec: Record<string, unknown>,
  lineNo: number,
  label: string,
  stripExclude = true
): AdapterCorpusRow {
  const id =
    typeof rec.id === 'string'
      ? rec.id.trim()
      : typeof rec.id === 'number' && Number.isFinite(rec.id)
        ? String(rec.id)
        : '';
  if (!id) throw new AdapterError(`${label} 第 ${lineNo} 行缺少非空 id`);

  const source = typeof rec.source === 'string' ? rec.source : '';
  if (!source.trim()) throw new AdapterError(`${label} 第 ${lineNo} 行 (${id}) source 为空`);
  if (CONTROL_GARBAGE_RE.test(source)) {
    throw new AdapterError(`${label} 第 ${lineNo} 行 (${id}) source 包含 NUL 或二进制控制字符`);
  }

  const rawKind = typeof rec.kind === 'string' ? rec.kind.trim().toLowerCase() : '';
  if (!rawKind) throw new AdapterError(`${label} 第 ${lineNo} 行 (${id}) 缺少非空 kind`);

  const rawTrack = typeof rec.track === 'string' ? rec.track.trim().toLowerCase() : '';
  const track: TrackName =
    rawTrack === 'scenario' || rawTrack === 'ui' ? rawTrack : rawKind === 'say' ? 'scenario' : 'ui';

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

  const cleanedRec: Record<string, unknown> = { ...rec };
  if (stripExclude) delete cleanedRec._exclude;
  return {
    ...cleanedRec,
    id,
    file: relFile,
    line: lineNum,
    scene: typeof rec.scene === 'string' ? rec.scene : '',
    speaker: typeof rec.speaker === 'string' ? rec.speaker : '',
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
  if (!safeIsFile(corpusPath)) {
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

  parseJsonlObjectLines(raw, 'extension extract 输出', (rec, id, lineNo) => {
    if (rec._exclude !== undefined && typeof rec._exclude !== 'boolean') {
      throw new AdapterError(`extension extract 输出第 ${lineNo} 行 (${id}) _exclude 必须是布尔值`);
    }
    if (rec._exclude === true) {
      excludedIds.add(id);
      return;
    }
    if (rec._override !== undefined && typeof rec._override !== 'boolean') {
      throw new AdapterError(`extension extract 输出第 ${lineNo} 行 (${id}) _override 必须是布尔值`);
    }
    if (rec._override === true) explicitOverrideIds.add(id);
    const cleanRec = rec._override !== undefined ? { ...rec } : rec;
    if ('_override' in cleanRec) delete cleanRec._override;
    rows.push(parseSingleCorpusRecord(cleanRec, lineNo, 'extension extract 输出'));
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

  if (wanted === 'rpgmaker-mv' || wanted === 'rpgmaker-mz' || wanted === 'rpgmaker' || wanted === RPGMAKER_ARCHIVE_KIND) {
    const rpgm = detectRpgMakerProject(realGame, { scanPluginClues: false });
    if (rpgm && (wanted === 'rpgmaker' || wanted === RPGMAKER_ARCHIVE_KIND || wanted === rpgm.engine.toLowerCase())) {
      return makeBuiltinAdapter(rpgm.engine, RPGMAKER_ARCHIVE_KIND, [rpgm.systemJsonRel], realGame);
    }
    return null;
  }

  const scan = scanWorkspace(realGame, homeDir ?? null);
  const builtinHits = scan.hits.filter(
    (h) => BUILTIN_ARCHIVE_KINDS.has(h.kind) && (h.engine.toLowerCase() === wanted || h.kind.toLowerCase() === wanted)
  );
  if (builtinHits.length > 0) {
    return makeBuiltinAdapter(builtinHits[0].engine, builtinHits[0].kind, builtinHits.map((h) => h.path), realGame);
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
    if (!safeIsFile(fp)) continue;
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

const MAX_EXTRACT_META_BYTES = 32 * 1024;

/**
 * Parse an optional JSON summary object emitted to stdout by a v2 adapter's `extract` phase
 * (e.g. `archive_fonts`, `archive_bitmap_fonts`, `script_dialect`). Engine-agnostic and bounded.
 */
export function parseAdapterExtractStdoutMeta(
  stdout: string | undefined | null
): Record<string, unknown> | undefined {
  if (!stdout || typeof stdout !== 'string') return undefined;
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith('{') || !line.endsWith('}') || Buffer.byteLength(line, 'utf8') > MAX_EXTRACT_META_BYTES) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON log lines
    }
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && Buffer.byteLength(trimmed, 'utf8') <= MAX_EXTRACT_META_BYTES) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON stdout
    }
  }
  return undefined;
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
}): Promise<{ rows: AdapterCorpusRow[]; extractMeta?: Record<string, unknown> }> {
  const { workspace, baseAdapter, gameDir, outBaseCorpusPath, homeDir, oracleHomeDir, extraEnv, signal } = params;

  if (baseAdapter.kind === 'v2') {
    const cmdRes = await runAdapterCommand({
      workspace,
      adapter: baseAdapter,
      phase: 'extract',
      gameDir,
      outCorpus: outBaseCorpusPath,
      homeDir,
      extraEnv,
      signal,
    });
    return {
      rows: parseAndValidateCorpusJsonl(outBaseCorpusPath),
      extractMeta: parseAdapterExtractStdoutMeta(cmdRes.stdout),
    };
  }

  if (baseAdapter.kind === 'builtin' && baseAdapter.builtinEngine?.archiveKind === RPGMAKER_ARCHIVE_KIND) {
    const extracted = extractRpgMakerCorpus(gameDir);
    const rows: AdapterCorpusRow[] = extracted.rows.map((r) => ({
      ...r,
      track: r.track === 'scenario' || r.track === 'ui' ? r.track : r.kind === 'say' ? 'scenario' : 'ui',
    }));
    atomicWriteFile(outBaseCorpusPath, renderJsonl(rows), ADAPTER_WRITE_OPTS);
    return { rows };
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
  atomicWriteFile(outBaseCorpusPath, renderJsonl(rows), ADAPTER_WRITE_OPTS);
  return { rows };
}

export interface ComposedExtractRowsResult {
  baseAdapter: ResolvedGameAdapter;
  baseRows: AdapterCorpusRow[];
  mergedRows: AdapterCorpusRow[];
  owners: Record<string, AdapterRowOwner>;
  excludedCount: number;
  extractMeta?: Record<string, unknown>;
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
    const baseExtracted = await extractSingleBaseAdapterRows({
      workspace: params.workspace,
      baseAdapter,
      gameDir: params.gameDir,
      outBaseCorpusPath: baseCorpusPath,
      homeDir: params.homeDir,
      oracleHomeDir: params.oracleHomeDir,
      extraEnv: params.extraEnv,
      signal: params.signal,
    });
    const baseRows = baseExtracted.rows;

    const extCmdRes = await runAdapterCommand({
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
    const extMeta = parseAdapterExtractStdoutMeta(extCmdRes.stdout);
    const mergedExtractMeta =
      baseExtracted.extractMeta || extMeta
        ? { ...(baseExtracted.extractMeta ?? {}), ...(extMeta ?? {}) }
        : undefined;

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
      ...(mergedExtractMeta ? { extractMeta: mergedExtractMeta } : {}),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function readAdapterOwnersManifest(workspace: string): AdapterOwnersManifest | null {
  const ownersPath = path.join(resolveWorkspacePaths(realpathSafe(workspace)).buildDir, ADAPTER_OWNERS_FILENAME);
  const raw = readJsonObjectSafe<Record<string, unknown>>(ownersPath, MAX_CORPUS_BYTES);
  if (
    !raw ||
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
    if (v === 'base' || v === 'extension') owners[k] = v;
  }
  return { schema: 1, adapter: raw.adapter, base: raw.base, owners };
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
  sceneJumpOverlayDir?: string;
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
        atomicWriteFile(baseTranslatedPath, renderJsonl(baseRows), ADAPTER_WRITE_OPTS);
        await runAdapterCommand({
          workspace: ws,
          adapter: baseAdapter,
          phase: 'build_patch',
          gameDir: params.gameDir,
          translatedJsonl: baseTranslatedPath,
          outPatchDir: basePatchDir,
          homeDir: params.homeDir,
          extraEnv: params.extraEnv,
          sceneJumpOverlayDir: params.sceneJumpOverlayDir,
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
          atomicWriteFile(workPaths.resultsTrackFile(tr), renderJsonl(outTrRows), ADAPTER_WRITE_OPTS);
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
          ].join('\n'),
          ADAPTER_WRITE_OPTS
        );
        await writebackLegacyOrBuiltinPatch(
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
      atomicWriteFile(extTranslatedPath, renderJsonl(extRows), ADAPTER_WRITE_OPTS);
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
        sceneJumpOverlayDir: params.sceneJumpOverlayDir,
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
            if (safeIsFile(path.join(params.gameDir, ...prefixed.split('/')))) {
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

    interface StagedContainerPatch {
      id: string;
      target_rel: string;
      format: ContainerPatchSpec['format'];
      patcherSourceDir?: string;
      patcher_rel?: string;
      entriesByPath: Map<string, { sourceDir: string; entry: ContainerPatchSpec['entries'][number] }>;
      orderedEntries: string[];
    }
    const mergedContainers = new Map<string, StagedContainerPatch>();
    const orderedContainerKeys: string[] = [];
    const addContainerLayer = (layerDir: string, layerContainers: readonly ContainerPatchSpec[]) => {
      for (const cp of layerContainers) {
        const key = normInstallRelKey(cp.target_rel);
        let group = mergedContainers.get(key);
        if (!group) {
          group = {
            id: cp.id,
            target_rel: cp.target_rel,
            format: cp.format,
            patcherSourceDir: cp.patcher_rel ? layerDir : undefined,
            patcher_rel: cp.patcher_rel,
            entriesByPath: new Map(),
            orderedEntries: [],
          };
          mergedContainers.set(key, group);
          orderedContainerKeys.push(key);
        } else {
          if (group.format !== cp.format) {
            throw new AdapterError(
              `组合适配器对同一容器「${cp.target_rel}」声明了冲突的 format（${group.format} vs ${cp.format}）`
            );
          }
          if (cp.patcher_rel) {
            group.patcherSourceDir = layerDir;
            group.patcher_rel = cp.patcher_rel;
          }
        }
        for (const ent of cp.entries) {
          if (!group.entriesByPath.has(ent.entry_path)) {
            group.orderedEntries.push(ent.entry_path);
          }
          group.entriesByPath.set(ent.entry_path, { sourceDir: layerDir, entry: ent });
        }
      }
    };
    if (baseValidated) addContainerLayer(basePatchDir, baseValidated.containerPatches);
    if (extValidated) addContainerLayer(extPatchDir, extValidated.containerPatches);

    if (orderedKeys.length === 0 && orderedContainerKeys.length === 0) {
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
      atomicWriteFile(dstAbs, buf, ADAPTER_WRITE_OPTS);
      finalArtifacts.push({
        ...item.entry,
        patch_rel: canonicalPatchRel,
        sha256: sha256Hex(buf),
        bytes: buf.length,
      });
    }

    const finalContainerPatches: ContainerPatchSpec[] = [];
    for (const key of orderedContainerKeys) {
      const group = mergedContainers.get(key)!;
      const stagedEntries: ContainerPatchSpec['entries'] = [];
      for (const ep of group.orderedEntries) {
        const item = group.entriesByPath.get(ep)!;
        const srcAbs = staysInside(item.sourceDir, item.entry.patch_rel);
        const dstAbs = staysInside(params.outPatchDir, item.entry.patch_rel);
        const buf = fs.readFileSync(srcAbs);
        atomicWriteFile(dstAbs, buf, ADAPTER_WRITE_OPTS);
        stagedEntries.push({
          ...item.entry,
          sha256: sha256Hex(buf),
          bytes: buf.length,
        });
      }
      let patcherSha256: string | undefined;
      if (group.patcher_rel && group.patcherSourceDir) {
        const pSrc = staysInside(group.patcherSourceDir, group.patcher_rel);
        const pDst = staysInside(params.outPatchDir, group.patcher_rel);
        const pBuf = fs.readFileSync(pSrc);
        atomicWriteFile(pDst, pBuf, ADAPTER_WRITE_OPTS);
        patcherSha256 = sha256Hex(pBuf);
      }
      finalContainerPatches.push({
        id: group.id,
        target_rel: group.target_rel,
        format: group.format,
        entries: stagedEntries,
        ...(group.patcher_rel ? { patcher_rel: group.patcher_rel, patcher_sha256: patcherSha256 } : {}),
      });
    }

    // Preserve custom installer scripts from extension patch dir when custom_installer === true
    if (params.adapter.manifest?.custom_installer === true && extValidated) {
      for (const batName of ['install_patch.bat', 'uninstall_patch.bat']) {
        const srcBat = path.join(extPatchDir, batName);
        if (safeIsFile(srcBat)) {
          atomicWriteFile(path.join(params.outPatchDir, batName), fs.readFileSync(srcBat), ADAPTER_WRITE_OPTS);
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
    const mergedSceneJumpConsumed = unionStringLists(
      baseManifestMeta.scene_jump_overlay_consumed,
      extManifestMeta.scene_jump_overlay_consumed
    );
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
      ...(baseManifestMeta.scene_jump_overlay_handled === true ||
      extManifestMeta.scene_jump_overlay_handled === true
        ? { scene_jump_overlay_handled: true }
        : {}),
      ...(mergedSceneJumpConsumed ? { scene_jump_overlay_consumed: mergedSceneJumpConsumed } : {}),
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
      ...(finalContainerPatches.length > 0 ? { container_patches: finalContainerPatches } : {}),
    };
    atomicWriteFile(
      path.join(params.outPatchDir, 'patch_manifest.json'),
      JSON.stringify(mergedManifest, null, 2) + '\n',
      ADAPTER_WRITE_OPTS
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
    if (safeIsFile(ownersPath)) {
      try {
        fs.rmSync(ownersPath, { force: true });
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
  let extractMeta: Record<string, unknown> | undefined;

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
    extractMeta = composed.extractMeta;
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
      const cmdRes = await runAdapterCommand({
        workspace: ws,
        adapter,
        phase: 'extract',
        gameDir,
        outCorpus: corpusPath,
        homeDir: options.homeDir,
        extraEnv: effectiveExtraEnv,
        signal: options.signal,
      });
      extractMeta = parseAdapterExtractStdoutMeta(cmdRes.stdout);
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

  atomicWriteFile(scenarioPath, scenarioText, ADAPTER_WRITE_OPTS);
  atomicWriteFile(uiPath, uiText, ADAPTER_WRITE_OPTS);
  if (ownersManifest) {
    atomicWriteFile(ownersPath, JSON.stringify(ownersManifest, null, 2) + '\n', ADAPTER_WRITE_OPTS);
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
  atomicWriteFile(manifestPath, stableJsonPretty(manifestPayload), ADAPTER_WRITE_OPTS);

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
    ...(extractMeta ? { extractMeta } : {}),
  };
}

export function validatePatchManifestBundle(patchDir: string): {
  manifestPath: string;
  manifest: Record<string, unknown>;
  artifacts: PatchArtifactEntry[];
  containerPatches: ContainerPatchSpec[];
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
  let containerPatches: ContainerPatchSpec[] = [];
  if (manifest.container_patches !== undefined) {
    try {
      containerPatches = normalizeAndValidateContainerPatches(absPatchDir, manifest.container_patches);
    } catch (err) {
      const msg = err instanceof ContainerPatchError ? err.message : (err as Error).message;
      throw new AdapterError(`patch_manifest.json container_patches 校验失败：${msg}`);
    }
  }
  if (manifest.artifacts.length === 0 && containerPatches.length === 0) {
    throw new AdapterError('patch_manifest.json artifacts 与 container_patches 均为空，拒绝空补丁');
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

  if (containerPatches.length > 0) {
    manifest.container_patches = containerPatches;
  }

  return { manifestPath, manifest, artifacts, containerPatches };
}

function resolveWorkspaceTranslatedJsonl(ws: string, rawInput: string): string {
  const resolved = resolveSafeWorkspaceTarget(ws, rawInput, 'translatedJsonl', 'file');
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

export interface RuntimeAssemblerOptions {
  workspace: string;
  patchDir: string;
  gameDir: string;
  manifest: Record<string, unknown>;
  artifacts: PatchArtifactEntry[];
  engineRootRel?: string;
  origCheckDir?: string;
  stripInstallPrefix?: string;
  proxyBinDir?: string | null;
  homeDir?: string | null;
}

export interface RuntimeAssemblerResult {
  assembled: boolean;
  mode: 'none' | 'win32_proxy' | 'win32_proxy_font_only';
  addedArtifacts: PatchArtifactEntry[];
  updatedArtifacts: PatchArtifactEntry[];
  fontFamily?: string;
  fontFile?: string;
  proxyDll?: ProxyDllName;
  configFile?: string;
}

function appendChangedFileIfArray(manifest: Record<string, unknown>, installRel: string): void {
  if (!Array.isArray(manifest.changed_files)) return;
  const list = manifest.changed_files as unknown[];
  const key = normInstallRelKey(installRel);
  const exists = list.some((item) => typeof item === 'string' && normInstallRelKey(item) === key);
  if (!exists) {
    list.push(installRel);
  }
}

function findExistingIniArtifactIndex(
  artifacts: readonly PatchArtifactEntry[],
  rawConfigFile?: unknown
): number {
  if (typeof rawConfigFile === 'string' && rawConfigFile.trim()) {
    const cfgKey = normInstallRelKey(rawConfigFile.trim());
    const exactIdx = artifacts.findIndex((a) => normInstallRelKey(a.install_rel) === cfgKey);
    if (exactIdx >= 0) return exactIdx;
  }
  const kindIdx = artifacts.findIndex(
    (a) => a.kind === 'hook_config' || path.posix.basename(toPosix(a.install_rel)).toLowerCase() === 'papercup_patch.ini'
  );
  return kindIdx;
}

function findExistingProxyArtifactIndex(
  artifacts: readonly PatchArtifactEntry[],
  proxyInstallRel: string,
  proxyDllName: ProxyDllName
): number {
  const targetKey = normInstallRelKey(proxyInstallRel);
  const exactIdx = artifacts.findIndex((a) => normInstallRelKey(a.install_rel) === targetKey);
  if (exactIdx >= 0) return exactIdx;
  const dllLower = proxyDllName.toLowerCase();
  return artifacts.findIndex(
    (a) =>
      a.kind === 'hook_proxy' &&
      path.posix.basename(toPosix(a.install_rel)).toLowerCase() === dllLower
  );
}

/**
 * Unified post-build RuntimeAssembler decoupling Win32 proxy DLL injection,
 * `papercup_patch.ini` composition, and private font (`AddFontResourceExW(FR_PRIVATE)`)
 * wiring from individual engine adapters:
 *
 * 1. Path B / pure font-load mode (`hook.needed !== true` or `mode === 'win32_proxy_font_only'`
 *    with a staged `requires_proxy_load=true` font): emits matching-arch proxy DLL +
 *    `papercup_patch.ini` (`codepage=0`, `charset=128`, `font_name=<private_family>`,
 *    `font_file=<rel_font>`, `force_font_name=1`, `enable_width_compat=0`) without
 *    touching CP932 decoding (`hookCp=FALSE`, `hookWidth=FALSE`, `hookGdi=TRUE`).
 * 2. Path A + private font (`hook.needed === true` with a staged `requires_proxy_load=true`
 *    font): merges `font_file`, `font_name=<private_family>`, and `force_font_name=1`
 *    cleanly into `papercup_patch.ini` while preserving adapter codepage/charset settings,
 *    and bundles the matching-arch proxy DLL if missing.
 * 3. Hook-only (`hook.needed === true`, `mode === 'win32_proxy'`, no private font):
 *    ensures `papercup_patch.ini` and matching-arch proxy DLL are bundled if omitted by
 *    the adapter; acts as a no-op if already present.
 */
export function assemblePostBuildRuntime(options: RuntimeAssemblerOptions): RuntimeAssemblerResult {
  const ws = realpathSafe(options.workspace);
  const patchDir = path.resolve(options.patchDir);
  const origCheckDir = options.origCheckDir ? realpathSafe(options.origCheckDir) : ws;
  const gameDir = path.resolve(options.gameDir);

  const rawHook =
    options.manifest.hook &&
    typeof options.manifest.hook === 'object' &&
    !Array.isArray(options.manifest.hook)
      ? ({ ...(options.manifest.hook as Record<string, unknown>) } as Record<string, unknown>)
      : null;

  const hookNeeded = rawHook?.needed === true;
  const rawHookMode = typeof rawHook?.mode === 'string' ? rawHook.mode.trim().toLowerCase() : 'none';
  const isExplicitFontOnly = rawHookMode === 'win32_proxy_font_only';
  const isWin32ProxyHook = hookNeeded && (rawHookMode === 'win32_proxy' || rawHookMode === '' || rawHookMode === 'none');

  const fontEntries = readWorkspacePatchedFontEntries(ws);
  const proxyFontEntry =
    fontEntries.find((ent) => ent.requiresProxyLoad && ent.mode !== 'subset') ?? null;

  if (!proxyFontEntry && !isWin32ProxyHook && !isExplicitFontOnly) {
    return {
      assembled: false,
      mode: 'none',
      addedArtifacts: [],
      updatedArtifacts: [],
    };
  }

  const mergeCtx = resolveNestedMergeContext(ws, options.artifacts, {
    gameDir,
    engineRootRel: options.engineRootRel,
    manifest: options.manifest,
    origCheckDir,
    stripInstallPrefix: options.stripInstallPrefix,
  });

  const addedArtifacts: PatchArtifactEntry[] = [];
  const updatedArtifacts: PatchArtifactEntry[] = [];
  const recordStagedArtifact = (
    kind: PatchArtifactEntry['kind'],
    installRel: string,
    patchRel: string,
    buf: Buffer,
    action: 'add' | 'replace',
    sha256 = sha256Hex(buf)
  ): PatchArtifactEntry => {
    const art: PatchArtifactEntry = { kind, patch_rel: patchRel, install_rel: installRel, action, sha256, bytes: buf.length };
    options.artifacts.push(art);
    addedArtifacts.push(art);
    appendChangedFileIfArray(options.manifest, installRel);
    return art;
  };
  const origRelAction = (installRel: string): 'add' | 'replace' =>
    safeIsFile(path.join(origCheckDir, ...installRel.split('/'))) ? 'replace' : 'add';

  // Resolve or stage the private font artifact when requires_proxy_load=true
  let stagedFontInstallRel = '';
  let privateFontFamily = '';
  if (proxyFontEntry) {
    privateFontFamily = (proxyFontEntry.privateFamily || 'PCupFont').replace(/[\r\n\x00]/g, '').trim() || 'PCupFont';
    const rawInstallRel = proxyFontEntry.installRel;
    const rawBaseLower = path.posix.basename(rawInstallRel).toLowerCase();
    const existingArtKeys = new Set(options.artifacts.map((a) => normInstallRelKey(a.install_rel)));
    const { installRel: resolvedFontInstallRel } = resolveInstallRelWithNestedPrefix(
      rawInstallRel,
      mergeCtx.origCheckDir,
      mergeCtx.diskProbePrefixes,
      mergeCtx.confirmedEngineRootRel,
      mergeCtx.stripPrefix
    );

    const matchedFontArtifact =
      options.artifacts.find((a) =>
        isKeyCoveredWithPrefixes(
          rawInstallRel,
          resolvedFontInstallRel,
          new Set([toPosix(a.install_rel).toLowerCase()]),
          mergeCtx.dedupPrefixes,
          mergeCtx.stripPrefix,
          true
        )
      ) ??
      options.artifacts.find(
        (a) =>
          (a.kind === 'font_patch' || (a.kind as string) === 'font' || (a.kind as string) === 'file') &&
          path.posix.basename(toPosix(a.install_rel)).toLowerCase() === rawBaseLower
      );

    if (matchedFontArtifact) {
      stagedFontInstallRel = toPosix(matchedFontArtifact.install_rel);
    } else if (options.manifest.fonts_handled !== true && proxyFontEntry.rawEntry) {
      const srcFont = resolvePatchedFontFile(ws, proxyFontEntry.rawEntry);
      if (srcFont && !existingArtKeys.has(normInstallRelKey(resolvedFontInstallRel))) {
        const fontPatchRel = `files/${resolvedFontInstallRel}`;
        const dstFont = staysInside(patchDir, fontPatchRel);
        if (!isSymlinkPath(dstFont)) {
          fs.mkdirSync(path.dirname(dstFont), { recursive: true });
          fs.copyFileSync(srcFont, dstFont);
          recordStagedArtifact('font_patch', resolvedFontInstallRel, fontPatchRel, fs.readFileSync(dstFont), 'add');
          stagedFontInstallRel = resolvedFontInstallRel;
        }
      }
    }
    if (!stagedFontInstallRel && safeIsFile(path.join(patchDir, 'files', ...resolvedFontInstallRel.split('/')))) {
      stagedFontInstallRel = resolvedFontInstallRel;
    }
  }

  const hasActiveProxyFont = Boolean(proxyFontEntry && stagedFontInstallRel);
  if (!hasActiveProxyFont && !isWin32ProxyHook) {
    return {
      assembled: false,
      mode: 'none',
      addedArtifacts,
      updatedArtifacts,
    };
  }

  // Resolve target EXE, architecture, and EXE directory
  let targetExeRel: string | null =
    typeof rawHook?.target_exe === 'string' && rawHook.target_exe.trim()
      ? toPosix(rawHook.target_exe.trim())
      : null;
  let inspectedArch: 'x86' | 'x64' | 'unknown' = 'unknown';

  if (!targetExeRel) {
    try {
      const inspected = inspectPrimaryGameExe(origCheckDir, { homeDir: options.homeDir });
      if (inspected.exeRel) {
        let rel = toPosix(inspected.exeRel);
        if (mergeCtx.stripPrefix && hasLeadingRelPrefix(rel, mergeCtx.stripPrefix)) {
          const stripped = rel.slice(mergeCtx.stripPrefix.length + 1);
          if (stripped) rel = stripped;
        } else if (
          options.engineRootRel &&
          !mergeCtx.stripPrefix &&
          !hasLeadingRelPrefix(rel, options.engineRootRel) &&
          !fs.existsSync(path.join(ws, ...rel.split('/'))) &&
          fs.existsSync(path.join(gameDir, ...rel.split('/')))
        ) {
          rel = prependRelPrefixIfMissing(rel, options.engineRootRel);
        }
        targetExeRel = rel;
        inspectedArch = inspected.arch;
      }
    } catch {
      targetExeRel = null;
    }
  }

  let absTargetExe: string | null = null;
  if (targetExeRel) {
    const exeParts = targetExeRel.split('/');
    const candidates = [
      path.join(origCheckDir, ...exeParts),
      path.join(gameDir, ...exeParts),
      path.join(ws, ...exeParts),
    ];
    if (options.engineRootRel && hasLeadingRelPrefix(targetExeRel, options.engineRootRel)) {
      const stripped = targetExeRel.slice(toPosix(options.engineRootRel).replace(/\/+$/g, '').length + 1);
      if (stripped) {
        candidates.push(path.join(gameDir, ...stripped.split('/')));
      }
    }
    for (const cand of candidates) {
      if (safeIsFile(cand)) {
        absTargetExe = cand;
        break;
      }
    }
  }

  let targetArch: 'x86' | 'x64' | 'unknown' =
    rawHook?.target_arch === 'x86' || rawHook?.target_arch === 'x64'
      ? rawHook.target_arch
      : inspectedArch;
  if (targetArch === 'unknown' && absTargetExe) {
    targetArch = readPeMachineArch(absTargetExe);
  }

  const rawExeDir = targetExeRel ? toPosix(path.posix.dirname(targetExeRel)) : '';
  let exeDirRel = rawExeDir && rawExeDir !== '.' ? rawExeDir : '';
  if (!exeDirRel && mergeCtx.confirmedEngineRootRel && !mergeCtx.stripPrefix) {
    exeDirRel = mergeCtx.confirmedEngineRootRel;
  }

  const fontFileRelForIni = hasActiveProxyFont
    ? exeDirRel
      ? path.posix.relative(exeDirRel, stagedFontInstallRel)
      : stagedFontInstallRel
    : undefined;

  const isPureFontLoadMode = hasActiveProxyFont && (!hookNeeded || isExplicitFontOnly);
  const effectiveMode: 'win32_proxy' | 'win32_proxy_font_only' = isPureFontLoadMode
    ? 'win32_proxy_font_only'
    : 'win32_proxy';

  const existingIniIdx = findExistingIniArtifactIndex(options.artifacts, rawHook?.config_file);
  const existingIniArt = existingIniIdx >= 0 ? options.artifacts[existingIniIdx] : null;
  const iniInstallRel = existingIniArt
    ? toPosix(existingIniArt.install_rel)
    : exeDirRel
      ? `${exeDirRel}/papercup_patch.ini`
      : 'papercup_patch.ini';
  const iniPatchRel = existingIniArt ? toPosix(existingIniArt.patch_rel) : `files/${iniInstallRel}`;

  const rawEncoding =
    options.manifest.encoding &&
    typeof options.manifest.encoding === 'object' &&
    !Array.isArray(options.manifest.encoding)
      ? (options.manifest.encoding as Record<string, unknown>)
      : null;
  const encodingTarget = typeof rawEncoding?.target === 'string' ? rawEncoding.target.trim().toLowerCase() : '';

  // Determine whether INI needs to be created or updated
  const shouldWriteIni = isPureFontLoadMode || hasActiveProxyFont || !existingIniArt;
  if (shouldWriteIni) {
    let existingIniContent: string | null = null;
    if (existingIniArt) {
      try {
        const existingIniAbs = staysInside(patchDir, existingIniArt.patch_rel);
        if (safeIsFile(existingIniAbs)) existingIniContent = fs.readFileSync(existingIniAbs, 'utf8');
      } catch {
        existingIniContent = null;
      }
    }

    let iniUpdates: Record<string, string | number | boolean | undefined>;
    if (isPureFontLoadMode) {
      iniUpdates = {
        codepage: 0,
        charset: 128,
        font_name: privateFontFamily,
        font_file: fontFileRelForIni,
        force_font_name: true,
        enable_width_compat: false,
      };
    } else if (hasActiveProxyFont && existingIniContent) {
      // Path A + private font: preserve adapter codepage/charset/enable_width_compat and cleanly merge font_name + font_file
      iniUpdates = {
        font_name: privateFontFamily,
        font_file: fontFileRelForIni,
        force_font_name: true,
      };
    } else {
      const codepage =
        typeof rawHook?.codepage === 'number' && Number.isFinite(rawHook.codepage)
          ? rawHook.codepage
          : encodingTarget === 'gb18030'
            ? 54936
            : 936;
      const charset =
        typeof rawHook?.charset === 'number' && Number.isFinite(rawHook.charset)
          ? rawHook.charset
          : 134;
      const fontName = hasActiveProxyFont
        ? privateFontFamily
        : typeof rawHook?.font_name === 'string' && rawHook.font_name.trim()
          ? rawHook.font_name.trim()
          : 'Microsoft YaHei';
      const forceFont = hasActiveProxyFont ? true : rawHook?.force_font_name !== false;
      const widthCompat = rawHook?.enable_width_compat !== false;
      iniUpdates = {
        codepage,
        charset,
        font_name: fontName,
        ...(fontFileRelForIni ? { font_file: fontFileRelForIni } : {}),
        force_font_name: forceFont,
        enable_width_compat: widthCompat,
      };
    }

    const nextIniContent = mergePatchIniSection(existingIniContent, iniUpdates);
    const nextIniBuf = Buffer.from(nextIniContent, 'utf8');
    const nextIniSha = sha256Hex(nextIniBuf);
    const iniDstAbs = staysInside(patchDir, iniPatchRel);

    if (existingIniArt) {
      if (existingIniArt.sha256.toLowerCase() !== nextIniSha || existingIniArt.bytes !== nextIniBuf.length) {
        atomicWriteFile(iniDstAbs, nextIniBuf, ADAPTER_WRITE_OPTS);
        existingIniArt.sha256 = nextIniSha;
        existingIniArt.bytes = nextIniBuf.length;
        updatedArtifacts.push(existingIniArt);
      }
    } else {
      atomicWriteFile(iniDstAbs, nextIniBuf, ADAPTER_WRITE_OPTS);
      recordStagedArtifact('hook_config', iniInstallRel, iniPatchRel, nextIniBuf, origRelAction(iniInstallRel), nextIniSha);
    }
  }

  // Ensure matching-arch proxy DLL is bundled
  const proxyDllName = normalizeProxyDllName(rawHook?.proxy_dll) ?? chooseProxyDllName(absTargetExe);
  const proxyInstallRel = exeDirRel ? `${exeDirRel}/${proxyDllName}` : proxyDllName;
  let proxyBundled = findExistingProxyArtifactIndex(options.artifacts, proxyInstallRel, proxyDllName) >= 0;

  if (!proxyBundled) {
    const resolvedProxy = resolvePrebuiltProxyDll(targetArch, proxyDllName, { binDir: options.proxyBinDir });
    if (resolvedProxy) {
      const proxyPatchRel = `files/${proxyInstallRel}`;
      const proxyBuf = fs.readFileSync(resolvedProxy.path);
      atomicWriteFile(staysInside(patchDir, proxyPatchRel), proxyBuf, ADAPTER_WRITE_OPTS);
      recordStagedArtifact('hook_proxy', proxyInstallRel, proxyPatchRel, proxyBuf, origRelAction(proxyInstallRel), resolvedProxy.sha256);
      proxyBundled = true;
    }
  }

  const assembled = addedArtifacts.length > 0 || updatedArtifacts.length > 0 || isPureFontLoadMode;
  const resultBase: RuntimeAssemblerResult = {
    assembled,
    mode: effectiveMode,
    addedArtifacts,
    updatedArtifacts,
    ...(hasActiveProxyFont ? { fontFamily: privateFontFamily, fontFile: fontFileRelForIni } : {}),
    proxyDll: proxyDllName,
    configFile: iniInstallRel,
  };
  if (!assembled) return resultBase;

  // Persist synchronized manifest.hook metadata
  options.manifest.hook = isPureFontLoadMode
    ? {
        ...(rawHook ?? {}),
        needed: true,
        mode: 'win32_proxy_font_only',
        phase: proxyBundled ? 'phase2_proxy_bundled' : 'phase1_config_ready',
        proxy_dll: proxyDllName,
        proxy_bundled: proxyBundled,
        codepage: 0,
        charset: 128,
        font_name: privateFontFamily,
        font_file: fontFileRelForIni,
        force_font_name: true,
        enable_width_compat: false,
        config_file: iniInstallRel,
        target_exe: targetExeRel,
        target_arch: targetArch,
        note: `RuntimeAssembler: pure private font proxy load (${privateFontFamily} via ${fontFileRelForIni}, codepage=0, charset=128) preserving CP932 decoding.`,
      }
    : {
        ...(rawHook ?? {}),
        needed: true,
        mode: rawHookMode && rawHookMode !== 'none' ? rawHook!.mode : 'win32_proxy',
        phase: proxyBundled ? 'phase2_proxy_bundled' : (rawHook?.phase ?? 'phase1_config_ready'),
        proxy_dll: proxyDllName,
        proxy_bundled: proxyBundled,
        ...(hasActiveProxyFont ? { font_name: privateFontFamily, font_file: fontFileRelForIni, force_font_name: true } : {}),
        config_file: iniInstallRel,
        ...(targetExeRel ? { target_exe: targetExeRel } : {}),
        ...(targetArch !== 'unknown' ? { target_arch: targetArch } : {}),
      };

  return resultBase;
}

export const RuntimeAssembler = Object.freeze({
  assemble: assemblePostBuildRuntime,
});

/**
 * Shared post-`build_patch` font + UI asset + runtime proxy auto-merge pipeline used
 * identically by both `runAdapterBuildPatchForWorkspace` (`adapter.ts`) and
 * `verifyAdapterStatic` (`oracles.ts`).
 *
 * Honors adapter opt-out / consumed contracts (`ui_localize_handled`, `ui_localize_consumed`,
 * `merged_ui_install_rels`, `fonts_handled`, `fonts_consumed`), resolves nested `engineRootRel`
 * prefixes, routes RPG Maker MV/MZ projects through `.rpgmvp`/`.png_` encryption + dedup,
 * and invokes `RuntimeAssembler` to assemble Win32 proxy DLL + `papercup_patch.ini` when
 * private font loading (`requires_proxy_load=true`) or proxy hook delivery is needed.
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
  proxyBinDir?: string | null;
  homeDir?: string | null;
  skipRuntimeAssembly?: boolean;
}): {
  addedFonts: PatchArtifactEntry[];
  addedUiAssets: PatchArtifactEntry[];
  runtimeAssembly: RuntimeAssemblerResult;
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
      const dedupArtifacts: PatchArtifactEntry[] = [...params.artifacts];
      const prefixToStrip = params.engineRootRel || params.stripInstallPrefix || '';
      const stripLen = prefixToStrip.replace(/\/+$/g, '').length + 1;
      const stripIfPrefixed = (rel: string): string =>
        prefixToStrip && hasLeadingRelPrefix(rel, prefixToStrip) ? toPosix(rel).slice(stripLen) : '';
      const pushDummyUi = (rel: string) =>
        dedupArtifacts.push({ kind: 'ui_asset', patch_rel: `files/${rel}`, install_rel: rel, action: 'add', sha256: '', bytes: 0 });
      if (prefixToStrip) {
        for (const art of params.artifacts) {
          const stripped = stripIfPrefixed(art.install_rel);
          if (stripped) dedupArtifacts.push({ ...art, install_rel: stripped });
        }
      }
      for (const rel of collectManifestConsumedUiRels(params.manifest)) {
        pushDummyUi(rel);
        const stripped = stripIfPrefixed(rel);
        if (stripped) pushDummyUi(stripped);
      }
      const rawRpgmUi = mergeRpgMakerLocalizedUiAssets(ws, params.patchDir, dedupArtifacts, {
        gameDir: params.gameDir,
        detection: rpgmDetection,
      });
      addedUiAssets =
        params.engineRootRel && !params.stripInstallPrefix
          ? rawRpgmUi.map((art) => ({ ...art, install_rel: prependRelPrefixIfMissing(art.install_rel, params.engineRootRel!) }))
          : rawRpgmUi;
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

  const runtimeAssembly: RuntimeAssemblerResult = params.skipRuntimeAssembly
    ? { assembled: false, mode: 'none', addedArtifacts: [], updatedArtifacts: [] }
    : assemblePostBuildRuntime({
        workspace: ws,
        patchDir: params.patchDir,
        gameDir: params.gameDir,
        manifest: params.manifest,
        artifacts: params.artifacts,
        engineRootRel: params.engineRootRel,
        origCheckDir: params.origCheckDir,
        stripInstallPrefix: params.stripInstallPrefix,
        proxyBinDir: params.proxyBinDir,
        homeDir: params.homeDir,
      });

  return {
    addedFonts,
    addedUiAssets,
    runtimeAssembly,
    addedCount:
      addedFonts.length +
      addedUiAssets.length +
      runtimeAssembly.addedArtifacts.length +
      runtimeAssembly.updatedArtifacts.length,
  };
}

function sumManifestTrackCounts(ws: string): number | undefined {
  let hasCounts = false;
  let total = 0;
  for (const track of TRACKS) {
    const expected = manifestTrackCount(ws, track);
    if (expected !== null && expected >= 0) {
      hasCounts = true;
      total += expected;
    }
  }
  return hasCounts ? total : undefined;
}

function collectRawPatchRows(
  ws: string,
  wsPaths: ReturnType<typeof resolveWorkspacePaths>,
  isPartial: boolean,
  rawTranslatedJsonl: string,
  hasStagedAssets: boolean
): Array<Record<string, unknown>> {
  const rawRows: Array<Record<string, unknown>> = [];
  if (isPartial && rawTranslatedJsonl) {
    rawRows.push(...readCustomPartialTranslatedJsonl(resolveWorkspaceTranslatedJsonl(ws, rawTranslatedJsonl)));
    if (!rawRows.length && !hasStagedAssets) {
      throw new AdapterError(`translatedJsonl 不包含任何有效译文行：${rawTranslatedJsonl}`);
    }
    return rawRows;
  }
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
    } else if (safeIsFile(resPath)) {
      rawRows.push(...readResultsJsonl(resPath).map((r) => ({ ...r, track: r.track || track })));
    }
  }
  if (!rawRows.length && !hasStagedAssets) {
    throw new AdapterError(`${WORKSPACE_RESULTS_REL}/ 目录下没有任何译文，无法构建补丁`);
  }
  return rawRows;
}

function pickRowTargetText(row: Record<string, unknown>, allowAliasFields: boolean): string {
  if (typeof row.target === 'string' && row.target.trim()) return row.target;
  if (allowAliasFields && typeof row.translated === 'string' && row.translated.trim()) return row.translated;
  if (allowAliasFields && typeof row.translation === 'string' && row.translation.trim()) return row.translation;
  return typeof row.target === 'string' ? row.target : '';
}

function runRowQaCheck(
  rowId: string,
  source: string,
  target: string,
  profileForQa: LocalizationProfile | null,
  memoryForQa: ProjectMemory | null,
  controlPattern: string | null | undefined,
  skipLengthQa?: boolean
): void {
  if (!profileForQa || !memoryForQa) return;
  const effProfile = skipLengthQa === true ? { ...profileForQa, maxLenRatio: 0, maxLenAbs: 0 } : profileForQa;
  const rep = qaReport(source, target, effProfile, memoryForQa.glossary, { controlPattern });
  if (rep.blocked) {
    throw new AdapterError(`QA 拦截（${rowId}）：${rep.findings.filter((f) => f.severity === 'error').map((f) => f.message).join('；')}`);
  }
}

function writeLastPatchMetaFile(
  lastPatchFile: string,
  manifestPath: string,
  patchDir: string,
  manifestObj: Record<string, unknown>
): void {
  const createdAt =
    typeof manifestObj.created_at === 'string' && manifestObj.created_at.trim()
      ? manifestObj.created_at
      : isoNowSec();
  atomicWriteFile(
    lastPatchFile,
    JSON.stringify({ manifest_path: manifestPath, patch_dir: patchDir, sha256: sha256Hex(fs.readFileSync(manifestPath)), created_at: createdAt }, null, 2) + '\n',
    ADAPTER_WRITE_OPTS
  );
}

export function computeSafeSubdirRel(baseDir: string, targetDir: string): string {
  const raw = path.relative(baseDir, path.resolve(targetDir)).replace(/\\/g, '/');
  return raw && raw !== '.' && !raw.startsWith('..') && !path.isAbsolute(raw) ? raw.replace(/^\/+|\/+$/g, '') : '';
}

export function validateControlPatternField(
  raw: unknown,
  label: string,
  makeError: (msg: string) => Error = (msg) => new AdapterError(msg)
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    const actualKind = Array.isArray(raw) ? 'array' : raw === null ? 'null' : typeof raw;
    throw makeError(
      `${label} 的 control_pattern 必须是单个正则表达式字符串（当前类型为 ${actualKind}，不可为数组、对象或其他非字符串类型；请使用 "|" 合并多个正则而非传数组或对象）`
    );
  }
  return raw.trim() ? raw : undefined;
}

function buildBuiltinPatchResult(
  adapter: ResolvedGameAdapter,
  res: { patch_dir?: unknown; manifest_path?: unknown; install_script?: unknown; uninstall_script?: unknown },
  fallbackPatchDir: string,
  lastPatchPath: string,
  mutateManifest?: (m: PatchManifest) => void
): AdapterBuildPatchResult {
  const patchDir = String(res.patch_dir || fallbackPatchDir);
  const manifestPath = String(res.manifest_path || path.join(patchDir, 'patch_manifest.json'));
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')) as PatchManifest;
  if (mutateManifest) mutateManifest(manifest);
  return {
    adapter,
    patchDir,
    manifestPath,
    manifest,
    artifacts: Array.isArray(manifest.artifacts) ? manifest.artifacts : [],
    installScript: String(res.install_script || path.join(patchDir, 'install_patch.bat')),
    uninstallScript: String(res.uninstall_script || path.join(patchDir, 'uninstall_patch.bat')),
    lastPatchPath,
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
    /** Smoke-only scene-jump overlay dir (NEVER set during official build_patch / release). */
    sceneJumpOverlayDir?: string;
    signal?: AbortSignal;
  } = {}
): Promise<AdapterBuildPatchResult> {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const isPartial = options.partial === true;
  const rawTranslatedJsonl = options.translatedJsonl?.trim() || '';
  const validatedSceneJumpOverlayDir = resolveValidatedSceneJumpOverlayDir(ws, options.sceneJumpOverlayDir);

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
      const manifestTotalCountBuiltin = sumManifestTrackCounts(ws);
      const hasStagedAssetsBuiltin = hasWorkspaceStagedPatchAssets(ws, { includeSubsetFonts: true });
      const rawBuiltinRows = collectRawPatchRows(ws, wsPaths, true, rawTranslatedJsonl, hasStagedAssetsBuiltin);

      const loadedProfBuiltin = loadProfile(ws);
      const configuredProf = loadedProfBuiltin.configured && loadedProfBuiltin.profile ? loadedProfBuiltin.profile : null;
      const profileBuiltin = configuredProf ?? defaultFallbackLocalizationProfile();
      const memoryBuiltin = configuredProf ? loadProfileMemory(ws, homeDirForBuiltin, configuredProf) : defaultFallbackProjectMemory();
      const controlPatternBuiltin = resolveWorkspaceControlPattern(ws, homeDirForBuiltin, adapter.engine);

      const overrideRows: RpgMakerOverrideRow[] = [];
      for (const row of rawBuiltinRows) {
        const rowId = String(row.id || '未知段落');
        if (row.ok === false) throw new AdapterError(`${rowId} 标记 ok=false，拒绝构建补丁`);
        const source = typeof row.source === 'string' ? row.source : '';
        const target = pickRowTargetText(row, true);
        if (CONTROL_GARBAGE_RE.test(source) || CONTROL_GARBAGE_RE.test(target)) {
          throw new AdapterError(`${rowId} 的 target 包含 NUL 或二进制控制字符`);
        }
        if (!source.trim() || !target.trim() || target === source) continue;
        runRowQaCheck(rowId, source, target, configuredProf, memoryBuiltin, controlPatternBuiltin, options.skipLengthQa);
        overrideRows.push({
          id: rowId,
          file: String(row.file ?? ''),
          source,
          target: target.replace(/\r\n/g, '\\n').replace(/\r|\n/g, '\\n'),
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

      return buildBuiltinPatchResult(adapter, builtBuiltin, outPatchDirBuiltin, wsPaths.lastPatchFile, (manifestObj) => {
        manifestObj.scope = 'partial';
        manifestObj.translated_count = overrideRows.length;
        if (manifestTotalCountBuiltin !== undefined) manifestObj.total_count = manifestTotalCountBuiltin;
        const mPath = String(builtBuiltin.manifest_path || path.join(outPatchDirBuiltin, 'patch_manifest.json'));
        const pDir = String(builtBuiltin.patch_dir || outPatchDirBuiltin);
        atomicWriteFile(mPath, JSON.stringify(manifestObj, null, 2) + '\n', ADAPTER_WRITE_OPTS);
        writeLastPatchMetaFile(wsPaths.lastPatchFile, mPath, pDir, manifestObj as unknown as Record<string, unknown>);
      });
    }
    const res = await writebackLegacyOrBuiltinPatch(ws, { dest: options.outPatchDir, homeDir: options.homeDir }, options.signal);
    return buildBuiltinPatchResult(adapter, res, wsPaths.patchDir, wsPaths.lastPatchFile);
  }

  const homeDir = options.homeDir === undefined ? resolveHomeDir() : options.homeDir;
  const manifestTotalCount = sumManifestTrackCounts(ws);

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
    isPartial &&
    (Boolean(validatedSceneJumpOverlayDir) ||
      hasWorkspaceStagedPatchAssets(ws, { includeSubsetFonts: isRpgMakerComposedOrTarget }));

  const rawRows = collectRawPatchRows(ws, wsPaths, isPartial, rawTranslatedJsonl, hasStagedAssets);

  const loadedProf = loadProfile(ws);
  const controlPattern =
    validateControlPatternField(adapter.manifest?.control_pattern, `适配器 ${adapter.name}`) ||
    validateControlPatternField(resolvedBase?.manifest?.control_pattern, `基础适配器 ${resolvedBase?.name ?? 'base'}`) ||
    resolveWorkspaceControlPattern(ws, homeDir, resolvedBase?.engine || adapter.engine);
  const profileForQa = loadedProf.configured && loadedProf.profile ? loadedProf.profile : null;
  const memoryForQa = profileForQa ? loadProfileMemory(ws, homeDir, profileForQa) : null;

  const trackRows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i];
    const rowId = normalizeRowId(row.id);
    if (!rowId) throw new AdapterError(`第 ${i + 1} 行缺少非空 id，拒绝构建补丁`);
    if (isPartial) {
      if (row.ok === false) throw new AdapterError(`${rowId} 显式标记 ok=false，拒绝构建补丁`);
    } else if (row.ok !== true) {
      throw new AdapterError(`${rowId} 未标记 ok=true，拒绝构建补丁`);
    }
    const source = typeof row.source === 'string' ? row.source : '';
    const target = pickRowTargetText(row, isPartial);
    if (CONTROL_GARBAGE_RE.test(source) || CONTROL_GARBAGE_RE.test(target)) {
      throw new AdapterError(`${rowId} 的 source 或 target 包含 NUL 或二进制控制字符`);
    }
    if (isPartial) {
      if (!source.trim() || !target.trim() || target === source) continue;
    } else if (!source.trim() || !target.trim()) {
      throw new AdapterError(`${rowId} 缺少非空 source 或 target`);
    }
    runRowQaCheck(rowId, source, target, profileForQa, memoryForQa, controlPattern, options.skipLengthQa);
    trackRows.push({ ...row, id: rowId, source, target, ok: row.ok === undefined ? true : row.ok });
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
  const sourceGameRel = computeSafeSubdirRel(ws, gameDir);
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
      sceneJumpOverlayDir: validatedSceneJumpOverlayDir,
      signal: options.signal,
    });
  } else {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-adapter-patch-'));
    const combinedPath = path.join(tmpDir, 'translated.jsonl');

    try {
      atomicWriteFile(combinedPath, renderJsonl(trackRows), ADAPTER_WRITE_OPTS);
      await runAdapterCommand({
        workspace: ws,
        adapter,
        phase: 'build_patch',
        gameDir,
        translatedJsonl: combinedPath,
        outPatchDir,
        homeDir,
        extraEnv: gameRootExtraEnv,
        sceneJumpOverlayDir: validatedSceneJumpOverlayDir,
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
    for (const cp of validated.containerPatches) {
      if (!hasLeadingRelPrefix(cp.target_rel, sourceGameRel)) {
        cp.target_rel = prependRelPrefixIfMissing(cp.target_rel, sourceGameRel);
        cp.id = deriveContainerPatchId(cp.target_rel);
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
    homeDir,
  });
  const addedMergedCount = addedAssetsCount + prefixedArtifactCount;
  // Always persist normalized artifacts/container_patches (with sha256 & bytes) and format so install_patch.bat verification is guaranteed consistent.
  validated.manifest.artifacts = validated.artifacts;
  if (validated.containerPatches.length > 0) {
    validated.manifest.container_patches = validated.containerPatches;
  }
  if (isPartial) {
    validated.manifest.scope = 'partial';
    validated.manifest.translated_count = trackRows.length;
    if (manifestTotalCount !== undefined) {
      validated.manifest.total_count = manifestTotalCount;
    }
  }

  const installPath = path.join(outPatchDir, 'install_patch.bat');
  const uninstallPath = path.join(outPatchDir, 'uninstall_patch.bat');
  const containerPs1Path = path.join(outPatchDir, CONTAINER_PATCH_PS1_NAME);

  if (isSymlinkPath(installPath) || isSymlinkPath(uninstallPath) || isSymlinkPath(containerPs1Path)) {
    throw new AdapterError('install_patch.bat / uninstall_patch.bat / patch_containers.ps1 不能是符号链接');
  }
  const useCustomInstaller = adapter.manifest?.custom_installer === true;
  const hasContainers = validated.containerPatches.length > 0;
  if (
    !useCustomInstaller ||
    addedMergedCount > 0 ||
    !fs.existsSync(installPath) ||
    !fs.existsSync(uninstallPath) ||
    (hasContainers && !fs.existsSync(containerPs1Path))
  ) {
    const { installBat, uninstallBat, containerPatchPs1 } = buildInstallBatchScripts(validated.artifacts, {
      containerPatches: validated.containerPatches,
    });
    if (!useCustomInstaller || addedMergedCount > 0 || !fs.existsSync(installPath)) {
      atomicWriteFile(installPath, installBat, ADAPTER_WRITE_ASCII_OPTS);
    }
    if (!useCustomInstaller || addedMergedCount > 0 || !fs.existsSync(uninstallPath)) {
      atomicWriteFile(uninstallPath, uninstallBat, ADAPTER_WRITE_ASCII_OPTS);
    }
    if (containerPatchPs1 && (!useCustomInstaller || addedMergedCount > 0 || !fs.existsSync(containerPs1Path))) {
      atomicWriteFile(containerPs1Path, containerPatchPs1, ADAPTER_WRITE_ASCII_OPTS);
    }
  }
  if (!useCustomInstaller || !validated.manifest.install_scripts) {
    validated.manifest.install_scripts = {
      windows_install: 'install_patch.bat',
      windows_uninstall: 'uninstall_patch.bat',
      ...(hasContainers ? { container_patcher: CONTAINER_PATCH_PS1_NAME } : {}),
    };
  }

  atomicWriteFile(validated.manifestPath, JSON.stringify(validated.manifest, null, 2) + '\n', ADAPTER_WRITE_OPTS);

  if (!computeSafeSubdirRel(wsPaths.tmpDir, outPatchDir) && !validatedSceneJumpOverlayDir) {
    writeLastPatchMetaFile(wsPaths.lastPatchFile, validated.manifestPath, outPatchDir, validated.manifest);
  }

  return {
    adapter,
    patchDir: outPatchDir,
    manifestPath: validated.manifestPath,
    manifest: validated.manifest,
    artifacts: validated.artifacts,
    ...(hasContainers ? { containerPatches: validated.containerPatches } : {}),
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

function compileMatchRule(rule: GameAdapterMatchRule) {
  const exts = Array.isArray(rule.extensions)
    ? rule.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
    : [];
  const filenames = new Set(Array.isArray(rule.filenames) ? rule.filenames.map((f) => f.trim().toLowerCase()).filter(Boolean) : []);
  const magics = collectRuleMagicBuffers(rule);
  const maxMagicLen = magics.reduce((m, b) => Math.max(m, b.length), 0);
  return { exts, filenames, magics, maxMagicLen };
}

function fileMatchesRule(
  filePath: string,
  rule: GameAdapterMatchRule,
  precomputed = compileMatchRule(rule)
): boolean {
  const { exts, filenames, magics, maxMagicLen } = precomputed;
  if (exts.length === 0 && filenames.size === 0 && magics.length === 0) return false;
  if (filenames.size > 0 && !filenames.has(path.basename(filePath).toLowerCase())) return false;
  if (exts.length > 0 && !exts.includes(path.extname(filePath).toLowerCase())) return false;
  if (magics.length > 0) {
    const offset = typeof rule.magic_offset === 'number' && rule.magic_offset >= 0 ? Math.floor(rule.magic_offset) : 0;
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(maxMagicLen);
      const n = fs.readSync(fd, buf, 0, maxMagicLen, offset);
      if (!magics.some((expected) => n >= expected.length && buf.subarray(0, expected.length).equals(expected))) return false;
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
  }
  return true;
}

function normalizeMatchRules(matchSpec: GameAdapterMatchSpec | undefined): GameAdapterMatchRule[] {
  if (!matchSpec) return [];
  return Array.isArray(matchSpec) ? matchSpec : [matchSpec];
}

function workspaceMatchesAdapterRule(workspace: string, rule: GameAdapterMatchRule): boolean {
  const precomputed = compileMatchRule(rule);
  if (precomputed.exts.length === 0 && precomputed.filenames.size === 0 && precomputed.magics.length === 0) return false;
  const companions = new Set(
    Array.isArray(rule.companion_files) ? rule.companion_files.map((f) => f.trim().toLowerCase()).filter(Boolean) : []
  );

  // Shallow-first BFS with per-directory deep file cap so large media folders (e.g. thousands
  // of images/audio under depth >= 2) never starve shallow engine markers before MAX_SCAN.
  const MAX_SCAN = 8192;
  const MAX_FILES_PER_DEEP_DIR = 512;
  let seen = 0;
  let fileMatched = false;
  let companionMatched = companions.size === 0;

  const queue: Array<{ dir: string; depth: number }> = [{ dir: workspace, depth: 0 }];
  let qHead = 0;
  while (qHead < queue.length && seen < MAX_SCAN) {
    const { dir, depth } = queue[qHead++];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    const subdirs: Array<{ dir: string; depth: number }> = [];
    let filesInDir = 0;
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (isSymlinkPath(full)) continue;
      if (ent.isDirectory()) {
        if (depth < 6 && !ent.name.startsWith('.') && !MATCH_SKIP_DIRS.has(ent.name.toLowerCase())) {
          subdirs.push({ dir: full, depth: depth + 1 });
        }
        continue;
      }
      if (!ent.isFile()) continue;
      if (seen >= MAX_SCAN) continue;
      if (depth >= 2 && filesInDir >= MAX_FILES_PER_DEEP_DIR) continue;
      filesInDir += 1;
      seen += 1;
      if (!companionMatched && companions.has(ent.name.toLowerCase())) {
        companionMatched = true;
      }
      if (!fileMatched && fileMatchesRule(full, rule, precomputed)) {
        fileMatched = true;
      }
      if (fileMatched && companionMatched) return true;
    }
    for (const sub of subdirs) {
      queue.push(sub);
    }
  }
  return false;
}

function resolveMatchedRulePriority(
  workspace: string,
  matchSpec: GameAdapterMatchSpec | undefined
): number | null {
  const rules = normalizeMatchRules(matchSpec);
  let bestPriority: number | null = null;
  for (const rule of rules) {
    if (workspaceMatchesAdapterRule(workspace, rule)) {
      const prio = typeof rule.priority === 'number' && Number.isFinite(rule.priority) ? rule.priority : 0;
      if (bestPriority === null || prio > bestPriority) {
        bestPriority = prio;
      }
    }
  }
  return bestPriority;
}

export function resolveAdapterMatchPriority(
  matchSpec: GameAdapterMatchSpec | undefined,
  workspace?: string
): number {
  const rules = normalizeMatchRules(matchSpec);
  if (rules.length === 0) return 0;
  if (workspace) {
    const matched = resolveMatchedRulePriority(workspace, matchSpec);
    if (matched !== null) return matched;
  }
  let best: number | null = null;
  for (const rule of rules) {
    const prio = typeof rule.priority === 'number' && Number.isFinite(rule.priority) ? rule.priority : 0;
    if (best === null || prio > best) best = prio;
  }
  return best ?? 0;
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
    // and sorting matched candidates by descending matched-rule priority within each (extends, tier) bucket.
    const tierRank = (tier: ResolvedGameAdapter['tier']): number =>
      tier === 'workspace' ? 0 : tier === 'global' ? 1 : tier === 'repo' ? 2 : 3;
    const buckets = new Map<string, ResolvedGameAdapter[]>();
    for (const candidate of v2Adapters) {
      if (!candidate.manifest?.match) continue;
      const extRank = candidate.manifest.extends ? 0 : 1;
      const key = `${extRank}:${tierRank(candidate.tier)}`;
      const list = buckets.get(key) ?? [];
      list.push(candidate);
      buckets.set(key, list);
    }
    for (const key of Array.from(buckets.keys()).sort()) {
      const matchedInBucket: Array<{ adapter: ResolvedGameAdapter; priority: number }> = [];
      for (const candidate of buckets.get(key) ?? []) {
        const matchedPriority = resolveMatchedRulePriority(ws, candidate.manifest?.match);
        if (matchedPriority !== null) {
          matchedInBucket.push({ adapter: candidate, priority: matchedPriority });
        }
      }
      if (matchedInBucket.length === 0) continue;
      matchedInBucket.sort(
        (a, b) => b.priority - a.priority || a.adapter.name.localeCompare(b.adapter.name)
      );
      const winner = matchedInBucket[0].adapter;
      if (!winner.verified) {
        throw new AdapterError(
          `匹配到的适配器 ${winner.name} (${winner.tier}) SHA-256 完整性校验失败：${(winner.verificationErrors || []).join('；')}`
        );
      }
      return winner;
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
    const matchedPkg = discoverSkillPackages(ws, { homeDir }).find(
      (p) => p.skillName.toLowerCase() === wanted || p.engine.toLowerCase() === wanted
    );
    if (matchedPkg) {
      const binding = skillBinding(ws, homeDir, matchedPkg.engine);
      if (binding.state === 'ready' && binding.directory) {
        const pipe = String(matchedPkg.engineJson?.pipeline || 'skill').trim().toLowerCase();
        return makeLegacySkillAdapter(
          matchedPkg.tier,
          matchedPkg.skillName,
          matchedPkg.engine,
          pipe === 'direct' || pipe === 'builtin' ? pipe : 'skill',
          binding.directory
        );
      }
    }
  } else {
    for (const hit of scan.hits) {
      const binding = skillBinding(ws, homeDir, hit.engine, hit.kind);
      if (binding.state === 'ready' && binding.directory && (!BUILTIN_ARCHIVE_KINDS.has(hit.kind) || Boolean(binding.overrideBuiltin))) {
        return makeLegacySkillAdapter(binding.tier ?? 'workspace', binding.skillName || `engine-${hit.engine}`, hit.engine, 'skill', binding.directory);
      }
    }
    const directSkill = resolveReadyDirectSkill(ws, homeDir);
    if (directSkill) {
      const binding = skillBinding(ws, homeDir, directSkill.engine);
      if (binding.state === 'ready' && binding.directory) {
        return makeLegacySkillAdapter(binding.tier ?? 'workspace', binding.skillName || `engine-${directSkill.engine}`, directSkill.engine, 'direct', binding.directory);
      }
    }
  }

  // 3) Builtin engine compatibility bridge (xp3 / rpa / nsa / pe-zip)
  const builtinHits = scan.hits.filter((h) => BUILTIN_ARCHIVE_KINDS.has(h.kind));
  if (wanted) {
    const matched = builtinHits.filter((h) => h.engine.toLowerCase() === wanted || h.kind.toLowerCase() === wanted);
    if (matched.length > 0) return makeBuiltinAdapter(matched[0].engine, matched[0].kind, matched.map((h) => h.path), ws);
  } else if (builtinHits.length > 0) {
    const primary = builtinHits[0];
    return makeBuiltinAdapter(primary.engine, primary.kind, builtinHits.filter((h) => h.engine === primary.engine).map((h) => h.path), ws);
  }

  // 4) Builtin direct-JSON engines (RPG Maker MV / MZ)
  const rpgm = detectRpgMakerProject(ws, { scanPluginClues: false });
  if (rpgm && (!wanted || wanted === rpgm.engine || wanted === 'rpgmaker' || wanted === RPGMAKER_ARCHIVE_KIND)) {
    return makeBuiltinAdapter(rpgm.engine, RPGMAKER_ARCHIVE_KIND, [rpgm.systemJsonRel], ws);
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
  if (!safeIsDir(srcDir)) {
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

    atomicWriteFile(path.join(stagingDir, 'adapter.json'), JSON.stringify(sanitized, null, 2) + '\n', ADAPTER_WRITE_OPTS);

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
