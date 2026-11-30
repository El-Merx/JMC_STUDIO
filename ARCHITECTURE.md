# JMC Studio ATLAS 3.2.0 — Arquitectura Técnica (`ARCHITECTURE.md`)

## Visión General
JMC Studio ATLAS 3.2.0 adopta una arquitectura nativa-híbrida local (100% offline-first, sin nube) sobre Windows x64:

```mermaid
flowchart LR
  UI["Renderer React/Vite (Electron Sandbox)"] -->|HTTP 127.0.0.1 + x-jmc-studio| SRV["Local Node 22 Server (server/studio.mjs)"]
  SRV --> SC["jmc-signal-engine (C++17: WASAPI/ASIO/WinMM/MF)"]
  SRV --> VH["jmc-vst3-host (C++17 Out-of-Process VST3/VSTi)"]
  SRV --> NC["jmc-native-core (Go: Hardware/DXGI/WAV)"]
  SRV --> VEL["VELOCITY II (FFmpeg 8.1.2 -> pipe -> 8.0.1 NVENC)"]
  SRV --> ST["STORAGE ENGINE (node:sqlite WAL + .jmcp + PCM 60m)"]
  SRV --> SM["SMART ENGINE (Python NumPy/SciPy + Model Manager SHA-256)"]
  UI --> DSP["SIGNAL DSP (20 FX + 5 BS.1770 Meters) & ROUTING DAG/PDC"]
```

## Submódulos Principales
- **SIGNAL CORE** (`JMC_Studio_ATLAS/native/signal/`): motor C++17 con ring buffer SPSC lock-free y escritura streaming multicanal WAV float32/PCM24. En Windows implementa WASAPI Shared/Exclusive (MMCSS *Pro Audio*), ASIO x64 COM clean-room, WinMM MIDI y Media Foundation cámaras.
- **SIGNAL HOST** (`JMC_Studio_ATLAS/native/vst3/`): host VST3/VSTi fuera de proceso basado exclusivamente en `steinbergmedia/vst3_pluginterfaces` (`v3.8.1_build_84`, licencia MIT). Incluye 3 bundles de referencia MIT (`ChannelFX`, `PolySynth`, `Fault_Test_Plugin`), PDC exacto, watchdog de timeout y aislamiento total ante crashes/NaN.
- **SIGNAL DSP & ROUTING** (`src/audio/signalDspRack.ts`, `lufsCorrelationMeter.ts`, `signalRoutingGraph.ts`, `offlineMixRenderer.ts`): 20 procesadores Float32 reales, 5 medidores (incluyendo ITU-R BS.1770-4 LUFS y True Peak 4x), grafo DAG con detección de ciclos, sidechain, PDC completo y render offline rápido sin salida por altavoces.
- **VELOCITY II & VISION** (`server/velocity-graph.mjs`, `server/native-render.mjs`, `server/vision-proxies.mjs`, `src/utils/visualFx.ts`): composición hasta 4K / 3600 s, aislamiento de decodificación `8.1.2 -> pipe -> 8.0.1` para NVENC API 13.0, exportación FLAC sin pérdida, proxies FFmpeg y `.cube` 3D LUTs.
- **STORAGE ENGINE** (`server/storage-engine.mjs`): SQLite WAL nativo (`node:sqlite`), deduplicación de medios por SHA-256, 6 plantillas, versionado, relink, paquetes `.jmcp` deterministas y streams PCM paginados para sesiones de 60 minutos.
- **SMART ENGINE** (`server/smart-engine.mjs`, `server/ai_analysis.py`, `server/model-manager.mjs`): análisis musical local (Key/Chords/Structure), Audio-to-MIDI (mono/poly/drums -> `.mid`), denoising espectral Wiener y gestor de modelos con verificación SHA-256 y guardia VRAM 3 GB para GTX 1050.
