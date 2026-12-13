/**
 * Windows Win32 smoke host driver: resilient `win32-driver.cs` loader, Job Object PowerShell host,
 * Textractor CLI streaming parser, and `windowsSmokeDriver` implementation.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { safeIsFile } from '../fs-safe.js';
import type { SmokeCapturedFrame, SmokeCrashInfo } from '../smoke-config.js';
import {
  SmokeError,
  type SmokeDriverInput,
  type SmokeDriverLog,
  type SmokeDriverRunResult,
  type SmokeExecutionDriver,
} from './rules.js';

let cachedWin32DriverCs: string | null = null;

function loadWin32DriverCSharp(): string {
  if (cachedWin32DriverCs !== null) return cachedWin32DriverCs;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'win32-driver.cs'),
    path.resolve(here, '../../../src/vn/smoke/win32-driver.cs'),
    path.resolve(process.cwd(), 'src/vn/smoke/win32-driver.cs'),
    path.resolve(process.cwd(), 'server/src/vn/smoke/win32-driver.cs'),
  ];
  for (const candidate of candidates) {
    if (safeIsFile(candidate)) {
      cachedWin32DriverCs = fs.readFileSync(candidate, 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '');
      return cachedWin32DriverCs;
    }
  }
  throw new SmokeError(
    `Internal error: unable to locate win32-driver.cs (searched: ${candidates.join(', ')}).`
  );
}

/**
 * Load the standalone Win32 C# `[PaperCupSmoke.Native]` implementation (`win32-driver.cs`)
 * shared by both automated `vn_smoke_test` and interactive `LiveSmokeController`.
 */
export function extractWin32SmokeNativeCSharp(): string {
  return loadWin32DriverCSharp();
}

/* ========================= Windows Win32 Native Driver ========================= */

const WINDOWS_SMOKE_DRIVER_PS1_HEADER = String.raw`
param(
  [string]$ExePath,
  [string]$WorkDir,
  [string]$FramesDir,
  [int]$TimeoutSec = 90,
  [int]$AdvanceSteps = 25,
  [int]$MaxScreenshots = 4,
  [string]$LeProcPath = '',
  [string]$LeProfileGuid = '',
  [string]$SmokeMode = 'auto',
  [int]$SkipVision = 0,
  [int]$VerifyUiLocalization = 0,
  [int]$StrictSilent = 0,
  [int]$MuteAudio = 1,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$ExtraFlags = @()
)
$ErrorActionPreference = 'Stop'
if ($SmokeMode -ne 'boot' -and $SmokeMode -ne 'direct_scene') { $SmokeMode = 'auto' }
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing | Out-Null

$cs = @'
`;

