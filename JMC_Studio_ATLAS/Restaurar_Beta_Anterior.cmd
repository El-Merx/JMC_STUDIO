@echo off
cd /d "%TEMP%"
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -Command "$p=Get-Content -LiteralPath (Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas\ultimo-respaldo.txt') -Raw; $p=$p.Trim(); & (Join-Path $p 'Restaurar_Beta_Anterior.ps1')"
if errorlevel 1 pause
