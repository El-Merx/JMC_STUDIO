# JMC Studio ATLAS 3.2.4 — WORKSPACE PRO + MIDI NATIVO · Estado de Ingeniería (`STATUS.md`)

- **Rama activa**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Versión consolidada**: `3.2.4` — WORKSPACE PRO + MIDI NATIVO (candidatos previos `3.2.1` run `46434526998`, `3.2.2` run `46447032508` y `3.2.3` run `46473865344` conservados íntegros).
- **Trazabilidad completa**: ver [INTEGRATION_TRACEABILITY.md](./INTEGRATION_TRACEABILITY.md) y [HANDOFF.md](./HANDOFF.md).
- **Nota de transparencia sobre video de diagnóstico**: el archivo `VID_20261130_131430_0_COMPRESSED.mp4` no estuvo adjunto en esta sesión; las mejoras se implementaron directamente a partir de los hallazgos documentados `V01..V07` y `D01..D05` de la directiva maestra `3.2.4`.

## Implementado y Verificado en ATLAS 3.2.4 (sobre base 3.2.3)
- **D01 (Permiso WebMIDI en Electron 35 / Chromium M124+)**:
  - `JMC_Studio_ATLAS/desktop/main.cjs`: habilitado permiso WebMIDI restringido estrictamente al origen loopback local `http://localhost:<puerto>`, contemplando `webContents === null` en `setPermissionCheckHandler` y el cambio `BlockMidiByDefault` de Chromium M124+ mientras el renderer solicita exclusivamente `navigator.requestMIDIAccess({ sysex: false })` (`sysexEnabled === false` verificado en Electron real) y manteniendo intactos `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false` y `webSecurity: true`.
- **MIDI-01..MIDI-08 (Sistema MIDI Nativo Editable Multipista + Piano Roll + Secuenciador Realtime VSTi)**:
  - `JMC_Studio_ATLAS/src/utils/midiNative.ts`: parser y exportador SMF Type 0/1 nativo (reutilizando `@tonejs/midi`, cero dependencias nuevas, sin Python ni FluidSynth ni conversión obligatoria a WAV). Conserva PPQ, mapa de tempo variable, compases variables (`3/4 -> 4/4`), pistas/canales independientes, detección de percusión en canal 10, sugerencia de familia GM, notas, velocidad, CC1/2/7/10/11/64 y Pitch Bend 14-bit.
  - `JMC_Studio_ATLAS/src/components/ReferencePanel.tsx` + `src/App.tsx`: al importar `.mid/.midi` abre por defecto el diálogo **Importar MIDI Nativo Editable (sin WAV)** con selección de pistas, asignación de VSTi por pista y adopción de mapa de tempo/compás; conserva la síntesis WAV (FluidSynth) únicamente como opción secundaria explícita.
  - `JMC_Studio_ATLAS/src/utils/backingTracks.ts`: `sessionChannels` y `migrateBacking` ahora conservan pistas MIDI/VSTi nativas sin `blob` WAV en Mezcla, Edición, Exportación y sesiones guardadas.
  - `JMC_Studio_ATLAS/src/components/MidiPianoRollModal.tsx`: editor Piano Roll interactivo directo sobre `track.midiClip` (añadir/editar/mover/redimensionar/borrar notas, velocidad, cuantización `1/4..1/16` con deshacer/rehacer, carriles `Velocity`/`CC11`/`CC64`/`Pitch Bend`, botón **Abrir GUI VSTi** y **Exportar .mid**).
  - `JMC_Studio_ATLAS/server/signal-live-engine.mjs` + `server/signal-live-api.mjs`: secuenciador de clips MIDI por bloque en tiempo real (`setMidiClipPlayback`, `seekMidiClipPlayback`, `stopMidiClipPlayback`, `advanceMidiPlaybackBlock`) con `sampleOffset`, *chase* de CC64/CC11/PitchBend en `seek`/`loop`, actualización de parámetros VSTi en vivo y Stop/Panic con `0` notas colgadas.
  - `JMC_Studio_ATLAS/src/components/ExportModal.tsx`: botón directo **Exportar MIDI (.mid)** cuando existen pistas MIDI en la sesión.
