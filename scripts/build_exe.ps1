param(
    [string]$RootDir = (Split-Path -Parent $PSScriptRoot),
    [switch]$IncludeSetup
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
    $wv2Dir = Join-Path $RootDir "bin\webview2"
    $wv2Core = Join-Path $wv2Dir "Microsoft.Web.WebView2.Core.dll"
    $wv2Wf = Join-Path $wv2Dir "Microsoft.Web.WebView2.WinForms.dll"
    $wv2Loader = Join-Path $wv2Dir "WebView2Loader.dll"
    if (-not (Test-Path $launcherCs)) { throw "Source file not found: $launcherCs" }
    if (-not (Test-Path $bridgeCs)) { throw "Source file not found: $bridgeCs" }

    Write-BuildLog "[build_exe] Compiling JellyfishTuner.exe..."
    $cscArgs = @("/nologo", "/optimize+", "/platform:x64", "/target:winexe", "/out:$launcherExe")
    if (Test-Path $iconFile) { $cscArgs += "/win32icon:$iconFile" }
    $cscArgs += @($launcherCs, "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", "/r:System.Management.dll")
    if ((Test-Path $wv2Core) -and (Test-Path $wv2Wf) -and (Test-Path $wv2Loader)) {
        Write-BuildLog "[build_exe] Enabling WebView2 frameless window host..."
        $cscArgs += @("/define:HAS_WEBVIEW2", "/r:$wv2Core", "/r:$wv2Wf")
    } else {
        Write-BuildLog "[build_exe] WebView2 DLLs not found; building Edge --app fallback host."
    }
    $buildOut = & $csc @cscArgs 2>&1
    $buildRc = $LASTEXITCODE
    foreach ($line in $buildOut) { if ($null -ne $line) { Write-BuildLog ([string]$line) } }
    if ($buildRc -ne 0) { throw "Compile JellyfishTuner.exe failed (exit $buildRc)" }

    Write-BuildLog "[build_exe] Compiling bin\serial_bridge.exe..."
    $buildOut = & $csc /nologo /optimize+ /target:exe /out:$bridgeExe $bridgeCs /r:System.Web.Extensions.dll /r:System.Management.dll 2>&1
    $buildRc = $LASTEXITCODE
    foreach ($line in $buildOut) { if ($null -ne $line) { Write-BuildLog ([string]$line) } }
    if ($buildRc -ne 0) { throw "Compile serial_bridge.exe failed (exit $buildRc)" }

    $setupCs = Join-Path $RootDir "bin\setup_wizard.cs"
    $setupExe = Join-Path $RootDir "JellyfishTuner-Setup.exe"
    $logoPng = Join-Path $RootDir "frontend\favicon.png"
    if ($IncludeSetup -and (Test-Path $setupCs)) {
        Write-BuildLog "[build_exe] Compiling JellyfishTuner-Setup.exe..."
        $setupArgs = @("/nologo", "/optimize+", "/target:winexe", "/out:$setupExe")
        if (Test-Path $iconFile) { $setupArgs += "/win32icon:$iconFile" }
        if (Test-Path $logoPng) { $setupArgs += "/resource:$logoPng,jellyfish.png" }
        $setupArgs += @(
            $setupCs,
            "/r:System.Windows.Forms.dll",
            "/r:System.Drawing.dll",
            "/r:System.IO.Compression.dll",
            "/r:System.IO.Compression.FileSystem.dll",
            "/r:System.Web.Extensions.dll",
            "/r:Microsoft.CSharp.dll"
        )
        $buildOut = & $csc @setupArgs 2>&1
        $buildRc = $LASTEXITCODE
        foreach ($line in $buildOut) { if ($null -ne $line) { Write-BuildLog ([string]$line) } }
        if ($buildRc -ne 0) { throw "Compile JellyfishTuner-Setup.exe failed (exit $buildRc)" }
    }

    if (-not (Test-Path $launcherExe)) { throw "Compile reported success but $launcherExe was not created (antivirus may have removed it)" }
    if (-not (Test-Path $bridgeExe)) { throw "Compile reported success but $bridgeExe was not created (antivirus may have removed it)" }
    Write-BuildLog "[build_exe] Done."
} catch {
    Write-BuildLog ("[build_exe] ERROR: " + $_.Exception.Message)
    Write-BuildLog ("[build_exe] See log: " + $logFile)
    exit 1
}
