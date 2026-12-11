/**
 * Localization profile loader, project memory/persona/glossary store, and script encoding/skeleton utilities.
 * Pure TypeScript, zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  DecodeError,
  EncodeError,
  decodeBytes,
  decodeCp932Bytes,
  detectEncoding,
  encodeCp932Bytes,
  encodeText,
  isSafeCustomEncodingName,
  normalizeEncodingName,
  normalizeGbkCompatText,
  normalizeRuntimeCharsetHint,
  tryNormalizeBuiltinEncoding,
} from './encoding.js';
import {
  displayRel,
  insideWorkspace,
  isSymlinkPath,
  readJsonObjectSafe,
  readJsonlRecords,
  realpathSafe,
  resolveHomeDir,
  resolvePathWithAncestors,
  safeIsDir,
  safeIsFile,
  sha256Hex,
} from './fs-safe.js';
import { WORKSPACE_CHARACTERS_REL, WORKSPACE_PERSONA_REL, resolveWorkspacePaths } from './workspace-paths.js';
import { findSkillPackageByEngine } from './skill-registry.js';
import {
  RPGMAKER_CONTROL_PATTERN,
  type CharacterAlias,
  type CharacterGender,
  type CharacterRoleTier,
  type CharacterRosterEntry,
  type CharacterRosterStore,
  type LocalMtPreset,
  type LocalizationProfile,
  type PatchHookMode,
  type PersonaCard,
  type PersonaStage,
  type PersonaTwist,
  type ProfileLoad,
  type ProjectMemory,
  type ReadinessState,
  type RuntimeCharsetHint,
  type TranslatorMode,
  type TranslatorOverrideConfig,
} from './types.js';
import { normalizeProxyDllName, type ProxyDllName } from './win32-proxy.js';

export {
  DecodeError,
  EncodeError,
  decodeBytes,
  decodeCp932Bytes,
  detectEncoding,
  displayRel,
  encodeCp932Bytes,
  encodeText,
  insideWorkspace,
  isSafeCustomEncodingName,
  isSymlinkPath,
  normalizeEncodingName,
  normalizeGbkCompatText,
  normalizeRuntimeCharsetHint,
  realpathSafe,
  resolveHomeDir,
  resolvePathWithAncestors,
  tryNormalizeBuiltinEncoding,
  type CharacterAlias,
  type CharacterGender,
  type CharacterRoleTier,
  type CharacterRosterEntry,
  type CharacterRosterStore,
  type LocalMtPreset,
  type LocalizationProfile,
  type PatchHookMode,
  type PersonaCard,
  type PersonaStage,
  type PersonaTwist,
  type ProfileLoad,
  type ProjectMemory,
  type ReadinessState,
  type RuntimeCharsetHint,
  type TranslatorMode,
  type TranslatorOverrideConfig,
};

export const POV_VALUES = new Set(['first', 'second', 'third', 'mixed', 'source']);
const SLUG_BAD = /[^A-Za-z0-9._-]+/g;
const MAX_LESSONS = 3;
const MAX_JSON_BYTES = 2 * 1024 * 1024;

export class ProfileError extends Error {}

export const CHARACTERS_REL = WORKSPACE_CHARACTERS_REL;

function slug(name: string): string {
  const cleaned = name.replace(SLUG_BAD, '_').replace(/^[._-]+|[._-]+$/g, '');
  return cleaned || 'project';
}

function normCaseForHash(p: string): string {
  if (process.platform === 'win32') {
    return p.replace(/\//g, '\\').toLowerCase();
  }
  return p;
}

export function projectStorageDir(workspace: string, homeDir?: string | null): string {
  const resolved = realpathSafe(workspace);
  if (!homeDir) return resolveWorkspacePaths(resolved).sessionsDir;
  const digest = sha256Hex(normCaseForHash(resolved)).slice(0, 8);
  return path.join(homeDir, 'projects', `${slug(path.basename(resolved))}_${digest}`, 'sessions');
}

export function projectExperienceDir(workspace: string, homeDir?: string | null): string {
  return path.join(path.dirname(projectStorageDir(workspace, homeDir)), 'experience');
}

export function projectHarnessDir(workspace: string, homeDir?: string | null): string {
  return path.join(path.dirname(projectStorageDir(workspace, homeDir)), 'harness');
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

export interface PatchConfig {
  mode: 'delta_patch';
  encoding: string;
  hookMode: PatchHookMode;
  proxyDll?: ProxyDllName;
  runtimeCharset?: RuntimeCharsetHint;
  codepage?: number;
  charset?: number;
  fontName?: string;
  forceFontName?: boolean;
  enableWidthCompat?: boolean;
  customOptions?: Record<string, string | number | boolean>;
}

export function parseTomlSections(text: string): Record<string, Record<string, unknown>> {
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

function parseLocalizationToml(text: string): Record<string, unknown> {
  return parseTomlSections(text)['vn.localization'] || {};
}

export function pickTomlString(tbl: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = tbl[key];
    if (typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

export function pickTomlBool(tbl: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const v = tbl[key];
    if (typeof v === 'boolean') return v;
  }
  return undefined;
}

export function pickTomlInt(
  tbl: Record<string, unknown>,
  min: number,
  max: number,
  ...keys: string[]
): number | undefined {
  for (const key of keys) {
    const v = tbl[key];
    if (typeof v === 'number' && Number.isFinite(v)) {
      return Math.max(min, Math.min(max, Math.round(v)));
    }
  }
  return undefined;
}

export function readWorkspaceTomlSection(workspace: string, section: string): Record<string, unknown> | null {
  const wsPaths = resolveWorkspacePaths(workspace);
  for (const cand of [wsPaths.profileTomlFile, wsPaths.papercupTomlFile]) {
    if (!safeIsFile(cand)) continue;
    try {
      const tbl = parseTomlSections(fs.readFileSync(cand, 'utf8'))[section];
      if (tbl && Object.keys(tbl).length > 0) return tbl;
    } catch {
      // Ignore unreadable override file
    }
  }
  return null;
}

export function loadWorkspaceTranslatorOverride(workspace: string): TranslatorOverrideConfig | null {
  const tbl = readWorkspaceTomlSection(workspace, 'vn.translator');
  if (!tbl) return null;

  const out: TranslatorOverrideConfig = {};
  const rawMode = pickTomlString(tbl, 'mode');
  if (rawMode === 'cloud_subagent' || rawMode === 'local_mt') {
    out.mode = rawMode;
  }
  const baseUrl = pickTomlString(tbl, 'base_url', 'baseUrl');
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        out.baseUrl = baseUrl.replace(/\/+$/, '');
      }
    } catch {
      // Ignore invalid URL in workspace override
    }
  }
  const model = pickTomlString(tbl, 'model');
  if (model) out.model = model;

  const ollamaPath = pickTomlString(tbl, 'ollama_path', 'ollamaPath');
  if (ollamaPath) out.ollamaPath = ollamaPath;

  const rawPreset = pickTomlString(tbl, 'preset');
  if (rawPreset === 'sakura' || rawPreset === 'hy-mt' || rawPreset === 'plain-lines') {
    out.preset = rawPreset;
  }

  const packetLines = pickTomlInt(tbl, 1, 50, 'packet_lines', 'packetLines');
  if (packetLines !== undefined) out.packetLines = packetLines;

  const concurrency = pickTomlInt(tbl, 1, 16, 'concurrency');
  if (concurrency !== undefined) out.concurrency = concurrency;

  const contextWindow = pickTomlInt(tbl, 0, 12, 'context_window', 'contextWindow');
  if (contextWindow !== undefined) out.contextWindow = contextWindow;

  const timeoutMs = pickTomlInt(tbl, 5000, 600000, 'timeout_ms', 'timeoutMs');
  if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;

  const escalateFailedRows = pickTomlBool(tbl, 'escalate_failed_rows', 'escalateFailedRows');
  if (escalateFailedRows !== undefined) out.escalateFailedRows = escalateFailedRows;

  const useTmCache = pickTomlBool(tbl, 'use_tm_cache', 'useTmCache');
  if (useTmCache !== undefined) out.useTmCache = useTmCache;

  const disableThinking = pickTomlBool(tbl, 'disable_thinking', 'disableThinking');
  if (disableThinking !== undefined) out.disableThinking = disableThinking;

  return Object.keys(out).length > 0 ? out : null;
}

const RESERVED_PATCH_TOML_KEYS = new Set([
  'mode',
  'encoding',
  'hook_mode',
  'hookMode',
  'proxy_dll',
  'proxyDll',
  'runtime_charset',
  'runtimeCharset',
  'codepage',
  'charset',
  'font_name',
  'fontName',
  'force_font_name',
  'forceFontName',
  'enable_width_compat',
  'enableWidthCompat',
]);

export function loadWorkspacePatchConfig(workspace: string): PatchConfig {
  const out: PatchConfig = {
    mode: 'delta_patch',
    encoding: 'auto',
    hookMode: 'auto',
  };
  const tbl = readWorkspaceTomlSection(workspace, 'vn.patch');
  if (!tbl) return out;

  const rawEncoding = pickTomlString(tbl, 'encoding');
  if (rawEncoding) {
    const trimmed = rawEncoding.trim();
    const low = trimmed.toLowerCase();
    if (low === 'auto') {
      out.encoding = 'auto';
    } else {
      const builtin = tryNormalizeBuiltinEncoding(trimmed);
      if (builtin) {
        out.encoding = builtin;
      } else if (isSafeCustomEncodingName(trimmed)) {
        // Keep declared custom encoding name for downstream validation against skill engine.json
        out.encoding = low;
      } else {
        throw new Error(`不支持的写回编码：${rawEncoding}`);
      }
    }
  }
  const rawHook = pickTomlString(tbl, 'hook_mode', 'hookMode');
  if (rawHook === 'auto' || rawHook === 'win32_proxy' || rawHook === 'none') {
    out.hookMode = rawHook;
  }
  const proxyDll = normalizeProxyDllName(pickTomlString(tbl, 'proxy_dll', 'proxyDll'));
  if (proxyDll) out.proxyDll = proxyDll;
  const runtimeCharset = normalizeRuntimeCharsetHint(tbl.runtime_charset ?? tbl.runtimeCharset);
  if (runtimeCharset) out.runtimeCharset = runtimeCharset;
  const codepage = pickTomlInt(tbl, 1, 65001, 'codepage');
  if (codepage !== undefined) out.codepage = codepage;
  const charset = pickTomlInt(tbl, 0, 255, 'charset');
  if (charset !== undefined) out.charset = charset;
  const fontName = pickTomlString(tbl, 'font_name', 'fontName');
  if (fontName) out.fontName = fontName;
  const forceFontName = pickTomlBool(tbl, 'force_font_name', 'forceFontName');
  if (forceFontName !== undefined) out.forceFontName = forceFontName;
  const enableWidthCompat = pickTomlBool(tbl, 'enable_width_compat', 'enableWidthCompat');
  if (enableWidthCompat !== undefined) out.enableWidthCompat = enableWidthCompat;

  const customOptions: Record<string, string | number | boolean> = {};
  for (const [key, val] of Object.entries(tbl)) {
    if (RESERVED_PATCH_TOML_KEYS.has(key)) continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      customOptions[key] = val;
    }
  }
  if (Object.keys(customOptions).length > 0) {
    out.customOptions = customOptions;
  }

  return out;
}

export function loadProfile(workspace: string): ProfileLoad {
  const wsPaths = resolveWorkspacePaths(workspace);
  const chosen = [wsPaths.profileTomlFile, wsPaths.papercupTomlFile].find((cand) => safeIsFile(cand)) ?? null;
  if (!chosen) return { configured: false, path: null, profile: null, errors: [] };
  let raw = '';
  try {
    raw = fs.readFileSync(chosen, 'utf8');
  } catch (err) {
    return { configured: true, path: chosen, profile: null, errors: [`无法读取配置文件：${err}`] };
  }
  const tbl = parseLocalizationToml(raw);
  if (Object.keys(tbl).length === 0) return { configured: false, path: chosen, profile: null, errors: [] };

  const errors: string[] = [];
  const pov = (pickTomlString(tbl, 'narrative_pov') ?? '').toLowerCase();
  if (!pov || !POV_VALUES.has(pov)) {
    errors.push('narrative_pov 必须是 first、second、third、mixed 或 source（跟随原文）。');
  }
  if (errors.length > 0) return { configured: true, path: chosen, profile: null, errors };

  const maxLenRatio =
    typeof tbl.max_len_ratio === 'number' && Number.isFinite(tbl.max_len_ratio) && tbl.max_len_ratio >= 0
      ? tbl.max_len_ratio
      : 0;
  const maxLenAbs =
    typeof tbl.max_len_abs === 'number' && Number.isInteger(tbl.max_len_abs) && tbl.max_len_abs >= 0
      ? tbl.max_len_abs
      : 0;

  return {
    configured: true,
    path: chosen,
    profile: {
      narrativePov: pov,
      playerAddress: pickTomlString(tbl, 'player_address') ?? '',
      mixedRules: pickTomlString(tbl, 'mixed_rules') ?? '',
      sourceLang: pickTomlString(tbl, 'source_lang') ?? 'ja',
      targetLang: pickTomlString(tbl, 'target_lang') ?? 'zh',
      maxLenRatio,
      maxLenAbs,
      requireGlossary: pickTomlBool(tbl, 'require_glossary') ?? false,
      residueCheck: pickTomlBool(tbl, 'residue_check') ?? true,
      requireCharacterConfirmation: pickTomlBool(tbl, 'require_character_confirmation') ?? true,
      glossaryFile: pickTomlString(tbl, 'glossary_file') ?? '',
      personaFile: pickTomlString(tbl, 'persona_file') ?? '',
    },
    errors: [],
  };
}

const ENGINE_NAME_SAFE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RPGMAKER_CONTROL_ENGINES = new Set(['rpgmaker-mv', 'rpgmaker-mz', 'rpgmaker-xp', 'rpgmaker-vx', 'rpgmaker-vxace']);

function extractControlPatternFromEngineJson(obj: Record<string, unknown> | null): string | null {
  if (!obj) return null;
  const wb = obj.writeback;
  if (wb && typeof wb === 'object' && !Array.isArray(wb)) {
    const wbPat = (wb as Record<string, unknown>).control_pattern;
    if (typeof wbPat === 'string' && wbPat.trim()) return wbPat.trim();
  }
  return typeof obj.control_pattern === 'string' && obj.control_pattern.trim() ? obj.control_pattern.trim() : null;
}

export function resolveWorkspaceControlPattern(
  workspace: string,
  homeDir?: string | null,
  explicitEngine?: string
): string | null {
  const ws = realpathSafe(workspace);
  const effectiveHome = homeDir === undefined ? resolveHomeDir() : homeDir;
  const normExplicit = (explicitEngine || '').trim().toLowerCase();

  // 1) Project-level harness engine.json takes precedence when engine matches or is unspecified
  const projJson = readJsonObjectSafe<Record<string, unknown>>(path.join(projectHarnessDir(ws, effectiveHome), 'engine.json'), 32 * 1024);
  const projEngine = typeof projJson?.name === 'string' ? projJson.name.trim().toLowerCase() : '';
  if (projJson && (!normExplicit || !projEngine || projEngine === normExplicit)) {
    const pat = extractControlPatternFromEngineJson(projJson);
    if (pat) return pat;
  }

  // 2) Resolve candidate engine name from explicit arg -> .papercup/data/vn/text.json -> project harness -> unpacked skill manifest
  const wsPaths = resolveWorkspacePaths(ws);
  const candidateEngines: string[] = [];
  const pushEng = (val: unknown) => {
    const s = typeof val === 'string' ? val.trim().toLowerCase() : '';
    if (s && ENGINE_NAME_SAFE_RE.test(s) && !candidateEngines.includes(s)) candidateEngines.push(s);
  };
  pushEng(normExplicit);
  pushEng(readJsonObjectSafe<Record<string, unknown>>(wsPaths.textManifestFile, MAX_JSON_BYTES)?.engine);
  pushEng(projEngine);

  if (candidateEngines.length === 0 && safeIsDir(wsPaths.unpackedDir)) {
    try {
      pushEng(readJsonObjectSafe<Record<string, unknown>>(path.join(wsPaths.unpackedDir, '.skill-manifest.json'), 32 * 1024)?.engine);
      for (const ent of fs.readdirSync(wsPaths.unpackedDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        pushEng(readJsonObjectSafe<Record<string, unknown>>(path.join(wsPaths.unpackedDir, ent.name, '.skill-manifest.json'), 32 * 1024)?.engine);
      }
    } catch {
      // Ignore unreadable unpacked directory
    }
  }

  // 3) 3-tier self-contained skill registry (workspace > global > repo)
  for (const eng of candidateEngines) {
    const pat = extractControlPatternFromEngineJson(findSkillPackageByEngine(eng, ws, { homeDir: effectiveHome })?.engineJson ?? null);
    if (pat) return pat;
  }
  if (effectiveHome) {
    for (const eng of candidateEngines) {
      const pat = extractControlPatternFromEngineJson(
        readJsonObjectSafe<Record<string, unknown>>(path.join(effectiveHome, 'engines', eng, 'engine.json'), 32 * 1024)
      );
      if (pat) return pat;
    }
  }

  // 4) Built-in deterministic engine control patterns
  return candidateEngines.some((eng) => RPGMAKER_CONTROL_ENGINES.has(eng)) ? RPGMAKER_CONTROL_PATTERN : null;
}

const PERSONA_ROLE_TIERS = new Set<CharacterRoleTier>(['main', 'supporting', 'minor']);

export function parsePersonaMap(data: Record<string, unknown>): {
  cards: Record<string, PersonaCard>;
  errors: string[];
} {
  const cards: Record<string, PersonaCard> = {};
  const errors: string[] = [];
  for (const [rawName, val] of Object.entries(data)) {
    const name = String(rawName).trim();
    if (!name) {
      errors.push('人设的键必须是非空字符串。');
      continue;
    }
    if (typeof val === 'string') {
      const text = val.trim();
      if (text) cards[name] = { base: text, stages: [], twists: [] };
      else errors.push(`人设「${name}」不能为空字符串。`);
      continue;
    }
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      errors.push(`人设「${name}」必须是字符串或对象。`);
      continue;
    }
    const obj = val as Record<string, unknown>;
    if (obj.base !== undefined && typeof obj.base !== 'string') {
      errors.push(`人设「${name}」的 base 必须是字符串。`);
    }
    const base = typeof obj.base === 'string' ? obj.base.trim() : '';

    let roleTier: CharacterRoleTier | undefined;
    if (obj.roleTier !== undefined) {
      const rawTier = typeof obj.roleTier === 'string' ? obj.roleTier.trim().toLowerCase() : '';
      if (PERSONA_ROLE_TIERS.has(rawTier as CharacterRoleTier)) {
        roleTier = rawTier as CharacterRoleTier;
      } else {
        errors.push(`人设「${name}」的 roleTier 必须是 main、supporting 或 minor。`);
      }
    }

    const optStrField = (key: string): string | undefined => {
      if (obj[key] === undefined) return undefined;
      if (typeof obj[key] !== 'string') {
        errors.push(`人设「${name}」的 ${key} 必须是字符串。`);
        return undefined;
      }
      return (obj[key] as string).trim() || undefined;
    };
    const firstPerson = optStrField('firstPerson');
    const speechStyle = optStrField('speechStyle');

    let addressMap: Record<string, string> | undefined;
    if (obj.addressMap !== undefined) {
      if (!obj.addressMap || typeof obj.addressMap !== 'object' || Array.isArray(obj.addressMap)) {
        errors.push(`人设「${name}」的 addressMap 必须是对象。`);
      } else {
        const parsedMap: Record<string, string> = {};
        for (const [rawTarget, rawAddr] of Object.entries(obj.addressMap as Record<string, unknown>)) {
          const targetKey = String(rawTarget).trim();
          if (typeof rawAddr !== 'string') {
            errors.push(`人设「${name}」的 addressMap["${rawTarget}"] 必须是字符串。`);
            continue;
          }
          const addrVal = rawAddr.trim();
          if (targetKey && addrVal) {
            parsedMap[targetKey] = addrVal;
          }
        }
        if (Object.keys(parsedMap).length > 0) {
          addressMap = parsedMap;
        }
      }
    }

    let sampleLines: string[] | undefined;
    if (obj.sampleLines !== undefined) {
      if (!Array.isArray(obj.sampleLines)) {
        errors.push(`人设「${name}」的 sampleLines 必须是数组。`);
      } else {
        const lines: string[] = [];
        const seen = new Set<string>();
        obj.sampleLines.forEach((item, idx) => {
          if (typeof item !== 'string') {
            errors.push(`人设「${name}」的 sampleLines[${idx}] 必须是字符串。`);
            return;
          }
          const trimmed = item.trim();
          if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            lines.push(trimmed);
          }
        });
        if (lines.length > 0) {
          sampleLines = lines;
        }
      }
    }

    const stages: PersonaStage[] = [];
    const twists: PersonaTwist[] = [];
    if (obj.stages !== undefined) {
      if (!Array.isArray(obj.stages)) {
        errors.push(`人设「${name}」的 stages 必须是数组。`);
      } else {
        obj.stages.forEach((st, idx) => {
          if (!st || typeof st !== 'object' || Array.isArray(st)) {
            errors.push(`人设「${name}」的 stages[${idx}] 必须是对象。`);
            return;
          }
          const rec = st as Record<string, unknown>;
          const rawFrom = rec.from !== undefined ? rec.from : rec.fromScene;
          const from = typeof rawFrom === 'string' ? rawFrom.trim() : '';
          const voice = typeof rec.voice === 'string' ? rec.voice.trim() : '';
          if (rec.branch !== undefined && typeof rec.branch !== 'string') {
            errors.push(`人设「${name}」的 stages[${idx}].branch 必须是字符串。`);
            return;
          }
          const branch = typeof rec.branch === 'string' ? rec.branch.trim() : '';
          if (!from || !voice) {
            errors.push(`人设「${name}」的 stages[${idx}] 必须包含非空字符串 from 与 voice。`);
            return;
          }
          stages.push(branch ? { fromScene: from, voice, branch } : { fromScene: from, voice });
        });
      }
    }
    if (obj.twists !== undefined) {
      if (!Array.isArray(obj.twists)) {
        errors.push(`人设「${name}」的 twists 必须是数组。`);
      } else {
        obj.twists.forEach((tw, idx) => {
          if (!tw || typeof tw !== 'object' || Array.isArray(tw)) {
            errors.push(`人设「${name}」的 twists[${idx}] 必须是对象。`);
            return;
          }
          const rec = tw as Record<string, unknown>;
          const rawAt = rec.at !== undefined ? rec.at : rec.atScene;
          const at = typeof rawAt === 'string' ? rawAt.trim() : '';
          const note = typeof rec.note === 'string' ? rec.note.trim() : '';
          if (rec.reveals !== undefined && typeof rec.reveals !== 'string') {
            errors.push(`人设「${name}」的 twists[${idx}].reveals 必须是字符串。`);
            return;
          }
          if (rec.branch !== undefined && typeof rec.branch !== 'string') {
            errors.push(`人设「${name}」的 twists[${idx}].branch 必须是字符串。`);
            return;
          }
          const reveals = typeof rec.reveals === 'string' ? rec.reveals.trim() : '';
          const branch = typeof rec.branch === 'string' ? rec.branch.trim() : '';
          if (!at || !note) {
            errors.push(`人设「${name}」的 twists[${idx}] 必须包含非空字符串 at 与 note。`);
            return;
          }
          twists.push(branch ? { atScene: at, note, reveals, branch } : { atScene: at, note, reveals });
        });
      }
    }
    if (!base && stages.length === 0 && twists.length === 0 && !firstPerson && !speechStyle && !addressMap && !sampleLines) {
      errors.push(`人设「${name}」缺少 base、stages 或 twists。`);
      continue;
    }
    const card: PersonaCard = { base, stages, twists };
    if (roleTier) card.roleTier = roleTier;
    if (firstPerson) card.firstPerson = firstPerson;
    if (speechStyle) card.speechStyle = speechStyle;
    if (addressMap) card.addressMap = addressMap;
    if (sampleLines) card.sampleLines = sampleLines;
    cards[name] = card;
  }
  return { cards, errors };
}

function readLessons(filePath: string): Array<{ cue: string; lesson: string; evidence: string }> {
  if (!safeIsFile(filePath)) return [];
  try {
    if (fs.statSync(filePath).size > MAX_JSON_BYTES) return [];
    return readJsonlRecords(filePath).map((obj) => ({
      cue: String(obj.cue ?? ''),
      lesson: String(obj.lesson ?? ''),
      evidence: String(obj.evidence ?? ''),
    }));
  } catch {
    return [];
  }
}

function mergeGlossaryMap(target: Record<string, string>, raw: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(raw)) {
    const ks = String(k).trim();
    const vs = typeof v === 'string' ? v.trim() : String(v ?? '').trim();
    if (ks && vs) target[ks] = vs;
  }
}

export function loadMemory(workspace: string, homeDir?: string | null): ProjectMemory {
  const root = projectExperienceDir(workspace, homeDir);
  const { cards, errors } = parsePersonaMap(readJsonObjectSafe<Record<string, unknown>>(path.join(root, 'persona.json'), MAX_JSON_BYTES) || {});
  const glossary: Record<string, string> = {};
  mergeGlossaryMap(glossary, readJsonObjectSafe<Record<string, unknown>>(path.join(root, 'glossary.json'), MAX_JSON_BYTES) || {});
  return { glossary, persona: cards, lessons: readLessons(path.join(root, 'lessons.jsonl')), personaErrors: errors };
}

export function normalizeCharacterGender(raw: unknown): CharacterGender {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'female' || s === 'f' || s === '女' || s === '女性') return 'female';
  if (s === 'male' || s === 'm' || s === '男' || s === '男性') return 'male';
  if (s === 'other' || s === '其他' || s === '非二元' || s === '中性') return 'other';
  return 'unknown';
}

function cleanSingleLine(v: unknown): string {
  return String(v ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export function readCharacterRoster(workspace: string): CharacterRosterStore | null {
  const raw = readJsonObjectSafe<Record<string, unknown>>(resolveWorkspacePaths(workspace).charactersFile, MAX_JSON_BYTES);
  if (!raw || raw.schema !== 1 || !Array.isArray(raw.characters)) return null;
  const status: 'draft' | 'locked' = raw.status === 'locked' ? 'locked' : 'draft';
  const characters: CharacterRosterEntry[] = [];
  for (const item of raw.characters) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const sourceName = cleanSingleLine(rec.sourceName);
    if (!sourceName) continue;
    const targetName = cleanSingleLine(rec.targetName);
    const id = cleanSingleLine(rec.id) || `ch_${sha256Hex(sourceName).slice(0, 8)}`;
    const speakerIds = Array.isArray(rec.speakerIds)
      ? Array.from(new Set(rec.speakerIds.map(cleanSingleLine).filter(Boolean)))
      : [];
    const aliases: CharacterAlias[] = [];
    const seenAlias = new Set<string>();
    if (Array.isArray(rec.aliases)) {
      for (const a of rec.aliases) {
        if (!a || typeof a !== 'object') continue;
        const ar = a as Record<string, unknown>;
        const as = cleanSingleLine(ar.source);
        const at = cleanSingleLine(ar.target);
        if (!as || !at || as === sourceName || seenAlias.has(as)) continue;
        seenAlias.add(as);
        aliases.push({ source: as, target: at });
      }
    }
    const samples = Array.isArray(rec.samples)
      ? Array.from(new Set(rec.samples.map((s) => cleanSingleLine(s).slice(0, 80)).filter(Boolean))).slice(0, 3)
      : [];
    const note = cleanSingleLine(rec.note);
    const occ =
      typeof rec.occurrences === 'number' && Number.isFinite(rec.occurrences) && rec.occurrences >= 0
        ? Math.floor(rec.occurrences)
        : 0;
    characters.push({
      id,
      sourceName,
      targetName,
      speakerIds,
      aliases,
      gender: normalizeCharacterGender(rec.gender),
      ...(note ? { note } : {}),
      occurrences: occ,
      samples,
    });
  }
  const dismissedNames = Array.isArray(raw.dismissedNames)
    ? Array.from(new Set(raw.dismissedNames.map(cleanSingleLine).filter(Boolean)))
    : [];
  return {
    schema: 1,
    status,
    classifyDigest: typeof raw.classifyDigest === 'string' ? raw.classifyDigest.trim() : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    ...(typeof raw.confirmedAt === 'string' && raw.confirmedAt ? { confirmedAt: raw.confirmedAt } : {}),
    ...(typeof raw.formId === 'string' && raw.formId ? { formId: raw.formId } : {}),
    characters,
    ...(dismissedNames.length ? { dismissedNames } : {}),
  };
}

const PURE_KANA_READING_RE = /^[\u3041-\u3096\u309D-\u309F\u30A1-\u30FA\u30FD-\u30FF\u30FC・･\s]+$/;
const SPEAKER_BRACKET_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['【', '】'], ['『', '』'], ['「', '」'], ['（', '）'], ['(', ')'], ['[', ']'],
];

const GENERIC_SPEAKER_LABELS = new Set([
  // Generic Japanese role / mob / system labels (non-proper-nouns)
  '先生', '少女', '少年', '女の子', '男の子', '老婆', '老人', '子供', '子供たち', '子供達', 'ガキ共',
  '店員', '警官', '駐在', '町長', '村長', '看護師', '医者', '運転手', '通行人', '女学生', '男学生',
  '生徒', '教師', '学生', '男性', '女性', '男子', '女子', '男たち', '女たち', '男達', '女達', '兵士',
  'みんな', '全員', '一同', 'アナウンス', 'アナウンサー', 'ナレーション', 'ナレーター', 'モノローグ',
  'システム', 'スタッフ', '？？？', '???',
  // Generic ASCII labels (matched lowercased)
  'voice', 'man', 'woman', 'boy', 'girl', 'narrator', 'system', 'unknown', 'everyone', 'all',
  'announcer', 'announcement', 'monologue', 'crowd', 'mob', 'staff', 'doctor', 'nurse', 'police',
  'teacher', 'student', 'students', 'clerk', 'driver', 'villager', 'mayor',
]);

/**
 * Return true if a speaker/character label is a generic non-proper-noun role
 * (e.g. single-character label like `声`/`男`, or generic role/mob/system label)
 * that should be excluded from dialogue substring glossary enforcement.
 */
