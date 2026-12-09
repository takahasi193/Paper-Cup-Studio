param(
    [Parameter(Mandatory = $false)]
    [string]$RootDir = (Split-Path -Parent $PSScriptRoot)
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    # Ignore on runtimes where TLS defaults are managed by OS
}

function Disable-ConsoleQuickEdit {
    # Prevent accidental mouse clicks in the Windows console from freezing stdout/downloads.
    try {
        $typeName = 'PaperCupConsoleQuickEditGuard'
        if (-not ([System.Management.Automation.PSTypeName]$typeName).Type) {
            Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class PaperCupConsoleQuickEditGuard {
    private const int STD_INPUT_HANDLE = -10;
    private const uint ENABLE_QUICK_EDIT_MODE = 0x0040;
    private const uint ENABLE_EXTENDED_FLAGS = 0x0080;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetConsoleMode(IntPtr hConsoleHandle, uint dwMode);

    public static void Disable() {
        IntPtr handle = GetStdHandle(STD_INPUT_HANDLE);
        if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return;
        uint mode;
        if (!GetConsoleMode(handle, out mode)) return;
        mode &= ~ENABLE_QUICK_EDIT_MODE;
        mode |= ENABLE_EXTENDED_FLAGS;
        SetConsoleMode(handle, mode);
    }
}
"@ -ErrorAction Stop
        }
        [PaperCupConsoleQuickEditGuard]::Disable()
    } catch {
        # Best-effort only; ignore when running headless or with redirected stdin
    }
}

function Get-WindowsNodeArch {
    try {
        $osArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToUpperInvariant()
        if ($osArch -eq 'ARM64') { return 'win-arm64' }
        if ($osArch -eq 'X64') { return 'win-x64' }
    } catch {
        # Fallback to environment variables
    }

    $envArch = $env:PROCESSOR_ARCHITEW6432
    if ([string]::IsNullOrWhiteSpace($envArch)) {
        $envArch = $env:PROCESSOR_ARCHITECTURE
    }
    $norm = ([string]$envArch).Trim().ToUpperInvariant()
    if ($norm -eq 'ARM64') { return 'win-arm64' }
    if ($norm -eq 'AMD64' -or $norm -eq 'X64') { return 'win-x64' }
    throw "Unsupported Windows architecture for automatic Node.js bootstrap: $norm"
}

function Test-NodeVersionSupported {
    param([string]$NodeExePath)
    if (-not (Test-Path -LiteralPath $NodeExePath -PathType Leaf)) {
        return $false
    }
    try {
        $raw = & $NodeExePath -v 2>$null
        if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($raw)) {
            return $false
        }
        $clean = $raw.Trim().TrimStart('v')
        $parts = $clean.Split('.')
        if ($parts.Length -lt 2) { return $false }
        $major = [int]$parts[0]
        $minor = [int]$parts[1]
        return ($major -gt 22) -or ($major -eq 22 -and $minor -ge 19)
    } catch {
        return $false
    }
}

function Get-NodeMirrorList {
    $defaults = @(
        'https://npmmirror.com/mirrors/node',
        'https://mirrors.tuna.tsinghua.edu.cn/nodejs-release',
        'https://nodejs.org/dist'
    )
    $list = New-Object System.Collections.Generic.List[string]
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

    $custom = $env:PAPERCUP_NODE_MIRROR
    if (-not [string]::IsNullOrWhiteSpace($custom)) {
        foreach ($entry in ($custom -split '[,;]')) {
            $trimmed = $entry.Trim().TrimEnd('/')
            if (-not [string]::IsNullOrWhiteSpace($trimmed) -and $seen.Add($trimmed)) {
                $list.Add($trimmed)
            }
        }
    }
    foreach ($d in $defaults) {
        $trimmed = $d.Trim().TrimEnd('/')
        if ($seen.Add($trimmed)) {
            $list.Add($trimmed)
        }
    }
    return ,$list.ToArray()
}

