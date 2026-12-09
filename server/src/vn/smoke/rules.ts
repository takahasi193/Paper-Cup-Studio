/**
 * Deterministic smoke-test rule evaluation (`runtime.*`, `text.*`, `vision.*`, `hook.*`),
 * PNG uniform-screen detection, Textractor mojibake analysis, and smoke report / repair state I/O.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { TRACKS, readResultsJsonl } from '../classify.js';
import { loadPatchedFontManifest, scanWorkspaceBundledFonts } from '../fonts.js';
import {
  atomicWriteFile,
  displayRel,
  isSymlinkPath,
  readJsonSafe,
  realpathSafe,
  safeIsFile,
  sha256Hex,
} from '../fs-safe.js';
import { encodeText } from '../profile.js';
import {
  DEFAULT_SMOKE_CONFIG,
  SMOKE_PRE_TRANSLATE_REL,
  SMOKE_REPORT_REL,
  readPreTranslateSmokeRecord,
  readSmokeReport,
  type PreTranslateSmokeProbeInfo,
  type PreTranslateSmokeRecord,
  type SmokeCapturedFrame,
  type SmokeCrashInfo,
  type SmokeFinding,
  type SmokeMode,
  type SmokeOverlayFileEntry,
  type SmokeReport,
  type SmokeRuleId,
  type SmokeRuleSeverity,
  type SmokeStageSummary,
  type SmokeTestConfig,
  type SmokeVisionDefect,
} from '../smoke-config.js';
import {
  WORKSPACE_SMOKE_FAILURES_REL,
  WORKSPACE_SMOKE_FRAMES_REL,
  WORKSPACE_SMOKE_REPAIR_REL,
  resolveWorkspacePaths,
} from '../workspace-paths.js';

export {
  SMOKE_PRE_TRANSLATE_REL,
  SMOKE_REPORT_REL,
  readPreTranslateSmokeRecord,
  readSmokeReport,
  type PreTranslateSmokeProbeInfo,
  type PreTranslateSmokeRecord,
  type SmokeCapturedFrame,
  type SmokeCrashInfo,
  type SmokeFinding,
  type SmokeMode,
  type SmokeOverlayFileEntry,
  type SmokeReport,
  type SmokeRuleId,
  type SmokeRuleSeverity,
  type SmokeStageSummary,
  type SmokeVisionDefect,
};

export const SMOKE_FRAMES_REL = WORKSPACE_SMOKE_FRAMES_REL;
export const SMOKE_REPAIR_REL = WORKSPACE_SMOKE_REPAIR_REL;
export const SMOKE_FAILURES_REL = WORKSPACE_SMOKE_FAILURES_REL;
export const MAX_RETAINED_SMOKE_FAILURES = 3;
export const SMOKE_HARNESS_ERROR_RULES = new Set([
  'harness.driver_failed',
  'capture.env_black_screen',
]);

export const UNTRANSLATED_UI_VISION_DEFECT_KINDS = new Set([
  'untranslated_ui',
  'untranslated_ui_title',
  'untranslated_ui_config',
]);

export function isUntranslatedUiVisionDefectKind(kind: unknown): boolean {
  if (typeof kind !== 'string') return false;
  return UNTRANSLATED_UI_VISION_DEFECT_KINDS.has(kind.trim().toLowerCase());
}

export function isUntranslatedUiVisionFinding(
  finding: Pick<SmokeFinding, 'ruleId' | 'severity' | 'evidence'>
): boolean {
  if (finding.ruleId !== 'vision.defect') return false;
  const kind =
    finding.evidence && typeof finding.evidence === 'object'
      ? (finding.evidence as Record<string, unknown>).kind
      : undefined;
  return isUntranslatedUiVisionDefectKind(kind);
}

export function isUntranslatedUiOnlyErrors(
  findings: ReadonlyArray<Pick<SmokeFinding, 'ruleId' | 'severity' | 'evidence'>>
): boolean {
  const errors = findings.filter((f) => f.severity === 'error');
  return errors.length > 0 && errors.every((f) => isUntranslatedUiVisionFinding(f));
}

let smokeRunSeq = 0;

export function nextSmokeRunSeq(): number {
  return ++smokeRunSeq;
}

export function createSmokeRunId(prefix: string): string {
  return `${prefix}-${Date.now()}-${String(nextSmokeRunSeq()).padStart(3, '0')}-${process.pid}`;
}

export function isoNowSeconds(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function isHarnessOnlyErrors(errorRules: readonly string[]): boolean {
  return errorRules.length > 0 && errorRules.every((r) => SMOKE_HARNESS_ERROR_RULES.has(r));
}

export class SmokeError extends Error {}

export interface SmokeStartButtonLocation {
  found: boolean;
  screenType?: 'splash' | 'title' | 'dialogue';
  xNorm?: number;
  yNorm?: number;
  label?: string;
  skippedReason?: string;
}

export interface SmokeVisionBridge {
  locateConfigButton?: (
    framePath: string,
    signal?: AbortSignal
  ) => Promise<SmokeStartButtonLocation>;
  inspectFrames?: (
    frames: Array<{ label: string; path: string }>,
    context: {
      targetLang: string;
      sampleTranslations: string[];
      probeMode?: 'post_translate' | 'pre_translate';
      smokeMode?: SmokeMode;
      verifyUiLocalization?: boolean;
    },
    signal?: AbortSignal
  ) => Promise<{
    status: 'checked' | 'skipped';
    reason?: string;
    defects: SmokeVisionDefect[];
  }>;
}

export interface SmokeDriverInput {
  sandboxDir: string;
  exePath: string;
  exeArch: 'x86' | 'x64' | 'unknown';
  framesDir: string;
  config: SmokeTestConfig;
  smokeMode?: SmokeMode;
  verifyUiLocalization?: boolean;
  useLocaleEmulator: boolean;
  leProcPath: string | null;
  leProfileGuid?: string | null;
  textractorCliPath: string | null;
  vision?: SmokeVisionBridge;
  signal?: AbortSignal;
}

export interface SmokeDriverLog {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
}

export interface SmokeDriverRunResult {
  launched: boolean;
  launchError?: string;
  harnessFailed?: boolean;
  harnessError?: string;
  driverLog?: SmokeDriverLog;
  windowFound: boolean;
  windowTitle?: string;
  mainProcessName?: string;
  observedProcessNames?: string[];
  inputMode: 'background' | 'foreground_fallback' | 'none';
  inputIgnoredBackground?: boolean;
  stepsAdvanced: number;
  durationMs: number;
  processExitedEarly: boolean;
  windowWaitTimeout?: boolean;
  observedWindows?: string[];
  exitCode?: number | null;
  hungDetected: boolean;
  frozenScreen: boolean;
  captureMethod?: 'wgc' | 'printwindow' | 'copyfromscreen' | 'black_fallback';
  desktopLocked?: boolean;
  inactiveDesktop?: boolean;
  threadDesktop?: string;
  inputDesktop?: string;
  wgcDiag?: string;
  errorDialog?: { title: string; text: string } | null;
  crashEvent?: SmokeCrashInfo | null;
  frames: Array<{
    label: 'title' | 'config' | 'dialogue_start' | 'dialogue_mid' | 'dialogue_end' | 'error';
    step: number;
    path: string;
    hash: string;
    width: number;
    height: number;
    dialogueRegionHash?: string;
  }>;
  configButtonClicked?: boolean;
  dialogueTransitions?: number;
  textractorLines: string[];
  visionClickAttempted?: boolean;
  observedDialogueScreen?: boolean;
}

export interface SmokeExecutionDriver {
  run(input: SmokeDriverInput): Promise<SmokeDriverRunResult>;
}

export interface SmokeRepairState {
  schema: 1;
  resultsDigest: string;
  failedRounds: number;
  maxRepairRounds: number;
  lastRunAt: string;
  lastOk: boolean;
  lastFailureKind?: 'patch' | 'harness';
  lastErrorRules: string[];
  lastInfraError?: {
    at: string;
    rules: string[];
  };
  probeKey?: string;
  probeFailedRounds?: number;
  probeLastRunAt?: string;
  probeLastOk?: boolean;
  probeLastFailureKind?: 'patch' | 'harness';
  probeLastErrorRules?: string[];
  overlayFailedRounds?: number;
  overlayLastRunAt?: string;
  overlayLastOk?: boolean;
  overlayLastFailureKind?: 'patch' | 'harness';
  overlayLastErrorRules?: string[];
  overlayLastDigest?: string;
  overlayUnlockedAt?: string;
  overlayUnlockedDigest?: string;
  overlayUnlockedFiles?: string[];
}


export function toPosix(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function safeRmDir(targetDir: string, retries = 0): void {
  if (!targetDir || isSymlinkPath(targetDir) || !fs.existsSync(targetDir)) return;
  try {
    fs.rmSync(
      targetDir,
      retries > 0 ? { recursive: true, force: true, maxRetries: retries, retryDelay: 80 } : { recursive: true, force: true }
    );
  } catch {
    // Best-effort cleanup on Windows file lock release
  }
}

export function readJsonlObjectsSafe<T = Record<string, unknown>>(filePath: string): T[] {
  if (!safeIsFile(filePath)) return [];
  try {
    const out: T[] = [];
    for (const line of fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed as T);
      } catch {
        // skip malformed line
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function extractProbeSampleTargets(probe?: PreTranslateSmokeProbeInfo | null): string[] {
  if (!probe) return [];
  const out: string[] = [];
  if (probe.target) out.push(probe.target);
  for (const extra of probe.additionalProbes ?? []) {
    if (extra.target) out.push(extra.target);
  }
  return out;
}

export function isDialogueFrameLabel(label: unknown): boolean {
  return label === 'dialogue_start' || label === 'dialogue_mid' || label === 'dialogue_end';
}

export function writeSmokeReport(workspace: string, report: SmokeReport): string {
  const p = path.join(realpathSafe(workspace), SMOKE_REPORT_REL);
  if (isSymlinkPath(p)) throw new SmokeError(`冒烟报告路径不能是符号链接：${p}`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(report, null, 2) + '\n', 'utf8');
  return p;
}

export function writePreTranslateSmokeRecord(workspace: string, record: PreTranslateSmokeRecord): string {
  const p = resolveWorkspacePaths(realpathSafe(workspace)).smokePreTranslateFile;
  atomicWriteFile(p, JSON.stringify(record, null, 2) + '\n', {
    onSymlink: (fp) => new SmokeError(`前置冒烟记录路径不能是符号链接：${fp}`),
  });
  return p;
}

export function computeResultsDigest(workspace: string): string {
  const wsPaths = resolveWorkspacePaths(workspace);
  const parts: string[] = [];
  for (const track of TRACKS) {
    const fp = wsPaths.resultsTrackFile(track);
    if (safeIsFile(fp)) parts.push(`${track}:${sha256Hex(fs.readFileSync(fp))}`);
  }
  return sha256Hex(Buffer.from(parts.join('|'), 'utf8'));
}

const LEGACY_HARNESS_MSG_RE =
  /Add-Type|_papercup_smoke_driver\.ps1|冒烟驱动进程异常退出|不是 Windows|TerminatorExpectedAtEndOfString|ParserError/i;

function isLegacyInfraRepairState(ws: string, state: SmokeRepairState): boolean {
  if (!state.failedRounds || !Array.isArray(state.lastErrorRules) || state.lastErrorRules.length === 0) return false;
  if (state.lastFailureKind === 'patch') return false;
  if (state.lastFailureKind === 'harness' || isHarnessOnlyErrors(state.lastErrorRules)) return true;
  if (!state.lastErrorRules.every((r) => r === 'runtime.launch_failed')) return false;
  const report = readSmokeReport(ws);
  if (!report || report.ok || report.failureKind === 'patch') return false;
  if (report.failureKind === 'harness') return true;
  if (report.durationMs !== 0 || report.stepsAdvanced !== 0) return false;
  const errFindings = report.findings.filter((f) => f.severity === 'error');
  return (
    errFindings.length > 0 &&
    errFindings.every((f) => f.ruleId === 'runtime.launch_failed' && LEGACY_HARNESS_MSG_RE.test(f.message || ''))
  );
}

export function readSmokeRepairState(workspace: string): SmokeRepairState | null {
  const ws = realpathSafe(workspace);
  const parsed = readJsonSafe<SmokeRepairState>(path.join(ws, SMOKE_REPAIR_REL));
  if (!parsed || parsed.schema !== 1) return null;
  return isLegacyInfraRepairState(ws, parsed) ? { ...parsed, failedRounds: 0 } : parsed;
}

export function isPreTranslateProbeManifestPath(workspace: string, manifestPath: string): boolean {
  if (!manifestPath) return false;
  const ws = realpathSafe(workspace);
  const abs = path.isAbsolute(manifestPath) ? path.resolve(manifestPath) : path.resolve(ws, manifestPath);
  const rel = toPosix(path.relative(ws, abs)).toLowerCase();
  return rel === '.papercup/tmp' || rel.startsWith('.papercup/tmp/');
}

export function computeProbeFuseKey(
  patchManifestSha256: string,
  sceneJumpFiles?: readonly Pick<SmokeOverlayFileEntry, 'rel' | 'sha256'>[]
): string {
  const jumpDigest = sceneJumpFiles?.length
    ? sha256Hex(
        Buffer.from(
          [...sceneJumpFiles].sort((a, b) => a.rel.localeCompare(b.rel)).map((f) => `${f.rel}:${f.sha256}`).join('\n'),
          'utf8'
        )
      )
    : 'none';
  return sha256Hex(Buffer.from(`${patchManifestSha256}|${jumpDigest}`, 'utf8'));
}

export function readAdapterVerifyDigest(workspace: string): string | undefined {
  const parsed = readJsonSafe<{ digest?: unknown }>(resolveWorkspacePaths(workspace).adapterVerifyFile);
  return typeof parsed?.digest === 'string' && parsed.digest.trim() ? parsed.digest.trim() : undefined;
}

export function mergeSmokeStages(params: {
  workspace: string;
  prevReport: SmokeReport | null;
  currentManifestSha256: string;
  currentIsProbeManifest: boolean;
  currentAdapterVerifyDigest?: string;
  currentProbeEngine?: string;
  smokeMode: SmokeMode;
  stageEntry: SmokeStageSummary;
}): SmokeReport['stages'] | undefined {
  const {
    workspace,
    prevReport,
    currentManifestSha256,
    currentIsProbeManifest,
    currentAdapterVerifyDigest,
    currentProbeEngine,
    smokeMode,
    stageEntry,
  } = params;
  if (!currentManifestSha256 || (smokeMode !== 'boot' && smokeMode !== 'direct_scene')) {
    return undefined;
  }
  const sameManifestSha = Boolean(
    prevReport?.patchManifestSha256 &&
      prevReport.patchManifestSha256.toLowerCase() === currentManifestSha256.toLowerCase()
  );
  const prevIsProbeManifest = Boolean(
    prevReport?.patchManifestPath && isPreTranslateProbeManifestPath(workspace, prevReport.patchManifestPath)
  );
  const sameAdapterVerifyDigest = Boolean(
    currentAdapterVerifyDigest &&
      prevReport?.adapterVerifyDigest &&
      currentAdapterVerifyDigest.toLowerCase() === prevReport.adapterVerifyDigest.toLowerCase()
  );
  const sameBuiltinProbeEngine = Boolean(
    !currentAdapterVerifyDigest &&
      !prevReport?.adapterVerifyDigest &&
      !prevReport?.skillDigest &&
      currentProbeEngine?.trim() &&
      prevReport?.preTranslateProbe?.engine?.trim() &&
      currentProbeEngine.trim().toLowerCase() === prevReport.preTranslateProbe.engine.trim().toLowerCase()
  );
  const crossProbeCompatible = Boolean(
    currentIsProbeManifest && prevIsProbeManifest && (sameAdapterVerifyDigest || sameBuiltinProbeEngine)
  );

  const nextStages: Partial<Record<'boot' | 'direct_scene', SmokeStageSummary>> = {};
  if ((sameManifestSha || crossProbeCompatible) && prevReport?.stages) {
    for (const k of ['boot', 'direct_scene'] as const) {
      const prevStage = prevReport.stages[k];
      if (prevStage && (sameManifestSha || prevStage.ok)) {
        nextStages[k] = {
          ...prevStage,
          ...(prevStage.patchManifestSha256 || !prevReport.patchManifestSha256
            ? {}
            : { patchManifestSha256: prevReport.patchManifestSha256 }),
        };
      }
    }
  }

  nextStages[smokeMode] = {
    ...stageEntry,
    patchManifestSha256: currentManifestSha256,
  };
  return nextStages;
}

export function countDialogueRegionTransitions(
  frames: ReadonlyArray<{ dialogueRegionHash?: string }>
): number {
  let transitions = 0;
  let prevHash = '';
  for (const frame of frames) {
    const h = typeof frame?.dialogueRegionHash === 'string' ? frame.dialogueRegionHash.trim() : '';
    if (!h) continue;
    if (prevHash && prevHash !== h) {
      transitions++;
    }
    prevHash = h;
  }
  return transitions;
}

const PROBE_STATE_KEYS = [
  'probeKey',
  'probeFailedRounds',
  'probeLastRunAt',
  'probeLastOk',
  'probeLastFailureKind',
  'probeLastErrorRules',
] as const;

const OVERLAY_STATE_KEYS = [
  'overlayFailedRounds',
  'overlayLastRunAt',
  'overlayLastOk',
  'overlayLastFailureKind',
  'overlayLastErrorRules',
  'overlayLastDigest',
  'overlayUnlockedAt',
  'overlayUnlockedDigest',
  'overlayUnlockedFiles',
] as const;

function pickDefinedStateFields(
  prev: SmokeRepairState | null,
  keys: readonly (keyof SmokeRepairState)[]
): Partial<SmokeRepairState> {
  if (!prev) return {};
  const out: Partial<SmokeRepairState> = {};
  for (const k of keys) {
    if (prev[k] !== undefined) (out as Record<string, unknown>)[k] = prev[k];
  }
  return out;
}

function clearedOverlayStateFields(prev: SmokeRepairState | null, nowIso: string): Partial<SmokeRepairState> {
  if (!prev) return {};
  const hasOverlayHistory =
    prev.overlayFailedRounds !== undefined ||
    prev.overlayLastRunAt !== undefined ||
    prev.overlayLastDigest !== undefined ||
    prev.overlayUnlockedAt !== undefined;
  if (!hasOverlayHistory) return {};
  return {
    ...pickDefinedStateFields(prev, OVERLAY_STATE_KEYS),
    overlayFailedRounds: 0,
    overlayLastRunAt: nowIso,
    overlayLastOk: true,
    overlayLastFailureKind: undefined,
    overlayLastErrorRules: [],
  };
}

function createBaseRepairState(ws: string, maxRepairRounds: number, nowIso: string): SmokeRepairState {
  return {
    schema: 1,
    resultsDigest: computeResultsDigest(ws),
    failedRounds: 0,
    maxRepairRounds,
    lastRunAt: nowIso,
    lastOk: true,
    lastErrorRules: [],
  };
}

function computeRepairCounterTransition(params: {
  prevFailed: number;
  prevLastOk?: boolean;
  prevLastFailureKind?: 'patch' | 'harness';
  prevLastErrorRules?: string[];
  ok: boolean;
  isInfra: boolean;
  errorRules: string[];
}): { failedRounds: number; lastOk: boolean; lastFailureKind?: 'patch' | 'harness'; lastErrorRules: string[] } {
  if (params.ok) return { failedRounds: 0, lastOk: true, lastErrorRules: [] };
  if (params.isInfra) {
    return {
      failedRounds: params.prevFailed,
      lastOk: params.prevFailed === 0 ? false : Boolean(params.prevLastOk),
      lastFailureKind: params.prevFailed > 0 ? (params.prevLastFailureKind ?? 'patch') : 'harness',
      lastErrorRules: params.prevFailed > 0 && params.prevLastErrorRules?.length ? params.prevLastErrorRules : params.errorRules,
    };
  }
  return { failedRounds: params.prevFailed + 1, lastOk: false, lastFailureKind: 'patch', lastErrorRules: params.errorRules };
}

function writeSmokeRepairStateFile(ws: string, state: SmokeRepairState): void {
  const cleanState: SmokeRepairState = { ...state };
  if (cleanState.lastFailureKind === undefined) delete cleanState.lastFailureKind;
  if (cleanState.probeLastFailureKind === undefined) delete cleanState.probeLastFailureKind;
  if (cleanState.overlayLastFailureKind === undefined) delete cleanState.overlayLastFailureKind;
  const p = path.join(ws, SMOKE_REPAIR_REL);
  if (!isSymlinkPath(p)) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(cleanState, null, 2) + '\n', 'utf8');
  }
}

export function updateSmokeRepairState(
  workspace: string,
  ok: boolean,
  errorRules: string[],
  maxRepairRounds: number,
  options: { isInfraFailure?: boolean } = {}
): SmokeRepairState {
  const ws = realpathSafe(workspace);
  const resultsDigest = computeResultsDigest(ws);
  const prev = readSmokeRepairState(ws);
  const nowIso = isoNowSeconds();
  const isInfra = Boolean(!ok && options.isInfraFailure);
  const trans = computeRepairCounterTransition({
    prevFailed: prev?.resultsDigest === resultsDigest ? prev.failedRounds : 0,
    prevLastOk: prev?.lastOk,
    prevLastFailureKind: prev?.lastFailureKind,
    prevLastErrorRules: prev?.lastErrorRules,
    ok,
    isInfra,
    errorRules,
  });
  const next: SmokeRepairState = {
    schema: 1,
    resultsDigest,
    failedRounds: trans.failedRounds,
    maxRepairRounds,
    lastRunAt: nowIso,
    lastOk: trans.lastOk,
    ...(trans.lastFailureKind ? { lastFailureKind: trans.lastFailureKind } : {}),
    lastErrorRules: trans.lastErrorRules,
    ...(isInfra ? { lastInfraError: { at: nowIso, rules: errorRules } } : {}),
    ...pickDefinedStateFields(prev, PROBE_STATE_KEYS),
    ...(ok ? clearedOverlayStateFields(prev, nowIso) : pickDefinedStateFields(prev, OVERLAY_STATE_KEYS)),
  };
  writeSmokeRepairStateFile(ws, next);
  return next;
}

function updateScopedRepairState(
  workspace: string,
  scope: 'probe' | 'overlay',
  keyValue: string,
  ok: boolean,
  errorRules: string[],
  maxRepairRounds: number,
  options: { isInfraFailure?: boolean } = {}
): SmokeRepairState {
  const ws = realpathSafe(workspace);
  const prev = readSmokeRepairState(ws);
  const nowIso = isoNowSeconds();
  const isInfra = Boolean(!ok && options.isInfraFailure);
  const isProbe = scope === 'probe';
  const trans = computeRepairCounterTransition({
    prevFailed: isProbe
      ? prev && prev.probeKey === keyValue ? (prev.probeFailedRounds ?? 0) : 0
      : prev?.overlayFailedRounds ?? 0,
    prevLastOk: isProbe ? prev?.probeLastOk : prev?.overlayLastOk,
    prevLastFailureKind: isProbe ? prev?.probeLastFailureKind : prev?.overlayLastFailureKind,
    prevLastErrorRules: isProbe ? prev?.probeLastErrorRules : prev?.overlayLastErrorRules,
    ok,
    isInfra,
    errorRules,
  });
  const base = prev ?? createBaseRepairState(ws, maxRepairRounds, nowIso);
  const next: SmokeRepairState = isProbe
    ? {
        ...base,
        ...(prev ? (ok ? clearedOverlayStateFields(prev, nowIso) : pickDefinedStateFields(prev, OVERLAY_STATE_KEYS)) : {}),
        probeKey: keyValue,
        probeFailedRounds: trans.failedRounds,
        probeLastRunAt: nowIso,
        probeLastOk: trans.lastOk,
        ...(trans.lastFailureKind ? { probeLastFailureKind: trans.lastFailureKind } : {}),
        probeLastErrorRules: trans.lastErrorRules,
      }
    : {
        ...base,
        overlayFailedRounds: trans.failedRounds,
        overlayLastRunAt: nowIso,
        overlayLastOk: trans.lastOk,
        ...(trans.lastFailureKind ? { overlayLastFailureKind: trans.lastFailureKind } : {}),
        overlayLastErrorRules: trans.lastErrorRules,
        overlayLastDigest: keyValue,
      };
  if (isProbe && trans.lastFailureKind === undefined) delete next.probeLastFailureKind;
  if (!isProbe && trans.lastFailureKind === undefined) delete next.overlayLastFailureKind;
  if ((!ok && !isInfra) || prev !== null) writeSmokeRepairStateFile(ws, next);
  return next;
}

export function updateProbeSmokeRepairState(
  workspace: string,
  probeKey: string,
  ok: boolean,
  errorRules: string[],
  maxRepairRounds: number,
  options: { isInfraFailure?: boolean } = {}
): SmokeRepairState {
  return updateScopedRepairState(workspace, 'probe', probeKey, ok, errorRules, maxRepairRounds, options);
}

export function updateOverlaySmokeRepairState(
  workspace: string,
  overlayDigest: string,
  ok: boolean,
  errorRules: string[],
  maxRepairRounds: number,
  options: { isInfraFailure?: boolean } = {}
): SmokeRepairState {
  return updateScopedRepairState(workspace, 'overlay', overlayDigest, ok, errorRules, maxRepairRounds, options);
}

/**
 * Unlocks the workspace overlay smoke fuse ONLY when `vn_re_trace(mode="io_trace", overlayPath=...)`
 * confirms at least one staged overlay file was actually opened/read/loaded by the target process.
 */