export function isGenericSpeakerForSubstringGlossary(rawName: string): boolean {
  const s = stripSpeakerOuterBrackets(rawName);
  if (!s) return false;
  if (Array.from(s).length === 1) return true;
  return GENERIC_SPEAKER_LABELS.has(s.toLowerCase());
}

export function compileRosterToGlossary(
  roster: CharacterRosterStore | null | undefined,
  options?: { skipKanaIdentityAliases?: boolean; excludeGenericSpeakers?: boolean }
): Record<string, string> {
  if (!roster || roster.status !== 'locked' || !Array.isArray(roster.characters)) {
    return {};
  }
  const skipKanaIdentity = Boolean(options?.skipKanaIdentityAliases);
  const excludeGeneric = Boolean(options?.excludeGenericSpeakers);
  const out: Record<string, string> = {};
  for (const ch of roster.characters) {
    const src = ch.sourceName.trim();
    const tgt = ch.targetName.trim();
    if (src && tgt && !(excludeGeneric && isGenericSpeakerForSubstringGlossary(src))) {
      out[src] = tgt;
    }
    for (const alias of ch.aliases || []) {
      const aSrc = alias.source.trim();
      const aTgt = alias.target.trim();
      if (!aSrc || !aTgt || aSrc in out) continue;
      if (excludeGeneric && isGenericSpeakerForSubstringGlossary(aSrc)) continue;
      if (skipKanaIdentity && aSrc === aTgt && PURE_KANA_READING_RE.test(aTgt)) continue;
      out[aSrc] = aTgt;
    }
  }
  return out;
}

