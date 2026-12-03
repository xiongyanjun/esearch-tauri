@echo off
REM Run cargo inside the MSVC environment (avoids Git Bash link.exe shadowing).
REM Usage: scripts\build-win.bat check / build / run ...
setlocal

set "VCROOT="
for /d %%d in ("%ProgramFiles%\Microsoft Visual Studio\2022\*") do if exist "%%d\VC\Auxiliary\Build\vcvars64.bat" set "VCROOT=%%d"
if not defined VCROOT for /d %%d in ("%ProgramFiles(x86)%\Microsoft Visual Studio\2022\*") do if exist "%%d\VC\Auxiliary\Build\vcvars64.bat" set "VCROOT=%%d"
if not defined VCROOT (
  echo [build-win] No Visual Studio 2022 install with C++ tools found ^(Desktop development with C++ + Windows SDK^).
  exit /b 1
)

call "%VCROOT%\VC\Auxiliary\Build\vcvars64.bat" >nul 2>nul
if errorlevel 1 exit /b 1

set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
cd /d "%~dp0..\src-tauri"
cargo %*