export function recordOverlayTraceUnlock(
  workspace: string,
  evidence: { overlayDigest: string; openedFiles: string[] }
): { unlocked: boolean; state: SmokeRepairState | null } {
  const ws = realpathSafe(workspace);
  const openedFiles = (evidence.openedFiles ?? []).map((f) => String(f ?? '').trim()).filter(Boolean);
  const prev = readSmokeRepairState(ws);
  if (openedFiles.length === 0) {
    return { unlocked: false, state: prev };
  }

  const nowIso = isoNowSeconds();
  const base: SmokeRepairState = prev ?? createBaseRepairState(ws, DEFAULT_SMOKE_CONFIG.maxRepairRounds, nowIso);
  const next: SmokeRepairState = {
    ...base,
    overlayFailedRounds: 0,
    overlayLastFailureKind: undefined,
    overlayLastErrorRules: [],
    overlayUnlockedAt: nowIso,
    overlayUnlockedDigest: evidence.overlayDigest,
    overlayUnlockedFiles: openedFiles.slice(0, 20),
  };
  writeSmokeRepairStateFile(ws, next);
  return { unlocked: true, state: readSmokeRepairState(ws) ?? next };
}

export function pruneSmokeFailureDirs(workspace: string, maxRetained = MAX_RETAINED_SMOKE_FAILURES): void {
  const ws = realpathSafe(workspace);
  const failuresRoot = path.join(ws, SMOKE_FAILURES_REL);
  if (isSymlinkPath(failuresRoot) || !fs.existsSync(failuresRoot)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(failuresRoot, { withFileTypes: true });
  } catch {
    return;
  }
  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => {
      const full = path.join(failuresRoot, e.name);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(full).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      return { name: e.name, full, mtimeMs };
    })
    // Sort newest first; break mtime ties lexicographically (run-<ts>-<seq>-<pid>)
    .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)));

  for (const stale of dirs.slice(Math.max(0, maxRetained))) safeRmDir(stale.full);
}

