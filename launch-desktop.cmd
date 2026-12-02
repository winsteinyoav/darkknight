@echo off
REM Launches the DarkKnight desktop app (Tauri dev) with the MSVC build environment.
call "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
cd /d "%~dp0"
cargo tauri dev
pause
