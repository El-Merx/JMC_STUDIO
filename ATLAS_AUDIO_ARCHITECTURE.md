# JMC STUDIO · ATLAS 3.5.4.3 — ATLAS AUDIO ARCHITECTURE

## 1. Principio rector: una sola autoridad de audio en tiempo real
ATLAS Unified Core utiliza un único proceso nativo C++17 (`jmc-signal-engine`) como propietario exclusivo del hardware de audio (ASIO full-duplex o WASAPI Shared/Exclusive) en Windows x64. El navegador/Electron nunca abre una segunda sesión sobre la interfaz física ni ejecuta `ScriptProcessorNode` cuando el motor nativo está activo.

## 2. Capas del motor de audio
| Capa | Implementación | Regla de tiempo real |
|---|---|---|
| **Device Core** | `native/signal/win_audio.cpp` (`AsioDuplex`, `WasapiDuplex`) + `server/atlas-device-manager.mjs` | Apertura exclusiva/full-duplex, `kSupportsTimeInfo = 1`, `getSamplePosition()` monotónico de 64 bits, detección de `kResetRequest` / `kResyncRequest` / `kBufferSizeChange` / `kLatenciesChanged`. |
| **DSP Monitor Core** | `native/signal/duplex_dsp.h` (`RealtimeMonitorMixer`) | **0 allocaciones, 0 mutexes, 0 I/O** dentro de `processBlock()`. Validación estricta de límites de canales físicos (fuera de rango = silencio exacto `0.0`, nunca clamping a otro canal). |
| **SPSC Lock-Free Bridge** | `native/signal/ring.h` + socket TCP local `127.0.0.1` (`TCP_NODELAY`) | `JMCP` (Node → C++ master PCM), `JMCK` (C++ → Node tick de reloj hardware de 32 bytes), `JMCI` (C++ → Node taps de micrófono por pista hacia FX VST3). |
| **Live Graph & VST3 Host** | `server/signal-live-engine.mjs` + `jmc-vst3-host` (out-of-process) | Aislamiento por proceso para cada plugin VST3/VSTi, protección watchdog/crash, ACK binario explícito `0xFFFFFFFC` para restauración de estado. |

## 3. Reglas invariantes verificadas
1. **Un solo Master Gain**: cuando `nativeOutputActive === true`, `signal-live-engine.mjs` entrega PCM a ganancia unitaria (`unityPreMaster: true`) y el único volumen Master se aplica en `RealtimeMonitorMixer` (C++).
2. **Mute estricto**: `muted === true` silencia siempre monitoreo directo, FX tap y salida de pista.
3. **Sin degradación silenciosa**: si un canal físico pedido está fuera de rango o falla el driver ASIO/WASAPI, se reporta el estado explícitamente sin sustituir por otro micrófono ni caer silenciosamente a WebAudio.
4. **Línea base protegida**: selección de UMC1820, apertura UMC ASIO y monitoreo vocal de baja latencia sin retardo perceptible.
