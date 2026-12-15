@echo off
setlocal
cd /d "%~dp0"
if not exist "data\config.json" (
    if not exist "data" mkdir "data"
    copy /Y "config.example.json" "data\config.json" >nul
)
set "BUILD_RC=0"
if exist "scripts\build_exe.ps1" (
    echo [Setup] Building JellyfishTuner.exe and serial_bridge.exe...
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\build_exe.ps1" -RootDir "%~dp0."
    if errorlevel 1 set "BUILD_RC=1"
) else (
    set "BUILD_RC=1"
)
if not exist "JellyfishTuner.exe" if exist "bin\prebuilt\JellyfishTuner.exe" (
    echo [Setup] Build unavailable, using bundled JellyfishTuner.exe...
    copy /Y "bin\prebuilt\JellyfishTuner.exe" "JellyfishTuner.exe" >nul
)
if not exist "bin\serial_bridge.exe" if exist "bin\prebuilt\serial_bridge.exe" (
    echo [Setup] Build unavailable, using bundled serial_bridge.exe...
    copy /Y "bin\prebuilt\serial_bridge.exe" "bin\serial_bridge.exe" >nul
)
if "%BUILD_RC%"=="1" echo [Setup] Rebuild failed; see logs\build.log. Continuing with available exe...
if not exist "JellyfishTuner.exe" (
    echo Build failed: JellyfishTuner.exe missing.
    echo Make sure the GitHub ZIP is fully extracted to a writable folder and not run inside the ZIP. Then check logs\build.log.
    pause
    exit /b 1
)
if not exist "bin\serial_bridge.exe" (
    echo Build failed: bin\serial_bridge.exe missing.
    echo Check logs\build.log.
    pause
    exit /b 1
)
start "" "%~dp0JellyfishTuner.exe"
