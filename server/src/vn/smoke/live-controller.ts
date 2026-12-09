/**
 * Interactive persistent live smoke viewport engine (`smoke-live.ts`).
 *
 * Architecture:
 * - Zero external npm/Python dependencies; strictly deterministic in `server/src/vn/`.
 * - Launches the VN game inside an isolated NTFS hardlink sandbox (patched or raw) bound
 *   to a Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), NEVER mutating the
 *   original game directory or save files.
 * - Reuses `[PaperCupSmoke.Native]` (WGC -> PrintWindow -> CopyFromScreen, PostMessageW,
 *   SendInput, crash dialog detection) extracted from `smoke.ts`.
 * - Decouples frontend preview streaming from backend HWND capture:
 *   - When frontend viewers are attached (`viewerCount > 0`), runs a serialized low-latency
 *     JPEG capture loop (~4 FPS) for MJPEG streaming.
 *   - When the frontend panel is collapsed (`viewerCount === 0`), automatically pauses the
 *     preview loop (0% polling CPU) while keeping the game process alive in the background.
 *   - `captureFrame()` works identically whether the frontend panel is open or collapsed,
 *     allowing the Agent (`vn_smoke_live`) or user to grab a crisp lossless PNG frame at any time.
 */


import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  runAdapterBuildPatchForWorkspace,
  runAdapterExtractToWorkspace,
  type AdapterCorpusRow,
  type ResolvedGameAdapter,
} from '../adapter.js';
import {
  detectWorkspaceAdapters,
  resolveWorkspaceCapabilities,
  resolveWorkspaceProvider,
  type AdapterRegistryMatch,
  type ScriptOverlayMode,
} from '../adapters/registry.js';
import { findUnpackManifests } from '../archives.js';
import { countSimplifiedOnlyProbeChars } from '../fonts.js';
import {
  displayRel,
  insideWorkspace,
  isSymlinkPath,
  readJsonSafe,
  realpathSafe,
  renderJsonl,
  safeIsDir,
  safeIsFile,
} from '../fs-safe.js';
import {
  buildDeterministicProbeTarget,
  computeAdapterDirectoryFilesDigest,
  ensureProbeTargetControlParity,
  pickRepresentativeProbeRows,
} from '../oracles.js';
import { buildPatchBundle, readLastPatchMeta, type PatchHookMeta } from '../patch.js';
import {
  loadProfile,
  loadProfileMemory,
  resolveWorkspaceControlPattern,
  type LocalizationProfile,
} from '../profile.js';
import {
  getSmokeConfigState,
  readSmokeReport,
  resolveLocaleEmulatorLaunch,
  type PreTranslateSmokeProbeInfo,
  type SmokeCapturedFrame,
  type SmokeMode,
  type SmokeOverlayFileEntry,
  type SmokeReport,
  type SmokeVisionDefect,
} from '../smoke-config.js';
import { getUiLocalizeConfigState } from '../ui-localize-config.js';
import {
  buildUnityLoosePatch,
  extractUnityLooseCorpus,
  type UnityTranslatedRow,
} from '../unity.js';
import { resolveWorkspacePaths } from '../workspace-paths.js';
import { prepareBuiltinRpgMakerPreTranslateProbe } from './probe-builder.js';
import {
  SmokeError,
  appendStaticFontCoverageWarning,
  buildVisionReportSection,
  evaluateSmokeRules,
  extractProbeSampleTargets,
  isDialogueFrameLabel,
  isPreTranslateProbeManifestPath,
  isoNowSeconds,
  isUntranslatedUiOnlyErrors,
  isUntranslatedUiVisionDefectKind,
  isUntranslatedUiVisionFinding,
  mergeSmokeStages,
  readAdapterVerifyDigest,
  readJsonlObjectsSafe,
  runSmokeVisionInspection,
  safeRmDir,
  writeSmokeReport,
  type SmokeDriverRunResult,
  type SmokeVisionBridge,
} from './rules.js';
import {
  MAX_PRESERVED_CRASH_SANDBOXES,
  applySceneJumpFilesToSandbox,
  cleanupAllPreservedSandboxes,
  markSandboxPreserved,
  prepareRawSmokeSandbox,
  prepareSmokeSandbox,
  prunePreservedSandboxes,
  reapStaleSmokeSandboxes,
  validateSceneJumpOverlayDir,
} from './sandbox.js';
import { extractWin32SmokeNativeCSharp } from './win32-host.js';

export type LiveSmokeStatus = 'idle' | 'starting' | 'running' | 'exited' | 'error';
export type LiveSmokeSourceMode = 'auto' | 'patched' | 'raw';
export type LiveSmokeResolvedMode = 'patched' | 'raw';
export type LiveSmokeTrackMode = 'boot' | 'direct_scene';

export const BOOT_MAX_INTERACTION_STEPS = 6;
export const MIN_SIMPLIFIED_ONLY_PROBE_CHARS = 3;

const UI_CONFIG_ASSET_REL_RE = /(?:^|\/)(?:conf|config|option|setting)[^/]*\//i;

function uiLocalizeManifestPath(workspace: string): string {
  return path.join(resolveWorkspacePaths(workspace).vnDir, 'ui-localize', 'manifest.json');
}

export function readUiLocalizeManifestMtimeMs(workspace: string): number {
  const p = uiLocalizeManifestPath(workspace);
  if (!safeIsFile(p)) return 0;
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

export function uiManifestContainsConfigAssets(workspace: string): boolean {
  const parsed = readJsonSafe<{ entries?: unknown }>(uiLocalizeManifestPath(workspace));
  const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { install_rel?: unknown; rel?: unknown };
    for (const v of [rec.install_rel, rec.rel]) {
      if (typeof v === 'string' && v.trim() && UI_CONFIG_ASSET_REL_RE.test(toPosixCleanRel(v))) return true;
    }
  }
  return false;
}

export type LiveSmokeKeyName =
  | 'enter' | 'space' | 'escape' | 'ctrl' | 'up' | 'down' | 'left' | 'right' | 'tab' | 'backspace'
  | 'f1' | 'f2' | 'f3' | 'f4' | 'f5' | 'f6' | 'f7' | 'f8' | 'f9' | 'f10' | 'f11';

export type LiveSmokeInputMode = 'background' | 'foreground_fallback' | 'foreground_forced';
export type LiveSmokeScreenHint = 'active_scene' | 'uniform_black' | 'uniform_white' | 'uniform_solid';

export interface LiveSmokeErrorDialogInfo {
  title: string;
  text: string;
}

export interface LiveSmokeProbeRowInput {
  id: string;
  target: string;
}

interface LiveSmokeInputFlags {
  foreground?: boolean;
  strictSilent?: boolean;
  skipPostCapture?: boolean;
}

export type LiveSmokeInputAction =
  | ({ type: 'click'; xNorm: number; yNorm: number; button?: 'left' | 'right' } & LiveSmokeInputFlags)
  | ({ type: 'key'; key: LiveSmokeKeyName } & LiveSmokeInputFlags)
  | ({ type: 'move'; xNorm: number; yNorm: number } & LiveSmokeInputFlags)
  | ({ type: 'wheel'; delta: number; xNorm?: number; yNorm?: number } & LiveSmokeInputFlags)
  | { type: 'capture' };

export interface LiveSmokeState {
  sessionId: string | null;
  status: LiveSmokeStatus;
  mode: LiveSmokeResolvedMode | null;
  smokeMode: LiveSmokeTrackMode | null;
  exeRel: string | null;
  windowTitle: string | null;
  pid: number | null;
  width: number;
  height: number;
  captureMethod: string | null;
  frameSeq: number;
  lastFrameAt: string | null;
  startedAt: string | null;
  error: string | null;
  viewerCount: number;
  pausedStream: boolean;
  muted: boolean;
  patchManifestPath?: string | null;
  patchManifestSha256?: string | null;
  sceneJumpOverlay?: string | null;
  sceneJumpOverlayHandled?: boolean;
  sceneJumpOverlayConsumed?: string[];
  isPreTranslateProbe?: boolean;
  stickyForeground?: boolean;
  lastInputMode?: LiveSmokeInputMode | null;
  inputIgnoredBackground?: boolean;
  exitCode?: number | null;
  errorDialog?: LiveSmokeErrorDialogInfo | null;
  reportCommitted?: boolean;
  preservedSandboxDir?: string | null;
  scriptOverlayMode?: ScriptOverlayMode | null;
  sceneJumpOverlayWarning?: string | null;
  bootInteractionSteps?: number;
}

export interface LiveSmokeFrame {
  seq: number;
  buffer: Buffer;
  jpegBuffer?: Buffer;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  captureMethod: string;
  uniform: boolean;
  capturedAt: string;
  hash: string;
  windowTitle?: string | null;
  savedPath?: string;
  diffRatio?: number | null;
  bottomDiffRatio?: number | null;
  meanLuma?: number | null;
  screenHint?: LiveSmokeScreenHint;
  changed?: boolean;
  settled?: boolean;
  settleWaitMs?: number;
  inputMode?: LiveSmokeInputMode | null;
  inputIgnoredBackground?: boolean;
  gridAnnotated?: boolean;
  lastClickNorm?: { xNorm: number; yNorm: number } | null;
}

export interface LiveSmokeDriverLaunchParams {
  exePath: string;
  workDir: string;
  framesDir: string;
  leProcPath?: string;
  leProfileGuid?: string;
  windowWaitSec?: number;
  strictSilent?: boolean;
  muteAudio?: boolean;
}

export interface LiveSmokeDriverReadyInfo {
  pid: number | null;
  windowTitle: string | null;
  width: number;
  height: number;
}

export interface LiveSmokeDriverCaptureOptions {
  alsoJpeg?: boolean;
  annotateGrid?: boolean;
  markerX?: number | null;
  markerY?: number | null;
}

export interface LiveSmokeDriverCaptureResult {
  buffer: Buffer;
  jpegBuffer?: Buffer;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  captureMethod: string;
  uniform: boolean;
  hash: string;
  windowTitle?: string | null;
  diffRatio?: number | null;
  bottomDiffRatio?: number | null;
  meanLuma?: number | null;
  gridAnnotated?: boolean;
}

export interface LiveSmokeDriverInputResult {
  inputMode?: LiveSmokeInputMode;
  inputIgnoredBackground?: boolean;
  inputEffective?: boolean;
}

export interface LiveSmokeDriverExitInfo {
  reason?: string;
  error?: string;
  exitCode?: number | null;
  processAlive?: boolean;
  errorDialog?: LiveSmokeErrorDialogInfo | null;
}

export interface LiveSmokeDriverHandle {
  ready: Promise<LiveSmokeDriverReadyInfo>;
  capture(format: 'png' | 'jpeg', options?: LiveSmokeDriverCaptureOptions): Promise<LiveSmokeDriverCaptureResult>;
  sendInput(
    action: Exclude<LiveSmokeInputAction, { type: 'capture' }>
  ): Promise<void | LiveSmokeDriverInputResult>;
  buildContactSheet?(items: ReadonlyArray<{ path: string; title: string }>): Promise<Buffer | null>;
  setMuted?(muted: boolean): Promise<{ ok: boolean; muted: boolean }>;
  stop(): Promise<void>;
  onExit(listener: (info: LiveSmokeDriverExitInfo) => void): () => void;
}

export type LiveSmokeWaitCondition = 'settled' | 'changed' | 'non_uniform';

export interface LiveSmokeStartOptions {
  mode?: LiveSmokeSourceMode;
  smokeMode?: LiveSmokeTrackMode;
  exe?: string;
  patchManifest?: string;
  sceneJumpOverlay?: string;
  preTranslateProbe?: boolean;
  adapterName?: string;
  gameDir?: string;
  probeRows?: ReadonlyArray<LiveSmokeProbeRowInput>;
  probeFile?: string;
  probeCount?: number;
  annotateGrid?: boolean;
  useLocaleEmulator?: boolean;
  muteAudio?: boolean;
  profile?: LocalizationProfile;
  waitForSettle?: boolean;
  settleTimeoutMs?: number;
  settlePollMs?: number;
  signal?: AbortSignal;
}

export interface LiveSmokeWaitOptions {
  waitUntil?: LiveSmokeWaitCondition;
  timeoutMs?: number;
  pollIntervalMs?: number;
  minWaitMs?: number;
  baselineHash?: string;
  saveToDisk?: boolean;
  alsoJpeg?: boolean;
  annotateGrid?: boolean;
  markerX?: number | null;
  markerY?: number | null;
  inputMode?: LiveSmokeInputMode | null;
  inputIgnoredBackground?: boolean;
}

interface LiveSmokeBatchStepBase {
  waitMs?: number;
  capture?: boolean;
  note?: string;
}

interface LiveSmokeBatchInputStepBase extends LiveSmokeBatchStepBase {
  foreground?: boolean;
  strictSilent?: boolean;
}

export type LiveSmokeBatchStep =
  | ({ type: 'click'; xNorm: number; yNorm: number; button?: 'left' | 'right'; waitUntil?: LiveSmokeWaitCondition } & LiveSmokeBatchInputStepBase)
  | ({ type: 'key'; key: LiveSmokeKeyName; waitUntil?: LiveSmokeWaitCondition } & LiveSmokeBatchInputStepBase)
  | ({ type: 'move'; xNorm: number; yNorm: number } & LiveSmokeBatchInputStepBase)
  | ({ type: 'wheel'; delta: number; xNorm?: number; yNorm?: number; waitUntil?: LiveSmokeWaitCondition } & LiveSmokeBatchInputStepBase)
  | ({ type: 'wait'; waitUntil?: LiveSmokeWaitCondition } & LiveSmokeBatchStepBase)
  | { type: 'screenshot'; note?: string };

export interface LiveSmokeBatchStepOutcome {
  index: number;
  type: LiveSmokeBatchStep['type'];
  note?: string;
  ok: boolean;
  seq?: number;
  changed?: boolean;
  settled?: boolean;
  diffRatio?: number | null;
  bottomDiffRatio?: number | null;
  screenHint?: LiveSmokeScreenHint;
  savedPath?: string;
  error?: string;
}

export interface LiveSmokeBatchResult {
  ok: boolean;
  stepsCompleted: number;
  totalSteps: number;
  stoppedAtStep: number | null;
  error?: string;
  results: LiveSmokeBatchStepOutcome[];
  lastFrame: LiveSmokeFrame | null;
  contactSheetJpeg?: Buffer | null;
  state: LiveSmokeState;
}

export interface LiveSmokeAdvanceOptions {
  steps?: number;
  input?: 'enter' | 'space' | 'click' | 'wheel_down';
  xNorm?: number;
  yNorm?: number;
  foreground?: boolean;
  strictSilent?: boolean;
  stepTimeoutMs?: number;
  includeInitialFrame?: boolean;
  annotateGrid?: boolean;
}

export interface LiveSmokeAdvanceFrameSummary {
  step: number;
  seq: number;
  changed: boolean;
  settled: boolean;
  usedFallbackInput: boolean;
  diffRatio: number | null;
  bottomDiffRatio: number | null;
  screenHint: LiveSmokeScreenHint;
  savedPath?: string;
}

export interface LiveSmokeAdvanceResult {
  ok: boolean;
  requestedSteps: number;
  advancedSteps: number;
  distinctFrames: number;
  frames: LiveSmokeAdvanceFrameSummary[];
  lastFrame: LiveSmokeFrame | null;
  contactSheetJpeg?: Buffer | null;
  stalled?: boolean;
  stallHint?: string;
  error?: string;
  state: LiveSmokeState;
}

export interface LiveSmokeLedgerSummaryEntry {
  seq: number;
  capturedAt: string;
  uniform: boolean;
  screenHint: LiveSmokeScreenHint;
  diffRatio: number | null;
  bottomDiffRatio: number | null;
  savedPath: string;
}

export interface LiveSmokeCommitFrameInput {
  seq: number;
  label: SmokeCapturedFrame['label'];
}

export interface LiveSmokeCommitReportOptions {
  frames: ReadonlyArray<LiveSmokeCommitFrameInput>;
  profile: LocalizationProfile;
  vision?: SmokeVisionBridge;
  verifyUiLocalization?: boolean;
  skipVision?: boolean;
  smokeMode?: SmokeMode;
  signal?: AbortSignal;
}

export interface LiveSmokeCommitReportResult {
  report: SmokeReport;
  reportPath: string;
}

interface LiveCapturedFrameLedgerEntry {
  seq: number;
  absPath: string;
  relPath: string;
  hash: string;
  width: number;
  height: number;
  uniform: boolean;
  screenHint: LiveSmokeScreenHint;
  diffRatio: number | null;
  bottomDiffRatio: number | null;
  captureMethod: string;
  capturedAt: string;
}

export type LiveSmokeDriverFactory = (params: LiveSmokeDriverLaunchParams) => LiveSmokeDriverHandle;

export interface LiveSmokeControllerOptions {
  workspace: string;
  homeDir?: string | null;
  streamIntervalMs?: number;
  idleTtlMs?: number;
  driverFactory?: LiveSmokeDriverFactory;
  onStateChange?: (state: LiveSmokeState) => void;
}

export const LIVE_SMOKE_KEY_VK_MAP: Readonly<Record<LiveSmokeKeyName, number>> = Object.freeze({
  enter: 0x0d,
  space: 0x20,
  escape: 0x1b,
  ctrl: 0x11,
  up: 0x26,
  down: 0x28,
  left: 0x25,
  right: 0x27,
  tab: 0x09,
  backspace: 0x08,
  f1: 0x70,
  f2: 0x71,
  f3: 0x72,
  f4: 0x73,
  f5: 0x74,
  f6: 0x75,
  f7: 0x76,
  f8: 0x77,
  f9: 0x78,
  f10: 0x79,
  f11: 0x7a,
});

export function classifyLiveSmokeScreenHint(uniform: boolean, meanLuma?: number | null): LiveSmokeScreenHint {
  if (!uniform) return 'active_scene';
  if (typeof meanLuma === 'number' && Number.isFinite(meanLuma)) {
    if (meanLuma <= 14) return 'uniform_black';
    if (meanLuma >= 241) return 'uniform_white';
  }
  return 'uniform_solid';
}

const DEFAULT_STREAM_INTERVAL_MS = 260;
const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000;
const DRIVER_CMD_TIMEOUT_MS = 12_000;
const DRIVER_READY_TIMEOUT_MS = 32_000;

function toPosixCleanRel(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function hasLeadingSubdirPrefix(rel: string, prefix: string): boolean {
  const cleanRel = toPosixCleanRel(rel);
  const cleanPref = toPosixCleanRel(prefix).replace(/\/+$/g, '');
  if (!cleanRel || !cleanPref) return false;
  const r = process.platform === 'win32' ? cleanRel.toLowerCase() : cleanRel;
  const p = process.platform === 'win32' ? cleanPref.toLowerCase() : cleanPref;
  return r === p || r.startsWith(`${p}/`);
}

function isRegularFileInsideRoot(rootReal: string, relPosix: string): boolean {
  if (!relPosix || relPosix.includes('\x00')) return false;
  const segs = relPosix.split('/').filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === '.' || s === '..')) return false;
  let cur = rootReal;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    if (isSymlinkPath(cur)) return false;
  }
  return safeIsFile(cur) && Boolean(insideWorkspace(rootReal, cur));
}

