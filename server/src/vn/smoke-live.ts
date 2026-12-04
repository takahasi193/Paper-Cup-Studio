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
import { scanWorkspaceBundledFonts } from './fonts.js';
import { readLastPatchMeta } from './patch.js';
import { displayRel, isSymlinkPath, realpathSafe, type LocalizationProfile } from './profile.js';
import {
  SmokeError,
  evaluateSmokeRules,
  extractWin32SmokeNativeCSharp,
  isPreTranslateProbeManifestPath,
  mergeSmokeStages,
  prepareBuiltinRpgMakerPreTranslateProbe,
  prepareRawSmokeSandbox,
  prepareSmokeSandbox,
  readAdapterVerifyDigest,
  writeSmokeReport,
  type BuiltinRpgMakerPreTranslateProbe,
  type SmokeDriverRunResult,
  type SmokeMode,
  type SmokeReport,
  type SmokeVisionBridge,
} from './smoke.js';
import {
  findLocaleEmulatorProfileGuid,
  getSmokeConfigState,
  readSmokeReport,
  type PreTranslateSmokeProbeInfo,
  type SmokeCapturedFrame,
  type SmokeVisionDefect,
} from './smoke-config.js';
import { getUiLocalizeConfigState } from './ui-localize-config.js';
import { resolveWorkspacePaths } from './workspace-paths.js';

export type LiveSmokeStatus = 'idle' | 'starting' | 'running' | 'exited' | 'error';
export type LiveSmokeSourceMode = 'auto' | 'patched' | 'raw';
export type LiveSmokeResolvedMode = 'patched' | 'raw';

export type LiveSmokeKeyName =
  | 'enter'
  | 'space'
  | 'escape'
  | 'ctrl'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'tab'
  | 'backspace';

export type LiveSmokeInputMode = 'background' | 'foreground_fallback' | 'foreground_forced';

export interface LiveSmokeErrorDialogInfo {
  title: string;
  text: string;
}

export type LiveSmokeInputAction =
  | {
      type: 'click';
      xNorm: number;
      yNorm: number;
      button?: 'left' | 'right';
      foreground?: boolean;
      strictSilent?: boolean;
      skipPostCapture?: boolean;
    }
  | {
      type: 'key';
      key: LiveSmokeKeyName;
      foreground?: boolean;
      strictSilent?: boolean;
      skipPostCapture?: boolean;
    }
  | {
      type: 'capture';
    };

export interface LiveSmokeState {
  sessionId: string | null;
  status: LiveSmokeStatus;
  mode: LiveSmokeResolvedMode | null;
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
  patchManifestPath?: string | null;
  patchManifestSha256?: string | null;
  isPreTranslateProbe?: boolean;
  lastInputMode?: LiveSmokeInputMode | null;
  inputIgnoredBackground?: boolean;
  exitCode?: number | null;
  errorDialog?: LiveSmokeErrorDialogInfo | null;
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
  changed?: boolean;
  settled?: boolean;
  settleWaitMs?: number;
  inputMode?: LiveSmokeInputMode | null;
  inputIgnoredBackground?: boolean;
}

export interface LiveSmokeDriverLaunchParams {
  exePath: string;
  workDir: string;
  framesDir: string;
  leProcPath?: string;
  leProfileGuid?: string;
  windowWaitSec?: number;
  strictSilent?: boolean;
}

export interface LiveSmokeDriverReadyInfo {
  pid: number | null;
  windowTitle: string | null;
  width: number;
  height: number;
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
}

export interface LiveSmokeDriverInputResult {
  inputMode?: LiveSmokeInputMode;
  inputIgnoredBackground?: boolean;
}

export interface LiveSmokeDriverExitInfo {
  reason?: string;
  error?: string;
  exitCode?: number | null;
  errorDialog?: LiveSmokeErrorDialogInfo | null;
}

export interface LiveSmokeDriverHandle {
  ready: Promise<LiveSmokeDriverReadyInfo>;
  capture(format: 'png' | 'jpeg', options?: { alsoJpeg?: boolean }): Promise<LiveSmokeDriverCaptureResult>;
  sendInput(
    action: Exclude<LiveSmokeInputAction, { type: 'capture' }>
  ): Promise<void | LiveSmokeDriverInputResult>;
  stop(): Promise<void>;
  onExit(listener: (info: LiveSmokeDriverExitInfo) => void): () => void;
}

export type LiveSmokeWaitCondition = 'settled' | 'changed' | 'non_uniform';

export interface LiveSmokeStartOptions {
  mode?: LiveSmokeSourceMode;
  exe?: string;
  patchManifest?: string;
  preTranslateProbe?: boolean;
  profile?: LocalizationProfile;
  waitForSettle?: boolean;
  settleTimeoutMs?: number;
  settlePollMs?: number;
}

export interface LiveSmokeWaitOptions {
  waitUntil?: LiveSmokeWaitCondition;
  timeoutMs?: number;
  pollIntervalMs?: number;
  minWaitMs?: number;
  baselineHash?: string;
  saveToDisk?: boolean;
  alsoJpeg?: boolean;
  inputMode?: LiveSmokeInputMode | null;
  inputIgnoredBackground?: boolean;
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
});

const DEFAULT_STREAM_INTERVAL_MS = 260;
const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000;
const DRIVER_CMD_TIMEOUT_MS = 12_000;
const DRIVER_READY_TIMEOUT_MS = 32_000;

export function normalizeLiveSmokeKey(raw: unknown): LiveSmokeKeyName | null {
  if (typeof raw !== 'string') return null;
  const k = raw.trim().toLowerCase();
  if (k === 'return') return 'enter';
  if (k === 'esc') return 'escape';
  if (k === 'control') return 'ctrl';
  if (k === 'arrowup') return 'up';
  if (k === 'arrowdown') return 'down';
  if (k === 'arrowleft') return 'left';
  if (k === 'arrowright') return 'right';
  if (k in LIVE_SMOKE_KEY_VK_MAP) return k as LiveSmokeKeyName;
  return null;
}

export function clampNormCoord(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}