const WINDOWS_SMOKE_DRIVER_PS1_FOOTER = String.raw`
'@

Add-Type -TypeDefinition $cs -ReferencedAssemblies System.Drawing | Out-Null
[PaperCupSmoke.Native]::EnableDpiAwareness()

function Emit-Json($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
}

$launchStart = (Get-Date).AddSeconds(-2)
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$job = [PaperCupSmoke.Native]::CreateKillOnCloseJob()
$proc = $null
$muteGuard = $null
$script:desiredMuted = ($MuteAudio -ne 0)
if ($null -ne $ExtraFlags) {
  if ($ExtraFlags -contains '--no-mute') { $script:desiredMuted = $false }
  elseif ($ExtraFlags -contains '--mute') { $script:desiredMuted = $true }
}
$processStarted = $false
$framesList = New-Object System.Collections.Generic.List[object]
$inputMode = 'background'
$inputIgnoredBackground = $false
$stepsAdvanced = 0
$windowFound = $false
$windowTitle = ''
$processExitedEarly = $false
$windowWaitTimeout = $false
$observedWindows = @()
$exitCode = $null
$hungDetected = $false
$errorDialog = $null
$distinctHashes = New-Object System.Collections.Generic.HashSet[string]
$observedProcessNamesSet = New-Object System.Collections.Generic.HashSet[string] ([System.StringComparer]::OrdinalIgnoreCase)
$lastCaptureMethod = 'black_fallback'
$nonUniformCaptureMethod = ''
$lastWgcDiag = ''
$successWgcDiag = ''

function Record-CaptureMethod([string]$cm, [bool]$isUni, [string]$wDiag = '') {
  if (-not [string]::IsNullOrEmpty($cm)) {
    $script:lastCaptureMethod = $cm
    if (-not $isUni -and $cm -ne 'black_fallback') {
      $script:nonUniformCaptureMethod = $cm
    }
  }
  if (-not [string]::IsNullOrEmpty($wDiag)) {
    $script:lastWgcDiag = $wDiag
    if ($wDiag -eq 'ok') { $script:successWgcDiag = 'ok' }
  }
}

function Get-EffectiveCaptureMethod() {
  if (-not [string]::IsNullOrEmpty($script:nonUniformCaptureMethod)) { return $script:nonUniformCaptureMethod }
  return $script:lastCaptureMethod
}

function Get-EffectiveWgcDiag() {
  if (-not [string]::IsNullOrEmpty($script:successWgcDiag)) { return $script:successWgcDiag }
  return $script:lastWgcDiag
}

function Invoke-CapturePng([IntPtr]$hwnd, [string]$outPath) {
  $w = 0; $h = 0; $uni = $false; $cm = 'black_fallback'; $wd = ''
  $hash = [PaperCupSmoke.Native]::CaptureClientPng($hwnd, $outPath, [ref]$w, [ref]$h, [ref]$uni, [ref]$cm, [ref]$wd)
  Record-CaptureMethod $cm $uni $wd
  return @{ hash = $hash; width = $w; height = $h; uniform = $uni }
}

function Inspect-Dialogs($wins, [bool]$DismissSetup = $false) {
  foreach ($w in ($wins | Where-Object { $_.ClassName -eq '#32770' })) {
    $dlgText = [PaperCupSmoke.Native]::ReadDialogText($w.Hwnd)
    if ([PaperCupSmoke.Native]::IsErrorDialog($w.Hwnd, $w.Title, $dlgText)) {
      $script:errorDialog = @{ title = $w.Title; text = $dlgText }
      return $false
    } elseif ($DismissSetup -and $script:dismissedSetupHwnds.Add($w.Hwnd.ToInt64())) {
      [PaperCupSmoke.Native]::PostKey($w.Hwnd, 0x0D)
    }
  }
  return $true
}

function Poll-GameWindowState([bool]$DismissSetup = $false, [bool]$CheckHung = $false) {
  $pids = [PaperCupSmoke.Native]::GetJobPids($script:job, [uint32]$script:proc.Id)
  Record-JobProcesses $pids
  $wins = [PaperCupSmoke.Native]::FindJobWindows($pids)
  if (-not (Inspect-Dialogs $wins $DismissSetup)) { return $false }
  $aliveWin = Resolve-AliveMainWindow $wins
  if ($null -ne $script:errorDialog) { return $false }
  if ($null -eq $aliveWin) { $script:processExitedEarly = $true; return $false }
  if ($CheckHung -and [PaperCupSmoke.Native]::IsHungAppWindow($script:mainWin.Hwnd)) { $script:hungDetected = $true; return $false }
  return $true
}

function Get-DesktopDiagState() {
  $dl = $false; $inact = $false; $td = ''; $id = ''
  [PaperCupSmoke.Native]::GetDesktopDiagnostics([ref]$dl, [ref]$inact, [ref]$td, [ref]$id)
  return @{ desktopLocked = $dl; inactiveDesktop = $inact; threadDesktop = $td; inputDesktop = $id }
}
$exeBaseName = [System.IO.Path]::GetFileName($ExePath)
if (-not [string]::IsNullOrWhiteSpace($exeBaseName)) { $observedProcessNamesSet.Add($exeBaseName) | Out-Null }
$mainProcessName = ''
$mainProcHandle = [IntPtr]::Zero
$trackedMainPid = [uint32]0

function Record-JobProcesses($jobPids) {
  if ($null -eq $jobPids) { return }
  foreach ($jp in $jobPids) {
    try {
      $pObj = [System.Diagnostics.Process]::GetProcessById([int]$jp)
      try {
        if ($null -ne $pObj -and -not [string]::IsNullOrWhiteSpace($pObj.ProcessName)) {
          $observedProcessNamesSet.Add(($pObj.ProcessName + '.exe')) | Out-Null
        }
      } finally {
        $pObj.Dispose()
      }
    } catch {}
  }
}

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
  try {
    $mp = [System.Diagnostics.Process]::GetProcessById([int]$wpid)
    try {
      if ($null -ne $mp -and -not [string]::IsNullOrWhiteSpace($mp.ProcessName)) {
        $script:mainProcessName = $mp.ProcessName + '.exe'
        $script:observedProcessNamesSet.Add($script:mainProcessName) | Out-Null
      }
    } finally {
      $mp.Dispose()
    }
  } catch {}
}

function Test-JobProcessAlive {
  if ($null -ne $script:proc -and -not $script:proc.HasExited) { return $true }
  if ($script:mainProcHandle -ne [IntPtr]::Zero) {
    [uint32]$ec = 0
    if ([PaperCupSmoke.Native]::GetExitCodeProcess($script:mainProcHandle, [ref]$ec) -and $ec -eq [PaperCupSmoke.Native]::STILL_ACTIVE) {
      return $true
    }
  }
  if ($null -ne $script:proc) {
    $curPids = [PaperCupSmoke.Native]::GetJobPids($script:job, [uint32]$script:proc.Id)
    if ($null -ne $curPids -and $curPids.Count -gt 1) { return $true }
  }
  return $false
}

function Adopt-MainWindow($win) {
  $script:mainWin = $win
  $script:windowTitle = $win.Title
  Track-MainProcess $win
  [PaperCupSmoke.Native]::SendWindowToBackground($win.Hwnd, $script:initialForegroundHwnd)
  return $win
}

function Resolve-AliveMainWindow($wins) {
  $alive = $wins | Where-Object { $_.Hwnd -eq $script:mainWin.Hwnd } | Select-Object -First 1
  if ($null -ne $alive) { return $alive }
  $alive = $wins | Where-Object { $_.ClassName -ne '#32770' } | Sort-Object { $_.Width * $_.Height } -Descending | Select-Object -First 1
  if ($null -ne $alive) { return (Adopt-MainWindow $alive) }
  # Brief grace poll when window is recreated during splash/fullscreen transitions while process stays alive
  for ($gi = 0; $gi -lt 6; $gi++) {
    if (-not (Test-JobProcessAlive)) { break }
    Start-Sleep -Milliseconds 250
    $gPids = [PaperCupSmoke.Native]::GetJobPids($script:job, [uint32]$script:proc.Id)
    Record-JobProcesses $gPids
    $gWins = [PaperCupSmoke.Native]::FindJobWindows($gPids)
    if (-not (Inspect-Dialogs $gWins $true)) { return $null }
    $alive = $gWins | Where-Object { $_.ClassName -ne '#32770' } | Sort-Object { $_.Width * $_.Height } -Descending | Select-Object -First 1
    if ($null -ne $alive) { return (Adopt-MainWindow $alive) }
  }
  return $null
}

Emit-Json @{ event = 'driver_ready' }

try {
  [PaperCupSmoke.Native]::PreventSystemSleep() | Out-Null
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  if (-not [string]::IsNullOrWhiteSpace($LeProcPath) -and (Test-Path -LiteralPath $LeProcPath)) {
    $psi.FileName = $LeProcPath
    if (-not [string]::IsNullOrWhiteSpace($LeProfileGuid)) {
      $psi.Arguments = '-runas ' + $LeProfileGuid + ' "' + $ExePath + '"'
    } else {
      $psi.Arguments = '-run "' + $ExePath + '"'
    }
  } else {
    $psi.FileName = $ExePath
  }
  $initialForegroundHwnd = [PaperCupSmoke.Native]::GetForegroundWindow()
  $psi.WorkingDirectory = $WorkDir
  $psi.UseShellExecute = $false
  $proc = [System.Diagnostics.Process]::Start($psi)
  if ($null -eq $proc) {
    throw "Process failed to start"
  }
  $processStarted = $true
  if ($job -ne [IntPtr]::Zero) {
    [PaperCupSmoke.Native]::AssignProcessToJobObject($job, $proc.Handle) | Out-Null
  }
  try {
    $muteGuard = New-Object PaperCupSmoke.ProcessTreeMuteGuard($job, [uint32]$proc.Id, $script:desiredMuted, 700)
  } catch {
    $muteGuard = $null
  }

  # Wait for visible game window (15..25s scaled by TimeoutSec)
  $mainWin = $null
  $dismissedSetupHwnds = New-Object System.Collections.Generic.HashSet[Int64]
  $windowWaitSec = [Math]::Min(25, [Math]::Max(15, [int][Math]::Floor($TimeoutSec / 4)))
  $waitDeadline = [DateTime]::UtcNow.AddSeconds($windowWaitSec)
  while ([DateTime]::UtcNow -lt $waitDeadline) {
    $pids = [PaperCupSmoke.Native]::GetJobPids($job, [uint32]$proc.Id)
    Record-JobProcesses $pids
    $wins = [PaperCupSmoke.Native]::FindJobWindows($pids)
    if (-not (Inspect-Dialogs $wins $true)) { break }
    $mainWin = $wins | Where-Object { $_.ClassName -ne '#32770' } | Sort-Object { $_.Width * $_.Height } -Descending | Select-Object -First 1
    if ($null -ne $mainWin) { break }
    if ($proc.HasExited -and $pids.Count -le 1) { break }
    Start-Sleep -Milliseconds 300
  }

  if ($null -ne $mainWin) {
    $windowFound = $true
    $windowTitle = $mainWin.Title
    Track-MainProcess $mainWin
    [PaperCupSmoke.Native]::SendWindowToBackground($mainWin.Hwnd, $initialForegroundHwnd)

    # High-frequency title stabilization: poll every ~600ms, skipping uniform/black frames
    # and keeping the latest non-uniform frame as 01_title.png. In auto mode (especially when
    # SkipVision=1), advance non-destructively across multi-splash sequences before entering dialogue.
    $titlePath = Join-Path $FramesDir '01_title.png'
    $stabTmpPath = Join-Path $FramesDir '_stab.png'
    $w0 = $mainWin.Width; $h0 = $mainWin.Height
    $titleHash = ''
    $hasNonUniformTitle = $false
    $prevNonUniformHash = ''
    $uniformStreak = 0
    $stabSteadyStreak = 0
    $stabWaitSec = if ($SmokeMode -eq 'auto' -and $SkipVision -ne 0) {
      [Math]::Min(18, [Math]::Max(12, [int][Math]::Floor($TimeoutSec / 4)))
    } elseif ($SmokeMode -eq 'auto') {
      14
    } else {
      12
    }
    $stabStartUtc = [DateTime]::UtcNow
    $stabDeadline = $stabStartUtc.AddSeconds($stabWaitSec)
    # Slow-booting runtimes (e.g. NW.js/Chromium, Unity, Electron) often create a visible window
    # early while still rendering uniform black for 15-40s during asset/WebGL initialization.
    # Extend the wait ONLY while no non-uniform frame has been observed yet (zero overhead on fast engines).
    $stabBlackGraceSec = [Math]::Min(45, [Math]::Max($stabWaitSec, [int][Math]::Floor($TimeoutSec * 0.5)))
    $stabBlackDeadline = $stabStartUtc.AddSeconds($stabBlackGraceSec)
    while (([DateTime]::UtcNow -lt $stabDeadline) -or ((-not $hasNonUniformTitle) -and ([DateTime]::UtcNow -lt $stabBlackDeadline))) {
      if (-not (Poll-GameWindowState $true $false)) { break }

      $cap = Invoke-CapturePng $mainWin.Hwnd $stabTmpPath
      $cw = $cap.width; $ch = $cap.height; $cUniform = $cap.uniform; $candHash = $cap.hash
      if (-not $cUniform) {
        $isSteadyFrame = $false
        if ($candHash -eq $prevNonUniformHash) {
          $isSteadyFrame = $true
        } elseif ($hasNonUniformTitle -and (Test-Path -LiteralPath $titlePath)) {
          $stabDiff = [PaperCupSmoke.Native]::CompareBitmapDiffRatio($titlePath, $stabTmpPath)
          if ($stabDiff -lt 0.02) { $isSteadyFrame = $true }
        }
        Copy-Item -LiteralPath $stabTmpPath -Destination $titlePath -Force
        $titleHash = $candHash
        $w0 = $cw; $h0 = $ch
        if (-not $hasNonUniformTitle) {
          $hasNonUniformTitle = $true
          $settleTail = [DateTime]::UtcNow.AddSeconds(4)
          if ($settleTail -gt $stabDeadline) {
            $stabDeadline = $settleTail
          }
        }
        $distinctHashes.Add($candHash) | Out-Null
        $uniformStreak = 0
        if ($isSteadyFrame) {
          $stabSteadyStreak++
          if ($SmokeMode -eq 'direct_scene' -or $SmokeMode -eq 'boot') {
            break
          }
          $stabSafeX = [Math]::Max(8, [int][Math]::Round(([Math]::Max(1, $cw)) * 0.08))
          $stabSafeY = [Math]::Max(8, [int][Math]::Round(([Math]::Max(1, $ch)) * 0.08))
          if ($SkipVision -ne 0) {
            if ($stabSteadyStreak -eq 1) {
              [PaperCupSmoke.Native]::PostClick($mainWin.Hwnd, $stabSafeX, $stabSafeY)
            } elseif ($stabSteadyStreak -eq 2) {
              [PaperCupSmoke.Native]::PostKey($mainWin.Hwnd, 0x20)
            }
            if ($stabSteadyStreak -ge 4) { break }
          } else {
            if ($stabSteadyStreak -eq 1) {
              [PaperCupSmoke.Native]::PostClick($mainWin.Hwnd, $stabSafeX, $stabSafeY)
            }
            if ($stabSteadyStreak -ge 3) { break }
          }
        } else {
          $stabSteadyStreak = 0
        }
        $prevNonUniformHash = $candHash
      } else {
        $prevNonUniformHash = ''
        $stabSteadyStreak = 0
        $uniformStreak++
        if (-not $hasNonUniformTitle -and -not (Test-Path -LiteralPath $titlePath)) {
          Copy-Item -LiteralPath $stabTmpPath -Destination $titlePath -Force
          $titleHash = $candHash
          $w0 = $cw; $h0 = $ch
        }
        if ($uniformStreak -ge 2) {
          [PaperCupSmoke.Native]::PostKey($mainWin.Hwnd, 0x20)
          if ($uniformStreak -ge 3 -and $SmokeMode -ne 'direct_scene') {
            $uSafeX = [Math]::Max(8, [int][Math]::Round(([Math]::Max(1, $w0)) * 0.08))
            $uSafeY = [Math]::Max(8, [int][Math]::Round(([Math]::Max(1, $h0)) * 0.08))
            [PaperCupSmoke.Native]::PostClick($mainWin.Hwnd, $uSafeX, $uSafeY)
          }
        }
      }
      Start-Sleep -Milliseconds 600
    }
    if (Test-Path -LiteralPath $stabTmpPath) { Remove-Item -LiteralPath $stabTmpPath -Force -ErrorAction SilentlyContinue }

    if (-not (Test-Path -LiteralPath $titlePath) -and -not $processExitedEarly) {
      $fbCap = Invoke-CapturePng $mainWin.Hwnd $titlePath
      $titleHash = $fbCap.hash; $w0 = $fbCap.width; $h0 = $fbCap.height
    }
    if (-not [string]::IsNullOrEmpty($titleHash)) {
      $distinctHashes.Add($titleHash) | Out-Null
    }
    $framesList.Add(@{ label = 'title'; step = 0; path = $titlePath; hash = $titleHash; width = $w0; height = $h0 }) | Out-Null

    $probePath = Join-Path $FramesDir '_probe.png'
    $pw = $w0; $ph = $h0; $pUniform = $true; $probeHash = ''
    if ($SmokeMode -eq 'auto' -and -not $processExitedEarly -and $null -eq $errorDialog) {
      # Try generic Enter/Space in background first
      [PaperCupSmoke.Native]::PostKey($mainWin.Hwnd, 0x0D)
      Start-Sleep -Milliseconds 500
      [PaperCupSmoke.Native]::PostKey($mainWin.Hwnd, 0x20)
      Start-Sleep -Milliseconds 900

      $pCap = Invoke-CapturePng $mainWin.Hwnd $probePath
      $pw = $pCap.width; $ph = $pCap.height; $pUniform = $pCap.uniform; $probeHash = $pCap.hash
      if (-not $pUniform) {
        $distinctHashes.Add($probeHash) | Out-Null
      }
    }
    $latestFrame = if (-not $pUniform -and (Test-Path -LiteralPath $probePath)) { $probePath } else { $titlePath }
    $latestWidth = if (-not $pUniform -and $pw -gt 0) { $pw } else { $w0 }
    $latestHeight = if (-not $pUniform -and $ph -gt 0) { $ph } else { $h0 }

    $readyDesk = Get-DesktopDiagState
    # Emit ready event so Node can attach Textractor CLI before continuing
    Emit-Json @{
      event = 'ready'
      pid = [int]$mainWin.Pid
      windowTitle = $windowTitle
      titleFrame = $titlePath
      latestFrame = $latestFrame
      width = $latestWidth
      height = $latestHeight
      captureMethod = (Get-EffectiveCaptureMethod)
      wgcDiag = (Get-EffectiveWgcDiag)
      desktopLocked = $readyDesk.desktopLocked
      inactiveDesktop = $readyDesk.inactiveDesktop
      threadDesktop = $readyDesk.threadDesktop
      inputDesktop = $readyDesk.inputDesktop
    }

    function Invoke-BackgroundFirstClick($hwnd, [double]$xNorm, [double]$yNorm, [int]$refWidth, [int]$refHeight, [string]$preHash, [string]$outProbePath) {
      $cx = [int][Math]::Round($xNorm * [Math]::Max(1, $refWidth))
      $cy = [int][Math]::Round($yNorm * [Math]::Max(1, $refHeight))
      [PaperCupSmoke.Native]::PostClick($hwnd, $cx, $cy)
      Start-Sleep -Milliseconds 900
      $c1 = Invoke-CapturePng $hwnd $outProbePath
      if ($c1.hash -eq $preHash) {
        if ($StrictSilent -eq 1) {
          $script:inputIgnoredBackground = $true
        } else {
          $script:inputMode = 'foreground_fallback'
          [PaperCupSmoke.Native]::SendForegroundClick($hwnd, $cx, $cy)
          Start-Sleep -Milliseconds 900
          $c1 = Invoke-CapturePng $hwnd $outProbePath
          if (-not $c1.uniform) { $script:distinctHashes.Add($c1.hash) | Out-Null }
        }
      } elseif (-not $c1.uniform) {
        $script:distinctHashes.Add($c1.hash) | Out-Null
      }
      return [bool]$c1.uniform
    }

    function Invoke-SettleBottomRegion($hwnd, [string]$targetPath, [string]$settleTmpPath, [string]$initialHash, [int]$initialW, [int]$initialH, [string]$initialDlgHash, [datetime]$deadline) {
      $settledHash = $initialHash
      $settledW = $initialW
      $settledH = $initialH
      $settledDlgHash = $initialDlgHash
      for ($sp = 0; $sp -lt 3; $sp++) {
        if ([DateTime]::UtcNow -ge $deadline) { break }
        Start-Sleep -Milliseconds 350
        $sCap = Invoke-CapturePng $hwnd $settleTmpPath
        if ($sCap.uniform) { break }
        $nextDlgHash = [PaperCupSmoke.Native]::ComputeBottomRegionHash($settleTmpPath)
        Copy-Item -LiteralPath $settleTmpPath -Destination $targetPath -Force
        $settledHash = $sCap.hash
        $settledW = $sCap.width
        $settledH = $sCap.height
        $wasSame = ($nextDlgHash -eq $settledDlgHash -and -not [string]::IsNullOrEmpty($nextDlgHash))
        $settledDlgHash = $nextDlgHash
        if ($wasSame) { break }
      }
      return @{ hash = $settledHash; width = $settledW; height = $settledH; dlgHash = $settledDlgHash }
    }

    $postStartUniform = [bool]$pUniform
    # Wait for Node ready-ack (after Textractor attach if configured)
    $null = [Console]::In.ReadLine()

    $midStep = [Math]::Max(2, [int][Math]::Floor($AdvanceSteps / 2))
    $hardDeadline = [DateTime]::UtcNow.AddSeconds([Math]::Max(15, $TimeoutSec - 15))
    $useForeground = ($inputMode -eq 'foreground_fallback')
    $sampleTmpPath = Join-Path $FramesDir '_sample.png'
    $settleTmpPath = Join-Path $FramesDir '_settle_tmp.png'
    $prevNonUniformFramePath = Join-Path $FramesDir '_prev_nonuniform.png'
    $hasPrevNonUniformFrame = $false
    $nonUniformLoopFrames = 0
    $meaningfulTransitions = 0
    $slotStartIdx = -1
    $slotMidIdx = -1
    $slotEndIdx = -1
    $fallbackSampleSaved = $false

    if ($SmokeMode -eq 'boot') {
      $bootMaxSteps = [Math]::Min(16, [Math]::Max(10, $AdvanceSteps))
      $bootMaxKept = if ($VerifyUiLocalization -eq 1 -and $MaxScreenshots -ge 2) { [Math]::Max(1, [Math]::Min(2, $MaxScreenshots - 1)) } else { [Math]::Max(1, [Math]::Min(3, $MaxScreenshots)) }
      $bootKept = New-Object System.Collections.Generic.List[object]
      $bootSeq = 0
      $prevBootFramePath = Join-Path $FramesDir '_boot_prev.png'
      $steadyStreak = 0
      $uniformBootStreak = 0
      if ($hasNonUniformTitle -and (Test-Path -LiteralPath $titlePath)) {
        $bootSeq++
        $seedPath = Join-Path $FramesDir ('_boot_ring_' + $bootSeq + '.png')
        Copy-Item -LiteralPath $titlePath -Destination $seedPath -Force
        Copy-Item -LiteralPath $titlePath -Destination $prevBootFramePath -Force
        $bootKept.Add(@{ tmpPath = $seedPath; step = 0; hash = $titleHash; width = $w0; height = $h0 }) | Out-Null
        $nonUniformLoopFrames++
      }
      for ($step = 1; $step -le $bootMaxSteps; $step++) {
        if ($processExitedEarly -or $null -ne $errorDialog -or $hungDetected) { break }
        if ([DateTime]::UtcNow -ge $hardDeadline) { break }
        if (-not (Poll-GameWindowState $false $true)) { break }

        $clickW = if ($mainWin.Width -gt 0) { $mainWin.Width } elseif ($w0 -gt 0) { $w0 } else { 800 }
        $clickH = if ($mainWin.Height -gt 0) { $mainWin.Height } elseif ($h0 -gt 0) { $h0 } else { 600 }
        $safeX = [Math]::Max(8, [int][Math]::Round($clickW * 0.08))
        $safeY = [Math]::Max(8, [int][Math]::Round($clickH * 0.08))
        [PaperCupSmoke.Native]::PostClick($mainWin.Hwnd, $safeX, $safeY)
        if ($steadyStreak -eq 1) {
          [PaperCupSmoke.Native]::PostKey($mainWin.Hwnd, 0x20)
        } elseif ($steadyStreak -ge 2) {
          if ($StrictSilent -eq 1) {
            [PaperCupSmoke.Native]::PostKey($mainWin.Hwnd, 0x0D)
            $script:inputIgnoredBackground = $true
          } else {
            [PaperCupSmoke.Native]::SendForegroundClick($mainWin.Hwnd, $safeX, $safeY)
          }
        }
        if ($steadyStreak -ge 1) {
          Start-Sleep -Milliseconds 1050
        } else {
          Start-Sleep -Milliseconds 750
        }
        $stepsAdvanced = $step

        $bCap = Invoke-CapturePng $mainWin.Hwnd $sampleTmpPath
        $fw = $bCap.width; $fh = $bCap.height; $fUniform = $bCap.uniform; $fHash = $bCap.hash
        if (-not $fUniform) {
          $uniformBootStreak = 0
          $distinctHashes.Add($fHash) | Out-Null
          $nonUniformLoopFrames++
          if (Test-Path -LiteralPath $prevBootFramePath) {
            $diffVsPrev = [PaperCupSmoke.Native]::CompareBitmapDiffRatio($prevBootFramePath, $sampleTmpPath)
            if ($diffVsPrev -lt 0.02) {
              $steadyStreak++
            } else {
              $steadyStreak = 0
              if ($diffVsPrev -ge 0.03) {
                $meaningfulTransitions++
              }
            }
          }
          Copy-Item -LiteralPath $sampleTmpPath -Destination $prevBootFramePath -Force
          $diffVsLastKept = if ($bootKept.Count -gt 0) { [PaperCupSmoke.Native]::CompareBitmapDiffRatio($bootKept[$bootKept.Count - 1].tmpPath, $sampleTmpPath) } else { 1.0 }
          if ($bootKept.Count -eq 0 -or $diffVsLastKept -ge 0.03) {
            $bootSeq++
            $ringPath = Join-Path $FramesDir ('_boot_ring_' + $bootSeq + '.png')
            Copy-Item -LiteralPath $sampleTmpPath -Destination $ringPath -Force
            $bootKept.Add(@{ tmpPath = $ringPath; step = $step; hash = $fHash; width = $fw; height = $fh }) | Out-Null
            while ($bootKept.Count -gt $bootMaxKept) {
              $evicted = $bootKept[0]
              $bootKept.RemoveAt(0)
              if (Test-Path -LiteralPath $evicted.tmpPath) { Remove-Item -LiteralPath $evicted.tmpPath -Force -ErrorAction SilentlyContinue }
            }
          } else {
            $lastIdx = $bootKept.Count - 1
            Copy-Item -LiteralPath $sampleTmpPath -Destination $bootKept[$lastIdx].tmpPath -Force
            $bootKept[$lastIdx] = @{ tmpPath = $bootKept[$lastIdx].tmpPath; step = $step; hash = $fHash; width = $fw; height = $fh }
          }
          if ($steadyStreak -ge 3) { break }
        } else {
          $steadyStreak = 0
          $uniformBootStreak++
          if ($uniformBootStreak -ge 2) {
            [PaperCupSmoke.Native]::PostKey($mainWin.Hwnd, 0x20)
          }
        }
      }
      if ($bootKept.Count -gt 0) {
        $framesList.Clear()
        if ($bootKept.Count -eq 1) {
          $item = $bootKept[0]
          Copy-Item -LiteralPath $item.tmpPath -Destination $titlePath -Force
          $framesList.Add(@{ label = 'title'; step = $item.step; path = $titlePath; hash = $item.hash; width = $item.width; height = $item.height }) | Out-Null
        } else {
          if (Test-Path -LiteralPath $titlePath) { Remove-Item -LiteralPath $titlePath -Force -ErrorAction SilentlyContinue }
          # Preserve initial pre-advance screen (step 0) as 'title' so post-advance gameplay/transition
          # frames are never mislabeled as 'title'; only label the last frame '03_title.png' when
          # earlier splash/logo screens were evicted (bootKept[0].step > 0).
          $hasInitialStep0 = ([int]$bootKept[0].step -eq 0)
          for ($bi = 0; $bi -lt $bootKept.Count; $bi++) {
            $item = $bootKept[$bi]
            $isLast = ($bi -eq ($bootKept.Count - 1))
            if ($hasInitialStep0) {
              $outName = if ($bi -eq 0) { '01_title.png' } else { ('0' + ($bi + 1) + '_boot_' + ($bi + 1) + '.png') }
              $outLabel = if ($bi -eq 0) { 'title' } elseif ($bi -eq 1) { 'dialogue_start' } else { 'dialogue_mid' }
            } else {
              $outName = if ($isLast) { '03_title.png' } else { ('0' + ($bi + 1) + '_boot_' + ($bi + 1) + '.png') }
              $outLabel = if ($isLast) { 'title' } elseif ($bi -eq 0) { 'dialogue_start' } else { 'dialogue_mid' }
            }
            $dstPath = Join-Path $FramesDir $outName
            Copy-Item -LiteralPath $item.tmpPath -Destination $dstPath -Force
            $framesList.Add(@{ label = $outLabel; step = $item.step; path = $dstPath; hash = $item.hash; width = $item.width; height = $item.height }) | Out-Null
          }
        }
        foreach ($bk in $bootKept) {
          if (Test-Path -LiteralPath $bk.tmpPath) { Remove-Item -LiteralPath $bk.tmpPath -Force -ErrorAction SilentlyContinue }
        }
      }
      if (Test-Path -LiteralPath $prevBootFramePath) { Remove-Item -LiteralPath $prevBootFramePath -Force -ErrorAction SilentlyContinue }

      # Optional UI localization verification: click Title -> Config button and capture 04_config.png
      if ($VerifyUiLocalization -eq 1 -and $SkipVision -eq 0 -and -not $processExitedEarly -and $null -eq $errorDialog -and -not $hungDetected -and $framesList.Count -gt 0) {
        $lastTitleEntry = $framesList[$framesList.Count - 1]
        $lastTitleFramePath = [string]$lastTitleEntry.path
        if (-not [string]::IsNullOrEmpty($lastTitleFramePath) -and (Test-Path -LiteralPath $lastTitleFramePath)) {
          Emit-Json @{
            event = 'boot_title_ready'
            frame = $lastTitleFramePath
            width = [int]$lastTitleEntry.width
            height = [int]$lastTitleEntry.height
          }
          $cfgCmdLine = [Console]::In.ReadLine()
          if (-not [string]::IsNullOrWhiteSpace($cfgCmdLine)) {
            $cfgCmd = $cfgCmdLine | ConvertFrom-Json
            if ($cfgCmd.action -eq 'click_config' -and $null -ne $cfgCmd.xNorm -and $null -ne $cfgCmd.yNorm) {
              $cfgPath = Join-Path $FramesDir '04_config.png'
              $cfgClickW = if ([int]$lastTitleEntry.width -gt 0) { [int]$lastTitleEntry.width } else { $mainWin.Width }
              $cfgClickH = if ([int]$lastTitleEntry.height -gt 0) { [int]$lastTitleEntry.height } else { $mainWin.Height }
              $cfgUniform = Invoke-BackgroundFirstClick $mainWin.Hwnd ([double]$cfgCmd.xNorm) ([double]$cfgCmd.yNorm) $cfgClickW $cfgClickH ([string]$lastTitleEntry.hash) $cfgPath
              Start-Sleep -Milliseconds 450
              $cCap = Invoke-CapturePng $mainWin.Hwnd $cfgPath
              if (-not $cCap.uniform -and (Test-Path -LiteralPath $cfgPath)) {
                $distinctHashes.Add($cCap.hash) | Out-Null
                $framesList.Add(@{ label = 'config'; step = ($stepsAdvanced + 1); path = $cfgPath; hash = $cCap.hash; width = $cCap.width; height = $cCap.height }) | Out-Null
              }
            }
          }
        }
      }
    } elseif ($SmokeMode -eq 'direct_scene') {
      $dsStartPath = Join-Path $FramesDir '01_dialogue_start.png'
      $dsStartLocked = $false
      $dsLastHash = $titleHash
      $dsLastSavedPath = ''
      $dsInputTier = 1
      if ($hasNonUniformTitle -and (Test-Path -LiteralPath $titlePath)) {
        Copy-Item -LiteralPath $titlePath -Destination $dsStartPath -Force
        Remove-Item -LiteralPath $titlePath -Force -ErrorAction SilentlyContinue
        $dsStartDlgHash = [PaperCupSmoke.Native]::ComputeBottomRegionHash($dsStartPath)
        $settledStart = Invoke-SettleBottomRegion $mainWin.Hwnd $dsStartPath $settleTmpPath $titleHash $w0 $h0 $dsStartDlgHash $hardDeadline
        $titleHash = $settledStart.hash
        $w0 = $settledStart.width
        $h0 = $settledStart.height
        $dsStartDlgHash = $settledStart.dlgHash
        Copy-Item -LiteralPath $dsStartPath -Destination $prevNonUniformFramePath -Force
        $hasPrevNonUniformFrame = $true
        $framesList[0] = @{ label = 'dialogue_start'; step = 0; path = $dsStartPath; hash = $titleHash; width = $w0; height = $h0; dialogueRegionHash = $dsStartDlgHash }
        $dsStartLocked = $true
        $dsLastHash = $titleHash
        $dsLastSavedPath = $dsStartPath
        $nonUniformLoopFrames++
      }
      $dsSteps = [Math]::Min($AdvanceSteps, 12)
      for ($step = 1; $step -le $dsSteps; $step++) {
        if ($processExitedEarly -or $null -ne $errorDialog -or $hungDetected) { break }
        if ([DateTime]::UtcNow -ge $hardDeadline) { break }
        if (-not (Poll-GameWindowState $false $true)) { break }

        $clickW = if ($mainWin.Width -gt 0) { $mainWin.Width } elseif ($w0 -gt 0) { $w0 } else { 800 }
        $clickH = if ($mainWin.Height -gt 0) { $mainWin.Height } elseif ($h0 -gt 0) { $h0 } else { 600 }
        $safeX = [Math]::Max(8, [int][Math]::Round($clickW * 0.50))
        $safeY = [Math]::Max(8, [int][Math]::Round($clickH * 0.45))

        if ($dsInputTier -ge 3) {
          [PaperCupSmoke.Native]::SendForegroundClick($mainWin.Hwnd, $safeX, $safeY)
        } elseif ($dsInputTier -eq 2) {
          [PaperCupSmoke.Native]::PostClickWithCursorPos($mainWin.Hwnd, $safeX, $safeY)
        } else {
          [PaperCupSmoke.Native]::PostKey($mainWin.Hwnd, 0x0D)
        }
        Start-Sleep -Milliseconds 650
        $stepsAdvanced = $step

        $dsCap = Invoke-CapturePng $mainWin.Hwnd $sampleTmpPath
        $fw = $dsCap.width; $fh = $dsCap.height; $fUniform = $dsCap.uniform; $fHash = $dsCap.hash
        if (-not $fUniform -and $hasPrevNonUniformFrame) {
          $dlgDiff = [PaperCupSmoke.Native]::CompareBottomRegionDiffRatio($prevNonUniformFramePath, $sampleTmpPath)
          $fullDiff = [PaperCupSmoke.Native]::CompareBitmapDiffRatio($prevNonUniformFramePath, $sampleTmpPath)
          $stepNotAdvanced = ($dlgDiff -lt 0.005 -and $fullDiff -lt 0.015)
          if ($stepNotAdvanced -and $dsInputTier -lt 2) {
            if ($fw -gt 0 -and $fh -gt 0) {
              $safeX = [Math]::Max(8, [int][Math]::Round($fw * 0.50))
              $safeY = [Math]::Max(8, [int][Math]::Round($fh * 0.45))
            }
            [PaperCupSmoke.Native]::PostClickWithCursorPos($mainWin.Hwnd, $safeX, $safeY)
            Start-Sleep -Milliseconds 450
            $dsCap = Invoke-CapturePng $mainWin.Hwnd $sampleTmpPath
            $fw = $dsCap.width; $fh = $dsCap.height; $fUniform = $dsCap.uniform; $fHash = $dsCap.hash
            if (-not $fUniform) {
              $dlgDiff = [PaperCupSmoke.Native]::CompareBottomRegionDiffRatio($prevNonUniformFramePath, $sampleTmpPath)
              $fullDiff = [PaperCupSmoke.Native]::CompareBitmapDiffRatio($prevNonUniformFramePath, $sampleTmpPath)
              $stepNotAdvanced = ($dlgDiff -lt 0.005 -and $fullDiff -lt 0.015)
              if (-not $stepNotAdvanced) { $dsInputTier = 2 }
            }
          }
          if ($stepNotAdvanced -and $dsInputTier -lt 3 -and -not $fUniform) {
            if ($StrictSilent -eq 1) {
              $script:inputIgnoredBackground = $true
            } else {
              $inputMode = 'foreground_fallback'
              if ($fw -gt 0 -and $fh -gt 0) {
                $safeX = [Math]::Max(8, [int][Math]::Round($fw * 0.50))
                $safeY = [Math]::Max(8, [int][Math]::Round($fh * 0.45))
              }
              [PaperCupSmoke.Native]::SendForegroundClick($mainWin.Hwnd, $safeX, $safeY)
              Start-Sleep -Milliseconds 450
              $dsCap = Invoke-CapturePng $mainWin.Hwnd $sampleTmpPath
              $fw = $dsCap.width; $fh = $dsCap.height; $fUniform = $dsCap.uniform; $fHash = $dsCap.hash
              if (-not $fUniform) {
                $dlgDiff = [PaperCupSmoke.Native]::CompareBottomRegionDiffRatio($prevNonUniformFramePath, $sampleTmpPath)
                $fullDiff = [PaperCupSmoke.Native]::CompareBitmapDiffRatio($prevNonUniformFramePath, $sampleTmpPath)
                if ($dlgDiff -ge 0.005 -or $fullDiff -ge 0.015) { $dsInputTier = 3 }
              }
            }
          }
        }
        if (-not $fUniform) {
          $curDlgHash = [PaperCupSmoke.Native]::ComputeBottomRegionHash($sampleTmpPath)
          $settledStep = Invoke-SettleBottomRegion $mainWin.Hwnd $sampleTmpPath $settleTmpPath $fHash $fw $fh $curDlgHash $hardDeadline
          $fHash = $settledStep.hash
          $fw = $settledStep.width
          $fh = $settledStep.height
          $curDlgHash = $settledStep.dlgHash

          $distinctHashes.Add($fHash) | Out-Null
          $nonUniformLoopFrames++
          $dsLastHash = $fHash
          if ($hasPrevNonUniformFrame) {
            $diffRatio = [PaperCupSmoke.Native]::CompareBitmapDiffRatio($prevNonUniformFramePath, $sampleTmpPath)
            if ($diffRatio -ge 0.02) {
              $meaningfulTransitions++
            }
          }
          Copy-Item -LiteralPath $sampleTmpPath -Destination $prevNonUniformFramePath -Force
          $hasPrevNonUniformFrame = $true
          if (-not $dsStartLocked) {
            Copy-Item -LiteralPath $sampleTmpPath -Destination $dsStartPath -Force
            if (Test-Path -LiteralPath $titlePath) { Remove-Item -LiteralPath $titlePath -Force -ErrorAction SilentlyContinue }
            $framesList[0] = @{ label = 'dialogue_start'; step = $step; path = $dsStartPath; hash = $fHash; width = $fw; height = $fh; dialogueRegionHash = $curDlgHash }
            $dsStartLocked = $true
            $dsLastSavedPath = $dsStartPath
          } elseif ($MaxScreenshots -ge 2) {
            $dlgChanged = $true
            if (-not [string]::IsNullOrEmpty($dsLastSavedPath) -and (Test-Path -LiteralPath $dsLastSavedPath)) {
              $savedDlgDiff = [PaperCupSmoke.Native]::CompareBottomRegionDiffRatio($dsLastSavedPath, $sampleTmpPath)
              $savedFullDiff = [PaperCupSmoke.Native]::CompareBitmapDiffRatio($dsLastSavedPath, $sampleTmpPath)
              $dlgChanged = ($savedDlgDiff -ge 0.005 -or $savedFullDiff -ge 0.015)
            }
            if ($dlgChanged -or $framesList.Count -eq 1) {
              if ($framesList.Count -lt ($MaxScreenshots - 1)) {
                $slotNum = $framesList.Count + 1
                $dstPath = Join-Path $FramesDir ("{0:D2}_dialogue_step_{1:D2}.png" -f $slotNum, $step)
                Copy-Item -LiteralPath $sampleTmpPath -Destination $dstPath -Force
                $framesList.Add(@{ label = 'dialogue_mid'; step = $step; path = $dstPath; hash = $fHash; width = $fw; height = $fh; dialogueRegionHash = $curDlgHash }) | Out-Null
                $dsLastSavedPath = $dstPath
              } else {
                $dstPath = Join-Path $FramesDir ("{0:D2}_dialogue_end.png" -f $MaxScreenshots)
                Copy-Item -LiteralPath $sampleTmpPath -Destination $dstPath -Force
                $entry = @{ label = 'dialogue_end'; step = $step; path = $dstPath; hash = $fHash; width = $fw; height = $fh; dialogueRegionHash = $curDlgHash }
                if ($framesList.Count -lt $MaxScreenshots) {
                  $framesList.Add($entry) | Out-Null
                } else {
                  $framesList[$MaxScreenshots - 1] = $entry
                }
                $dsLastSavedPath = $dstPath
              }
            }
          }
        }
      }
      if ($framesList.Count -ge 2) {
        $framesList[$framesList.Count - 1].label = 'dialogue_end'
      }
    } else {
    # If the frame immediately after clicking Start / pressing Enter is a near-uniform fade-out,
    # wait briefly (within time budget) for the transition to settle before advancing dialogue.
    if ($postStartUniform -and -not $processExitedEarly -and $null -eq $errorDialog) {
      for ($fi = 0; $fi -lt 4; $fi++) {
        if ([DateTime]::UtcNow -ge $hardDeadline) { break }
        if (-not (Poll-GameWindowState $false $true)) { break }
        Start-Sleep -Milliseconds 500
        $fCap = Invoke-CapturePng $mainWin.Hwnd $sampleTmpPath
        if (-not $fCap.uniform) {
          $distinctHashes.Add($fCap.hash) | Out-Null
          $postStartUniform = $false
          break
        }
      }
    }

    function Send-AutoAdvanceKey([IntPtr]$hwnd, [int]$vk, [bool]$fg) {
      if ($fg) { [PaperCupSmoke.Native]::SendForegroundKey($hwnd, $vk) } else { [PaperCupSmoke.Native]::PostKey($hwnd, $vk) }
    }
    function Save-AutoSlot([string]$fileName, [string]$label, [int]$stepNum, [string]$hashVal, [int]$wVal, [int]$hVal, [int]$replaceIdx = -1) {
      $dstPath = Join-Path $FramesDir $fileName
      Copy-Item -LiteralPath $sampleTmpPath -Destination $dstPath -Force
      $entry = @{ label = $label; step = $stepNum; path = $dstPath; hash = $hashVal; width = $wVal; height = $hVal }
      if ($replaceIdx -ge 0) { $framesList[$replaceIdx] = $entry; return $replaceIdx }
      $framesList.Add($entry) | Out-Null
      return ($framesList.Count - 1)
    }

    $lastSampleUniform = $postStartUniform
    $targetSteps = $AdvanceSteps
    $maxTransitionSteps = $targetSteps + [Math]::Min(8, [Math]::Max(3, [int][Math]::Ceiling($AdvanceSteps / 3)))
    for ($step = 1; $step -le $maxTransitionSteps; $step++) {
      if ($processExitedEarly -or $null -ne $errorDialog -or $hungDetected) { break }
      if ([DateTime]::UtcNow -ge $hardDeadline) { break }
      if (-not (Poll-GameWindowState $false $true)) { break }

      Send-AutoAdvanceKey $mainWin.Hwnd 0x0D $useForeground
      if ($SkipVision -ne 0 -and $meaningfulTransitions -eq 0 -and $step -ge 3 -and ($step % 2 -eq 1)) {
        Send-AutoAdvanceKey $mainWin.Hwnd 0x20 $useForeground
      }
      Start-Sleep -Milliseconds 550
      $stepsAdvanced = $step

      if (($step % 2 -eq 0) -or ($step -ge $targetSteps)) {
        $aCap = Invoke-CapturePng $mainWin.Hwnd $sampleTmpPath
        $fw = $aCap.width; $fh = $aCap.height; $fUniform = $aCap.uniform; $fHash = $aCap.hash
        $lastSampleUniform = [bool]$fUniform
        if (-not $fUniform) {
          $distinctHashes.Add($fHash) | Out-Null
          $nonUniformLoopFrames++
          if ($hasPrevNonUniformFrame) {
            $diffRatio = [PaperCupSmoke.Native]::CompareBitmapDiffRatio($prevNonUniformFramePath, $sampleTmpPath)
            if ($diffRatio -ge 0.02) { $meaningfulTransitions++ }
          }
          Copy-Item -LiteralPath $sampleTmpPath -Destination $prevNonUniformFramePath -Force
          $hasPrevNonUniformFrame = $true
          if ($MaxScreenshots -ge 2) {
            if ($slotStartIdx -lt 0) {
              $slotStartIdx = Save-AutoSlot '02_dialogue_start.png' 'dialogue_start' $step $fHash $fw $fh $(if ($fallbackSampleSaved -and $framesList.Count -ge 2) { 1 } else { -1 })
            } elseif ($MaxScreenshots -gt 4 -and $framesList.Count -lt ($MaxScreenshots - 1) -and ($slotMidIdx -lt 0 -or $fHash -ne $framesList[$framesList.Count - 1].hash)) {
              $newIdx = Save-AutoSlot ("{0:D2}_dialogue_mid.png" -f ($framesList.Count + 1)) 'dialogue_mid' $step $fHash $fw $fh
              if ($slotMidIdx -lt 0) { $slotMidIdx = $newIdx }
            } elseif ($MaxScreenshots -eq 4 -and ($step -le $midStep -or $slotMidIdx -lt 0)) {
              $slotMidIdx = Save-AutoSlot '03_dialogue_mid.png' 'dialogue_mid' $step $fHash $fw $fh $slotMidIdx
            } else {
              $slotEndIdx = Save-AutoSlot ("{0:D2}_dialogue_end.png" -f $MaxScreenshots) 'dialogue_end' $step $fHash $fw $fh $slotEndIdx
            }
          }
        } elseif ($MaxScreenshots -ge 2 -and $slotStartIdx -lt 0 -and -not $fallbackSampleSaved) {
          Save-AutoSlot '02_dialogue_start.png' 'dialogue_start' $step $fHash $fw $fh | Out-Null
          $fallbackSampleSaved = $true
        }
        if ($step -ge 2 -and $step -le 4 -and ($distinctHashes.Count -le 1 -or ($nonUniformLoopFrames -ge 2 -and $meaningfulTransitions -eq 0)) -and -not $useForeground) {
          if ($StrictSilent -eq 1) {
            $script:inputIgnoredBackground = $true
          } else {
            $useForeground = $true
            $inputMode = 'foreground_fallback'
          }
        }
        if ($step -ge $targetSteps) {
          $needsTransitionTail = ($lastSampleUniform -or ($MaxScreenshots -ge 3 -and $slotEndIdx -lt 0))
          if (-not $needsTransitionTail) { break }
        }
      }
    }
    }

    foreach ($tmpCleanupPath in @($sampleTmpPath, $settleTmpPath, $prevNonUniformFramePath, $probePath)) {
      if (-not [string]::IsNullOrWhiteSpace($tmpCleanupPath) -and (Test-Path -LiteralPath $tmpCleanupPath)) {
        Remove-Item -LiteralPath $tmpCleanupPath -Force -ErrorAction SilentlyContinue
      }
    }
  } else {
    $processExitedEarly = [bool]$proc.HasExited
    $windowWaitTimeout = (-not $processExitedEarly)
    try {
      $snapPids = [PaperCupSmoke.Native]::GetJobPids($job, [uint32]$proc.Id)
      Record-JobProcesses $snapPids
      $snapWins = [PaperCupSmoke.Native]::FindJobWindows($snapPids)
      foreach ($swin in $snapWins) {
        $observedWindows += ($swin.ClassName + ':' + $swin.Title + ' (' + $swin.Width + 'x' + $swin.Height + ')')
      }
    } catch {}
    $timeoutDesk = Get-DesktopDiagState
    Emit-Json @{
      event = 'ready'
      pid = [int]$proc.Id
      windowTitle = ''
      titleFrame = ''
      latestFrame = ''
      width = 0
      height = 0
      captureMethod = (Get-EffectiveCaptureMethod)
      wgcDiag = (Get-EffectiveWgcDiag)
      desktopLocked = $timeoutDesk.desktopLocked
      inactiveDesktop = $timeoutDesk.inactiveDesktop
      threadDesktop = $timeoutDesk.threadDesktop
      inputDesktop = $timeoutDesk.inputDesktop
    }
    $null = [Console]::In.ReadLine()
  }

  # Read real exit code of the actual main-window child process (e.g. when launcher spawned child engine exe)
  if ($mainProcHandle -ne [IntPtr]::Zero) {
    [uint32]$childExit = 0
    $gotExit = [PaperCupSmoke.Native]::GetExitCodeProcess($mainProcHandle, [ref]$childExit)
    if ($processExitedEarly -and $gotExit -and $childExit -eq [PaperCupSmoke.Native]::STILL_ACTIVE) {
      for ($wi = 0; $wi -lt 50; $wi++) {
        Start-Sleep -Milliseconds 50
        $gotExit = [PaperCupSmoke.Native]::GetExitCodeProcess($mainProcHandle, [ref]$childExit)
        if (-not $gotExit -or $childExit -ne [PaperCupSmoke.Native]::STILL_ACTIVE) { break }
      }
    }
    if ($gotExit -and $childExit -ne [PaperCupSmoke.Native]::STILL_ACTIVE) {
      $exitCode = [BitConverter]::ToInt32([BitConverter]::GetBytes($childExit), 0)
    }
  }
  if ($null -eq $exitCode -and $null -ne $proc) {
    if ($processExitedEarly -and -not $proc.HasExited) {
      try { $proc.WaitForExit(500) | Out-Null } catch {}
    }
    if ($proc.HasExited) {
      $exitCode = $proc.ExitCode
    }
  }
} catch {
  $launchErr = $_.Exception.Message
} finally {
  if ($null -ne $muteGuard) {
    try { $muteGuard.Dispose() } catch {}
    $muteGuard = $null
  }
  try { [PaperCupSmoke.Native]::RestoreSystemSleep() | Out-Null } catch {}
  if ($mainProcHandle -ne [IntPtr]::Zero) {
    [PaperCupSmoke.Native]::CloseHandle($mainProcHandle) | Out-Null
    $mainProcHandle = [IntPtr]::Zero
  }
  if ($job -ne [IntPtr]::Zero) {
    [PaperCupSmoke.Native]::TerminateJobObject($job, 0) | Out-Null
    [PaperCupSmoke.Native]::CloseHandle($job) | Out-Null
  }
  if ($null -ne $proc -and -not $proc.HasExited) {
    try { $proc.Kill() } catch {}
  }
}

# Query Windows Application Event Log (ID 1000, Application Error) for crashes of ANY observed Job process during this run
$observedProcessNames = @([System.Linq.Enumerable]::ToArray($observedProcessNamesSet))
$crashEvent = $null
try {
  $evts = Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = 'Application Error'; Id = 1000; StartTime = $launchStart } -MaxEvents 15 -ErrorAction SilentlyContinue
  $match = $evts | Where-Object {
    $evt = $_
    $ps = $evt.Properties
    $hit = $false
    foreach ($procExeName in $observedProcessNames) {
      if ([string]::IsNullOrWhiteSpace($procExeName)) { continue }
      if (($null -ne $ps -and $ps.Count -ge 1 -and ([string]$ps[0].Value -ieq $procExeName)) -or
          ($null -ne $ps -and $ps.Count -ge 11 -and (([string]$ps[10].Value).IndexOf($procExeName, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) -or
          ($null -ne $evt.Message -and (([string]$evt.Message).IndexOf($procExeName, [System.StringComparison]::OrdinalIgnoreCase) -ge 0))) {
        $hit = $true
        break
      }
    }
    $hit
  } | Select-Object -First 1
  if ($null -ne $match) {
    $msg = if ($null -ne $match.Message) { [string]$match.Message } else { '' }
    $mod = ''
    $code = ''
    $off = ''
    # Language-independent structured EventData Properties for Application Error ID 1000:
    # [0]=AppName, [3]=ModuleName, [6]=ExceptionCode (raw hex), [7]=FaultingOffset (raw hex)
    $props = $match.Properties
    if ($null -ne $props -and $props.Count -ge 8) {
      $rawMod = ([string]$props[3].Value).Trim()
      if (-not [string]::IsNullOrWhiteSpace($rawMod)) { $mod = $rawMod }
      $rawCode = ([string]$props[6].Value).Trim()
      if ($rawCode -match '^(?:0x)?([0-9a-fA-F]+)$') { $code = '0x' + $Matches[1].ToLowerInvariant() }
      $rawOff = ([string]$props[7].Value).Trim()
      if ($rawOff -match '^(?:0x)?([0-9a-fA-F]+)$') { $off = '0x' + $Matches[1].ToLowerInvariant() }
    }
    # Multi-language regex fallback (EN / ZH-CN / JA-JP, pure ASCII \uXXXX escapes)
    if ([string]::IsNullOrWhiteSpace($mod) -and $msg -match '(?:Faulting module name|\u9519\u8bef\u6a21\u5757\u540d\u79f0|\u969c\u5bb3\u304c\u767a\u751f\u3057\u3066\u3044\u308b\u30e2\u30b8\u30e5\u30fc\u30eb\u540d)\s*[:\uff1a]\s*([^,\uff0c\u3001\r\n]+)') {
      $mod = $Matches[1].Trim()
    }
    if ([string]::IsNullOrWhiteSpace($code) -and $msg -match '(?:Exception code|\u5f02\u5e38\u4ee3\u7801|\u4f8b\u5916\u30b3\u30fc\u30c9)\s*[:\uff1a]\s*(0x[0-9a-fA-F]+)') {
      $code = $Matches[1].Trim().ToLowerInvariant()
    }
    if ([string]::IsNullOrWhiteSpace($off) -and $msg -match '(?:Fault offset|\u9519\u8bef\u504f\u79fb\u91cf|\u969c\u5bb3\u30aa\u30d5\u30bb\u30c3\u30c8)\s*[:\uff1a]\s*(0x[0-9a-fA-F]+)') {
      $off = $Matches[1].Trim().ToLowerInvariant()
    }
    $crashEvent = @{
      faultingModule = $mod
      exceptionCode = $code
      faultOffset = $off
      rawEvent = $msg.Substring(0, [Math]::Min(600, $msg.Length))
    }
  }
} catch {}

$dialogueTransitionsCount = 0
$prevDlgHash = ''
foreach ($fr in $framesList) {
  $dh = if ($fr.ContainsKey('dialogueRegionHash')) { [string]$fr.dialogueRegionHash } else { '' }
  if (-not [string]::IsNullOrEmpty($dh)) {
    if (-not [string]::IsNullOrEmpty($prevDlgHash) -and $prevDlgHash -ne $dh) {
      $dialogueTransitionsCount++
    }
    $prevDlgHash = $dh
  }
}

$doneDesk = Get-DesktopDiagState
$sw.Stop()
Emit-Json @{
  event = 'done'
  launched = ([string]::IsNullOrEmpty($launchErr))
  processStarted = $processStarted
  launchError = $launchErr
  windowFound = $windowFound
  windowTitle = $windowTitle
  mainProcessName = $mainProcessName
  observedProcessNames = $observedProcessNames
  inputMode = $(if ($windowFound) { $inputMode } else { 'none' })
  inputIgnoredBackground = [bool]$inputIgnoredBackground
  stepsAdvanced = $stepsAdvanced
  durationMs = [int]$sw.ElapsedMilliseconds
  processExitedEarly = $processExitedEarly
  windowWaitTimeout = $windowWaitTimeout
  observedWindows = $observedWindows
  exitCode = $exitCode
  hungDetected = $hungDetected
  frozenScreen = (($distinctHashes.Count -le 1) -or ($meaningfulTransitions -eq 0 -and $nonUniformLoopFrames -gt 0))
  captureMethod = (Get-EffectiveCaptureMethod)
  wgcDiag = (Get-EffectiveWgcDiag)
  desktopLocked = $doneDesk.desktopLocked
  inactiveDesktop = $doneDesk.inactiveDesktop
  threadDesktop = $doneDesk.threadDesktop
  inputDesktop = $doneDesk.inputDesktop
  errorDialog = $errorDialog
  crashEvent = $crashEvent
  dialogueTransitions = $dialogueTransitionsCount
  frames = @($framesList.ToArray())
}
`;

