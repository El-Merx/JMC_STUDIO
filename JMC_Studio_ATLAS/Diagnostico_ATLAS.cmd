@echo off
setlocal
title JMC Studio ATLAS 4.1.0 - Certificacion Fisica de Audio y VST3
echo ====================================================================
echo  JMC Studio ATLAS 4.1.0 - Suite de Certificacion Fisica (Windows)
echo ====================================================================
echo.
set "ATLAS_ROOT=%~dp0"
set "NODE_BIN=%ATLAS_ROOT%runtime\electron\electron.exe"
set "CERT_SCRIPT=%ATLAS_ROOT%scripts\certify-atlas-physical.mjs"
set "LOG_DIR=%LOCALAPPDATA%\JMCStudioAtlas\logs"
if not exist "%LOG_DIR%" mkdir "%LOG_DIR%"
set "REPORT_FILE=%LOG_DIR%\atlas-4.1-physical-certification.json"
set "CATALOG_FILE=%LOG_DIR%\atlas-4.1-vst3-catalog-report.json"

if not exist "%CERT_SCRIPT%" (
  echo [ERROR] No se encontro %CERT_SCRIPT%
  pause
  exit /b 1
)

if exist "%NODE_BIN%" (
  set "ELECTRON_RUN_AS_NODE=1"
  "%NODE_BIN%" "%CERT_SCRIPT%" --backend asio --sample-rate 44100 --buffer 512 --report "%REPORT_FILE%" --catalog-report "%CATALOG_FILE%" %*
  set "RC=%ERRORLEVEL%"
) else (
  where node >nul 2>&1
  if errorlevel 1 (
    echo [ERROR] No se encontro runtime\electron\electron.exe ni node.exe en el sistema.
    pause
    exit /b 1
  )
  node "%CERT_SCRIPT%" --backend asio --sample-rate 44100 --buffer 512 --report "%REPORT_FILE%" --catalog-report "%CATALOG_FILE%" %*
  set "RC=%ERRORLEVEL%"
)

echo.
if exist "%REPORT_FILE%" (
  echo Reporte de certificacion guardado en: %REPORT_FILE%
)
if exist "%CATALOG_FILE%" (
  echo Reporte de catalogo VST3 guardado en: %CATALOG_FILE%
)
if "%RC%"=="2" (
  echo [BLOQUEADO] Falta hardware ASIO fisico o plugin comercial solicitado. Sin fallback sintetico.
) else if not "%RC%"=="0" (
  echo [AVISO] La certificacion finalizo con codigo %RC%. Revisa el reporte anterior.
)
pause
exit /b %RC%
