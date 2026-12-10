/**
 * Shared L2 patch bundle types, PE/game-exe inspection, staged font/UI asset merging,
 * and SHA-256-verified Windows install/uninstall batch script generation.
 * Zero cycles with rpgmaker/unity/patch/adapter/oracles/workflow/smoke.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  CONTAINER_PATCH_PS1_NAME,
  buildContainerPatchPowerShellScript,
  type ContainerPatchSpec,
} from './container-patch.js';
import { scanWorkspace } from './archives.js';
import { loadPatchedFontManifest, resolvePatchedFontFile } from './fonts.js';
import { ExportCopyError, isBackupOrNonOriginalArchiveRel } from './fs-ops.js';
import {
  DEFAULT_STAGE_EXCLUDE_DIRS,
  isSymlinkPath,
  realpathSafe,
  safeIsFile,
  sha256Hex,
  staysInside,
  toPosixRel,
} from './fs-safe.js';
import { detectRpgMakerProject, detectUnityProject } from './project-detect.js';
import { detectRgssProject } from './rgss.js';
import { loadUiLocalizeManifest, resolveLocalizedUiAssetFile } from './ui-localize-config.js';
import { readPeMachineArch, type ProxyDllName } from './win32-proxy.js';
import { WORKSPACE_LAST_PATCH_REL } from './workspace-paths.js';

export const LAST_PATCH_META_REL = WORKSPACE_LAST_PATCH_REL;

export type PatchStrategy =
  | 'xp3_overlay'
  | 'rpa_loose_overlay'
  | 'archive_replace'
  | 'direct_file_replace';

export const SCRIPT_OVERLAY_MODES = ['loose_files', 'archive_overlay', 'replace_archive'] as const;
export type ScriptOverlayMode = (typeof SCRIPT_OVERLAY_MODES)[number];

export const UI_ASSET_MODES = ['platform_loose', 'adapter_packed'] as const;
export type UiAssetMode = (typeof UI_ASSET_MODES)[number];

export interface PatchHookMeta {
  needed: boolean;
  mode: 'none' | 'win32_proxy' | 'win32_proxy_font_only' | 'locale_emulator';
  phase: 'phase1_config_ready' | 'phase2_proxy_bundled';
  proxy_dll?: ProxyDllName;
  proxy_bundled?: boolean;
  codepage?: number;
  charset?: number;
  font_name?: string;
  font_file?: string;
  force_font_name?: boolean;
  enable_width_compat?: boolean;
  config_file?: string;
  target_exe?: string | null;
  target_arch?: 'x86' | 'x64' | 'unknown';
  note?: string;
}

export interface PatchArtifactEntry {
  kind:
    | 'overlay_archive'
    | 'loose_file'
    | 'replace_archive'
    | 'replace_file'
    | 'hook_config'
    | 'hook_proxy'
    | 'font_patch'
    | 'ui_asset';
  patch_rel: string;
  install_rel: string;
  action: 'add' | 'replace';
  sha256: string;
  bytes: number;
  source_archive?: string;
  changed_files?: number;
}

export interface MergeStagedAssetsOptions {
  gameDir?: string;
  engineRootRel?: string;
  manifest?: Record<string, unknown> | null;
  /** Base directory for checking whether an install_rel already exists on disk (defaults to workspace). */
  origCheckDir?: string;
  /** Optional leading workspace-relative subdir prefix to strip when staging against an isolated subdir view. */
  stripInstallPrefix?: string;
  /** Extra install_rel / rel paths already consumed by the adapter. */
  consumedRels?: readonly string[];
}

export interface PatchManifest {
  schema: 1;
  format: 'papercup-delta-patch';
  created_at: string;
  engine: string;
  engine_kind: string;
  strategy: PatchStrategy;
  writeback_mode: 'builtin_apply' | 'skill_apply' | 'direct_skill_apply';
  source_lang: string;
  target_lang: string;
  encoding: {
    source_detected: string;
    target: string;
    override: boolean;
  };
  hook: PatchHookMeta;
  tracks_applied: Record<string, number>;
  changed_files: string[];
  artifacts: PatchArtifactEntry[];
  container_patches?: ContainerPatchSpec[];
  sources: Record<string, { path: string; sha256: string; bytes: number; segments: number }>;
  install_scripts: {
    windows_install: string;
    windows_uninstall: string;
    container_patcher?: string;
  };
  scope?: 'full' | 'partial';
  translated_count?: number;
  total_count?: number;
  ui_localize_handled?: boolean;
  ui_localize_consumed?: string[];
  merged_ui_install_rels?: string[];
  fonts_handled?: boolean;
  fonts_consumed?: string[];
}

export interface BuildPatchBundleResult {
  patch_dir: string;
  export_dir: string;
  manifest_path: string;
  strategy: PatchStrategy;
  writeback_mode: 'builtin_apply' | 'skill_apply' | 'direct_skill_apply';
  encoding: string;
  source_encoding: string;
  hook_needed: boolean;
  hook: PatchHookMeta;
  tracks_applied: Record<string, number>;
  changed_files: string[];
  artifacts: PatchArtifactEntry[];
  repacked_archives: string[];
  patch_bytes: number;
  install_script: string;
  uninstall_script: string;
  patch_guide_path: string;
}