export function getWindowsSmokeDriverSource(): string {
  return `${WINDOWS_SMOKE_DRIVER_PS1_HEADER}${loadWin32DriverCSharp()}${WINDOWS_SMOKE_DRIVER_PS1_FOOTER}`;
}

/**
 * Write the Windows PowerShell smoke driver script with a UTF-8 BOM (`\uFEFF`)
 * so Windows PowerShell 5.1 never falls back to legacy ANSI (e.g. CP932) parsing.
 */
export function writeWindowsSmokeDriverScript(scriptPath: string): void {
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, `\uFEFF${getWindowsSmokeDriverSource()}`, 'utf8');
}

const TEXTRACTOR_HEADER_RE = /^\[([^\]]+)\]\s*(.*)$/;
const TEXTRACTOR_IGNORED_THREAD_RE = /(?:^|:)(?:Clipboard|Console)(?::|$)/i;

function parseTextractorLineWithState(
  rawLine: string,
  state: { ignoringThread: boolean }
): string | null {
  const cleaned = rawLine.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return null;
  const headerMatch = TEXTRACTOR_HEADER_RE.exec(cleaned);
  if (headerMatch) {
    const header = headerMatch[1];
    if (TEXTRACTOR_IGNORED_THREAD_RE.test(header)) {
      state.ignoringThread = true;
      return null;
    }
    state.ignoringThread = false;
    const stripped = headerMatch[2].trim();
    if (!stripped) return null;
    if (/^(?:Usage:|Attached|Detached|Textractor|Console|Invalid)/i.test(stripped)) return null;
    return stripped;
  }
  // Continuation line (multi-line payload without a thread header):
  // discard whenever the active thread is Clipboard/Console so multi-line clipboard content never leaks.
  if (state.ignoringThread) return null;
  if (/^(?:Usage:|Attached|Detached|Textractor|Console|Invalid)/i.test(cleaned)) return null;
  return cleaned;
}

