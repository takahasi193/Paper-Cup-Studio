/**
 * Global & workspace configuration for optional post-translation QA enhancement
 * (story-tree / persona extraction and LLM-assisted semantic review).
 *
 * Persisted globally at `~/.papercup/qa-enhance.json`,
 * with optional per-workspace overrides via `papercup.toml [vn.qa_enhance]`.
 *
 * Pure TypeScript, zero external npm dependencies.
 */

import path from 'node:path';
import { atomicWriteFile, readJsonSafe } from './fs-safe.js';
import {
  pickTomlBool,
  pickTomlInt,
  pickTomlString,
  readWorkspaceTomlSection,
  resolveHomeDir,
} from './profile.js';

export const QA_ENHANCE_MIN_MAP_CHUNK_LINES = 80;
export const QA_ENHANCE_MAX_MAP_CHUNK_LINES = 800;

export interface QaEnhanceConfig {
  enabled: boolean;
  model: string;
  autoApplyFixes: boolean;
  maxMapChunkLines: number;
}

export type QaEnhanceWorkspaceOverride = Partial<QaEnhanceConfig>;

export interface QaEnhanceConfigState {
  global: QaEnhanceConfig;
  workspaceOverride: QaEnhanceWorkspaceOverride | null;
  effective: QaEnhanceConfig;
}

export const DEFAULT_QA_ENHANCE_CONFIG: QaEnhanceConfig = {
  enabled: false,
  model: '',
  autoApplyFixes: true,
  maxMapChunkLines: 520,
};

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

export function resolveQaEnhanceConfigPath(homeDir?: string | null): string {
  const root = homeDir && homeDir.trim() ? path.resolve(homeDir) : resolveHomeDir();
  return path.join(root, 'qa-enhance.json');
}

export function normalizeQaEnhanceConfig(
  raw: Partial<Record<string, unknown>> | null | undefined,
  base: QaEnhanceConfig = DEFAULT_QA_ENHANCE_CONFIG
): QaEnhanceConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawAutoApply = src.autoApplyFixes !== undefined ? src.autoApplyFixes : src.auto_apply_fixes;
  const rawMaxMapChunkLines =
    src.maxMapChunkLines !== undefined ? src.maxMapChunkLines : src.max_map_chunk_lines;
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    model:
      typeof src.model === 'string'
        ? src.model.trim()
        : src.model === null
          ? ''
          : base.model,
    autoApplyFixes: typeof rawAutoApply === 'boolean' ? rawAutoApply : base.autoApplyFixes,
    maxMapChunkLines: clampInt(
      rawMaxMapChunkLines,
      base.maxMapChunkLines,
      QA_ENHANCE_MIN_MAP_CHUNK_LINES,
      QA_ENHANCE_MAX_MAP_CHUNK_LINES
    ),
  };
}

export function mergeQaEnhanceConfig(
  globalCfg: QaEnhanceConfig,
  wsOverride: QaEnhanceWorkspaceOverride | null
): QaEnhanceConfig {
  if (!wsOverride) return { ...globalCfg };
  return normalizeQaEnhanceConfig({ ...globalCfg, ...wsOverride }, globalCfg);
}

export function loadGlobalQaEnhanceConfig(homeDir?: string | null): QaEnhanceConfig {
  const parsed = readJsonSafe<Record<string, unknown>>(resolveQaEnhanceConfigPath(homeDir));
  return parsed && typeof parsed === 'object'
    ? normalizeQaEnhanceConfig(parsed, DEFAULT_QA_ENHANCE_CONFIG)
    : { ...DEFAULT_QA_ENHANCE_CONFIG };
}

export function saveGlobalQaEnhanceConfig(
  patch: Partial<QaEnhanceConfig>,
  homeDir?: string | null
): QaEnhanceConfig {
  const filePath = resolveQaEnhanceConfigPath(homeDir);
  const current = loadGlobalQaEnhanceConfig(homeDir);
  const next = normalizeQaEnhanceConfig({ ...current, ...patch }, current);
  atomicWriteFile(filePath, JSON.stringify(next, null, 2) + '\n', {
    onSymlink: (p) => new Error(`Refusing to write symlink qa-enhance config: ${p}`),
  });
  return next;
}

export function loadWorkspaceQaEnhanceOverride(workspace: string): QaEnhanceWorkspaceOverride | null {
  const tbl = readWorkspaceTomlSection(workspace, 'vn.qa_enhance');
  if (!tbl) return null;
  const out: QaEnhanceWorkspaceOverride = {};
  const enabled = pickTomlBool(tbl, 'enabled');
  if (enabled !== undefined) out.enabled = enabled;
  const model = pickTomlString(tbl, 'model');
  if (model !== undefined) out.model = model;
  const autoApplyFixes = pickTomlBool(tbl, 'auto_apply_fixes', 'autoApplyFixes');
  if (autoApplyFixes !== undefined) out.autoApplyFixes = autoApplyFixes;
  const maxMapChunkLines = pickTomlInt(
    tbl,
    QA_ENHANCE_MIN_MAP_CHUNK_LINES,
    QA_ENHANCE_MAX_MAP_CHUNK_LINES,
    'max_map_chunk_lines',
    'maxMapChunkLines'
  );
  if (maxMapChunkLines !== undefined) out.maxMapChunkLines = maxMapChunkLines;
  return Object.keys(out).length > 0 ? out : null;
}

export function getQaEnhanceConfigState(
  workspace: string,
  homeDir?: string | null
): QaEnhanceConfigState {
  const globalCfg = loadGlobalQaEnhanceConfig(homeDir);
  const wsOverride = loadWorkspaceQaEnhanceOverride(workspace);
  const effective = mergeQaEnhanceConfig(globalCfg, wsOverride);
  return {
    global: globalCfg,
    workspaceOverride: wsOverride,
    effective,
  };
}
