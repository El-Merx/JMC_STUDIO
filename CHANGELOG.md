# Changelog — JMC Studio ATLAS

## [3.2.0] — Ingeniería Consolidada Nativa (rama `engineering/atlas-native-complete`)
### Añadido
- **SIGNAL HOST (`jmc-vst3-host`)**: host C++17 VST3/VSTi fuera de proceso (Steinberg `vst3_pluginterfaces` MIT `v3.8.1_build_84`), ventana Win32 `IPlugView`, 3 plugins de referencia MIT (`ChannelFX` con PDC 64 samples, `PolySynth` polifónico 8 voces, `Fault_Test_Plugin`), aislamiento de crashes/hangs/NaN y puente Node (`server/vst-host.mjs`).
- **SIGNAL CORE (`jmc-signal-engine`)**: motor C++17 con WASAPI Shared/Exclusive (MMCSS *Pro Audio*), ASIO x64 COM clean-room, WinMM MIDI, Media Foundation cámaras y grabador multicanal 18ch con ring buffer SPSC lock-free.
- **SIGNAL DSP & ROUTING**: 20 procesadores estéreo Float32 reales (`signalDspRack.ts`), 5 medidores de precisión (`lufsCorrelationMeter.ts`: Peak, RMS, BS.1770-4 LUFS, True Peak 4x, Correlación + FFT), grafo DAG con detección de ciclos/PDC/Sidechain (`signalRoutingGraph.ts`) y render offline blockwise (`offlineMixRenderer.ts`).
- **VELOCITY II & VISION**: soporte 4K (`3840x2160`), sesiones hasta 3600 s, AMF, Visual FX en grafo FFmpeg, aislamiento estricto `FFmpeg 8.1.2 -> pipe -> FFmpeg 8.0.1 NVENC`, exportación FLAC sin pérdida, proxies/miniaturas FFmpeg (`server/vision-proxies.mjs`) y parser/aplicador `.cube` 3D LUT.
- **STORAGE ENGINE & SIGNAL EDIT II**: SQLite WAL nativo (`server/storage-engine.mjs`), 6 plantillas, versionado, relink de medios, paquetes portables `.jmcp`, streams PCM paginados 60 min; trim bidireccional, crossfade, clip gain/normalize, nudge en muestras, snap universal, automatización y Undo/Redo de 100 pasos (`undoHistory.ts`).
- **SMART ENGINE & MIDI STUDIO**: análisis local Key/Chords/Structure, Audio-to-MIDI (mono/poly/drums -> `.mid`), denoising espectral Wiener (`server/ai_analysis.py`), gestor de modelos con SHA-256 y guardia VRAM 3 GB (`server/model-manager.mjs`), utilidades Piano Roll y WebMIDI (`src/utils/midiStudio.ts`).
- **System Center & Instalador 3.2.0**: acción real `"ANALIZAR Y OPTIMIZAR MI EQUIPO"`, modos de instalación `Essential`/`Complete`/`Custom`, herramienta `Respaldar_Proyectos_ATLAS.ps1`, Electron SHA-256 fijado en `release/runtime-lock.json` y SBOM CycloneDX 1.5 (`SBOM.cdx.json`).

### Corregido
- Aislamiento de decodificación en VELOCITY: el binario de compatibilidad `FFmpeg 8.0.1` ya nunca decodifica archivos de usuario.
- Eliminación de `JMC_DESKTOP_TOKEN` del entorno de todos los subprocesos nativos/FFmpeg/Python.
- Comparación `timingSafeEqual` en `/api/desktop/shutdown`.
- Arranque rápido: splash reducido de 15 s fijos a 1.8 s por defecto (`JMC_SPLASH_MS`).
- Fallback `OverconstrainedError` en `useMediaHardware.ts` ahora funciona también cuando `deviceId` está seleccionado.
- Botón Piano Roll desocultado en `src/index.css`; semilla dinámica de film grain en `src/utils/visualFx.ts`.

## [3.1.0] — Auditoría Base (`audit/3.1.0`)
- Base de ingeniería previa conservada intacta en rama `audit/3.1.0`.
