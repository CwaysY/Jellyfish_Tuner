param(
    [string]$RootDir = (Split-Path -Parent $PSScriptRoot),
    [int]$WaitPid = 0,
    [switch]$RebuildExe
)
$ErrorActionPreference = "Continue"

# Wait cleanly for Node server and running launcher/serial_bridge executables to exit and release file locks
if ($WaitPid -gt 0) {
    for ($i = 0; $i -lt 50; $i++) {
        $p = Get-Process -Id $WaitPid -ErrorAction SilentlyContinue
        if (-not $p) { break }
        Start-Sleep -Milliseconds 150
    }
}

for ($i = 0; $i -lt 40; $i++) {
    $locks = Get-Process -Name "JellyfishTuner", "serial_bridge" -ErrorAction SilentlyContinue
    if (-not $locks) { break }
    Start-Sleep -Milliseconds 150
}
Start-Sleep -Milliseconds 300

if ($RebuildExe -or -not (Test-Path (Join-Path $RootDir "JellyfishTuner.exe")) -or -not (Test-Path (Join-Path $RootDir "bin\serial_bridge.exe"))) {
    $buildScript = Join-Path $RootDir "scripts\build_exe.ps1"
    if (Test-Path $buildScript) {
        try {
            & $buildScript -RootDir $RootDir | Out-Null
        } catch {
            # Even if exe rebuild fails cleanly, still try starting existing launcher
        }
    }
}

$exe = Join-Path $RootDir "JellyfishTuner.exe"
if (Test-Path $exe) {
    Start-Process -FilePath $exe -WorkingDirectory $RootDir
}
