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

$mirror = $env:PAPERCUP_NODE_MIRROR
if ([string]::IsNullOrWhiteSpace($mirror)) {
    $baseUrl = 'https://nodejs.org/dist'
} else {
    $baseUrl = $mirror.Trim().TrimEnd('/')
}
$downloadUrl = "$baseUrl/$nodeVersion/$($spec.FileName)"

if (-not (Test-Path -LiteralPath $runtimeDir -PathType Container)) {
    New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
}

$runTag = [Guid]::NewGuid().ToString('N').Substring(0, 8)
$tempZip = Join-Path $runtimeDir "node-download-$runTag.zip"
$stagingDir = Join-Path $runtimeDir "node-staging-$runTag"
$backupDir = Join-Path $runtimeDir "node-backup-$runTag"

try {
    Write-Host "[Paper Cup] Downloading Node.js $nodeVersion ($archKey) from $downloadUrl ..."
    try {
        Invoke-WebRequest -Uri $downloadUrl -OutFile $tempZip -UseBasicParsing
    } catch {
        Write-Error "[Paper Cup] Failed to download Node.js from $downloadUrl.`nReason: $($_.Exception.Message)`nPlease check your internet connection/proxy, optionally set PAPERCUP_NODE_MIRROR, or install Node.js >= 22.19.0 manually from https://nodejs.org/."
        exit 1
    }

    Write-Host "[Paper Cup] Verifying SHA-256 checksum..."
    $actualHash = (Get-FileHash -LiteralPath $tempZip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $spec.Sha256) {
        Write-Error "[Paper Cup] SHA-256 checksum mismatch for $($spec.FileName).`nExpected: $($spec.Sha256)`nActual:   $actualHash"
        exit 1
    }

    Write-Host "[Paper Cup] Extracting isolated Node.js runtime into .runtime\node ..."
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
