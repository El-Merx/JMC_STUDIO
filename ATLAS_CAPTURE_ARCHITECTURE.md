# JMC STUDIO · ATLAS 3.5.4.3 — ATLAS CAPTURE ARCHITECTURE

## 1. Integridad de captura en `native/signal/main.cpp` (`LiveRecState`)
La captura multipista corre dentro de la misma sesión full-duplex abierta (sin reabrir ASIO ni interrumpir monitoreo) con las siguientes garantías:
- **Anclaje temporal exacto**: en el primer callback de audio con `liveRec.active == true`, se fija atómicamente `firstSamplePos` a partir de `dev->absSamplePos`, y en cada bloque se actualiza `lastSamplePos`.
- **Contabilidad honesta de muestras**:
  - `receivedFrames`: total de frames entregados por el callback de hardware.
  - `capturedFrames`: frames efectivamente escritos en el ring lock-free (`w`).
  - `droppedFrames` / `overrunFrames`: frames perdidos si el ring se satura (`clamped - w`).
  - `gapCount`: cantidad de eventos de discontinuidad/overrun.
- **Preservación de línea de tiempo ante gaps**: si ocurre un overrun (`pendingGapPad > 0`), el hilo escritor rellena el WAV con silencio exacto (`0.0f`) por la misma cantidad de muestras perdidas para no acortar silenciosamente la grabación ni desfasar el resto de la toma, reportando siempre `droppedFrames` y `gapCount` de forma explícita.
- **Drenaje seguro al detener (`stopLiveRec`)**: al limpiar `liveRec.active`, se espera a que termine cualquier callback RT en curso (`liveRec.inCallback`), se drena por completo el `SpscRing` en el hilo escritor y recién entonces se cierran las cabeceras WAV.

## 2. Compromiso no destructivo en `src/App.tsx` (`stopRecordingTake`)
Se eliminó la lógica destructiva anterior que sobrescribía cualquier pista `audioOnly` que coincidiera con `inputRoute.leftChannel === entry.channel`.
- Si `recordingTrackIdRef.current` apunta a una pista destino vacía, la toma se asigna a esa pista.
- Si la pista destino ya contiene audio o se graban múltiples canales/tomas sucesivas, se crea siempre una nueva pista/toma no destructiva (`Toma N · In X`) preservando íntegramente todas las tomas previas.
