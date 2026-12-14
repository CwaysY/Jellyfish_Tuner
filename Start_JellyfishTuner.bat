@echo off
setlocal
cd /d "%~dp0"
if not exist "data\config.json" (
    if not exist "data" mkdir "data"
    copy /Y "config.example.json" "data\config.json" >nul
)
if not exist "JellyfishTuner.exe" (
    echo [Setup] Building JellyfishTuner.exe and serial_bridge.exe...
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\build_exe.ps1" -RootDir "%~dp0."
    if errorlevel 1 (
        echo Build failed!
        pause
        exit /b 1
    )
)
if not exist "bin\serial_bridge.exe" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\build_exe.ps1" -RootDir "%~dp0."
)
start "" "%~dp0JellyfishTuner.exe"