export function loadProfileMemory(workspace: string, homeDir: string | null, profile: LocalizationProfile): ProjectMemory {
  const base = loadMemory(workspace, homeDir);
  const glossary = { ...base.glossary };
  let persona = { ...base.persona };
  const personaErrors = [...base.personaErrors];

  const loadWorkspaceJsonFile = (relPath: string, fieldName: string): Record<string, unknown> => {
    const resolved = insideWorkspace(workspace, relPath);
    if (!resolved || !safeIsFile(resolved)) throw new ProfileError(`${fieldName} 不存在或不在工作区内：${relPath}`);
    const obj = readJsonObjectSafe<Record<string, unknown>>(resolved, MAX_JSON_BYTES);
    if (!obj) throw new ProfileError(`${fieldName} 不是合法的 JSON 对象：${relPath}`);
    return obj;
  };

  if (profile.glossaryFile) {
    mergeGlossaryMap(glossary, loadWorkspaceJsonFile(profile.glossaryFile, 'glossary_file'));
  }

  // Merge workspace persona (.papercup/data/vn/persona.json) over global experience persona,
  // before explicit profile.personaFile so precedence is: global < workspace < explicit persona_file.
  const wsPersonaPath = resolveWorkspacePaths(workspace).personaFile;
  if (safeIsFile(wsPersonaPath)) {
    const wsPersonaObj = readJsonObjectSafe<Record<string, unknown>>(wsPersonaPath, MAX_JSON_BYTES);
    if (wsPersonaObj) {
      const parsedWs = parsePersonaMap(wsPersonaObj);
      persona = { ...persona, ...parsedWs.cards };
      personaErrors.push(...parsedWs.errors);
    } else {
      personaErrors.push(`工作区人设文件不是合法的 JSON 对象：${WORKSPACE_PERSONA_REL}`);
    }
  }

  if (profile.personaFile) {
    const parsed = parsePersonaMap(loadWorkspaceJsonFile(profile.personaFile, 'persona_file'));
    persona = { ...persona, ...parsed.cards };
    personaErrors.push(...parsed.errors);
  }

  const roster = readCharacterRoster(workspace);
  let characters: CharacterRosterEntry[] = [];
  let charactersStatus: 'none' | 'draft' | 'locked' = 'none';
  if (roster) {
    charactersStatus = roster.status;
    if (roster.status === 'locked') {
      characters = roster.characters;
      Object.assign(
        glossary,
        compileRosterToGlossary(roster, {
          skipKanaIdentityAliases: profile.residueCheck && profile.targetLang.toLowerCase().startsWith('zh'),
          excludeGenericSpeakers: true,
        })
      );
    }
  }

  return { glossary, persona, lessons: base.lessons, personaErrors, characters, charactersStatus };
}