export interface TextractorStreamParser {
  push(chunk: Buffer): string[];
  flush(): string[];
}

/**
 * Stateful Textractor CLI stdout parser that locks encoding once detected (UTF-16LE vs UTF-8),
 * preserves odd-byte code-unit boundaries via `StringDecoder`, buffers partial lines across
 * OS pipe chunks, and tracks the active Textractor thread header so multi-line Clipboard/Console
 * outputs never pollute hooked game text.
 */
export function createTextractorStreamParser(
  forcedEncoding?: 'utf16le' | 'utf8'
): TextractorStreamParser {
  let decoder: StringDecoder | null = forcedEncoding ? new StringDecoder(forcedEncoding) : null;
  let pendingInit: Buffer = Buffer.alloc(0);
  let lineBuf = '';
  const threadState = { ignoringThread: false };

  const initDecoderFromBuffer = (buf: Buffer): void => {
    if (decoder) return;
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      decoder = new StringDecoder('utf16le');
    } else if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      decoder = new StringDecoder('utf8');
    } else if (buf.includes(0)) {
      decoder = new StringDecoder('utf16le');
    } else {
      decoder = new StringDecoder('utf8');
    }
  };

  const drainCompleteLines = (text: string): string[] => {
    if (!text) return [];
    lineBuf += text;
    const parts = lineBuf.split(/\r?\n/);
    lineBuf = parts.pop() ?? '';
    const out: string[] = [];
    for (const part of parts) {
      const parsed = parseTextractorLineWithState(part, threadState);
      if (parsed) out.push(parsed);
    }
    return out;
  };

  return {
    push(chunk: Buffer): string[] {
      if (!chunk || chunk.length === 0) return [];
      if (!decoder) {
        pendingInit = pendingInit.length > 0 ? Buffer.concat([pendingInit, chunk]) : chunk;
        // Wait for at least 2 bytes before locking UTF-16LE vs UTF-8 (a 1-byte split of ASCII UTF-16LE lacks the 0x00 high byte)
        if (pendingInit.length < 2) return [];
        initDecoderFromBuffer(pendingInit);
        const toDecode = pendingInit;
        pendingInit = Buffer.alloc(0);
        return drainCompleteLines(decoder!.write(toDecode));
      }
      return drainCompleteLines(decoder.write(chunk));
    },
    flush(): string[] {
      const out: string[] = [];
      if (!decoder && pendingInit.length > 0) {
        initDecoderFromBuffer(pendingInit);
        const toDecode = pendingInit;
        pendingInit = Buffer.alloc(0);
        out.push(...drainCompleteLines(decoder!.write(toDecode)));
      }
      if (decoder) {
        const tail = decoder.end();
        if (tail) out.push(...drainCompleteLines(tail));
      }
      if (lineBuf) {
        const parsed = parseTextractorLineWithState(lineBuf, threadState);
        lineBuf = '';
        if (parsed) out.push(parsed);
      }
      return out;
    },
  };
}