export function preserveSmokeFailureDiagnostics(params: {
  workspace: string;
  runId: string;
  failureKind: 'patch' | 'harness';
  errorRules: string[];
  driverScriptBytes?: Buffer | null;
  driverLog?: SmokeDriverLog;
  frames?: Array<{ path: string }>;
  extraMeta?: Record<string, unknown>;
}): { diagnosticsDir: string; diagnosticsFiles: string[] } {
  const ws = realpathSafe(params.workspace);
  const failureDir = path.join(ws, SMOKE_FAILURES_REL, params.runId);
  fs.mkdirSync(failureDir, { recursive: true });
  const saved: string[] = [];
  const saveFile = (name: string, content: string | Buffer) => {
    const p = path.join(failureDir, name);
    if (Buffer.isBuffer(content)) fs.writeFileSync(p, content);
    else fs.writeFileSync(p, content, 'utf8');
    saved.push(displayRel(p, ws));
  };

  if (params.driverScriptBytes?.length) saveFile('_papercup_smoke_driver.ps1', params.driverScriptBytes);
  if (params.driverLog?.stdout?.trim()) saveFile('driver.stdout.log', params.driverLog.stdout);
  if (params.driverLog?.stderr?.trim()) saveFile('driver.stderr.log', params.driverLog.stderr);
  if (params.frames?.length) {
    const dstFramesDir = path.join(failureDir, 'frames');
    for (const f of params.frames) {
      if (!f.path || !safeIsFile(f.path)) continue;
      fs.mkdirSync(dstFramesDir, { recursive: true });
      const dst = path.join(dstFramesDir, path.basename(f.path));
      try {
        fs.copyFileSync(f.path, dst);
        saved.push(displayRel(dst, ws));
      } catch {
        // best-effort screenshot copy
      }
    }
  }
  saveFile(
    'meta.json',
    JSON.stringify(
      {
        runId: params.runId,
        createdAt: isoNowSeconds(),
        failureKind: params.failureKind,
        errorRules: params.errorRules,
        driverExitCode: params.driverLog?.exitCode ?? null,
        ...(params.extraMeta ?? {}),
      },
      null,
      2
    ) + '\n'
  );

  pruneSmokeFailureDirs(ws, MAX_RETAINED_SMOKE_FAILURES);
  return { diagnosticsDir: displayRel(failureDir, ws), diagnosticsFiles: saved };
}