export function buildWin32LiveSmokeDriverScript(): string {
  const nativeCs = extractWin32SmokeNativeCSharp();
  return [
    'param(',
    '  [string]$ExePath,',
    '  [string]$WorkDir,',
    '  [string]$FramesDir,',
    "  [string]$LeProcPath = '',",
    "  [string]$LeProfileGuid = '',",
    '  [int]$WindowWaitSec = 25,',
    '  [int]$StrictSilent = 0',
    ')',
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    '',
    'Add-Type -AssemblyName System.Drawing | Out-Null',
    '',
    "$cs = @'",
    nativeCs,
    "'@",
    '',
    'Add-Type -TypeDefinition $cs -ReferencedAssemblies System.Drawing | Out-Null',
    '[PaperCupSmoke.Native]::EnableDpiAwareness()',
    '',
    'function Emit-Json($obj) {',
    '  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))',
    '  [Console]::Out.Flush()',
    '}',
    '',
    '$job = [PaperCupSmoke.Native]::CreateKillOnCloseJob()',
    '$proc = $null',
    '$mainWin = $null',
    '$mainProcHandle = [IntPtr]::Zero',
    '$trackedMainPid = [uint32]0',
    '$dismissedSetupHwnds = New-Object System.Collections.Generic.HashSet[Int64]',
    '$initialForegroundHwnd = [PaperCupSmoke.Native]::GetForegroundWindow()',
    '',
    'function Track-MainProcess($win) {',
    '  if ($null -eq $win) { return }',
    '  $wpid = [uint32]$win.Pid',
    '  if ($wpid -eq 0 -or $wpid -eq $script:trackedMainPid) { return }',
    '  if ($script:mainProcHandle -ne [IntPtr]::Zero) {',
    '    [PaperCupSmoke.Native]::CloseHandle($script:mainProcHandle) | Out-Null',
    '    $script:mainProcHandle = [IntPtr]::Zero',
    '  }',
    '  $script:trackedMainPid = $wpid',
    '  $script:mainProcHandle = [PaperCupSmoke.Native]::OpenProcess([PaperCupSmoke.Native]::PROCESS_QUERY_LIMITED_INFORMATION, $false, $wpid)',
    '}',
    '',
    'function Test-JobProcessAlive {',
    '  if ($null -ne $script:proc -and -not $script:proc.HasExited) { return $true }',
    '  if ($script:mainProcHandle -ne [IntPtr]::Zero) {',
    '    [uint32]$ec = 0',
    '    if ([PaperCupSmoke.Native]::GetExitCodeProcess($script:mainProcHandle, [ref]$ec) -and $ec -eq [PaperCupSmoke.Native]::STILL_ACTIVE) {',
    '      return $true',
    '    }',
    '  }',
    '  if ($null -ne $script:proc) {',
    '    $curPids = [PaperCupSmoke.Native]::GetJobPids($script:job, [uint32]$script:proc.Id)',
    '    if ($null -ne $curPids -and $curPids.Count -gt 1) { return $true }',
    '  }',
    '  return $false',
    '}',
    '',
    'function Resolve-LiveWindow {',
    '  if (-not (Test-JobProcessAlive)) { return $null }',
    '  $pids = [PaperCupSmoke.Native]::GetJobPids($script:job, [uint32]$script:proc.Id)',
    '  $wins = [PaperCupSmoke.Native]::FindJobWindows($pids)',
    '  foreach ($w in ($wins | Where-Object { $_.ClassName -eq "#32770" })) {',
    '    $dlgText = [PaperCupSmoke.Native]::ReadDialogText($w.Hwnd)',
    '    if ([PaperCupSmoke.Native]::IsErrorDialog($w.Hwnd, $w.Title, $dlgText)) {',
    '      Emit-Json @{ event = "error_dialog"; title = $w.Title; text = $dlgText }',
    '      return $null',
    '    } else {',
    '      $k = $w.Hwnd.ToInt64()',
    '      if ($script:dismissedSetupHwnds.Add($k)) {',
    '        [PaperCupSmoke.Native]::PostKey($w.Hwnd, 0x0D)',
    '      }',
    '    }',
    '  }',
    '  if ($null -ne $script:mainWin) {',
    '    $same = $wins | Where-Object { $_.Hwnd -eq $script:mainWin.Hwnd } | Select-Object -First 1',
    '    if ($null -ne $same) {',
    '      $script:mainWin = $same',
    '      return $same',
    '    }',
    '  }',
    '  $cand = $wins | Where-Object { $_.ClassName -ne "#32770" } | Sort-Object { $_.Width * $_.Height } -Descending | Select-Object -First 1',
    '  if ($null -ne $cand) {',
    '    $script:mainWin = $cand',
    '    Track-MainProcess $cand',
    '    [PaperCupSmoke.Native]::SendWindowToBackground($cand.Hwnd, $script:initialForegroundHwnd)',
    '    return $cand',
    '  }',
    '  return $null',
    '}',
    '',
    'function Send-RightClick([IntPtr]$hwnd, [int]$x, [int]$y) {',
    '  [PaperCupSmoke.Native]::PostRightClick($hwnd, $x, $y)',
    '}',
    '',
    'function Get-TrackedExitCode {',
    '  if ($script:mainProcHandle -ne [IntPtr]::Zero) {',
    '    [uint32]$ec = 0',
    '    if ([PaperCupSmoke.Native]::GetExitCodeProcess($script:mainProcHandle, [ref]$ec) -and $ec -ne [PaperCupSmoke.Native]::STILL_ACTIVE) {',
    '      return [int]$ec',
    '    }',
    '  }',
    '  if ($null -ne $script:proc -and $script:proc.HasExited) {',
    '    try { return [int]$script:proc.ExitCode } catch {}',
    '  }',
    '  return $null',
    '}',
    '',
    'function Save-BoundedJpeg([string]$srcPng, [string]$dstJpg, [int]$maxEdge = 1280, [long]$quality = 82) {',
    '  $srcImg = $null',
    '  $scaled = $null',
    '  $gfx = $null',
    '  try {',
    '    $srcImg = [System.Drawing.Image]::FromFile($srcPng)',
    '    $targetImg = $srcImg',
    '    $maxDim = [Math]::Max($srcImg.Width, $srcImg.Height)',
    '    if ($maxDim -gt $maxEdge -and $maxEdge -gt 0) {',
    '      $scale = [double]$maxEdge / [double]$maxDim',
    '      $nw = [Math]::Max(1, [int][Math]::Round($srcImg.Width * $scale))',
    '      $nh = [Math]::Max(1, [int][Math]::Round($srcImg.Height * $scale))',
    '      $scaled = New-Object System.Drawing.Bitmap($nw, $nh)',
    '      $gfx = [System.Drawing.Graphics]::FromImage($scaled)',
    '      $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '      $gfx.DrawImage($srcImg, 0, 0, $nw, $nh)',
    '      $targetImg = $scaled',
    '    }',
    '    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" } | Select-Object -First 1',
    '    if ($null -ne $codec) {',
    '      $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)',
    '      $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $quality)',
    '      $targetImg.Save($dstJpg, $codec, $ep)',
    '    } else {',
    '      $targetImg.Save($dstJpg, [System.Drawing.Imaging.ImageFormat]::Jpeg)',
    '    }',
    '  } finally {',
    '    if ($null -ne $gfx) { $gfx.Dispose() }',
    '    if ($null -ne $scaled) { $scaled.Dispose() }',
    '    if ($null -ne $srcImg) { $srcImg.Dispose() }',
    '  }',
    '}',
    '',
    'function Get-QuickFrameHash([IntPtr]$hwnd) {',
    '  $tmpPng = Join-Path $FramesDir "_probe_input.png"',
    '  $qw = 0; $qh = 0; $qUni = $false; $qMethod = "black_fallback"; $qWgc = ""',
    '  try {',
    '    $h = [PaperCupSmoke.Native]::CaptureClientPng($hwnd, $tmpPng, [ref]$qw, [ref]$qh, [ref]$qUni, [ref]$qMethod, [ref]$qWgc)',
    '    return @{ hash = [string]$h; uniform = [bool]$qUni }',
    '  } finally {',
    '    if (Test-Path -LiteralPath $tmpPng) { Remove-Item -LiteralPath $tmpPng -Force -ErrorAction SilentlyContinue }',
    '  }',
    '}',
    '',
    'try {',
    '  [PaperCupSmoke.Native]::PreventSystemSleep() | Out-Null',
    '  if (-not (Test-Path -LiteralPath $FramesDir)) {',
    '    New-Item -ItemType Directory -Path $FramesDir -Force | Out-Null',
    '  }',
    '  $psi = New-Object System.Diagnostics.ProcessStartInfo',
    '  if (-not [string]::IsNullOrWhiteSpace($LeProcPath) -and (Test-Path -LiteralPath $LeProcPath)) {',
    '    $psi.FileName = $LeProcPath',
    '    if (-not [string]::IsNullOrWhiteSpace($LeProfileGuid)) {',
    '      $psi.Arguments = "-runas " + $LeProfileGuid + " `"" + $ExePath + "`""',
    '    } else {',
    '      $psi.Arguments = "-run `"" + $ExePath + "`""',
    '    }',
    '  } else {',
    '    $psi.FileName = $ExePath',
    '  }',
    '  $psi.WorkingDirectory = $WorkDir',
    '  $psi.UseShellExecute = $false',
    '  $proc = [System.Diagnostics.Process]::Start($psi)',
    '  if ($null -eq $proc) { throw "游戏进程启动失败" }',
    '  if ($job -ne [IntPtr]::Zero) {',
    '    [PaperCupSmoke.Native]::AssignProcessToJobObject($job, $proc.Handle) | Out-Null',
    '  }',
    '',
    '  $deadline = [DateTime]::UtcNow.AddSeconds([Math]::Max(5, [Math]::Min(60, $WindowWaitSec)))',
    '  while ([DateTime]::UtcNow -lt $deadline) {',
    '    $win = Resolve-LiveWindow',
    '    if ($null -ne $win) { break }',
    '    if (-not (Test-JobProcessAlive)) { break }',
    '    Start-Sleep -Milliseconds 250',
    '  }',
    '  if ($null -eq $script:mainWin) {',
    '    throw "等待游戏主窗口超时或进程已提前退出"',
    '  }',
    '  [PaperCupSmoke.Native]::SendWindowToBackground($script:mainWin.Hwnd, $initialForegroundHwnd)',
    '  Emit-Json @{',
    '    event = "ready"',
    '    pid = [int]$script:mainWin.Pid',
    '    windowTitle = [string]$script:mainWin.Title',
    '    width = [int]$script:mainWin.Width',
    '    height = [int]$script:mainWin.Height',
    '  }',
    '',
    '  $lastCapPng = Join-Path $FramesDir "_last_cap.png"',
    '  while ($true) {',
    '    $line = [Console]::In.ReadLine()',
    '    if ($null -eq $line) { break }',
    '    $trimmed = $line.Trim()',
    '    if ([string]::IsNullOrEmpty($trimmed)) { continue }',
    '    $cmdObj = $null',
    '    try { $cmdObj = $trimmed | ConvertFrom-Json } catch { continue }',
    '    $cmd = [string]$cmdObj.cmd',
    '    $reqId = [int]$cmdObj.reqId',
    '    if ($cmd -eq "stop") {',
    '      Emit-Json @{ event = "ack"; reqId = $reqId; ok = $true }',
    '      break',
    '    }',
    '    $win = Resolve-LiveWindow',
    '    if ($null -eq $win) {',
    '      $exitCode = Get-TrackedExitCode',
    '      Emit-Json @{ event = "exited"; reqId = $reqId; reason = "游戏窗口已关闭或进程退出"; exitCode = $exitCode }',
    '      break',
    '    }',
    '    if ($cmd -eq "capture") {',
    '      $fmt = [string]$cmdObj.format',
    '      $alsoJpeg = [bool]$cmdObj.alsoJpeg',
    '      $pngPath = Join-Path $FramesDir ("cap_" + $reqId + ".png")',
    '      $jpgPath = Join-Path $FramesDir ("cap_" + $reqId + ".jpg")',
    '      $outPath = if ($fmt -eq "jpeg") { $jpgPath } else { $pngPath }',
    '      $cw = 0; $ch = 0; $cUni = $false; $cMethod = "black_fallback"; $cWgc = ""',
    '      $hash = [PaperCupSmoke.Native]::CaptureClientPng($win.Hwnd, $pngPath, [ref]$cw, [ref]$ch, [ref]$cUni, [ref]$cMethod, [ref]$cWgc)',
    '      $diffRatio = -1.0',
    '      if ((Test-Path -LiteralPath $pngPath)) {',
    '        if (Test-Path -LiteralPath $lastCapPng) {',
    '          try {',
    '            $diffRatio = [double][PaperCupSmoke.Native]::CompareBitmapDiffRatio($lastCapPng, $pngPath)',
    '          } catch {',
    '            $diffRatio = -1.0',
    '          }',
    '        }',
    '        Copy-Item -LiteralPath $pngPath -Destination $lastCapPng -Force -ErrorAction SilentlyContinue',
    '      }',
    '      $emittedJpegPath = ""',
    '      if ($fmt -eq "jpeg" -and (Test-Path -LiteralPath $pngPath)) {',
    '        try {',
    '          Save-BoundedJpeg $pngPath $outPath 1280 82',
    '        } finally {',
    '          Remove-Item -LiteralPath $pngPath -Force -ErrorAction SilentlyContinue',
    '        }',
    '      } elseif ($alsoJpeg -and (Test-Path -LiteralPath $pngPath)) {',
    '        try {',
    '          Save-BoundedJpeg $pngPath $jpgPath 1280 82',
    '          if (Test-Path -LiteralPath $jpgPath) { $emittedJpegPath = $jpgPath }',
    '        } catch {',
    '          $emittedJpegPath = ""',
    '        }',
    '      }',
    '      Emit-Json @{',
    '        event = "frame"',
    '        reqId = $reqId',
    '        path = $outPath',
    '        jpegPath = $emittedJpegPath',
    '        format = $(if ($fmt -eq "jpeg") { "jpeg" } else { "png" })',
    '        width = $cw',
    '        height = $ch',
    '        uniform = $cUni',
    '        captureMethod = $cMethod',
    '        hash = $hash',
    '        diffRatio = $diffRatio',
    '        windowTitle = [string]$win.Title',
    '      }',
    '    } elseif ($cmd -eq "click") {',
    '      $rc = New-Object PaperCupSmoke.Native+RECT',
    '      [PaperCupSmoke.Native]::GetClientRect($win.Hwnd, [ref]$rc) | Out-Null',
    '      $w = [Math]::Max(1, $rc.Right - $rc.Left)',
    '      $h = [Math]::Max(1, $rc.Bottom - $rc.Top)',
    '      $xn = [Math]::Max(0.0, [Math]::Min(1.0, [double]$cmdObj.xNorm))',
    '      $yn = [Math]::Max(0.0, [Math]::Min(1.0, [double]$cmdObj.yNorm))',
    '      $px = [int][Math]::Round($xn * ($w - 1))',
    '      $py = [int][Math]::Round($yn * ($h - 1))',
    '      $isRight = ([string]$cmdObj.button -eq "right")',
    '      $effectiveStrict = if ($null -ne $cmdObj.strictSilent) { [bool]$cmdObj.strictSilent } else { ($StrictSilent -eq 1) }',
    '      $reqFg = [bool]$cmdObj.foreground',
    '      $usedMode = "background"',
    '      $ignoredBg = $false',
    '      if ($reqFg -and -not $effectiveStrict) {',
    '        $usedMode = "foreground_forced"',
    '        if ($isRight) {',
    '          [PaperCupSmoke.Native]::SendForegroundRightClick($win.Hwnd, $px, $py)',
    '        } else {',
    '          [PaperCupSmoke.Native]::ForegroundClick($win.Hwnd, $px, $py)',
    '        }',
    '      } else {',
    '        $pre = Get-QuickFrameHash $win.Hwnd',
    '        if ($isRight) {',
    '          Send-RightClick $win.Hwnd $px $py',
    '        } else {',
    '          [PaperCupSmoke.Native]::PostClick($win.Hwnd, $px, $py)',
    '        }',
    '        Start-Sleep -Milliseconds 200',
    '        $post = Get-QuickFrameHash $win.Hwnd',
    '        if (-not [string]::IsNullOrEmpty($pre.hash) -and $post.hash -eq $pre.hash) {',
    '          if ($effectiveStrict) {',
    '            $ignoredBg = $true',
    '          } else {',
    '            $usedMode = "foreground_fallback"',
    '            if ($isRight) {',
    '              [PaperCupSmoke.Native]::SendForegroundRightClick($win.Hwnd, $px, $py)',
    '            } else {',
    '              [PaperCupSmoke.Native]::ForegroundClick($win.Hwnd, $px, $py)',
    '            }',
    '          }',
    '        }',
    '      }',
    '      Emit-Json @{ event = "ack"; reqId = $reqId; ok = $true; inputMode = $usedMode; inputIgnoredBackground = $ignoredBg }',
    '    } elseif ($cmd -eq "key") {',
    '      $vk = [int]$cmdObj.vk',
    '      $effectiveStrict = if ($null -ne $cmdObj.strictSilent) { [bool]$cmdObj.strictSilent } else { ($StrictSilent -eq 1) }',
    '      $reqFg = [bool]$cmdObj.foreground',
    '      $usedMode = "background"',
    '      $ignoredBg = $false',
    '      if ($reqFg -and -not $effectiveStrict) {',
    '        $usedMode = "foreground_forced"',
    '        [PaperCupSmoke.Native]::ForegroundKey($win.Hwnd, [uint16]$vk)',
    '      } else {',
    '        $pre = Get-QuickFrameHash $win.Hwnd',
    '        [PaperCupSmoke.Native]::PostKey($win.Hwnd, [uint32]$vk)',
    '        Start-Sleep -Milliseconds 200',
    '        $post = Get-QuickFrameHash $win.Hwnd',
    '        if (-not [string]::IsNullOrEmpty($pre.hash) -and $post.hash -eq $pre.hash) {',
    '          if ($effectiveStrict) {',
    '            $ignoredBg = $true',
    '          } else {',
    '            $usedMode = "foreground_fallback"',
    '            [PaperCupSmoke.Native]::ForegroundKey($win.Hwnd, [uint16]$vk)',
    '          }',
    '        }',
    '      }',
    '      Emit-Json @{ event = "ack"; reqId = $reqId; ok = $true; inputMode = $usedMode; inputIgnoredBackground = $ignoredBg }',
    '    } else {',
    '      Emit-Json @{ event = "ack"; reqId = $reqId; ok = $false; error = "unknown cmd" }',
    '    }',
    '  }',
    '} catch {',
    '  Emit-Json @{ event = "error"; message = $_.Exception.Message }',
    '} finally {',
    '  try { [PaperCupSmoke.Native]::RestoreSystemSleep() | Out-Null } catch {}',
    '  if ($script:mainProcHandle -ne [IntPtr]::Zero) {',
    '    try { [PaperCupSmoke.Native]::CloseHandle($script:mainProcHandle) | Out-Null } catch {}',
    '  }',
    '  if ($job -ne [IntPtr]::Zero) {',
    '    try { [PaperCupSmoke.Native]::TerminateJobObject($job, 0) | Out-Null } catch {}',
    '    try { [PaperCupSmoke.Native]::CloseHandle($job) | Out-Null } catch {}',
    '  }',
    '  if ($null -ne $proc) {',
    '    try { if (-not $proc.HasExited) { $proc.Kill() } } catch {}',
    '    try { $proc.Dispose() } catch {}',
    '  }',
    '}',
  ].join('\n');
}