export function parseTextractorOutputChunk(buf: Buffer): string[] {
  const parser = createTextractorStreamParser();
  return [...parser.push(buf), ...parser.flush()];
}

function spawnTextractorSession(cliPath: string, pid: number): {
  lines: string[];
  stop: () => void;
} {
  const lines: string[] = [];
  let child: ChildProcess | null = null;
  const parser = createTextractorStreamParser();
  const pushLines = (items: string[]) => {
    for (const line of items) {
      if (lines.length < 200) lines.push(line);
    }
  };
  try {
    child = spawn(cliPath, [], {
      cwd: path.dirname(cliPath),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout?.on('data', (buf: Buffer) => {
      pushLines(parser.push(buf));
    });
    child.stdout?.on('end', () => {
      pushLines(parser.flush());
    });
    // TextractorCLI.exe reads stdin in UTF-16LE (_O_U16TEXT)
    child.stdin?.write(Buffer.from(`attach -P${pid}\r\n`, 'utf16le'));
  } catch {
    // Non-fatal: hook.unavailable warning will record this
  }
  return {
    lines,
    stop: () => {
      pushLines(parser.flush());
      if (!child) return;
      try {
        child.stdin?.write(Buffer.from(`detach -P${pid}\r\n`, 'utf16le'));
      } catch {
        // ignore
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
      child = null;
    },
  };
}

const MAX_DRIVER_LOG_CHARS = 64 * 1024;

function appendBoundedLog(buf: string, chunk: string): string {
  if (buf.length >= MAX_DRIVER_LOG_CHARS) return buf;
  return buf + chunk.slice(0, MAX_DRIVER_LOG_CHARS - buf.length);
}

function normalizeCaptureMethod(raw: unknown): SmokeDriverRunResult['captureMethod'] | undefined {
  return raw === 'wgc' || raw === 'printwindow' || raw === 'copyfromscreen' || raw === 'black_fallback'
    ? raw
    : undefined;
}

function makeHarnessFailureResult(
  errorMsg: string,
  overrides: Partial<SmokeDriverRunResult> = {}
): SmokeDriverRunResult {
  return {
    launched: false,
    harnessFailed: true,
    harnessError: errorMsg,
    launchError: errorMsg,
    windowFound: false,
    inputMode: 'none',
    stepsAdvanced: 0,
    durationMs: 0,
    processExitedEarly: true,
    hungDetected: false,
    frozenScreen: true,
    frames: [],
    textractorLines: [],
    ...overrides,
  };
}

interface DesktopDiagFields {
  captureMethod?: SmokeDriverRunResult['captureMethod'];
  desktopLocked?: boolean;
  inactiveDesktop?: boolean;
  threadDesktop?: string;
  inputDesktop?: string;
  wgcDiag?: string;
}

function extractDesktopDiag(msg: Record<string, unknown>, fallback: DesktopDiagFields = {}): DesktopDiagFields {
  const captureMethod = normalizeCaptureMethod(msg.captureMethod) ?? fallback.captureMethod;
  const desktopLocked = typeof msg.desktopLocked === 'boolean' ? msg.desktopLocked : fallback.desktopLocked;
  const inactiveDesktop = typeof msg.inactiveDesktop === 'boolean' ? msg.inactiveDesktop : fallback.inactiveDesktop;
  const threadDesktop = (typeof msg.threadDesktop === 'string' && msg.threadDesktop) || fallback.threadDesktop;
  const inputDesktop = (typeof msg.inputDesktop === 'string' && msg.inputDesktop) || fallback.inputDesktop;
  const wgcDiag = (typeof msg.wgcDiag === 'string' && msg.wgcDiag) || fallback.wgcDiag;
  return {
    ...(captureMethod ? { captureMethod } : {}),
    ...(typeof desktopLocked === 'boolean' ? { desktopLocked } : {}),
    ...(typeof inactiveDesktop === 'boolean' ? { inactiveDesktop } : {}),
    ...(threadDesktop ? { threadDesktop } : {}),
    ...(inputDesktop ? { inputDesktop } : {}),
    ...(wgcDiag ? { wgcDiag } : {}),
  };
}

export const windowsSmokeDriver: SmokeExecutionDriver = {
  async run(input: SmokeDriverInput): Promise<SmokeDriverRunResult> {
    if (process.platform !== 'win32') {
      return makeHarnessFailureResult('当前运行环境不是 Windows，无法执行 Win32 游戏冒烟测试。');
    }

    const scriptPath = path.join(input.sandboxDir, '_papercup_smoke_driver.ps1');
    writeWindowsSmokeDriverScript(scriptPath);
    fs.mkdirSync(input.framesDir, { recursive: true });

    const args = [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
      '-ExePath', input.exePath,
      '-WorkDir', path.dirname(input.exePath),
      '-FramesDir', input.framesDir,
      '-TimeoutSec', String(input.config.timeoutSec),
      '-AdvanceSteps', String(input.config.advanceSteps),
      '-MaxScreenshots', String(input.config.maxScreenshots),
      '-SmokeMode', input.smokeMode ?? 'auto',
      '-SkipVision', input.config.visionEnabled ? '0' : '1',
      '-VerifyUiLocalization', input.verifyUiLocalization ? '1' : '0',
      '-StrictSilent', input.config.strictSilent ? '1' : '0',
      '-MuteAudio', input.config.muteAudio === false ? '0' : '1',
    ];
    if (input.useLocaleEmulator && input.leProcPath) {
      args.push('-LeProcPath', input.leProcPath);
      if (input.leProfileGuid) args.push('-LeProfileGuid', input.leProfileGuid);
    }

    return new Promise<SmokeDriverRunResult>((resolve) => {
      const child = spawn('powershell.exe', args, {
        cwd: input.sandboxDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let trSession: { lines: string[]; stop: () => void } | null = null;
      let donePayload: Record<string, unknown> | null = null;
      let readyDiag: DesktopDiagFields = {};
      let driverReadyReceived = false;
      let visionClickAttempted = false;
      let configButtonClicked = false;
      let stdoutBuf = '';
      let stderrBuf = '';
      let settled = false;
      let childClosed = false;
      let visionInFlight = false;
      const visionAbort = new AbortController();
      const rl = readline.createInterface({ input: child.stdout! });

      const buildLog = (exitCode: number | null = null): SmokeDriverLog => ({ stdout: stdoutBuf, stderr: stderrBuf, exitCode });

      const finish = (res: SmokeDriverRunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        if (input.signal) input.signal.removeEventListener('abort', onAbort);
        if (!visionAbort.signal.aborted) visionAbort.abort();
        try { rl.close(); } catch { /* ignore */ }
        trSession?.stop();
        try {
          if (process.platform === 'win32' && child.pid && !childClosed) {
            const killer = spawn(
              path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
              ['/F', '/T', '/PID', String(child.pid)],
              { stdio: 'ignore', detached: true, windowsHide: true }
            );
            killer.once('error', () => {});
            killer.unref();
          }
          if (!child.killed) child.kill();
        } catch { /* ignore */ }
        resolve(res);
      };

      const onAbort = () => {
        if (!visionAbort.signal.aborted) visionAbort.abort();
        finish(
          makeHarnessFailureResult('冒烟测试已被用户中止。', {
            driverLog: buildLog(null),
            frozenScreen: false,
            textractorLines: trSession?.lines ?? [],
          })
        );
      };
      if (input.signal?.aborted) { onAbort(); return; }
      input.signal?.addEventListener('abort', onAbort, { once: true });

      const hardTimer = setTimeout(() => {
        if (!driverReadyReceived) {
          finish(
            makeHarnessFailureResult(
              `冒烟驱动在游戏启动前超过硬超时（${input.config.timeoutSec}s）未回报就绪状态。`,
              {
                driverLog: buildLog(null),
                durationMs: input.config.timeoutSec * 1000,
                processExitedEarly: false,
                textractorLines: trSession?.lines ?? [],
              }
            )
          );
          return;
        }
        finish({
          launched: true,
          launchError: `冒烟测试超过硬超时（${input.config.timeoutSec}s），已强制终止进程树。`,
          driverLog: buildLog(null),
          windowFound: true,
          inputMode: 'none',
          stepsAdvanced: 0,
          durationMs: input.config.timeoutSec * 1000,
          processExitedEarly: false,
          hungDetected: true,
          frozenScreen: true,
          frames: [],
          textractorLines: trSession?.lines ?? [],
        });
      }, (input.config.timeoutSec + 10) * 1000);

      child.on('error', (err) => {
        stderrBuf = appendBoundedLog(stderrBuf, `\n[spawn error] ${err.message}\n`);
        finish(
          makeHarnessFailureResult(`无法启动 PowerShell 冒烟驱动进程：${err.message}`, {
            driverLog: buildLog(null),
            textractorLines: trSession?.lines ?? [],
          })
        );
      });

      const writeStdinJson = (obj: Record<string, unknown>) => {
        if (settled || childClosed) return;
        try { child.stdin?.write(JSON.stringify(obj) + '\n'); } catch { /* ignore closed stdin */ }
      };

      const handleLine = async (line: string): Promise<void> => {
        stdoutBuf = appendBoundedLog(stdoutBuf, `${line}\n`);
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(trimmed) as Record<string, unknown>; } catch { return; }
        if (msg.event === 'driver_ready') {
          driverReadyReceived = true;
        } else if (msg.event === 'ready') {
          driverReadyReceived = true;
          readyDiag = extractDesktopDiag(msg, readyDiag);
          const pid = Number(msg.pid || 0);
          if (pid > 0 && input.textractorCliPath && !settled && !childClosed) {
            trSession = spawnTextractorSession(input.textractorCliPath, pid);
          }
          writeStdinJson({ action: 'continue' });
        } else if (msg.event === 'boot_title_ready') {
          const framePath = typeof msg.frame === 'string' ? msg.frame : '';
          let reply: Record<string, unknown> = { action: 'done' };
          if (
            !settled && !childClosed && framePath && input.verifyUiLocalization &&
            input.config.visionEnabled && input.vision?.locateConfigButton
          ) {
            visionClickAttempted = true;
            visionInFlight = true;
            try {
              const loc = await input.vision.locateConfigButton(framePath, visionAbort.signal);
              if (loc.found && typeof loc.xNorm === 'number' && typeof loc.yNorm === 'number') {
                configButtonClicked = true;
                reply = { action: 'click_config', xNorm: loc.xNorm, yNorm: loc.yNorm };
              }
            } catch {
              // Fall back gracefully without failing boot capture
            } finally {
              visionInFlight = false;
            }
          }
          writeStdinJson(reply);
        } else if (msg.event === 'done') {
          donePayload = msg;
        }
      };

      // Serialize stdout JSON-line processing so async locateConfigButton never races with done/close.
      let lineChain: Promise<void> = Promise.resolve();
      rl.on('line', (line) => { lineChain = lineChain.then(() => handleLine(line)).catch(() => {}); });
      child.stderr?.on('data', (chunk) => { stderrBuf = appendBoundedLog(stderrBuf, String(chunk)); });

      child.on('close', (code) => {
        childClosed = true;
        if (visionInFlight && !visionAbort.signal.aborted) visionAbort.abort();
        void lineChain.finally(() => {
          if (settled) return;
          if (!donePayload) {
            finish(
              makeHarnessFailureResult(stderrBuf.trim().slice(0, 2000) || '冒烟驱动进程异常退出且未返回结果。', {
                driverLog: buildLog(typeof code === 'number' ? code : null),
                textractorLines: trSession?.lines ?? [],
              })
            );
            return;
          }
          const rawFrames = Array.isArray(donePayload.frames) ? (donePayload.frames as Array<Record<string, unknown>>) : [];
          finish({
            launched: Boolean(donePayload.launched),
            launchError: typeof donePayload.launchError === 'string' ? donePayload.launchError : undefined,
            driverLog: buildLog(typeof code === 'number' ? code : null),
            windowFound: Boolean(donePayload.windowFound),
            windowTitle: typeof donePayload.windowTitle === 'string' ? donePayload.windowTitle : undefined,
            mainProcessName:
              typeof donePayload.mainProcessName === 'string' && donePayload.mainProcessName ? donePayload.mainProcessName : undefined,
            observedProcessNames: Array.isArray(donePayload.observedProcessNames)
              ? donePayload.observedProcessNames.map((v) => String(v)).filter(Boolean)
              : typeof donePayload.observedProcessNames === 'string' && donePayload.observedProcessNames
                ? [donePayload.observedProcessNames]
                : undefined,
            inputMode:
              donePayload.inputMode === 'foreground_fallback'
                ? 'foreground_fallback'
                : donePayload.inputMode === 'background'
                  ? 'background'
                  : 'none',
            ...(donePayload.inputIgnoredBackground ? { inputIgnoredBackground: true } : {}),
            stepsAdvanced: Number(donePayload.stepsAdvanced || 0),
            durationMs: Number(donePayload.durationMs || 0),
            processExitedEarly: Boolean(donePayload.processExitedEarly),
            windowWaitTimeout: Boolean(donePayload.windowWaitTimeout),
            observedWindows: Array.isArray(donePayload.observedWindows)
              ? donePayload.observedWindows.map((v) => String(v)).filter(Boolean)
              : undefined,
            exitCode: typeof donePayload.exitCode === 'number' ? donePayload.exitCode : null,
            hungDetected: Boolean(donePayload.hungDetected),
            frozenScreen: Boolean(donePayload.frozenScreen),
            ...extractDesktopDiag(donePayload, readyDiag),
            errorDialog:
              donePayload.errorDialog && typeof donePayload.errorDialog === 'object'
                ? (donePayload.errorDialog as { title: string; text: string })
                : null,
            crashEvent:
              donePayload.crashEvent && typeof donePayload.crashEvent === 'object'
                ? (donePayload.crashEvent as SmokeCrashInfo)
                : null,
            frames: rawFrames.map((f) => ({
              label: String(f.label || 'dialogue_start') as SmokeCapturedFrame['label'],
              step: Number(f.step || 0),
              path: String(f.path || ''),
              hash: String(f.hash || ''),
              width: Number(f.width || 0),
              height: Number(f.height || 0),
              ...(typeof f.dialogueRegionHash === 'string' && f.dialogueRegionHash ? { dialogueRegionHash: f.dialogueRegionHash } : {}),
            })),
            ...(typeof donePayload.dialogueTransitions === 'number' ? { dialogueTransitions: donePayload.dialogueTransitions } : {}),
            textractorLines: trSession?.lines ?? [],
            visionClickAttempted,
            configButtonClicked,
          });
        });
      });
    });
  },
};

