# ATLAS SIGNAL FLOW — Arquitectura Anterior vs ATLAS Unified Core

Este documento traza los 12 flujos críticos de señal verificados en el código real antes y después de la reconstrucción en `refactor/atlas-unified-core`.

## 1. Arquitectura Anterior (Fragmentada — `3.5.4 / 310114a`)

```mermaid
flowchart LR
    subgraph Fragmented["Estado Anterior (3 motores desconectados)"]
        SYS["SystemWorkspace / NativeSignalDevicesPanel\n(Solo guarda estado React; se pierde al reiniciar)"]
        MIC["Mic UMC1820 In 1"] -->|"getUserMedia (WebRTC)\nsetInputRoute sobrescribe mono->stereo"| WEBAUD["StudioAudioEngine\nAudioContext #1"]
        WEBAUD -->|"Direct Monitor (sin EQ/Comp/Reverb)"| OUT1["WebAudio Destination #1"]
        WEBAUD -->|"ScriptProcessor(256) -> WS JMCI"| NODE["Node signal-live-engine\n(validBlocks sin 64)"]
        MIDI["M-Vave SMK25 (WebMIDI)"] -->|"WS JSON (AudioCtx #2 puede quedar suspended)"| NODE
        NODE <-->|"Pipe stdin/stdout"| VSTW["jmc-vst3-host stream\n(Sin IPlugInterfaceSupport;\nseparado de jmc-vst3-host gui)"]
        NODE -->|"Cola pendingOutputBlocks + WS JMCP"| WORK["live-vst-output-worklet\nCola targetFrames = max(512, block*3)\n(10.67 / 16 / 32 ms extra)"]
        WORK --> OUT2["AudioContext #2 (WebAudio, NO ASIO)"]
        MIC -.->|"Solo al pulsar REC nativo\n(0 salidas ASIO)"| ASIO_IN["jmc-signal-engine record\n(AsioCapture solo entrada)"]
    end
```

## 2. Arquitectura Objetivo — ATLAS UNIFIED CORE (`refactor/atlas-unified-core`)

```mermaid
flowchart TD
    DM["ATLAS Device Manager\n(server/atlas-device-manager.mjs + device-config.json)\nAutoridad Única: solicitado vs abierto, SR, buffer, canales, Out 1/2"]

    subgraph NativeCore["ATLAS Audio Core Nativo (C++17: jmc-signal-engine duplex)"]
        ASIO_IO["ASIO Full-Duplex Bidireccional\n(UMC1820 In 1..18 + Out 1..2 simultáneos)\n0 malloc / 0 mutex / 0 I/O en bufferSwitch"]
        WASAPI_IO["WASAPI Full-Duplex Fallback Explícito\n(IAudioCaptureClient + IAudioRenderClient\nMMCSS Pro Audio Event-Driven)"]
        MON_DSP["SIGNAL Live Monitor DSP (C++ en callback)\nInput Gain -> Mono/Estéreo -> 3-Band EQ -> Comp -> Reverb -> Pan Law -> Mute/Solo"]
        EXT_RING["Lock-Free SPSC Ring (VSTi / Playback PCM -> Out 1/2)"]
        REC_RING["Lock-Free SPSC Ring -> Hilo Disco\n(WAV Mono real por canal armado o Estéreo)"]
        LOOP["Loopback Impulse Calibrator\n(Medición física exacta round-trip en muestras)"]
        ASIO_IO --> MON_DSP
        WASAPI_IO --> MON_DSP
        MON_DSP --> ASIO_IO
        MON_DSP --> WASAPI_IO
        EXT_RING --> ASIO_IO
        EXT_RING --> WASAPI_IO
        ASIO_IO --> REC_RING
        WASAPI_IO --> REC_RING
    end

    subgraph MidiVst["ATLAS MIDI Core + VST Host (C++17: jmc-vst3-host)"]
        MIDI_IN["M-Vave SMK25 (WebMIDI / WinMM)\n+ Trazado no bloqueante"] --> LIVE["signal-live-engine.mjs\n(64..1024 smp, Mute silencia monitor,\nMonitor ON al cargar VSTi)"]
        LIVE <-->|"Pipe binario + 0xFFFFFFFC state sync"| VSTH["jmc-vst3-host stream\n(IPlugInterfaceSupport, ProcessContext completo,\ntolerancia multi-out EZdrummer/EZbass)"]
        GUI["jmc-vst3-host gui (HWND)"] -.->|"onGuiParamChange + onGuiStateSaved"| LIVE
    end

    DM --> NativeCore
    LIVE -->|"Modo Nativo ASIO/WASAPI:\nPCM directo a EXT_RING (0 WebAudio)"| EXT_RING
    LIVE -.->|"Modo WebAudio Fallback explícito:\nWS JMCP cola mínima (128/256 smp)"| WEBFB["midiLiveService AudioWorklet\n(silenciado automáticamente si ASIO/WASAPI activo)"]
    UI["React UI (System / Grabación / Mezcla / Estudio)\nPortal flotante para menú ⋮"] <-->|"Estado real efectivo"| DM
```

