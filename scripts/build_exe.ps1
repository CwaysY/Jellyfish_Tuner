param(
    [string]$RootDir = (Split-Path -Parent $PSScriptRoot)
)
$ErrorActionPreference = "Stop"

$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
    throw "未找到 .NET 4.x 编译器: $csc"
}

$launcherCs = Join-Path $RootDir "bin\launcher.cs"
$launcherExe = Join-Path $RootDir "JellyfishTuner.exe"
$iconFile = Join-Path $RootDir "bin\jellyfish.ico"
$bridgeCs = Join-Path $RootDir "bin\serial_bridge.cs"
$bridgeExe = Join-Path $RootDir "bin\serial_bridge.exe"

Write-Host "[build_exe] Compiling JellyfishTuner.exe..."
$cscArgs = @("/nologo", "/optimize+", "/target:winexe", "/out:$launcherExe")
if (Test-Path $iconFile) { $cscArgs += "/win32icon:$iconFile" }
$cscArgs += @($launcherCs, "/r:System.Windows.Forms.dll", "/r:System.Management.dll")
& $csc @cscArgs
if ($LASTEXITCODE -ne 0) { throw "编译 JellyfishTuner.exe 失败 ($LASTEXITCODE)" }

Write-Host "[build_exe] Compiling bin\serial_bridge.exe..."
& $csc /nologo /optimize+ /target:exe /out:$bridgeExe $bridgeCs /r:System.Web.Extensions.dll /r:System.Management.dll
if ($LASTEXITCODE -ne 0) { throw "编译 serial_bridge.exe 失败 ($LASTEXITCODE)" }

Write-Host "[build_exe] Done."
