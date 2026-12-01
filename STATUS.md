# JMC Studio ATLAS 3.5.4 (Instalador 3.5.4.1) — INSTALLER RECOVERY & DEPLOYMENT INTEGRITY · Estado (`STATUS.md`)

- **Rama activa**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Respaldo previo**: tag local `backup/pre-354-unified-workflow` (`d8e7a5f`, candidato `3.5.3` Run `46674122327` y `3.5.4` Run `46696494937` preservados).
- **Transparencia de entorno**: toda la compilación Windows x64, pruebas (`U01–U10` + `F01–F05` + `S01–S11`), despliegue limpio con migración/rollback, E2E real sobre Electron instalado (`1366×768` y `1024×600`) y **prueba real interactiva GUI sin `--silent`** ([test-interactive-setup.ps1](release/test-interactive-setup.ps1)) se ejecutaron en el runner oficial `windows-latest` de GitHub Actions. La validación física en el equipo Windows del propietario con Behringer UMC1820 ASIO, micrófono físico en entradas 1/2, *Historia Negra* MIDI original, Roland SRX Piano 1, EZdrummer, EZbass, vientos comerciales, M-Vave SMK25 y DPI físico 125%/150% permanece marcada como **pendiente de validación física**.

## Hotfix Urgente `3.5.4.1 — INSTALLER RECOVERY & DEPLOYMENT INTEGRITY` (solo instalador/despliegue; núcleo ATLAS `3.5.4` intacto)

- **Causas raíz resueltas**:
  1. `[Console]::OutputEncoding = ...` fuera de `try/catch` en [Instalar_ATLAS.ps1](Instalar_ATLAS.ps1) arrojaba `System.IO.IOException: The handle is invalid` al ejecutarse bajo `-H=windowsgui` + `CREATE_NO_WINDOW` (sin consola), abortando PowerShell antes de abrir WinForms.
  2. `HideWindow: true` (`SW_HIDE`) en [proc_windows.go](constructor_setup/proc_windows.go) + `-WindowStyle Hidden` suprimían/ocultaban la primera ventana GUI hija. Se reemplazó por `CreationFlags: 0x08000000` (`CREATE_NO_WINDOW`) puro.
  3. Extracción de 652 MiB y verificación SHA-256 sin ventana durante 30–90 s en [main.go](constructor_setup/main.go): se agregó ventana nativa Win32 inmediata (`< 50 ms`) con progreso real de extracción/SHA-256, mutex de instancia única (`Local\JMCStudioAtlasSetupBootstrap`), relevo limpio `-ReadyFile` al mostrarse WinForms y `MessageBoxW` (`MB_TOPMOST`) ante fallo.
  4. Destrucción prematura del formulario (`$form.Dispose()`) durante la copia en [Instalar_ATLAS.ps1](Instalar_ATLAS.ps1): reemplazado por asistente WinForms **Flagship Glass** persistente en 3 etapas (Configuración con logo JMC real, Progreso real archivo por archivo / Marquee indeterminado + log en vivo, y Pantalla explícita de Finalización / Error con `Finalizar`, `Abrir JMC Studio ATLAS ahora` y `Ver registros`).
- **Alcance respetado**: **0 archivos modificados** dentro de `JMC_Studio_ATLAS/`. Los motores de audio, MIDI, VST3/VSTi, ASIO, FFmpeg, interfaz Flagship Glass y paquetes `U01–U08`/`U10` de `3.5.4` permanecen 100 % intactos.

## Evidencia Verificada de CI Windows x64 (`ATLAS 3.5.4 / Instalador 3.5.4.1`)
- **Commit compilado**: `5fd9e54325f4f4044e2fc3b3cadfa0f37b057a6b` (`5fd9e54`)
- **Run verde Windows x64**: [`46712013476`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46712013476) (**100 % verde — 18/18 pasos**)
- **Pruebas automatizadas**: `unified-workflow-354.test.mjs` + `field-fixes-353.test.mjs` + `signal-stability-351.test.mjs` + `workspace-layout-340.test.mjs` + Go Setup (`3/3`) + Python MIDI + Deployment smoke (`3.0.1 -> 3.5.4` migración/rollback/FIX-10) + **Real Electron UI E2E** + **Real Interactive GUI Setup Test (NO `--silent`)** con capturas reales verificadas (`setup-01-bootstrap.png`, `setup-02-wizard.png`, `setup-03-progress.png`, `setup-04-finish.png`, `setup-05-upgrade-wizard.png`, instalación limpia + actualización interactiva + preservación de datos + rollback + cero consolas visibles).
- **Artefacto instalador privado**: `atlas-3.5.4.1-candidate-setup-46712013476` (ID `15521249100`, `684,078,995` bytes / `652.4 MiB`)
  - **SHA-256 de `JMC_Studio_ATLAS_3.5.4.1_Setup.exe` (binario extraído)**: `3ED97B2A0BCAFDA0B4D47DB779FEBE50B597323C1340736AD9C9C5239A2AD8D3`
  - **SHA-256 del archivo ZIP contenedor del artefacto**: `0dddb1ab7beaec449ee1b30c044f9f7559f25e4ee27d02bc0186f2209e78142e`
- **Artefacto de evidencias CI**: `atlas-3.5.4.1-ci-evidence-46712013476` (ID `15522918625`, `13,145,966` bytes / `12.5 MiB`, ZIP SHA-256 `f010b22a8b7529e47b927e10dce9fcd6f599c002cf7786221d09591b36abb99d`)

## Dictamen de Estado
- **GO PARA VALIDACIÓN PRIVADA** (`JMC_Studio_ATLAS_3.5.4.1_Setup.exe` con instalador interactivo recuperado, ventana inmediata, progreso real, finalización explícita, migración y rollback conservados).
- **NO-GO PARA PRODUCCIÓN** hasta completar validación física en el equipo Windows del propietario (doble clic real en `JMC_Studio_ATLAS_3.5.4.1_Setup.exe`, Behringer UMC1820 ASIO, entradas mono 1/2, *Historia Negra* MIDI original, Roland SRX Piano 1, EZdrummer, EZbass, vientos comerciales, M-Vave SMK25, DPI 125%/150%) y firma Authenticode.
