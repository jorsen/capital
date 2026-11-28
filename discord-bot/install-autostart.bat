@echo off
REM Starts the Capital cave attendance bot (minimized) every time you sign
REM in to Windows on this PC. Run remove-autostart.bat to undo.
set "SHORTCUT=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Capital cave attendance bot.lnk"
powershell -NoProfile -Command "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:SHORTCUT); $s.TargetPath = '%~dp0start-bot.bat'; $s.WorkingDirectory = '%~dp0'; $s.WindowStyle = 7; $s.Save()"
if errorlevel 1 (
  echo Could not create the startup shortcut.
) else (
  echo Done: the bot will start when you sign in to Windows.
)
pause
