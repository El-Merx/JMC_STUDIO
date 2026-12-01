# JMC Studio ATLAS 3.5.4 — UNIFIED WORKFLOW & AUDIO INTEGRITY · Estado (`STATUS.md`)

- **Rama activa**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Respaldo previo**: tag local `backup/pre-354-unified-workflow` (`d8e7a5f`, candidato `3.5.3` Run `46674122327` preservado).
- **Transparencia de entorno**: toda la compilación Windows x64, pruebas (`U01–U10` + `F01–F05` + `S01–S11`), despliegue limpio con migración/rollback y E2E real sobre Electron instalado (`1366×768` y `1024×600`) se ejecutaron en el runner oficial `windows-latest` de GitHub Actions. La validación física en el equipo Windows del propietario con Behringer UMC1820 ASIO, micrófono físico en entradas 1/2, *Historia Negra* MIDI original, Roland SRX Piano 1, EZdrummer, EZbass, vientos comerciales, M-Vave SMK25 y DPI físico 125%/150% permanece marcada como **pendiente de validación física**.

## Paquetes Implementados en `3.5.4` (`U01–U10`)

1. **`U01` MIDI / VSTi Multipista (`host_core.h`, `main.cpp`, `vst-host.mjs`, `signal-live-engine.mjs`, `signal-live-api.mjs`, `midiLiveService.ts`, `MixerPanel.tsx`, `TrackTimeline.tsx`)**:
   - Bloqueo asíncrono por pista (`routeLocks`) en `configureMidiRoute` para evitar instancias VSTi duplicadas/competitivas.
   - Inicio atómico multipista `/api/live/midi/playback/start-all` (cero desfase HTTP entre pista 1 y pistas 2..N).
   - `ProcessContext` con `projectTimeMusic` y `barPositionMusic` (`kProjectTimeMusicValid | kBarPositionValid`) y salvaguarda `velocity == 0 -> Note Off` en `host_core.h`; preservación del canal MIDI en render offline (`main.cpp`).
   - Control explícito de buses de salida (`outputBusMask_`, por defecto Bus 0 principal para evitar doble suma de auxiliares), remapeo opcional de canal de salida (`0 = Orig SMF`, `1..16`), mapa de batería no destructivo (`Original / GM / EZdrummer`) y liberación limpia de notas superpuestas de igual pitch.
2. **`U02` Dispositivo ASIO y Monitoreo de Baja Latencia (`SystemWorkspace.tsx`, `NativeSignalDevicesPanel.tsx`, `midiLiveService.ts`, `studio.ts`)**:
   - Selector de buffer `64..1024` frames, **Modo Baja Latencia** reversible en monitoreo (`/api/live/monitor/global`), conmutador de **Monitoreo directo por hardware** con advertencia explícita de eco/doble monitoreo y panel de telemetría real distinguiendo buffer estimado frente a medición física round-trip.
3. **`U03` Monitoreo Mono Centrado (`StudioAudioEngine.ts`, `midiLiveService.ts`, `SystemWorkspace.tsx`, `App.tsx`)**:
   - `StereoPannerNode` centrado (`inputMonitorPanner`) en la ruta directa de monitoreo vocal respetando el pan de pista `[-1, 1]`.
   - Corrección del bug `track.mix.pan / 100` en monitoreo vocal VST3 (`midiLiveService.ts`).
   - Selector explícito de modo de entrada (`Mono Entrada 1`, `Mono Entrada 2`, `Mono Suma 1+2`, `Estéreo Par 1/2`) en `Sistema > Audio`.
4. **`U04` Grabación Audiovisual con Audio Interno VSTi (`midiLiveService.ts`, `signal-live-engine.mjs`, `App.tsx`)**:
   - Selector `Fuente de audio` en `Grabación` agrupado en *Entradas físicas*, *Instrumentos VSTi / Pistas internas (Digital · Sin clic)* y *Mezcla Master VSTi*.
   - Captura digital directa desde el motor interno (`getInternalVstiCaptureStream` + `registerTrackAudioTap`), sin loopback de Windows ni sangrado de clic, con aviso explícito si la fuente desaparece (sin fallback silencioso a micrófono).
5. **`U05` Ciclo de Vida de Pistas (`MixerPanel.tsx`, `TrackTimeline.tsx`, `App.tsx`, `signal-live-engine.mjs`, `signal-live-api.mjs`)**:
   - Menú contextual (`⋮` y clic derecho) en cada canal no-Master: Renombrar, Color, Quitar instrumento VSTi (conservando pista/MIDI), Duplicar y Eliminar pista (con confirmación informada cuando hay contenido, conservando archivos fuente en disco y liberando el worker VSTi vía `/api/live/midi/route/delete`).
6. **`U06` VST3 / VSTi desde Estudio > Audio (`TrackTimeline.tsx`, `App.tsx`)**:
   - Inspector contextual plegable inline (`🎛 VSTi / FX`) dentro del Timeline para asignar/reemplazar/quitar VSTi, abrir su UI nativa, configurar canal MIDI/mapa, monitoreo, volumen, pan y Piano Roll sobre la misma instancia autoritativa de Mezcla.
