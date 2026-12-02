# JMC STUDIO · ATLAS 3.5.4.3 — ATLAS TRANSPORT ARCHITECTURE

## 1. Reloj maestro hardware (64-bit `absSamplePos` + `clockEpoch`)
En lugar de depender de temporizadores JavaScript (`setTimeout`/`hrtime`) o de `AudioContext.currentTime` mientras ASIO está activo, el callback real de hardware publica paquetes binarios **`JMCK` de 32 bytes** sobre el puente loopback local:

```
Offset  Tamaño  Campo
0       u32     Magic = 0x4B434D4A ("JMCK")
4       u32     frames (tamaño efectivo del bloque)
8       u32     extReadable (frames pendientes en extPcmRing)
12      u32     seq (secuencia monotónica)
16      u32     sessionId (identificador único de sesión dúplex)
20      u32     clockEpoch (incrementado en start/reset/resync/buffer-change)
24      u32     absSamplePosLo (bits 0..31 de la posición hardware en muestras)
28      u32     absSamplePosHi (bits 32..63 de la posición hardware en muestras)
```

En `win_audio.cpp` (`AsioDuplex`), `kSupportsTimeInfo` devuelve `1`, `bufferSwitchTimeInfo` actualiza `absSamplePos` consultando `IASIO::getSamplePosition()` con respaldo monotónico y detección de discontinuidades (`clockDiscontinuities`).

## 2. Reproducción mixta sin pérdida de pistas (Sección 26)
Se corrigió el defecto crítico en `src/App.tsx` (`scheduleAllTrackAudio`) donde un `return` prematuro tras `startSignalGraphPlayback(audioOnlySignalTracks, ...)` descartaba todas las pistas convencionales de audio/video sin inserts VST3/DSP.
- Ahora se registra `signalGraphTrackIds` para las pistas procesadas por el grafo SIGNAL/VST3.
- El bucle `sessionPlaybackPlan` programa todas las pistas restantes excluyendo únicamente `excludeTrackId` y `signalGraphTrackIds`, preservando reproducción simultánea de audio grabado + audio con FX + pistas MIDI/VSTi.

## 3. Sincronización de grabación y compensación de latencia
- La compensación de latencia de grabación aplica explícitamente `recordingLatencyCompMs` (calibrada por loopback o ajustada manualmente en el panel de hardware) sobre `trimStartSec` sin mezclar `WebAudio.outputLatency` durante capturas ASIO.
- Cada inicio de grabación registra `sessionId`, `clockEpoch`, `armSamplePos` y `firstSamplePos` real del primer bloque capturado en el callback de audio.
