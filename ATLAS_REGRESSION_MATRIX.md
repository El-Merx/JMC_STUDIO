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
