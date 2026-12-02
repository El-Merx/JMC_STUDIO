# JMC STUDIO · ATLAS 3.5.4.3 — ATLAS ROUTING ARCHITECTURE (BUG-018 & SECCIÓN 30)

## 1. Diagnóstico raíz de BUG-018 (fuga de Entrada 2 al seleccionar Entrada 1)
Antes de 3.5.4.3 existían 3 fuentes contradictorias de enrutamiento físico:
1. `desktopU1.mjs` (`InputRoute`) guardaba `{ device, left: 0, right: 0 }` en `localStorage` (`slot-<id>`) sin notificar a `App.tsx`.
2. `App.tsx` (`resolveTrackInputChannels`) ignoraba `readRoute(t.id)` y caía a `hardware.settings.channelMode` (`stereo` / `mono_sum`).
3. `handleRecordToggle` (rama nativa) ignoraba tanto `readRoute(targetId)` como `track.inputRoute` y armaba `[1, 2]` por defecto.
4. `native/signal/duplex_dsp.h` hacía clamping silencioso (`min(nIn-1, ch)`) si un canal estaba fuera de rango.

## 2. Fuente única de verdad (Single Source of Truth)
Tanto el monitoreo nativo (`resolveTrackInputChannels`) como la grabación nativa (`handleRecordToggle`) resuelven los canales físicos en el mismo orden estricto:
1. **Prioridad 1**: `readRoute(track.id)` (`desktopU1.mjs`, 0-based). Al guardar un cambio, `saveRoute()` despacha el evento `jmc:input-route-changed` que dispara inmediatamente la resincronización en `App.tsx`.
2. **Prioridad 2**: `track.inputRoute` (1-based `leftChannel` / `rightChannel`).
3. **Prioridad 3**: `hardware.settings.channelMode` (monitoreo) o `nativeArmedChannels` / `[1]` mono estricto (grabación). Nunca se suma `In 1 + In 2` ni se arma `[1, 2]` salvo selección explícita del usuario.

## 3. Aislamiento físico garantizado en C++ (`duplex_dsp.h` y `main.cpp`)
- En modo mono (`!stereo && !monoSum`), el motor lee **únicamente** `row[rawL]` y jamás toca `rawR`.
- Si `rawL` (o `rawR` en estéreo/monoSum) está fuera de `[0, nIn)`, el canal se marca `invalidChannel = true` y emite **silencio exacto `0.0`** sin clamping.
- Verificado por DFT Goertzel en `tests/audio-arch-3543-certification.test.mjs` (440 Hz en Ch 0, 880 Hz en Ch 1, 660 Hz en Ch 2, impulso en Ch 3): rechazo > 60 dB (fuga digital = `0.0`).

## 4. Taps multicanal independientes para FX VST3 (Sección 30)
- `native/signal/main.cpp` reemplaza el único `tapEnabled` por un arreglo `tapSlots[8]` (`kMaxInputTaps = 8`), cada uno con su propio `SpscRing` lock-free y comando NDJSON `set_input_taps`.
- `server/atlas-device-manager.mjs` despacha `JMCI` por `trackId` con control concurrente independiente (`micTapInFlightTracks`), evitando que la pista 1 bloquee a la pista 2.
- `App.tsx` envía todas las pistas monitoreadas con VST3 FX mediante `syncNativeInputTaps(activeFxTaps)` y sólo activa `extFxBypass` en pistas efectivamente conectadas a un tap activo.