7. **`U07` JMC Browser Universal y Drag & Drop (`AtlasBrowserDock.tsx`, `workspaceLayout.ts`, `MixerPanel.tsx`, `TrackTimeline.tsx`, `App.tsx`)**:
   - Accesible desde **Mezcla, Estudio y Grabación** (`allowBrowser: true` en `mix`, cerrado por defecto).
   - Arrastrar y soltar (`application/x-jmc-plugin`) de VSTi, VST3 FX y DSP nativo sobre canales, filas de Estudio o área vacía (creando pista VSTi nueva), con confirmación antes de reemplazar un VSTi existente y bloqueo durante grabación activa.
8. **`U08` Buses de Grupo y Enrutamiento Real (`signal-live-engine.mjs`, `signal-live-api.mjs`, `midiLiveService.ts`, `MixerPanel.tsx`)**:
   - Modal interactivo **Nuevo / Editar Bus de Grupo** con nombre, color y selector múltiple de pistas.
   - Suma real por bus en `renderRealtimeMasterBlock` sin envío paralelo accidental a Master (mute/solo/pan/gain/metering verificados) y eliminación segura de bus reasignando pistas a Master sin borrar clips ni plugins.
9. **`U09` Instalador Gráfico Comercial Windows (`constructor_setup/main.go`, `proc_windows.go`, `proc_other.go`, `Instalar_ATLAS.ps1`, `.github/workflows/windows-build.yml`)**:
   - Compilado con `-H=windowsgui` + `-WindowStyle Hidden` + `CREATE_NO_WINDOW` (`0x08000000`) y diálogo nativo `MessageBoxW` en error interactivo (cero ventana PowerShell/CMD visible al instalar).
   - Asistente WinForms estilizado con paleta Flagship Glass Obsidian Dark; actualización sobre `3.5.3` y rollback preservados. Sin firma Authenticode (documentado explícitamente).
10. **`U10` Splash, Versión y Tema (`version.json`, `desktop/main.cjs`, `desktop/startup.html`, `server/studio.mjs`, `App.tsx`)**:
    - Fuente única `version.json` (`3.5.4`), persistencia de tema en `ui-prefs.json` vía `/api/system/preferences` y lectura previa en `desktop/main.cjs` para renderizar el splash en el tema activo (`Obsidian Mint`, `AI Violet`, `Studio Gold`, etc.) desde el primer fotograma sin destello morado ni textos obsoletos `3.1.0`.

## Evidencia Verificada de CI Windows x64 (`ATLAS 3.5.4`)
- **Commit compilado**: `310114ac1540aab7f7b26943f6081da66e9e4941` (`310114a`)
- **Run verde Windows x64**: [`46696494937`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46696494937) (**100 % verde — 17/17 pasos**)
- **Pruebas automatizadas**: `unified-workflow-354.test.mjs` + `field-fixes-353.test.mjs` + `signal-stability-351.test.mjs` + `workspace-layout-340.test.mjs` + Go Setup (`3/3`) + Python MIDI + Deployment smoke (`3.0.1 -> 3.5.4` migración/rollback/FIX-10) + **Real Electron UI E2E** con capturas auténticas de `3.5.4` (`e2e-354-bus-modal.png`, `e2e-354-mixer-browser-bus.png`, `e2e-354-track-menu.png`, `e2e-354-studio-inspector.png`, `e2e-354-record-source.png`, `e2e-354-system-audio.png`).
- **Artefacto instalador privado**: `atlas-3.5.4-candidate-setup-46696494937` (ID `15515435482`, `684,067,900` bytes / `652.4 MiB`)
  - **SHA-256 de `JMC_Studio_ATLAS_3.5.4_Setup.exe` (binario extraído)**: `7024AFCD872520F31990752AF713ABCC3DEBC5613F660DED692EB24B185C09AD`
  - **SHA-256 del archivo ZIP contenedor del artefacto**: `ced0ae59222257382636b642690640e4be33445a381452c9d446b670fa2fbf4e`
- **Artefacto de evidencias CI**: `atlas-3.5.4-ci-evidence-46696494937` (ID `15515545222`, `13,014,438` bytes / `12.4 MiB`, ZIP SHA-256 `083f65f4767ebd369a771d4d0afaa6f92125130f012b7b71658b09f2509da366`)

## Dictamen de Estado
- **GO PARA VALIDACIÓN PRIVADA** (actualización convencional `JMC_Studio_ATLAS_3.5.4_Setup.exe` con migración y rollback conservados).
- **NO-GO PARA PRODUCCIÓN** hasta completar validación física en el equipo Windows del propietario (Behringer UMC1820 ASIO, entradas mono 1/2, *Historia Negra* MIDI original, Roland SRX Piano 1, EZdrummer, EZbass, vientos comerciales, M-Vave SMK25, DPI 125%/150%) y firma Authenticode.
