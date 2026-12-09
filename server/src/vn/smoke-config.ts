/**
 * Global & workspace configuration for runtime patch smoke testing (`vn_smoke_test`).
 *
 * Persisted globally at `~/.papercup/smoke.json` (editable via Web UI Settings),
 * with optional per-workspace overrides via `papercup.toml [vn.smoke]`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, readJsonSafe, resolveHomeDir, safeIsDir, safeIsFile } from './fs-safe.js';
import { pickTomlBool, pickTomlInt, pickTomlString, readWorkspaceTomlSection } from './profile.js';
import {
  WORKSPACE_SMOKE_PRE_TRANSLATE_REL,
  WORKSPACE_SMOKE_REPORT_REL,
  resolveWorkspacePaths,
} from './workspace-paths.js';

export const SMOKE_REPORT_REL = WORKSPACE_SMOKE_REPORT_REL;
export const SMOKE_PRE_TRANSLATE_REL = WORKSPACE_SMOKE_PRE_TRANSLATE_REL;

export type SmokeRuleSeverity = 'error' | 'warning' | 'info';

export type SmokeMode = 'boot' | 'direct_scene' | 'auto';

export interface SmokeStageSummary {
  ok: boolean;
  errorCount: number;
  warningCount: number;
  stepsAdvanced: number;
  durationMs: number;
  visionStatus: string;
  createdAt: string;
  patchManifestSha256?: string;
  sceneJumpOverlay?: string;
}

export type SmokeRuleId =
  | 'harness.driver_failed'
  | 'runtime.launch_failed'
  | 'runtime.locale_emulator_profile_missing'
  | 'runtime.locale_emulator_fallback'
  | 'runtime.crash'
  | 'runtime.early_exit'
  | 'runtime.unexpected_exit'
  | 'runtime.error_dialog'
  | 'runtime.hang'
  | 'hook.unavailable'
  | 'text.mojibake'
  | 'text.not_patched'
  | 'font.missing_glyphs'
  | 'input.ignored_background'
  | 'capture.env_black_screen'
  | 'probe.unverified_render'
  | 'dialogue.not_advanced'
  | 'ui_localize.config_not_captured'
  | 'vision.skipped'
  | 'vision.defect';

export interface SmokeFinding {
  ruleId: SmokeRuleId | (string & {});
  severity: SmokeRuleSeverity;
  message: string;
  evidence?: Record<string, unknown>;
}

export interface SmokeCrashInfo {
  exitCode?: number | null;
  faultingModule?: string;
  exceptionCode?: string;
  faultOffset?: string;
  rawEvent?: string;
}

export interface SmokeCapturedFrame {
  label: 'title' | 'config' | 'dialogue_start' | 'dialogue_mid' | 'dialogue_end' | 'error';
  step: number;
  path: string;
  relPath: string;
  hash: string;
  width: number;
  height: number;
}

export interface SmokeVisionDefect {
  severity: 'error' | 'warning';
  kind: string;
  description: string;
  frame?: string;
}

export interface SmokeOverlayFileEntry {
  rel: string;
  sha256: string;
  bytes: number;
  existedBefore?: boolean;
}

export interface PreTranslateSmokeProbeInfo {
  engine?: string;
  track: 'scenario' | 'ui';
  id: string;
  file: string;
  line: number;
  source: string;
  target: string;
  targetEncoding: string;
  additionalProbes?: Array<{
    id: string;
    file: string;
    line: number;
    source: string;
    target: string;
  }>;
  savedProbeDir?: string;
}

export interface PreTranslateSmokeRecord {
  schema: 1;
  phase: 'pre_translate';
  createdAt: string;
  engine: string;
  skillName: string;
  skillPipeline: 'skill' | 'direct';
  skillDigest: string;
  ok: boolean;
  failureKind?: 'patch' | 'harness';
  targetExe: string;
  stepsAdvanced: number;
  durationMs: number;
  errorCount: number;
  warningCount: number;
  errorRules: string[];
  probe: PreTranslateSmokeProbeInfo;
  overlayFiles: SmokeOverlayFileEntry[];
  reportPath: string;
}

export interface SmokeReport {
  schema: 1;
  createdAt: string;
  phase?: 'post_translate' | 'pre_translate';
  mode?: 'manifest' | 'overlay';
  smokeMode?: SmokeMode;
  adapterVerifyDigest?: string;
  sceneJumpOverlay?: string;
  sceneJumpFiles?: SmokeOverlayFileEntry[];
  dialogueTransitions?: number;
  stages?: Partial<Record<'boot' | 'direct_scene', SmokeStageSummary>>;
  skillEngine?: string;
  skillDigest?: string;
  preTranslateProbe?: PreTranslateSmokeProbeInfo;
  patchManifestPath: string;
  patchManifestSha256: string;
  overlayPath?: string;
  overlayTarget?: string;
  overlayDigest?: string;
  overlayFiles?: SmokeOverlayFileEntry[];
  targetExe: string;
  targetArch: 'x86' | 'x64' | 'unknown';
  usedLocaleEmulator: boolean;
  usedTextractor: boolean;
  usedProxyDll?: string;
  inputMode: 'background' | 'foreground_fallback' | 'none';
  durationMs: number;
  stepsAdvanced: number;
  verifyUiLocalization?: boolean;
  configFrameCaptured?: boolean;
  repairRound: number;
  maxRepairRounds: number;
  repairLimitReached: boolean;
  ok: boolean;
  failureKind?: 'patch' | 'harness';
  errorCount: number;
  warningCount: number;
  findings: SmokeFinding[];
  crash?: SmokeCrashInfo;
  textractor?: {
    available: boolean;
    linesCaptured: number;
    matchedTranslated: number;
    matchedSource: number;
    sampleLines: string[];
  };
  screenshots: SmokeCapturedFrame[];
  diagnosticsDir?: string;
  diagnosticsFiles?: string[];
  unverifiedRender?: boolean;
  vision?: {
    status: 'checked' | 'skipped';
    reason?: string;
    skippedByParam?: boolean;
    clickAttempted?: boolean;
    defects: SmokeVisionDefect[];
  };
  summary: string;
}

export function readSmokeReport(workspace: string): SmokeReport | null {
  const parsed = readJsonSafe<SmokeReport>(resolveWorkspacePaths(workspace).smokeReportFile);
  return parsed?.schema === 1 ? parsed : null;
}

export function readPreTranslateSmokeRecord(workspace: string): PreTranslateSmokeRecord | null {
  const parsed = readJsonSafe<PreTranslateSmokeRecord>(resolveWorkspacePaths(workspace).smokePreTranslateFile);
  return parsed?.schema === 1 && parsed.phase === 'pre_translate' ? parsed : null;
}

export interface SmokeTestConfig {
  enabled: boolean;
  visionEnabled: boolean;
  visionModel: string;
  textractorPath: string;
  localeEmulatorPath: string;
  timeoutSec: number;
  advanceSteps: number;
  maxScreenshots: number;
  maxRepairRounds: number;
  strictSilent: boolean;
  muteAudio: boolean;
}

export type SmokeOverrideConfig = Partial<SmokeTestConfig>;

export interface SmokeToolStatus {
  platformSupported: boolean;
  textractor: {
    configured: boolean;
    available: boolean;
    x86Path: string | null;
    x64Path: string | null;
    fallbackPath: string | null;
    note: string;
  };
  localeEmulator: {
    configured: boolean;
    available: boolean;
    leProcPath: string | null;
    note: string;
  };
}

export interface SmokeConfigState {
  global: SmokeTestConfig;
  workspaceOverride: SmokeOverrideConfig | null;
  effective: SmokeTestConfig;
  tools: SmokeToolStatus;
}

export const DEFAULT_SMOKE_CONFIG: SmokeTestConfig = {
  enabled: false,
  visionEnabled: true,
  visionModel: '',
  textractorPath: '',
  localeEmulatorPath: '',
  timeoutSec: 90,
  advanceSteps: 25,
  maxScreenshots: 4,
  maxRepairRounds: 2,
  strictSilent: false,
  muteAudio: true,
};

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  return Number.isFinite(num) ? Math.max(min, Math.min(max, Math.round(num))) : fallback;
}

function normalizePathInput(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().replace(/^["']|["']$/g, '') : '';
}

export function normalizeSmokeConfig(
  raw: Partial<Record<string, unknown>> | null | undefined,
  base: SmokeTestConfig = DEFAULT_SMOKE_CONFIG
): SmokeTestConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const bool = (k: keyof SmokeTestConfig) => (typeof src[k] === 'boolean' ? (src[k] as boolean) : (base[k] as boolean));
  return {
    enabled: bool('enabled'),
    visionEnabled: bool('visionEnabled'),
    visionModel:
      typeof src.visionModel === 'string' ? src.visionModel.trim() : src.visionModel === null ? '' : base.visionModel,
    textractorPath: src.textractorPath !== undefined ? normalizePathInput(src.textractorPath) : base.textractorPath,
    localeEmulatorPath:
      src.localeEmulatorPath !== undefined ? normalizePathInput(src.localeEmulatorPath) : base.localeEmulatorPath,
    timeoutSec: clampInt(src.timeoutSec, base.timeoutSec, 15, 300),
    advanceSteps: clampInt(src.advanceSteps, base.advanceSteps, 3, 100),
    maxScreenshots: clampInt(src.maxScreenshots, base.maxScreenshots, 1, 12),
    maxRepairRounds: clampInt(src.maxRepairRounds, base.maxRepairRounds, 0, 5),
    strictSilent: bool('strictSilent'),
    muteAudio: bool('muteAudio'),
  };
}

export function resolveSmokeConfigPath(homeDir?: string | null): string {
  return path.join(homeDir?.trim() ? path.resolve(homeDir) : resolveHomeDir(), 'smoke.json');
}

export function loadGlobalSmokeConfig(homeDir?: string | null): SmokeTestConfig {
  const parsed = readJsonSafe<Record<string, unknown>>(resolveSmokeConfigPath(homeDir));
  return parsed ? normalizeSmokeConfig(parsed, DEFAULT_SMOKE_CONFIG) : { ...DEFAULT_SMOKE_CONFIG };
}

export function saveGlobalSmokeConfig(
  patch: Partial<SmokeTestConfig>,
  homeDir?: string | null
): SmokeTestConfig {
  const filePath = resolveSmokeConfigPath(homeDir);
  const current = loadGlobalSmokeConfig(homeDir);
  const next = normalizeSmokeConfig({ ...current, ...patch }, current);
  atomicWriteFile(filePath, JSON.stringify(next, null, 2) + '\n', {
    onSymlink: (p) => new Error(`Refusing to write symlink smoke config: ${p}`),
  });
  return next;
}

export function loadWorkspaceSmokeOverride(workspace: string): SmokeOverrideConfig | null {
  const tbl = readWorkspaceTomlSection(workspace, 'vn.smoke');
  if (!tbl) return null;
  const raw: Partial<SmokeTestConfig> = {
    enabled: pickTomlBool(tbl, 'enabled'),
    visionEnabled: pickTomlBool(tbl, 'vision_enabled', 'visionEnabled'),
    visionModel: pickTomlString(tbl, 'vision_model', 'visionModel'),
    textractorPath: pickTomlString(tbl, 'textractor_path', 'textractorPath'),
    localeEmulatorPath: pickTomlString(tbl, 'locale_emulator_path', 'localeEmulatorPath'),
    timeoutSec: pickTomlInt(tbl, 15, 300, 'timeout_sec', 'timeoutSec'),
    advanceSteps: pickTomlInt(tbl, 3, 100, 'advance_steps', 'advanceSteps'),
    maxScreenshots: pickTomlInt(tbl, 1, 12, 'max_screenshots', 'maxScreenshots'),
    maxRepairRounds: pickTomlInt(tbl, 0, 5, 'max_repair_rounds', 'maxRepairRounds'),
    strictSilent: pickTomlBool(tbl, 'strict_silent', 'strictSilent'),
    muteAudio: pickTomlBool(tbl, 'mute_audio', 'muteAudio'),
  };
  const out: SmokeOverrideConfig = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function mergeSmokeConfig(
  globalCfg: SmokeTestConfig,
  wsOverride: SmokeOverrideConfig | null
): SmokeTestConfig {
  return wsOverride ? normalizeSmokeConfig({ ...globalCfg, ...wsOverride }, globalCfg) : { ...globalCfg };
}

function findNamedExeInDir(dir: string, targets: string[]): string | null {
  for (const name of targets) {
    const direct = path.join(dir, name);
    if (safeIsFile(direct)) return direct;
  }
  try {
    const entries = fs.readdirSync(dir);
    for (const target of targets) {
      const low = target.toLowerCase();
      const found = entries.find((e) => e.toLowerCase() === low);
      if (found) {
        const full = path.join(dir, found);
        if (safeIsFile(full)) return full;
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return null;
}

export interface LocaleEmulatorProfile {
  guid: string;
  name: string;
  location: string;
}

export function listLocaleEmulatorProfiles(leProcPath: string): LocaleEmulatorProfile[] {
  if (!leProcPath) return [];
  const cfgPath = path.join(path.dirname(leProcPath), 'LEConfig.xml');
  if (!safeIsFile(cfgPath)) return [];
  try {
    const xml = fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '');
    const out: LocaleEmulatorProfile[] = [];
    const re = /<Profile\b([^>]*)>([\s\S]*?)<\/Profile>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) {
      const guid = /\bGuid="([^"]+)"/i.exec(m[1] || '')?.[1]?.trim() || '';
      if (!guid) continue;
      out.push({
        guid,
        name: /\bName="([^"]+)"/i.exec(m[1] || '')?.[1]?.trim() || '',
        location: /<Location>\s*([^<]+?)\s*<\/Location>/i.exec(m[2] || '')?.[1]?.trim() || '',
      });
    }
    return out;
  } catch {
    return [];
  }
}

const LE_CODEPAGE_LOCALES: Record<number, readonly string[]> = {
  936: ['zh-cn', 'zh-sg', 'zh-hans', 'zh-hans-cn', 'zh-hans-sg'],
  932: ['ja-jp', 'ja'],
  950: ['zh-tw', 'zh-hk', 'zh-mo', 'zh-hant', 'zh-hant-tw', 'zh-hant-hk'],
  949: ['ko-kr', 'ko'],
};

export function findLocaleEmulatorProfileGuid(
  leProcPath: string | null | undefined,
  targetCodepage?: number | null
): string | null {
  if (!leProcPath) return null;
  const profiles = listLocaleEmulatorProfiles(leProcPath);
  const effectiveCp = typeof targetCodepage === 'number' ? targetCodepage : 932;
  const compatLocales = LE_CODEPAGE_LOCALES[effectiveCp];
  if (!profiles.length || !compatLocales) return null;

  const normLoc = (raw: string) => raw.trim().toLowerCase().replace(/_/g, '-');
  for (const wanted of compatLocales) {
    const exact = profiles.find((p) => normLoc(p.location) === wanted);
    if (exact) return exact.guid;
  }
  // Allow subtag prefix fallback ONLY for unambiguous single-codepage languages (ja/ko),
  // NEVER across zh-CN (CP936) and zh-TW (CP950), and NEVER blindly fall back to profiles[0].
  if (effectiveCp === 932 || effectiveCp === 949) {
    const prefix = effectiveCp === 932 ? 'ja-' : 'ko-';
    return profiles.find((p) => normLoc(p.location).startsWith(prefix))?.guid ?? null;
  }
  return null;
}

function scanTextractorDir(dir: string): { x86Path: string | null; x64Path: string | null; fallbackPath: string | null } {
  const findSub = (sub: string) => {
    const p = path.join(dir, sub);
    return safeIsDir(p) ? findNamedExeInDir(p, ['TextractorCLI.exe']) : null;
  };
  return {
    x86Path: findSub('x86'),
    x64Path: findSub('x64'),
    fallbackPath: findNamedExeInDir(dir, ['TextractorCLI.exe']),
  };
}

export function inspectSmokeTools(cfg: SmokeTestConfig): SmokeToolStatus {
  const platformSupported = process.platform === 'win32';
  let tr: { x86Path: string | null; x64Path: string | null; fallbackPath: string | null } = {
    x86Path: null,
    x64Path: null,
    fallbackPath: null,
  };
  const rawTr = cfg.textractorPath.trim();
  if (rawTr) {
    const resolved = path.resolve(rawTr);
    if (safeIsFile(resolved)) {
      const parentName = path.basename(path.dirname(resolved)).toLowerCase();
      const grandParent = path.dirname(path.dirname(resolved));
      const findSibling = (sub: string) => {
        const p = path.join(grandParent, sub);
        return safeIsDir(p) ? findNamedExeInDir(p, ['TextractorCLI.exe']) : null;
      };
      if (parentName === 'x86') tr = { x86Path: resolved, x64Path: findSibling('x64'), fallbackPath: null };
      else if (parentName === 'x64') tr = { x86Path: findSibling('x86'), x64Path: resolved, fallbackPath: null };
      else tr.fallbackPath = resolved;
    } else if (safeIsDir(resolved)) {
      tr = scanTextractorDir(resolved);
      if (!tr.x86Path && !tr.x64Path && !tr.fallbackPath) {
        for (const subName of ['Textractor', 'textractor']) {
          const nested = path.join(resolved, subName);
          if (safeIsDir(nested)) {
            const inner = scanTextractorDir(nested);
            if (inner.x86Path || inner.x64Path || inner.fallbackPath) {
              tr = inner;
              break;
            }
          }
        }
      }
    }
  }
  const { x86Path, x64Path, fallbackPath } = tr;
  const trAvailable = Boolean(x86Path || x64Path || fallbackPath);
  const trNote = !rawTr
    ? '未配置（可选；未配置时跳过文本钩子规则，仅做崩溃/卡死与视觉检查）'
    : trAvailable
      ? `已就绪（${[x86Path ? 'x86' : '', x64Path ? 'x64' : '', !x86Path && !x64Path && fallbackPath ? path.basename(fallbackPath) : ''].filter(Boolean).join(' + ')}）`
      : `未找到 TextractorCLI.exe：${rawTr}`;

  const rawLe = cfg.localeEmulatorPath.trim();
  const leResolved = rawLe ? path.resolve(rawLe) : '';
  const leProcPath = !rawLe
    ? null
    : safeIsFile(leResolved)
      ? leResolved
      : safeIsDir(leResolved)
        ? findNamedExeInDir(leResolved, ['LEProc.exe'])
        : null;
  const leAvailable = Boolean(leProcPath);
  const leLocSummary = (leProcPath ? listLocaleEmulatorProfiles(leProcPath) : [])
    .map((p) => p.location)
    .filter(Boolean)
    .join(' / ');
  const leNote = !rawLe
    ? '未配置（可选；部分 CP932/GBK 引擎如需区域模拟可指定 LEProc.exe）'
    : leAvailable
      ? `已就绪（${path.basename(leProcPath!)}${leLocSummary ? `，配置：${leLocSummary}` : ''}）`
      : `未找到 LEProc.exe：${rawLe}`;

  return {
    platformSupported,
    textractor: { configured: Boolean(rawTr), available: trAvailable, x86Path, x64Path, fallbackPath, note: trNote },
    localeEmulator: { configured: Boolean(rawLe), available: leAvailable, leProcPath, note: leNote },
  };
}

export function selectTextractorCliForArch(
  tools: SmokeToolStatus,
  arch: 'x86' | 'x64' | 'unknown'
): string | null {
  // Never cross-fallback x86 <-> x64 because cross-architecture DLL injection always fails on Windows.
  if (arch === 'x64') return tools.textractor.x64Path || tools.textractor.fallbackPath || null;
  if (arch === 'x86') return tools.textractor.x86Path || tools.textractor.fallbackPath || null;
  return tools.textractor.x86Path || tools.textractor.fallbackPath || tools.textractor.x64Path || null;
}

export function resolveLocaleEmulatorLaunch(params: {
  leProcPath: string | null | undefined;
  exeArch: 'x86' | 'x64' | 'unknown';
  allowUnknownArch: boolean;
  usedProxyDll?: string;
  manifestHook?: { needed?: boolean; codepage?: number | null } | null;
  explicitUseLe?: boolean;
}): {
  shouldUseLe: boolean;
  leProfileGuid: string | null;
  leProfileWarning?: string;
} {
  const leProcPath = params.leProcPath?.trim() || null;
  const canUseLeForArch = params.allowUnknownArch ? params.exeArch !== 'x64' : params.exeArch === 'x86';
  const defaultUseLe = Boolean(canUseLeForArch && !params.usedProxyDll && params.manifestHook?.needed);
  const leRequested = Boolean(leProcPath && canUseLeForArch && (params.explicitUseLe ?? defaultUseLe));
  const targetCodepage = params.manifestHook?.codepage ?? null;
  const leProfileGuid =
    leRequested && leProcPath ? findLocaleEmulatorProfileGuid(leProcPath, targetCodepage) : null;
  if (leRequested && leProcPath && !leProfileGuid) {
    const existingProfiles = listLocaleEmulatorProfiles(leProcPath);
    if (targetCodepage != null || existingProfiles.length > 0) {
      return {
        shouldUseLe: false,
        leProfileGuid: null,
        leProfileWarning:
          targetCodepage != null
            ? `LEConfig.xml 中未找到匹配目标代码页 ${targetCodepage} 的 Locale Emulator 配置，已跳过 LE 启动以避免以错误区域代码页运行导致乱码。`
            : 'LEConfig.xml 中未找到匹配的日区（ja-JP）Locale Emulator 配置，已跳过 LE 启动。',
      };
    }
  }
  return { shouldUseLe: leRequested, leProfileGuid };
}

export function getSmokeConfigState(workspace: string, homeDir?: string | null): SmokeConfigState {
  const globalCfg = loadGlobalSmokeConfig(homeDir);
  const wsOverride = loadWorkspaceSmokeOverride(workspace);
  const effective = mergeSmokeConfig(globalCfg, wsOverride);
  const tools = inspectSmokeTools(effective);
  return {
    global: globalCfg,
    workspaceOverride: wsOverride,
    effective,
    tools,
  };
}
