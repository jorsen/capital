@echo off
REM Rebuilds "Capital Records Setup.exe" (repo root) from Launcher.cs: a
REM windowed installer (no terminal) with the icon from
REM assets\capital-records.ico and scripts\setup.ps1 built in as the offline
REM fallback. Uses the C# compiler that comes with Windows (.NET Framework 4).
cd /d "%~dp0.."
set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe
"%CSC%" /nologo /codepage:65001 /target:winexe /optimize+ /win32icon:assets\capital-records.ico /r:System.Windows.Forms.dll /r:System.Drawing.dll /resource:scripts\setup.ps1,setup.ps1 /out:"Capital Records Setup.exe" installer\Launcher.cs
