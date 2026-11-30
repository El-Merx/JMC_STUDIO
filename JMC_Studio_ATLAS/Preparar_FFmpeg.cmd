@echo off
setlocal
chcp 65001 >nul
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0scripts\Preparar_FFmpeg.ps1"
set "rc=%errorlevel%"
echo Codigo final FFmpeg: %rc%
pause
exit /b %rc%
