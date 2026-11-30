@echo off
setlocal
cd /d "%~dp0"
if not exist "dist\index.html" (
 call Compilar_ATLAS.cmd
 if errorlevel 1 exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\Desktop.ps1"
if errorlevel 1 pause