const BACKUP_ARCHIVE_DIR_SEGMENTS = new Set(['backup', 'backups', '.papercup_backup', 'papercup_backup']);
const UNINSTALLER_EXE_RE =
  /^(?:unins\d*|uninstall(?:er)?|install(?:$|[_.\-\s\d])|installer|setup|dx(?:web)?setup|vc_?redist|config(?:$|[_.\-\s\d])|crash(?:reporter|handler|sender)|unitycrashhandler\d*|crashpad_handler|nwjc|updat(?:er|e(?:$|[_.\-\s\d]))|startup(?:$|[_.\-\s\d])|support[_-]?tools?|autorun|notification_helper|chromedriver|elevation_service|nacl64)/i;
const LAUNCHER_EXE_RE = /(?:^|[_.\-\s])launcher(?:$|[_.\-\s\d])/i;
const MAX_EXE_SCAN_DEPTH = 4;

export function normArchiveRelKey(rel: string): string {
  const cleaned = toPosixRel(rel);
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function isPureAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x7e || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) return false;
  }
  return true;
}

export function readPeArchitecture(filePath: string): 'x86' | 'x64' | 'unknown' {
  return readPeMachineArch(filePath);
}

function classifyExePriorityTier(fileName: string): number {
  const stem = fileName.replace(/\.exe$/i, '');
  if (UNINSTALLER_EXE_RE.test(stem)) return 2;
  if (LAUNCHER_EXE_RE.test(stem)) return 1;
  return 0;
}

function computeArchiveProximity(exeDirPosix: string, archiveDirs: string[]): number {
  if (!archiveDirs.length) return 0;
  const eParts = exeDirPosix ? exeDirPosix.split('/').filter(Boolean) : [];
  let best = Number.POSITIVE_INFINITY;
  for (const archDir of archiveDirs) {
    if (exeDirPosix === archDir) return 0;
    const aParts = archDir ? archDir.split('/').filter(Boolean) : [];
    const minLen = Math.min(eParts.length, aParts.length);
    let common = 0;
    while (common < minLen && eParts[common].toLowerCase() === aParts[common].toLowerCase()) common++;
    const dist = common === eParts.length ? aParts.length - common : common > 0 ? 1 + (eParts.length - common) + (aParts.length - common) : 99;
    if (dist < best) best = dist;
  }
  return Number.isFinite(best) ? best : 0;
}

function probeEngineDetectors(dir: string): Array<{ gameRootRel?: string | null; contentRootRel?: string | null; defaultExe?: string | null }> {
  const out: Array<{ gameRootRel?: string | null; contentRootRel?: string | null; defaultExe?: string | null }> = [];
  const probes: Array<() => { gameRootRel?: string | null; contentRootRel?: string | null; defaultExe?: string | null } | null> = [
    () => detectRpgMakerProject(dir, { scanPluginClues: false }),
    () => detectRgssProject(dir),
    () => detectUnityProject(dir),
  ];
  for (const probe of probes) {
    try {
      const hit = probe();
      if (hit) out.push(hit);
    } catch {
      // ignore ambiguous or unreadable engine detection
    }
  }
  return out;
}

