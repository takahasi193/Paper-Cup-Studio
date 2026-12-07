/**
 * Global & workspace configuration for per-subagent-role model and thinking-level selection.
 *
 * Persisted globally at `~/.papercup/subagent-models.json`,
 * with optional per-workspace overrides via `papercup.toml [vn.subagents.<role>]`
 * (accepting both canonical kebab-case and snake_case section aliases).
 *
 * Pure TypeScript, zero external npm dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  isSymlinkPath,
  pickTomlString,
  readWorkspaceTomlSection,
  resolveHomeDir,
} from './profile.js';

export const SUBAGENT_ROLE_CONFIG_KEYS = [
  'translator',
  'role-checker',
  'scene-summarizer',
  'story-analyst',
  'custom',
] as const;

export type SubagentRoleConfigKey = (typeof SUBAGENT_ROLE_CONFIG_KEYS)[number];

export const SUBAGENT_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type SubagentThinkingLevel = (typeof SUBAGENT_THINKING_LEVELS)[number];

export const SUBAGENT_THINKING_PREFERENCES = [
  'default',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type SubagentThinkingPreference = (typeof SUBAGENT_THINKING_PREFERENCES)[number];

export interface SubagentRoleModelConfig {
  model: string;
  thinkingLevel: SubagentThinkingPreference;
}

export interface SubagentModelsConfig {
  roles: Record<SubagentRoleConfigKey, SubagentRoleModelConfig>;
}

export type SubagentModelsWorkspaceOverride = Partial<
  Record<SubagentRoleConfigKey, Partial<SubagentRoleModelConfig>>
>;

export interface SubagentRoleDefaultInfo {
  role: SubagentRoleConfigKey;
  defaultThinkingLevel: SubagentThinkingLevel | null;
  fallbackModelSource: 'main' | 'qa_enhance_or_main';
}

export interface SubagentModelsConfigState {
  global: SubagentModelsConfig;
  workspaceOverride: SubagentModelsWorkspaceOverride | null;
  effective: SubagentModelsConfig;
  roleDefaults: Record<SubagentRoleConfigKey, SubagentRoleDefaultInfo>;
}

export interface SubagentModelsConfigPatch {
  roles?: Partial<Record<SubagentRoleConfigKey, Partial<SubagentRoleModelConfig>>>;
}

const VALID_ROLE_KEY_SET = new Set<string>(SUBAGENT_ROLE_CONFIG_KEYS);
const VALID_THINKING_PREF_SET = new Set<string>(SUBAGENT_THINKING_PREFERENCES);

const ROLE_TOML_SECTION_ALIASES: Record<SubagentRoleConfigKey, readonly string[]> = {
  translator: ['vn.subagents.translator'],
  'role-checker': ['vn.subagents.role_checker', 'vn.subagents.role-checker'],
  'scene-summarizer': ['vn.subagents.scene_summarizer', 'vn.subagents.scene-summarizer'],
  'story-analyst': ['vn.subagents.story_analyst', 'vn.subagents.story-analyst'],
  custom: ['vn.subagents.custom'],
};

const ROLE_SNAKE_ALIASES: Partial<Record<SubagentRoleConfigKey, string>> = {
  'role-checker': 'role_checker',
  'scene-summarizer': 'scene_summarizer',
  'story-analyst': 'story_analyst',
};

export const DEFAULT_SUBAGENT_ROLE_CONFIG: Readonly<SubagentRoleModelConfig> = Object.freeze({
  model: '',
  thinkingLevel: 'default',
});

export const DEFAULT_SUBAGENT_MODELS_CONFIG: SubagentModelsConfig = {
  roles: {
    translator: { model: '', thinkingLevel: 'default' },
    'role-checker': { model: '', thinkingLevel: 'default' },
    'scene-summarizer': { model: '', thinkingLevel: 'default' },
    'story-analyst': { model: '', thinkingLevel: 'default' },
    custom: { model: '', thinkingLevel: 'default' },
  },
};

export const SUBAGENT_ROLE_DEFAULTS: Record<SubagentRoleConfigKey, SubagentRoleDefaultInfo> = {
  translator: {
    role: 'translator',
    defaultThinkingLevel: 'off',
    fallbackModelSource: 'main',
  },
  'role-checker': {
    role: 'role-checker',
    defaultThinkingLevel: 'low',
    fallbackModelSource: 'qa_enhance_or_main',
  },
  'scene-summarizer': {
    role: 'scene-summarizer',
    defaultThinkingLevel: 'low',
    fallbackModelSource: 'qa_enhance_or_main',
  },
  'story-analyst': {
    role: 'story-analyst',
    defaultThinkingLevel: 'max',
    fallbackModelSource: 'qa_enhance_or_main',
  },
  custom: {
    role: 'custom',
    defaultThinkingLevel: null,
    fallbackModelSource: 'main',
  },
};

export function cloneSubagentModelsConfig(cfg: SubagentModelsConfig): SubagentModelsConfig {
  return {
    roles: {
      translator: { ...cfg.roles.translator },
      'role-checker': { ...cfg.roles['role-checker'] },
      'scene-summarizer': { ...cfg.roles['scene-summarizer'] },
      'story-analyst': { ...cfg.roles['story-analyst'] },
      custom: { ...cfg.roles.custom },
    },
  };
}

export function cloneSubagentRoleDefaults(): Record<SubagentRoleConfigKey, SubagentRoleDefaultInfo> {
  return {
    translator: { ...SUBAGENT_ROLE_DEFAULTS.translator },
    'role-checker': { ...SUBAGENT_ROLE_DEFAULTS['role-checker'] },
    'scene-summarizer': { ...SUBAGENT_ROLE_DEFAULTS['scene-summarizer'] },
    'story-analyst': { ...SUBAGENT_ROLE_DEFAULTS['story-analyst'] },
    custom: { ...SUBAGENT_ROLE_DEFAULTS.custom },
  };
}

export function resolveSubagentRoleConfigKey(roleName: string): SubagentRoleConfigKey {
  const normalized = String(roleName ?? '').trim().toLowerCase();
  if (
    normalized === 'translator' ||
    normalized === 'role-checker' ||
    normalized === 'scene-summarizer' ||
    normalized === 'story-analyst'
  ) {
    return normalized;
  }
  return 'custom';
}

export function parseSubagentThinkingPreference(raw: unknown): SubagentThinkingPreference | null {
  if (raw === null) return 'default';
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return 'default';
  return VALID_THINKING_PREF_SET.has(normalized)
    ? (normalized as SubagentThinkingPreference)
    : null;
}

export function resolveSubagentModelsConfigPath(homeDir?: string | null): string {
  const root = homeDir && homeDir.trim() ? path.resolve(homeDir) : resolveHomeDir();
  return path.join(root, 'subagent-models.json');
}

function normalizeRoleEntry(
  raw: unknown,
  base: SubagentRoleModelConfig
): SubagentRoleModelConfig {
  if (raw === null) {
    return { ...DEFAULT_SUBAGENT_ROLE_CONFIG };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...base };
  }
  const src = raw as Record<string, unknown>;
  const model =
    typeof src.model === 'string'
      ? src.model.trim()
      : src.model === null
        ? ''
        : base.model;
  const rawThinking =
    src.thinkingLevel !== undefined ? src.thinkingLevel : src.thinking_level;
  const parsedThinking =
    rawThinking === undefined ? null : parseSubagentThinkingPreference(rawThinking);
  return {
    model,
    thinkingLevel: parsedThinking ?? base.thinkingLevel,
  };
}

export function normalizeSubagentModelsConfig(
  raw: Partial<Record<string, unknown>> | null | undefined,
  base: SubagentModelsConfig = DEFAULT_SUBAGENT_MODELS_CONFIG
): SubagentModelsConfig {
  const srcObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawRoles =
    srcObj.roles && typeof srcObj.roles === 'object' && !Array.isArray(srcObj.roles)
      ? (srcObj.roles as Record<string, unknown>)
      : {};
  const roles = {} as Record<SubagentRoleConfigKey, SubagentRoleModelConfig>;
  for (const key of SUBAGENT_ROLE_CONFIG_KEYS) {
    const snakeAlias = ROLE_SNAKE_ALIASES[key];
    const entry =
      rawRoles[key] !== undefined
        ? rawRoles[key]
        : snakeAlias && rawRoles[snakeAlias] !== undefined
          ? rawRoles[snakeAlias]
          : undefined;
    roles[key] = normalizeRoleEntry(entry, base.roles[key]);
  }
  return { roles };
}

export function validateSubagentModelsPatchPayload(
  raw: unknown
): { ok: true; patch: SubagentModelsConfigPatch } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Invalid subagent configuration payload: expected JSON object.' };
  }
  const body = raw as Record<string, unknown>;
  if (!body.roles || typeof body.roles !== 'object' || Array.isArray(body.roles)) {
    return { ok: false, error: 'Invalid subagent configuration payload: "roles" object is required.' };
  }
  const rawRoles = body.roles as Record<string, unknown>;
  const rolesPatch: Partial<Record<SubagentRoleConfigKey, Partial<SubagentRoleModelConfig>>> = {};

  for (const [roleKey, roleVal] of Object.entries(rawRoles)) {
    if (!VALID_ROLE_KEY_SET.has(roleKey)) {
      return {
        ok: false,
        error: `Unknown subagent role "${roleKey}". Allowed roles: ${SUBAGENT_ROLE_CONFIG_KEYS.join(', ')}.`,
      };
    }
    if (!roleVal || typeof roleVal !== 'object' || Array.isArray(roleVal)) {
      return {
        ok: false,
        error: `Invalid config for subagent role "${roleKey}": expected an object.`,
      };
    }
    const entry = roleVal as Record<string, unknown>;
    const normalizedPatch: Partial<SubagentRoleModelConfig> = {};

    if (entry.model !== undefined) {
      if (entry.model !== null && typeof entry.model !== 'string') {
        return {
          ok: false,
          error: `Invalid "model" for subagent role "${roleKey}": expected a string or null.`,
        };
      }
      normalizedPatch.model = typeof entry.model === 'string' ? entry.model.trim() : '';
    }

    const rawThinking =
      entry.thinkingLevel !== undefined ? entry.thinkingLevel : entry.thinking_level;
    if (rawThinking !== undefined) {
      const parsed = parseSubagentThinkingPreference(rawThinking);
      if (!parsed) {
        return {
          ok: false,
          error: `Invalid "thinkingLevel" for subagent role "${roleKey}": expected one of ${SUBAGENT_THINKING_PREFERENCES.join(', ')}.`,
        };
      }
      normalizedPatch.thinkingLevel = parsed;
    }

    rolesPatch[roleKey as SubagentRoleConfigKey] = normalizedPatch;
  }

  return { ok: true, patch: { roles: rolesPatch } };
}

export function mergeSubagentModelsConfig(
  globalCfg: SubagentModelsConfig,
  wsOverride: SubagentModelsWorkspaceOverride | null
): SubagentModelsConfig {
  const base = cloneSubagentModelsConfig(globalCfg);
  if (!wsOverride) return base;
  for (const key of SUBAGENT_ROLE_CONFIG_KEYS) {
    const ov = wsOverride[key];
    if (!ov) continue;
    base.roles[key] = normalizeRoleEntry(ov, base.roles[key]);
  }
  return base;
}

export function loadGlobalSubagentModelsConfig(homeDir?: string | null): SubagentModelsConfig {
  const filePath = resolveSubagentModelsConfigPath(homeDir);
  if (isSymlinkPath(filePath) || !fs.existsSync(filePath)) {
    return cloneSubagentModelsConfig(DEFAULT_SUBAGENT_MODELS_CONFIG);
  }
  try {
    if (!fs.statSync(filePath).isFile()) {
      return cloneSubagentModelsConfig(DEFAULT_SUBAGENT_MODELS_CONFIG);
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')) as Record<
      string,
      unknown
    >;
    return normalizeSubagentModelsConfig(parsed, DEFAULT_SUBAGENT_MODELS_CONFIG);
  } catch {
    return cloneSubagentModelsConfig(DEFAULT_SUBAGENT_MODELS_CONFIG);
  }
}

export function saveGlobalSubagentModelsConfig(
  patch: SubagentModelsConfigPatch,
  homeDir?: string | null
): SubagentModelsConfig {
  const filePath = resolveSubagentModelsConfigPath(homeDir);
  if (isSymlinkPath(filePath)) {
    throw new Error(`Refusing to write symlink subagent-models config: ${filePath}`);
  }
  const current = loadGlobalSubagentModelsConfig(homeDir);
  const next = normalizeSubagentModelsConfig(patch as Record<string, unknown>, current);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
  return next;
}

export function loadWorkspaceSubagentModelsOverride(
  workspace: string
): SubagentModelsWorkspaceOverride | null {
  const out: SubagentModelsWorkspaceOverride = {};
  for (const roleKey of SUBAGENT_ROLE_CONFIG_KEYS) {
    const roleOut: Partial<SubagentRoleModelConfig> = {};
    for (const sectionName of ROLE_TOML_SECTION_ALIASES[roleKey]) {
      const tbl = readWorkspaceTomlSection(workspace, sectionName);
      if (!tbl) continue;
      if (typeof tbl.model === 'string') {
        roleOut.model = tbl.model.trim();
      }
      const rawThinking = pickTomlString(tbl, 'thinking_level', 'thinkingLevel');
      if (rawThinking !== undefined) {
        const parsed = parseSubagentThinkingPreference(rawThinking);
        if (parsed) {
          roleOut.thinkingLevel = parsed;
        }
      }
    }
    if (Object.keys(roleOut).length > 0) {
      out[roleKey] = roleOut;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function getSubagentModelsConfigState(
  workspace: string,
  homeDir?: string | null
): SubagentModelsConfigState {
  const globalCfg = loadGlobalSubagentModelsConfig(homeDir);
  const wsOverride = loadWorkspaceSubagentModelsOverride(workspace);
  const effective = mergeSubagentModelsConfig(globalCfg, wsOverride);
  return {
    global: globalCfg,
    workspaceOverride: wsOverride,
    effective,
    roleDefaults: cloneSubagentRoleDefaults(),
  };
}
