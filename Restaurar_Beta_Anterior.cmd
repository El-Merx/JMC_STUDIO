@echo off
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0Restaurar_Beta_Anterior.ps1"
if errorlevel 1 pause
