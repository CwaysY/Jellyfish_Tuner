param(
    [string]$RootDir = (Split-Path -Parent $PSScriptRoot),
    [int]$WaitPid = 0,
    [switch]$RebuildExe
)
$ErrorActionPreference = "Continue"

$RootDir = [System.IO.Path]::GetFullPath($RootDir)
$logDir = Join-Path $RootDir "logs"
try { New-Item -ItemType Directory -Force -Path $logDir | Out-Null } catch {}
$logFile = Join-Path $logDir "update.log"
function Write-UpdateLog([string]$msg) {
    try { Add-Content -LiteralPath $logFile -Value ("{0} {1}" -f (Get-Date).ToString("yyyy-MM-dd HH:mm:ss"), $msg) -Encoding UTF8 } catch {}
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

Write-UpdateLog "=== update_and_restart start RootDir=$RootDir WaitPid=$WaitPid RebuildExe=$RebuildExe ==="

# 1. Wait for the old Node backend to exit (shutdown is requested by the server after pull).
if ($WaitPid -gt 0) {
    for ($i = 0; $i -lt 80; $i++) {
        if (-not (Get-Process -Id $WaitPid -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 150
    }
}
Write-UpdateLog "backend process exited"

# 2. Wait briefly for the old launcher to close its own Edge window after backend exit;
#    then force-stop any leftover launcher / Edge(profile) / serial_bridge so the new
#    launcher can acquire the single-instance mutex and start cleanly.
for ($i = 0; $i -lt 20; $i++) {
    $locks = @(Get-Process -Name "JellyfishTuner", "serial_bridge" -ErrorAction SilentlyContinue)
    $edges = @(Get-AppEdgeProcesses)
    if ($locks.Count -eq 0 -and $edges.Count -eq 0) { break }
    Start-Sleep -Milliseconds 150
}
$locks = @(Get-Process -Name "JellyfishTuner", "serial_bridge" -ErrorAction SilentlyContinue)
$edges = @(Get-AppEdgeProcesses)
if ($locks.Count -gt 0 -or $edges.Count -gt 0) {
    Write-UpdateLog ("force stopping leftovers: launcher/serial=" + $locks.Count + " edge=" + $edges.Count)
    Stop-OldAppProcesses
}
for ($i = 0; $i -lt 40; $i++) {
    $locks = @(Get-Process -Name "JellyfishTuner", "serial_bridge" -ErrorAction SilentlyContinue)
    $edges = @(Get-AppEdgeProcesses)
    if ($locks.Count -eq 0 -and $edges.Count -eq 0) { break }
    Start-Sleep -Milliseconds 150
}
try { Remove-Item (Join-Path $RootDir "data\_ready.json") -Force -ErrorAction SilentlyContinue } catch {}
Start-Sleep -Milliseconds 250

# 3. Rebuild launcher/bridge if the update changed them (or binaries are missing).
if ($RebuildExe -or -not (Test-Path (Join-Path $RootDir "JellyfishTuner.exe")) -or -not (Test-Path (Join-Path $RootDir "bin\serial_bridge.exe"))) {
    $buildScript = Join-Path $RootDir "scripts\build_exe.ps1"
    if (Test-Path $buildScript) {
        try {
            $buildOut = (& $buildScript -RootDir $RootDir *>&1 | Out-String).Trim()
            Write-UpdateLog ("exe rebuild finished: " + $buildOut)
        } catch {
            Write-UpdateLog ("exe rebuild failed: " + $_.Exception.Message)
        }
    }
}

# 4. Start the new launcher.
$exe = Join-Path $RootDir "JellyfishTuner.exe"
if (Test-Path $exe) {
    Write-UpdateLog "starting new launcher"
    try { Start-Process -FilePath $exe -WorkingDirectory $RootDir } catch { Write-UpdateLog ("start failed: " + $_.Exception.Message) }
} else {
    Write-UpdateLog "launcher exe missing"
}
Write-UpdateLog "=== update_and_restart done ==="
