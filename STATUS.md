# JMC Studio ATLAS 3.5.1 — SIGNAL STABILITY & PERFORMANCE · Estado de Ingeniería (`STATUS.md`)

- **Rama activa**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Versión consolidada**: `3.5.1` — SIGNAL STABILITY & PERFORMANCE (conserva íntegramente la estética Precision Workspace & SIGNAL Console de `3.5.0`, compatibilidad verificada de carga de EZdrummer y candidatos previos `3.2.1`..`3.5.0`).
- **Transparencia de entorno**: toda la compilación Windows x64, despliegue limpio, pruebas automatizadas (`S01–S11`), E2E real sobre Electron instalado y las capturas PNG a `1366×768` se ejecutaron en el runner oficial `windows-latest` de GitHub Actions (no en el computador físico del propietario). La validación física en Windows con Roland SRX Piano 1, EZdrummer, Mantra, interfaz UMC1820, controlador MIDI M-Vave SMK25 y escalado DPI 125%/150% queda marcada como **pendiente de validación física**.

## Correcciones Estructurales Implementadas en `3.5.1` (`S01–S11` + Diagnóstico P0)

1. **`S01` Reloj RT Monotónico + Catch-Up Windows (`server/signal-live-engine.mjs`)**:
   - Reemplazo del `setInterval` truncado a milisegundos enteros (`5.000 ms` vs `5.333 ms` → `+6.7%` overdrive / `-33%` underdrive) por lazo monotónico `hrtime.bigint()` con ventana de catch-up adaptativa (hasta 4 bloques vencidos por despertar del reloj de `15.625 ms` en Windows) y métricas reales (`cadenceRatio`, `skippedTicks`, `p50/p95/p99`, `xruns`).
2. **`S02` Framing Binario `JMCP` + Backpressure WS (`server/signal-live-ws.mjs`, `src/audio/midiLiveService.ts`)**:
   - Encabezado binario `JMCP` de 24 bytes (magic, versión, `seq`, `sampleRate`, `frames`, `channels`) sobre WebSocket con control de `bufferedAmount` y contadores honestos `wsDroppedFrames` / `seqGaps`.
3. **`S03` AudioWorklet con Preroll y Crossfade (`src/audio/live-vst-output-worklet.js`, `src/audio/midiLiveService.ts`)**:
   - Ring buffer preasignado en `'jmc-live-vst-output'` con preroll objetivo `max(1024, blockSize * 3)` (~`21.3 ms` @ 48 kHz), crossfade lineal en underrun/overflow, telemetría de cola en tiempo real (`workletQueueMs`, `underruns`, `overruns`) y sin `Date.now()` ni allocations por bloque.
4. **`S04` Aislamiento de Rutas Paralelas y Limiter Transparente (`server/signal-live-engine.mjs`, `src/utils/audioMath.ts`)**:
   - Despacho paralelo con `Promise.allSettled`, protección contra `NaN`/`Infinity`, soft-clipper transparente previo a saturación y reporte explícito de `clippedSamplesBeforeLimit`.
5. **`S05` Negociación Real de Buses VST3 (`native/vst3/host/host_core.h`)**:
   - Consulta de buses de entrada/salida de audio y eventos (`IComponent::getBusCount`/`getBusInfo`/`activateBus`), arreglos de canales reales sin asumirse 1:1 fijo, y soporte limpio para instrumentos VSTi de 0 entradas / 2 salidas y FX estéreo.
6. **`S06` Aislamiento de Controlador + `ProcessContext` Real (`native/vst3/host/host_core.h`, `native/vst3/host/main.cpp`)**:
   - Separación del hilo de audio respecto al controlador/UI y relleno real de `ProcessContext` (estado `kPlaying`, `sampleRate`, `projectTimeSamples`, `tempo`, compás).
7. **`S07` Arranque Seguro de Librerías Pesadas y Protocolo Binario (`server/vst-host.mjs`, `native/vst3/host/main.cpp`)**:
   - Timeout de arranque separado (`25 s` por defecto para librerías pesadas como EZdrummer manteniendo compatibilidad intacta), drenaje continuo de `stderr` y centinela binario de error `0xFFFFFFFF` para evitar desincronización de stream.
8. **`S08` Escritor Incremental de WAV Seco (`server/signal-live-engine.mjs`)**:
   - Escritura `O(blockSize)` en disco (`createIncrementalDryWavWriter` con offset explícito `writePos = 44`) y actualización del encabezado RIFF al cierre sin concatenar buffers gigantes en RAM.