export function inspectPrimaryGameExe(
  workspace: string,
  options: { homeDir?: string | null } = {}
): { exeRel: string | null; arch: 'x86' | 'x64' | 'unknown' } {
  const archiveDirSet = new Set<string>();
  try {
    const scan = scanWorkspace(workspace, options.homeDir ?? null);
    const knownPaths = scan.hits.filter((h) => !isBackupOrNonOriginalArchiveRel(h.path)).map((h) => h.path);
    const sourcePaths = knownPaths.length
      ? knownPaths
      : scan.unknown.filter((u) => !isBackupOrNonOriginalArchiveRel(u.path) && u.size >= 64 * 1024).map((u) => u.path);
    for (const p of sourcePaths) {
      const d = toPosixRel(path.posix.dirname(toPosixRel(p)));
      archiveDirSet.add(d === '.' ? '' : d);
    }
  } catch {
    // ignore archive scan errors
  }

  let preferredDetectorExeRel: string | null = null;
  for (const hit of probeEngineDetectors(workspace)) {
    const normRoot = hit.gameRootRel ? toPosixRel(hit.gameRootRel) : '';
    archiveDirSet.add(normRoot === '.' ? '' : normRoot);
    if (!preferredDetectorExeRel && hit.defaultExe) {
      const cleanExe = toPosixRel(hit.defaultExe);
      const absExe = path.join(workspace, ...cleanExe.split('/'));
      if (cleanExe && safeIsFile(absExe) && classifyExePriorityTier(path.posix.basename(cleanExe)) === 0) {
        preferredDetectorExeRel = cleanExe;
      }
    }
  }

  const archiveDirs = Array.from(archiveDirSet);
  const preferredDetectorExeKey = preferredDetectorExeRel ? normArchiveRelKey(preferredDetectorExeRel) : null;
  const candidates: Array<{
    rel: string;
    full: string;
    size: number;
    depth: number;
    detectorPreferred: boolean;
    priorityTier: number;
    archiveProximity: number;
  }> = [];
  const seenCandidateKeys = new Set<string>();

  const pushCandidate = (full: string, depth: number) => {
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) return;
      const rel = toPosixRel(path.relative(workspace, full));
      const key = normArchiveRelKey(rel);
      if (seenCandidateKeys.has(key)) return;
      seenCandidateKeys.add(key);
      const rawDir = toPosixRel(path.posix.dirname(rel));
      candidates.push({
        rel,
        full,
        size: st.size,
        depth,
        detectorPreferred: preferredDetectorExeKey !== null && key === preferredDetectorExeKey,
        priorityTier: classifyExePriorityTier(path.basename(full)),
        archiveProximity: computeArchiveProximity(rawDir === '.' ? '' : rawDir, archiveDirs),
      });
    } catch {
      // ignore unreadable file
    }
  };

  const collectDir = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (isSymlinkPath(full)) continue;
      if (ent.isDirectory()) {
        const low = ent.name.toLowerCase();
        if (
          depth < MAX_EXE_SCAN_DEPTH &&
          !ent.name.startsWith('.') &&
          !DEFAULT_STAGE_EXCLUDE_DIRS.has(low) &&
          !BACKUP_ARCHIVE_DIR_SEGMENTS.has(low)
        ) {
          collectDir(full, depth + 1);
        }
        continue;
      }
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.exe')) pushCandidate(full, depth);
    }
  };
  collectDir(workspace, 0);
  if (preferredDetectorExeRel && preferredDetectorExeKey && !seenCandidateKeys.has(preferredDetectorExeKey)) {
    const full = path.join(workspace, ...preferredDetectorExeRel.split('/'));
    if (!isSymlinkPath(full) && fs.existsSync(full)) {
      pushCandidate(full, preferredDetectorExeRel.split('/').length - 1);
    }
  }
  if (!candidates.length) return { exeRel: null, arch: 'unknown' };
  candidates.sort(
    (a, b) =>
      Number(b.detectorPreferred) - Number(a.detectorPreferred) ||
      a.priorityTier - b.priorityTier ||
      a.archiveProximity - b.archiveProximity ||
      a.depth - b.depth ||
      b.size - a.size ||
      a.rel.localeCompare(b.rel)
  );
  const chosen = candidates[0];
  return { exeRel: chosen.rel, arch: readPeArchitecture(chosen.full) };
}

function normalizePosixPrefix(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = toPosixRel(raw).replace(/\/+$/g, '').trim();
  if (!cleaned || cleaned === '.' || cleaned.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return '';
  return cleaned;
}

function hasPathPrefix(rel: string, prefix: string): boolean {
  if (!prefix) return false;
  const r = process.platform === 'win32' ? rel.toLowerCase() : rel;
  const p = process.platform === 'win32' ? prefix.toLowerCase() : prefix;
  return r === p || r.startsWith(`${p}/`);
}

function stripPathPrefixIfPresent(rel: string, prefix: string): string {
  if (!prefix || !hasPathPrefix(rel, prefix)) return rel;
  return rel.length === prefix.length ? '' : rel.slice(prefix.length + 1);
}

function collectStringArrayField(obj: Record<string, unknown> | null | undefined, key: string): string[] {
  const val = obj && typeof obj === 'object' ? obj[key] : null;
  return Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : [];
}

export function resolveNestedMergeContext(
  ws: string,
  existingArtifacts: readonly PatchArtifactEntry[],
  options: MergeStagedAssetsOptions
): {
  origCheckDir: string;
  stripPrefix: string;
  confirmedEngineRootRel: string;
  diskProbePrefixes: string[];
  dedupPrefixes: string[];
} {
  const origCheckDir = options.origCheckDir ? realpathSafe(options.origCheckDir) : ws;
  const stripPrefix = normalizePosixPrefix(options.stripInstallPrefix);

  let explicitPrefix = normalizePosixPrefix(options.engineRootRel);
  if (!explicitPrefix && options.gameDir && !stripPrefix) {
    const relFromWs = path.relative(ws, path.resolve(ws, options.gameDir));
    if (relFromWs && relFromWs !== '.' && !relFromWs.startsWith('..') && !path.isAbsolute(relFromWs)) {
      explicitPrefix = normalizePosixPrefix(relFromWs);
    }
  }

  const detectorRoots: string[] = [];
  const detectorContentRoots: string[] = [];
  for (const hit of probeEngineDetectors(origCheckDir)) {
    const gr = normalizePosixPrefix(hit.gameRootRel);
    const cr = normalizePosixPrefix(hit.contentRootRel);
    if (gr) detectorRoots.push(gr);
    if (cr && cr !== gr) detectorContentRoots.push(cr);
  }

  let exeDir = '';
  try {
    const exe = inspectPrimaryGameExe(origCheckDir);
    if (exe.exeRel) {
      const d = toPosixRel(path.posix.dirname(toPosixRel(exe.exeRel)));
      exeDir = normalizePosixPrefix(d === '.' ? '' : d);
    }
  } catch {
    exeDir = '';
  }

  let confirmedEngineRootRel = explicitPrefix || detectorRoots[0] || '';
  if (!confirmedEngineRootRel && exeDir) {
    const allExistingUnderExeDir =
      existingArtifacts.length === 0 ||
      existingArtifacts.every((a) => {
        const clean = toPosixRel(a.install_rel);
        return !clean.includes('/') || hasPathPrefix(clean, exeDir);
      });
    if (allExistingUnderExeDir) confirmedEngineRootRel = exeDir;
  }

  const diskProbeSet = new Set<string>();
  const addPrefix = (p: string) => {
    const norm = normalizePosixPrefix(p);
    if (norm) diskProbeSet.add(norm);
  };
  for (const p of [confirmedEngineRootRel, explicitPrefix, ...detectorRoots, ...detectorContentRoots, exeDir]) addPrefix(p);
  for (const art of existingArtifacts) {
    const parts = toPosixRel(art.install_rel).split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i++) addPrefix(parts.slice(0, i).join('/'));
  }

  const diskProbePrefixes = Array.from(diskProbeSet);
  return { origCheckDir, stripPrefix, confirmedEngineRootRel, diskProbePrefixes, dedupPrefixes: diskProbePrefixes };
}

