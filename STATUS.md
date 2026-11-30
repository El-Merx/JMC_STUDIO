# JMC Studio ATLAS 3.2.2 — SIGNAL LIVE · Estado de Ingeniería (`STATUS.md`)

- **Rama activa**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Versión consolidada**: `3.2.2` — SIGNAL LIVE (candidato previo `3.2.1` run `46434526998` conservado íntegro).
- **Trazabilidad LIVE-01..LIVE-08**: ver [INTEGRATION_TRACEABILITY.md](./INTEGRATION_TRACEABILITY.md) y [HANDOFF.md](./HANDOFF.md).

## Implementado y Verificado en ATLAS 3.2.2 — SIGNAL LIVE
- **LIVE-01 (SIGNAL MIXER)**: consola unificada con cadena ordenada de insertos DSP/VST3 por canal y en Master (`ChannelInsertRack.tsx`), botón independiente `R` y `MON/AUTO/🎧`, y navegador plegable de plugins a la derecha (`PluginBrowserDrawer.tsx`).
- **LIVE-02 (SIGNAL HOST Catalog)**: escáner aislado módulo por módulo (`server/vst-catalog.mjs`) con inspección segura PE/ELF (`x64`/`x86`/VST2 `.dll`), rutas personalizadas persistentes (`D:\VST`), caché incremental, reintento individual, favoritos y reporte JSON sanitizado (`tests/vst-catalog-100.test.mjs`, 102 candidatos mixtos OK).
- **LIVE-03 (SIGNAL LIVE Monitor)**: motor realtime persistente (`server/signal-live-engine.mjs` vía `openPluginStream`) con parámetros en vivo sin reinicio, grabación seca RAW previa a insertos, métricas p50/p95/p99 y aislamiento ante fallo (`tests/signal-live-322.test.mjs` OK).
- **LIVE-04 (MIDI LIVE)**: router multi-dispositivo físico simultáneo (`MidiLivePanel.tsx` + `/api/live/midi/*`) con asignación independiente por pista/canal, 0 cruce entre controladores, CC64 sustain, Panic automático en desconexión y grabación de clips MIDI (`tests/signal-live-322.test.mjs` OK).
- **LIVE-05 (Storage Manager)**: gestión multiunidad (`StorageManagerPanel.tsx` + `server/storage-manager.mjs`) con telemetría `statfs`, validaciones de seguridad, migración verificada SHA-256 conservando origen y limpieza exclusiva de caché regenerable (`tests/signal-live-322.test.mjs` OK).
- **LIVE-06/07/08**: 161/161 pruebas Node, Go, C++17 (con soporte Unicode UTF-8/UTF-16 Win32 en `jmc-vst3-host`), Python MIDI, 2 builds Vite reproducibles, SBOM CycloneDX `3.2.2` y E2E real sobre Electron instalado (`8/8 OK`, `electron-ui-e2e.png` 77,666 bytes) en Windows x64 CI.

## Evidencia Verificada de CI Windows x64 (`ATLAS 3.2.2`)
- **Commit compilado**: `86eeb93cd92ab92911c3b60fc9bd93d1c5455d4c` (`86eeb93`)
- **Run verde Windows x64**: [`46447032508`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46447032508) (`14m42s`, 100% verde)
- **Artefacto instalador privado**: `atlas-3.2.2-candidate-setup-46447032508` (ID `15392509626`, `683,605,062` bytes / `651.94 MB`)
  - **SHA-256 del archivo ZIP del artefacto**: `fa1d946d424fd0c3c500fc5699ad810b867a58cb442c49bbace348ac5087cdd7`
  - **SHA-256 del binario `JMC_Studio_ATLAS_3.2.2_Setup.exe` (extraído)**: `F746A49D569C5445C0601CC84CC2EE407CED86FC5D885EAFC07DEF1A5963C2DC`
- **Artefacto de evidencias CI**: `atlas-3.2.2-ci-evidence-46447032508` (ID `15394265750`, `10,061,677` bytes, ZIP SHA-256 `6b3720ea772aaf8e04fc64883a1e2e056fa6da674f90d003d2e39f5a05830af3`)
- **Dictamen explícito**:
  - **GO PARA VALIDACIÓN PRIVADA** (instalador convencional precompilado, verificado en Windows x64 CI + E2E real Electron UI `8/8`).
  - **NO-GO PARA PRODUCCIÓN** (sin firma Authenticode comercial y pendiente de validación física con hardware real: UMC1820 ASIO, ~100 VST en `D:\VST`, Mantra VST3 vocal live, 2 teclados MIDI simultáneos, trompeta virtual VSTi, migración `C:`→`D:` y QSV/NVENC).
