@echo off
REM The auto-updater (scripts\auto-update.js) in a self-restarting loop,
REM output to logs\update.log. Started hidden by scripts\start-hidden.vbs.
cd /d "%~dp0.."
if not exist logs mkdir logs
:run
for %%F in (logs\update.log) do if %%~zF GTR 2000000 move /y logs\update.log logs\update.old.log >nul
node --env-file-if-exists=.env.local scripts\auto-update.js >> logs\update.log 2>&1
ping -n 6 127.0.0.1 >nul
goto run