function normCaseInsensitiveRelKey(rel: string): string {
  return toPosixRel(rel).toLowerCase();
}

export function isKeyCoveredWithPrefixes(
  rawRel: string,
  effectiveRel: string,
  keySet: ReadonlySet<string>,
  prefixes: readonly string[],
  stripPrefix: string,
  caseInsensitive = false
): boolean {
  const candidates = new Set<string>();
  const norm = caseInsensitive ? normCaseInsensitiveRelKey : normArchiveRelKey;
  const push = (rel: string) => {
    const clean = toPosixRel(rel);
    if (clean) candidates.add(norm(clean));
  };
  push(rawRel);
  push(effectiveRel);
  if (stripPrefix) {
    push(stripPathPrefixIfPresent(rawRel, stripPrefix));
    push(`${stripPrefix}/${effectiveRel}`);
  }
  for (const pref of prefixes) {
    push(`${pref}/${rawRel}`);
    if (hasPathPrefix(rawRel, pref)) push(stripPathPrefixIfPresent(rawRel, pref));
    if (hasPathPrefix(effectiveRel, pref)) push(stripPathPrefixIfPresent(effectiveRel, pref));
  }
  for (const k of candidates) {
    if (keySet.has(k)) return true;
  }
  return false;
}

export function resolveInstallRelWithNestedPrefix(
  rawInstallRel: string,
  origCheckDir: string,
  diskProbePrefixes: readonly string[],
  confirmedEngineRootRel: string,
  stripPrefix: string
): { installRel: string; origExists: boolean } {
  let clean = toPosixRel(rawInstallRel);
  if (stripPrefix && hasPathPrefix(clean, stripPrefix)) {
    const stripped = stripPathPrefixIfPresent(clean, stripPrefix);
    if (stripped) clean = stripped;
  }
  if (safeIsFile(path.join(origCheckDir, ...clean.split('/')))) {
    return { installRel: clean, origExists: true };
  }
  for (const pref of diskProbePrefixes) {
    if (hasPathPrefix(clean, pref)) continue;
    const cand = `${pref}/${clean}`;
    if (safeIsFile(path.join(origCheckDir, ...cand.split('/')))) {
      return { installRel: cand, origExists: true };
    }
  }
  if (confirmedEngineRootRel && !hasPathPrefix(clean, confirmedEngineRootRel)) {
    const prefixed = `${confirmedEngineRootRel}/${clean}`;
    return { installRel: prefixed, origExists: safeIsFile(path.join(origCheckDir, ...prefixed.split('/'))) };
  }
  return { installRel: clean, origExists: false };
}

interface StagedAssetItem {
  rawInstallRel: string;
  rawRel?: string;
  srcFile: () => string | null;
  action: (origExists: boolean) => 'add' | 'replace';
}

