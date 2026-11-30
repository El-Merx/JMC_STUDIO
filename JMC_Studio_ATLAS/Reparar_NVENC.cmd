@echo off
setlocal
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0scripts\Reparar_NVENC.ps1"
set "rc=%errorlevel%"
echo Codigo final: %rc%
pause
exit /b %rc%
