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
- **LIVE-06/07/08**: 161 pruebas Node, 2 builds Vite reproducibles, SBOM CycloneDX 3.2.2 y E2E real sobre Electron instalado en CI Windows x64.