function mergeStagedAssetsIntoPatchDir(
  ws: string,
  patchDir: string,
  existingArtifacts: readonly PatchArtifactEntry[],
  options: MergeStagedAssetsOptions,
  kind: 'ui_asset' | 'font_patch',
  consumedFields: readonly string[],
  items: readonly StagedAssetItem[]
): PatchArtifactEntry[] {
  if (!items.length) return [];
  const ctx = resolveNestedMergeContext(ws, existingArtifacts, options);
  const existingKeys = new Set(existingArtifacts.map((a) => normArchiveRelKey(a.install_rel)));
  const consumedKeys = new Set<string>();
  const rawConsumed = [
    ...consumedFields.flatMap((field) => collectStringArrayField(options.manifest, field)),
    ...(options.consumedRels ?? []),
  ];
  for (const rel of rawConsumed) {
    const clean = toPosixRel(rel);
    if (!clean) continue;
    consumedKeys.add(normCaseInsensitiveRelKey(clean));
    for (const pref of [ctx.stripPrefix, ...ctx.dedupPrefixes]) {
      if (pref && hasPathPrefix(clean, pref)) {
        const stripped = stripPathPrefixIfPresent(clean, pref);
        if (stripped) consumedKeys.add(normCaseInsensitiveRelKey(stripped));
      }
    }
  }

  const added: PatchArtifactEntry[] = [];
  for (const item of items) {
    const rawInstallRel = toPosixRel(item.rawInstallRel);
    const rawRel = item.rawRel ? toPosixRel(item.rawRel) : '';
    if (!rawInstallRel) continue;
    try {
      staysInside('.', rawInstallRel);
    } catch {
      continue;
    }

    const { installRel, origExists } = resolveInstallRelWithNestedPrefix(
      rawInstallRel,
      ctx.origCheckDir,
      ctx.diskProbePrefixes,
      ctx.confirmedEngineRootRel,
      ctx.stripPrefix
    );
    try {
      staysInside('.', installRel);
    } catch {
      continue;
    }

    if (
      isKeyCoveredWithPrefixes(rawInstallRel, installRel, existingKeys, ctx.dedupPrefixes, ctx.stripPrefix) ||
      isKeyCoveredWithPrefixes(rawInstallRel, installRel, consumedKeys, ctx.dedupPrefixes, ctx.stripPrefix, true) ||
      (rawRel && isKeyCoveredWithPrefixes(rawRel, installRel, consumedKeys, ctx.dedupPrefixes, ctx.stripPrefix, true))
    ) {
      continue;
    }
    const srcFile = item.srcFile();
    if (!srcFile) continue;

    const patchRel = `files/${installRel}`;
    const dstFile = path.join(patchDir, ...patchRel.split('/'));
    if (isSymlinkPath(dstFile)) continue;
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.copyFileSync(srcFile, dstFile);
    const buf = fs.readFileSync(dstFile);
    existingKeys.add(normArchiveRelKey(installRel));
    added.push({
      kind,
      patch_rel: patchRel,
      install_rel: installRel,
      action: item.action(origExists),
      sha256: sha256Hex(buf),
      bytes: buf.length,
    });
  }
  return added;
}

/**
 * Copy any workspace-staged localized UI art assets (`.papercup/data/vn/ui-localize/manifest.json`)
 * into `<patchDir>/files/<install_rel>` and return the newly added `ui_asset` artifact entries.
 */
export function mergeLocalizedUiAssetsIntoPatchDir(
  workspace: string,
  patchDir: string,
  existingArtifacts: readonly PatchArtifactEntry[],
  options: MergeStagedAssetsOptions = {}
): PatchArtifactEntry[] {
  if (options.manifest?.ui_localize_handled === true) return [];
  const ws = realpathSafe(workspace);
  const entries = loadUiLocalizeManifest(ws).entries;
  return mergeStagedAssetsIntoPatchDir(
    ws,
    patchDir,
    existingArtifacts,
    options,
    'ui_asset',
    ['ui_localize_consumed', 'merged_ui_install_rels'],
    entries.map((entry) => ({
      rawInstallRel: entry.install_rel,
      rawRel: entry.rel,
      srcFile: () => resolveLocalizedUiAssetFile(ws, entry),
      action: (origExists) => (origExists ? 'replace' : 'add'),
    }))
  );
}

/**
 * Copy any workspace-staged patched fonts (`.papercup/data/vn/fonts/manifest.json`, excluding
 * `mode="subset"` fonts that require engine-specific CSS/bridge wiring) into `<patchDir>/files/<install_rel>`.
 */
export function mergePatchedFontsIntoPatchDir(
  workspace: string,
  patchDir: string,
  existingArtifacts: readonly PatchArtifactEntry[],
  options: MergeStagedAssetsOptions = {}
): PatchArtifactEntry[] {
  if (options.manifest?.fonts_handled === true) return [];
  const ws = realpathSafe(workspace);
  const entries = loadPatchedFontManifest(ws).entries.filter((e) => e.mode !== 'subset');
  return mergeStagedAssetsIntoPatchDir(
    ws,
    patchDir,
    existingArtifacts,
    options,
    'font_patch',
    ['fonts_consumed'],
    entries.map((entry) => ({
      rawInstallRel: entry.install_rel,
      srcFile: () => resolvePatchedFontFile(ws, entry),
      action: (origExists) => (!entry.requires_proxy_load && origExists ? 'replace' : 'add'),
    }))
  );
}