export function readiness(profile: LocalizationProfile, memory: ProjectMemory): ReadinessState {
  const reasons: string[] = [];
  if (memory.personaErrors.length > 0) {
    reasons.push(...memory.personaErrors);
  }
  if (profile.requireGlossary && Object.keys(memory.glossary).length === 0) {
    reasons.push('require_glossary=true，但术语表为空。');
  }
  const hasMemory = Object.keys(memory.glossary).length > 0 || Object.keys(memory.persona).length > 0;
  const quality: 'ok' | 'unreviewed' | 'degraded' =
    reasons.length > 0 ? 'degraded' : hasMemory ? 'ok' : 'unreviewed';
  return {
    ready: reasons.length === 0,
    quality,
    reasons,
  };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',') + '}';
}

export function profileDigest(profile: LocalizationProfile): string {
  const payload = {
    glossary_file: profile.glossaryFile,
    max_len_abs: profile.maxLenAbs,
    max_len_ratio: profile.maxLenRatio,
    mixed_rules: profile.mixedRules,
    narrative_pov: profile.narrativePov,
    persona_file: profile.personaFile,
    player_address: profile.playerAddress,
    require_glossary: profile.requireGlossary,
    residue_check: profile.residueCheck,
    source_lang: profile.sourceLang,
    target_lang: profile.targetLang,
  };
  return sha256Hex(stableJson(payload));
}

