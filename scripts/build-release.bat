@echo off
REM Build a release bundle (Windows installer + release exe).
REM Usage: scripts\build-release.bat [extra tauri args, e.g. --bundles nsis]
setlocal

set "VCROOT="
for /d %%d in ("%ProgramFiles%\Microsoft Visual Studio\2022\*") do if exist "%%d\VC\Auxiliary\Build\vcvars64.bat" set "VCROOT=%%d"
if not defined VCROOT for /d %%d in ("%ProgramFiles(x86)%\Microsoft Visual Studio\2022\*") do if exist "%%d\VC\Auxiliary\Build\vcvars64.bat" set "VCROOT=%%d"
if not defined VCROOT (
  echo [build-release] No Visual Studio 2022 install with C++ tools found ^(Desktop development with C++ + Windows SDK^).
  exit /b 1
)

call "%VCROOT%\VC\Auxiliary\Build\vcvars64.bat" >nul 2>nul
if errorlevel 1 exit /b 1

set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"

REM Keep temp on the same drive as the project: NSIS bundling uses rename() and
REM fails with "os error 17" when TEMP is on another drive (e.g. C: temp, D: repo).
set "TMP=%~dp0..\src-tauri\target\tmp"
set "TEMP=%TMP%"
if not exist "%TMP%" mkdir "%TMP%"

cd /d "%~dp0.."
npx tauri build %*
