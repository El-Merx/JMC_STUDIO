@echo off
setlocal
cd /d "%~dp0"
if not exist "dist\index.html" (
 call Compilar_ATLAS.cmd
 if errorlevel 1 exit /b 1
)
where node >nul 2>&1 || (echo ERROR: Node.js no disponible. & pause & exit /b 1)
echo JMC STUDIO ATLAS - http://localhost:3011 por defecto
node server\studio.mjs --open
if errorlevel 1 pause