function digestCard(name: string, card: PersonaCard): unknown[] {
  const out: unknown[] = [
    name,
    card.base,
    card.stages.map((s) => (s.branch ? [s.fromScene, s.voice, s.branch] : [s.fromScene, s.voice])),
    card.twists.map((t) => (t.branch ? [t.atScene, t.note, t.reveals, t.branch] : [t.atScene, t.note, t.reveals])),
  ];
  const extra: Record<string, unknown> = {};
  if (card.roleTier) extra.roleTier = card.roleTier;
  if (card.firstPerson) extra.firstPerson = card.firstPerson;
  if (card.speechStyle) extra.speechStyle = card.speechStyle;
  if (card.addressMap && Object.keys(card.addressMap).length > 0) {
    extra.addressMap = Object.entries(card.addressMap).sort((a, b) => a[0].localeCompare(b[0]));
  }
  if (card.sampleLines && card.sampleLines.length > 0) {
    extra.sampleLines = card.sampleLines;
  }
  if (Object.keys(extra).length > 0) {
    out.push(extra);
  }
  return out;
}

export interface FormatPersonaOptions {
  activeSpeakers?: Iterable<string>;
  activeText?: string;
  characters?: readonly CharacterRosterEntry[];
  branch?: string;
  maxChars?: number;
}

