param(
    [Parameter(Mandatory = $true)][string]$ZipPath,
    [string]$RootDir = (Split-Path -Parent $PSScriptRoot),
    [int]$WaitPid = 0
)
$ErrorActionPreference = "Continue"

$RootDir = [System.IO.Path]::GetFullPath($RootDir)
$ZipPath = [System.IO.Path]::GetFullPath($ZipPath)
$logDir = Join-Path $RootDir "logs"
try { New-Item -ItemType Directory -Force -Path $logDir | Out-Null } catch {}
$logFile = Join-Path $logDir "update.log"

function Write-UpdateLog([string]$msg) {
    try { Add-Content -LiteralPath $logFile -Value ("{0} [zip] {1}" -f (Get-Date).ToString("yyyy-MM-dd HH:mm:ss"), $msg) -Encoding UTF8 } catch {}
}

function Get-AppEdgeProcesses {
    $profileDir = Join-Path $RootDir "data\edge_profile"
    try {
        return @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($profileDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 })
    } catch { return @() }
}

function Stop-OldAppProcesses {
    try { Get-Process -Name "JellyfishTuner", "serial_bridge" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue } catch {}
    try { Get-AppEdgeProcesses | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } } catch {}
}

Write-UpdateLog "=== apply_zip_update start RootDir=$RootDir Zip=$ZipPath WaitPid=$WaitPid ==="

if (-not (Test-Path -LiteralPath $ZipPath)) {
    Write-UpdateLog "ERROR: zip file missing"
    exit 1
}

# 1. Wait for Node backend to exit cleanly
if ($WaitPid -gt 0) {
    for ($i = 0; $i -lt 80; $i++) {
        if (-not (Get-Process -Id $WaitPid -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 150
    }
}

# 2. Wait briefly for launcher & app-owned Edge window, then stop leftovers
for ($i = 0; $i -lt 20; $i++) {
    $locks = @(Get-Process -Name "JellyfishTuner", "serial_bridge" -ErrorAction SilentlyContinue)
    $edges = @(Get-AppEdgeProcesses)
    if ($locks.Count -eq 0 -and $edges.Count -eq 0) { break }
    Start-Sleep -Milliseconds 150
}
if (@(Get-Process -Name "JellyfishTuner", "serial_bridge" -ErrorAction SilentlyContinue).Count -gt 0 -or @(Get-AppEdgeProcesses).Count -gt 0) {
    Stop-OldAppProcesses
}
for ($i = 0; $i -lt 40; $i++) {
    if (@(Get-Process -Name "JellyfishTuner", "serial_bridge" -ErrorAction SilentlyContinue).Count -eq 0 -and @(Get-AppEdgeProcesses).Count -eq 0) { break }
    Start-Sleep -Milliseconds 150
}
try { Remove-Item (Join-Path $RootDir "data\_ready.json") -Force -ErrorAction SilentlyContinue } catch {}
Start-Sleep -Milliseconds 250

# 3. Extract zip into staging directory and merge while preserving user state
$stageDir = Join-Path $env:TEMP ("jft_upd_" + [Guid]::NewGuid().ToString("N"))
try {
    New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
    Expand-Archive -LiteralPath $ZipPath -DestinationPath $stageDir -Force
    $srcRoot = $stageDir
    $entries = @(Get-ChildItem -LiteralPath $stageDir -Force)
    if ($entries.Count -eq 1 -and $entries[0].PSIsContainer -and (Test-Path (Join-Path $entries[0].FullName "backend\server.js"))) {
        $srcRoot = $entries[0].FullName
    }

    # Preserve user config, GitHub DPAPI session, Edge profile, backups, logs, exports, and downloaded update zips
    $preserveDirs = @("backups", "logs", "exports", "data\edge_profile", "data\updates")
    $preserveFiles = @("data\config.json", "data\gh_session.dpapi", "data\_ready.json")

    Get-ChildItem -LiteralPath $srcRoot -Recurse -Force | ForEach-Object {
        $rel = $_.FullName.Substring($srcRoot.Length).TrimStart('\', '/')
        if (-not $rel) { return }
        $relNorm = $rel.Replace('/', '\').ToLowerInvariant()
        foreach ($pd in $preserveDirs) {
            if ($relNorm -eq $pd -or $relNorm.StartsWith($pd + "\")) { return }
        }
        $dest = Join-Path $RootDir $rel
        if ($_.PSIsContainer) {
            if (-not (Test-Path -LiteralPath $dest)) {
                New-Item -ItemType Directory -Force -Path $dest | Out-Null
            }
        } else {
            foreach ($pf in $preserveFiles) {
                if ($relNorm -eq $pf -and (Test-Path -LiteralPath $dest)) { return }
            }
            $parent = Split-Path -Parent $dest
            if (-not (Test-Path -LiteralPath $parent)) {
                New-Item -ItemType Directory -Force -Path $parent | Out-Null
            }
            Copy-Item -LiteralPath $_.FullName -Destination $dest -Force
        }
    }
    Write-UpdateLog "files merged cleanly from $srcRoot"
} catch {
    Write-UpdateLog ("ERROR during extract/merge: " + $_.Exception.Message)
} finally {
    try { if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue } } catch {}
    try { Remove-Item -LiteralPath $ZipPath -Force -ErrorAction SilentlyContinue } catch {}
}

# 4. Relaunch updated JellyfishTuner.exe
$exe = Join-Path $RootDir "JellyfishTuner.exe"
if (Test-Path -LiteralPath $exe) {
    Write-UpdateLog "relaunching $exe"
    try { Start-Process -FilePath $exe -WorkingDirectory $RootDir } catch { Write-UpdateLog ("relaunch failed: " + $_.Exception.Message) }
}
Write-UpdateLog "=== apply_zip_update done ==="