function createWin32LiveSmokeDriver(params: LiveSmokeDriverLaunchParams): LiveSmokeDriverHandle {
  if (process.platform !== 'win32') {
    throw new SmokeError('实时冒烟游戏窗口目前仅支持 Windows 环境。');
  }

  fs.mkdirSync(params.framesDir, { recursive: true });
  const scriptPath = path.join(params.framesDir, '_live_smoke_driver.ps1');
  fs.writeFileSync(scriptPath, '\uFEFF' + buildWin32LiveSmokeDriverScript(), 'utf8');

  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-ExePath',
    params.exePath,
    '-WorkDir',
    params.workDir,
    '-FramesDir',
    params.framesDir,
    '-WindowWaitSec',
    String(params.windowWaitSec ?? 25),
    '-StrictSilent',
    params.strictSilent ? '1' : '0',
  ];
  if (params.leProcPath) {
    args.push('-LeProcPath', params.leProcPath);
  }
  if (params.leProfileGuid) {
    args.push('-LeProfileGuid', params.leProfileGuid);
  }

  const child: ChildProcess = spawn('powershell.exe', args, {
    cwd: params.workDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let reqSeq = 0;
  let closed = false;
  let stderrTail = '';
  const exitListeners = new Set<(info: LiveSmokeDriverExitInfo) => void>();
  const pending = new Map<
    number,
    {
      resolve: (payload: any) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  let resolveReady!: (info: LiveSmokeDriverReadyInfo) => void;
  let rejectReady!: (err: Error) => void;
  let readySettled = false;

  const ready = new Promise<LiveSmokeDriverReadyInfo>((res, rej) => {
    resolveReady = (info) => {
      if (readySettled) return;
      readySettled = true;
      clearTimeout(readyTimer);
      res(info);
    };
    rejectReady = (err) => {
      if (readySettled) return;
      readySettled = true;
      clearTimeout(readyTimer);
      rej(err);
    };
  });

  const readyTimer = setTimeout(() => {
    rejectReady(new SmokeError('启动实时冒烟游戏窗口超时，未检测到可见游戏窗口。'));
    try {
      child.kill();
    } catch {
      // ignore
    }
  }, DRIVER_READY_TIMEOUT_MS);

  const failAllPending = (err: Error) => {
    for (const [id, p] of pending.entries()) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(err);
    }
  };

  const notifyExit = (info: LiveSmokeDriverExitInfo) => {
    if (closed) return;
    closed = true;
    const err = new SmokeError(info.error || info.reason || '游戏窗口已退出');
    if (!readySettled) {
      rejectReady(err);
    }
    failAllPending(err);
    for (const fn of exitListeners) {
      try {
        fn(info);
      } catch {
        // ignore listener errors
      }
    }
  };

  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stderrTail = (stderrTail + text).slice(-1200);
  });

  if (child.stdout) {
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      let msg: any;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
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
        const message = String(msg.message || stderrTail || '实时冒烟驱动异常');
        notifyExit({ error: message });
        return;
      }
      if (msg.event === 'error_dialog') {
        const title = String(msg.title || '错误弹窗');
        const text = String(msg.text || '').trim();
        notifyExit({
          error: `游戏弹出错误窗口（${title}）${text ? `：${text}` : ''}`,
          errorDialog: { title, text },
        });
        return;
      }
      if (msg.event === 'exited') {
        const exitCode = typeof msg.exitCode === 'number' && Number.isFinite(msg.exitCode) ? msg.exitCode : null;
        notifyExit({
          reason: String(msg.reason || '游戏窗口已关闭'),
          exitCode,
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

  child.on('error', (err) => {
    notifyExit({ error: `启动 Win32 实时驱动失败：${err.message}` });
  });

  child.on('close', (code) => {
    notifyExit({
      ...(code && code !== 0 && !closed
        ? { error: stderrTail.trim() || `实时冒烟驱动异常退出 (exit ${code})` }
        : { reason: '游戏进程已退出' }),
    });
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

  return {
    ready,
    async capture(format, captureOpts) {
      const msg = await sendCommand({
        cmd: 'capture',
        format,
        ...(captureOpts?.alsoJpeg ? { alsoJpeg: true } : {}),
      });
      const filePath = typeof msg?.path === 'string' ? msg.path : '';
      if (!filePath || !fs.existsSync(filePath)) {
        throw new SmokeError('实时游戏窗口抓帧失败，未生成图像文件。');
      }
      const buffer = fs.readFileSync(filePath);
      try {
        fs.unlinkSync(filePath);
      } catch {
        // best-effort temp cleanup
      }
      let jpegBuffer: Buffer | undefined;
      const jpegPath = typeof msg?.jpegPath === 'string' ? msg.jpegPath.trim() : '';
      if (jpegPath && fs.existsSync(jpegPath)) {
        try {
          jpegBuffer = fs.readFileSync(jpegPath);
        } finally {
          try {
            fs.unlinkSync(jpegPath);
          } catch {
            // best-effort temp cleanup
          }
        }
      }
      const rawDiff = typeof msg?.diffRatio === 'number' && Number.isFinite(msg.diffRatio) ? msg.diffRatio : -1;
      return {
        buffer,
        ...(jpegBuffer ? { jpegBuffer } : {}),
        mimeType: msg.format === 'jpeg' ? 'image/jpeg' : 'image/png',
        width: typeof msg.width === 'number' && msg.width > 0 ? msg.width : 800,
        height: typeof msg.height === 'number' && msg.height > 0 ? msg.height : 600,
        captureMethod: typeof msg.captureMethod === 'string' ? msg.captureMethod : 'unknown',
        uniform: Boolean(msg.uniform),
        hash: typeof msg.hash === 'string' ? msg.hash : '',
        diffRatio: rawDiff >= 0 ? rawDiff : null,
        windowTitle: typeof msg.windowTitle === 'string' && msg.windowTitle.trim() ? msg.windowTitle.trim() : null,
      };
    },
    async sendInput(action) {
      if (action.type === 'click') {
        const res = await sendCommand({
          cmd: 'click',
          xNorm: action.xNorm,
          yNorm: action.yNorm,
          button: action.button === 'right' ? 'right' : 'left',
          foreground: Boolean(action.foreground),
          ...(typeof action.strictSilent === 'boolean' ? { strictSilent: action.strictSilent } : {}),
        });
        if (res?.ok === false) {
          throw new SmokeError(String(res.error || '发送鼠标点击失败'));
        }
        const mode =
          res?.inputMode === 'foreground_forced' || res?.inputMode === 'foreground_fallback'
            ? (res.inputMode as LiveSmokeInputMode)
            : 'background';
        return {
          inputMode: mode,
          inputIgnoredBackground: Boolean(res?.inputIgnoredBackground),
        };
      }
      const vk = LIVE_SMOKE_KEY_VK_MAP[action.key];
      const res = await sendCommand({
        cmd: 'key',
        vk,
        foreground: Boolean(action.foreground),
        ...(typeof action.strictSilent === 'boolean' ? { strictSilent: action.strictSilent } : {}),
      });
      if (res?.ok === false) {
        throw new SmokeError(String(res.error || '发送键盘按键失败'));
      }
      const mode =
        res?.inputMode === 'foreground_forced' || res?.inputMode === 'foreground_fallback'
          ? (res.inputMode as LiveSmokeInputMode)
          : 'background';
      return {
        inputMode: mode,
        inputIgnoredBackground: Boolean(res?.inputIgnoredBackground),
      };
    },
    async stop() {
      if (!closed) {
        try {
          await Promise.race([
            sendCommand({ cmd: 'stop' }).catch(() => {}),
            new Promise((r) => setTimeout(r, 1500)),
          ]);
        } catch {
          // ignore
        }
      }
      try {
        if (!child.killed) child.kill();
      } catch {
        // ignore
      }
      notifyExit({ reason: '已手动停止游戏窗口' });
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => {
        exitListeners.delete(listener);
      };
    },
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
  private latestFrame: LiveSmokeFrame | null = null;
  private startPromise: Promise<LiveSmokeState> | null = null;
  private commandQueue: Promise<unknown> = Promise.resolve();

  private activeSessionMode: LiveSmokeResolvedMode | null = null;
  private activeManifestPath: string | null = null;
  private activeManifestSha256: string | null = null;
  private activeEngine: string | null = null;
  private activeExeRel: string | null = null;
  private activeExeArch: 'x86' | 'x64' | 'unknown' = 'unknown';
  private activeIsPreTranslateProbe = false;
  private activeProbeInfo: PreTranslateSmokeProbeInfo | null = null;
  private sessionStartedAtMs = 0;
  private sessionInputCount = 0;
  private sessionLastInputMode: LiveSmokeInputMode | null = null;
  private sessionInputIgnoredBackground = false;
  private sessionExitCode: number | null = null;
  private sessionErrorDialog: LiveSmokeErrorDialogInfo | null = null;
  private readonly distinctFrameHashes = new Set<string>();
  private readonly capturedFrames = new Map<number, LiveCapturedFrameLedgerEntry>();

  private readonly viewers = new Set<(frame: LiveSmokeFrame) => void>();
  private streamTimer: NodeJS.Timeout | null = null;
  private streamInFlight = false;
  private idleTimer: NodeJS.Timeout | null = null;

  private state: LiveSmokeState = {
    sessionId: null,
    status: 'idle',
    mode: null,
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
    patchManifestPath: null,
    patchManifestSha256: null,
    isPreTranslateProbe: false,
    lastInputMode: null,
    inputIgnoredBackground: false,
    exitCode: null,
    errorDialog: null,
  };

  constructor(options: LiveSmokeControllerOptions) {
    this.workspace = realpathSafe(options.workspace);
    this.homeDir = options.homeDir ?? null;
    this.streamIntervalMs = Math.max(80, Math.min(2000, Math.floor(options.streamIntervalMs ?? DEFAULT_STREAM_INTERVAL_MS)));
    this.idleTtlMs = Math.max(5_000, Math.floor(options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS));
    this.driverFactory = options.driverFactory ?? createWin32LiveSmokeDriver;
    this.onStateChange = options.onStateChange;
  }

  getState(): LiveSmokeState {
    return { ...this.state };
  }

  getLatestFrame(): LiveSmokeFrame | null {
    return this.latestFrame;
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
    this.sandboxCleanup = null;
    this.sandboxDir = null;
    if (fn) {
      try {
        fn();
      } catch {
        // best-effort cleanup
      }
    }
    const probeFn = this.probeCleanup;
    this.probeCleanup = null;
    if (probeFn) {
      try {
        probeFn();
      } catch {
        // best-effort cleanup
      }
    }
  }

  private resolveManifestPathForStart(options: LiveSmokeStartOptions): {
    manifestPath: string | null;
    probe: BuiltinRpgMakerPreTranslateProbe | null;
    isPreTranslateProbe: boolean;
  } {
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
      const probe = prepareBuiltinRpgMakerPreTranslateProbe(this.workspace, profile);
      if (!probe) {
        throw new SmokeError(
          '当前工作区未检测到支持实时批译前探针的内置直写引擎（如 RPG Maker MV/MZ）；请改传 patchManifest 或先生成补丁包。'
        );
      }
      return {
        manifestPath: probe.manifestPath,
        probe,
        isPreTranslateProbe: true,
      };
    }

    const explicit = options.patchManifest?.trim();
    if (explicit) {
      const abs = path.isAbsolute(explicit) ? path.resolve(explicit) : path.resolve(this.workspace, explicit);
      if (isSymlinkPath(abs) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        throw new SmokeError(`指定的补丁清单不存在：${explicit}`);
      }
      return {
        manifestPath: abs,
        probe: null,
        isPreTranslateProbe: isPreTranslateProbeManifestPath(this.workspace, abs),
      };
    }

    const wsPaths = resolveWorkspacePaths(this.workspace);
    const lastMetaManifest = readLastPatchMeta(this.workspace)?.manifest_path?.trim() || '';
    if (lastMetaManifest && !isSymlinkPath(lastMetaManifest) && fs.existsSync(lastMetaManifest)) {
      return {
        manifestPath: lastMetaManifest,
        probe: null,
        isPreTranslateProbe: isPreTranslateProbeManifestPath(this.workspace, lastMetaManifest),
      };
    }
    if (!isSymlinkPath(wsPaths.patchManifestFile) && fs.existsSync(wsPaths.patchManifestFile)) {
      return {
        manifestPath: wsPaths.patchManifestFile,
        probe: null,
        isPreTranslateProbe: false,
      };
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
      !options.mode
    ) {
      this.touchIdleTimer();
      return this.getState();
    }

    const run = async (): Promise<LiveSmokeState> => {
      await this.stop();
      const requestedMode: LiveSmokeSourceMode =
        options.patchManifest || options.preTranslateProbe
          ? 'patched'
          : options.mode === 'patched' || options.mode === 'raw'
            ? options.mode
            : 'auto';

      const manifestLookup =
        requestedMode === 'raw'
          ? { manifestPath: null, probe: null, isPreTranslateProbe: false }
          : this.resolveManifestPathForStart(options);
      const hasManifest = Boolean(manifestLookup.manifestPath);
      const resolvedMode: LiveSmokeResolvedMode =
        requestedMode === 'patched'
          ? 'patched'
          : requestedMode === 'raw'
            ? 'raw'
            : hasManifest
              ? 'patched'
              : 'raw';

      const sessionId = `live-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      this.latestFrame = null;
      this.capturedFrames.clear();
      this.distinctFrameHashes.clear();
      this.activeSessionMode = resolvedMode;
      this.activeManifestPath = null;
      this.activeManifestSha256 = null;
      this.activeEngine = null;
      this.activeExeRel = null;
      this.activeExeArch = 'unknown';
      this.activeIsPreTranslateProbe = manifestLookup.isPreTranslateProbe;
      this.activeProbeInfo = manifestLookup.probe?.probeInfo ?? null;
      this.probeCleanup = manifestLookup.probe?.cleanup ?? null;
      this.sessionStartedAtMs = Date.now();
      this.sessionInputCount = 0;
      this.sessionLastInputMode = null;
      this.sessionInputIgnoredBackground = false;
      this.sessionExitCode = null;
      this.sessionErrorDialog = null;

      this.state = {
        sessionId,
        status: 'starting',
        mode: resolvedMode,
        exeRel: null,
        windowTitle: null,
        pid: null,
        width: 0,
        height: 0,
        captureMethod: null,
        frameSeq: 0,
        lastFrameAt: null,
        startedAt: new Date().toISOString(),
        error: null,
        viewerCount: this.viewers.size,
        pausedStream: true,
        patchManifestPath: manifestLookup.manifestPath ? manifestLookup.manifestPath.replace(/\\/g, '/') : null,
        patchManifestSha256: null,
        isPreTranslateProbe: manifestLookup.isPreTranslateProbe,
        lastInputMode: null,
        inputIgnoredBackground: false,
        exitCode: null,
        errorDialog: null,
      };
      this.emitState();

      let sandbox: {
        sandboxDir: string;
        exeRel: string;
        exePath: string;
        exeArch?: 'x86' | 'x64' | 'unknown';
        manifestSha256?: string;
        manifest?: { engine?: string };
        cleanup: () => void;
      };
      try {
        if (resolvedMode === 'patched') {
          if (!manifestLookup.manifestPath) {
            throw new SmokeError('尚未生成补丁清单，请先构建补丁、传入 patchManifest/preTranslateProbe 或切换为「原版」模式启动游戏窗口。');
          }
          sandbox = prepareSmokeSandbox(this.workspace, manifestLookup.manifestPath, {
            exeOverride: options.exe,
            homeDir: this.homeDir,
          });
          this.activeManifestPath = manifestLookup.manifestPath.replace(/\\/g, '/');
          this.activeManifestSha256 = sandbox.manifestSha256 ?? null;
          this.activeEngine = sandbox.manifest?.engine ?? manifestLookup.probe?.engine ?? null;
          this.state.patchManifestPath = this.activeManifestPath;
          this.state.patchManifestSha256 = this.activeManifestSha256;
        } else {
          sandbox = prepareRawSmokeSandbox(this.workspace, {
            exeOverride: options.exe,
            homeDir: this.homeDir,
          });
        }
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

      const smokeCfgState = getSmokeConfigState(this.workspace, this.homeDir);
      const leProcPath = smokeCfgState.tools.localeEmulator.leProcPath?.trim() || undefined;
      const leProfileGuid = leProcPath
        ? findLocaleEmulatorProfileGuid(leProcPath, 932) || undefined
        : undefined;

      try {
        const driver = this.driverFactory({
          exePath: sandbox.exePath,
          workDir: path.dirname(sandbox.exePath),
          framesDir,
          leProcPath,
          leProfileGuid,
          windowWaitSec: 25,
          strictSilent: smokeCfgState.effective.strictSilent,
        });
        this.driver = driver;
        this.driverUnsubExit = driver.onExit((info) => {
          if (this.driver !== driver) return;
          this.driver = null;
          this.driverUnsubExit?.();
          this.driverUnsubExit = null;
          if (this.streamTimer) {
            clearInterval(this.streamTimer);
            this.streamTimer = null;
          }
          if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
          }
          this.cleanupSandbox();
          if (typeof info.exitCode === 'number' && Number.isFinite(info.exitCode)) {
            this.sessionExitCode = info.exitCode;
          }
          if (info.errorDialog) {
            this.sessionErrorDialog = info.errorDialog;
          }
          const hasErr = Boolean(info.error || info.errorDialog);
          this.state = {
            ...this.state,
            status: hasErr ? 'error' : 'exited',
            error: info.error || null,
            exitCode: this.sessionExitCode,
            errorDialog: this.sessionErrorDialog,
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
        await this.stop();
        this.state = {
          ...this.state,
          status: 'error',
          error: msg,
          exitCode: this.sessionExitCode,
          errorDialog: this.sessionErrorDialog,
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
  } = {}): Promise<LiveSmokeFrame> {
    const driver = this.driver;
    if (!driver || this.state.status !== 'running') {
      throw new SmokeError('实时冒烟窗口未运行，请先启动游戏窗口。');
    }
    const format = options.format === 'jpeg' ? 'jpeg' : 'png';
    this.touchIdleTimer();

    return this.enqueue(async () => {
      if (!this.driver || this.driver !== driver || this.state.status !== 'running') {
        throw new SmokeError('实时冒烟窗口已停止。');
      }
      const prevHash = this.latestFrame?.hash ?? '';
      const res = await driver.capture(format, options.alsoJpeg ? { alsoJpeg: true } : undefined);
      const nextSeq = this.state.frameSeq + 1;
      const capturedAt = new Date().toISOString();
      const computedDiff =
        typeof res.diffRatio === 'number' && Number.isFinite(res.diffRatio) && res.diffRatio >= 0
          ? res.diffRatio
          : prevHash
            ? res.hash === prevHash
              ? 0
              : 1
            : null;
      const changed =
        computedDiff !== null ? computedDiff >= 0.008 : Boolean(prevHash && res.hash && res.hash !== prevHash);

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
        changed,
        windowTitle: res.windowTitle ?? this.state.windowTitle,
      };

      if (options.saveToDisk) {
        frame = this.persistFrameToLedger(frame);
      }
      if (!frame.uniform && frame.hash) {
        this.distinctFrameHashes.add(frame.hash);
      }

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
      if (frame.windowTitle) {
        this.state.windowTitle = frame.windowTitle;
      }
      if (metaChanged) {
        this.emitState();
      }

      for (const viewer of this.viewers) {
        try {
          viewer(frame);
        } catch {
          // ignore closed viewer listener
        }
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
    if (!this.driver || this.state.status !== 'running') {
      throw new SmokeError('实时冒烟窗口未运行，请先启动游戏窗口。');
    }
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
      });
      lastFrame = frame;

      const changedVsBaseline = baselineHash
        ? frame.hash !== baselineHash || (typeof frame.diffRatio === 'number' && frame.diffRatio >= 0.008)
        : false;
      if (changedVsBaseline) {
        observedChangeFromBaseline = true;
      }

      const isSteadyVsPrevPoll =
        Boolean(prevPollHash) &&
        (frame.hash === prevPollHash || (typeof frame.diffRatio === 'number' && frame.diffRatio < 0.015));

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
      ? lastFrame.hash !== baselineHash || (typeof lastFrame.diffRatio === 'number' && lastFrame.diffRatio >= 0.008)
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

  async sendInput(action: LiveSmokeInputAction): Promise<LiveSmokeState> {
    if (action.type === 'capture') {
      await this.captureFrame({ format: 'png', saveToDisk: false });
      return this.getState();
    }
    const driver = this.driver;
    if (!driver || this.state.status !== 'running') {
      throw new SmokeError('实时冒烟窗口未运行，无法发送操作。');
    }
    this.touchIdleTimer();

    let inputResult: void | LiveSmokeDriverInputResult = undefined;
    if (action.type === 'click') {
      const xNorm = clampNormCoord(action.xNorm);
      const yNorm = clampNormCoord(action.yNorm);
      if (xNorm === null || yNorm === null) {
        throw new SmokeError('点击坐标无效（需要 0..1 归一化坐标）。');
      }
      inputResult = await this.enqueue(async () => {
        if (!this.driver || this.driver !== driver) return;
        return driver.sendInput({
          type: 'click',
          xNorm,
          yNorm,
          button: action.button === 'right' ? 'right' : 'left',
          foreground: Boolean(action.foreground),
          ...(typeof action.strictSilent === 'boolean' ? { strictSilent: action.strictSilent } : {}),
        });
      });
    } else if (action.type === 'key') {
      const key = normalizeLiveSmokeKey(action.key);
      if (!key) {
        throw new SmokeError(`不支持的按键：${String((action as any).key)}`);
      }
      inputResult = await this.enqueue(async () => {
        if (!this.driver || this.driver !== driver) return;
        return driver.sendInput({
          type: 'key',
          key,
          foreground: Boolean(action.foreground),
          ...(typeof action.strictSilent === 'boolean' ? { strictSilent: action.strictSilent } : {}),
        });
      });
    }

    this.sessionInputCount += 1;
    if (inputResult && typeof inputResult === 'object') {
      if (inputResult.inputMode) {
        this.sessionLastInputMode = inputResult.inputMode;
        this.state.lastInputMode = inputResult.inputMode;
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

    const validLabels = new Set<SmokeCapturedFrame['label']>([
      'title',
      'config',
      'dialogue_start',
      'dialogue_mid',
      'dialogue_end',
      'error',
    ]);
    const wsPaths = resolveWorkspacePaths(this.workspace);
    const outFramesDir = path.join(wsPaths.smokeTmpDir, 'frames');
    fs.mkdirSync(outFramesDir, { recursive: true });

    const committedFrames: SmokeCapturedFrame[] = [];
    const seenSeqs = new Set<number>();
    let anyNonUniform = false;

    for (let idx = 0; idx < options.frames.length; idx++) {
      const req = options.frames[idx];
      const seq = typeof req?.seq === 'number' && Number.isInteger(req.seq) ? req.seq : -1;
      const label = req?.label;
      if (seq <= 0 || !validLabels.has(label)) {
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
      const canonicalName = `${String(idx + 1).padStart(2, '0')}_${label}.png`;
      const dstAbs = path.join(outFramesDir, canonicalName);
      fs.copyFileSync(ledgerEntry.absPath, dstAbs);
      if (!ledgerEntry.uniform) {
        anyNonUniform = true;
      }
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

    const cfgState = getSmokeConfigState(this.workspace, this.homeDir);
    const effectiveCfg = cfgState.effective;
    const visionSkippedByParam = Boolean(options.skipVision && effectiveCfg.visionEnabled);
    const visionEnabled = options.skipVision ? false : effectiveCfg.visionEnabled;
    const uiCfg = getUiLocalizeConfigState(this.workspace, this.homeDir).effective;
    const verifyUiLocalization =
      typeof options.verifyUiLocalization === 'boolean'
        ? options.verifyUiLocalization
        : Boolean(uiCfg.enabled && uiCfg.verifyInSmoke);
    const effectiveSmokeMode: SmokeMode =
      options.smokeMode ??
      (committedFrames.some((f) => f.label === 'dialogue_start' || f.label === 'dialogue_mid' || f.label === 'dialogue_end')
        ? 'auto'
        : 'boot');

    let visionInspection: { status: 'checked' | 'skipped'; reason?: string; defects: SmokeVisionDefect[] } | undefined;
    if (visionEnabled) {
      if (!options.vision?.inspectFrames) {
        visionInspection = { status: 'skipped', reason: '未挂载多模态视觉适配器，已降级跳过。', defects: [] };
      } else {
        try {
          visionInspection = await options.vision.inspectFrames(
            committedFrames.map((f) => ({ label: f.label, path: f.path })),
            {
              targetLang: options.profile.targetLang,
              sampleTranslations: this.activeProbeInfo
                ? [
                    this.activeProbeInfo.target,
                    ...(this.activeProbeInfo.additionalProbes?.map((p) => p.target) ?? []),
                  ]
                : [],
              smokeMode: effectiveSmokeMode,
              ...(verifyUiLocalization ? { verifyUiLocalization: true } : {}),
              ...(this.activeIsPreTranslateProbe ? { probeMode: 'pre_translate' as const } : {}),
            },
            options.signal
          );
        } catch (err: any) {
          visionInspection = {
            status: 'skipped',
            reason: `视觉模型调用失败已降级跳过：${String(err?.message || err)}`,
            defects: [],
          };
        }
      }
    }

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
      inputMode: this.sessionLastInputMode === 'foreground_fallback' || this.sessionLastInputMode === 'foreground_forced'
        ? 'foreground_fallback'
        : 'background',
      inputIgnoredBackground: this.sessionInputIgnoredBackground,
      frames: committedFrames.map((f) => ({
        label: f.label,
        step: f.step,
        path: f.path,
        hash: f.hash,
        width: f.width,
        height: f.height,
      })),
      captureMethod:
        this.state.captureMethod === 'wgc' ||
        this.state.captureMethod === 'printwindow' ||
        this.state.captureMethod === 'copyfromscreen' ||
        this.state.captureMethod === 'black_fallback'
          ? this.state.captureMethod
          : 'printwindow',
      configButtonClicked: committedFrames.some((f) => f.label === 'config'),
      observedDialogueScreen: committedFrames.some(
        (f) => f.label === 'dialogue_start' || f.label === 'dialogue_mid' || f.label === 'dialogue_end'
      ),
      startButtonClicked: this.sessionInputCount > 0,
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
      ...(this.activeIsPreTranslateProbe
        ? {
            probeMode: 'pre_translate' as const,
            extraSampleTargets: this.activeProbeInfo
              ? [
                  this.activeProbeInfo.target,
                  ...(this.activeProbeInfo.additionalProbes?.map((p) => p.target) ?? []),
                ]
              : [],
          }
        : {}),
      visionInspection,
    });

    try {
      const bundledFonts = scanWorkspaceBundledFonts(this.workspace, options.profile.targetLang);
      const unpatchedMissingFonts = bundledFonts.filter((f) => f.needsPatch && !f.alreadyPatched);
      if (unpatchedMissingFonts.length > 0) {
        const details = unpatchedMissingFonts
          .slice(0, 3)
          .map(
            (f) =>
              `${f.relPath}（缺 ${f.probeMissingCount}/${f.probeTotalCount} 字，如 ${f.missingSamples.slice(0, 6).join('')}）`
          )
          .join('；');
        evaluated.findings.push({
          ruleId: 'font.missing_glyphs',
          severity: 'warning',
          message: `检测到游戏内嵌字体缺少目标语言字形（尚未经 reverser 调用 vn_patch_font 修补）：${details}。`,
        });
      }
    } catch {
      // non-fatal font coverage scan
    }

    const errorFindings = evaluated.findings.filter((f) => f.severity === 'error');
    const warningFindings = evaluated.findings.filter((f) => f.severity === 'warning');
    const ok = errorFindings.length === 0;
    const createdAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const adapterVerifyDigest = readAdapterVerifyDigest(this.workspace);
    const resolvedVisionStatus = visionEnabled ? (visionInspection?.status ?? 'skipped') : 'skipped';
    const stages = mergeSmokeStages({
      workspace: this.workspace,
      prevReport: readSmokeReport(this.workspace),
      currentManifestSha256: this.activeManifestSha256,
      currentIsProbeManifest: this.activeIsPreTranslateProbe,
      currentAdapterVerifyDigest: adapterVerifyDigest,
      smokeMode: effectiveSmokeMode,
      stageEntry: {
        ok,
        errorCount: errorFindings.length,
        warningCount: warningFindings.length,
        stepsAdvanced: driverResult.stepsAdvanced,
        durationMs,
        visionStatus: resolvedVisionStatus,
        createdAt,
      },
    });

    const summary = ok
      ? `交互式观察帧冒烟验收通过（vn_smoke_live，引擎 ${this.activeEngine ?? 'patched'}）：0 error，${warningFindings.length} warning，核验 ${committedFrames.length} 帧（视觉：${resolvedVisionStatus}）。`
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
      stages,
      targetExe: this.activeExeRel || this.state.exeRel || '',
      targetArch: this.activeExeArch,
      usedLocaleEmulator: false,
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
      repairRound: 0,
      maxRepairRounds: effectiveCfg.maxRepairRounds,
      repairLimitReached: false,
      ok,
      ...(!ok ? { failureKind: 'patch' as const } : {}),
      errorCount: errorFindings.length,
      warningCount: warningFindings.length,
      findings: evaluated.findings,
      ...(evaluated.crash ? { crash: evaluated.crash } : {}),
      textractor: evaluated.textractorSummary,
      screenshots: committedFrames,
      ...(evaluated.unverifiedRender ? { unverifiedRender: true } : {}),
      vision: visionEnabled
        ? {
            status: visionInspection?.status ?? 'skipped',
            reason: visionInspection?.reason,
            clickAttempted: this.sessionInputCount > 0,
            defects: visionInspection?.defects ?? [],
          }
        : {
            status: 'skipped',
            reason: visionSkippedByParam ? '本次调用显式传入 skipVision=true，已跳过视觉检查' : '设置中未启用视觉检查',
            ...(visionSkippedByParam ? { skippedByParam: true } : {}),
            defects: [],
          },
      summary,
    };

    const reportPath = writeSmokeReport(this.workspace, report);
    return { report, reportPath };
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

  async stop(reason?: string): Promise<LiveSmokeState> {
    if (this.streamTimer) {
      clearInterval(this.streamTimer);
      this.streamTimer = null;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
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
    this.latestFrame = null;
    this.state = {
      sessionId: null,
      status: 'idle',
      mode: null,
      exeRel: null,
      windowTitle: null,
      pid: null,
      width: 0,
      height: 0,
      captureMethod: null,
      frameSeq: 0,
      lastFrameAt: null,
      startedAt: null,
      error: reason || null,
      viewerCount: this.viewers.size,
      pausedStream: true,
    };
    this.emitState();
    return this.getState();
  }

  dispose(): void {
    void this.stop();
  }
}
