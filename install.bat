@echo off
REM Same as "Capital Records Setup.exe": runs the full setup
REM (scripts\setup.ps1) -- installs what's missing, the app, its settings,
REM and starts it. Safe to run again to update or repair.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup.ps1" -LauncherDir "%~dp0."
