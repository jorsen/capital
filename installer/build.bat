@echo off
REM Rebuilds "Install Capital Records.exe" (repo root) from Launcher.cs with
REM the icon from assets\capital-records.ico. Uses the C# compiler that comes
REM with Windows (.NET Framework 4).
cd /d "%~dp0.."
set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe
"%CSC%" /nologo /target:exe /optimize+ /win32icon:assets\capital-records.ico /out:"Install Capital Records.exe" installer\Launcher.cs
