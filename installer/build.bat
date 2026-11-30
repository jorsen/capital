@echo off
REM Rebuilds "Capital Records Setup.exe" (repo root) from Launcher.cs, with
REM the icon from assets\capital-records.ico and scripts\setup.ps1 built in
REM (the offline fallback). Uses the C# compiler that comes with Windows.
cd /d "%~dp0.."
set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe
"%CSC%" /nologo /target:exe /optimize+ /win32icon:assets\capital-records.ico /resource:scripts\setup.ps1,setup.ps1 /out:"Capital Records Setup.exe" installer\Launcher.cs
