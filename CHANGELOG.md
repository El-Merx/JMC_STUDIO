# Changelog — JMC Studio ATLAS

## [3.5.4 / Instalador 3.5.4.3] — PROFESSIONAL AUDIO ARCHITECTURE · Recuperación Integral (rama `refactor/atlas-unified-core`)
### Corregido y Reconstruido (`BUG-018` + Host VST3 + Reloj Hardware 64-bit + Captura + FX Multicanal)
- **BUG-018 (Aislamiento estricto de entradas físicas):** fuente única de verdad (`readRoute(track.id)` → `track.inputRoute` → `hardware.settings.channelMode`) compartida por monitoreo y grabación nativa; evento `jmc:input-route-changed` en `desktopU1.mjs`; eliminación del clamping silencioso en `duplex_dsp.h` y `main.cpp` (canal fuera de rango = silencio `0.0` exacto, rechazo > 60 dB verificado por DFT Goertzel).
- **Host VST3 Comercial (`jmc-vst3-host` + `vst-host.mjs` + `scripts/vst3-lab.mjs`):** aplicación de estado inicial antes de `setActive(true)`; recarga viva `0xFFFFFFFC` con suspensión/reactivación segura y **ACK binario explícito** (`0xFFFFFFFC | ok | errLen | err`); eliminación de falsos `stateHydrated: true` en `signal-live-engine.mjs` y `SignalTracePanel.tsx`; colas multipunto `IParamValueQueue` con `sampleOffset` por muestra; manejo real de `IComponentHandler::restartComponent(flags)`; banco de pruebas independiente `scripts/vst3-lab.mjs`.
- **Reloj Maestro Hardware 64-bit (`win_audio.cpp` + `main.cpp` + `atlas-device-manager.mjs`):** `kSupportsTimeInfo = 1`, `IASIO::getSamplePosition()` monotónico con detección de discontinuidades, paquetes `JMCK` de 32 bytes (`sessionId`, `clockEpoch`, `absSamplePos` de 64 bits).
- **Integridad de Captura & Compromiso No Destructivo (`main.cpp` + `App.tsx`):** `firstSamplePos`, `lastSamplePos`, `receivedFrames`, `writtenFrames`, `droppedFrames`, `gapCount`, relleno con silencio ante overruns para preservar línea de tiempo, drenaje seguro al detener y compromiso no destructivo por pista/toma (sin sobrescribir pistas ajenas por coincidencia de canal físico).
- **FX Multicanal (Sección 30) & Reproducción Mixta (Sección 26):** hasta 8 taps `JMCI` simultáneos independientes (`set_input_taps` / `/api/audio/device/input-taps` / `syncNativeInputTaps`) sin bloqueo mutuo; eliminación del `return` prematuro en `scheduleAllTrackAudio()` que descartaba pistas de audio sin FX al reproducir junto a pistas con VST3/DSP.
- **Documentación y Certificación:** creados `ATLAS_AUDIO_ARCHITECTURE.md`, `ATLAS_TRANSPORT_ARCHITECTURE.md`, `ATLAS_ROUTING_ARCHITECTURE.md`, `ATLAS_CAPTURE_ARCHITECTURE.md`, `VST_HOST_ARCHITECTURE.md` y suite causal `tests/audio-arch-3543-certification.test.mjs`; respaldo previo en tag `backup/pre-3543-audio-arch-recovery`; instalador diferenciado **`3.5.4.3`**.

## [3.5.4 / Instalador 3.5.4.2] — UNIFIED CORE · Recuperación Crítica de Integración (rama `refactor/atlas-unified-core`)
### Corregido e Integrado (`BUG-008` – `BUG-017`)
- **BUG-008 (Propiedad única ASIO en REC/STOP):** `signal-core-api.mjs` y `AtlasDeviceManager` reutilizan la sesión dúplex abierta (`start_record`/`stop_record`, `viaDuplex: true`) sin lanzar un segundo proceso `jmc-signal-engine record` ni reabrir el driver; `App.tsx` convierte canales 1-based → 0-based una sola vez y pasa el `bufferFrames` efectivo.
- **BUG-009 (Host gráfico Win32 VST3 HiDPI):** `native/vst3/host/host_gui_win32.cpp` implementa Per-Monitor DPI v2, `IPlugViewContentScaleSupport` (pre y post `attached()`), `AdjustWindowRectExForDpi`, `WM_DPICHANGED`, `WM_SIZING` (`checkSizeConstraint`) y guardia `inResize`.
- **BUG-010 / BUG-011 / BUG-014 (VSTi, MIDI y Multi-Out):** hidratación canónica de `vstiInstanceId` + `stateBase64` + `params` en `signal-live-engine.mjs`; rescate automático de buses auxiliares con señal en `host_core.h`; desacople entre pista MIDI seleccionada y cámara armada; remapeo coherente de CC/PitchBend y reporte explícito de pistas `skipped`.
- **BUG-012 (MANTRA / VST3 FX sobre micrófono ASIO):** derivación binaria `JMCI` directa desde `AsioDuplex` (`set_input_tap`) hacia cadenas ordenadas multi-insert VST3 FX en `signal-live-engine.mjs` con bypass `extFxBypass` en el slot seco (cero captura WebAudio y cero doble señal dry/wet).
- **BUG-013 (Coherencia de estados):** máquina de estados determinista en `AtlasDeviceManager` + manejo diferenciado de selectores ASIO (`kResetRequest`/`kBufferSizeChange`/`kResyncRequest`/`kLatenciesChanged`) + invalidación atómica de puente PCM y `nativeOutputActive` al cerrar/desconectar.
- **BUG-015 (Reloj Hardware `JMCK` y SPSC puro):** el callback nativo emite pulsos `JMCK` que gobiernan `signal-live-engine.mjs` (`clockSource: 'native-hardware'`), eliminación de lectura del productor sobre el anillo SPSC y gate de `JMCP` en `signal-live-ws.mjs` durante modo nativo.
- **BUG-016 / BUG-017 (Master único y 16 slots):** ganancia Master aplicada una sola vez en `duplex_dsp.h` (pre-master unitario desde Node) y sincronización determinista de hasta 16 entradas simultáneas (`POST /api/audio/device/monitors`).
- **Instalador diferenciado `3.5.4.2`:** `JMC_Studio_ATLAS_3.5.4.2_Setup.exe` claramente diferenciado del candidato previo `3.5.4.1` (respaldado en `backup/pre-unified-core-recovery`).

