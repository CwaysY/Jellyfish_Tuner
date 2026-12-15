@echo off
setlocal
cd /d "%~dp0"
if not exist "data\config.json" (
    if not exist "data" mkdir "data"
    copy /Y "config.example.json" "data\config.json" >nul
)
if exist "scripts\build_exe.ps1" (
    echo [Setup] Building JellyfishTuner.exe and serial_bridge.exe...
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\build_exe.ps1" -RootDir "%~dp0." >nul 2>&1
)
if not exist "JellyfishTuner.exe" (
    echo Build failed: JellyfishTuner.exe missing!
    pause
    exit /b 1
)
if not exist "bin\serial_bridge.exe" (
    echo Build failed: bin\serial_bridge.exe missing!
    pause
    exit /b 1
)
start "" "%~dp0JellyfishTuner.exe"
