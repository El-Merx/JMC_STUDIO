# JMC Studio ATLAS 3.5.3 — FIELD FIXES / MIDI & METRIC INTEGRITY · Estado (`STATUS.md`)

- **Rama activa**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Respaldo previo**: tag local `backup/pre-353-field-fixes` (`7346bf0`, candidato `3.5.2` Run `46594180197` preservado).
- **Transparencia de entorno**: toda la compilación Windows x64, pruebas (`F01–F05` + `S01–S11`), despliegue limpio con migración/rollback y E2E real sobre Electron instalado (`1366×768` y `1024×600`) se ejecutaron en el runner oficial `windows-latest` de GitHub Actions. La validación física en el equipo Windows del propietario con el MIDI original de *Historia Negra*, Roland SRX Piano 1, EZdrummer, bajo comercial, UMC1820, M-Vave SMK25 y DPI físico 125%/150% permanece marcada como **pendiente de validación física**.

## Correcciones de Campo Implementadas en `3.5.3` (`F01–F05`)

1. **`F01` Navegación Superior Responsiva sin Recorte (`TopTransportBar.tsx`, `atlas-flagship.css`)**:
   - Barra adaptativa de 2 zonas por debajo de `1560 px` (1 fila unificada en `1920×1080` y superiores): Fila 1 con marca + los **7 accesos completos** (`Inicio`, `Grabar`, `Mezcla`, `Estudio`, `Smart`, `Exportar`, `Sistema`) con `overflow: visible` y `navOverflowPx: 0` + acciones derechas; Fila 2 con transporte OLED centrado y botón `AUTO/MANUAL` siempre visible. Verificado geométricamente sin clipping en `1366×768` y `1024×600`.
2. **`F02` Metrónomo Inteligente, Tempo Automático y Compases Variables (`App.tsx`, `TopTransportBar.tsx`, `tempoAnalysis.ts`, `StudioAudioEngine.ts`)**:
   - Botón `AUTO / MANUAL` (`data-testid="metronome-auto-toggle"`) siempre visible junto al BPM y compás con fuente activa (`autoSourceLabel`).
   - Corregido `syncMetronomeToGuide` para aceptar pistas MIDI nativas con `referenceInfo.grid` aunque `videoUrl`/`audioBuffer` sean `null` (0 WAVs) o la guía esté silenciada; activación automática de `followReferenceTempo: true` al importar MIDI con `adoptTempo`.
   - Emparejamiento seguro `buildPairedMetricGrid` + `planMetricMetronomeEvents` en `tempoAnalysis.ts` y `StudioAudioEngine.ts`: acentos exactos `[0, 3, 7, 11]` en `3/4 → 4/4` (patrón *Historia Negra*), `4/4 → 2/4 → 4/4`, `6/8` compuesto (`1320/990/880 Hz`), cambios simultáneos de tempo+compás, `seek` sin falsos acentos y desplazamiento de guía.
3. **`F03` Reproducción Multipista MIDI con VSTi Reales (`server/signal-live-engine.mjs`, `native/vst3/host/host_core.h`, `src/audio/midiLiveService.ts`)**:
   - Empaquetado real del canal MIDI (`0..15`, incluido canal 10 / índice 9 de percusión) en `((ch & 0x0f) << 8) | (pitch & 0x7f)` hacia `host_core.h` + `noteId = (ch << 8) | notePitch`.
   - Suma de **todos los buses de salida activos** (`b = 0..N-1`) en `host_core.h` para VSTi multisalida (como baterías EZdrummer o bajos multisalida) que envían audio en buses `1+`.
   - Sincronización previa garantizada (`await syncTrackToEngine`) en `startRealtimeMidiPlayback` para eliminar condiciones de carrera al pulsar Play con múltiples VSTi + corrección de rango de paneo `[-1, 1]`.
4. **`F04` Apertura Automática de Interfaz Nativa de Plugin (`MixerPanel.tsx`, `SystemWorkspace.tsx`)**:
   - Preferencia global `'Abrir interfaz del plugin al insertarlo'` (`jmc.atlas.autoOpenPluginGui`, activa por defecto) en `Sistema → Plugins VST3 / VSTi`.
   - Al insertar manualmente un VST3/VSTi en consola, abre su GUI nativa tras montar la instancia sin duplicar instancia, sin eliminar el inserto si el plugin carece de GUI y sin abrir el Inspector (`S11` intacto). Nunca se abre al escanear ni al cargar proyectos.
5. **`F05` Note Off, Colas Naturales y Monitoreo Continuo (`server/signal-live-engine.mjs`, `native/vst3/host/host_core.h`)**:
   - Seguimiento de cola natural (`tailActive` + `tailSilentBlocks` respetando `tailSamples` reportado por el VST3 y energía real `> 1e-5`): al soltar tecla (`Note Off` o `Note On` con velocidad 0) el motor continúa procesando la cola de release/reverb hasta silencio real en lugar de cortar en seco.
   - Preservación de `CC64` sustain sin enviar `All Notes Off` en liberaciones normales.

## Evidencia Verificada de CI Windows x64 (`ATLAS 3.5.3`)
- **Commit compilado**: `0676d4cd6810e1f131bab924dd9b64ffddbf11c0` (`0676d4c`)
- **Run verde Windows x64**: [`46674122327`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46674122327) (**100 % verde — 16/16 pasos**)
- **Pruebas automatizadas**: `field-fixes-353.test.mjs` (**3/3 PASS** contra C++17 `jmc-vst3-host` + `JMC_Reference_PolySynth.vst3`) + `S01–S11` + `12/12` E2E real sobre Electron Windows x64 (`navOverflowPx: 0`, `clippedButtons: []`, `autoToggleVisible: true` en `1366×768` y `1024×600`).
- **Artefacto instalador privado**: `atlas-3.5.3-candidate-setup-46674122327` (ID `15501534777`, `684,087,883` bytes / `652.4 MiB`)
  - **SHA-256 de `JMC_Studio_ATLAS_3.5.3_Setup.exe` (binario extraído)**: `9CE3C4F6BD428C301A18626F7DD565D46C90EFDB3F2986F6601883E475F2C7A6`
  - **SHA-256 del archivo ZIP contenedor del artefacto**: `07a6d629f74e79414e76bae599afd760ae673d8d2e399d9b3e0e0f70477d8ea6`
- **Artefacto de evidencias CI**: `atlas-3.5.3-ci-evidence-46674122327` (ID `15501589373`, `12,331,125` bytes / `11.8 MiB`, ZIP SHA-256 `fad767caa6ec0d044fa2fa67c6492f02a73946db1f5c99ac16cc8492b9f967b7`)

## Dictamen de Estado
- **GO PARA VALIDACIÓN PRIVADA** (actualización convencional `JMC_Studio_ATLAS_3.5.3_Setup.exe` con migración y rollback conservados).
- **NO-GO PARA PRODUCCIÓN** hasta completar validación física en el equipo Windows del propietario (*Historia Negra* MIDI original, Roland SRX Piano 1, EZdrummer, bajo comercial, UMC1820, M-Vave SMK25, DPI 125%/150%) y firma Authenticode.