const ROLE_TIER_LABEL: Record<CharacterRoleTier, string> = {
  main: '[主要角色]',
  supporting: '[配角]',
  minor: '[路人]',
};

const ROLE_TIER_ORDER: Record<CharacterRoleTier, number> = {
  main: 0,
  supporting: 1,
  minor: 2,
};

function stripSpeakerOuterBrackets(raw: string): string {
  let s = raw.trim();
  let stripped = true;
  while (stripped && s.length >= 2) {
    stripped = false;
    for (const [open, close] of SPEAKER_BRACKET_PAIRS) {
      if (s.startsWith(open) && s.endsWith(close)) {
        s = s.slice(open.length, s.length - close.length).trim();
        stripped = true;
        break;
      }
    }
  }
  return s;
}

function isAsciiSingleChar(token: string): boolean {
  return token.length === 1 && token.charCodeAt(0) <= 0x7f;
}

function matchesPersonaBranch(entryBranch: string | undefined, targetBranch: string): boolean {
  const b = typeof entryBranch === 'string' ? entryBranch.trim() : '';
  if (!b || b === 'common') return true;
  return Boolean(targetBranch && b === targetBranch);
}

export function formatPersonaForPrompt(
  persona: Record<string, PersonaCard>,
  options?: FormatPersonaOptions
): string {
  const entries = Object.entries(persona || {});
  if (entries.length === 0) return '';

  const characters = options?.characters ?? [];
  const targetBranch = typeof options?.branch === 'string' ? options.branch.trim() : '';
  const activeText = typeof options?.activeText === 'string' ? options.activeText : '';

  const activeSpeakerLower = new Set<string>();
  if (options?.activeSpeakers) {
    for (const rawSpk of options.activeSpeakers) {
      const trimmed = String(rawSpk ?? '').trim();
      if (!trimmed) continue;
      activeSpeakerLower.add(trimmed.toLowerCase());
      const unwrapped = stripSpeakerOuterBrackets(trimmed);
      if (unwrapped) activeSpeakerLower.add(unwrapped.toLowerCase());
    }
  }

  const hasActiveFilter = activeSpeakerLower.size > 0 || activeText.trim().length > 0;

  const indexed = entries.map(([key, card], origIdx) => {
    const tokens = new Set<string>();
    const addToken = (raw: string | undefined) => {
      const t = typeof raw === 'string' ? raw.trim() : '';
      if (!t) return;
      tokens.add(t);
      const unwrapped = stripSpeakerOuterBrackets(t);
      if (unwrapped) tokens.add(unwrapped);
    };
    addToken(key);
    const keyLowerSet = new Set(Array.from(tokens).map((t) => t.toLowerCase()));

    for (const ch of characters) {
      const chTokens: string[] = [
        ch.sourceName,
        ch.targetName,
        ...(ch.speakerIds ?? []),
        ...(ch.aliases ?? []).flatMap((a) => [a.source, a.target]),
      ];
      const matchesCard = chTokens.some((tok) => {
        const clean = typeof tok === 'string' ? tok.trim() : '';
        if (!clean) return false;
        const low = clean.toLowerCase();
        const unwrappedLow = stripSpeakerOuterBrackets(clean).toLowerCase();
        return keyLowerSet.has(low) || (unwrappedLow !== '' && keyLowerSet.has(unwrappedLow));
      });
      if (matchesCard) {
        for (const tok of chTokens) addToken(tok);
      }
    }

    let matched = false;
    if (hasActiveFilter) {
      for (const tok of tokens) {
        if (activeSpeakerLower.has(tok.toLowerCase())) {
          matched = true;
          break;
        }
        if (activeText && !isAsciiSingleChar(tok) && activeText.includes(tok)) {
          matched = true;
          break;
        }
      }
    }

    return { key, card, origIdx, matched };
  });

  const selected = hasActiveFilter
    ? (() => {
        const hits = indexed.filter((item) => item.matched);
        return hits.length > 0 ? hits : indexed;
      })()
    : indexed;

  selected.sort((a, b) => {
    const ta = a.card.roleTier ? ROLE_TIER_ORDER[a.card.roleTier] : 3;
    const tb = b.card.roleTier ? ROLE_TIER_ORDER[b.card.roleTier] : 3;
    return ta - tb || a.origIdx - b.origIdx;
  });

  const lines: string[] = [];
  for (const { key, card } of selected) {
    const tierPrefix = card.roleTier ? `${ROLE_TIER_LABEL[card.roleTier]} ` : '';
    const parts: string[] = [];
    if (card.base?.trim()) parts.push(card.base.trim());
    if (card.firstPerson?.trim()) parts.push(`自称：${card.firstPerson.trim()}`);
    if (card.speechStyle?.trim()) parts.push(`语癖：${card.speechStyle.trim()}`);
    if (card.addressMap && Object.keys(card.addressMap).length > 0) {
      const pairs = Object.entries(card.addressMap)
        .filter(([k, v]) => k.trim() && v.trim())
        .map(([k, v]) => `${k.trim()}→${v.trim()}`);
      if (pairs.length > 0) parts.push(`称呼：${pairs.join('；')}`);
    }
    const filteredStages = (card.stages ?? []).filter((s) => matchesPersonaBranch(s.branch, targetBranch));
    if (filteredStages.length > 0) {
      parts.push(`阶段：${filteredStages.map((s) => `${s.fromScene}→${s.voice}`).join('；')}`);
    }
    const filteredTwists = (card.twists ?? []).filter((t) => matchesPersonaBranch(t.branch, targetBranch));
    if (filteredTwists.length > 0) {
      parts.push(
        `转折：${filteredTwists.map((t) => `${t.atScene}:${t.note}${t.reveals ? `(${t.reveals})` : ''}`).join('；')}`
      );
    }
    if (card.sampleLines && card.sampleLines.length > 0) {
      const samples = card.sampleLines.map((s) => s.trim()).filter(Boolean).slice(0, 3);
      if (samples.length > 0) parts.push(`例句：${samples.join(' / ')}`);
    }
    const header = `- ${tierPrefix}${key}`;
    lines.push(parts.length > 0 ? `${header}：${parts.join(' | ')}` : header);
  }

  const maxChars =
    typeof options?.maxChars === 'number' && Number.isFinite(options.maxChars) && options.maxChars > 0
      ? Math.floor(options.maxChars)
      : 0;
  if (!maxChars) {
    return lines.join('\n');
  }

  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    const sepLen = out.length > 0 ? 1 : 0;
    if (used + sepLen + line.length <= maxChars) {
      out.push(line);
      used += sepLen + line.length;
    } else if (out.length === 0) {
      out.push(maxChars > 1 ? `${line.slice(0, maxChars - 1)}…` : line.slice(0, maxChars));
      break;
    } else {
      break;
    }
  }
  return out.join('\n');
}