9. **`S09` MIDI Nativo de Primera Clase sin Conversión Obligatoria a WAV (`src/App.tsx`, `src/components/TrackTimeline.tsx`, `src/components/MidiPianoRollModal.tsx`, `src/audio/StudioAudioEngine.ts`)**:
   - Play habilitado con 0 tomas/0 WAVs cuando existen clips MIDI; clips MIDI visibles en Edición con barras mini piano-roll y acceso directo al editor (nunca `"Sin toma"`); congelado/bounce reversible a WAV y exportación WAV operativa; corrección de cierre obsoleto React (`clipRef`) en `MidiPianoRollModal` al encadenar ediciones rápidas.
10. **`S10` Monitoreo Vocal Continuo y Latencia Honesta Separada (`src/audio/midiLiveService.ts`, `src/audio/StudioAudioEngine.ts`, `src/components/AtlasStatusBar.tsx`)**:
    - Monitoreo vocal `ON` (continuo incluso con transporte detenido), `AUTO` y `OFF` (silencio real), ruteo a través de cadena FX/VST3 → Master → auriculares sin doble monitoreo, captura seca pre-FX preservada, y barra de estado con desglose transparente (`AudioContext base+salida` + `cola` del worklet).
11. **`S11` Inspector Oculto por Defecto + Exportación Técnica Sanitizada (`P0`) (`src/utils/workspaceLayout.ts`, `src/App.tsx`, `src/components/MixerPanel.tsx`, `src/components/SystemWorkspace.tsx`)**:
    - Inspector y dock derecho ocultos por defecto al arrancar, cambiar de módulo o cargar proyecto; nunca se auto-abren al seleccionar pista, insertar plugin o importar MIDI.
    - Exportación de diagnóstico técnico sanitizado (TXT + JSON) en `Sistema` (`SystemWorkspace.tsx`) sin rutas/secretos sensibles.

## Evidencia Verificada de CI Windows x64 (`ATLAS 3.5.1`)
- **Commit compilado**: `3acc988616e094c932aa1d9adca9b814c32d7594` (`3acc988`)
- **Run verde Windows x64**: [`46568896720`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46568896720) (`15m14s`, **100 % verde — 16/16 pasos**)
- **Métricas cuantitativas reales**:
  - Benchmark local 1.0 s (`PolySynth` 3 voces @ 48 kHz / 256 fr): `187` bloques entregados vs `187.9` esperados (`cadenceRatio = 0.9954`), `p50 = 0.471 ms`, `p95 = 2.800 ms`, `p99 = 3.393 ms` (< `5.333 ms` presupuesto), `xruns: 0`, `droppedBlocks: 0`, `skippedTicks: 0`, `overruns: 0`, `underruns: 0`, `wsDroppedFrames: 0`, `seqGaps: 0`, `clippedSamplesBeforeLimit: 0`.
  - E2E real sobre Electron Windows x64 (`12/12 OK` a `1366×768` + inspección visual directa de las 4 capturas PNG): `engineRunning: true`, `outputSinksConnected: 1`, `blocksRendered: 161`, `masterPeak: 0.125`, `blockPeriodMs: 5.333`, `skippedTicks: 0`, `wsDroppedFrames: 0`; editor VST3 nativo Win32 `hwnd: 0xa005e` (`420×180`, cierre limpio); `S09` Play habilitado con 0 WAVs y clip MIDI visible en Edición; `S11` inspector cerrado en Grabación y Mezcla (`recordInspectorAttr: "false"`).
- **Artefacto instalador privado**: `atlas-3.5.1-candidate-setup-46568896720` (ID `15449424989`, `684,079,609` bytes / `652.4 MiB`)
  - **SHA-256 de `JMC_Studio_ATLAS_3.5.1_Setup.exe` (binario extraído)**: `516D9D37479A61BA216BFA2E0986730CC59061E06FF4057AB18694D55FC117FB`
  - **SHA-256 del archivo ZIP contenedor del artefacto**: `4cf6c6f7656133cc2c7ab58c7f6969c7f97cb3a323160287e62793bc3e0dc6d8`
- **Artefacto de evidencias CI**: `atlas-3.5.1-ci-evidence-46568896720` (ID `15450640924`, `11,351,524` bytes / `10.8 MiB`, ZIP SHA-256 `4743c373c58ebbd87f1a87074b59456794ac56078fe5b7feb39bd3bb5b880155`)

## Dictamen de Estado
- **GO PARA VALIDACIÓN PRIVADA** (instalación convencional y pruebas físicas del propietario en Windows con Roland SRX Piano 1, EZdrummer, Mantra, UMC1820, M-Vave SMK25, importación MIDI nativa y monitoreo vocal).
- **NO-GO PARA PRODUCCIÓN** hasta completar validación física en equipo Windows del propietario y firma Authenticode.