/* ========================= Rule Evaluation (ESLint-style) ========================= */

function normalizeMatchText(s: string): string {
  return s
    .replace(/\[[^\]]*\]|<[^>]*>/g, '')
    .replace(/[\s\u3000「」『』“”"'()（）【】…—\-.,，。！？!?]/g, '')
    .trim();
}

function normalizeMojibakeFingerprint(s: string): string {
  return s
    .replace(/\[[^\]]*\]|<[^>]*>/g, '')
    .replace(/[\uFFFD\uE000-\uF8FF\s\u3000]/g, '')
    .trim();
}

let cp932DecodeMapCache: Map<string, number[]> | null = null;
function getCp932ByteMapForMojibake(): Map<string, number[]> {
  if (cp932DecodeMapCache) return cp932DecodeMapCache;
  const map = new Map<string, number[]>();
  const dec = new TextDecoder('shift_jis', { fatal: true });
  const b1 = Buffer.alloc(1);
  for (let a = 0xa1; a <= 0xdf; a++) {
    b1[0] = a;
    try {
      const ch = dec.decode(b1);
      if (!map.has(ch)) map.set(ch, [a]);
    } catch {
      // ignore unmapped
    }
  }
  const b2 = Buffer.alloc(2);
  for (let a = 0x81; a <= 0xfc; a++) {
    if (a > 0x9f && a < 0xe0) continue;
    b2[0] = a;
    for (let c = 0x40; c <= 0xfc; c++) {
      if (c === 0x7f) continue;
      b2[1] = c;
      try {
        const ch = dec.decode(b2);
        if (!map.has(ch)) map.set(ch, [a, c]);
      } catch {
        // ignore unmapped
      }
    }
  }
  // Windows MultiByteToWideChar(932) maps single undefined lead/trailer bytes to PUA U+F8F0..U+F8F3
  map.set('\uF8F0', [0xa0]);
  map.set('\uF8F1', [0xfd]);
  map.set('\uF8F2', [0xfe]);
  map.set('\uF8F3', [0xff]);
  cp932DecodeMapCache = map;
  return map;
}

/**
 * Deterministic check for UTF-8 CJK bytes mis-decoded by a CP932/Shift_JIS engine
 * (e.g. "世界" -> "荳也阜" with 0 U+FFFD and 0 half-width katakana).
 * Re-encodes CP932 characters back to bytes and checks whether >=60% of non-ASCII bytes
 * form >=2 valid 3-byte UTF-8 CJK sequences (U+3000..U+303F / U+4E00..U+9FFF).
 */
function isUtf8DecodedAsCp932(line: string): boolean {
  const rev = getCp932ByteMapForMojibake();
  const bytes: number[] = [];
  let nonAsciiChars = 0;
  let unmappedNonAscii = 0;
  for (const ch of line) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 0x7f) {
      bytes.push(cp);
      continue;
    }
    nonAsciiChars++;
    const mapped = rev.get(ch);
    if (!mapped) {
      unmappedNonAscii++;
      bytes.push(0x00);
      continue;
    }
    for (const byte of mapped) bytes.push(byte);
  }
  if (nonAsciiChars < 3 || unmappedNonAscii > nonAsciiChars * 0.2) return false;
  let nonAsciiBytes = 0;
  for (const b of bytes) {
    if (b >= 0x80) nonAsciiBytes++;
  }
  if (nonAsciiBytes < 6) return false;
  let validTriplets = 0;
  let i = 0;
  while (i < bytes.length) {
    const x = bytes[i];
    if (x >= 0xe3 && x <= 0xe9 && i + 2 < bytes.length) {
      const y = bytes[i + 1];
      const z = bytes[i + 2];
      if (y >= 0x80 && y <= 0xbf && z >= 0x80 && z <= 0xbf) {
        const cp = ((x & 0x0f) << 12) | ((y & 0x3f) << 6) | (z & 0x3f);
        if ((cp >= 0x3000 && cp <= 0x303f) || (cp >= 0x4e00 && cp <= 0x9fff)) {
          validTriplets++;
          i += 3;
          continue;
        }
      }
    }
    i++;
  }
  return validTriplets >= 2 && (validTriplets * 3) / nonAsciiBytes >= 0.6;
}

/**
 * Detect engine font/charset initialization sweep tables captured by Textractor at boot
 * (e.g. contiguous C0 controls + ASCII 0-9 / A-Z / a-z + half-width katakana ｱｲｳｴｵ...ﾜﾝ
 * + CP932 undefined-byte PUA slots). These are internal glyph-width probes, not player text.
 */
export function isEngineCharsetTableNoise(line: string): boolean {
  if (!line || line.length < 32) return false;
  const hasAsciiDigits = line.includes('0123456789');
  const hasAsciiAlphaRun = line.includes('ABCDEFGHIJ') || line.includes('abcdefghij');
  const hasHalfKanaTableRun = line.includes('ｱｲｳｴｵｶｷｸｹｺ') || line.includes('ｧｨｩｪｫｬｭｮｯ');
  const controlCount = (line.match(/[\x01-\x08\x0E-\x1F]/g) ?? []).length;

  if (hasAsciiDigits && hasAsciiAlphaRun && (hasHalfKanaTableRun || controlCount >= 3)) {
    return true;
  }
  if (hasHalfKanaTableRun && controlCount >= 3) {
    return true;
  }
  return false;
}

function bestProbeMatchLength(norm: string, probes: readonly string[]): number {
  let best = 0;
  for (const p of probes) {
    if (p.includes(norm) || norm.includes(p)) {
      const len = Math.min(norm.length, p.length);
      if (len > best) best = len;
    }
  }
  return best;
}