export function personaDigest(persona: Record<string, PersonaCard>): string {
  const arr = Object.entries(persona)
    .map(([n, c]) => digestCard(n, c))
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return sha256Hex(stableJson(arr));
}

export function memoryDigest(memory: ProjectMemory): string {
  const payload = {
    glossary: Object.entries(memory.glossary).sort((a, b) => a[0].localeCompare(b[0])),
    lessons: memory.lessons.slice(-MAX_LESSONS).map((l) => [l.cue, l.lesson, l.evidence]),
    persona: Object.entries(memory.persona)
      .map(([n, c]) => digestCard(n, c))
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  };
  return sha256Hex(stableJson(payload));
}

/* ---------- Skeleton, Line Split & CP932/UTF-8 Encoding ---------- */

export type PieceKind = 'text' | 'literal' | 'control';
export type EngineProfile = 'kag' | 'renpy';

export interface Piece {
  kind: PieceKind;
  value: string;
}

export class Skeleton {
  constructor(
    public readonly pieces: Piece[] = [],
    public readonly profile: EngineProfile = 'kag'
  ) {}

  source(): string {
    return this.pieces.map((p) => p.value).join('');
  }

  textSlots(): string[] {
    return this.pieces.filter((p) => p.kind === 'text').map((p) => p.value);
  }

