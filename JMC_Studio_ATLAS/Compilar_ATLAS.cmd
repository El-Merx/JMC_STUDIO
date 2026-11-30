@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\CheckNode.ps1"
if errorlevel 1 goto error
call npm ci --no-audit --no-fund
if errorlevel 1 goto error
call npm run test
if errorlevel 1 goto error
call npm run lint
if errorlevel 1 goto error
call npm run verify:build
if errorlevel 1 goto error
node scripts/verify-audio-assets.mjs
if errorlevel 1 goto error
echo Compilacion finalizada.
exit /b 0
:error
echo ERROR: compilacion no aprobada.
pause
exit /b 1