function analyzeTextractorSamples(
  lines: string[],
  workspace: string,
  targetLang: string,
  extraSampleTargets: readonly string[] = []
): {
  linesCaptured: number;
  matchedTranslated: number;
  matchedSource: number;
  mojibakeLines: string[];
  sampleLines: string[];
} {
  const isZh = /^zh(?:[-_]|$)/i.test(targetLang.trim());
  const sources: string[] = [];
  const targets: string[] = [];
  const mojibakeFingerprints: string[] = [];
  const mojibakeFpSet = new Set<string>();
  const looseSjisDecoder = isZh ? new TextDecoder('shift_jis', { fatal: false }) : null;
  let fingerprintRows = 0;

  const addMojibakeFingerprints = (rawTarget: string) => {
    if (!looseSjisDecoder || !rawTarget || fingerprintRows >= 3000) return;
    const cleanTarget = rawTarget.replace(/\[[^\]]*\]|<[^>]*>/g, '').trim();
    if (cleanTarget.length >= 2 && /[^\x00-\x7F]/.test(cleanTarget)) {
      fingerprintRows++;
      const addFp = (decoded: string) => {
        if (decoded === cleanTarget) return;
        const fpNorm = normalizeMojibakeFingerprint(decoded);
        if (fpNorm.length >= 3 && !mojibakeFpSet.has(fpNorm)) {
          mojibakeFpSet.add(fpNorm);
          mojibakeFingerprints.push(fpNorm);
        }
      };
      addFp(looseSjisDecoder.decode(Buffer.from(cleanTarget, 'utf8')));
      try {
        const gbkBuf = encodeText(cleanTarget, 'gbk');
        addFp(looseSjisDecoder.decode(gbkBuf));
      } catch {
        // ignore lines containing non-GBK characters
      }
    }
  };

  for (const extra of extraSampleTargets) {
    const rawTarget = String(extra || '').trim();
    if (!rawTarget) continue;
    const t = normalizeMatchText(rawTarget);
    if (t.length >= 3) targets.push(t);
    addMojibakeFingerprints(rawTarget);
  }

  const wsPaths = resolveWorkspacePaths(workspace);
  for (const track of TRACKS) {
    const fp = wsPaths.resultsTrackFile(track);
    if (isSymlinkPath(fp) || !fs.existsSync(fp)) continue;
    try {
      for (const row of readResultsJsonl(fp)) {
        const rawSource = String(row.source || '').trim();
        const rawTarget = String(row.target || '').trim();
        const s = normalizeMatchText(rawSource);
        const t = normalizeMatchText(rawTarget);
        // Filter out identical source === target lines (e.g. shared kanji speaker/location names)
        // so an unpatched Japanese game can never bypass text.not_patched via homographs.
        if (!(s && t && s === t)) {
          if (s.length >= 3) sources.push(s);
          if (t.length >= 3) targets.push(t);
        }
        // Build deterministic mis-decoding fingerprints (UTF-8->CP932 and GBK->CP932) from known targets
        addMojibakeFingerprints(rawTarget);
      }
    } catch {
      // ignore unreadable track file
    }
  }

  let matchedTranslated = 0;
  let matchedSource = 0;
  const mojibakeLines: string[] = [];
  const deduped: string[] = [];
  const seen = new Set<string>();

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (isEngineCharsetTableNoise(trimmed)) continue;
    seen.add(trimmed);
    deduped.push(trimmed);

    const norm = normalizeMatchText(trimmed);
    let hitTarget = false;
    let hitSource = false;
    if (norm.length >= 3) {
      const targetLen = bestProbeMatchLength(norm, targets);
      const sourceLen = bestProbeMatchLength(norm, sources);
      if (targetLen > 0 && sourceLen === 0) {
        hitTarget = true;
        matchedTranslated++;
      } else if (sourceLen > 0 && targetLen === 0) {
        hitSource = true;
        matchedSource++;
      } else if (targetLen > sourceLen) {
        hitTarget = true;
        matchedTranslated++;
      } else if (sourceLen > targetLen) {
        hitSource = true;
        matchedSource++;
      }
    }

    // Detect mojibake:
    // 1. Unicode replacement char U+FFFD
    // 2. Private Use Area U+E000..U+F8FF (e.g. Windows CP932 0xA0 -> U+F8F0) on non-matching zh lines
    // 3. Deterministic mis-decoding fingerprint match against workspace results/*.jsonl targets
    // 4. Mathematical CP932 -> UTF-8 CJK round-trip detection (catches all-kanji UTF-8-as-CP932 & short UI text)
    // 5. Half-width Katakana burst (classic GBK-as-CP932, including short UI text >= 3 non-ASCII chars)
    const hasReplacement = trimmed.includes('\uFFFD');
    const hasPua = isZh && !hitTarget && !hitSource && /[\uE000-\uF8FF]/.test(trimmed);
    const nonAscii = trimmed.replace(/[\x00-\x7F]/g, '');
    const halfKana = (trimmed.match(/[\uFF61-\uFF9F]/g) ?? []).length;
    const hasHalfKanaBurst =
      isZh &&
      !hitTarget &&
      !hitSource &&
      ((nonAscii.length >= 6 && halfKana >= 4 && halfKana / nonAscii.length >= 0.15) ||
        (nonAscii.length >= 3 && halfKana >= 3 && halfKana / nonAscii.length >= 0.5));
    const fpNorm = isZh && !hitTarget && !hitSource ? normalizeMojibakeFingerprint(trimmed) : '';
    const hitsKnownFingerprint =
      fpNorm.length >= 3 &&
      mojibakeFingerprints.some((fp) => fp.includes(fpNorm) || fpNorm.includes(fp));
    const isUtf8AsCp932Hit = isZh && !hitTarget && !hitSource && isUtf8DecodedAsCp932(trimmed);

    if (hasReplacement || hasPua || hitsKnownFingerprint || isUtf8AsCp932Hit || hasHalfKanaBurst) {
      mojibakeLines.push(trimmed);
    }
  }

  return {
    linesCaptured: deduped.length,
    matchedTranslated,
    matchedSource,
    mojibakeLines,
    sampleLines: deduped.slice(0, 12),
  };
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Deterministic pure-TS check for solid/uniform-color PNG screenshots (e.g. stuck black/white screen).
 * Supports standard 8-bit non-interlaced RGB (colorType=2) and RGBA (colorType=6) PNGs.
 * Returns `{ uniform: false }` for unreadable, tiny (<16x16), or unsupported mock files.
 */
export function isUniformColorPng(filePath: string): { uniform: boolean; r?: number; g?: number; b?: number } {
  try {
    if (!filePath || !safeIsFile(filePath)) return { uniform: false };
    const buf = fs.readFileSync(filePath);
    if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return { uniform: false };
    let width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = 0;
    const idatParts: Buffer[] = [];
    for (let off = 8; off + 12 <= buf.length; ) {
      const len = buf.readUInt32BE(off);
      const type = buf.subarray(off + 4, off + 8).toString('ascii');
      const dataStart = off + 8;
      const dataEnd = dataStart + len;
      if (dataEnd + 4 > buf.length) break;
      if (type === 'IHDR' && len >= 13) {
        width = buf.readUInt32BE(dataStart);
        height = buf.readUInt32BE(dataStart + 4);
        bitDepth = buf[dataStart + 8];
        colorType = buf[dataStart + 9];
        interlace = buf[dataStart + 12];
      } else if (type === 'IDAT') {
        idatParts.push(buf.subarray(dataStart, dataEnd));
      } else if (type === 'IEND') {
        break;
      }
      off = dataEnd + 4;
    }
    if (
      width < 16 || height < 16 || width * height > 16_000_000 ||
      bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6) || !idatParts.length
    ) {
      return { uniform: false };
    }
    const bpp = colorType === 6 ? 4 : 3;
    const stride = width * bpp;
    const raw = zlib.inflateSync(Buffer.concat(idatParts));
    if (raw.length < height * (stride + 1)) return { uniform: false };

    let prevRow = new Uint8Array(stride);
    let curRow = new Uint8Array(stride);
    let r0 = -1, g0 = -1, b0 = -1, totalPixels = 0, diffPixels = 0;

    for (let y = 0; y < height; y++) {
      const rowOff = y * (stride + 1);
      const filter = raw[rowOff];
      for (let i = 0; i < stride; i++) {
        const x = raw[rowOff + 1 + i];
        const a = i >= bpp ? curRow[i - bpp] : 0;
        const b = prevRow[i];
        const c = i >= bpp ? prevRow[i - bpp] : 0;
        let val = x;
        if (filter === 1) val = (x + a) & 0xff;
        else if (filter === 2) val = (x + b) & 0xff;
        else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
        else if (filter === 4) val = (x + paethPredictor(a, b, c)) & 0xff;
        else if (filter !== 0) return { uniform: false };
        curRow[i] = val;
      }
      for (let px = 0; px < width; px++) {
        const idx = px * bpp;
        const r = curRow[idx], g = curRow[idx + 1], bl = curRow[idx + 2];
        totalPixels++;
        if (r0 < 0) {
          r0 = r; g0 = g; b0 = bl;
        } else if (Math.abs(r - r0) > 4 || Math.abs(g - g0) > 4 || Math.abs(bl - b0) > 4) {
          diffPixels++;
        }
      }
      [prevRow, curRow] = [curRow, prevRow];
    }
    return totalPixels === 0 || diffPixels * 200 < totalPixels ? { uniform: true, r: r0, g: g0, b: b0 } : { uniform: false };
  } catch {
    return { uniform: false };
  }
}

export function isUniformBlackCheck(u: { uniform: boolean; r?: number; g?: number; b?: number }): boolean {
  return Boolean(u.uniform && typeof u.r === 'number' && typeof u.g === 'number' && typeof u.b === 'number' && u.r <= 8 && u.g <= 8 && u.b <= 8);
}

export function isAllLiveFramesUniformBlack(
  driverResult: SmokeDriverRunResult,
  existingFrames: readonly { path: string }[],
  uniformChecks: readonly { uniform: boolean; r?: number; g?: number; b?: number }[]
): boolean {
  return Boolean(
    !driverResult.harnessFailed &&
      driverResult.launched &&
      driverResult.windowFound &&
      !driverResult.processExitedEarly &&
      !driverResult.errorDialog &&
      !driverResult.hungDetected &&
      existingFrames.length > 0 &&
      (driverResult.stepsAdvanced > 0 || existingFrames.length > 0) &&
      uniformChecks.every((u) => isUniformBlackCheck(u))
  );
}