function Invoke-StreamDownloadWithProgress {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$OutFile,
        [int]$ConnectTimeoutMs = 15000,
        [int]$ReadTimeoutMs = 20000,
        [int]$MinSpeedBytesPerSec = 10240,
        [int]$LowSpeedWindowSec = 20
    )

    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = 'GET'
    $req.AllowAutoRedirect = $true
    $req.Timeout = $ConnectTimeoutMs
    $req.ReadWriteTimeout = $ReadTimeoutMs
    $req.UserAgent = 'PaperCup-Bootstrap/1.0'

    $proxyUrl = if ($Url.StartsWith('https://', [System.StringComparison]::OrdinalIgnoreCase)) {
        if (-not [string]::IsNullOrWhiteSpace($env:HTTPS_PROXY)) { $env:HTTPS_PROXY }
        elseif (-not [string]::IsNullOrWhiteSpace($env:https_proxy)) { $env:https_proxy }
        else { '' }
    } else {
        if (-not [string]::IsNullOrWhiteSpace($env:HTTP_PROXY)) { $env:HTTP_PROXY }
        elseif (-not [string]::IsNullOrWhiteSpace($env:http_proxy)) { $env:http_proxy }
        else { '' }
    }
    if (-not [string]::IsNullOrWhiteSpace($proxyUrl)) {
        try {
            $req.Proxy = New-Object System.Net.WebProxy($proxyUrl.Trim())
        } catch {
            # Ignore invalid proxy env and fall back to default system proxy
        }
    }

    $resp = $null
    $inStream = $null
    $outStream = $null
    $wroteProgress = $false
    try {
        $resp = $req.GetResponse()
        $totalBytes = [int64]$resp.ContentLength
        $inStream = $resp.GetResponseStream()
        $inStream.ReadTimeout = $ReadTimeoutMs
        $outStream = [System.IO.File]::Open($OutFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)

        $buf = New-Object byte[] 65536
        [int64]$downloaded = 0
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $lastPrintMs = [int64]0
        $windowStartMs = [int64]0
        [int64]$windowStartBytes = 0

        while ($true) {
            $read = $inStream.Read($buf, 0, $buf.Length)
            if ($read -le 0) { break }
            $outStream.Write($buf, 0, $read)
            $downloaded += $read

            $elapsedMs = $sw.ElapsedMilliseconds
            if (($elapsedMs - $lastPrintMs) -ge 500) {
                $lastPrintMs = $elapsedMs
                $sec = [Math]::Max(0.1, $elapsedMs / 1000.0)
                $kbPerSec = [Math]::Round(($downloaded / 1024.0) / $sec, 0)
                $mbDone = [Math]::Round($downloaded / 1048576.0, 1)
                if ($totalBytes -gt 0) {
                    $mbTotal = [Math]::Round($totalBytes / 1048576.0, 1)
                    $pct = [Math]::Min(100.0, [Math]::Round(($downloaded * 100.0) / $totalBytes, 1))
                    Write-Host -NoNewline ("`r[Paper Cup] Progress: {0,5:N1}% ({1:N1} / {2:N1} MB, {3} KB/s)   " -f $pct, $mbDone, $mbTotal, $kbPerSec)
                } else {
                    Write-Host -NoNewline ("`r[Paper Cup] Downloaded: {0:N1} MB ({1} KB/s)   " -f $mbDone, $kbPerSec)
                }
                $wroteProgress = $true
            }

            if (($elapsedMs - $windowStartMs) -ge ($LowSpeedWindowSec * 1000)) {
                $windowSec = ($elapsedMs - $windowStartMs) / 1000.0
                $windowSpeed = ($downloaded - $windowStartBytes) / [Math]::Max(1.0, $windowSec)
                if ($windowSpeed -lt $MinSpeedBytesPerSec) {
                    throw "Download stalled (average $([Math]::Round($windowSpeed / 1024.0, 1)) KB/s over ${LowSpeedWindowSec}s)"
                }
                $windowStartMs = $elapsedMs
                $windowStartBytes = $downloaded
            }
        }

        if ($wroteProgress) {
            Write-Host ''
        }
        if ($totalBytes -gt 0 -and $downloaded -lt $totalBytes) {
            throw "Truncated download ($downloaded / $totalBytes bytes)"
        }
    } finally {
        if ($null -ne $outStream) { $outStream.Dispose() }
        if ($null -ne $inStream) { $inStream.Dispose() }
        if ($null -ne $resp) { $resp.Close() }
    }
}

function Invoke-NodeArchiveDownload {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$OutFile
    )

    if (Test-Path -LiteralPath $OutFile) {
        Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
    }

    $curlCmd = Get-Command 'curl.exe' -ErrorAction SilentlyContinue
    if ($null -ne $curlCmd -and -not [string]::IsNullOrWhiteSpace($curlCmd.Source)) {
        $prevEap = $ErrorActionPreference
        $exitCode = 1
        try {
            $ErrorActionPreference = 'Continue'
            & $curlCmd.Source --fail --location --progress-bar --connect-timeout 15 --speed-time 20 --speed-limit 10240 --retry 1 --retry-delay 2 --output $OutFile $Url
            $exitCode = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($exitCode -eq 0 -and (Test-Path -LiteralPath $OutFile -PathType Leaf) -and (Get-Item -LiteralPath $OutFile).Length -gt 0) {
            return
        }
        throw "curl.exe failed with exit code $exitCode"
    }

    Invoke-StreamDownloadWithProgress -Url $Url -OutFile $OutFile
}

Disable-ConsoleQuickEdit

$nodeVersion = 'v22.21.1'
$specs = @{
    'win-x64' = @{
        FileName = "node-$nodeVersion-win-x64.zip"
        DirName  = "node-$nodeVersion-win-x64"
        Sha256   = '3c624e9fbe07e3217552ec52a0f84e2bdc2e6ffa7348f3fdfb9fbf8f42e23fcf'
    }
    'win-arm64' = @{
        FileName = "node-$nodeVersion-win-arm64.zip"
        DirName  = "node-$nodeVersion-win-arm64"
        Sha256   = 'b9d7faacd0b540b8b46640dbc8f56f4205ff63b79dec700d4f03d36591b0318f'
    }
}