function assertSafeBatchRelPath(rawRel: string, label: string): string {
  const cleaned = rawRel.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned.includes('\x00') || /^[A-Za-z]:/.test(cleaned) || cleaned.startsWith('/')) {
    throw new ExportCopyError(`拒绝生成不安全的补丁脚本：${label} 路径不合法（${rawRel}）`);
  }
  const parts = cleaned.split('/').filter((p) => p && p !== '.');
  if (!parts.length || parts.some((p) => p === '..')) {
    throw new ExportCopyError(`拒绝生成不安全的补丁脚本：${label} 包含路径穿越（${rawRel}）`);
  }
  return parts.join('/');
}

function isSafeCmdAsciiPath(rel: string): boolean {
  return isPureAscii(rel) && !/["%&|<>^!\r\n]/.test(rel);
}

function buildBatchHeader(promptText: string, startEcho: string): string[] {
  return [
    '@echo off',
    'setlocal enableextensions',
    'set "PATCH_DIR=%~dp0"',
    'if "%PATCH_DIR:~-1%"=="\\" set "PATCH_DIR=%PATCH_DIR:~0,-1%"',
    'for %%I in ("%PATCH_DIR%\\..") do set "DEFAULT_GAME_DIR=%%~fI"',
    'set "GAME_DIR=%~1"',
    'set "INTERACTIVE=0"',
    'if not "%GAME_DIR%"=="" goto :has_game_dir',
    'set "INTERACTIVE=1"',
    'echo Default target game directory: "%DEFAULT_GAME_DIR%"',
    `set /p "GAME_DIR=${promptText}"`,
    ':has_game_dir',
    'if not "%GAME_DIR%"=="" set "GAME_DIR=%GAME_DIR:"=%"',
    'if "%GAME_DIR%"=="" set "GAME_DIR=%DEFAULT_GAME_DIR%"',
    'if "%GAME_DIR:~-1%"=="\\" set "GAME_DIR=%GAME_DIR:~0,-1%"',
    'if exist "%GAME_DIR%\\" goto :game_dir_ok',
    'echo Error: Game directory not found: "%GAME_DIR%"',
    'if "%INTERACTIVE%"=="1" pause',
    'exit /b 1',
    ':game_dir_ok',
    'set "BACKUP_DIR=%GAME_DIR%\\.papercup_backup"',
    `echo ${startEcho}`,
  ];
}

export function buildInstallBatchScripts(
  artifacts: PatchArtifactEntry[],
  options: { containerPatches?: readonly ContainerPatchSpec[] } = {}
): {
  installBat: string;
  uninstallBat: string;
  containerPatchPs1?: string;
} {
  const normalizedArtifacts = artifacts.map((art) => ({
    ...art,
    patch_rel: assertSafeBatchRelPath(art.patch_rel, 'patch_rel'),
    install_rel: assertSafeBatchRelPath(art.install_rel, 'install_rel'),
  }));
  const containerPatches = options.containerPatches ?? [];
  for (const cp of containerPatches) {
    assertSafeBatchRelPath(cp.target_rel, 'container_patches.target_rel');
    if (cp.patcher_rel) assertSafeBatchRelPath(cp.patcher_rel, 'container_patches.patcher_rel');
    for (const ent of cp.entries) {
      assertSafeBatchRelPath(ent.patch_rel, 'container_patches.entries.patch_rel');
      assertSafeBatchRelPath(ent.entry_path, 'container_patches.entries.entry_path');
    }
  }
  const hasArtifacts = normalizedArtifacts.length > 0;
  const hasContainers = containerPatches.length > 0;
  const allAscii = normalizedArtifacts.every(
    (a) => isSafeCmdAsciiPath(a.patch_rel) && isSafeCmdAsciiPath(a.install_rel)
  );

  const psAssertSafeRel =
    "function Assert-SafeRel([string]$r,[string]$root,[string]$rootBase){" +
    "if([string]::IsNullOrWhiteSpace($r)){throw 'Empty artifact relative path'};" +
    "if([System.IO.Path]::IsPathRooted($r) -or $r -match '^[A-Za-z]:'){throw ('Rooted path rejected: '+$r)};" +
    "$segs=$r -split '[\\\\/]';" +
    "if($segs -contains '..'){throw ('Path traversal rejected: '+$r)};" +
    "$full=[System.IO.Path]::GetFullPath((Join-Path $root $r));" +
    "if(-not $full.StartsWith($rootBase,[System.StringComparison]::OrdinalIgnoreCase)){throw ('Path escape rejected: '+$r)};" +
    "return $full}";

  const psManifestPreamble =
    "$ErrorActionPreference='Stop';" +
    "$p=[System.IO.Path]::GetFullPath($env:PATCH_DIR);" +
    "$g=[System.IO.Path]::GetFullPath($env:GAME_DIR);" +
    "$pBase=$p.TrimEnd('\\','/')+'\\';" +
    "$gBase=$g.TrimEnd('\\','/')+'\\';" +
    "$b=[System.IO.Path]::GetFullPath((Join-Path $g '.papercup_backup'));" +
    "$bBase=$b.TrimEnd('\\','/')+'\\';" +
    "$mf=Join-Path $p 'patch_manifest.json';" +
    "if(-not (Test-Path -LiteralPath $mf -PathType Leaf)){throw 'Missing patch_manifest.json'};" +
    "$m=Get-Content -LiteralPath $mf -Raw -Encoding UTF8 | ConvertFrom-Json;" +
    "$arts=@($m.artifacts);";

  const psVerifyPhase =
    psManifestPreamble +
    "if($arts.Count -eq 0){throw 'Empty artifacts in patch_manifest.json'};" +
    psAssertSafeRel +
    ";" +
    "$plan=@();" +
    "foreach($a in $arts){" +
    "$src=Assert-SafeRel ([string]$a.patch_rel) $p $pBase;" +
    "$dst=Assert-SafeRel ([string]$a.install_rel) $g $gBase;" +
    "$bk=Assert-SafeRel ([string]$a.install_rel) $b $bBase;" +
    "if(-not (Test-Path -LiteralPath $src -PathType Leaf)){throw ('Missing patch artifact: '+$a.patch_rel)};" +
    "$exp=([string]$a.sha256).Trim().ToLowerInvariant();" +
    "if($exp.Length -ne 64){throw ('Missing or invalid sha256 in patch_manifest.json for '+$a.patch_rel)};" +
    "$act=(Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash.ToLowerInvariant();" +
    "if($act -ne $exp){throw ('SHA-256 mismatch for '+$a.patch_rel+' (expected '+$exp+', actual '+$act+')')};" +
    "$plan+=,[pscustomobject]@{src=$src;dst=$dst;bk=$bk;action=([string]$a.action)}" +
    "}";

  const installLines = buildBatchHeader(
    'Press Enter to install to parent directory [..], or enter game root path: ',
    'Verifying Paper Cup patch manifest and SHA-256 checksums...'
  );
  const uninstallLines = buildBatchHeader(
    'Press Enter to uninstall from parent directory [..], or enter game root path: ',
    'Uninstalling Paper Cup localization patch from "%GAME_DIR%"...'
  );

  const pushPsStep = (lines: string[], cmd: string, errMsg: string) => {
    lines.push(
      `powershell -NoProfile -ExecutionPolicy Bypass -InputFormat None -Command "${cmd}" <nul`,
      'if errorlevel 1 (',
      `  echo ${errMsg}`,
      '  if "%INTERACTIVE%"=="1" pause',
      '  exit /b 1',
      ')'
    );
  };

  if (hasContainers) {
    const psRestoreContainerCmd =
      `$ErrorActionPreference='Stop'; & ([System.IO.Path]::Combine($env:PATCH_DIR,'${CONTAINER_PATCH_PS1_NAME}')) -Action restore -PatchDir $env:PATCH_DIR -GameDir $env:GAME_DIR`;
    pushPsStep(
      uninstallLines,
      psRestoreContainerCmd,
      'Error: Container patch restoration failed.'
    );
  }

  if (hasArtifacts && allAscii) {
    pushPsStep(
      installLines,
      psVerifyPhase,
      'Error: Patch SHA-256 or path verification failed. No game files were modified.'
    );
    installLines.push('echo Installing Paper Cup localization patch into "%GAME_DIR%"...');

    const hasReplace = normalizedArtifacts.some((a) => a.action === 'replace');
    const backupSubdirs = new Set<string>();
    if (hasReplace) installLines.push('if not exist "%BACKUP_DIR%" mkdir "%BACKUP_DIR%"');

    for (const art of normalizedArtifacts) {
      const winPatch = art.patch_rel.replace(/\//g, '\\');
      const winInstall = art.install_rel.replace(/\//g, '\\');
      const installParent = path.win32.dirname(winInstall);
      const hasParent = Boolean(installParent && installParent !== '.');
      if (art.action === 'replace') {
        if (hasParent) {
          installLines.push(`if not exist "%BACKUP_DIR%\\${installParent}" mkdir "%BACKUP_DIR%\\${installParent}"`);
          for (let cur = installParent; cur && cur !== '.'; ) {
            backupSubdirs.add(cur);
            const next = path.win32.dirname(cur);
            if (next === cur) break;
            cur = next;
          }
        }
        installLines.push(
          `if exist "%GAME_DIR%\\${winInstall}" if not exist "%BACKUP_DIR%\\${winInstall}" copy /Y "%GAME_DIR%\\${winInstall}" "%BACKUP_DIR%\\${winInstall}" >nul || exit /b 1`
        );
      }
      if (hasParent) installLines.push(`if not exist "%GAME_DIR%\\${installParent}" mkdir "%GAME_DIR%\\${installParent}"`);
      installLines.push(`copy /Y "%PATCH_DIR%\\${winPatch}" "%GAME_DIR%\\${winInstall}" >nul || exit /b 1`);

      if (art.action === 'add') {
        uninstallLines.push(`if exist "%GAME_DIR%\\${winInstall}" del /F /Q "%GAME_DIR%\\${winInstall}"`);
      } else {
        if (hasParent) {
          uninstallLines.push(
            `if exist "%BACKUP_DIR%\\${winInstall}" if not exist "%GAME_DIR%\\${installParent}" mkdir "%GAME_DIR%\\${installParent}"`
          );
        }
        uninstallLines.push(
          `if exist "%BACKUP_DIR%\\${winInstall}" (copy /Y "%BACKUP_DIR%\\${winInstall}" "%GAME_DIR%\\${winInstall}" >nul && del /F /Q "%BACKUP_DIR%\\${winInstall}")`
        );
      }
    }
    if (hasReplace) {
      const sortedSubdirs = [...backupSubdirs].sort((a, b) => b.split('\\').length - a.split('\\').length || b.length - a.length);
      for (const sub of sortedSubdirs) uninstallLines.push(`if exist "%BACKUP_DIR%\\${sub}" rd "%BACKUP_DIR%\\${sub}" 2>nul`);
      uninstallLines.push('if exist "%BACKUP_DIR%" rd "%BACKUP_DIR%" 2>nul');
    }
  } else if (hasArtifacts) {
    const psInstallCmd =
      psVerifyPhase +
      ";" +
      "foreach($item in $plan){" +
      "if($item.action -eq 'replace' -and (Test-Path -LiteralPath $item.dst -PathType Leaf)){" +
      "if(-not (Test-Path -LiteralPath $item.bk)){" +
      "New-Item -ItemType Directory -Force -Path (Split-Path -Parent $item.bk) | Out-Null;" +
      "Copy-Item -LiteralPath $item.dst -Destination $item.bk -Force" +
      "}};" +
      "New-Item -ItemType Directory -Force -Path (Split-Path -Parent $item.dst) | Out-Null;" +
      "Copy-Item -LiteralPath $item.src -Destination $item.dst -Force" +
      "}";

    const psUninstallCmd =
      psManifestPreamble +
      psAssertSafeRel +
      ";" +
      "$plan=@();" +
      "foreach($a in $arts){" +
      "$dst=Assert-SafeRel ([string]$a.install_rel) $g $gBase;" +
      "$bk=Assert-SafeRel ([string]$a.install_rel) $b $bBase;" +
      "$plan+=,[pscustomobject]@{dst=$dst;bk=$bk;action=([string]$a.action)}" +
      "};" +
      "foreach($item in $plan){" +
      "if($item.action -eq 'add'){" +
      "if(Test-Path -LiteralPath $item.dst -PathType Leaf){Remove-Item -LiteralPath $item.dst -Force}" +
      "} else {" +
      "if(Test-Path -LiteralPath $item.bk -PathType Leaf){" +
      "New-Item -ItemType Directory -Force -Path (Split-Path -Parent $item.dst) | Out-Null;" +
      "Copy-Item -LiteralPath $item.bk -Destination $item.dst -Force;" +
      "Remove-Item -LiteralPath $item.bk -Force" +
      "}}};" +
      "if(Test-Path -LiteralPath $b -PathType Container){" +
      "Get-ChildItem -LiteralPath $b -Directory -Recurse | Sort-Object {$_.FullName.Length} -Descending | ForEach-Object {" +
      "if(-not (Get-ChildItem -LiteralPath $_.FullName -Force)){Remove-Item -LiteralPath $_.FullName -Force}" +
      "};" +
      "if(-not (Get-ChildItem -LiteralPath $b -Force)){Remove-Item -LiteralPath $b -Force}" +
      "}";

    pushPsStep(installLines, psInstallCmd, 'Error: Patch verification or installation failed.');
    pushPsStep(uninstallLines, psUninstallCmd, 'Error: Patch uninstallation failed.');
  }

  if (hasContainers) {
    installLines.push('echo Applying in-place container delta patches into "%GAME_DIR%"...');
    const psApplyContainerCmd =
      `$ErrorActionPreference='Stop'; & ([System.IO.Path]::Combine($env:PATCH_DIR,'${CONTAINER_PATCH_PS1_NAME}')) -Action apply -PatchDir $env:PATCH_DIR -GameDir $env:GAME_DIR`;
    pushPsStep(
      installLines,
      psApplyContainerCmd,
      'Error: Container delta patch verification or installation failed.'
    );
  }

  installLines.push('echo Patch installation completed.', 'if "%INTERACTIVE%"=="1" pause', 'exit /b 0');
  uninstallLines.push('echo Patch uninstallation completed.', 'if "%INTERACTIVE%"=="1" pause', 'exit /b 0');

  return {
    installBat: installLines.join('\r\n') + '\r\n',
    uninstallBat: uninstallLines.join('\r\n') + '\r\n',
    ...(hasContainers ? { containerPatchPs1: buildContainerPatchPowerShellScript() } : {}),
  };
}
