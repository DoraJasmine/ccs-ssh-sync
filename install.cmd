@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found in PATH.
  echo Please install Node.js v22.13+ ^(v24+ recommended^) from https://nodejs.org/
  if "%~1"=="" if not defined PROMPT pause
  exit /b 1
)

set "CCS_CMD_WRAPPER=1"
node "%~dp0scripts\install.js" %*
exit /b %ERRORLEVEL%
