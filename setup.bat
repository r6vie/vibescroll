@echo off
REM vibescroll one-shot setup for Windows — double-click me.
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required but was not found on your PATH.
  echo Install it from https://nodejs.org/ then run this again.
  pause
  exit /b 1
)
node "%~dp0setup.js"
echo.
pause
