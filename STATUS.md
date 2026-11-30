# JMC Studio ATLAS 3.2.3 — SIGNAL LIVE · Estado de Ingeniería (`STATUS.md`)

- **Rama activa**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Versión consolidada**: `3.2.3` — SIGNAL LIVE (candidatos previos `3.2.1` run `46434526998` y `3.2.2` run `46447032508` conservados íntegros).
- **Trazabilidad completa**: ver [INTEGRATION_TRACEABILITY.md](./INTEGRATION_TRACEABILITY.md) y [HANDOFF.md](./HANDOFF.md).

## Corregido e Implementado en ATLAS 3.2.3 (sobre base 3.2.2)
- **FIX-09 (GUI nativa VST3/VSTi supervisada + estado bidireccional)**:
  - `native/vst3/host/host_core.h`: `IHostApplication::createInstance` ahora implementa `IMessage` y `IAttributeList` reales (indispensable para plugins comerciales como SWAM/Ample/JUCE), `LoadLibraryExW(..., LOAD_WITH_ALTERED_SEARCH_PATH)` para resolver DLLs compañeras, `IMidiMapping` y desconexión limpia de `IConnectionPoint`.
  - `native/vst3/host/host_gui_win32.cpp`: `OleInitialize` STA COM, DPI awareness per-monitor v2, posicionamiento en área de trabajo, handshake real `gui_open` (solo tras `HWND` válido + `attached()` + ventana visible) e IPC JSON bidireccional por `stdin`/`stdout`.
  - `native/vst3/plugins/jmc_plugin_base.h`, `channel_fx.cpp`, `poly_synth.cpp`: `IPlugView` real en plugins de referencia + `IMidiMapping` (CC1/CC7/CC11/CC64/PitchBend).
  - `server/vst-host-api.mjs` + `server/studio.mjs`: supervisor real `guiSessions` (ventana única por instancia con enfoque, propagación bidireccional GUI↔instancia↔monitor live, guardado de `stateBase64` y cierre sin procesos huérfanos).
  - `src/components/ChannelInsertRack.tsx`: doble clic abre editor original, botón `B` independiente para bypass y errores reales visibles en UI (eliminado `.catch(() => {})`).
- **LIVE-01 (Consola única Mezcla)**: eliminadas las 4 pestañas redundantes (`Consola`, `Native FX`, `SIGNAL DSP`, `VST3 / VSTi`) en `src/components/MixerPanel.tsx`. Consola unificada + Navegador de Plugins único plegable + Inspector contextual completo (parámetros DSP, GUI/parámetros VST3, Gate/HPF/Comp, Buses `+ Bus`, `+ Pista VSTi`, ruteo MIDI por dispositivo y canal).
- **FIX-10 (Instalador multiunidad `D:\`)**: nueva función `Resolve-AtlasTargetPath` en `Snapshot.ps1`, guarda `Test-Path` antes de `New-Item` en `Instalar_ATLAS.ps1`, manejo seguro de `D:\`, `D:`, rutas con comillas, espacios y Unicode, `--target` / `--staging` en `constructor_setup/main.go` y verificación real en unidad `D:\JMC Studio ATLAS` (`secondDriveD=True`) dentro de `release/smoke-deploy.ps1`.
- **LIVE-02..LIVE-08**: preservados íntegros el escáner aislado módulo-a-módulo (`vst-catalog.mjs`), monitor realtime con grabación seca RAW (`signal-live-engine.mjs`), router MIDI multi-dispositivo con `IMidiMapping` y Gestor de Almacenamiento multiunidad (`storage-manager.mjs`).

## Evidencia Verificada de CI Windows x64 (`ATLAS 3.2.3`)
- **Commit compilado**: `1f9b379be8196ce04578913f364c35191cf5ba89` (`1f9b379`)
- **Run verde Windows x64**: [`46473865344`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46473865344) (`17m48s`, 100% verde)
- **Pruebas**: `163/163` Node (incluyendo `FIX-09`, `LIVE-02` 102+ candidatos, `LIVE-03..05`, `IMidiMapping`), Go (`3/3` setup + core doble build), C++17 (`SIGNAL HOST` + `SIGNAL CORE`), Python MIDI, 2 builds Vite idénticos, `smoke-deploy.ps1` (incluyendo Fase C en `D:\JMC Studio ATLAS`, `secondDriveD=True`) y **E2E real sobre Electron instalado `7/7 OK`** (consola única sin pestañas redundantes + `HWND` real `0x10006c` `420x180` + cierre limpio + `electron-ui-e2e.png` `93,872` bytes).
- **Artefacto instalador privado**: `atlas-3.2.3-candidate-setup-46473865344` (ID `15405751738`, `684,016,583` bytes / `652.33 MB`)
  - **SHA-256 del archivo ZIP del artefacto**: `565905c1dc5ed3b514d5924176bdd7d9b01de458999fd7c8cefa81fceced397a`
  - **SHA-256 del binario `JMC_Studio_ATLAS_3.2.3_Setup.exe` (extraído)**: `83C624E896BCE9FEACB27924F8FB236D1A34EF78EDBB8D5A426357F24CAE4549`
- **Artefacto de evidencias CI**: `atlas-3.2.3-ci-evidence-46473865344` (ID `15406875433`, `10,087,584` bytes, ZIP SHA-256 `5122db84aa1572cee3fa2e8973c9b9ad5cdee0deaa8a8bcb30a9e257dc29a535`)
- **Dictamen explícito**:
  - **GO PARA VALIDACIÓN PRIVADA** (software completo, consola única, `HWND` Win32 `IPlugView` real, `D:\JMC Studio ATLAS` verificado en CI Windows x64).
  - **NO-GO PARA PRODUCCIÓN** (sin firma Authenticode comercial y pendiente validación física con SWAM Trumpet C, Ample Guitar, Mantra, UMC1820 ASIO, 2 teclados MIDI simultáneos, migración física `C:`→`D:` y QSV/NVENC).