## [3.5.4 + UNIFIED CORE / Instalador 3.5.4.1] — Reconstrucción Estructural de Audio, Monitoreo, VST3/VSTi y Consola (rama `refactor/atlas-unified-core`)
### Reconstruido / Añadido
- **Motor Nativo Full-Duplex C++17 (`jmc-signal-engine duplex`)**: `AsioDuplex` y `WasapiDuplex` bidireccionales con un único callback real-time, cero asignaciones en heap, procesamiento in-callback (`RealtimeMonitorMixer`: EQ 3 bandas RBJ, compresor soft-knee, reverb Schroeder, pan law de potencia constante Mono→Estéreo, Mute/Solo estrictos), grabación simultánea en WAV mono real y sonda `LoopbackCalibrator` (`BUG-002`, `BUG-003`).
- **Autoridad Única de Dispositivos (`server/atlas-device-manager.mjs`)**: persistencia `device-config.json`, apertura/reconfiguración/cierre seguro de hardware, reporte veraz de solicitado vs abierto, puente TCP local `JMCP` VSTi→ASIO, calibración loopback, exportación de informe técnico (`/api/audio/diagnostics/export`) y cero fallback silencioso (`BUG-001`).
- **Host VST3 / VSTi Comercial (`jmc-vst3-host`)**: implementación de `Steinberg::Vst::IPlugInterfaceSupport`, `ProcessContext` completo (`kSystemTimeValid`, `kContTimeValid`, `systemTime`, `continousTimeSamples`), tolerancia a buses auxiliares multi-out (EZdrummer / EZbass), recarga viva de estado binario `0xFFFFFFFC` desde GUI→stream y timeouts ampliados 45 s / 25 s (`BUG-005`).
- **Suite de Regresión Integral (`tests/unified-core-reconstruction.test.mjs`)** y documentación técnica completa (`ATLAS_MASTER_CONTEXT.md`, `ATLAS_BUG_REGISTER.md`, `ATLAS_SIGNAL_FLOW.md`, `ATLAS_SYSTEM_ARCHITECTURE.md`, `ATLAS_CORE_REFACTOR_PLAN.md`, `ATLAS_FEATURE_INVENTORY.md`, `ATLAS_REGRESSION_MATRIX.md`, `ATLAS_QA_REPORT.md`, `ATLAS_HARDWARE_VALIDATION.md`, `ATLAS_HANDOVER.md`) (`BUG-007`).

### Corregido
- **BUG-001**: `loadHardware()` en `src/utils/desktopU1.mjs` ahora persiste todos los campos nativos; `SystemWorkspace.tsx` y `NativeSignalDevicesPanel.tsx` reflejan el estado real del controlador abierto.
- **BUG-002**: eliminada la cola artificial `Math.max(512, blockSize * 3)` en `midiLiveService.ts`; soporte real de `64 smp` en `signal-live-engine.mjs` y `live-vst-output-worklet.js`.
- **BUG-003**: `StudioAudioEngine.setInputRoute()` ya no sobreescribe `mono_left`/`mono_right`/`mono_sum` a `stereo`; `useMediaHardware.ts` inicia en `mono_left` para centrar micrófonos mono en ambos oídos.
- **BUG-004**: `--autoplay-policy=no-user-gesture-required` en Electron; asignación de VSTi activa `monitorMode: 'on'` + auto-monitoreo de pista seleccionada en transporte detenido; contrato estricto donde Mute siempre silencia también el monitoreo.
- **BUG-006**: menú de tres puntos (`⋮`) del mezclador en `MixerPanel.tsx` reconstruido con `ReactDOM.createPortal(..., document.body)`, `position: fixed`, `zIndex: 9999`, clamping al viewport y navegación `Escape`/`↑`/`↓`.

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
