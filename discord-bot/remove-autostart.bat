@echo off
REM Undoes install-autostart.bat.
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Capital cave attendance bot.lnk" 2>nul
echo The bot will no longer start when you sign in to Windows.
pause
