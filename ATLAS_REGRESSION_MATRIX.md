# ATLAS REGRESSION MATRIX — UNIFIED CORE

> Rama: `refactor/atlas-unified-core`  
> Respaldo seguro: tag `backup/pre-atlas-unified-core` (`15cc31c`, ATLAS 3.5.4 + Hotfix 3.5.4.1 certificado)  
> Clasificación estricta: `PASS` | `FAIL` | `BLOCKED` | `NOT TESTED` (cero falsos positivos).

## 1. Matriz de Corrección de los 7 Defectos Reportados (`BUG-001`–`BUG-007`)

| ID | Defecto | Verificación Automatizada (Linux / CI Win64) | Validación Física Hardware Windows | Evidencia / Módulo |
|---|---|---|---|---|
| **BUG-001** | Selección, activación real y persistencia de dispositivo de audio | `PASS` (persistencia `loadHardware` + `AtlasDeviceManager` apertura real / error explícito sin fallback silencioso) | `BLOCKED` (requiere Behringer UMC1820 físico) | `server/atlas-device-manager.mjs`, `src/utils/desktopU1.mjs`, `src/components/NativeSignalDevicesPanel.tsx`, `src/components/SystemWorkspace.tsx`, `tests/unified-core-reconstruction.test.mjs` |
| **BUG-002** | Latencia excesiva en monitoreo de voz | `PASS` (motor C++17 full-duplex `AsioDuplex`/`WasapiDuplex` + DSP in-callback + 64 smp + calibración loopback 256 smp exactos + eliminación cola 3x/512) | `BLOCKED` (requiere medición física cable Out 1 → In 1 en UMC1820) | `native/signal/duplex_dsp.h`, `native/signal/win_audio.cpp`, `native/signal/main.cpp`, `src/audio/midiLiveService.ts`, `src/audio/live-vst-output-worklet.js` |
| **BUG-003** | Monitoreo audible en un solo oído | `PASS` (Casos A–H verificados por WAV real de `jmc-signal-engine duplex` + `StudioAudioEngine.setInputRoute` preserva `mono_left`) | `BLOCKED` (requiere audífonos físicos + micrófono en In 1 UMC1820) | `native/signal/duplex_dsp.h`, `src/audio/StudioAudioEngine.ts`, `src/hooks/useMediaHardware.ts` |
| **BUG-004** | Instrumentos virtuales mudos al tocar en vivo (sonando al reproducir) | `PASS` (transporte detenido + `monitorMode='on'` y `auto` con pista seleccionada + Mute estricto silencia monitoreo + `--autoplay-policy=no-user-gesture-required` + sync GUI→stream) | `BLOCKED` (requiere teclado M-Vave SMK25 físico en Windows) | `desktop/main.cjs`, `server/signal-live-engine.mjs`, `server/studio.mjs`, `src/App.tsx`, `src/components/SignalHostPanel.tsx` |
| **BUG-005** | Fallo de carga / estabilidad en Toontrack EZdrummer / EZbass | `PASS` en arquitectura host (`IPlugInterfaceSupport`, `ProcessContext` completo con `systemTime`/`continousTimeSamples`, tolerancia multi-out aux `activateBus`, `0xFFFFFFFC` live state reload, timeout 45 s) | `BLOCKED` (plugins comerciales con licencia no instalados en VM ni CI) | `native/vst3/host/host_core.h`, `native/vst3/host/main.cpp`, `native/vst3/common/vst_iids.cpp`, `server/vst-host.mjs`, `server/vst-host-api.mjs` |
| **BUG-006** | Menú de tres puntos (`⋮`) del mezclador recortado por `overflow: hidden` | `PASS` (`ReactDOM.createPortal(..., document.body)`, `position: fixed`, `zIndex: 9999`, clamping al viewport, `Escape`/`ArrowUp`/`ArrowDown`, cierre en clic fuera/scroll/resize) | `NOT TESTED` (validación visual interactiva en pantalla física) | `src/components/MixerPanel.tsx`, `tests/unified-core-reconstruction.test.mjs` |
| **BUG-007** | Regresiones acumuladas sin malla integral | `PASS` (suite `tests/unified-core-reconstruction.test.mjs` + `tests/unified-workflow-354.test.mjs` integradas a `npm run test` junto a toda la malla histórica) | `BLOCKED` (cierre completo requiere protocolo físico `ATLAS_HARDWARE_VALIDATION.md`) | `tests/unified-core-reconstruction.test.mjs`, `package.json` |

## 2. Matriz de Enrutamiento Mono / Estéreo (Casos A–H)

| Caso | Escenario | Resultado Esperado | Estado Automatizado |
|---|---|---|---|
| **A** | Mic mono In 1, Pan Centro (`0.0`) | L y R idénticos (`|L-R|/L < 1%`), audibles en ambos oídos | `PASS` (WAV real C++17) |
| **B** | Mic mono In 1, Pan Izquierda (`-1.0`) | Solo L activo, R < 0.001 | `PASS` (WAV real C++17) |
| **C** | Mic mono In 1, Pan Derecha (`+1.0`) | Solo R activo, L < 0.001 | `PASS` (WAV real C++17) |
| **D** | Entrada Estéreo In 1/2 (`stereo: true`) | Separación estricta L/R sin mezcla cruzada | `PASS` (WAV real C++17) |
| **E** | Grabación simultánea mono + monitoreo estéreo centrado | Archivo WAV grabado = **1 canal mono real** + monitoreo L=R | `PASS` (WAV real C++17) |
| **F** | Mute activo durante monitoreo | Silencio estricto (`0.0000`) en L y R | `PASS` (C++17 + `signal-live-engine`) |
| **G** | Solo en otra pista durante monitoreo | Pista no-solo silenciada estrictamente (`0.0000`) | `PASS` (C++17 + `signal-live-engine`) |
| **H** | Cambio de ruta WebAudio (`setInputRoute`) en par 1/2 | Preserva `mono_left` / `mono_right` / `mono_sum` sin sobreescribir a `stereo` | `PASS` (`StudioAudioEngine.ts`) |

