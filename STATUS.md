# JMC Studio ATLAS 3.5.0 — ATLAS Precision Workspace & SIGNAL Console · Estado de Ingeniería (`STATUS.md`)

- **Rama activa**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Versión consolidada**: `3.5.0` — ATLAS Precision Workspace & SIGNAL Console (candidatos previos `3.2.1`..`3.4.0` conservados íntegros).
- **Transparencia de entorno**: toda la compilación Windows x64, despliegue limpio, E2E real sobre Electron instalado y las 9 capturas PNG a `1366×768` se ejecutaron en el runner oficial `windows-latest` de GitHub Actions (no en el computador físico del propietario). La validación física en Windows con interfaz UMC1820, controlador MIDI M-Vave SMK25, archivo binario original de *Historia Negra*, plugins comerciales (SWAM/Ample/Mantra) y escalado DPI 125%/150% queda marcada como **pendiente de validación física**.

## Transformación UI/UX Completa en `3.5.0` (Preservando 100 % de los Motores Reales)

1. **Design System Centralizado (`src/styles/atlas-tokens.css` + `src/index.css`)**:
   - Los 15 tokens obligatorios aplicados de forma semántica: Canvas `#101319`, Surface `#161A21`, Panel `#1C212A`, Elevated `#242B35`, Hover `#2B3440`, Border `#303742`, Accent `#52D9C7`, Primary `#EDF1F7`, Secondary `#A7B2C2`, Muted `#788596`, Record `#EF535F`, Monitor `#70A5F5`, Success `#63C68C`, Warning `#E9B75B`, MIDI `#AB91E8`.
   - Tipografía `Inter` (UI) + `IBM Plex Mono` (lecturas técnicas), espaciado `4..32 px`, radios `4..8 px` (`12 px` diálogos), logotipo oficial JMC Studio conservado.
2. **Persistent Desktop Workspace Shell (`TopTransportBar.tsx`, `App.tsx`, `AtlasStatusBar.tsx`)**:
   - **Barra de título**: `36 px` exactos (`data-testid="atlas-title-bar"`).
   - **Transporte global**: `52 px` exactos (`data-testid="atlas-transport-bar"`), único transporte compartido con Tap Tempo operativo durante reproducción.
   - **Navegación lateral plegable**: `56 px` contraída ↔ `184 px` expandida (`data-testid="atlas-sidebar"`), persistida en `localStorage`, con los **7 espacios**: `Inicio`, `Grabación`, `Mezcla`, `Edición`, `Smart Session`, `Exportación`, `Sistema`.
   - **Dock contextual derecho**: compartido (`Plugins | Inspector`) en SIGNAL Console, `0 px` al cerrarse.
   - **Barra de estado inferior**: `28 px` exactos (`data-testid="atlas-status-bar"`) con telemetría real (`SIGNAL RT`, frecuencia de muestreo, latencia real con procedencia explícita o `N/D`, estado de transporte, respaldo y acceso rápido a `TRACE` / `Almacenamiento`).
3. **SIGNAL CONSOLE (`MixerPanel.tsx`, `ChannelInsertRack.tsx`, `PluginBrowserDrawer.tsx`)**:
   - Consola vertical alineada: **Estándar `96 px`**, **Compacto `76 px`**, **Master `116 px`** anclado a la derecha, eliminando controles redundantes de anchura.
   - Orden vertical estricto: Identificador → Input → Inserts (ranura diferenciada **VSTi** + insertos FX) → Sends → Pan → Arm/Monitor independientes → Mute/Solo → Fader + Medidor → Output → Nombre.
   - Canales de Audio, Instrumento VSTi, Acompañamiento (`REF`), Buses (`BUS`) y Master; scroll horizontal inferior + `Shift + rueda`; Plugin Browser con búsqueda, fabricante, categorías, favoritos, recientes y diagnóstico real.
4. **System Center (`SystemWorkspace.tsx`), Smart Session (`ReferencePanel.tsx`) y Edición (`TrackTimeline.tsx`)**:
   - **`Sistema`** unifica las 10 secciones requeridas sin ventanas flotantes de navegación y sin métricas ficticias (`N/D` cuando un dato no está instrumentado).
   - **Smart Session** organizado en 4 etapas explícitas: `01 Importar → 02 Analizar → 03 Revisar → 04 Integrar`.
   - **Edición**: `Ctrl + rueda` (zoom) + `Shift + rueda` (desplazamiento horizontal), encabezados fijos, playhead global único, sin línea de tiempo de video no funcional.

## Evidencia Verificada de CI Windows x64 (`ATLAS 3.5.0`)
- **Commit compilado**: `502b0bf55e2c9da1a4960d6ef6f4c526d269d17f` (`502b0bf`)
- **Run verde Windows x64**: [`46548897938`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46548897938) (`13m0s`, **100 % verde**)
- **E2E real sobre Electron instalado a `1366×768` (`11/11 OK`) + inspección visual directa de las capturas PNG**:
  - `home_render_precision_350`: `titleBarH: 36`, `transportH: 52`, `sidebarW: 56` (`sidebarToggledW: 184`), `statusBarH: 28`, `shellLeft: 56`, `shellRight: 1366`, docks cerrados (`0 px`).
  - `signal_console_350`: `stripStandardW: 96`, `stripCompactW: 76`, `masterW: 116`, `busCreated: true`, `vstiTrackCreated: true`, `channelInsertCount: 2` (`ChannelFX` + `Parametric EQ`), sin pestañas redundantes.
  - `workspace_precision_geometry_350`: `smartStepsCount: 4`, `systemSectionsCount: 10`, Edición lado a lado (`browserRight: 292 === mainLeft: 292`, `mainRight: 1106 === inspectorLeft: 1106`).
  - `signal_realtime_pcm_sink_rt01` (transporte detenido, `masterPeak: 0.125`), `webmidi_permission_d01` (`sysexEnabled: false`), `midi_piano_roll_ui`, `vst3_native_gui_win32_handshake` (`HWND` real, cierre limpio), `projects_modal_sqlite_save` (`E2E Electron 3.5.0`).
- **Artefacto instalador privado**: `atlas-3.5.0-candidate-setup-46548897938` (ID `15440429023`, `684,056,609` bytes / `652.37 MB`)
  - **SHA-256 de `JMC_Studio_ATLAS_3.5.0_Setup.exe` (binario extraído)**: `9F4EEC5146314B672B068AC92C7B511FCDA54F0F19376BE280AC4D745B31B4DF`
  - **SHA-256 del archivo ZIP contenedor del artefacto**: `42b0e464dba426ad935ddb0b8033b1dc3943626efc690990cd4b8e16470fe381`
- **Artefacto de evidencias CI**: `atlas-3.5.0-ci-evidence-46548897938` (ID `15440428964`, `11,308,390` bytes, ZIP SHA-256 `51b2c85cd162c26be786f0796a007767f14ed187bb57823cbff38b9a625a4758`)

## Dictamen de Estado
- **GO PARA VALIDACIÓN PRIVADA** (instalación convencional y pruebas físicas del propietario en Windows con UMC1820, M-Vave SMK25, binario original de Historia Negra, plugins VST3/VSTi comerciales y escalado DPI 100%/125%/150%).
- **NO-GO PARA PRODUCCIÓN** hasta completar validación física en equipo Windows del propietario y firma Authenticode.
