param(
    [string]$RootDir = (Split-Path -Parent $PSScriptRoot)
)
$ErrorActionPreference = "Stop"

$logDir = Join-Path $RootDir "logs"
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$logFile = Join-Path $logDir "build.log"
function Write-BuildLog([string]$text) {
    Write-Host $text
    try { Add-Content -LiteralPath $logFile -Value $text -Encoding UTF8 } catch {}
}

try {
    Set-Content -LiteralPath $logFile -Value ("=== build " + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + " ===") -Encoding UTF8
    Write-BuildLog ("[build_exe] RootDir: " + $RootDir)

    $csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    if (-not (Test-Path $csc)) { $csc = "C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe" }
    if (-not (Test-Path $csc)) { throw "csc.exe (.NET Framework 4.x) not found. Install .NET Framework 4.x or use the bin\prebuilt fallback." }
    Write-BuildLog ("[build_exe] csc: " + $csc)

    $launcherCs = Join-Path $RootDir "bin\launcher.cs"
    $launcherExe = Join-Path $RootDir "JellyfishTuner.exe"
    $iconFile = Join-Path $RootDir "bin\jellyfish.ico"
    $bridgeCs = Join-Path $RootDir "bin\serial_bridge.cs"
    $bridgeExe = Join-Path $RootDir "bin\serial_bridge.exe"
    if (-not (Test-Path $launcherCs)) { throw "Source file not found: $launcherCs" }
    if (-not (Test-Path $bridgeCs)) { throw "Source file not found: $bridgeCs" }

    Write-BuildLog "[build_exe] Compiling JellyfishTuner.exe..."
    $cscArgs = @("/nologo", "/optimize+", "/target:winexe", "/out:$launcherExe")
    if (Test-Path $iconFile) { $cscArgs += "/win32icon:$iconFile" }
    $cscArgs += @($launcherCs, "/r:System.Windows.Forms.dll", "/r:System.Management.dll")
    $buildOut = & $csc @cscArgs 2>&1
    $buildRc = $LASTEXITCODE
    foreach ($line in $buildOut) { if ($null -ne $line) { Write-BuildLog ([string]$line) } }
    if ($buildRc -ne 0) { throw "Compile JellyfishTuner.exe failed (exit $buildRc)" }

    Write-BuildLog "[build_exe] Compiling bin\serial_bridge.exe..."
    $buildOut = & $csc /nologo /optimize+ /target:exe /out:$bridgeExe $bridgeCs /r:System.Web.Extensions.dll /r:System.Management.dll 2>&1
    $buildRc = $LASTEXITCODE
    foreach ($line in $buildOut) { if ($null -ne $line) { Write-BuildLog ([string]$line) } }
    if ($buildRc -ne 0) { throw "Compile serial_bridge.exe failed (exit $buildRc)" }

    if (-not (Test-Path $launcherExe)) { throw "Compile reported success but $launcherExe was not created (antivirus may have removed it)" }
    if (-not (Test-Path $bridgeExe)) { throw "Compile reported success but $bridgeExe was not created (antivirus may have removed it)" }
    Write-BuildLog "[build_exe] Done."
} catch {
    Write-BuildLog ("[build_exe] ERROR: " + $_.Exception.Message)
    Write-BuildLog ("[build_exe] See log: " + $logFile)
    exit 1
}
