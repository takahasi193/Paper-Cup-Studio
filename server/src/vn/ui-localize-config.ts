/**
 * Global & workspace configuration and persistent manifest helpers for optional
 * UI art asset localization (`vn-ui-localize`: Title / Config / Menu raster textures).
 *
 * Persisted globally at `~/.papercup/ui-localize.json`,
 * with optional per-workspace overrides via `papercup.toml [vn.ui_localize]`.
 *
 * Localized UI asset staging manifest lives at `.papercup/data/vn/ui-localize/manifest.json`
 * so `vn_writeback` and v2 `GameAdapter` `build_patch` can automatically bundle localized UI
 * overrides into `patch/` and `vn_smoke_test` can verify Title & Config screens.
 *
 * Pure TypeScript, zero external npm dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  isSymlinkPath,
  pickTomlBool,
  pickTomlString,
  readWorkspaceTomlSection,
  realpathSafe,
  resolveHomeDir,
} from './profile.js';
import { staysInside } from './archives.js';
import {
  WORKSPACE_UI_LOCALIZE_MANIFEST_REL,
  resolveWorkspacePaths,
} from './workspace-paths.js';

export type UiLocalizeFontStyle = 'sans' | 'serif' | 'round';

export interface UiLocalizeConfig {
  enabled: boolean;
  include: string;
  fontStyle: UiLocalizeFontStyle;
  verifyInSmoke: boolean;
}

export type UiLocalizeWorkspaceOverride = Partial<UiLocalizeConfig>;

export interface UiLocalizeConfigState {
  global: UiLocalizeConfig;
  workspaceOverride: UiLocalizeWorkspaceOverride | null;
  effective: UiLocalizeConfig;
}

export const DEFAULT_UI_LOCALIZE_CONFIG: UiLocalizeConfig = {
  enabled: false,
  include: 'title,conf,config',
  fontStyle: 'sans',
  verifyInSmoke: true,
};

export interface LocalizedUiAssetEntry {
  rel: string;
  install_rel: string;
  staged_rel: string;
  sha256: string;
  bytes: number;
  translated_regions?: number;
}

export interface UiLocalizeManifest {
  schema: 1;
  updated_at: string;
  input_root_rel?: string;
  install_prefix?: string;
  entries: LocalizedUiAssetEntry[];
}

function normalizeFontStyle(raw: unknown, fallback: UiLocalizeFontStyle): UiLocalizeFontStyle {
  if (typeof raw !== 'string') return fallback;
  const v = raw.trim().toLowerCase();
  if (v === 'sans' || v === 'serif' || v === 'round') return v;
  return fallback;
}

function normalizeInclude(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .join(',');
  return cleaned;
}

export function resolveUiLocalizeConfigPath(homeDir?: string | null): string {
  const root = homeDir && homeDir.trim() ? path.resolve(homeDir) : resolveHomeDir();
  return path.join(root, 'ui-localize.json');
}

export function normalizeUiLocalizeConfig(
  raw: Partial<Record<string, unknown>> | null | undefined,
  base: UiLocalizeConfig = DEFAULT_UI_LOCALIZE_CONFIG
): UiLocalizeConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawFontStyle = src.fontStyle !== undefined ? src.fontStyle : src.font_style;
  const rawVerifyInSmoke = src.verifyInSmoke !== undefined ? src.verifyInSmoke : src.verify_in_smoke;
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    include: src.include !== undefined ? normalizeInclude(src.include, base.include) : base.include,
    fontStyle: normalizeFontStyle(rawFontStyle, base.fontStyle),
    verifyInSmoke: typeof rawVerifyInSmoke === 'boolean' ? rawVerifyInSmoke : base.verifyInSmoke,
  };
}

export function mergeUiLocalizeConfig(
  globalCfg: UiLocalizeConfig,
  wsOverride: UiLocalizeWorkspaceOverride | null
): UiLocalizeConfig {
  if (!wsOverride) return { ...globalCfg };
  return normalizeUiLocalizeConfig({ ...globalCfg, ...wsOverride }, globalCfg);
}

export function loadGlobalUiLocalizeConfig(homeDir?: string | null): UiLocalizeConfig {
  const filePath = resolveUiLocalizeConfigPath(homeDir);
  if (isSymlinkPath(filePath) || !fs.existsSync(filePath)) {
    return { ...DEFAULT_UI_LOCALIZE_CONFIG };
  }
  try {
    if (!fs.statSync(filePath).isFile()) return { ...DEFAULT_UI_LOCALIZE_CONFIG };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    return normalizeUiLocalizeConfig(parsed, DEFAULT_UI_LOCALIZE_CONFIG);
  } catch {
    return { ...DEFAULT_UI_LOCALIZE_CONFIG };
  }
}

export function saveGlobalUiLocalizeConfig(
  patch: Partial<UiLocalizeConfig>,
  homeDir?: string | null
): UiLocalizeConfig {
  const filePath = resolveUiLocalizeConfigPath(homeDir);
  if (isSymlinkPath(filePath)) {
    throw new Error(`Refusing to write symlink ui-localize config: ${filePath}`);
  }
  const current = loadGlobalUiLocalizeConfig(homeDir);
  const next = normalizeUiLocalizeConfig({ ...current, ...patch }, current);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
  return next;
}

export function loadWorkspaceUiLocalizeOverride(workspace: string): UiLocalizeWorkspaceOverride | null {
  const tbl = readWorkspaceTomlSection(workspace, 'vn.ui_localize');
  if (!tbl) return null;
  const out: UiLocalizeWorkspaceOverride = {};
  const enabled = pickTomlBool(tbl, 'enabled');
  if (enabled !== undefined) out.enabled = enabled;
  const include = pickTomlString(tbl, 'include');
  if (include !== undefined) out.include = normalizeInclude(include, DEFAULT_UI_LOCALIZE_CONFIG.include);
  const fontStyle = pickTomlString(tbl, 'font_style', 'fontStyle');
  if (fontStyle !== undefined) {
    const normalized = normalizeFontStyle(fontStyle, DEFAULT_UI_LOCALIZE_CONFIG.fontStyle);
    if (normalized === fontStyle.trim().toLowerCase()) {
      out.fontStyle = normalized;
    }
  }
  const verifyInSmoke = pickTomlBool(tbl, 'verify_in_smoke', 'verifyInSmoke');
  if (verifyInSmoke !== undefined) out.verifyInSmoke = verifyInSmoke;
  return Object.keys(out).length > 0 ? out : null;
}

export function getUiLocalizeConfigState(
  workspace: string,
  homeDir?: string | null
): UiLocalizeConfigState {
  const globalCfg = loadGlobalUiLocalizeConfig(homeDir);
  const wsOverride = loadWorkspaceUiLocalizeOverride(workspace);
  const effective = mergeUiLocalizeConfig(globalCfg, wsOverride);
  return {
    global: globalCfg,
    workspaceOverride: wsOverride,
    effective,
  };
}

export function loadUiLocalizeManifest(workspace: string): UiLocalizeManifest {
  const ws = realpathSafe(workspace);
  const manifestFile = resolveWorkspacePaths(ws).uiLocalizeManifestFile;
  const empty: UiLocalizeManifest = { schema: 1, updated_at: '', entries: [] };
  if (isSymlinkPath(manifestFile) || !fs.existsSync(manifestFile)) return empty;
  try {
    if (!fs.statSync(manifestFile).isFile()) return empty;
    const raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) return empty;
    const entries: LocalizedUiAssetEntry[] = [];
    for (const item of raw.entries) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const rel = typeof rec.rel === 'string' ? rec.rel.replace(/\\/g, '/').replace(/^\/+/, '').trim() : '';
      const installRel =
        typeof rec.install_rel === 'string' ? rec.install_rel.replace(/\\/g, '/').replace(/^\/+/, '').trim() : '';
      const stagedRel =
        typeof rec.staged_rel === 'string' ? rec.staged_rel.replace(/\\/g, '/').replace(/^\/+/, '').trim() : '';
      if (!rel || !installRel || !stagedRel) continue;
      try {
        staysInside('.', installRel);
        staysInside('.', stagedRel);
      } catch {
        continue;
      }
      entries.push({
        rel,
        install_rel: installRel,
        staged_rel: stagedRel,
        sha256: typeof rec.sha256 === 'string' ? rec.sha256 : '',
        bytes: typeof rec.bytes === 'number' && Number.isFinite(rec.bytes) ? rec.bytes : 0,
        ...(typeof rec.translated_regions === 'number' && Number.isFinite(rec.translated_regions)
          ? { translated_regions: rec.translated_regions }
          : {}),
      });
    }
    return {
      schema: 1,
      updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : '',
      ...(typeof raw.input_root_rel === 'string' ? { input_root_rel: raw.input_root_rel } : {}),
      ...(typeof raw.install_prefix === 'string' ? { install_prefix: raw.install_prefix } : {}),
      entries,
    };
  } catch {
    return empty;
  }
}

export function resolveLocalizedUiAssetFile(workspace: string, entry: LocalizedUiAssetEntry): string | null {
  const ws = realpathSafe(workspace);
  const stagedRel = String(entry.staged_rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!stagedRel) return null;
  let abs: string;
  try {
    abs = staysInside(ws, stagedRel);
  } catch {
    return null;
  }
  if (isSymlinkPath(abs) || !fs.existsSync(abs)) return null;
  try {
    if (!fs.statSync(abs).isFile()) return null;
    const real = realpathSafe(abs);
    staysInside(ws, path.relative(ws, real));
    return real;
  } catch {
    return null;
  }
}

export function hasPopulatedUiLocalizeManifest(workspace: string): {
  ready: boolean;
  entryCount: number;
  manifestRel: string;
} {
  const manifest = loadUiLocalizeManifest(workspace);
  let validCount = 0;
  for (const entry of manifest.entries) {
    if (resolveLocalizedUiAssetFile(workspace, entry)) {
      validCount++;
    }
  }
  return {
    ready: validCount > 0,
    entryCount: validCount,
    manifestRel: WORKSPACE_UI_LOCALIZE_MANIFEST_REL,
  };
}
