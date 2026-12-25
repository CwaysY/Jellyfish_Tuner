param(
    [string]$RootDir = (Split-Path -Parent $PSScriptRoot)
)
$ErrorActionPreference = "Stop"

$ver = (Get-Content -LiteralPath (Join-Path $RootDir "VERSION") -Raw).Trim()
if (-not $ver) { throw "VERSION is empty" }

# Rebuild all binaries first so release artifacts match current source.
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RootDir "scripts\build_exe.ps1") -RootDir $RootDir -IncludeSetup
if ($LASTEXITCODE -ne 0) { throw "build_exe.ps1 failed" }

$prebuiltDir = Join-Path $RootDir "bin\prebuilt"
if (-not (Test-Path $prebuiltDir)) { New-Item -ItemType Directory -Path $prebuiltDir -Force | Out-Null }
Copy-Item -LiteralPath (Join-Path $RootDir "JellyfishTuner.exe") -Destination (Join-Path $prebuiltDir "JellyfishTuner.exe") -Force
Copy-Item -LiteralPath (Join-Path $RootDir "bin\serial_bridge.exe") -Destination (Join-Path $prebuiltDir "serial_bridge.exe") -Force
Copy-Item -LiteralPath (Join-Path $RootDir "JellyfishTuner-Setup.exe") -Destination (Join-Path $prebuiltDir "JellyfishTuner-Setup.exe") -Force

$distDir = Join-Path $RootDir "dist"
if (Test-Path $distDir) { Remove-Item -LiteralPath $distDir -Recurse -Force }
New-Item -ItemType Directory -Path $distDir -Force | Out-Null

$stageDir = Join-Path $env:TEMP ("jft_pkg_" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null

try {
    $includeTop = @(
        "backend", "bin", "docs", "frontend", "plans", "profiles", "scripts",
        "config.example.json", "JellyfishTuner.exe", "LICENSE", "README.md",
        "Start_JellyfishTuner.bat", "VERSION"
    )
    foreach ($item in $includeTop) {
        $src = Join-Path $RootDir $item
        if (Test-Path $src) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $stageDir $item) -Recurse -Force
        }
    }
    # Bundle firmware + elf_cache without local runtime secrets, profiles, or config.json.
    $fwSrc = Join-Path $RootDir "data\firmware"
    $ecSrc = Join-Path $RootDir "data\elf_cache"
    if (Test-Path $fwSrc) { Copy-Item -LiteralPath $fwSrc -Destination (Join-Path $stageDir "data\firmware") -Recurse -Force }
    if (Test-Path $ecSrc) { Copy-Item -LiteralPath $ecSrc -Destination (Join-Path $stageDir "data\elf_cache") -Recurse -Force }
    # Remove Setup exe copy inside payload zip (users download Setup.exe separately)
    Remove-Item -LiteralPath (Join-Path $stageDir "bin\prebuilt\JellyfishTuner-Setup.exe") -Force -ErrorAction SilentlyContinue

    $zipName = "JellyfishTuner-v$ver-win64.zip"
    $zipPath = Join-Path $distDir $zipName
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::CreateFromDirectory($stageDir, $zipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)

    $setupOut = Join-Path $distDir "JellyfishTuner-Setup.exe"
    Copy-Item -LiteralPath (Join-Path $RootDir "JellyfishTuner-Setup.exe") -Destination $setupOut -Force

    Write-Host ("[package_release] Ready:")
    Get-Item -LiteralPath $setupOut, $zipPath | Select-Object Name, @{N='SizeMB';E={[math]::Round($_.Length/1MB,2)}}, Length
} finally {
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
}