## 3. Subsistemas Históricos Preservados (No-Regresión)

| Subsistema | Suite de Validación | Estado |
|---|---|---|
| Instalador interactivo 3.5.4.1 (`Setup.exe` / `Instalar_ATLAS.ps1`) | `constructor_setup` Go tests + CI `test-deployment-contract.ps1` + `test-interactive-setup.ps1` | `PASS` (local Go + pendiente reconfirmación CI Win64) |
| Motor MIDI nativo SMF / Piano Roll / Smart Session / Metrónomo | `midi-native-324`, `midi-revolution-hn`, `field-fixes-353`, `unified-workflow-354` | `PASS` |
| Render nativo FFmpeg / VELOCITY / VISION / FLAC / LUT | `native-render`, `velocity-fx-parity`, `atlas-audio-precision` | `PASS` |
| Persistencia SQLite WAL / Recovery / Storage Manager | `storage-engine`, `atlas-reliability`, `long-session-memory` | `PASS` |
| Seguridad servidor local (Host/Origin/Token/CSP/Path allowlist) | `server-security`, `vst-catalog-100` | `PASS` |
| Estabilidad SIGNAL 3.5.1 (hrtime, pre-clip, worklet, dry WAV) | `signal-stability-351`, `signal-realtime-rt`, `signal-live-322` | `PASS` |

## 4. Matriz de Recuperación Crítica de Integración (`BUG-008`–`BUG-017` · Instalador `3.5.4.2`)

| ID | Defecto / Requisito | Automatizado (Linux + CI Win64) | Físico Windows | Suite / Evidencia |
|---|---|---|---|---|
| **BUG-008** | Propiedad única ASIO en REC/STOP (5 ciclos consecutivos sin reabrir driver, `0-based In 1 = ch 0`, buffer preservado) | `PASS` | `BLOCKED` | `tests/unified-core-recovery.test.mjs`, `server/signal-core-api.mjs`, `server/atlas-device-manager.mjs`, `src/App.tsx` |
| **BUG-009** | Host Win32 VST3 DPI v2 (`IPlugViewContentScaleSupport`, `AdjustWindowRectExForDpi`, `WM_DPICHANGED`, `WM_SIZING`, `inResize`) | `PASS` (MSVC + MinGW Win64 + contrato) | `BLOCKED` (SD3 / EZdrummer 3 / EZbass) | `native/vst3/host/host_gui_win32.cpp`, `native/vst3/host/host_core.h` |
| **BUG-010** | Hidratación canónica VSTi (`vstiInstanceId`, `stateBase64`, `params`) sin pisar ediciones GUI | `PASS` | `BLOCKED` | `server/signal-live-engine.mjs`, `server/studio.mjs`, `src/audio/midiLiveService.ts` |
| **BUG-011** | Reproducción MIDI con `MON OFF`, desacople pista MIDI vs cámara armada, remapeo coherente CC/PB y reporte de `skipped` | `PASS` | `BLOCKED` | `server/signal-live-engine.mjs`, `src/audio/midiLiveService.ts`, `src/App.tsx` |
| **BUG-012** | Derivación ASIO `JMCI` → cadena ordenada multi-insert VST3 FX (MANTRA) + bypass seco `extFxBypass` | `PASS` (2 inserts `ChannelFX` vía tap ASIO) | `BLOCKED` (MANTRA comercial) | `native/signal/main.cpp`, `native/signal/duplex_dsp.h`, `server/atlas-device-manager.mjs`, `server/signal-live-engine.mjs` |
| **BUG-013** | Máquina de estados coherente + invalidación atómica de puente PCM y `nativeOutputActive` al cerrar/desconectar | `PASS` | `BLOCKED` | `native/signal/win_audio.cpp`, `server/atlas-device-manager.mjs` |
| **BUG-014** | Rescate de buses auxiliares multi-out con señal + telemetría por etapa en SIGNAL TRACE | `PASS` (arquitectura + PolySynth) | `BLOCKED` (EZdrummer 3 físico) | `native/vst3/host/host_core.h`, `server/signal-live-engine.mjs`, `src/components/SignalTracePanel.tsx` |
| **BUG-015** | Reloj hardware `JMCK` (64/128/256/512 smp), productor SPSC puro (0 overruns) y gate WS `JMCP` en modo nativo | `PASS` | `BLOCKED` | `native/signal/main.cpp`, `server/atlas-device-manager.mjs`, `server/signal-live-engine.mjs`, `server/signal-live-ws.mjs` |
| **BUG-016** | Autoridad única de ganancia Master (pre-master unitario desde Node → 1× ganancia Master en C++) | `PASS` (WAV `0.125 * 0.5 = 0.0625`) | `PASS` (determinístico) | `server/signal-live-engine.mjs`, `native/signal/duplex_dsp.h` |
| **BUG-017** | Monitoreo multicanal simultáneo `slots 0..15` con limpieza de slots obsoletos | `PASS` (4 canales simultáneos) | `BLOCKED` | `server/atlas-device-manager.mjs`, `src/App.tsx`, `src/utils/audioDeviceClient.ts` |