export function buildDirectEnvBlackAttribution(
  driverResult: SmokeDriverRunResult,
  framesChecked: number
): {
  isEnvBlack: boolean;
  reason: string;
  evidence: Record<string, unknown>;
} | undefined {
  const inactive = driverResult.inactiveDesktop === true;
  const locked = driverResult.desktopLocked === true;
  const blackFallback = driverResult.captureMethod === 'black_fallback';
  if (!inactive && !locked && !blackFallback) return undefined;

  const threadDesk = driverResult.threadDesktop || (inactive ? 'unknown' : '');
  const inputDesk = driverResult.inputDesktop || (inactive ? 'unknown' : '');
  const reason = inactive
    ? `当前服务端进程运行在非活动桌面（threadDesktop=${threadDesk}, inputDesktop=${inputDesk}），Windows DWM 不会合成非活动桌面的 D3D11/OpenGL 窗口画面，因此 WGC/PrintWindow 均无法抓取真实像素（不计入补丁自修次数）；请在正常用户桌面终端启动 Paper Cup 服务端后重试冒烟。`
    : locked
      ? '当前 Windows 桌面处于锁屏或无交互会话状态（desktopLocked=true），无法截取真实游戏画面（所有截图均为环境黑屏，非补丁问题）。'
      : '截图管线（WGC / PrintWindow / CopyFromScreen）均未能捕获有效画面并回退为空白黑帧（captureMethod=black_fallback，环境/渲染采集受限，非补丁问题）。';
  return {
    isEnvBlack: true,
    reason,
    evidence: {
      captureMethod: driverResult.captureMethod ?? 'unknown',
      desktopLocked: locked,
      inactiveDesktop: inactive,
      ...(threadDesk ? { threadDesktop: threadDesk } : {}),
      ...(inputDesk ? { inputDesktop: inputDesk } : {}),
      ...(driverResult.wgcDiag ? { wgcDiag: driverResult.wgcDiag } : {}),
      framesChecked,
    },
  };
}

export function appendStaticFontCoverageWarning(
  workspace: string,
  targetLang: string,
  findings: SmokeFinding[],
  includeEvidence = false
): void {
  try {
    const patchedFontManifest = loadPatchedFontManifest(workspace);
    if (patchedFontManifest?.entries?.some((e) => e.mode === 'subset')) return;
    const unpatchedMissingFonts = scanWorkspaceBundledFonts(workspace, targetLang).filter(
      (f) => f.needsPatch && !f.alreadyPatched && f.cssReferenced !== false
    );
    if (!unpatchedMissingFonts.length) return;
    const details = unpatchedMissingFonts
      .slice(0, 3)
      .map(
        (f) =>
          `${f.relPath}（缺 ${f.probeMissingCount}/${f.probeTotalCount} 字，如 ${f.missingSamples.slice(0, 6).join('')}）`
      )
      .join('；');
    findings.push({
      ruleId: 'font.missing_glyphs',
      severity: 'warning',
      message: `[scope: static_font_file_scan_only] 检测到可能被引用的内嵌字体缺少目标语言探针字形：${details}（如已通过 CSS 回退链或子集字体覆盖，以真机截图为准）。`,
      ...(includeEvidence
        ? {
            evidence: {
              fonts: unpatchedMissingFonts.map((f) => ({
                relPath: f.relPath,
                familyName: f.familyName,
                cssReferenced: f.cssReferenced ?? null,
                probeMissingCount: f.probeMissingCount,
                probeTotalCount: f.probeTotalCount,
                missingSamples: f.missingSamples,
              })),
            },
          }
        : {}),
    });
  } catch {
    // Best-effort font coverage scan
  }
}

export async function runSmokeVisionInspection(params: {
  visionEnabled: boolean;
  vision?: SmokeVisionBridge;
  frames: Array<{ label: string; path: string }>;
  targetLang: string;
  sampleTranslations: string[];
  smokeMode: SmokeMode;
  verifyUiLocalization?: boolean;
  isPreTranslateProbe?: boolean;
  envBlackScreen?: boolean;
  signal?: AbortSignal;
}): Promise<{ status: 'checked' | 'skipped'; reason?: string; defects: SmokeVisionDefect[] } | undefined> {
  if (!params.visionEnabled) return undefined;
  if (params.envBlackScreen) {
    return {
      status: 'skipped',
      reason: '已判定为环境/采集黑屏（capture.env_black_screen），跳过视觉缺陷审查。',
      defects: [],
    };
  }
  if (!params.vision?.inspectFrames) {
    return { status: 'skipped', reason: '未挂载多模态视觉适配器，已降级跳过。', defects: [] };
  }
  if (!params.frames.length) {
    return { status: 'skipped', reason: '本次运行未采集到有效游戏截图，跳过视觉审查。', defects: [] };
  }
  try {
    return await params.vision.inspectFrames(
      params.frames,
      {
        targetLang: params.targetLang,
        sampleTranslations: params.sampleTranslations,
        smokeMode: params.smokeMode,
        ...(params.verifyUiLocalization ? { verifyUiLocalization: true } : {}),
        ...(params.isPreTranslateProbe ? { probeMode: 'pre_translate' as const } : {}),
      },
      params.signal
    );
  } catch (err) {
    return {
      status: 'skipped',
      reason: `视觉模型调用失败已降级跳过：${err instanceof Error ? err.message : String(err)}`,
      defects: [],
    };
  }
}

export function buildVisionReportSection(params: {
  visionEnabled: boolean;
  visionSkippedByParam: boolean;
  visionInspection?: { status: 'checked' | 'skipped'; reason?: string; defects: SmokeVisionDefect[] };
  defectsOverride?: SmokeVisionDefect[];
  clickAttempted?: boolean;
}): NonNullable<SmokeReport['vision']> {
  if (params.visionEnabled) {
    return {
      status: params.visionInspection?.status ?? 'skipped',
      reason: params.visionInspection?.reason,
      clickAttempted: params.clickAttempted,
      defects: params.defectsOverride ?? params.visionInspection?.defects ?? [],
    };
  }
  return {
    status: 'skipped',
    reason: params.visionSkippedByParam ? '本次调用显式传入 skipVision=true，已跳过视觉检查' : '设置中未启用视觉检查',
    ...(params.visionSkippedByParam ? { skippedByParam: true } : {}),
    defects: [],
  };
}