$resolvedRoot = (Resolve-Path -LiteralPath $RootDir).Path
$runtimeDir = Join-Path $resolvedRoot '.runtime'
$targetDir = Join-Path $runtimeDir 'node'
$targetNodeExe = Join-Path $targetDir 'node.exe'

if (Test-NodeVersionSupported -NodeExePath $targetNodeExe) {
    Write-Host "[Paper Cup] Reusing isolated Node.js at $targetNodeExe"
    exit 0
}

$archKey = Get-WindowsNodeArch
$spec = $specs[$archKey]
if (-not $spec) {
    throw "No pinned Node.js distribution available for $archKey"
}

$mirrors = Get-NodeMirrorList

if (-not (Test-Path -LiteralPath $runtimeDir -PathType Container)) {
    New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
}

$runTag = [Guid]::NewGuid().ToString('N').Substring(0, 8)
$tempZip = Join-Path $runtimeDir "node-download-$runTag.zip"
$stagingDir = Join-Path $runtimeDir "node-staging-$runTag"
$backupDir = Join-Path $runtimeDir "node-backup-$runTag"

try {
    $downloadedOk = $false
    $attemptErrors = New-Object System.Collections.Generic.List[string]
    $mirrorCount = $mirrors.Length

    for ($i = 0; $i -lt $mirrorCount; $i++) {
        $baseUrl = $mirrors[$i]
        $downloadUrl = "$baseUrl/$nodeVersion/$($spec.FileName)"
        $stepLabel = "[$($i + 1)/$mirrorCount]"
        Write-Host "[Paper Cup] $stepLabel Downloading Node.js $nodeVersion ($archKey) from $downloadUrl ..."
        try {
            Invoke-NodeArchiveDownload -Url $downloadUrl -OutFile $tempZip
            Write-Host '[Paper Cup] Verifying SHA-256 checksum...'
            $actualHash = (Get-FileHash -LiteralPath $tempZip -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($actualHash -ne $spec.Sha256) {
                throw "SHA-256 mismatch (expected $($spec.Sha256), got $actualHash)"
            }
            $downloadedOk = $true
            break
        } catch {
            $reason = $_.Exception.Message
            $attemptErrors.Add("${downloadUrl}: $reason")
            Write-Host "[Paper Cup] $stepLabel Failed ($reason)."
            if (Test-Path -LiteralPath $tempZip) {
                Remove-Item -LiteralPath $tempZip -Force -ErrorAction SilentlyContinue
            }
            if ($i + 1 -lt $mirrorCount) {
                Write-Host '[Paper Cup] Switching to fallback mirror...'
            }
            continue
        }
    }

    if (-not $downloadedOk) {
        $detail = $attemptErrors -join "`n  - "
        Write-Error "[Paper Cup] Failed to download Node.js $nodeVersion from all mirrors:`n  - $detail`nPlease check your internet connection/proxy, set PAPERCUP_NODE_MIRROR, or install Node.js >= 22.19.0 manually from https://nodejs.org/."
        exit 1
    }

    Write-Host '[Paper Cup] Extracting isolated Node.js runtime into .runtime\node ...'
    New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($tempZip, $stagingDir)

    $extractedDir = Join-Path $stagingDir $spec.DirName
    $extractedNode = Join-Path $extractedDir 'node.exe'
    if (-not (Test-Path -LiteralPath $extractedNode -PathType Leaf)) {
        throw "Extracted archive does not contain expected node.exe at $extractedNode"
    }

    $movedOld = $false
    try {
        if (Test-Path -LiteralPath $targetDir) {
            Move-Item -LiteralPath $targetDir -Destination $backupDir
            $movedOld = $true
        }
        Move-Item -LiteralPath $extractedDir -Destination $targetDir
        if ($movedOld -and (Test-Path -LiteralPath $backupDir)) {
            Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    } catch {
        if ($movedOld -and (Test-Path -LiteralPath $backupDir) -and -not (Test-Path -LiteralPath $targetDir)) {
            Move-Item -LiteralPath $backupDir -Destination $targetDir -ErrorAction SilentlyContinue
        }
        throw
    }

    if (-not (Test-NodeVersionSupported -NodeExePath $targetNodeExe)) {
        throw "Installed Node.js at $targetNodeExe failed version check."
    }

    $installedVer = (& $targetNodeExe -v).Trim()
    Write-Host "[Paper Cup] Isolated Node.js $installedVer is ready at $targetDir"
} finally {
    if (Test-Path -LiteralPath $tempZip) {
        Remove-Item -LiteralPath $tempZip -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $stagingDir) {
        Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
