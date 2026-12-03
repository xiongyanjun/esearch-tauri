@echo off
REM Build a self-contained (frontend embedded) Tauri debug exe.
REM Usage: scripts\build-app.bat [extra tauri args]
setlocal

set "VCROOT="
for /d %%d in ("%ProgramFiles%\Microsoft Visual Studio\2022\*") do if exist "%%d\VC\Auxiliary\Build\vcvars64.bat" set "VCROOT=%%d"
if not defined VCROOT for /d %%d in ("%ProgramFiles(x86)%\Microsoft Visual Studio\2022\*") do if exist "%%d\VC\Auxiliary\Build\vcvars64.bat" set "VCROOT=%%d"
if not defined VCROOT (
  echo [build-app] No Visual Studio 2022 install with C++ tools found ^(Desktop development with C++ + Windows SDK^).
  exit /b 1
)

call "%VCROOT%\VC\Auxiliary\Build\vcvars64.bat" >nul 2>nul
if errorlevel 1 exit /b 1

set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
cd /d "%~dp0.."
npx tauri build --debug --no-bundle %*