- **W01..W13 / V01..V07 (Workspace Pro UI/UX)**:
  - `src/components/MixerPanel.tsx` + `src/components/ChannelInsertRack.tsx`: geometría compacta de canales para evitar vacíos verticales y mantener visibles faders/VU en `1366x768`/`1440x900`, contenedor scrollable de insertos (`max-h-[108px]`), distinción visual entre instrumentos VSTi (`🎹`) y efectos FX, bloqueo de inserción de VSTi en bus Master, auto-colapso responsivo de navegador/inspector en pantallas `< 1400px` y acceso directo `🎹 Piano Roll` por pista MIDI.
  - `src/components/HardwareModal.tsx` + `src/components/StudioGuideModal.tsx`: Centro de Configuración por pestañas (`Audio y Cámaras`, `MIDI LIVE`, `Almacenamiento`, `Guía / Ayuda`) con cabecera/pie fijos y guía rápida integrada en español (`W11`).
  - `src/components/ExportPreview.tsx`: aclarada la etiqueta `V05` (`Vista previa visual · Audio completo en entrega final`).
- **Preservado íntegro de 3.2.3**: `FIX-09` (editor nativo Win32 `IPlugView` con `HWND` real + `IMessage`/`IAttributeList`), `FIX-10` (instalador multiunidad `D:\`), `LIVE-01..LIVE-08`, SQLite WAL y SBOM CycloneDX 1.5 (`161` componentes).

## Evidencia Verificada de CI Windows x64 (`ATLAS 3.2.4`)
- **Commit compilado**: `8e4de654d9772141f8d5b82fb88a609d5c623bcf` (`8e4de65`)
- **Run verde Windows x64**: [`46499511640`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46499511640) (`16m20s`, 100% verde)
- **Pruebas**: Todas las suites Node (incluyendo `tests/midi-native-324.test.mjs`, `FIX-09`, `LIVE-01..05`, `IMidiMapping`), Go (`3/3` setup + core doble build), C++17 (`SIGNAL HOST` + `SIGNAL CORE`), Python MIDI, 2 builds Vite idénticos, `smoke-deploy.ps1` (incluyendo migración `3.0.1 -> 3.2.4`, rollback y `D:\JMC Studio ATLAS`) y **E2E real sobre Electron instalado `9/9 OK`** (`webmidi_permission_d01` `ok: true, sysexEnabled: false`, Centro de Configuración con pestañas, `MidiPianoRollModal`, consola unificada, `HWND` real `0x70200` `420x180`, `electron-ui-e2e.png` `102K`, guardado SQLite WAL).
- **Artefacto instalador privado**: `atlas-3.2.4-candidate-setup-46499511640` (ID `15417518284`, `684,029,004` bytes / `652.34 MB`)
  - **SHA-256 del archivo ZIP del artefacto**: `59e00ab909ae52b46d7b9d76ddcfc58362ba9b0624d13af1a2ce845c917a51ee`
  - **SHA-256 del binario `JMC_Studio_ATLAS_3.2.4_Setup.exe` (extraído)**: `F70C419E17CFA3EC7DC47D2EB8B2DB8AE73E2F07679B017EC566FAFC04D68749`
- **Artefacto de evidencias CI**: `atlas-3.2.4-ci-evidence-46499511640` (ID `15417663277`, `10,099,134` bytes, ZIP SHA-256 `42f8d5d17b570411b791deee5ebdb4a34980f86184bb34f9f2804dcb1b1b44a1`)

## Dictamen de Estado
- **GO PARA VALIDACIÓN PRIVADA** (instalación local de pruebas físicas del propietario con interfaz de audio, controladores MIDI reales, archivos `.mid` multipista y plugins comerciales VST3/VSTi).
- **NO-GO PARA PRODUCCIÓN** hasta completar pruebas físicas reales del propietario y firma Authenticode.