## 3. Mapa de los 12 Flujos del Sistema

| # | Flujo | Inicio | Autoridad / Motor | Salida / Destino |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Selección de dispositivos** | `SystemWorkspace` / `NativeSignalDevicesPanel` | `atlas-device-manager.mjs` (`device-config.json`) | Abre/reconfigura `jmc-signal-engine duplex` o WebAudio explícito; persiste entre reinicios. |
| 2 | **Captura de audio** | UMC1820 In 1..18 | `AsioDuplex` / `WasapiDuplex` (o `StudioAudioEngine` en fallback WebAudio) | Ring SPSC de grabación (mono real por canal) + rama de monitoreo en vivo. |
| 3 | **Monitoreo de audio** | Micrófono In 1/2 | `RealtimeMonitorDsp` (C++ en callback ASIO/WASAPI) o cadena DSP de canal en WebAudio | Master estéreo → ASIO Out 1/2 (UMC1820 audífonos) centrado en L+R con pan law. |
| 4 | **Grabación** | Botón REC + conteo previo | `jmc-signal-engine` (WAV mono/estéreo directo a disco) + `MediaRecorder` video | Archivos WAV limpios pre-FX + pistas sincronizadas en sesión. |
| 5 | **Reproducción** | Transporte Play | `StudioAudioEngine` (audio/video) + `signal-live-engine` (MIDI multipista atómico) | Master → ASIO Out 1/2 (nativo) o AudioContext (fallback WebAudio). |
| 6 | **MIDI en tiempo real** | M-Vave SMK25 | `midiLiveService` → WS → `signal-live-engine` (con transporte detenido) | `jmc-vst3-host` + trazado por evento sin bloqueos. |
| 7 | **Instrumentos virtuales** | VSTi en pista (EZdrummer, EZbass, Piano) | `jmc-vst3-host stream` + sincronización GUI (`0xFFFFFFFC`) | Mezclador/Buses → Master → ASIO Out 1/2. |
| 8 | **Procesamiento DSP** | `signalDspRack.ts` + `RealtimeMonitorDsp` + `native/core/dsp.go` | Mismos parámetros EQ/Comp/Reverb/Gate/Limiter | Monitoreo tiempo real, mezcla y render offline coherentes. |
| 9 | **Mezcla** | `MixerPanel.tsx` (menú `⋮` en Portal flotante) | `signal-live-engine` (buses reales sin doble suma) + `StudioAudioEngine` | Faders, pan, mute (silencia monitor), solo, buses, Master. |
| 10 | **Sincronización A/V** | Reloj de audio maestro (`audibleClock` / muestras) | `avAlign.ts` + `sessionPlayback.ts` + `tempoAnalysis.ts` | Video alineado con compensación de deriva sin alterar reloj de muestreo. |
| 11 | **Exportación** | `ExportModal` | `offlineMixRenderer.ts` + `native-render.mjs` (FFmpeg/NVENC/QSV/CPU) | WAV 16/24/32f, FLAC, MID, MP4/WebM por intervalo o completo. |
| 12 | **Persistencia** | `storage-engine.mjs` (SQLite WAL + `.jmcp`) + `desktopU1.mjs` + `device-config.json` | Esquema retrocompatible + migración no destructiva | Proyectos, pistas, clips, estados VST3, buses, automatización y hardware intactos. |

## 4. Refinamientos de Integración (`3.5.4.2` · `BUG-008`–`BUG-017`)

1. **Propiedad única de ASIO en REC (`BUG-008`):** `POST /api/signal/record/start` detecta la sesión dúplex abierta en `AtlasDeviceManager` y envía `start_record`/`stop_record` por NDJSON sobre el proceso ya activo (`viaDuplex: true`) con conversión única 1-based → 0-based (`hwArmZeroBased`), sin crear otro proceso ni interrumpir el monitoreo.
2. **Ruta ASIO → VST3 FX (`BUG-012`):** cuando una pista de audio tiene inserts VST3 activos (ej. MANTRA), `AsioDuplex` emite paquetes `JMCI` hacia `AtlasDeviceManager` → `signal-live-engine` (cadena ordenada de inserts) → retorno `JMCP` → Master ASIO, mientras el slot nativo seco activa `extFxBypass: true` (cero doble señal dry/wet).
3. **Reloj Hardware `JMCK` y SPSC puro (`BUG-015`):** el callback nativo emite pulsos `JMCK` que gobiernan `signal-live-engine` (`clockSource: 'native-hardware'`), el productor `netThread` nunca llama `read()` sobre el anillo SPSC, y `signal-live-ws.mjs` inhibe el envío redundante de `JMCP` al AudioWorklet mientras ASIO nativo está activo.
4. **Autoridad única de Ganancia Master y 16 slots (`BUG-016`/`BUG-017`):** `signal-live-engine` entrega pre-master unitario (`unityPreMaster: true`) en modo nativo para que `duplex_dsp.h` aplique la ganancia Master una sola vez; `POST /api/audio/device/monitors` sincroniza los 16 slots simultáneos limpiando los inactivos.