export function evaluateSmokeRules(params: {
  driverResult: SmokeDriverRunResult;
  workspace: string;
  targetLang: string;
  textractorConfigured: boolean;
  textractorArchMismatch?: { exeArch: 'x86' | 'x64' };
  leProfileWarning?: string;
  leFallbackWarning?: string;
  visionEnabled: boolean;
  visionSkippedByParam?: boolean;
  probeMode?: 'post_translate' | 'pre_translate';
  smokeMode?: SmokeMode;
  verifyUiLocalization?: boolean;
  extraSampleTargets?: readonly string[];
  envBlackScreen?: {
    isEnvBlack: boolean;
    reason?: string;
    evidence?: Record<string, unknown>;
  };
  visionInspection?: {
    status: 'checked' | 'skipped';
    reason?: string;
    defects: SmokeVisionDefect[];
  };
}): {
  findings: SmokeFinding[];
  textractorSummary: NonNullable<SmokeReport['textractor']>;
  crash?: SmokeCrashInfo;
  unverifiedRender: boolean;
} {
  const {
    driverResult,
    workspace,
    targetLang,
    textractorConfigured,
    textractorArchMismatch,
    leProfileWarning,
    leFallbackWarning,
    visionEnabled,
    visionSkippedByParam = false,
    probeMode = 'post_translate',
    smokeMode = 'auto',
    extraSampleTargets = [],
    envBlackScreen,
    visionInspection,
  } = params;
  const isPreTranslateProbe = probeMode === 'pre_translate';
  const findings: SmokeFinding[] = [];
  const add = (ruleId: SmokeRuleId, severity: SmokeRuleSeverity, message: string, evidence?: Record<string, unknown>) => {
    findings.push(evidence ? { ruleId, severity, message, evidence } : { ruleId, severity, message });
  };
  const trStats = analyzeTextractorSamples(
    driverResult.textractorLines,
    workspace,
    targetLang,
    extraSampleTargets
  );

  if (leProfileWarning) {
    add('runtime.locale_emulator_profile_missing', 'warning', leProfileWarning);
  }
  if (leFallbackWarning) {
    add('runtime.locale_emulator_fallback', 'warning', leFallbackWarning);
  }

  const existingLiveFrames = driverResult.frames.filter((f) => Boolean(f.path && fs.existsSync(f.path)));
  const liveUniformChecks = existingLiveFrames.map((f) => isUniformColorPng(f.path));
  const nonUniformFramesCaptured = liveUniformChecks.filter((u) => !u.uniform).length;
  const isNullExit = driverResult.exitCode === null || driverResult.exitCode === undefined;
  const stageAtExit: 'boot_or_splash' | 'post_title_or_advance' =
    driverResult.stepsAdvanced <= 0 ||
    (smokeMode === 'boot' && !driverResult.observedDialogueScreen)
      ? 'boot_or_splash'
      : 'post_title_or_advance';

  if (driverResult.harnessFailed) {
    add(
      'harness.driver_failed',
      'error',
      `冒烟测试驱动自身启动或执行失败（工具故障，非补丁问题）：${
        driverResult.harnessError || driverResult.launchError || '驱动未在游戏启动前正常回报就绪状态。'
      }`,
      {
        driverExitCode: driverResult.driverLog?.exitCode ?? null,
      }
    );
  } else if (!driverResult.launched || !driverResult.windowFound) {
    const isWaitTimeout = Boolean(driverResult.windowWaitTimeout && !driverResult.processExitedEarly);
    const isUnconfirmedLaunchExit = Boolean(
      driverResult.launched &&
        driverResult.processExitedEarly &&
        isNullExit &&
        !driverResult.crashEvent &&
        !driverResult.errorDialog
    );
    const defaultLaunchMsg = isWaitTimeout
      ? '游戏进程已启动且仍在运行，但在等待超时内未出现可见主窗口（可能卡在图形/资源初始化、后台启动器或未识别模态窗口）。'
      : isUnconfirmedLaunchExit
        ? '游戏进程启动后尚未出现可捕获主窗口即退出，且未观测到崩溃异常码（Event ID 1000 / NTSTATUS）、非零退出码或错误弹窗（exitCode=null，unconfirmedCrash=true）；尚不能确认为补丁崩溃，请核实启动器切换或外部关闭。'
        : '游戏进程无法正常启动或未出现可见窗口即退出。';
    add(
      'runtime.launch_failed',
      'error',
      driverResult.launchError || defaultLaunchMsg,
      {
        exitCode: driverResult.exitCode ?? null,
        crashEvent: driverResult.crashEvent ?? null,
        processExitedEarly: driverResult.processExitedEarly,
        windowWaitTimeout: isWaitTimeout,
        ...(isUnconfirmedLaunchExit
          ? { unconfirmedCrash: true, stageAtExit: 'boot_or_splash' as const, nonUniformFramesCaptured }
          : {}),
        ...(driverResult.observedWindows?.length ? { observedWindows: driverResult.observedWindows } : {}),
      }
    );
  }

  const rawExitCodeUint =
    typeof driverResult.exitCode === 'number' && Number.isFinite(driverResult.exitCode)
      ? driverResult.exitCode >>> 0
      : null;
  const isNtStatusCrashExitCode =
    rawExitCodeUint !== null && rawExitCodeUint >= 0x80000000 && rawExitCodeUint !== 0x40010004;
  const hasConfirmedCrash = Boolean(
    driverResult.crashEvent || (driverResult.processExitedEarly && isNtStatusCrashExitCode)
  );

  const canBeBenignEarlyExit = Boolean(
    !hasConfirmedCrash &&
      driverResult.processExitedEarly &&
      driverResult.launched &&
      driverResult.windowFound &&
      !driverResult.crashEvent &&
      !driverResult.errorDialog &&
      driverResult.exitCode === 0
  );
  const hasNonUniformExitFrame = canBeBenignEarlyExit && nonUniformFramesCaptured > 0;
  const isBenignEarlyExit =
    canBeBenignEarlyExit && hasNonUniformExitFrame && driverResult.stepsAdvanced >= 3;

  const crashInfo: SmokeCrashInfo | undefined =
    driverResult.crashEvent ||
    (driverResult.processExitedEarly && typeof driverResult.exitCode === 'number' && driverResult.exitCode !== 0)
      ? {
          exitCode: driverResult.exitCode ?? null,
          ...(driverResult.crashEvent || {}),
        }
      : undefined;

  if (hasConfirmedCrash) {
    const parts: string[] = ['游戏在运行时发生崩溃或异常退出'];
    if (crashInfo?.exceptionCode) parts.push(`异常码 ${crashInfo.exceptionCode}`);
    if (crashInfo?.faultingModule && crashInfo?.faultOffset) {
      parts.push(`故障地址 ${crashInfo.faultingModule}+${crashInfo.faultOffset}`);
    } else if (crashInfo?.faultOffset) {
      parts.push(`故障偏移 ${crashInfo.faultOffset}`);
    }
    if (typeof driverResult.exitCode === 'number' && driverResult.exitCode !== 0) {
      parts.push(`退出码 0x${(driverResult.exitCode >>> 0).toString(16)}`);
    }
    add('runtime.crash', 'error', `${parts.join('，')}。`, {
      step: driverResult.stepsAdvanced,
      ...crashInfo,
    });
  } else if (isBenignEarlyExit) {
    add(
      'runtime.early_exit',
      'warning',
      `游戏在推进 ${driverResult.stepsAdvanced} 步后以退出码 0 提前结束（已捕获有效画面且无崩溃事件/错误弹窗，可能点中了退出选项或返回了启动器）。`,
      {
        step: driverResult.stepsAdvanced,
        exitCode: 0,
        ...(driverResult.mainProcessName ? { mainProcessName: driverResult.mainProcessName } : {}),
      }
    );
  } else if (
    driverResult.processExitedEarly &&
    driverResult.launched &&
    driverResult.windowFound &&
    !driverResult.errorDialog
  ) {
    const exitCodeDesc =
      typeof driverResult.exitCode === 'number' && Number.isFinite(driverResult.exitCode)
        ? driverResult.exitCode === 0
          ? '0'
          : `${driverResult.exitCode} (0x${(driverResult.exitCode >>> 0).toString(16)})`
        : 'null';
    const unexpectedMsg = isNullExit
      ? stageAtExit === 'boot_or_splash'
        ? `游戏在启动/开屏阶段（尚未离开初始画面，stepsAdvanced=${driverResult.stepsAdvanced}，非纯色有效帧=${nonUniformFramesCaptured}）提前失去主窗口或退出，未观测到崩溃异常码（Event ID 1000 / NTSTATUS）、非零退出码或错误弹窗（exitCode=null，unconfirmedCrash=true）。尚不能确认为补丁崩溃，请先核实窗口是否被外部关闭/终止、开屏切换重建窗口或启动器进程切换。`
        : `游戏在出现主窗口并推进 ${driverResult.stepsAdvanced} 步后提前退出，但未观测到崩溃异常码（Event ID 1000 / NTSTATUS）、非零退出码或错误弹窗（exitCode=null，unconfirmedCrash=true，非纯色有效帧=${nonUniformFramesCaptured}）。尚不能确认为补丁崩溃，请先核实窗口是否被外部关闭/终止或存在启动器进程切换。`
      : `游戏在出现主窗口并推进 ${driverResult.stepsAdvanced} 步后提前退出，但未观测到崩溃异常码（Event ID 1000 / NTSTATUS）或错误弹窗（exitCode=${exitCodeDesc}）。在排查补丁崩溃前，请先核实窗口是否被外部关闭/终止或存在启动器进程切换。`;
    add(
      'runtime.unexpected_exit',
      'error',
      unexpectedMsg,
      {
        step: driverResult.stepsAdvanced,
        exitCode: driverResult.exitCode ?? null,
        hasCrashEvent: false,
        hasErrorDialog: false,
        nonUniformFramesCaptured,
        ...(isNullExit ? { unconfirmedCrash: true, stageAtExit } : {}),
        ...(driverResult.mainProcessName ? { mainProcessName: driverResult.mainProcessName } : {}),
      }
    );
  }

  if (driverResult.errorDialog) {
    add(
      'runtime.error_dialog',
      'error',
      `游戏弹出错误对话框「${driverResult.errorDialog.title || 'Error'}」：${driverResult.errorDialog.text || '(无正文)'}`,
      { dialog: driverResult.errorDialog }
    );
  }

  const allLiveUniformBlack = isAllLiveFramesUniformBlack(driverResult, existingLiveFrames, liveUniformChecks);

  const resolvedEnvBlack =
    envBlackScreen ??
    (allLiveUniformBlack
      ? buildDirectEnvBlackAttribution(driverResult, existingLiveFrames.length)
      : undefined);

  if (resolvedEnvBlack?.isEnvBlack) {
    add(
      'capture.env_black_screen',
      'error',
      resolvedEnvBlack.reason ||
        '冒烟截图全部为纯黑画面且经环境/原版基线核验属于采集环境受限（非补丁问题，不计入自动修复轮数）。',
      resolvedEnvBlack.evidence
    );
  }

  if (driverResult.hungDetected) {
    add('runtime.hang', 'error', '检测到游戏主窗口无响应（IsHungAppWindow = true）。', {
      stepsAdvanced: driverResult.stepsAdvanced,
    });
  } else if (
    !resolvedEnvBlack?.isEnvBlack &&
    (driverResult.frozenScreen || (allLiveUniformBlack && resolvedEnvBlack?.isEnvBlack === false)) &&
    driverResult.windowFound &&
    !driverResult.processExitedEarly
  ) {
    const existingFrames = existingLiveFrames;
    const uniformChecks = liveUniformChecks;
    const allUniformBlank = existingFrames.length > 0 && uniformChecks.every((u) => u.uniform);
    if (allUniformBlank) {
      const sample = uniformChecks[0];
      add(
        'runtime.hang',
        'error',
        `推进 ${driverResult.stepsAdvanced} 步期间所有截图均停留在纯色/黑屏静止画面（RGB(${sample.r},${sample.g},${sample.b})），疑似补丁损坏或加载卡死。`,
        {
          inputMode: driverResult.inputMode,
          stepsAdvanced: driverResult.stepsAdvanced,
          uniformColorFrames: true,
          rgb: [sample.r, sample.g, sample.b],
          ...(resolvedEnvBlack?.evidence ? resolvedEnvBlack.evidence : {}),
        }
      );
    } else if (smokeMode !== 'boot' && smokeMode !== 'direct_scene') {
      const blindVisionSkipped = Boolean(
        visionEnabled && visionInspection?.status === 'skipped' && trStats.linesCaptured === 0
      );
      add(
        'runtime.hang',
        'warning',
        blindVisionSkipped
          ? `推进 ${driverResult.stepsAdvanced} 步期间画面未检测到有效变化，且 Textractor 未抓到文本并跳过了视觉检查（无法确认是否卡死；建议配置支持图像的 visionModel，或按双轨规范改用 smokeMode="direct_scene" 配合 sceneJumpOverlay 直跳正片）。`
          : `推进 ${driverResult.stepsAdvanced} 步期间画面未检测到变化（可能停留在静态界面或输入未生效；如需验收正片对白请改用 smokeMode="direct_scene" 配合 sceneJumpOverlay 直跳）。`,
        {
          inputMode: driverResult.inputMode,
          stepsAdvanced: driverResult.stepsAdvanced,
          ...(blindVisionSkipped ? { blindFrozen: true } : {}),
        }
      );
    }
  }

  if (textractorArchMismatch) {
    add(
      'hook.unavailable',
      'warning',
      `已配置 Textractor CLI，但缺少与目标程序架构（${textractorArchMismatch.exeArch}）匹配的 TextractorCLI.exe（禁止跨架构注入），已跳过挂钩文本校验。`,
      { exeArch: textractorArchMismatch.exeArch }
    );
  } else if (!textractorConfigured) {
    add('hook.unavailable', 'warning', '未配置 Textractor CLI，已跳过挂钩文本校验（可在设置页配置路径启用）。');
  } else if (trStats.linesCaptured === 0) {
    add('hook.unavailable', 'warning', 'Textractor CLI 未抓取到有效渲染文本（冷门引擎可能需要特殊钩子），已降级为崩溃/卡死与视觉检查。');
  } else {
    if (trStats.mojibakeLines.length > 0) {
      add(
        'text.mojibake',
        'error',
        `Textractor 抓取到 ${trStats.mojibakeLines.length} 条疑似乱码/CP932 字节错位文本（示例：${trStats.mojibakeLines[0].slice(0, 60)}）。`,
        { samples: trStats.mojibakeLines.slice(0, 5) }
      );
    }
    if (
      !isPreTranslateProbe &&
      trStats.matchedSource >= 2 &&
      (trStats.matchedTranslated === 0 || trStats.matchedSource > trStats.matchedTranslated * 2)
    ) {
      add(
        'text.not_patched',
        'error',
        trStats.matchedTranslated === 0
          ? `Textractor 抓取到 ${trStats.matchedSource} 条原版日文台词且 0 条命中译文，补丁可能未生效。`
          : `Textractor 抓取到 ${trStats.matchedSource} 条原版日文台词，远高于命中的 ${trStats.matchedTranslated} 条译文，补丁可能未生效或部分脚本未替换。`,
        { matchedSource: trStats.matchedSource, matchedTranslated: trStats.matchedTranslated, samples: trStats.sampleLines.slice(0, 5) }
      );
    }
  }

  if (!visionEnabled) {
    add(
      'vision.skipped',
      'warning',
      visionSkippedByParam
        ? '本次调用显式传入 skipVision=true，已跳过云端多模态视觉检查。'
        : '设置中未启用云端多模态视觉检查，已跳过截图缺陷审查。',
      visionSkippedByParam ? { skippedByParam: true } : undefined
    );
  } else if (visionInspection) {
    if (visionInspection.status === 'skipped') {
      add('vision.skipped', 'warning', visionInspection.reason || '视觉检查已降级跳过。');
    } else if (!resolvedEnvBlack?.isEnvBlack) {
      const titleFrameIdx = existingLiveFrames.findIndex((f) => f.label === 'title');
      const hasSubsequentNonUniformNonTitleFrame = existingLiveFrames.some(
        (f, idx) =>
          f.label !== 'title' && (titleFrameIdx < 0 || idx > titleFrameIdx) && !liveUniformChecks[idx]?.uniform
      );
      for (const defect of visionInspection.defects) {
        if (isPreTranslateProbe && defect.kind === 'untranslated_dialogue') {
          continue;
        }
        const normDefectFrame = (defect.frame || '').trim().toLowerCase().replace(/\.png$/, '');
        if (
          defect.kind === 'blank_or_black_screen' &&
          (normDefectFrame === 'title' || normDefectFrame === '01_title') &&
          hasSubsequentNonUniformNonTitleFrame
        ) {
          continue;
        }
        add(
          'vision.defect',
          defect.severity === 'error' ? 'error' : 'warning',
          `[${defect.kind}] ${defect.description}${defect.frame ? `（帧：${defect.frame}）` : ''}`,
          { ...defect }
        );
      }
    }
  }

  if (driverResult.inputIgnoredBackground) {
    add(
      'input.ignored_background',
      'warning',
      '严格静默模式（strictSilent=true）禁止了前台回退，但目标引擎未响应后台输入（画面无变化）；可关闭 strictSilent 允许短暂前台回退，或使用内置实时冒烟窗口（vn_smoke_live）交互验证。',
      { smokeMode, inputMode: driverResult.inputMode }
    );
  }

  const hasConfigFrame = existingLiveFrames.some((f) => f.label === 'config');
  if (
    params.verifyUiLocalization &&
    (smokeMode === 'boot' || smokeMode === 'auto') &&
    visionEnabled &&
    driverResult.windowFound &&
    !driverResult.harnessFailed &&
    !driverResult.processExitedEarly &&
    !resolvedEnvBlack?.isEnvBlack &&
    !hasConfigFrame
  ) {
    add(
      'ui_localize.config_not_captured',
      'warning',
      '已开启 UI 汉化冒烟核验，但本次未能自动点击进入 Config/设置界面截屏（仅核验了标题界面）；请确认标题页存在可见的设置按钮或通过实时视口（vn_smoke_live）点开设置页复核。',
      { smokeMode, configButtonClicked: Boolean(driverResult.configButtonClicked) }
    );
  }

  const hasMeaningfulTextractorHit = trStats.matchedTranslated > 0 || trStats.matchedSource > 0;
  const unverifiedRender = Boolean(
    driverResult.windowFound &&
      !driverResult.harnessFailed &&
      !hasMeaningfulTextractorHit &&
      (!visionEnabled || !visionInspection || visionInspection.status === 'skipped')
  );
  if (unverifiedRender) {
    const textractorMissNote =
      trStats.linesCaptured === 0
        ? 'Textractor 未抓取到文本'
        : `Textractor 虽捕获 ${trStats.linesCaptured} 条输出但未命中任何原文/译文样本（疑似仅为引擎杂音）`;
    add(
      'probe.unverified_render',
      'warning',
      isPreTranslateProbe
        ? `批译前冒烟探针未能验证中文对话实际渲染效果：${textractorMissNote}且视觉检查未启用或已跳过（本次仅验证了启动不崩溃/未卡死，未证实画面已正确显示中文或无缺字重叠）。`
        : `本次运行时冒烟测试未能验证文字实际渲染效果：${textractorMissNote}且视觉检查未启用或已跳过（本次仅验证了启动不崩溃/未卡死，未证实画面已正确显示中文或无乱码/缺字/重叠）。`,
      {
        probeMode,
        linesCaptured: trStats.linesCaptured,
        matchedTranslated: trStats.matchedTranslated,
        matchedSource: trStats.matchedSource,
        visionEnabled,
        visionStatus: visionInspection?.status ?? (visionEnabled ? 'missing' : 'disabled'),
      }
    );
  }

  const dlgFrames = driverResult.frames.filter(
    (f) => typeof f.dialogueRegionHash === 'string' && f.dialogueRegionHash.trim().length > 0
  );
  const effectiveDialogueTransitions =
    typeof driverResult.dialogueTransitions === 'number'
      ? driverResult.dialogueTransitions
      : countDialogueRegionTransitions(dlgFrames);
  if (
    smokeMode === 'direct_scene' &&
    dlgFrames.length >= 2 &&
    effectiveDialogueTransitions === 0 &&
    driverResult.windowFound &&
    !driverResult.harnessFailed &&
    !driverResult.processExitedEarly &&
    !resolvedEnvBlack?.isEnvBlack
  ) {
    add(
      'dialogue.not_advanced',
      'warning',
      `direct_scene 模式下推进 ${driverResult.stepsAdvanced} 步前后，底部 35% 对话框区域画面哈希未发生任何变化（dialogueTransitions=0），可能仍停留在同一句台词或推进按键未生效。`,
      {
        framesChecked: dlgFrames.length,
        dialogueTransitions: effectiveDialogueTransitions,
        stepsAdvanced: driverResult.stepsAdvanced,
      }
    );
  }

  return {
    findings,
    textractorSummary: {
      available: textractorConfigured && trStats.linesCaptured > 0,
      linesCaptured: trStats.linesCaptured,
      matchedTranslated: trStats.matchedTranslated,
      matchedSource: trStats.matchedSource,
      sampleLines: trStats.sampleLines,
    },
    crash: crashInfo,
    unverifiedRender,
  };
}

export const evaluateSmokeFindings = evaluateSmokeRules;
