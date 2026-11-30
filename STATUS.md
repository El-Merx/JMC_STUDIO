# JMC Studio ATLAS 3.2.1 — Estado de Ingeniería y Continuidad (`STATUS.md`)

- **Rama activa**: `engineering/atlas-native-complete` (protegiendo `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d` y `audit/3.1.0`=`e50e256d`).
- **Versión consolidada**: `3.2.1` (candidato de ingeniería precompilado Windows x64; el candidato previo `3.2.0` y su evidencia `46421440716` se conservan íntegros).
- **Trazabilidad detallada**: ver [INTEGRATION_TRACEABILITY.md](./INTEGRATION_TRACEABILITY.md) y [HANDOFF.md](./HANDOFF.md).
- **Dictámenes**:
  - **Validación privada (instalación controlada con respaldo previo)**: pendiente de confirmación verde del run CI Windows `3.2.1` (incluyendo Electron UI E2E instalado).
  - **Producción**: **NO-GO (Hardware Físico Pendiente)** — requiere validación física real del propietario en HP Pavilion Gaming 15 (GTX 1050 3 GB + Behringer UMC1820 + plugins VST3 de terceros + firma Authenticode).

## 1. Cierre de Hallazgos A01–A08 en ATLAS 3.2.1

- **A01 (CRÍTICA)**: `renderMixOfflineAsync` + `vstGraphBridge.ts` + `StudioAudioEngine.ts` ejecutan cadenas reales VST3 en pistas, buses y Master durante Play y Export con PDC exacto (0 PDC fantasma en ruta sync, sin doble compensación).
- **A02 (CRÍTICA)**: Pistas MIDI con VSTi (sin cámara y sin WAV) sintetizan notas reales del proyecto (incluyendo Sustain CC64) en Play y Export; `SignalHostPanel.tsx` usa las notas reales del clip.
- **A03 (CRÍTICA)**: `NativeSignalDevicesPanel.tsx` + `HardwareModal.tsx` + botón principal REC/STOP en `App.tsx` ejecutan captura nativa WASAPI/ASIO/Multicanal con cuenta 3-2-1, cancelación segura y vinculación de canales WAV a pistas independientes sin fallback silencioso.
- **A04 (CRÍTICA)**: `StudioAudioEngine.ts` conserva `lastMasterSettings`, enruta Play y Export por el mismo grafo con Buses, Aux pre/post, Sidechain, EQ legacy, Master DSP/VST, automatización y avisos explícitos de ruteo; `SignalFxRackPanel.tsx` gestiona Buses, Aux, Sidechain y Master DSP.
- **A05 (ALTA)**: `projectStorage.ts` sincroniza con SQLite WAL de forma explícita (sin `catch(() => {})`), reconcilia proyectos SQLite en lista/carga y `ProjectsModal.tsx` añade estado honesto SQLite + exportar/importar `.jmcp`.
- **A06 (ALTA)**: `offlineMixRenderer.ts` y `StudioAudioEngine.ts` usan lectores `readBlock` O(blockSize) respetando `ClipRegion` (trim/split/move/fades/gain) y streaming `onOutputBlock` + `skipOutputBuffer`.
- **A07 (ALTA)**: `SmartEnginePanel.tsx` + `ReferencePanel.tsx` + `App.tsx` insertan pistas MIDI editables, pistas limpias Wiener no destructivas A/B y marcadores de estructura directamente en la sesión activa.
- **A08 (ALTA)**: `tests/atlas-321-acceptance.test.mjs` (verificación por muestras de A01/A02/A04/A06) y `tests/electron-ui-e2e.mjs` (automatización real de `electron.exe` instalado vía CDP nativo con captura PNG y reporte JSON en CI Windows).

## 2. Pendiente de Validación Física en Hardware del Propietario (NO-GO Producción)

1. Benchmark físico NVIDIA GTX 1050 3 GB (Pascal) 1080p30/60 y 4K compatible (QSV/NVENC/CPU, 3 repeticiones).
2. Captura multicanal física Behringer UMC1820 (ASIO x64 / WASAPI Exclusive) sin xruns.
3. GUI Win32 (`IPlugView`) de plugins VST3 comerciales externos en escritorio Windows interactivo.
4. Migración sobre perfil físico real de usuario `3.0.1` y firma Authenticode EV/OV.