function resolveExeOverrideForGameDir(workspace: string, rawExe?: string, rawGameDir?: string): string | undefined {
  const cleanExe = rawExe ? toPosixCleanRel(rawExe) : '';
  if (!cleanExe) return undefined;
  const trimmedGameDir = rawGameDir?.trim() || '';
  if (!trimmedGameDir) return cleanExe;

  const wsReal = realpathSafe(workspace);
  const absGameDir = path.resolve(wsReal, trimmedGameDir);
  const relGameDirRaw = path.relative(wsReal, absGameDir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (
    !relGameDirRaw || relGameDirRaw === '.' || relGameDirRaw.startsWith('..') || path.isAbsolute(relGameDirRaw) ||
    !safeIsDir(absGameDir) || !insideWorkspace(wsReal, absGameDir)
  ) {
    return cleanExe;
  }
  if (hasLeadingSubdirPrefix(cleanExe, relGameDirRaw) || isRegularFileInsideRoot(wsReal, cleanExe)) {
    return cleanExe;
  }
  const prefixedRel = `${relGameDirRaw}/${cleanExe}`;
  return isRegularFileInsideRoot(wsReal, prefixedRel) ? prefixedRel : cleanExe;
}

const LIVE_SMOKE_KEY_ALIASES: Readonly<Record<string, LiveSmokeKeyName>> = {
  return: 'enter',
  esc: 'escape',
  control: 'ctrl',
  arrowup: 'up',
  arrowdown: 'down',
  arrowleft: 'left',
  arrowright: 'right',
};

export function normalizeLiveSmokeKey(raw: unknown): LiveSmokeKeyName | null {
  if (typeof raw !== 'string') return null;
  const k = raw.trim().toLowerCase();
  if (k in LIVE_SMOKE_KEY_ALIASES) return LIVE_SMOKE_KEY_ALIASES[k];
  return k in LIVE_SMOKE_KEY_VK_MAP ? (k as LiveSmokeKeyName) : null;
}

export function clampNormCoord(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}

const LIVE_SMOKE_DRIVER_PS1_HEADER = String.raw`param(
  [string]$ExePath,
  [string]$WorkDir,
  [string]$FramesDir,
  [string]$LeProcPath = '',
  [string]$LeProfileGuid = '',
  [int]$WindowWaitSec = 25,
  [int]$StrictSilent = 0,
  [int]$MuteAudio = 1,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$ExtraFlags = @()
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing | Out-Null

$cs = @'
`;

const LIVE_SMOKE_DRIVER_PS1_FOOTER = String.raw`
'@

Add-Type -TypeDefinition $cs -ReferencedAssemblies System.Drawing | Out-Null
[PaperCupSmoke.Native]::EnableDpiAwareness()

function Emit-Json($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
}

function Dispose-All([object[]]$objs) {
  foreach ($o in $objs) { if ($null -ne $o) { try { $o.Dispose() } catch {} } }
}

$job = [PaperCupSmoke.Native]::CreateKillOnCloseJob()
$proc = $null
$muteGuard = $null
$script:desiredMuted = ($MuteAudio -ne 0)
if ($null -ne $ExtraFlags) {
  if ($ExtraFlags -contains "--no-mute") { $script:desiredMuted = $false }
  elseif ($ExtraFlags -contains "--mute") { $script:desiredMuted = $true }
}
$mainWin = $null
$mainProcHandle = [IntPtr]::Zero
$trackedMainPid = [uint32]0
$errorDialogEmitted = $false
$dismissedSetupHwnds = New-Object System.Collections.Generic.HashSet[Int64]
$initialForegroundHwnd = [PaperCupSmoke.Native]::GetForegroundWindow()

function Track-MainProcess($win) {
  if ($null -eq $win) { return }
  $wpid = [uint32]$win.Pid
  if ($wpid -eq 0 -or $wpid -eq $script:trackedMainPid) { return }
  if ($script:mainProcHandle -ne [IntPtr]::Zero) {
    [PaperCupSmoke.Native]::CloseHandle($script:mainProcHandle) | Out-Null
    $script:mainProcHandle = [IntPtr]::Zero
  }
  $script:trackedMainPid = $wpid
  $script:mainProcHandle = [PaperCupSmoke.Native]::OpenProcess([PaperCupSmoke.Native]::PROCESS_QUERY_LIMITED_INFORMATION, $false, $wpid)
}

function Test-JobProcessAlive {
  if ($null -ne $script:proc -and -not $script:proc.HasExited) { return $true }
  if ($script:mainProcHandle -ne [IntPtr]::Zero) {
    [uint32]$ec = 0
    if ([PaperCupSmoke.Native]::GetExitCodeProcess($script:mainProcHandle, [ref]$ec) -and $ec -eq [PaperCupSmoke.Native]::STILL_ACTIVE) { return $true }
  }
  if ($null -ne $script:proc) {
    $curPids = [PaperCupSmoke.Native]::GetJobPids($script:job, [uint32]$script:proc.Id)
    if ($null -ne $curPids -and $curPids.Count -gt 1) { return $true }
  }
  return $false
}

function Resolve-LiveWindow {
  param([int]$GraceRetries = 0)
  $attempts = [Math]::Max(0, $GraceRetries) + 1
  for ($attempt = 0; $attempt -lt $attempts; $attempt++) {
    if ($attempt -gt 0) {
      if (-not (Test-JobProcessAlive)) { return $null }
      Start-Sleep -Milliseconds 250
    }
    if (-not (Test-JobProcessAlive)) { return $null }
    $pids = [PaperCupSmoke.Native]::GetJobPids($script:job, [uint32]$script:proc.Id)
    $wins = [PaperCupSmoke.Native]::FindJobWindows($pids)
    foreach ($w in ($wins | Where-Object { $_.ClassName -eq "#32770" })) {
      $dlgText = [PaperCupSmoke.Native]::ReadDialogText($w.Hwnd)
      if ([PaperCupSmoke.Native]::IsErrorDialog($w.Hwnd, $w.Title, $dlgText)) {
        $script:errorDialogEmitted = $true
        Emit-Json @{ event = "error_dialog"; title = $w.Title; text = $dlgText }
        return $null
      } elseif ($null -eq $script:mainWin) {
        if ($script:dismissedSetupHwnds.Add($w.Hwnd.ToInt64())) { [PaperCupSmoke.Native]::PostKey($w.Hwnd, 0x0D) }
      }
    }
    if ($null -ne $script:mainWin) {
      $same = $wins | Where-Object { $_.Hwnd -eq $script:mainWin.Hwnd } | Select-Object -First 1
      if ($null -ne $same) { $script:mainWin = $same; return $same }
    }
    $cand = $wins | Where-Object { $_.ClassName -ne "#32770" } | Sort-Object { $_.Width * $_.Height } -Descending | Select-Object -First 1
    if ($null -ne $cand) {
      $script:mainWin = $cand
      Track-MainProcess $cand
      [PaperCupSmoke.Native]::SendWindowToBackground($cand.Hwnd, $script:initialForegroundHwnd)
      return $cand
    }
  }
  return $null
}

function Get-TrackedExitCode {
  if ($script:mainProcHandle -ne [IntPtr]::Zero) {
    [uint32]$ec = 0
    if ([PaperCupSmoke.Native]::GetExitCodeProcess($script:mainProcHandle, [ref]$ec) -and $ec -ne [PaperCupSmoke.Native]::STILL_ACTIVE) {
      return [BitConverter]::ToInt32([BitConverter]::GetBytes($ec), 0)
    }
  }
  if ($null -ne $script:proc -and $script:proc.HasExited) {
    try { return [int]$script:proc.ExitCode } catch {}
  }
  return $null
}

function Get-FrameLuma([string]$pngPath) {
  if (-not (Test-Path -LiteralPath $pngPath)) { return -1.0 }
  $img = $null; $thumb = $null; $gfx = $null
  try {
    $img = [System.Drawing.Image]::FromFile($pngPath)
    $tw = 32; $th = 18
    $thumb = New-Object System.Drawing.Bitmap($tw, $th)
    $gfx = [System.Drawing.Graphics]::FromImage($thumb)
    $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Low
    $gfx.DrawImage($img, 0, 0, $tw, $th)
    $sum = 0.0
    for ($yy = 0; $yy -lt $th; $yy++) {
      for ($xx = 0; $xx -lt $tw; $xx++) {
        $c = $thumb.GetPixel($xx, $yy)
        $sum += (0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B)
      }
    }
    return [Math]::Round($sum / ($tw * $th), 1)
  } catch { return -1.0 } finally { Dispose-All @($gfx, $thumb, $img) }
}

function Draw-ObserveAnnotations([System.Drawing.Graphics]$gfx, [int]$w, [int]$h, [bool]$annotateGrid, [double]$markerX, [double]$markerY) {
  $gfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $gfx.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  if ($annotateGrid) {
    $gridPen = $null; $bgBrush = $null; $txtBrush = $null; $font = $null
    try {
      $gridPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(42, 0, 210, 255), 1)
      $gridPen.DashStyle = [System.Drawing.Drawing2D.DashStyle]::Dot
      $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(145, 12, 18, 28))
      $txtBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(220, 130, 235, 255))
      $font = New-Object System.Drawing.Font("Consolas", 9, [System.Drawing.FontStyle]::Bold)
      for ($i = 1; $i -le 9; $i++) {
        $f = [double]$i / 10.0
        $gx = [int][Math]::Round($f * $w); $gy = [int][Math]::Round($f * $h)
        $lbl = $f.ToString("0.0", [System.Globalization.CultureInfo]::InvariantCulture)
        $gfx.DrawLine($gridPen, $gx, 0, $gx, $h)
        $gfx.DrawLine($gridPen, 0, $gy, $w, $gy)
        $gfx.FillRectangle($bgBrush, [Math]::Max(0, $gx - 13), 2, 26, 14)
        $gfx.DrawString($lbl, $font, $txtBrush, [float][Math]::Max(0, $gx - 12), [float]2)
        $gfx.FillRectangle($bgBrush, 2, [Math]::Max(0, $gy - 7), 26, 14)
        $gfx.DrawString($lbl, $font, $txtBrush, [float]3, [float][Math]::Max(0, $gy - 7))
      }
    } finally { Dispose-All @($font, $txtBrush, $bgBrush, $gridPen) }
  }
  if ($markerX -ge 0.0 -and $markerX -le 1.0 -and $markerY -ge 0.0 -and $markerY -le 1.0) {
    $outerPen = $null; $ringPen = $null; $dotBrush = $null
    try {
      $mx = [int][Math]::Round($markerX * ($w - 1)); $my = [int][Math]::Round($markerY * ($h - 1))
      $outerPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(220, 255, 255, 255), 4)
      $ringPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(245, 255, 45, 85), 2)
      $dotBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(245, 255, 45, 85))
      $gfx.DrawEllipse($outerPen, $mx - 12, $my - 12, 24, 24)
      $gfx.DrawEllipse($ringPen, $mx - 12, $my - 12, 24, 24)
      $gfx.DrawLine($ringPen, $mx - 18, $my, $mx - 5, $my); $gfx.DrawLine($ringPen, $mx + 5, $my, $mx + 18, $my)
      $gfx.DrawLine($ringPen, $mx, $my - 18, $mx, $my - 5); $gfx.DrawLine($ringPen, $mx, $my + 5, $mx, $my + 18)
      $gfx.FillEllipse($dotBrush, $mx - 3, $my - 3, 6, 6)
    } finally { Dispose-All @($dotBrush, $ringPen, $outerPen) }
  }
}

function Save-JpegWithQuality([System.Drawing.Image]$img, [string]$dstJpg, [long]$quality) {
  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" } | Select-Object -First 1
  if ($null -ne $codec) {
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $quality)
    $img.Save($dstJpg, $codec, $ep)
  } else {
    $img.Save($dstJpg, [System.Drawing.Imaging.ImageFormat]::Jpeg)
  }
}

function Save-BoundedJpeg([string]$srcPng, [string]$dstJpg, [int]$maxEdge = 1280, [long]$quality = 82, [bool]$annotateGrid = $false, [double]$markerX = -1.0, [double]$markerY = -1.0) {
  $srcImg = $null; $scaled = $null; $gfx = $null
  try {
    $srcImg = [System.Drawing.Image]::FromFile($srcPng)
    $targetImg = $srcImg
    $maxDim = [Math]::Max($srcImg.Width, $srcImg.Height)
    $hasOverlay = $annotateGrid -or ($markerX -ge 0.0 -and $markerY -ge 0.0)
    if (($maxDim -gt $maxEdge -and $maxEdge -gt 0) -or $hasOverlay) {
      $scale = if ($maxDim -gt $maxEdge -and $maxEdge -gt 0) { [double]$maxEdge / [double]$maxDim } else { 1.0 }
      $nw = [Math]::Max(1, [int][Math]::Round($srcImg.Width * $scale))
      $nh = [Math]::Max(1, [int][Math]::Round($srcImg.Height * $scale))
      $scaled = New-Object System.Drawing.Bitmap($nw, $nh)
      $gfx = [System.Drawing.Graphics]::FromImage($scaled)
      $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $gfx.DrawImage($srcImg, 0, 0, $nw, $nh)
      if ($hasOverlay) { Draw-ObserveAnnotations $gfx $nw $nh $annotateGrid $markerX $markerY }
      $targetImg = $scaled
    }
    Save-JpegWithQuality $targetImg $dstJpg $quality
  } finally { Dispose-All @($gfx, $scaled, $srcImg) }
}

function Build-ContactSheetJpeg($items, [string]$dstJpg, [int]$cellWidth = 640, [long]$quality = 82) {
  $valid = @($items | Where-Object { $null -ne $_ -and -not [string]::IsNullOrWhiteSpace([string]$_.path) -and (Test-Path -LiteralPath ([string]$_.path)) })
  if ($valid.Count -eq 0) { return $false }
  $cols = if ($valid.Count -eq 1) { 1 } else { 2 }
  $rows = [int][Math]::Ceiling([double]$valid.Count / [double]$cols)
  $firstImg = $null; $canvas = $null; $gfx = $null; $barBrush = $null; $txtBrush = $null; $borderPen = $null; $font = $null
  try {
    $firstImg = [System.Drawing.Image]::FromFile([string]$valid[0].path)
    $aspect = [double]$firstImg.Height / [double][Math]::Max(1, $firstImg.Width)
    $firstImg.Dispose(); $firstImg = $null
    $cellH = [Math]::Max(160, [Math]::Min(480, [int][Math]::Round($cellWidth * $aspect)))
    $headerH = 26; $pad = 8
    $canvas = New-Object System.Drawing.Bitmap(($cols * $cellWidth + ($cols + 1) * $pad), ($rows * ($cellH + $headerH) + ($rows + 1) * $pad))
    $gfx = [System.Drawing.Graphics]::FromImage($canvas)
    $gfx.Clear([System.Drawing.Color]::FromArgb(20, 22, 28))
    $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $gfx.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $barBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(34, 38, 48))
    $txtBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(240, 244, 248))
    $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(72, 82, 98), 1)
    $font = New-Object System.Drawing.Font("Consolas", 10, [System.Drawing.FontStyle]::Bold)
    for ($idx = 0; $idx -lt $valid.Count; $idx++) {
      $x = $pad + ($idx % $cols) * ($cellWidth + $pad)
      $y = $pad + [int][Math]::Floor($idx / $cols) * ($cellH + $headerH + $pad)
      $gfx.FillRectangle($barBrush, $x, $y, $cellWidth, $headerH)
      $gfx.DrawString([string]$valid[$idx].title, $font, $txtBrush, [float]($x + 6), [float]($y + 5))
      $cellImg = $null
      try {
        $cellImg = [System.Drawing.Image]::FromFile([string]$valid[$idx].path)
        $gfx.DrawImage($cellImg, $x, $y + $headerH, $cellWidth, $cellH)
      } finally { Dispose-All @($cellImg) }
      $gfx.DrawRectangle($borderPen, $x, $y, $cellWidth, $cellH + $headerH)
    }
    Save-JpegWithQuality $canvas $dstJpg $quality
    return (Test-Path -LiteralPath $dstJpg)
  } catch { return $false } finally { Dispose-All @($font, $borderPen, $txtBrush, $barBrush, $gfx, $canvas, $firstImg) }
}

function Get-QuickFrameHash([IntPtr]$hwnd, [string]$outPng = "") {
  $ownTemp = [string]::IsNullOrWhiteSpace($outPng)
  $targetPng = if ($ownTemp) { Join-Path $FramesDir "_probe_input.png" } else { $outPng }
  $qw = 0; $qh = 0; $qUni = $false; $qMethod = "black_fallback"; $qWgc = ""
  try {
    $h = [PaperCupSmoke.Native]::CaptureClientPng($hwnd, $targetPng, [ref]$qw, [ref]$qh, [ref]$qUni, [ref]$qMethod, [ref]$qWgc)
    return @{ hash = [string]$h; uniform = [bool]$qUni }
  } finally {
    if ($ownTemp -and (Test-Path -LiteralPath $targetPng)) { Remove-Item -LiteralPath $targetPng -Force -ErrorAction SilentlyContinue }
  }
}

function Test-InputChangedVisual([string]$prePng, [string]$postPng, [string]$preHash, [string]$postHash) {
  if ((Test-Path -LiteralPath $prePng) -and (Test-Path -LiteralPath $postPng)) {
    try {
      $d = [double][PaperCupSmoke.Native]::CompareBitmapDiffRatio($prePng, $postPng)
      $bd = [double][PaperCupSmoke.Native]::CompareBottomRegionDiffRatio($prePng, $postPng)
      return ($d -ge 0.008 -or $bd -ge 0.008)
    } catch {}
  }
  return (-not [string]::IsNullOrEmpty($preHash) -and $postHash -ne $preHash)
}

function Resolve-ClientPoint([IntPtr]$hwnd, [double]$xNorm, [double]$yNorm) {
  $rc = New-Object PaperCupSmoke.Native+RECT
  [PaperCupSmoke.Native]::GetClientRect($hwnd, [ref]$rc) | Out-Null
  $w = [Math]::Max(1, $rc.Right - $rc.Left); $h = [Math]::Max(1, $rc.Bottom - $rc.Top)
  $xn = [Math]::Max(0.0, [Math]::Min(1.0, $xNorm)); $yn = [Math]::Max(0.0, [Math]::Min(1.0, $yNorm))
  return @{ x = [int][Math]::Round($xn * ($w - 1)); y = [int][Math]::Round($yn * ($h - 1)) }
}

function Make-LParam([int]$x, [int]$y) {
  return [IntPtr]::new(([int64]($y -band 0xFFFF) -shl 16) -bor ([int64]($x -band 0xFFFF)))
}

function Invoke-ProbedInput([IntPtr]$hwnd, [int]$reqId, [bool]$reqFg, [bool]$effectiveStrict, [scriptblock]$bgAction, [scriptblock]$fgAction) {
  $usedMode = "background"; $ignoredBg = $false; $inputEffective = $true
  if ($reqFg -and -not $effectiveStrict) {
    $usedMode = "foreground_forced"
    & $fgAction
  } else {
    $prePng = Join-Path $FramesDir "_probe_pre.png"
    $postPng = Join-Path $FramesDir "_probe_post.png"
    $fgPng = Join-Path $FramesDir "_probe_fg.png"
    try {
      $pre = Get-QuickFrameHash $hwnd $prePng
      & $bgAction
      Start-Sleep -Milliseconds 200
      $post = Get-QuickFrameHash $hwnd $postPng
      if (-not (Test-InputChangedVisual $prePng $postPng $pre.hash $post.hash)) {
        if ($effectiveStrict) {
          $ignoredBg = $true; $inputEffective = $false
        } else {
          $usedMode = "foreground_fallback"
          & $fgAction
          Start-Sleep -Milliseconds 180
          $fgPost = Get-QuickFrameHash $hwnd $fgPng
          $inputEffective = Test-InputChangedVisual $postPng $fgPng $post.hash $fgPost.hash
        }
      }
    } finally {
      foreach ($tp in @($prePng, $postPng, $fgPng)) {
        if (Test-Path -LiteralPath $tp) { Remove-Item -LiteralPath $tp -Force -ErrorAction SilentlyContinue }
      }
    }
  }
  Emit-Json @{ event = "ack"; reqId = $reqId; ok = $true; inputMode = $usedMode; inputIgnoredBackground = $ignoredBg; inputEffective = $inputEffective }
}

try {
  [PaperCupSmoke.Native]::PreventSystemSleep() | Out-Null
  if (-not (Test-Path -LiteralPath $FramesDir)) { New-Item -ItemType Directory -Path $FramesDir -Force | Out-Null }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  if (-not [string]::IsNullOrWhiteSpace($LeProcPath) -and (Test-Path -LiteralPath $LeProcPath)) {
    $psi.FileName = $LeProcPath
    $psi.Arguments = if (-not [string]::IsNullOrWhiteSpace($LeProfileGuid)) { '-runas ' + $LeProfileGuid + ' "' + $ExePath + '"' } else { '-run "' + $ExePath + '"' }
  } else {
    $psi.FileName = $ExePath
  }
  $psi.WorkingDirectory = $WorkDir
  $psi.UseShellExecute = $false
  $proc = [System.Diagnostics.Process]::Start($psi)
  if ($null -eq $proc) { throw "游戏进程启动失败" }
  if ($job -ne [IntPtr]::Zero) { [PaperCupSmoke.Native]::AssignProcessToJobObject($job, $proc.Handle) | Out-Null }
  try { $muteGuard = New-Object PaperCupSmoke.ProcessTreeMuteGuard($job, [uint32]$proc.Id, $script:desiredMuted, 700) } catch { $muteGuard = $null }

  $deadline = [DateTime]::UtcNow.AddSeconds([Math]::Max(5, [Math]::Min(60, $WindowWaitSec)))
  while ([DateTime]::UtcNow -lt $deadline) {
    $win = Resolve-LiveWindow
    if ($null -ne $win -or $script:errorDialogEmitted -or -not (Test-JobProcessAlive)) { break }
    Start-Sleep -Milliseconds 250
  }
  if ($null -eq $script:mainWin) {
    if ($script:errorDialogEmitted) { return }
    $earlyExit = Get-TrackedExitCode
    if ($null -ne $earlyExit) { throw ("游戏进程在主窗口创建前已提前退出 (exitCode=" + $earlyExit + ")") }
    throw "等待游戏主窗口超时或进程已提前退出"
  }
  [PaperCupSmoke.Native]::SendWindowToBackground($script:mainWin.Hwnd, $initialForegroundHwnd)
  Emit-Json @{ event = "ready"; pid = [int]$script:mainWin.Pid; windowTitle = [string]$script:mainWin.Title; width = [int]$script:mainWin.Width; height = [int]$script:mainWin.Height }

  $lastCapPng = Join-Path $FramesDir "_last_cap.png"
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if ([string]::IsNullOrEmpty($trimmed)) { continue }
    $cmdObj = $null
    try { $cmdObj = $trimmed | ConvertFrom-Json } catch { continue }
    $cmd = [string]$cmdObj.cmd
    $reqId = [int]$cmdObj.reqId
    if ($cmd -eq "stop") { Emit-Json @{ event = "ack"; reqId = $reqId; ok = $true }; break }
    if ($cmd -eq "set_mute") {
      $targetMuted = [bool]$cmdObj.muted
      $script:desiredMuted = $targetMuted
      if ($null -ne $muteGuard) { try { $muteGuard.SetMuted($targetMuted) | Out-Null } catch {} }
      elseif ($null -ne $proc) { try { [PaperCupSmoke.Native]::SetJobAudioMute($job, [uint32]$proc.Id, $targetMuted) | Out-Null } catch {} }
      Emit-Json @{ event = "ack"; reqId = $reqId; ok = $true; muted = $targetMuted }
      continue
    }
    if ($cmd -eq "contact_sheet") {
      $sheetOut = Join-Path $FramesDir ("sheet_" + $reqId + ".jpg")
      $built = Build-ContactSheetJpeg $cmdObj.items $sheetOut 640 82
      Emit-Json @{ event = "contact_sheet"; reqId = $reqId; ok = [bool]$built; path = $(if ($built) { $sheetOut } else { "" }) }
      continue
    }
    $win = Resolve-LiveWindow -GraceRetries 10
    if ($null -eq $win) {
      if ($script:errorDialogEmitted) { break }
      $exitCode = Get-TrackedExitCode
      if ($null -eq $exitCode -and -not (Test-JobProcessAlive)) {
        for ($wi = 0; $wi -lt 5; $wi++) {
          Start-Sleep -Milliseconds 50
          $exitCode = Get-TrackedExitCode
          if ($null -ne $exitCode) { break }
        }
      }
      $stillAlive = Test-JobProcessAlive
      $reason = if ($stillAlive -and $null -eq $exitCode) { "游戏主窗口持续不可见（进程仍存活，可能隐藏、最小化或窗口重建超时）" } else { "游戏窗口已关闭或进程退出" }
      Emit-Json @{ event = "exited"; reqId = $reqId; reason = $reason; exitCode = $exitCode; processAlive = [bool]$stillAlive }
      break
    }
    if ($cmd -eq "capture") {
      $fmt = [string]$cmdObj.format
      $alsoJpeg = [bool]$cmdObj.alsoJpeg
      $annotateGrid = [bool]$cmdObj.annotateGrid
      $markerX = if ($null -ne $cmdObj.markerX) { [double]$cmdObj.markerX } else { -1.0 }
      $markerY = if ($null -ne $cmdObj.markerY) { [double]$cmdObj.markerY } else { -1.0 }
      $pngPath = Join-Path $FramesDir ("cap_" + $reqId + ".png")
      $jpgPath = Join-Path $FramesDir ("cap_" + $reqId + ".jpg")
      $outPath = if ($fmt -eq "jpeg") { $jpgPath } else { $pngPath }
      $cw = 0; $ch = 0; $cUni = $false; $cMethod = "black_fallback"; $cWgc = ""
      $hash = [PaperCupSmoke.Native]::CaptureClientPng($win.Hwnd, $pngPath, [ref]$cw, [ref]$ch, [ref]$cUni, [ref]$cMethod, [ref]$cWgc)
      $diffRatio = -1.0; $bottomDiffRatio = -1.0; $meanLuma = -1.0
      if (Test-Path -LiteralPath $pngPath) {
        $meanLuma = Get-FrameLuma $pngPath
        if (Test-Path -LiteralPath $lastCapPng) {
          try {
            $diffRatio = [double][PaperCupSmoke.Native]::CompareBitmapDiffRatio($lastCapPng, $pngPath)
            $bottomDiffRatio = [double][PaperCupSmoke.Native]::CompareBottomRegionDiffRatio($lastCapPng, $pngPath)
          } catch { $diffRatio = -1.0; $bottomDiffRatio = -1.0 }
        }
        Copy-Item -LiteralPath $pngPath -Destination $lastCapPng -Force -ErrorAction SilentlyContinue
      }
      $emittedJpegPath = ""
      if ($fmt -eq "jpeg" -and (Test-Path -LiteralPath $pngPath)) {
        try { Save-BoundedJpeg $pngPath $outPath 1280 82 $false -1.0 -1.0 }
        finally { Remove-Item -LiteralPath $pngPath -Force -ErrorAction SilentlyContinue }
      } elseif ($alsoJpeg -and (Test-Path -LiteralPath $pngPath)) {
        try {
          Save-BoundedJpeg $pngPath $jpgPath 1280 82 $annotateGrid $markerX $markerY
          if (Test-Path -LiteralPath $jpgPath) { $emittedJpegPath = $jpgPath }
        } catch { $emittedJpegPath = "" }
      }
      Emit-Json @{
        event = "frame"; reqId = $reqId; path = $outPath; jpegPath = $emittedJpegPath
        format = $(if ($fmt -eq "jpeg") { "jpeg" } else { "png" })
        width = $cw; height = $ch; uniform = $cUni; captureMethod = $cMethod; hash = $hash
        diffRatio = $diffRatio; bottomDiffRatio = $bottomDiffRatio; meanLuma = $meanLuma
        gridAnnotated = ($alsoJpeg -and $annotateGrid); windowTitle = [string]$win.Title
      }
    } elseif ($cmd -eq "click") {
      $cpt = Resolve-ClientPoint $win.Hwnd ([double]$cmdObj.xNorm) ([double]$cmdObj.yNorm)
      $px = $cpt.x; $py = $cpt.y
      $isRight = ([string]$cmdObj.button -eq "right")
      $effectiveStrict = if ($null -ne $cmdObj.strictSilent) { [bool]$cmdObj.strictSilent } else { ($StrictSilent -eq 1) }
      Invoke-ProbedInput $win.Hwnd $reqId ([bool]$cmdObj.foreground) $effectiveStrict {
        if ($isRight) { [PaperCupSmoke.Native]::PostRightClick($win.Hwnd, $px, $py) } else { [PaperCupSmoke.Native]::PostClick($win.Hwnd, $px, $py) }
      } {
        if ($isRight) { [PaperCupSmoke.Native]::SendForegroundRightClick($win.Hwnd, $px, $py) } else { [PaperCupSmoke.Native]::ForegroundClick($win.Hwnd, $px, $py) }
      }
    } elseif ($cmd -eq "key") {
      $vk = [int]$cmdObj.vk
      $effectiveStrict = if ($null -ne $cmdObj.strictSilent) { [bool]$cmdObj.strictSilent } else { ($StrictSilent -eq 1) }
      Invoke-ProbedInput $win.Hwnd $reqId ([bool]$cmdObj.foreground) $effectiveStrict {
        [PaperCupSmoke.Native]::PostKey($win.Hwnd, [uint32]$vk)
      } {
        [PaperCupSmoke.Native]::ForegroundKey($win.Hwnd, [uint16]$vk)
      }
    } elseif ($cmd -eq "move") {
      $cpt = Resolve-ClientPoint $win.Hwnd ([double]$cmdObj.xNorm) ([double]$cmdObj.yNorm)
      [PaperCupSmoke.Native]::PostMessageW($win.Hwnd, [uint32]0x0200, [IntPtr]::Zero, (Make-LParam $cpt.x $cpt.y)) | Out-Null
      Emit-Json @{ event = "ack"; reqId = $reqId; ok = $true; inputMode = "background"; inputIgnoredBackground = $false; inputEffective = $true }
    } elseif ($cmd -eq "wheel") {
      $xn = if ($null -ne $cmdObj.xNorm) { [double]$cmdObj.xNorm } else { 0.5 }
      $yn = if ($null -ne $cmdObj.yNorm) { [double]$cmdObj.yNorm } else { 0.5 }
      $cpt = Resolve-ClientPoint $win.Hwnd $xn $yn
      $pt = New-Object PaperCupSmoke.Native+POINT
      $pt.X = $cpt.x; $pt.Y = $cpt.y
      [PaperCupSmoke.Native]::ClientToScreen($win.Hwnd, [ref]$pt) | Out-Null
      $rawDelta = [int]$cmdObj.delta
      if ($rawDelta -eq 0) { $rawDelta = -1 }
      $wheelTicks = [Math]::Max(-1200, [Math]::Min(1200, $rawDelta * 120))
      [PaperCupSmoke.Native]::PostMessageW($win.Hwnd, [uint32]0x020A, [IntPtr]::new(([int64]($wheelTicks -band 0xFFFF) -shl 16)), (Make-LParam $pt.X $pt.Y)) | Out-Null
      Emit-Json @{ event = "ack"; reqId = $reqId; ok = $true; inputMode = "background"; inputIgnoredBackground = $false; inputEffective = $true }
    } else {
      Emit-Json @{ event = "ack"; reqId = $reqId; ok = $false; error = "unknown cmd" }
    }
  }
} catch {
  Emit-Json @{ event = "error"; message = $_.Exception.Message }
} finally {
  if ($null -ne $muteGuard) { try { $muteGuard.Dispose() } catch {}; $muteGuard = $null }
  try { [PaperCupSmoke.Native]::RestoreSystemSleep() | Out-Null } catch {}
  if ($script:mainProcHandle -ne [IntPtr]::Zero) { try { [PaperCupSmoke.Native]::CloseHandle($script:mainProcHandle) | Out-Null } catch {} }
  if ($job -ne [IntPtr]::Zero) {
    try { [PaperCupSmoke.Native]::TerminateJobObject($job, 0) | Out-Null } catch {}
    try { [PaperCupSmoke.Native]::CloseHandle($job) | Out-Null } catch {}
  }
  if ($null -ne $proc) {
    try { if (-not $proc.HasExited) { $proc.Kill() } } catch {}
    try { $proc.Dispose() } catch {}
  }
}`;

export function buildWin32LiveSmokeDriverScript(): string {
  return `${LIVE_SMOKE_DRIVER_PS1_HEADER}${extractWin32SmokeNativeCSharp()}${LIVE_SMOKE_DRIVER_PS1_FOOTER}`;
}

function toFiniteNonNeg(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : null;
}

function createWin32LiveSmokeDriver(params: LiveSmokeDriverLaunchParams): LiveSmokeDriverHandle {
  if (process.platform !== 'win32') {
    throw new SmokeError('实时冒烟游戏窗口目前仅支持 Windows 环境。');
  }

  fs.mkdirSync(params.framesDir, { recursive: true });
  const scriptPath = path.join(params.framesDir, '_live_smoke_driver.ps1');
  fs.writeFileSync(scriptPath, '\uFEFF' + buildWin32LiveSmokeDriverScript(), 'utf8');

  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
    '-ExePath', params.exePath,
    '-WorkDir', params.workDir,
    '-FramesDir', params.framesDir,
    '-WindowWaitSec', String(params.windowWaitSec ?? 25),
    '-StrictSilent', params.strictSilent ? '1' : '0',
    '-MuteAudio', params.muteAudio === false ? '0' : '1',
    ...(params.leProcPath ? ['-LeProcPath', params.leProcPath] : []),
    ...(params.leProfileGuid ? ['-LeProfileGuid', params.leProfileGuid] : []),
  ];

  const child: ChildProcess = spawn('powershell.exe', args, {
    cwd: params.workDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let reqSeq = 0;
  let closed = false;
  let stderrTail = '';
  const exitListeners = new Set<(info: LiveSmokeDriverExitInfo) => void>();
  const pending = new Map<number, { resolve: (payload: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();

  let resolveReady!: (info: LiveSmokeDriverReadyInfo) => void;
  let rejectReady!: (err: Error) => void;
  let readySettled = false;

  const ready = new Promise<LiveSmokeDriverReadyInfo>((res, rej) => {
    resolveReady = (info) => { if (readySettled) return; readySettled = true; clearTimeout(readyTimer); res(info); };
    rejectReady = (err) => { if (readySettled) return; readySettled = true; clearTimeout(readyTimer); rej(err); };
  });

  const readyTimer = setTimeout(() => {
    rejectReady(new SmokeError('启动实时冒烟游戏窗口超时，未检测到可见游戏窗口。'));
    try { child.kill(); } catch { /* ignore */ }
  }, DRIVER_READY_TIMEOUT_MS);

  const notifyExit = (info: LiveSmokeDriverExitInfo) => {
    if (closed) return;
    closed = true;
    const err = new SmokeError(info.error || info.reason || '游戏窗口已退出');
    if (!readySettled) rejectReady(err);
    for (const [id, p] of pending.entries()) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(err);
    }
    for (const fn of exitListeners) {
      try { fn(info); } catch { /* ignore listener errors */ }
    }
  };

  child.stderr?.on('data', (chunk: Buffer) => { stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1200); });

  if (child.stdout) {
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let msg: any;
      try { msg = JSON.parse(trimmed); } catch { return; }
      if (msg.event === 'ready') {
        resolveReady({
          pid: typeof msg.pid === 'number' && msg.pid > 0 ? msg.pid : null,
          windowTitle: typeof msg.windowTitle === 'string' && msg.windowTitle.trim() ? msg.windowTitle.trim() : null,
          width: typeof msg.width === 'number' && msg.width > 0 ? msg.width : 800,
          height: typeof msg.height === 'number' && msg.height > 0 ? msg.height : 600,
        });
        return;
      }
      if (msg.event === 'error') {
        notifyExit({ error: String(msg.message || stderrTail || '实时冒烟驱动异常') });
        return;
      }
      if (msg.event === 'error_dialog') {
        const title = String(msg.title || '错误弹窗');
        const text = String(msg.text || '').trim();
        notifyExit({ error: `游戏弹出错误窗口（${title}）${text ? `：${text}` : ''}`, errorDialog: { title, text } });
        return;
      }
      if (msg.event === 'exited') {
        notifyExit({
          reason: String(msg.reason || '游戏窗口已关闭'),
          exitCode: typeof msg.exitCode === 'number' && Number.isFinite(msg.exitCode) ? msg.exitCode : null,
          ...(typeof msg.processAlive === 'boolean' ? { processAlive: msg.processAlive } : {}),
        });
        return;
      }
      const reqId = typeof msg.reqId === 'number' ? msg.reqId : -1;
      const entry = pending.get(reqId);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(reqId);
        entry.resolve(msg);
      }
    });
  }

  child.on('error', (err) => notifyExit({ error: `启动 Win32 实时驱动失败：${err.message}` }));
  child.on('close', (code) => {
    notifyExit(
      code && code !== 0 && !closed
        ? { error: stderrTail.trim() || `实时冒烟驱动异常退出 (exit ${code})` }
        : { reason: '游戏进程已退出' }
    );
  });

  const sendCommand = (payload: Record<string, unknown>): Promise<any> => {
    if (closed || !child.stdin || child.stdin.destroyed) {
      return Promise.reject(new SmokeError('实时冒烟窗口尚未运行或已关闭。'));
    }
    const reqId = ++reqSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new SmokeError('与实时游戏窗口通信超时。'));
      }, DRIVER_CMD_TIMEOUT_MS);
      pending.set(reqId, { resolve, reject, timer });
      try {
        child.stdin!.write(`${JSON.stringify({ ...payload, reqId })}\n`, 'utf8');
      } catch (err: any) {
        clearTimeout(timer);
        pending.delete(reqId);
        reject(new SmokeError(`向实时游戏窗口发送指令失败：${err?.message || err}`));
      }
    });
  };

  const readAndUnlinkTempFile = (filePath: string): Buffer => {
    try { return fs.readFileSync(filePath); }
    finally { try { fs.unlinkSync(filePath); } catch { /* best-effort temp cleanup */ } }
  };

  return {
    ready,
    async capture(format, captureOpts) {
      const msg = await sendCommand({
        cmd: 'capture',
        format,
        ...(captureOpts?.alsoJpeg ? { alsoJpeg: true } : {}),
        ...(captureOpts?.annotateGrid ? { annotateGrid: true } : {}),
        ...(typeof captureOpts?.markerX === 'number' && Number.isFinite(captureOpts.markerX) ? { markerX: captureOpts.markerX } : {}),
        ...(typeof captureOpts?.markerY === 'number' && Number.isFinite(captureOpts.markerY) ? { markerY: captureOpts.markerY } : {}),
      });
      const filePath = typeof msg?.path === 'string' ? msg.path : '';
      if (!filePath || !fs.existsSync(filePath)) throw new SmokeError('实时游戏窗口抓帧失败，未生成图像文件。');
      const buffer = readAndUnlinkTempFile(filePath);
      const jpegPath = typeof msg?.jpegPath === 'string' ? msg.jpegPath.trim() : '';
      const jpegBuffer = jpegPath && fs.existsSync(jpegPath) ? readAndUnlinkTempFile(jpegPath) : undefined;
      return {
        buffer,
        ...(jpegBuffer ? { jpegBuffer } : {}),
        mimeType: msg.format === 'jpeg' ? 'image/jpeg' : 'image/png',
        width: typeof msg.width === 'number' && msg.width > 0 ? msg.width : 800,
        height: typeof msg.height === 'number' && msg.height > 0 ? msg.height : 600,
        captureMethod: typeof msg.captureMethod === 'string' ? msg.captureMethod : 'unknown',
        uniform: Boolean(msg.uniform),
        hash: typeof msg.hash === 'string' ? msg.hash : '',
        diffRatio: toFiniteNonNeg(msg?.diffRatio),
        bottomDiffRatio: toFiniteNonNeg(msg?.bottomDiffRatio),
        meanLuma: toFiniteNonNeg(msg?.meanLuma),
        gridAnnotated: Boolean(msg.gridAnnotated),
        windowTitle: typeof msg.windowTitle === 'string' && msg.windowTitle.trim() ? msg.windowTitle.trim() : null,
      };
    },
    async sendInput(action) {
      let payload: Record<string, unknown>;
      let errLabel: string;
      if (action.type === 'click') {
        payload = {
          cmd: 'click', xNorm: action.xNorm, yNorm: action.yNorm,
          button: action.button === 'right' ? 'right' : 'left',
          foreground: Boolean(action.foreground),
          ...(typeof action.strictSilent === 'boolean' ? { strictSilent: action.strictSilent } : {}),
        };
        errLabel = '发送鼠标点击失败';
      } else if (action.type === 'move') {
        payload = { cmd: 'move', xNorm: action.xNorm, yNorm: action.yNorm };
        errLabel = '发送鼠标移动失败';
      } else if (action.type === 'wheel') {
        payload = {
          cmd: 'wheel', delta: action.delta,
          ...(typeof action.xNorm === 'number' ? { xNorm: action.xNorm } : {}),
          ...(typeof action.yNorm === 'number' ? { yNorm: action.yNorm } : {}),
        };
        errLabel = '发送滚轮滚动失败';
      } else {
        payload = {
          cmd: 'key', vk: LIVE_SMOKE_KEY_VK_MAP[action.key],
          foreground: Boolean(action.foreground),
          ...(typeof action.strictSilent === 'boolean' ? { strictSilent: action.strictSilent } : {}),
        };
        errLabel = '发送键盘按键失败';
      }
      const res = await sendCommand(payload);
      if (res?.ok === false) throw new SmokeError(String(res.error || errLabel));
      const mode: LiveSmokeInputMode =
        res?.inputMode === 'foreground_forced' || res?.inputMode === 'foreground_fallback' ? res.inputMode : 'background';
      return {
        inputMode: mode,
        inputIgnoredBackground: Boolean(res?.inputIgnoredBackground),
        ...(typeof res?.inputEffective === 'boolean' ? { inputEffective: res.inputEffective } : {}),
      };
    },
    async buildContactSheet(items) {
      if (!items.length) return null;
      try {
        const res = await sendCommand({ cmd: 'contact_sheet', items: items.map((it) => ({ path: it.path, title: it.title })) });
        const outPath = typeof res?.path === 'string' ? res.path.trim() : '';
        return res?.ok && outPath && fs.existsSync(outPath) ? readAndUnlinkTempFile(outPath) : null;
      } catch {
        return null;
      }
    },
    async setMuted(muted: boolean) {
      const targetMuted = Boolean(muted);
      const res = await sendCommand({ cmd: 'set_mute', muted: targetMuted });
      if (res?.ok === false) throw new SmokeError(String(res.error || '切换游戏窗口静音状态失败'));
      return { ok: true, muted: typeof res?.muted === 'boolean' ? res.muted : targetMuted };
    },
    async stop() {
      if (!closed) {
        try {
          await Promise.race([sendCommand({ cmd: 'stop' }).catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
        } catch { /* ignore */ }
      }
      try { if (!child.killed) child.kill(); } catch { /* ignore */ }
      notifyExit({ reason: '已手动停止游戏窗口' });
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => { exitListeners.delete(listener); };
    },
  };
}

const BOOT_FORBIDDEN_COMMIT_LABELS = new Set<string>([
  'dialogue', 'dialogue_start', 'dialogue_mid', 'dialogue_end', 'choice', 'backlog',
]);
const VALID_COMMIT_FRAME_LABELS = new Set<SmokeCapturedFrame['label']>([
  'title', 'config', 'dialogue_start', 'dialogue_mid', 'dialogue_end', 'error',
]);

function extractFrameTelemetry(frame: LiveSmokeFrame, defaultChanged?: boolean) {
  return {
    seq: frame.seq,
    changed: defaultChanged ?? Boolean(frame.changed),
    settled: Boolean(frame.settled ?? true),
    diffRatio: frame.diffRatio ?? null,
    bottomDiffRatio: frame.bottomDiffRatio ?? null,
    screenHint: frame.screenHint ?? classifyLiveSmokeScreenHint(frame.uniform, frame.meanLuma),
    ...(frame.savedPath ? { savedPath: frame.savedPath } : {}),
  };
}

function createBaseLiveSmokeState(overrides: Partial<LiveSmokeState> = {}): LiveSmokeState {
  return {
    sessionId: null,
    status: 'idle',
    mode: null,
    smokeMode: null,
    exeRel: null,
    windowTitle: null,
    pid: null,
    width: 0,
    height: 0,
    captureMethod: null,
    frameSeq: 0,
    lastFrameAt: null,
    startedAt: null,
    error: null,
    viewerCount: 0,
    pausedStream: true,
    muted: true,
    patchManifestPath: null,
    patchManifestSha256: null,
    sceneJumpOverlay: null,
    sceneJumpOverlayHandled: false,
    isPreTranslateProbe: false,
    stickyForeground: false,
    lastInputMode: null,
    inputIgnoredBackground: false,
    exitCode: null,
    errorDialog: null,
    reportCommitted: false,
    preservedSandboxDir: null,
    scriptOverlayMode: null,
    sceneJumpOverlayWarning: null,
    bootInteractionSteps: 0,
    ...overrides,
  };
}

function buildProbeInfoFromRows(params: {
  workspace: string;
  engine: string;
  builtRows: ReadonlyArray<AdapterCorpusRow & { target: string }>;
  targetEncoding: string;
  probePatchDir: string;
}): PreTranslateSmokeProbeInfo {
  const first = params.builtRows[0];
  return {
    engine: params.engine,
    track: first.track === 'ui' ? 'ui' : 'scenario',
    id: first.id,
    file: first.file,
    line: first.line,
    source: first.source,
    target: first.target,
    targetEncoding: params.targetEncoding,
    savedProbeDir: displayRel(params.probePatchDir, params.workspace),
    ...(params.builtRows.length > 1
      ? {
          additionalProbes: params.builtRows.slice(1).map(({ id, file, line, source, target }) => ({
            id, file, line, source, target,
          })),
        }
      : {}),
  };
}

export class LiveSmokeController {
  private readonly workspace: string;
  private readonly homeDir: string | null;
  private readonly streamIntervalMs: number;
  private readonly idleTtlMs: number;
  private readonly driverFactory: LiveSmokeDriverFactory;
  private readonly onStateChange?: (state: LiveSmokeState) => void;

  private driver: LiveSmokeDriverHandle | null = null;
  private driverUnsubExit: (() => void) | null = null;
  private sandboxCleanup: (() => void) | null = null;
  private probeCleanup: (() => void) | null = null;
  private sandboxDir: string | null = null;
  private probeDir: string | null = null;
  private latestFrame: LiveSmokeFrame | null = null;
  private startPromise: Promise<LiveSmokeState> | null = null;
  private commandQueue: Promise<unknown> = Promise.resolve();

  private activeSessionMode: LiveSmokeResolvedMode | null = null;
  private activeSmokeMode: LiveSmokeTrackMode | null = null;
  private activeManifestPath: string | null = null;
  private activeManifestSha256: string | null = null;
  private activeEngine: string | null = null;
  private activeExeRel: string | null = null;
  private activeExeArch: 'x86' | 'x64' | 'unknown' = 'unknown';
  private activeSceneJumpOverlay: string | null = null;
  private activeSceneJumpFiles: SmokeOverlayFileEntry[] | null = null;
  private activeSceneJumpOverlayHandled = false;
  private activeSceneJumpOverlayConsumed: string[] = [];
  private activeScriptOverlayMode: ScriptOverlayMode = 'loose_files';
  private activeIsPreTranslateProbe = false;
  private activeProbeInfo: PreTranslateSmokeProbeInfo | null = null;
  private defaultAnnotateGrid = true;
  private stickyForeground = false;
  private sessionStartedAtMs = 0;
  private sessionUiManifestMtimeMs = 0;
  private sessionInputCount = 0;
  private bootInteractionSteps = 0;
  private sessionLastInputMode: LiveSmokeInputMode | null = null;
  private sessionInputIgnoredBackground = false;
  private sessionExitCode: number | null = null;
  private sessionErrorDialog: LiveSmokeErrorDialogInfo | null = null;
  private sessionUsedLocaleEmulator = false;
  private readonly distinctFrameHashes = new Set<string>();
  private readonly capturedFrames = new Map<number, LiveCapturedFrameLedgerEntry>();

  private readonly viewers = new Set<(frame: LiveSmokeFrame) => void>();
  private streamTimer: NodeJS.Timeout | null = null;
  private streamInFlight = false;
  private idleTimer: NodeJS.Timeout | null = null;

  private state: LiveSmokeState = createBaseLiveSmokeState();

  constructor(options: LiveSmokeControllerOptions) {
    this.workspace = realpathSafe(options.workspace);
    this.homeDir = options.homeDir ?? null;
    this.streamIntervalMs = Math.max(80, Math.min(2000, Math.floor(options.streamIntervalMs ?? DEFAULT_STREAM_INTERVAL_MS)));
    this.idleTtlMs = Math.max(5_000, Math.floor(options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS));
    this.driverFactory = options.driverFactory ?? createWin32LiveSmokeDriver;
    this.onStateChange = options.onStateChange;
    this.state.muted = this.resolveDefaultMuted();
  }

  private resolveDefaultMuted(): boolean {
    try {
      return getSmokeConfigState(this.workspace, this.homeDir).effective.muteAudio;
    } catch {
      return true;
    }
  }

  getState(): LiveSmokeState {
    return { ...this.state };
  }

  getLatestFrame(): LiveSmokeFrame | null {
    return this.latestFrame;
  }

  getCapturedLedger(): LiveSmokeLedgerSummaryEntry[] {
    return Array.from(this.capturedFrames.values())
      .sort((a, b) => a.seq - b.seq)
      .map((e) => ({
        seq: e.seq,
        capturedAt: e.capturedAt,
        uniform: e.uniform,
        screenHint: e.screenHint,
        diffRatio: e.diffRatio,
        bottomDiffRatio: e.bottomDiffRatio,
        savedPath: e.relPath,
      }));
  }

  private emitState(): void {
    this.state.viewerCount = this.viewers.size;
    this.state.pausedStream = this.state.status !== 'running' || this.viewers.size === 0;
    this.onStateChange?.(this.getState());
  }

  private touchIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.state.status !== 'running' && this.state.status !== 'starting') {
      return;
    }
    this.idleTimer = setTimeout(() => {
      void this.stop('实时冒烟窗口长时间无操作，已自动关闭并释放沙箱。');
    }, this.idleTtlMs);
    this.idleTimer.unref?.();
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.commandQueue.then(task, task);
    this.commandQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private syncStreamLoop(): void {
    const shouldStream = this.state.status === 'running' && this.viewers.size > 0 && this.driver !== null;
    if (!shouldStream) {
      if (this.streamTimer) {
        clearInterval(this.streamTimer);
        this.streamTimer = null;
      }
      this.emitState();
      return;
    }
    if (this.streamTimer) {
      this.emitState();
      return;
    }
    const tick = () => {
      if (this.streamInFlight || this.viewers.size === 0 || this.state.status !== 'running' || !this.driver) {
        return;
      }
      this.streamInFlight = true;
      void this.captureFrame({ format: 'jpeg', saveToDisk: false })
        .catch(() => {
          // Exit/error events are surfaced via driver exit handler
        })
        .finally(() => {
          this.streamInFlight = false;
        });
    };
    tick();
    this.streamTimer = setInterval(tick, this.streamIntervalMs);
    this.streamTimer.unref?.();
    this.emitState();
  }

  private cleanupSandbox(): void {
    const fn = this.sandboxCleanup;
    const prevSandboxDir = this.sandboxDir;
    const probeFn = this.probeCleanup;
    this.sandboxCleanup = null;
    this.sandboxDir = null;
    this.probeCleanup = null;
    this.probeDir = null;
    if (fn) {
      try { fn(); } catch { /* best-effort cleanup */ }
    }
    if (prevSandboxDir && !isSymlinkPath(prevSandboxDir) && fs.existsSync(prevSandboxDir)) {
      try {
        fs.rmSync(prevSandboxDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
      } catch {
        // Windows may hold the game executable handle briefly after job termination; retry once asynchronously.
        const timer = setTimeout(() => safeRmDir(prevSandboxDir, 3), 400);
        timer.unref?.();
      }
    }
    if (probeFn) {
      try { probeFn(); } catch { /* best-effort cleanup */ }
    }
  }

  private preserveSandboxForForensics(info: {
    reason?: string | null;
    exitCode?: number | null;
    errorDialog?: LiveSmokeErrorDialogInfo | null;
  }): string | null {
    const dir = this.sandboxDir;
    if (!dir) {
      return this.state.preservedSandboxDir ?? null;
    }
    const pDir = this.probeDir;
    // Detach cleanup handles so subsequent stop()/cleanupSandbox() will not destroy preserved forensics.
    this.sandboxCleanup = null;
    this.sandboxDir = null;
    this.probeCleanup = null;
    this.probeDir = null;

    const preservedRel = markSandboxPreserved(this.workspace, dir, {
      probeDir: pDir,
      patchManifestPath: this.activeManifestPath,
      reason: info.reason,
      exitCode: info.exitCode,
      errorDialog: info.errorDialog,
    });
    prunePreservedSandboxes(this.workspace, { maxKeep: MAX_PRESERVED_CRASH_SANDBOXES });
    return preservedRel;
  }

  private reapStaleSandboxes(): void {
    reapStaleSmokeSandboxes(this.workspace, {
      activeSandboxDir: this.sandboxDir,
      activeProbeDir: this.probeDir,
      maxPreserved: MAX_PRESERVED_CRASH_SANDBOXES,
    });
  }

  private clearTimers(): void {
    if (this.streamTimer) {
      clearInterval(this.streamTimer);
      this.streamTimer = null;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private assertRunningDriver(errorMessage = '实时冒烟窗口未运行，请先启动游戏窗口。'): LiveSmokeDriverHandle {
    if (!this.driver || this.state.status !== 'running') throw new SmokeError(errorMessage);
    return this.driver;
  }

  private async withTempLiveProbeDir<T>(
    prefix: string,
    fn: (dirs: { probeRoot: string; probePatchDir: string; cleanup: () => void }) => Promise<T>
  ): Promise<T> {
    const wsPaths = resolveWorkspacePaths(this.workspace);
    const probeRoot = path.join(wsPaths.smokeTmpDir, `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
    const probePatchDir = path.join(probeRoot, 'patch');
    fs.mkdirSync(probePatchDir, { recursive: true });
    const cleanup = () => safeRmDir(probeRoot);
    try {
      return await fn({ probeRoot, probePatchDir, cleanup });
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  private readWorkspaceCorpusRows(): AdapterCorpusRow[] {
    const wsPaths = resolveWorkspacePaths(this.workspace);
    const out: AdapterCorpusRow[] = [];
    for (const track of ['scenario', 'ui'] as const) {
      for (const row of readJsonlObjectsSafe<AdapterCorpusRow>(wsPaths.buildTrackFile(track))) {
        if (typeof row.id === 'string' && typeof row.source === 'string') {
          out.push({ ...row, track: row.track === 'ui' ? 'ui' : track });
        }
      }
    }
    return out;
  }

  private selectLiveProbeRows(
    corpusRows: AdapterCorpusRow[],
    options: LiveSmokeStartOptions,
    controlPattern: string | null | undefined
  ): { rows: Array<AdapterCorpusRow & { target: string; ok: true }>; autoGenerated: boolean } {
    const byId = new Map<string, AdapterCorpusRow>();
    for (const r of corpusRows) byId.set(r.id, r);
    const out: Array<AdapterCorpusRow & { target: string; ok: true }> = [];
    const seen = new Set<string>();
    let autoGenerated = false;
    if (Array.isArray(options.probeRows) && options.probeRows.length > 0) {
      for (const item of options.probeRows) {
        const id = typeof item?.id === 'string' ? item.id.trim() : '';
        const rawTarget = typeof item?.target === 'string' ? item.target : '';
        if (!id || !rawTarget.trim() || seen.has(id)) continue;
        const orig = byId.get(id);
        if (!orig) continue;
        seen.add(id);
        out.push({
          ...orig,
          target: ensureProbeTargetControlParity(orig.source, rawTarget, controlPattern),
          ok: true,
        });
      }
    }
    if (out.length === 0) {
      autoGenerated = true;
      const targetCount = Math.max(1, Math.min(20, Math.floor(options.probeCount ?? 6)));
      const fileFilter = (options.probeFile ?? '').trim().replace(/\\/g, '/').toLowerCase();
      let pool = corpusRows;
      if (fileFilter) {
        const matched = corpusRows.filter((r) => {
          const rf = String(r.file ?? '').replace(/\\/g, '/').toLowerCase();
          return rf === fileFilter || rf.endsWith(`/${fileFilter}`) || rf.includes(fileFilter);
        });
        if (matched.length > 0) pool = matched;
      }
      const selected: AdapterCorpusRow[] = [];
      const addRow = (row: AdapterCorpusRow | undefined) => {
        if (!row || seen.has(row.id) || !row.source.trim()) return;
        seen.add(row.id);
        selected.push(row);
      };
      const scenarioPool = pool.filter((r) => r.track === 'scenario' && r.kind !== 'name');
      for (const r of pickRepresentativeProbeRows(pool, Math.min(3, targetCount), controlPattern)) addRow(r);
      for (const r of scenarioPool) {
        if (selected.length >= targetCount) break;
        addRow(r);
      }
      for (const r of pool) {
        if (selected.length >= targetCount) break;
        addRow(r);
      }
      selected.forEach((row, idx) => {
        out.push({
          ...row,
          target: buildDeterministicProbeTarget(row.source, idx, controlPattern),
          ok: true,
        });
      });
    }
    return { rows: out, autoGenerated };
  }

  private async prepareV2AdapterPreTranslateProbe(
    options: LiveSmokeStartOptions,
    preResolvedAdapter?: ResolvedGameAdapter
  ): Promise<{
    manifestPath: string;
    engine: string;
    gameDirRel?: string;
    probeDir?: string;
    probeInfo: PreTranslateSmokeProbeInfo;
    cleanup: () => void;
  } | null> {
    const adapter =
      preResolvedAdapter ??
      resolveWorkspaceProvider(this.workspace, {
        adapterName: options.adapterName?.trim() || undefined,
        homeDir: this.homeDir,
      })?.match.resolvedAdapter;
    if (!adapter || adapter.kind !== 'v2') {
      return null;
    }

    const wsPaths = resolveWorkspacePaths(this.workspace);
    const rawSceneJump = options.sceneJumpOverlay?.trim() || '';
    const validatedSceneJump = rawSceneJump
      ? validateSceneJumpOverlayDir(this.workspace, rawSceneJump)
      : null;
    const hasCustomProbeRequest = Boolean(
      (Array.isArray(options.probeRows) && options.probeRows.length > 0) ||
        options.probeFile?.trim() ||
        (typeof options.probeCount === 'number' && options.probeCount > 0)
    );

    interface AdapterVerifyFileRecord {
      adapterName?: string;
      adapterFilesDigest?: string;
      gameDirRel?: string;
      savedProbePatchDir?: string;
      probes?: Array<{ id?: string; file?: string; line?: number; source?: string; expectedTarget?: string }>;
    }
    const rawVerify = readJsonSafe<AdapterVerifyFileRecord>(wsPaths.adapterVerifyFile);
    const verifyData = rawVerify && typeof rawVerify === 'object' && !Array.isArray(rawVerify) ? rawVerify : null;

    const verifyAdapterMatches = Boolean(
      verifyData && String(verifyData.adapterName ?? '').trim().toLowerCase() === adapter.name.toLowerCase()
    );
    const persistedGameDirRel =
      verifyAdapterMatches && typeof verifyData?.gameDirRel === 'string' && verifyData.gameDirRel.trim()
        ? verifyData.gameDirRel.trim()
        : undefined;
    const effectiveGameDir = options.gameDir?.trim() || persistedGameDirRel;

    // Fast path: reuse Oracle 1's saved probe patch when no custom probe rows/file or
    // smoke-only sceneJumpOverlay are requested and neither fonts nor UI assets changed.
    if (!hasCustomProbeRequest && !validatedSceneJump && verifyData) {
      try {
        const savedDir = typeof verifyData.savedProbePatchDir === 'string' ? verifyData.savedProbePatchDir.trim() : '';
        const adapterMatches = !options.adapterName?.trim() || verifyAdapterMatches;
        const gameDirMatches =
          !options.gameDir?.trim() ||
          String(verifyData.gameDirRel ?? '').trim().replace(/\\/g, '/').toLowerCase() ===
            options.gameDir.trim().replace(/\\/g, '/').toLowerCase();
        const adapterDigestFresh =
          !verifyData.adapterFilesDigest ||
          !adapter.directory ||
          verifyData.adapterFilesDigest.trim() === computeAdapterDirectoryFilesDigest(adapter.directory);
        if (savedDir && adapterMatches && gameDirMatches && adapterDigestFresh) {
          const savedDirAbs = path.resolve(this.workspace, savedDir);
          const savedManifest = path.resolve(savedDirAbs, 'patch_manifest.json');
          if (
            insideWorkspace(this.workspace, savedDirAbs) &&
            safeIsDir(savedDirAbs) &&
            safeIsFile(savedManifest) &&
            insideWorkspace(this.workspace, savedManifest)
          ) {
            const manifestMtime = fs.statSync(savedManifest).mtimeMs;
            const isNewer = (p: string) => safeIsFile(p) && fs.statSync(p).mtimeMs > manifestMtime;
            if (
              !isNewer(path.join(wsPaths.vnDir, 'fonts', 'manifest.json')) &&
              !isNewer(path.join(wsPaths.vnDir, 'ui-localize', 'manifest.json'))
            ) {
              const probes = Array.isArray(verifyData.probes) ? verifyData.probes : [];
              const first = probes[0];
              const probeInfo: PreTranslateSmokeProbeInfo = {
                engine: adapter.engine,
                track: 'scenario',
                id: first?.id ?? `${adapter.name}::probe`,
                file: first?.file ?? '',
                line: typeof first?.line === 'number' ? first.line : 1,
                source: first?.source ?? '',
                target: first?.expectedTarget ?? '【PCUP】中文探针一：变长写回与重提取一致性校验测试',
                targetEncoding: 'utf-8',
                savedProbeDir: savedDir,
                ...(probes.length > 1
                  ? {
                      additionalProbes: probes.slice(1).map((p) => ({
                        id: p.id ?? '',
                        file: p.file ?? '',
                        line: typeof p.line === 'number' ? p.line : 1,
                        source: p.source ?? '',
                        target: p.expectedTarget ?? '',
                      })),
                    }
                  : {}),
              };
              return {
                manifestPath: savedManifest,
                engine: adapter.engine,
                ...(effectiveGameDir ? { gameDirRel: effectiveGameDir } : {}),
                probeInfo,
                cleanup: () => { /* savedProbePatchDir is owned by adapter-verify; never delete it here */ },
              };
            }
          }
        }
      } catch {
        // fall through to fresh build
      }
    }

    // Ensure workspace corpus exists before selecting probe rows
    let corpusRows = this.readWorkspaceCorpusRows();
    if (corpusRows.length === 0) {
      await runAdapterExtractToWorkspace(this.workspace, adapter, {
        ...(effectiveGameDir ? { gameDir: effectiveGameDir } : {}),
        homeDir: this.homeDir,
        signal: options.signal,
      });
      corpusRows = this.readWorkspaceCorpusRows();
    }
    if (corpusRows.length === 0) {
      throw new SmokeError(`适配器 ${adapter.name} 未提取到任何语料行，无法自动构建批译前探针补丁。`);
    }

    const rawAdapterControlPattern: unknown = adapter.manifest?.control_pattern;
    const controlPattern =
      (typeof rawAdapterControlPattern === 'string' && rawAdapterControlPattern.trim()
        ? rawAdapterControlPattern
        : undefined) ??
      resolveWorkspaceControlPattern(this.workspace, this.homeDir, adapter.engine);
    const { rows: builtRows, autoGenerated: autoGeneratedProbe } = this.selectLiveProbeRows(
      corpusRows,
      options,
      controlPattern
    );

    if (builtRows.length === 0) {
      throw new SmokeError('未能从工作区语料匹配到任何探针行（请检查 probeRows 中的 id 是否存在于 scenario.jsonl/ui.jsonl）。');
    }

    if (!autoGeneratedProbe) {
      const targetLang = loadProfile(this.workspace).profile?.targetLang ?? 'zh-CN';
      if (/^zh(?:[-_]|$)/i.test(targetLang.trim())) {
        const nonNameTargets = builtRows
          .filter((r) => String(r.kind ?? '').trim().toLowerCase() !== 'name')
          .map((r) => r.target);
        if (nonNameTargets.length > 0) {
          const scStats = countSimplifiedOnlyProbeChars(nonNameTargets.join('\n'));
          if (scStats.count < MIN_SIMPLIFIED_ONLY_PROBE_CHARS) {
            throw new SmokeError(
              `自定义探针（probeRows）正文译文仅命中 ${scStats.count}/${MIN_SIMPLIFIED_ONLY_PROBE_CHARS} 个纯简体独有字` +
                `${scStats.samples.length ? `（当前：${scStats.samples.join('')}）` : ''}，无法有效验证日文字库是否存在简体缺字或豆腐块；` +
                '请至少在 1–2 条正文探针译文中自然包含至少 3 个纯简体独有字（如「这、为、们、说、么、个、时、间、发、开、见、过、还、对」），或省略 probeRows 使用平台内置确定性中文探针。'
            );
          }
        }
      }
    }

    return this.withTempLiveProbeDir('live-probe', async ({ probeRoot, probePatchDir, cleanup }) => {
      const probeJsonl = path.join(probeRoot, 'probe_translated.jsonl');
      fs.writeFileSync(probeJsonl, renderJsonl(builtRows), 'utf8');
      const built = await runAdapterBuildPatchForWorkspace(this.workspace, adapter, {
        ...(effectiveGameDir ? { gameDir: effectiveGameDir } : {}),
        outPatchDir: probePatchDir,
        homeDir: this.homeDir,
        partial: true,
        translatedJsonl: probeJsonl,
        skipLengthQa: autoGeneratedProbe,
        ...(validatedSceneJump ? { sceneJumpOverlayDir: validatedSceneJump.absJump } : {}),
        signal: options.signal,
      });
      return {
        manifestPath: built.manifestPath,
        engine: adapter.engine,
        ...(effectiveGameDir ? { gameDirRel: effectiveGameDir } : {}),
        probeDir: probeRoot,
        probeInfo: buildProbeInfoFromRows({
          workspace: this.workspace,
          engine: adapter.engine,
          builtRows,
          targetEncoding: 'utf-8',
          probePatchDir,
        }),
        cleanup,
      };
    });
  }

  private async prepareBuiltinUnityOrArchivePreTranslateProbe(
    options: LiveSmokeStartOptions,
    profile: LocalizationProfile,
    resolvedMatches?: readonly AdapterRegistryMatch[]
  ): Promise<{
    manifestPath: string;
    engine: string;
    probeDir?: string;
    probeInfo: PreTranslateSmokeProbeInfo;
    cleanup: () => void;
  } | null> {
    const wsPaths = resolveWorkspacePaths(this.workspace);

    // 1. Builtin Unity loose scripts (Naninovel / Utage / Ink) resolved via GameAdapterRegistry
    const unityMatch =
      resolvedMatches?.find((m) => m.match.kind === 'unity') ??
      resolveWorkspaceProvider(this.workspace, { engine: 'unity', homeDir: this.homeDir });
    const unityLooseCount = Number(unityMatch?.match.metadata?.looseScriptCount ?? 0);
    if (unityMatch && unityLooseCount > 0) {
      let corpusRows = this.readWorkspaceCorpusRows();
      if (corpusRows.length === 0) {
        corpusRows = extractUnityLooseCorpus(this.workspace).rows.map((r) => ({
          id: r.id, file: r.file, scene: r.file, line: r.line, kind: r.kind, source: r.source, track: r.track, speaker: r.speaker ?? '',
        }));
      }
      if (corpusRows.length > 0) {
        const controlPattern = resolveWorkspaceControlPattern(this.workspace, this.homeDir, 'unity');
        const { rows: builtRows } = this.selectLiveProbeRows(corpusRows, options, controlPattern);
        if (builtRows.length > 0) {
          return this.withTempLiveProbeDir('live-probe-unity', async ({ probeRoot, probePatchDir, cleanup }) => {
            const unityRows: UnityTranslatedRow[] = builtRows.map((r) => ({
              id: r.id,
              file: r.file,
              kind: r.kind === 'name' || r.kind === 'choice' || r.kind === 'system' ? r.kind : 'say',
              source: r.source,
              target: r.target,
            }));
            const built = buildUnityLoosePatch(this.workspace, unityRows, probePatchDir);
            return {
              manifestPath: built.manifestPath,
              engine: 'unity',
              probeDir: probeRoot,
              probeInfo: buildProbeInfoFromRows({
                workspace: this.workspace,
                engine: 'unity',
                builtRows,
                targetEncoding: 'utf-8',
                probePatchDir,
              }),
              cleanup,
            };
          });
        }
      }
    }

    // 2. Builtin archive engines (Kirikiri XP3, Ren'Py RPA, PE+ZIP, NScripter NSA, RGSS) once unpacked & classified
    if (!safeIsDir(wsPaths.unpackedDir) || findUnpackManifests(wsPaths.unpackedDir).length === 0) return null;
    const corpusRows = this.readWorkspaceCorpusRows();
    if (corpusRows.length === 0) return null;

    const controlPattern = resolveWorkspaceControlPattern(this.workspace, this.homeDir, undefined);
    const { rows: builtRows, autoGenerated: autoGeneratedArchiveProbe } = this.selectLiveProbeRows(
      corpusRows,
      options,
      controlPattern
    );
    if (builtRows.length === 0) return null;

    return this.withTempLiveProbeDir('live-probe-builtin', async ({ probeRoot, probePatchDir, cleanup }) => {
      const byTrack = new Map<'scenario' | 'ui', Array<Record<string, unknown>>>();
      for (const row of builtRows) {
        const tr: 'scenario' | 'ui' = row.track === 'ui' ? 'ui' : 'scenario';
        const arr = byTrack.get(tr) ?? [];
        arr.push(row as unknown as Record<string, unknown>);
        byTrack.set(tr, arr);
      }
      const probeTrackFiles: Array<{ track: 'scenario' | 'ui'; file: string; rows: Array<Record<string, unknown>> }> = [];
      for (const [track, rows] of byTrack.entries()) {
        const f = path.join(probeRoot, `${track}.jsonl`);
        fs.writeFileSync(f, renderJsonl(rows), 'utf8');
        probeTrackFiles.push({ track, file: f, rows });
      }
      const qaProfileForProbe: LocalizationProfile = autoGeneratedArchiveProbe
        ? { ...profile, maxLenRatio: 0, maxLenAbs: 0 }
        : profile;
      const memory = loadProfileMemory(this.workspace, this.homeDir ?? null, qaProfileForProbe);
      const built = await buildPatchBundle(this.workspace, qaProfileForProbe, memory, {
        homeDir: this.homeDir,
        dest: probePatchDir,
        allowTmpDest: true,
        probeTrackFiles,
        force: true,
        signal: options.signal,
      });
      const engine = built.strategy || 'builtin';
      return {
        manifestPath: built.manifest_path,
        engine,
        probeDir: probeRoot,
        probeInfo: buildProbeInfoFromRows({
          workspace: this.workspace,
          engine,
          builtRows,
          targetEncoding: built.encoding || 'utf-8',
          probePatchDir,
        }),
        cleanup,
      };
    });
  }

  private async resolveManifestPathForStart(options: LiveSmokeStartOptions): Promise<{
    manifestPath: string | null;
    probe: {
      manifestPath: string;
      engine: string;
      gameDirRel?: string;
      probeDir?: string;
      probeInfo: PreTranslateSmokeProbeInfo;
      cleanup: () => void;
    } | null;
    isPreTranslateProbe: boolean;
  }> {
    if (options.preTranslateProbe) {
      if (options.patchManifest?.trim()) {
        throw new SmokeError('preTranslateProbe 不能与 patchManifest 同时指定。');
      }
      const profile: LocalizationProfile = options.profile ?? {
        sourceLang: 'ja',
        targetLang: 'zh-CN',
        narrativePov: 'first',
        playerAddress: '',
        mixedRules: '',
        glossaryFile: '',
        personaFile: '',
        maxLenRatio: 2.0,
        maxLenAbs: 0,
        requireGlossary: false,
        residueCheck: true,
      };
      const detectReport = detectWorkspaceAdapters(this.workspace, {
        homeDir: this.homeDir,
        adapterName: options.adapterName?.trim() || undefined,
      });

      const v2Match = detectReport.matches.find((m) => m.match.kind === 'v2' && m.match.resolvedAdapter);
      const rpgmMatch = !v2Match ? detectReport.matches.find((m) => m.match.kind === 'rpgmaker') : undefined;
      const probe =
        (v2Match?.match.resolvedAdapter
          ? await this.prepareV2AdapterPreTranslateProbe(options, v2Match.match.resolvedAdapter)
          : null) ??
        (rpgmMatch
          ? (() => {
              const fb = prepareBuiltinRpgMakerPreTranslateProbe(this.workspace, profile);
              return fb ? { ...fb, probeDir: fb.probeRoot } : null;
            })()
          : null) ??
        (await this.prepareBuiltinUnityOrArchivePreTranslateProbe(options, profile, detectReport.matches));
      if (probe) {
        return { manifestPath: probe.manifestPath, probe, isPreTranslateProbe: true };
      }
      throw new SmokeError(
        '当前工作区未检测到支持实时批译前探针的 v2 适配器、RPG Maker MV/MZ、Unity 外置剧本或已解包内置引擎（Kirikiri/Ren\'Py/PE+ZIP/NScripter/RGSS）；请先解包分类（vn_unpack + vn_classify）、编写适配器或改传 patchManifest。'
      );
    }

    const explicit = options.patchManifest?.trim();
    if (explicit) {
      const abs = path.isAbsolute(explicit) ? path.resolve(explicit) : path.resolve(this.workspace, explicit);
      if (!safeIsFile(abs)) {
        const normalizedExplicit = explicit.replace(/\\/g, '/').toLowerCase();
        const isEphemeralLiveProbe =
          /(?:^|\/)\.papercup\/tmp\/smoke\/live-probe-[^/]+(?:\/|$)/i.test(normalizedExplicit) ||
          isPreTranslateProbeManifestPath(this.workspace, abs);
        if (isEphemeralLiveProbe) {
          throw new SmokeError(
            `指定的补丁清单不存在：${explicit}（该路径指向 .papercup/tmp/smoke/live-probe-* 临时探针目录，已在会话 start()/stop() 时自动清理；请勿手动传入临时探针清单路径，请改传 preTranslateProbe=true（可搭配 sceneJumpOverlay 使用），或传入持久化的补丁清单路径如 .papercup/data/vn/patch/patch_manifest.json）。`
          );
        }
        throw new SmokeError(`指定的补丁清单不存在：${explicit}`);
      }
      return { manifestPath: abs, probe: null, isPreTranslateProbe: isPreTranslateProbeManifestPath(this.workspace, abs) };
    }

    const wsPaths = resolveWorkspacePaths(this.workspace);
    const lastMetaManifest = readLastPatchMeta(this.workspace)?.manifest_path?.trim() || '';
    if (lastMetaManifest && safeIsFile(lastMetaManifest)) {
      return {
        manifestPath: lastMetaManifest,
        probe: null,
        isPreTranslateProbe: isPreTranslateProbeManifestPath(this.workspace, lastMetaManifest),
      };
    }
    if (safeIsFile(wsPaths.patchManifestFile)) {
      return { manifestPath: wsPaths.patchManifestFile, probe: null, isPreTranslateProbe: false };
    }
    return { manifestPath: null, probe: null, isPreTranslateProbe: false };
  }

  async start(options: LiveSmokeStartOptions = {}): Promise<LiveSmokeState> {
    if (this.startPromise) {
      return this.startPromise;
    }
    if (
      this.state.status === 'running' &&
      this.driver &&
      !options.patchManifest &&
      !options.preTranslateProbe &&
      !options.sceneJumpOverlay &&
      !options.mode &&
      !options.smokeMode &&
      !options.exe &&
      !options.gameDir &&
      options.useLocaleEmulator === undefined &&
      options.muteAudio === undefined
    ) {
      this.touchIdleTimer();
      return this.getState();
    }

    const run = async (): Promise<LiveSmokeState> => {
      await this.stopInternal(undefined, { keepBoundedPreserved: true });
      const smokeCfgState = getSmokeConfigState(this.workspace, this.homeDir);
      const effectiveMuteAudio =
        typeof options.muteAudio === 'boolean' ? options.muteAudio : smokeCfgState.effective.muteAudio;
      const capInfo = resolveWorkspaceCapabilities(this.workspace, {
        homeDir: this.homeDir,
        adapterName: options.adapterName?.trim() || undefined,
      });
      const resolvedScriptOverlayMode: ScriptOverlayMode = capInfo.scriptOverlayMode;
      const requestedMode: LiveSmokeSourceMode =
        options.patchManifest || options.preTranslateProbe
          ? 'patched'
          : options.mode === 'patched' || options.mode === 'raw'
            ? options.mode
            : options.sceneJumpOverlay
              ? 'patched'
              : 'auto';
      const rawSceneJumpInput = options.sceneJumpOverlay?.trim() || '';
      const requestedSmokeMode: LiveSmokeTrackMode | undefined =
        options.smokeMode === 'boot' || options.smokeMode === 'direct_scene' ? options.smokeMode : undefined;

      // Fast pre-check: direct_scene without sceneJumpOverlay cannot succeed for raw or freshly built preTranslateProbe
      const directSceneOverlayRequiredMsg =
        'smokeMode="direct_scene" 必须提供 sceneJumpOverlay（例如 ".papercup/tmp/scene-jump"）或包含 scene_jump_overlay_handled=true 的补丁清单；严禁不构造直跳入口而从 Title 画面点击「开始游戏」硬闯正片。';
      if (
        requestedSmokeMode === 'direct_scene' &&
        !rawSceneJumpInput &&
        (options.preTranslateProbe || requestedMode === 'raw')
      ) {
        throw new SmokeError(directSceneOverlayRequiredMsg);
      }

      const manifestLookup =
        requestedMode === 'raw'
          ? { manifestPath: null, probe: null, isPreTranslateProbe: false }
          : await this.resolveManifestPathForStart(options);
      const hasManifest = Boolean(manifestLookup.manifestPath);
      const resolvedMode: LiveSmokeResolvedMode =
        requestedMode === 'patched'
          ? 'patched'
          : requestedMode === 'raw'
            ? 'raw'
            : hasManifest
              ? 'patched'
              : 'raw';

      const rawMfHeader = manifestLookup.manifestPath
        ? readJsonSafe<{ scene_jump_overlay_handled?: unknown; hook?: { target_exe?: unknown } }>(manifestLookup.manifestPath)
        : null;
      const manifestDeclaresSceneJumpHandled = rawMfHeader?.scene_jump_overlay_handled === true;

      if (requestedSmokeMode === 'direct_scene' && !rawSceneJumpInput && !manifestDeclaresSceneJumpHandled) {
        manifestLookup.probe?.cleanup();
        throw new SmokeError(directSceneOverlayRequiredMsg);
      }

      const resolvedSmokeMode: LiveSmokeTrackMode =
        requestedSmokeMode === 'boot'
          ? 'boot'
          : requestedSmokeMode === 'direct_scene'
            ? 'direct_scene'
            : rawSceneJumpInput || manifestDeclaresSceneJumpHandled
              ? 'direct_scene'
              : 'boot';

      const sessionId = `live-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      this.latestFrame = null;
      this.capturedFrames.clear();
      this.distinctFrameHashes.clear();
      this.activeSessionMode = resolvedMode;
      this.activeSmokeMode = resolvedSmokeMode;
      this.activeManifestPath = null;
      this.activeManifestSha256 = null;
      this.activeEngine = capInfo.match?.match.engine ?? null;
      this.activeExeRel = null;
      this.activeExeArch = 'unknown';
      this.activeSceneJumpOverlay = null;
      this.activeSceneJumpFiles = null;
      this.activeSceneJumpOverlayHandled = false;
      this.activeSceneJumpOverlayConsumed = [];
      this.activeScriptOverlayMode = resolvedScriptOverlayMode;
      this.activeIsPreTranslateProbe = manifestLookup.isPreTranslateProbe;
      this.activeProbeInfo = manifestLookup.probe?.probeInfo ?? null;
      this.probeCleanup = manifestLookup.probe?.cleanup ?? null;
      this.probeDir = manifestLookup.probe?.probeDir ?? null;
      this.defaultAnnotateGrid = options.annotateGrid !== false;
      this.stickyForeground = false;
      this.sessionStartedAtMs = Date.now();
      this.sessionUiManifestMtimeMs = readUiLocalizeManifestMtimeMs(this.workspace);
      this.sessionInputCount = 0;
      this.bootInteractionSteps = 0;
      this.sessionLastInputMode = null;
      this.sessionInputIgnoredBackground = false;
      this.sessionExitCode = null;
      this.sessionErrorDialog = null;
      this.sessionUsedLocaleEmulator = false;

      this.state = createBaseLiveSmokeState({
        sessionId,
        status: 'starting',
        mode: resolvedMode,
        smokeMode: resolvedSmokeMode,
        startedAt: new Date().toISOString(),
        viewerCount: this.viewers.size,
        muted: effectiveMuteAudio,
        patchManifestPath: manifestLookup.manifestPath ? manifestLookup.manifestPath.replace(/\\/g, '/') : null,
        isPreTranslateProbe: manifestLookup.isPreTranslateProbe,
        scriptOverlayMode: resolvedScriptOverlayMode,
      });
      this.emitState();
      this.reapStaleSandboxes();

      let sandbox: {
        sandboxDir: string;
        exeRel: string;
        exePath: string;
        exeArch?: 'x86' | 'x64' | 'unknown';
        manifestSha256?: string;
        manifest?: { engine?: string; hook?: PatchHookMeta };
        usedProxyDll?: string;
        sceneJumpOverlay?: string;
        sceneJumpFiles?: SmokeOverlayFileEntry[];
        sceneJumpOverlayHandled?: boolean;
        sceneJumpOverlayConsumed?: string[];
        cleanup: () => void;
      };
      try {
        const effectiveGameDir = options.gameDir?.trim() || manifestLookup.probe?.gameDirRel;
        let effectiveExeOverride = resolveExeOverrideForGameDir(this.workspace, options.exe, effectiveGameDir);

        if (resolvedMode === 'patched') {
          if (!manifestLookup.manifestPath) {
            throw new SmokeError('尚未生成补丁清单，请先构建补丁、传入 patchManifest/preTranslateProbe 或切换为「原版」模式启动游戏窗口。');
          }
          // When caller explicitly scopes `gameDir` without `exe`, also guard against any saved/pre-existing
          // manifest whose `hook.target_exe` was recorded relative to `gameDir` instead of workspace root.
          if (!effectiveExeOverride && effectiveGameDir) {
            const rawTargetExe =
              typeof rawMfHeader?.hook?.target_exe === 'string' ? rawMfHeader.hook.target_exe.trim() : '';
            if (rawTargetExe) {
              const resolvedHookExe = resolveExeOverrideForGameDir(this.workspace, rawTargetExe, effectiveGameDir);
              if (resolvedHookExe && resolvedHookExe !== toPosixCleanRel(rawTargetExe)) {
                effectiveExeOverride = resolvedHookExe;
              }
            }
          }
          sandbox = prepareSmokeSandbox(this.workspace, manifestLookup.manifestPath, {
            exeOverride: effectiveExeOverride,
            homeDir: this.homeDir,
            ...(options.sceneJumpOverlay?.trim() ? { sceneJumpOverlay: options.sceneJumpOverlay.trim() } : {}),
          });
          this.activeManifestPath = manifestLookup.manifestPath.replace(/\\/g, '/');
          this.activeManifestSha256 = sandbox.manifestSha256 ?? null;
          this.activeEngine = sandbox.manifest?.engine ?? manifestLookup.probe?.engine ?? null;
          this.activeSceneJumpOverlay = sandbox.sceneJumpOverlay ?? null;
          this.activeSceneJumpFiles = sandbox.sceneJumpFiles ?? null;
          this.activeSceneJumpOverlayHandled = Boolean(sandbox.sceneJumpOverlayHandled);
          this.activeSceneJumpOverlayConsumed = sandbox.sceneJumpOverlayConsumed ?? [];
          this.state.patchManifestPath = this.activeManifestPath;
          this.state.patchManifestSha256 = this.activeManifestSha256;
          this.state.sceneJumpOverlay = this.activeSceneJumpOverlay;
          this.state.sceneJumpOverlayHandled = this.activeSceneJumpOverlayHandled;
          if (this.activeSceneJumpOverlayConsumed.length > 0) {
            this.state.sceneJumpOverlayConsumed = [...this.activeSceneJumpOverlayConsumed];
          }
        } else {
          const rawSceneJump = options.sceneJumpOverlay?.trim() || '';
          const validatedRawJump = rawSceneJump
            ? validateSceneJumpOverlayDir(this.workspace, rawSceneJump)
            : null;
          const rawSandbox = prepareRawSmokeSandbox(this.workspace, {
            exeOverride: effectiveExeOverride,
            homeDir: this.homeDir,
          });
          if (validatedRawJump) {
            try {
              const appliedJumpFiles = applySceneJumpFilesToSandbox(rawSandbox.sandboxDir, validatedRawJump.files);
              sandbox = {
                ...rawSandbox,
                sceneJumpOverlay: validatedRawJump.relDisplay,
                sceneJumpFiles: appliedJumpFiles,
              };
              this.activeSceneJumpOverlay = validatedRawJump.relDisplay;
              this.activeSceneJumpFiles = appliedJumpFiles;
              this.state.sceneJumpOverlay = this.activeSceneJumpOverlay;
            } catch (overlayErr) {
              rawSandbox.cleanup();
              throw overlayErr;
            }
          } else {
            sandbox = rawSandbox;
          }
        }

        const archivePackedSceneJump =
          this.activeSceneJumpOverlayHandled || this.activeSceneJumpOverlayConsumed.length > 0;
        const sceneJumpOverlayWarning =
          rawSceneJumpInput && resolvedScriptOverlayMode !== 'loose_files' && !archivePackedSceneJump
            ? `警告：当前引擎（${capInfo.match?.match.engine || manifestLookup.probe?.engine || 'archive-only'}）声明 scriptOverlayMode="${resolvedScriptOverlayMode}"，游戏仅从封包读取脚本而忽略磁盘散文件；本次补丁清单未声明 scene_jump_overlay_handled=true。请改用 smokeMode="direct_scene", preTranslateProbe=true, sceneJumpOverlay="${rawSceneJumpInput}" 让适配器将直跳脚本打包进仅限冒烟的临时封包。`
            : null;
        this.state.sceneJumpOverlayWarning = sceneJumpOverlayWarning;
      } catch (err: any) {
        this.cleanupSandbox();
        this.state = {
          ...this.state,
          status: 'error',
          error: String(err?.message || err),
        };
        this.emitState();
        throw err;
      }

      this.sandboxDir = sandbox.sandboxDir;
      this.sandboxCleanup = sandbox.cleanup;
      this.activeExeRel = sandbox.exeRel;
      this.activeExeArch = sandbox.exeArch ?? 'unknown';
      this.state.exeRel = sandbox.exeRel;
      this.emitState();

      const framesDir = path.join(sandbox.sandboxDir, '.papercup_live_frames');
      fs.mkdirSync(framesDir, { recursive: true });

      const rawLeProcPath = smokeCfgState.tools.localeEmulator.leProcPath?.trim() || undefined;
      const { shouldUseLe, leProfileGuid } = resolveLocaleEmulatorLaunch({
        leProcPath: rawLeProcPath,
        exeArch: sandbox.exeArch ?? 'unknown',
        allowUnknownArch: false,
        usedProxyDll: sandbox.usedProxyDll,
        manifestHook: sandbox.manifest?.hook,
        explicitUseLe: options.useLocaleEmulator,
      });
      const leProcPath = shouldUseLe ? rawLeProcPath : undefined;
      this.sessionUsedLocaleEmulator = Boolean(leProcPath);

      try {
        const driver = this.driverFactory({
          exePath: sandbox.exePath,
          workDir: path.dirname(sandbox.exePath),
          framesDir,
          leProcPath,
          leProfileGuid: shouldUseLe ? (leProfileGuid || undefined) : undefined,
          windowWaitSec: 25,
          strictSilent: smokeCfgState.effective.strictSilent,
          muteAudio: effectiveMuteAudio,
        });
        this.driver = driver;
        this.driverUnsubExit = driver.onExit((info) => {
          if (this.driver !== driver) return;
          this.driver = null;
          this.driverUnsubExit?.();
          this.driverUnsubExit = null;
          this.clearTimers();
          if (typeof info.exitCode === 'number' && Number.isFinite(info.exitCode)) {
            this.sessionExitCode = info.exitCode;
          }
          if (info.errorDialog) {
            this.sessionErrorDialog = info.errorDialog;
          }
          const preservedSandboxDir = this.preserveSandboxForForensics({
            reason: info.error || info.reason || '游戏进程意外退出',
            exitCode: this.sessionExitCode,
            errorDialog: this.sessionErrorDialog,
          });
          const hasErr = Boolean(info.error || info.errorDialog);
          const diagnosticError = info.error || (info.processAlive ? info.reason || null : null);
          this.state = {
            ...this.state,
            status: hasErr ? 'error' : 'exited',
            error: diagnosticError,
            exitCode: this.sessionExitCode,
            errorDialog: this.sessionErrorDialog,
            preservedSandboxDir,
            pausedStream: true,
          };
          this.emitState();
        });

        const readyInfo = await driver.ready;
        if (this.driver !== driver) {
          throw new SmokeError('实时冒烟窗口启动已被取消。');
        }
        this.state = {
          ...this.state,
          status: 'running',
          pid: readyInfo.pid,
          windowTitle: readyInfo.windowTitle,
          width: readyInfo.width,
          height: readyInfo.height,
          error: null,
        };
        this.touchIdleTimer();
        if (options.waitForSettle) {
          try {
            await this.waitForFrame({
              waitUntil: 'settled',
              timeoutMs: options.settleTimeoutMs ?? 30_000,
              pollIntervalMs: options.settlePollMs,
              saveToDisk: true,
              alsoJpeg: true,
              annotateGrid: this.defaultAnnotateGrid,
            });
          } catch {
            // Non-fatal: surface latest state/exit diagnostics cleanly
          }
        } else {
          // Grab one initial lossless frame immediately so Agent & UI have an instant snapshot
          try {
            await this.captureFrame({ format: 'png', saveToDisk: false });
          } catch {
            // Non-fatal: subsequent viewer ticks or manual capture will retry
          }
        }
        this.syncStreamLoop();
        return this.getState();
      } catch (err: any) {
        const msg = String(err?.message || err);
        const preservedSandboxDir = this.preserveSandboxForForensics({
          reason: msg,
          exitCode: this.sessionExitCode,
          errorDialog: this.sessionErrorDialog,
        });
        await this.stopInternal(msg, { preserveForensics: true });
        this.state = {
          ...this.state,
          status: 'error',
          error: msg,
          exitCode: this.sessionExitCode,
          errorDialog: this.sessionErrorDialog,
          preservedSandboxDir,
          pausedStream: true,
        };
        this.emitState();
        throw err;
      }
    };

    this.startPromise = run().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private persistFrameToLedger(frame: LiveSmokeFrame): LiveSmokeFrame {
    if (frame.savedPath && this.capturedFrames.has(frame.seq)) {
      return frame;
    }
    const wsPaths = resolveWorkspacePaths(this.workspace);
    const snapDir = path.join(wsPaths.tmpDir, 'smoke', 'live-snaps');
    fs.mkdirSync(snapDir, { recursive: true });
    const ext = frame.mimeType === 'image/jpeg' ? 'jpg' : 'png';
    const fileName = `live_${String(frame.seq).padStart(4, '0')}.${ext}`;
    const absSnap = path.join(snapDir, fileName);
    fs.writeFileSync(absSnap, frame.buffer);
    const relPath = path.relative(this.workspace, absSnap).replace(/\\/g, '/');
    const updated: LiveSmokeFrame = {
      ...frame,
      savedPath: relPath,
    };
    this.capturedFrames.set(frame.seq, {
      seq: frame.seq,
      absPath: absSnap,
      relPath,
      hash: frame.hash,
      width: frame.width,
      height: frame.height,
      uniform: frame.uniform,
      screenHint: frame.screenHint ?? classifyLiveSmokeScreenHint(frame.uniform, frame.meanLuma),
      diffRatio: frame.diffRatio ?? null,
      bottomDiffRatio: frame.bottomDiffRatio ?? null,
      captureMethod: frame.captureMethod,
      capturedAt: frame.capturedAt,
    });
    if (this.latestFrame?.seq === frame.seq) {
      this.latestFrame = updated;
    }
    return updated;
  }

  /**
   * Capture a fresh frame directly from the live game HWND.
   * Works identically whether the frontend viewport panel is expanded OR collapsed.
   */
  async captureFrame(options: {
    format?: 'png' | 'jpeg';
    saveToDisk?: boolean;
    alsoJpeg?: boolean;
    annotateGrid?: boolean;
    markerX?: number | null;
    markerY?: number | null;
  } = {}): Promise<LiveSmokeFrame> {
    const driver = this.assertRunningDriver();
    const format = options.format === 'jpeg' ? 'jpeg' : 'png';
    this.touchIdleTimer();

    return this.enqueue(async () => {
      if (!this.driver || this.driver !== driver || this.state.status !== 'running') {
        throw new SmokeError('实时冒烟窗口已停止。');
      }
      const prevHash = this.latestFrame?.hash ?? '';
      const useAlsoJpeg = Boolean(options.alsoJpeg);
      const useAnnotateGrid = useAlsoJpeg && (options.annotateGrid ?? this.defaultAnnotateGrid);
      const markerX = useAlsoJpeg && typeof options.markerX === 'number' ? options.markerX : null;
      const markerY = useAlsoJpeg && typeof options.markerY === 'number' ? options.markerY : null;
      const res = await driver.capture(
        format,
        useAlsoJpeg
          ? {
              alsoJpeg: true,
              ...(useAnnotateGrid ? { annotateGrid: true } : {}),
              ...(markerX !== null && markerY !== null ? { markerX, markerY } : {}),
            }
          : undefined
      );
      const nextSeq = this.state.frameSeq + 1;
      const capturedAt = new Date().toISOString();
      const rawDiff = toFiniteNonNeg(res.diffRatio);
      const computedDiff = rawDiff !== null ? rawDiff : prevHash ? (res.hash === prevHash ? 0 : 1) : null;
      const computedBottomDiff = toFiniteNonNeg(res.bottomDiffRatio);
      const computedMeanLuma = toFiniteNonNeg(res.meanLuma);
      const changed =
        computedDiff !== null
          ? computedDiff >= 0.008 || (computedBottomDiff !== null && computedBottomDiff >= 0.008)
          : Boolean(prevHash && res.hash && res.hash !== prevHash);
      const screenHint = classifyLiveSmokeScreenHint(res.uniform, computedMeanLuma);

      let frame: LiveSmokeFrame = {
        seq: nextSeq,
        buffer: res.buffer,
        ...(res.jpegBuffer ? { jpegBuffer: res.jpegBuffer } : {}),
        mimeType: res.mimeType,
        width: res.width,
        height: res.height,
        captureMethod: res.captureMethod,
        uniform: res.uniform,
        capturedAt,
        hash: res.hash,
        diffRatio: computedDiff,
        bottomDiffRatio: computedBottomDiff,
        meanLuma: computedMeanLuma,
        screenHint,
        changed,
        gridAnnotated: Boolean(res.gridAnnotated ?? useAnnotateGrid),
        ...(markerX !== null && markerY !== null ? { lastClickNorm: { xNorm: markerX, yNorm: markerY } } : {}),
        windowTitle: res.windowTitle ?? this.state.windowTitle,
      };

      if (options.saveToDisk) frame = this.persistFrameToLedger(frame);
      if (!frame.uniform && frame.hash) this.distinctFrameHashes.add(frame.hash);

      this.latestFrame = frame;
      const metaChanged =
        this.state.width !== frame.width ||
        this.state.height !== frame.height ||
        this.state.captureMethod !== frame.captureMethod ||
        (frame.windowTitle && this.state.windowTitle !== frame.windowTitle);
      this.state.frameSeq = nextSeq;
      this.state.lastFrameAt = capturedAt;
      this.state.width = frame.width;
      this.state.height = frame.height;
      this.state.captureMethod = frame.captureMethod;
      if (frame.windowTitle) this.state.windowTitle = frame.windowTitle;
      if (metaChanged) this.emitState();

      for (const viewer of this.viewers) {
        try { viewer(frame); } catch { /* ignore closed viewer listener */ }
      }
      return frame;
    });
  }

  /**
   * Antigravity/Codex-aligned Auto-Settle observation wait:
   * polls the live HWND until the screen leaves uniform black (`non_uniform`), visibly changes
   * relative to `baselineHash` (`changed`), or reaches a steady non-uniform frame (`settled`),
   * then saves the lossless PNG into the session ledger and returns structured diff/settle metadata.
   */
  async waitForFrame(options: LiveSmokeWaitOptions = {}): Promise<LiveSmokeFrame> {
    this.assertRunningDriver();
    const waitUntil: LiveSmokeWaitCondition = options.waitUntil ?? 'settled';
    const timeoutMs = Math.max(200, Math.min(30_000, Math.floor(options.timeoutMs ?? 10_000)));
    const pollIntervalMs = Math.max(10, Math.min(2000, Math.floor(options.pollIntervalMs ?? 350)));
    const minWaitMs = Math.max(0, Math.min(timeoutMs, Math.floor(options.minWaitMs ?? 0)));
    const baselineHash = options.baselineHash ?? '';
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const changeWindowDeadline = baselineHash
      ? startedAt + Math.min(1500, Math.max(pollIntervalMs * 2, Math.floor(timeoutMs / 2)))
      : 0;

    if (minWaitMs > 0) {
      await new Promise((r) => setTimeout(r, minWaitMs));
    }

    let lastFrame: LiveSmokeFrame | null = null;
    let prevPollHash = '';
    let steadyStreak = 0;
    let observedChangeFromBaseline = !baselineHash;
    let settled = false;

    while (true) {
      if (!this.driver || this.state.status !== 'running') {
        if (lastFrame) break;
        throw new SmokeError(this.state.error || '实时冒烟窗口已退出。');
      }
      const frame = await this.captureFrame({
        format: 'png',
        saveToDisk: false,
        alsoJpeg: options.alsoJpeg !== false,
        annotateGrid: options.annotateGrid ?? this.defaultAnnotateGrid,
        markerX: options.markerX,
        markerY: options.markerY,
      });
      lastFrame = frame;

      const hasVisualDelta =
        (typeof frame.diffRatio === 'number' && frame.diffRatio >= 0.008) ||
        (typeof frame.bottomDiffRatio === 'number' && frame.bottomDiffRatio >= 0.008);
      const changedVsBaseline = baselineHash
        ? frame.diffRatio !== null
          ? hasVisualDelta || (frame.hash !== baselineHash && (frame.diffRatio ?? 0) >= 0.004)
          : frame.hash !== baselineHash
        : false;
      if (changedVsBaseline) {
        observedChangeFromBaseline = true;
      }

      const isSteadyVsPrevPoll =
        Boolean(prevPollHash) &&
        (frame.hash === prevPollHash ||
          (typeof frame.diffRatio === 'number' &&
            frame.diffRatio < 0.015 &&
            (frame.bottomDiffRatio === null || frame.bottomDiffRatio === undefined || frame.bottomDiffRatio < 0.015)));

      if (!frame.uniform) {
        if (waitUntil === 'non_uniform') {
          settled = true;
          break;
        }
        if (waitUntil === 'changed') {
          if (observedChangeFromBaseline) {
            settled = true;
            break;
          }
        } else {
          // waitUntil === 'settled'
          if (isSteadyVsPrevPoll) {
            steadyStreak += 1;
          } else {
            steadyStreak = 0;
          }
          const pastChangeWindow = !baselineHash || observedChangeFromBaseline || Date.now() >= changeWindowDeadline;
          if (pastChangeWindow && steadyStreak >= 1) {
            settled = true;
            break;
          }
        }
      } else {
        steadyStreak = 0;
      }

      prevPollHash = frame.hash;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remaining)));
    }

    if (!lastFrame) {
      throw new SmokeError('等待实时游戏画面失败，未捕获到有效帧。');
    }

    const settleWaitMs = Math.max(0, Date.now() - startedAt);
    const changed = baselineHash
      ? observedChangeFromBaseline ||
        (lastFrame.diffRatio !== null
          ? (lastFrame.diffRatio ?? 0) >= 0.008 || (lastFrame.bottomDiffRatio ?? 0) >= 0.008
          : lastFrame.hash !== baselineHash)
      : Boolean(lastFrame.changed);

    let enriched: LiveSmokeFrame = {
      ...lastFrame,
      changed,
      settled,
      settleWaitMs,
      ...(options.inputMode !== undefined ? { inputMode: options.inputMode } : {}),
      ...(typeof options.inputIgnoredBackground === 'boolean'
        ? { inputIgnoredBackground: options.inputIgnoredBackground }
        : {}),
    };
    if (options.saveToDisk !== false) {
      enriched = this.persistFrameToLedger(enriched);
    }
    this.latestFrame = enriched;
    return enriched;
  }

  private assertBootInteractionBudget(additionalSteps: number, context: string): void {
    if (this.activeSmokeMode !== 'boot' || additionalSteps <= 0) return;
    if (this.bootInteractionSteps + additionalSteps > BOOT_MAX_INTERACTION_STEPS) {
      throw new SmokeError(
        `boot 轨交互预算已耗尽（当前已用 ${this.bootInteractionSteps}/${BOOT_MAX_INTERACTION_STEPS} 步，本次 ${context} 需要 ${additionalSteps} 步）：boot 轨仅用于核验启动/Title/Config 界面，严禁从 Title 画面点击「开始游戏」或连续按键硬闯片头/序章/正片。验证正片中文对白请改用 vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, sceneJumpOverlay=".papercup/tmp/scene-jump") 直接跳入目标场景。`
      );
    }
  }

  async sendInput(action: LiveSmokeInputAction): Promise<LiveSmokeState> {
    if (action.type === 'capture') {
      await this.captureFrame({ format: 'png', saveToDisk: false });
      return this.getState();
    }
    const driver = this.assertRunningDriver('实时冒烟窗口未运行，无法发送操作。');
    this.touchIdleTimer();

    // Adaptive sticky foreground affinity: once a game engine proves background messages are ignored
    // and foreground fallback succeeds, reuse foreground directly on subsequent steps unless strictSilent
    // or explicit foreground=false is requested.
    const resolveForeground = (explicitFg?: boolean, strictSilent?: boolean): boolean => {
      if (strictSilent === true) return false;
      if (typeof explicitFg === 'boolean') return explicitFg;
      return this.stickyForeground;
    };

    let driverAction: Exclude<LiveSmokeInputAction, { type: 'capture' }> | null = null;
    if (action.type === 'click') {
      const xNorm = clampNormCoord(action.xNorm);
      const yNorm = clampNormCoord(action.yNorm);
      if (xNorm === null || yNorm === null) {
        throw new SmokeError('点击坐标无效（需要 0..1 归一化坐标）。');
      }
      this.assertBootInteractionBudget(1, 'click');
      driverAction = {
        type: 'click',
        xNorm,
        yNorm,
        button: action.button === 'right' ? 'right' : 'left',
        foreground: resolveForeground(action.foreground, action.strictSilent),
        ...(typeof action.strictSilent === 'boolean' ? { strictSilent: action.strictSilent } : {}),
      };
    } else if (action.type === 'key') {
      const key = normalizeLiveSmokeKey(action.key);
      if (!key) {
        throw new SmokeError(`不支持的按键：${String((action as any).key)}`);
      }
      this.assertBootInteractionBudget(1, `key(${key})`);
      driverAction = {
        type: 'key',
        key,
        foreground: resolveForeground(action.foreground, action.strictSilent),
        ...(typeof action.strictSilent === 'boolean' ? { strictSilent: action.strictSilent } : {}),
      };
    } else if (action.type === 'move') {
      const xNorm = clampNormCoord(action.xNorm);
      const yNorm = clampNormCoord(action.yNorm);
      if (xNorm === null || yNorm === null) {
        throw new SmokeError('移动坐标无效（需要 0..1 归一化坐标）。');
      }
      driverAction = { type: 'move', xNorm, yNorm };
    } else if (action.type === 'wheel') {
      const delta = typeof action.delta === 'number' && Number.isFinite(action.delta) ? Math.trunc(action.delta) : -1;
      const xNorm = action.xNorm !== undefined ? clampNormCoord(action.xNorm) : null;
      const yNorm = action.yNorm !== undefined ? clampNormCoord(action.yNorm) : null;
      driverAction = {
        type: 'wheel',
        delta: delta === 0 ? -1 : delta,
        ...(xNorm !== null ? { xNorm } : {}),
        ...(yNorm !== null ? { yNorm } : {}),
      };
    }

    const inputResult = driverAction
      ? await this.enqueue(async () => {
          if (!this.driver || this.driver !== driver) return;
          return driver.sendInput(driverAction!);
        })
      : undefined;

    this.sessionInputCount += 1;
    if (this.activeSmokeMode === 'boot' && (action.type === 'click' || action.type === 'key')) {
      this.bootInteractionSteps += 1;
      this.state.bootInteractionSteps = this.bootInteractionSteps;
    }
    if (inputResult && typeof inputResult === 'object') {
      if (inputResult.inputMode) {
        this.sessionLastInputMode = inputResult.inputMode;
        this.state.lastInputMode = inputResult.inputMode;
        if (inputResult.inputMode === 'foreground_fallback' && inputResult.inputEffective !== false) {
          this.stickyForeground = true;
          this.state.stickyForeground = true;
        }
      }
      if (inputResult.inputIgnoredBackground) {
        this.sessionInputIgnoredBackground = true;
        this.state.inputIgnoredBackground = true;
      }
    }

    // Trigger a quick fresh frame so UI viewers see the immediate reaction unless caller will run waitForFrame
    if (!action.skipPostCapture && this.driver === driver && this.state.status === 'running') {
      try {
        await this.captureFrame({ format: this.viewers.size > 0 ? 'jpeg' : 'png', saveToDisk: false });
      } catch {
        // non-fatal
      }
    }
    return this.getState();
  }

  private async buildOptionalContactSheet(
    sheetItems: ReadonlyArray<{ path: string; title: string }>
  ): Promise<Buffer | null> {
    if (sheetItems.length < 2 || !this.driver?.buildContactSheet || this.state.status !== 'running') {
      return null;
    }
    return this.enqueue(async () => {
      if (!this.driver?.buildContactSheet) return null;
      return this.driver.buildContactSheet(sheetItems);
    });
  }

  /**
   * Smart dialogue-advance sampling: advances 1..10 dialogue beats in a single round-trip,
   * auto-settling each beat, falling back to safe center-upper click if the primary key produces
   * no visual delta, persisting each lossless frame into the trusted ledger, and returning a
   * compact contact-sheet JPEG when supported by the driver.
   */
  async advanceDialogue(options: LiveSmokeAdvanceOptions = {}): Promise<LiveSmokeAdvanceResult> {
    this.assertRunningDriver();
    if (this.activeSmokeMode === 'boot') {
      throw new SmokeError(
        '当前处于 boot 轨（smokeMode="boot"），严禁调用 action="advance" 推进正片剧情对白；boot 轨仅用于核验启动/Title/Config 界面。请改用 vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, sceneJumpOverlay=".papercup/tmp/scene-jump") 直接跳入目标场景后再推进抽检。'
      );
    }
    const requestedSteps = Math.max(1, Math.min(10, Math.floor(options.steps ?? 3)));
    const primaryInput = options.input ?? 'enter';
    const stepTimeoutMs = Math.max(800, Math.min(15_000, Math.floor(options.stepTimeoutMs ?? 4_000)));
    const clickX = clampNormCoord(options.xNorm ?? 0.5) ?? 0.5;
    const clickY = clampNormCoord(options.yNorm ?? 0.42) ?? 0.42;
    const annotateGrid = options.annotateGrid ?? false;

    const frames: LiveSmokeAdvanceFrameSummary[] = [];
    const sheetItems: Array<{ path: string; title: string }> = [];
    const distinctHashes = new Set<string>();
    let lastFrame: LiveSmokeFrame | null = this.latestFrame;
    let advancedSteps = 0;

    if (options.includeInitialFrame !== false) {
      const initFrame =
        this.latestFrame?.savedPath && this.capturedFrames.has(this.latestFrame.seq)
          ? this.latestFrame
          : await this.waitForFrame({
              waitUntil: 'settled',
              timeoutMs: Math.min(4_000, stepTimeoutMs),
              saveToDisk: true,
              alsoJpeg: true,
              annotateGrid,
            });
      lastFrame = initFrame;
      if (!initFrame.uniform && initFrame.hash) distinctHashes.add(initFrame.hash);
      frames.push({ step: 0, usedFallbackInput: false, ...extractFrameTelemetry(initFrame, true) });
      const initLedger = this.capturedFrames.get(initFrame.seq);
      if (initLedger) {
        sheetItems.push({ path: initLedger.absPath, title: `seq #${initFrame.seq} | step 0 (start)` });
      }
    }

    let stepError: string | undefined;
    let consecutiveNoChange = 0;
    let stalled = false;
    let stallHint: string | undefined;
    for (let step = 1; step <= requestedSteps; step++) {
      if (!this.driver || this.state.status !== 'running') {
        stepError = this.state.error || '推进过程中游戏窗口已退出';
        break;
      }
      const baselineHash = this.latestFrame?.hash ?? '';
      let usedFallback = false;

      const fireInput = async (mode: 'enter' | 'space' | 'click' | 'wheel_down') => {
        if (mode === 'click') {
          await this.sendInput({
            type: 'click',
            xNorm: clickX,
            yNorm: clickY,
            button: 'left',
            foreground: options.foreground,
            strictSilent: options.strictSilent,
            skipPostCapture: true,
          });
        } else if (mode === 'wheel_down') {
          await this.sendInput({
            type: 'wheel',
            delta: -1,
            xNorm: clickX,
            yNorm: clickY,
            skipPostCapture: true,
          });
        } else {
          await this.sendInput({
            type: 'key',
            key: mode,
            foreground: options.foreground,
            strictSilent: options.strictSilent,
            skipPostCapture: true,
          });
        }
      };

      const waitSettledStep = () =>
        this.waitForFrame({
          waitUntil: 'settled',
          timeoutMs: stepTimeoutMs,
          baselineHash,
          saveToDisk: true,
          alsoJpeg: true,
          annotateGrid,
          inputMode: this.state.lastInputMode ?? null,
          inputIgnoredBackground: Boolean(this.state.inputIgnoredBackground),
        });

      try {
        await fireInput(primaryInput);
        let frame = await waitSettledStep();

        // Smart fallback: if primary advance input produced no meaningful visual/dialogue change,
        // automatically retry with the complementary advance method (safe upper-center click vs enter).
        if (!frame.changed && this.driver && this.state.status === 'running') {
          const fallbackInput: 'enter' | 'click' = primaryInput === 'click' ? 'enter' : 'click';
          usedFallback = true;
          await fireInput(fallbackInput);
          frame = await waitSettledStep();
        }

        lastFrame = frame;
        advancedSteps += 1;
        if (!frame.uniform && frame.hash) distinctHashes.add(frame.hash);
        const pct = typeof frame.diffRatio === 'number' ? `${(frame.diffRatio * 100).toFixed(1)}%` : 'n/a';
        frames.push({ step, usedFallbackInput: usedFallback, ...extractFrameTelemetry(frame), settled: Boolean(frame.settled) });
        const ledger = this.capturedFrames.get(frame.seq);
        if (ledger && sheetItems.length < 6) {
          sheetItems.push({
            path: ledger.absPath,
            title: `seq #${frame.seq} | step ${step} | d=${pct}${usedFallback ? ' [fb]' : ''}`,
          });
        }

        if (frame.changed) {
          consecutiveNoChange = 0;
        } else {
          consecutiveNoChange += 1;
          if (consecutiveNoChange >= 2) {
            stalled = true;
            stallHint = this.activeSceneJumpOverlay || this.activeSceneJumpOverlayHandled
              ? '连续 2 步推进（含自动回退点击）画面均无变化，已提前短路。请检视当前帧是否处于选项/确认弹窗或动画结束处，改用针对坐标 click 或调用 commit_report(autoStop=true) 收尾。'
              : '连续 2 步推进（含自动回退点击）画面均无变化，已提前短路。严禁从 Title 画面硬闯开场序章/片头/操作说明页；验证正片对白请改用 vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, sceneJumpOverlay=".papercup/tmp/scene-jump") 直接跳至中段剧本抽检。';
            break;
          }
        }
      } catch (err: any) {
        stepError = String(err?.message || err);
        break;
      }
    }

    const contactSheetJpeg = await this.buildOptionalContactSheet(sheetItems);

    return {
      ok: !stepError && frames.length > 0,
      requestedSteps,
      advancedSteps,
      distinctFrames: distinctHashes.size,
      frames,
      lastFrame,
      contactSheetJpeg,
      ...(stalled ? { stalled: true, stallHint } : {}),
      ...(stepError ? { error: stepError } : {}),
      state: this.getState(),
    };
  }

  /**
   * Execute a multi-step interactive sequence (click / key / move / wheel / wait / screenshot)
   * in a single tool round-trip with per-step auto-settle and early short-circuit on exit/error.
   */
  async runBatch(
    steps: ReadonlyArray<LiveSmokeBatchStep>,
    options: { annotateGrid?: boolean } = {}
  ): Promise<LiveSmokeBatchResult> {
    this.assertRunningDriver();
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new SmokeError('batch 至少需要 1 个操作步骤。');
    }
    if (steps.length > 12) {
      throw new SmokeError('单次 batch 最多支持 12 个步骤，请拆分执行。');
    }
    const interactiveBatchSteps = steps.filter((s) => s.type === 'click' || s.type === 'key').length;
    this.assertBootInteractionBudget(interactiveBatchSteps, 'batch');

    const annotateGrid = options.annotateGrid ?? this.defaultAnnotateGrid;
    const results: LiveSmokeBatchStepOutcome[] = [];
    const sheetItems: Array<{ path: string; title: string }> = [];
    let lastFrame: LiveSmokeFrame | null = this.latestFrame;
    let stoppedAtStep: number | null = null;
    let stopError: string | undefined;

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const isLast = i === steps.length - 1;
      if (!this.driver || this.state.status !== 'running') {
        stoppedAtStep = i;
        stopError = this.state.error || '执行批操作时游戏窗口已退出';
        results.push({ index: i, type: step.type, note: step.note, ok: false, error: stopError });
        break;
      }

      try {
        const baselineHash = this.latestFrame?.hash ?? '';
        const shouldCapture = step.type === 'screenshot' || step.capture === true || isLast;
        let frame: LiveSmokeFrame | null = null;

        const waitStepFrame = (opts: {
          waitUntil?: LiveSmokeWaitCondition;
          timeoutMs: number;
          markerX?: number;
          markerY?: number;
          includeInputMeta?: boolean;
        }) =>
          this.waitForFrame({
            waitUntil: opts.waitUntil ?? 'settled',
            timeoutMs: opts.timeoutMs,
            baselineHash,
            saveToDisk: shouldCapture,
            alsoJpeg: shouldCapture,
            annotateGrid,
            ...(opts.markerX !== undefined ? { markerX: opts.markerX, markerY: opts.markerY } : {}),
            ...(opts.includeInputMeta
              ? {
                  inputMode: this.state.lastInputMode ?? null,
                  inputIgnoredBackground: Boolean(this.state.inputIgnoredBackground),
                }
              : {}),
          });

        if (step.type === 'screenshot') {
          frame = await this.captureFrame({
            format: 'png',
            saveToDisk: true,
            alsoJpeg: true,
            annotateGrid,
          });
        } else if (step.type === 'wait') {
          frame = await waitStepFrame({ waitUntil: step.waitUntil, timeoutMs: step.waitMs ?? 6_000 });
        } else if (step.type === 'click') {
          await this.sendInput({
            type: 'click',
            xNorm: step.xNorm,
            yNorm: step.yNorm,
            button: step.button,
            foreground: step.foreground,
            strictSilent: step.strictSilent,
            skipPostCapture: true,
          });
          frame = await waitStepFrame({
            waitUntil: step.waitUntil,
            timeoutMs: step.waitMs ?? 4_000,
            markerX: step.xNorm,
            markerY: step.yNorm,
            includeInputMeta: true,
          });
        } else if (step.type === 'key') {
          await this.sendInput({
            type: 'key',
            key: step.key,
            foreground: step.foreground,
            strictSilent: step.strictSilent,
            skipPostCapture: true,
          });
          frame = await waitStepFrame({
            waitUntil: step.waitUntil,
            timeoutMs: step.waitMs ?? 4_000,
            includeInputMeta: true,
          });
        } else if (step.type === 'move') {
          await this.sendInput({
            type: 'move',
            xNorm: step.xNorm,
            yNorm: step.yNorm,
            skipPostCapture: true,
          });
          if (step.waitMs && step.waitMs > 0) {
            await new Promise((r) => setTimeout(r, Math.min(3_000, step.waitMs!)));
          }
          if (shouldCapture) {
            frame = await this.captureFrame({
              format: 'png',
              saveToDisk: true,
              alsoJpeg: true,
              annotateGrid,
              markerX: step.xNorm,
              markerY: step.yNorm,
            });
          }
        } else if (step.type === 'wheel') {
          await this.sendInput({
            type: 'wheel',
            delta: step.delta,
            xNorm: step.xNorm,
            yNorm: step.yNorm,
            skipPostCapture: true,
          });
          frame = await waitStepFrame({ waitUntil: step.waitUntil, timeoutMs: step.waitMs ?? 4_000 });
        }

        if (frame) {
          lastFrame = frame;
          if (shouldCapture && frame.savedPath) {
            const ledger = this.capturedFrames.get(frame.seq);
            if (ledger && sheetItems.length < 6) {
              const label = step.note ? `${step.type}:${step.note}` : step.type;
              sheetItems.push({ path: ledger.absPath, title: `seq #${frame.seq} | #${i + 1} ${label}` });
            }
          }
        }
        results.push({
          index: i,
          type: step.type,
          ...(step.note ? { note: step.note } : {}),
          ok: true,
          ...(frame ? extractFrameTelemetry(frame) : {}),
        });
      } catch (err: any) {
        stoppedAtStep = i;
        stopError = String(err?.message || err);
        results.push({ index: i, type: step.type, note: step.note, ok: false, error: stopError });
        break;
      }
    }

    const contactSheetJpeg = await this.buildOptionalContactSheet(sheetItems);

    return {
      ok: stoppedAtStep === null,
      stepsCompleted: results.filter((r) => r.ok).length,
      totalSteps: steps.length,
      stoppedAtStep,
      ...(stopError ? { error: stopError } : {}),
      results,
      lastFrame,
      contactSheetJpeg,
      state: this.getState(),
    };
  }

  /**
   * Tamper-proof formal smoke report commitment from real frames captured by this live session.
   * Rejects `raw` sessions and unknown/unrecorded `seq` values, forces cloud multimodal vision
   * inspection (honoring `smokeConfig.visionModel`) + `evaluateSmokeRules`, and writes formal
   * `.papercup/data/vn/smoke/report.json` compatible with `vn_accept`.
   */
  async commitReport(options: LiveSmokeCommitReportOptions): Promise<LiveSmokeCommitReportResult> {
    if (this.activeSessionMode !== 'patched' || !this.activeManifestPath || !this.activeManifestSha256) {
      throw new SmokeError(
        '当前实时冒烟会话不是已挂载补丁的 patched 会话（或尚未启动补丁沙箱），拒绝提交正式冒烟验收报告。'
      );
    }
    if (!Array.isArray(options.frames) || options.frames.length === 0) {
      throw new SmokeError('commit_report 至少需要提供 1 帧已捕获的 frame seq（如 [{seq, label: "title"}]）。');
    }

    if (this.activeSmokeMode === 'boot' && options.smokeMode === 'direct_scene') {
      throw new SmokeError(
        '当前会话处于 boot 轨（未提供 sceneJumpOverlay 或 scene_jump_overlay_handled=true），拒绝以 smokeMode="direct_scene" 提交冒烟报告；请重新使用 vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, sceneJumpOverlay=".papercup/tmp/scene-jump") 直跳正片后重新抽检。'
      );
    }

    const wsPaths = resolveWorkspacePaths(this.workspace);
    const outFramesDir = path.join(wsPaths.smokeTmpDir, 'frames');
    fs.mkdirSync(outFramesDir, { recursive: true });

    const stagedFrames: Array<{
      ledgerEntry: LiveCapturedFrameLedgerEntry;
      label: SmokeCapturedFrame['label'];
      canonicalName: string;
    }> = [];
    const seenSeqs = new Set<number>();
    let anyNonUniform = false;

    for (let idx = 0; idx < options.frames.length; idx++) {
      const req = options.frames[idx];
      const seq = typeof req?.seq === 'number' && Number.isInteger(req.seq) ? req.seq : -1;
      const label = req?.label;
      const rawLabelLow = typeof label === 'string' ? label.trim().toLowerCase() : '';
      if (this.activeSmokeMode === 'boot' && BOOT_FORBIDDEN_COMMIT_LABELS.has(rawLabelLow)) {
        throw new SmokeError(
          `当前处于 boot 轨（smokeMode="boot"），严禁在 commit_report 中提交正片对白/选项/回看帧标签「${String(label)}」；boot 轨仅允许提交 title/config/error 等启动与设置画面。验证正片中文对白请改用 vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, sceneJumpOverlay=".papercup/tmp/scene-jump") 直跳后再抽检提交。`
        );
      }
      if (seq <= 0 || !VALID_COMMIT_FRAME_LABELS.has(label)) {
        throw new SmokeError(`commit_report 帧参数无效（seq=${String(req?.seq)}, label=${String(label)}）。`);
      }
      if (seenSeqs.has(seq)) continue;
      seenSeqs.add(seq);

      const ledgerEntry = this.capturedFrames.get(seq);
      if (!ledgerEntry) {
        throw new SmokeError(
          `帧序号 seq=${seq} 不属于当前实时冒烟会话的真实抓帧账本，拒绝接受外部或伪造截图。`
        );
      }
      if (isSymlinkPath(ledgerEntry.absPath) || !fs.existsSync(ledgerEntry.absPath)) {
        throw new SmokeError(`帧序号 seq=${seq} 对应的无损截图文件已不存在：${ledgerEntry.relPath}`);
      }
      if (!ledgerEntry.uniform) {
        anyNonUniform = true;
      }
      stagedFrames.push({
        ledgerEntry,
        label,
        canonicalName: `${String(stagedFrames.length + 1).padStart(2, '0')}_${label}.png`,
      });
    }

    const cfgState = getSmokeConfigState(this.workspace, this.homeDir);
    const effectiveCfg = cfgState.effective;
    const visionSkippedByParam = Boolean(options.skipVision && effectiveCfg.visionEnabled);
    const visionEnabled = options.skipVision ? false : effectiveCfg.visionEnabled;
    const uiCfg = getUiLocalizeConfigState(this.workspace, this.homeDir).effective;
    const effectiveSmokeMode: SmokeMode =
      options.smokeMode ??
      (this.activeSmokeMode === 'direct_scene' || this.activeSceneJumpOverlay || this.activeSceneJumpOverlayHandled
        ? 'direct_scene'
        : stagedFrames.some((f) => isDialogueFrameLabel(f.label))
          ? 'auto'
          : 'boot');
    const verifyUiLocalization =
      effectiveSmokeMode === 'direct_scene'
        ? false
        : typeof options.verifyUiLocalization === 'boolean'
          ? options.verifyUiLocalization
          : Boolean(uiCfg.enabled && uiCfg.verifyInSmoke);

    // Gate 4a: Reject stale boot/UI smoke commits if ui-localize/manifest.json was updated after session launch
    if (verifyUiLocalization && (effectiveSmokeMode === 'boot' || effectiveSmokeMode === 'auto')) {
      const currentUiMtimeMs = readUiLocalizeManifestMtimeMs(this.workspace);
      if (
        currentUiMtimeMs > 0 &&
        (currentUiMtimeMs > this.sessionUiManifestMtimeMs || currentUiMtimeMs > this.sessionStartedAtMs)
      ) {
        throw new SmokeError(
          '检测到 .papercup/data/vn/ui-localize/manifest.json 在当前冒烟会话启动之后被更新，当前运行窗口挂载的仍是旧 UI 补丁；请先重新调用 vn_smoke_live(action="start", smokeMode="boot", preTranslateProbe=true) 挂载最新 UI 资产并重新截取标题与设置页后再提交。'
        );
      }
    }

    // Gate 4b: When staged UI manifest includes Config/Settings assets, require a fresh `config` frame in boot commits
    if (
      verifyUiLocalization &&
      effectiveSmokeMode === 'boot' &&
      uiManifestContainsConfigAssets(this.workspace) &&
      !stagedFrames.some((f) => f.label === 'config')
    ) {
      throw new SmokeError(
        '检测到 .papercup/data/vn/ui-localize/manifest.json 包含设置页（conf/config/option/setting）汉化资产，但本次 boot 轨 commit_report 未包含 label="config" 截图；请点击标题页的设置按钮进入 Config 界面抓帧后连同 title 帧一并提交验收。'
      );
    }

    // Gate 5: Reject duplicate identical dialogue frames in direct_scene commits
    if (effectiveSmokeMode === 'direct_scene') {
      const dialogueStaged = stagedFrames.filter((f) => isDialogueFrameLabel(f.label));
      if (dialogueStaged.length >= 2) {
        const uniqueHashes = new Set(dialogueStaged.map((f) => f.ledgerEntry.hash));
        if (uniqueHashes.size === 1) {
          throw new SmokeError(
            `direct_scene 轨提交了 ${dialogueStaged.length} 帧对白截图（${dialogueStaged.map((f) => f.label).join(', ')}），但画面像素哈希完全一致（未推进到下一句对白）；请先调用 vn_smoke_live(action="advance") 推进至不同对白后再提交。`
          );
        }
      }
    }

    // Remove stale canonical frames from previous runs on the same track before writing fresh copies
    const trackLabelsToPrune =
      effectiveSmokeMode === 'direct_scene'
        ? ['dialogue_start', 'dialogue_mid', 'dialogue_end']
        : effectiveSmokeMode === 'boot'
          ? ['title', 'config']
          : [];
    if (trackLabelsToPrune.length > 0) {
      try {
        for (const fname of fs.readdirSync(outFramesDir)) {
          if (trackLabelsToPrune.some((lbl) => fname.endsWith(`_${lbl}.png`))) {
            const staleAbs = path.join(outFramesDir, fname);
            if (!isSymlinkPath(staleAbs) && fs.statSync(staleAbs).isFile()) {
              fs.unlinkSync(staleAbs);
            }
          }
        }
      } catch {
        // non-fatal cleanup of previous track frames
      }
    }

    const committedFrames: SmokeCapturedFrame[] = [];
    for (let idx = 0; idx < stagedFrames.length; idx++) {
      const { ledgerEntry, label, canonicalName } = stagedFrames[idx];
      const dstAbs = path.join(outFramesDir, canonicalName);
      fs.copyFileSync(ledgerEntry.absPath, dstAbs);
      committedFrames.push({
        label,
        step: idx + 1,
        path: dstAbs,
        relPath: displayRel(dstAbs, this.workspace),
        hash: ledgerEntry.hash,
        width: ledgerEntry.width,
        height: ledgerEntry.height,
      });
    }

    const sampleTranslations = extractProbeSampleTargets(this.activeProbeInfo);
    const visionInspection = await runSmokeVisionInspection({
      visionEnabled,
      vision: options.vision,
      frames: committedFrames.map((f) => ({ label: f.label, path: f.path })),
      targetLang: options.profile.targetLang,
      sampleTranslations,
      smokeMode: effectiveSmokeMode,
      verifyUiLocalization,
      isPreTranslateProbe: this.activeIsPreTranslateProbe,
      signal: options.signal,
    });

    const durationMs = this.sessionStartedAtMs > 0 ? Math.max(1, Date.now() - this.sessionStartedAtMs) : 1000;
    const driverResult: SmokeDriverRunResult = {
      launched: true,
      windowFound: true,
      windowTitle: this.state.windowTitle ?? undefined,
      processExitedEarly:
        this.state.status === 'error' ||
        (this.state.status === 'exited' && typeof this.sessionExitCode === 'number' && this.sessionExitCode !== 0),
      exitCode: this.sessionExitCode,
      errorDialog: this.sessionErrorDialog,
      hungDetected: !anyNonUniform,
      frozenScreen: false,
      stepsAdvanced: Math.max(committedFrames.length, this.sessionInputCount),
      durationMs,
      inputMode:
        this.sessionLastInputMode === 'foreground_fallback' || this.sessionLastInputMode === 'foreground_forced'
          ? 'foreground_fallback'
          : 'background',
      inputIgnoredBackground: this.sessionInputIgnoredBackground,
      frames: committedFrames.map(({ label, step, path: framePath, hash, width, height }) => ({
        label, step, path: framePath, hash, width, height,
      })),
      captureMethod:
        this.state.captureMethod === 'wgc' ||
        this.state.captureMethod === 'printwindow' ||
        this.state.captureMethod === 'copyfromscreen' ||
        this.state.captureMethod === 'black_fallback'
          ? this.state.captureMethod
          : 'printwindow',
      configButtonClicked: committedFrames.some((f) => f.label === 'config'),
      observedDialogueScreen: committedFrames.some((f) => isDialogueFrameLabel(f.label)),
      textractorLines: [],
      visionClickAttempted: this.sessionInputCount > 0,
    };

    const evaluated = evaluateSmokeRules({
      driverResult,
      workspace: this.workspace,
      targetLang: options.profile.targetLang,
      textractorConfigured: false,
      visionEnabled,
      visionSkippedByParam,
      smokeMode: effectiveSmokeMode,
      verifyUiLocalization,
      ...(this.activeIsPreTranslateProbe ? { probeMode: 'pre_translate' as const, extraSampleTargets: sampleTranslations } : {}),
      visionInspection,
    });

    appendStaticFontCoverageWarning(this.workspace, options.profile.targetLang, evaluated.findings, false);

    const prevReport = readSmokeReport(this.workspace);
    const maxRepairRounds = effectiveCfg.maxRepairRounds;
    const uiStopLossEligible =
      verifyUiLocalization && (effectiveSmokeMode === 'boot' || effectiveSmokeMode === 'auto');
    const untranslatedUiOnlyFailure =
      uiStopLossEligible && isUntranslatedUiOnlyErrors(evaluated.findings);

    let repairRound = 0;
    let repairLimitReached = false;
    let uiStopLossDowngradedCount = 0;

    if (untranslatedUiOnlyFailure) {
      let prevUiRepairRound = 0;
      if (prevReport) {
        const positivePrevRound =
          typeof prevReport.repairRound === 'number' && Number.isInteger(prevReport.repairRound) && prevReport.repairRound > 0
            ? prevReport.repairRound
            : null;
        const prevFailedUntranslatedUiOnly =
          !prevReport.ok && Array.isArray(prevReport.findings) && isUntranslatedUiOnlyErrors(prevReport.findings);
        const prevAlreadyHitUiStopLoss = Boolean(
          prevReport.repairLimitReached &&
            prevReport.verifyUiLocalization &&
            (prevReport.smokeMode === 'boot' || prevReport.smokeMode === 'auto' || !prevReport.smokeMode)
        );
        if (prevFailedUntranslatedUiOnly) prevUiRepairRound = positivePrevRound ?? 1;
        else if (prevAlreadyHitUiStopLoss) prevUiRepairRound = positivePrevRound ?? maxRepairRounds;
      }

      repairRound = prevUiRepairRound + 1;
      if (maxRepairRounds > 0 && repairRound >= maxRepairRounds) {
        repairLimitReached = true;
        for (const finding of evaluated.findings) {
          if (finding.severity === 'error' && isUntranslatedUiVisionFinding(finding)) {
            finding.severity = 'warning';
            finding.message = `${finding.message}（已达 UI 汉化自修止损上限 ${repairRound}/${maxRepairRounds} 轮，已自动降级为 warning；请将剩余少量次要 UI 文案记录至 NOTES.md 并立即转入 direct_scene 正片中文对话验证）`;
            finding.evidence = {
              ...(finding.evidence ?? {}),
              originalSeverity: 'error',
              downgradedByUiStopLoss: true,
              repairRound,
              maxRepairRounds,
            };
            uiStopLossDowngradedCount++;
          }
        }
      }
    }

    const visionDefectsForReport: SmokeVisionDefect[] = (visionInspection?.defects ?? []).map((d) =>
      uiStopLossDowngradedCount > 0 && d.severity === 'error' && isUntranslatedUiVisionDefectKind(d.kind)
        ? { ...d, severity: 'warning' }
        : d
    );

    const errorFindings = evaluated.findings.filter((f) => f.severity === 'error');
    const warningFindings = evaluated.findings.filter((f) => f.severity === 'warning');
    const ok = errorFindings.length === 0;
    const createdAt = isoNowSeconds();
    const adapterVerifyDigest = readAdapterVerifyDigest(this.workspace);
    const resolvedVisionStatus = visionEnabled ? (visionInspection?.status ?? 'skipped') : 'skipped';
    const stages = mergeSmokeStages({
      workspace: this.workspace,
      prevReport,
      currentManifestSha256: this.activeManifestSha256,
      currentIsProbeManifest: this.activeIsPreTranslateProbe,
      currentAdapterVerifyDigest: adapterVerifyDigest,
      currentProbeEngine: this.activeProbeInfo?.engine ?? this.activeEngine ?? undefined,
      smokeMode: effectiveSmokeMode,
      stageEntry: {
        ok,
        errorCount: errorFindings.length,
        warningCount: warningFindings.length,
        stepsAdvanced: driverResult.stepsAdvanced,
        durationMs,
        visionStatus: resolvedVisionStatus,
        createdAt,
        ...(this.activeSceneJumpOverlay ? { sceneJumpOverlay: this.activeSceneJumpOverlay } : {}),
      },
    });

    const bootOnlyDialogueReminder =
      ok &&
      effectiveSmokeMode === 'boot' &&
      !stages?.direct_scene?.ok &&
      !committedFrames.some((f) => isDialogueFrameLabel(f.label))
        ? this.activeScriptOverlayMode !== 'loose_files'
          ? `（提示：本次仅提交了 boot 轨标题/设置帧；当前引擎 scriptOverlayMode="${this.activeScriptOverlayMode}"，发送角色确认表前请通过 smokeMode="direct_scene" + preTranslateProbe=true + sceneJumpOverlay 补跑一轮正片中文对话抽检）`
          : '（提示：本次仅提交了 boot 轨标题/设置帧，发送角色确认表前仍需通过 sceneJumpOverlay 补跑一轮 direct_scene 正片中文对话抽检）'
        : '';
    const uiStopLossSummaryNote =
      ok && repairLimitReached && uiStopLossDowngradedCount > 0
        ? `；已触发 UI 汉化自修止损（第 ${repairRound}/${maxRepairRounds} 轮），已将剩余 ${uiStopLossDowngradedCount} 条 untranslated_ui_* 缺陷降级为 warning，请将剩余少量次要 UI 文案记录到 NOTES.md 并立即转入 direct_scene 正片中文对话验证`
        : '';
    const summary = ok
      ? `交互式观察帧冒烟验收通过（vn_smoke_live，引擎 ${this.activeEngine ?? 'patched'}${uiStopLossSummaryNote}）：0 error，${warningFindings.length} warning，核验 ${committedFrames.length} 帧（视觉：${resolvedVisionStatus}）${bootOnlyDialogueReminder}。`
      : untranslatedUiOnlyFailure
        ? `交互式观察帧冒烟验收失败（vn_smoke_live，UI 汉化自修第 ${repairRound}/${maxRepairRounds} 轮）：${errorFindings.length} error（${errorFindings.map((f) => f.ruleId).join(', ')}），${warningFindings.length} warning。`
        : `交互式观察帧冒烟验收失败（vn_smoke_live）：${errorFindings.length} error（${errorFindings.map((f) => f.ruleId).join(', ')}），${warningFindings.length} warning。`;

    const report: SmokeReport = {
      schema: 1,
      createdAt,
      ...(this.activeIsPreTranslateProbe ? { phase: 'pre_translate' as const } : {}),
      mode: 'manifest',
      smokeMode: effectiveSmokeMode,
      ...(adapterVerifyDigest ? { adapterVerifyDigest } : {}),
      ...(this.activeProbeInfo ? { preTranslateProbe: this.activeProbeInfo } : {}),
      patchManifestPath: this.activeManifestPath,
      patchManifestSha256: this.activeManifestSha256,
      ...(this.activeSceneJumpOverlay
        ? {
            sceneJumpOverlay: this.activeSceneJumpOverlay,
            ...(this.activeSceneJumpFiles ? { sceneJumpFiles: this.activeSceneJumpFiles } : {}),
          }
        : {}),
      stages,
      targetExe: this.activeExeRel || this.state.exeRel || '',
      targetArch: this.activeExeArch,
      usedLocaleEmulator: this.sessionUsedLocaleEmulator,
      usedTextractor: false,
      inputMode: driverResult.inputMode,
      durationMs,
      stepsAdvanced: driverResult.stepsAdvanced,
      ...(verifyUiLocalization
        ? {
            verifyUiLocalization: true,
            configFrameCaptured: committedFrames.some((f) => f.label === 'config'),
          }
        : {}),
      repairRound,
      maxRepairRounds,
      repairLimitReached,
      ok,
      ...(!ok ? { failureKind: 'patch' as const } : {}),
      errorCount: errorFindings.length,
      warningCount: warningFindings.length,
      findings: evaluated.findings,
      ...(evaluated.crash ? { crash: evaluated.crash } : {}),
      textractor: evaluated.textractorSummary,
      screenshots: committedFrames,
      ...(evaluated.unverifiedRender ? { unverifiedRender: true } : {}),
      vision: buildVisionReportSection({
        visionEnabled,
        visionSkippedByParam,
        visionInspection,
        defectsOverride: visionDefectsForReport,
        clickAttempted: this.sessionInputCount > 0,
      }),
      summary,
    };

    const reportPath = writeSmokeReport(this.workspace, report);
    this.state = {
      ...this.state,
      reportCommitted: true,
    };
    this.emitState();
    return { report, reportPath };
  }

  async setMuted(muted: boolean): Promise<LiveSmokeState> {
    const targetMuted = Boolean(muted);
    const driver = this.driver;
    let resolvedMuted = targetMuted;
    if (driver && this.state.status === 'running') {
      this.touchIdleTimer();
      if (typeof driver.setMuted === 'function') {
        const res = await this.enqueue(async () => {
          if (!this.driver || this.driver !== driver || this.state.status !== 'running') {
            return null;
          }
          return driver.setMuted!(targetMuted);
        });
        if (res && typeof res.muted === 'boolean') {
          resolvedMuted = res.muted;
        }
      }
    }
    this.state = {
      ...this.state,
      muted: resolvedMuted,
    };
    this.emitState();
    return this.getState();
  }

  addViewer(listener: (frame: LiveSmokeFrame) => void): () => void {
    this.viewers.add(listener);
    if (this.latestFrame) {
      try {
        listener(this.latestFrame);
      } catch {
        // ignore
      }
    }
    this.syncStreamLoop();
    return () => {
      this.viewers.delete(listener);
      this.syncStreamLoop();
    };
  }

  private async stopInternal(
    reason?: string,
    options: { preserveForensics?: boolean; keepBoundedPreserved?: boolean } = {}
  ): Promise<LiveSmokeState> {
    this.clearTimers();
    const driver = this.driver;
    this.driver = null;
    this.driverUnsubExit?.();
    this.driverUnsubExit = null;

    if (driver) {
      try {
        await driver.stop();
      } catch {
        // ignore stop error
      }
    }
    this.cleanupSandbox();
    if (!options.preserveForensics && !options.keepBoundedPreserved) {
      cleanupAllPreservedSandboxes(this.workspace);
    }
    this.latestFrame = null;
    this.sessionUsedLocaleEmulator = false;
    this.activeSmokeMode = null;
    this.activeSceneJumpOverlayHandled = false;
    this.activeSceneJumpOverlayConsumed = [];
    this.bootInteractionSteps = 0;
    if (!options.preserveForensics) {
      this.state = createBaseLiveSmokeState({
        error: reason || null,
        viewerCount: this.viewers.size,
        muted: this.resolveDefaultMuted(),
      });
      this.emitState();
    }
    return this.getState();
  }

  async stop(reason?: string): Promise<LiveSmokeState> {
    return this.stopInternal(reason, { preserveForensics: false, keepBoundedPreserved: false });
  }

  dispose(): void {
    void this.stop();
  }
}