  hasText(): boolean {
    return this.pieces.some((p) => p.kind === 'text');
  }
}

export interface SplitLines {
  newline: string;
  trailingNewline: boolean;
  lines: string[];
}

export interface ParsedLine {
  locked: boolean;
  speaker: string | null;
  anchor: string | null;
  skeleton: Skeleton;
}

export function splitLines(text: string): SplitLines {
  if (!text) return { newline: '\n', trailingNewline: false, lines: [] };
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = text.endsWith(newline);
  const parts = text.split(newline);
  if (trailingNewline) parts.pop();
  return { newline, trailingNewline, lines: parts };
}

function pushTextPiece(buffer: string, pieces: Piece[]): void {
  if (!buffer) return;
  const trimmed = buffer.trim();
  if (!trimmed) {
    pieces.push({ kind: 'literal', value: buffer });
    return;
  }
  const start = buffer.indexOf(trimmed);
  const end = start + trimmed.length;
  if (start > 0) pieces.push({ kind: 'literal', value: buffer.slice(0, start) });
  pieces.push({ kind: 'text', value: trimmed });
  if (end < buffer.length) pieces.push({ kind: 'literal', value: buffer.slice(end) });
}

export function lexInline(inputText: string, profile: EngineProfile = 'kag'): Skeleton {
  const pieces: Piece[] = [];
  let text = '';
  let i = 0;
  const emitControl = (value: string, advance: number) => {
    pushTextPiece(text, pieces);
    text = '';
    pieces.push({ kind: 'control', value });
    i += advance;
  };
  while (i < inputText.length) {
    const ch = inputText[i];
    const next = inputText[i + 1];
    if (ch === '\\' && next === 'n') {
      emitControl('\\n', 2);
    } else if (ch === '\r') {
      emitControl(next === '\n' ? '\r\n' : '\r', next === '\n' ? 2 : 1);
    } else if (ch === '\n') {
      emitControl('\n', 1);
    } else if (profile === 'renpy' && (ch === '{' || ch === '}' || ch === '[' || ch === ']') && next === ch) {
      emitControl(ch + ch, 2);
    } else if (ch === '[' || (profile === 'renpy' && ch === '{')) {
      const closeIdx = inputText.indexOf(ch === '[' ? ']' : '}', i + 1);
      const val = closeIdx < 0 ? inputText.slice(i) : inputText.slice(i, closeIdx + 1);
      emitControl(val, val.length);
    } else if (ch === ']' || (profile === 'renpy' && ch === '}')) {
      emitControl(ch, 1);
    } else {
      text += ch;
      i += 1;
    }
  }
  pushTextPiece(text, pieces);
  return new Skeleton(pieces, profile);
}

function splitKsSpeaker(line: string): { speaker: string | null; prefix: Piece | null; rest: string } {
  if (!line.startsWith('【')) return { speaker: null, prefix: null, rest: line };
  const end = line.indexOf('】');
  if (end < 0) return { speaker: null, prefix: null, rest: line };
  const name = line.slice(1, end);
  if (!name.trim()) return { speaker: null, prefix: null, rest: line };
  return {
    speaker: name,
    prefix: { kind: 'control', value: line.slice(0, end + 1) },
    rest: line.slice(end + 1),
  };
}

export function parseKsLine(line: string): ParsedLine {
  const trimmed = line.replace(/^\s+/, '');
  if (!trimmed || trimmed.startsWith('@') || trimmed.startsWith(';')) {
    return {
      locked: true,
      speaker: null,
      anchor: null,
      skeleton: new Skeleton(line ? [{ kind: 'control', value: line }] : [], 'kag'),
    };
  }
  if (trimmed.startsWith('*')) {
    const rest = trimmed.replace(/^\*+\s*/, '');
    const anchor = rest.split('|', 1)[0].trim();
    return {
      locked: true,
      speaker: null,
      anchor,
      skeleton: new Skeleton(line ? [{ kind: 'control', value: line }] : [], 'kag'),
    };
  }
  const { speaker, prefix, rest } = splitKsSpeaker(line);
  const skel = lexInline(rest, 'kag');
  const pieces = prefix ? [prefix, ...skel.pieces] : skel.pieces;
  const full = new Skeleton(pieces, 'kag');
  return { locked: !full.hasText(), speaker, anchor: null, skeleton: full };
}
