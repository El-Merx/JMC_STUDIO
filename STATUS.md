# JMC Studio ATLAS 3.4.0 — WORKSPACE RECOVERY · Estado de Ingeniería (`STATUS.md`)

- **Rama activa**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Versión consolidada**: `3.4.0` — WORKSPACE RECOVERY (candidatos previos `3.2.1` run `46434526998`, `3.2.2` run `46447032508`, `3.2.3` run `46473865344`, `3.2.4` run `46499511640` y `3.3.0` run `46512923296` conservados íntegros).
- **Transparencia de entorno**: toda la compilación Windows x64, despliegue limpio, E2E real sobre Electron instalado y capturas PNG se ejecutaron en el runner oficial `windows-latest` de GitHub Actions (no en el PC físico del propietario). La validación física con UMC1820, M-Vave SMK25, el archivo binario original de Historia Negra y plugins comerciales (SWAM/Ample/Mantra) queda marcada como **pendiente de validación física**.

## Auditoría Forense y Recuperación Visual Completa en `3.4.0` (WORKSPACE RECOVERY)

### Causas Raíz Identificadas en la Regresión de `3.3.0` y Resueltas Definitivamente
1. **Colisión CSS de `.jmc-workarea` (`flex-direction: column` + Grid en Edición)**: en `3.3.0`, montar `AtlasBrowserDock`, el centro y `AtlasSmartInspector` directamente dentro de `.jmc-workarea` provocó que se apilaran verticalmente en Inicio/Grabación/Mezcla/Smart/Exportación y rompieran las áreas CSS Grid en Edición.
2. **Paneles globales indiscriminados y rieles de `32px` desperdiciados**: `3.3.0` abría paneles globales en todos los espacios duplicando el `INSPECTOR DE TOMA` en Grabación y los paneles nativos de Mezcla, y al plegarlos reservaba rieles de `32px` + `h-[220px]` fijo en el dock inferior.
3. **Ubicación en cuadrícula principal (`1 col × 4 filas`) y consola horizontal en Mezcla**: corregido `.atlas-shell-body` en `grid-column: 1; grid-row: 3; display: flex !important; flex-direction: row !important;`, dejando `.jmc-workarea` intacto dentro de `.atlas-shell-main` y manteniendo `.jmc-console-view` en fila horizontal hasta `761px` para que `PluginBrowserDrawer`, las tiras de canal/faders y el `Master` convivan sin aplastarse incluso en `1024×768`.

### Arquitectura Implementada en `3.4.0`
- **`WorkspaceLayoutManager`** ([workspaceLayout.ts](JMC_Studio_ATLAS/src/utils/workspaceLayout.ts)): políticas independientes por espacio (`home`, `record`, `mix`, `edit`, `smart`, `export`), defaults limpios (`browser: false, inspector: false, dock: false` en todos los espacios), bloqueo de inspectores duplicados en Grabación y Mezcla, guarda responsiva por ancho de viewport (`<1024px` y `<1240px`), persistencia limpia en `localStorage['jmc.atlas.workspaceLayouts.v340']` y botón `↺` para restaurar la distribución del espacio activo.
- **Docks de 0 px al cerrarse**: [AtlasBrowserDock.tsx](JMC_Studio_ATLAS/src/components/AtlasBrowserDock.tsx), [AtlasSmartInspector.tsx](JMC_Studio_ATLAS/src/components/AtlasSmartInspector.tsx) y [AtlasBottomDock.tsx](JMC_Studio_ATLAS/src/components/AtlasBottomDock.tsx) retornan `null` cuando están cerrados y el Dock Inferior usa altura adaptativa `clamp(160px, 28vh, 260px)`.
- **Motores conservados íntegramente**: parser/exportador binario SMF canónico (`6` pistas / `24` carriles / `PPQ 15360` / `3/4 → 4/4`), motor `SIGNAL REALTIME` continuo por WebSocket PCM + `AudioWorklet` con transporte detenido (`RT-01`), `midiLiveService` global, `SIGNAL TRACE`, WebMIDI `D01` (`sysex: false`), editor Win32 `IPlugView`, instalador multiunidad `D:\` y SQLite WAL.

## Evidencia Verificada de CI Windows x64 (`ATLAS 3.4.0`)
- **Commit compilado**: `d504d49383d267e91755e1f92865dcbdec0dfe30` (`d504d49`)
- **Run verde Windows x64**: [`46534821051`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46534821051) (`14m18s`, **100% verde**)
- **Pruebas automatizadas**: Go nativo (doble build + tests), C++17 (`SIGNAL HOST` VST3/VSTi + `SIGNAL CORE` WASAPI/ASIO), todas las suites Node incluyendo `tests/workspace-layout-340.test.mjs`, `tests/midi-revolution-hn.test.mjs`, `tests/signal-realtime-rt.test.mjs` y `tests/midi-native-324.test.mjs` (coherencia `3.4.0`), Python MIDI, 2 builds Vite idénticos, `smoke-deploy.ps1` (migración `3.0.1 → 3.4.0`, rollback y despliegue multiunidad `D:\`) y **E2E real sobre Electron instalado `11/11 OK` + inspección visual directa de las 7 capturas PNG**:
  - `home_render_clean_340`: `viewportW: 1024`, `topbarW: 1024`, `navW: 1024`, `shellW: 1024`, `navBelowTopbar: true`, `shellBelowNav: true`, `homeWidth: 993`, `homeHeight: 527`, docks `false` (`e2e-340-home.png`).
  - `signal_realtime_pcm_sink_rt01`: `engineRunning: true`, `outputSinksConnected: 1`, `blocksRendered: 75`, `masterPeak: 0.125` con transporte DETENIDO (`e2e-340-dock-trace.png`).
  - `workspace_recovery_geometry_340`: Grabación (`1000×379`, sin inspector duplicado, `e2e-340-record.png`), Edición limpia (`e2e-340-edit-clean.png`), Edición con Browser horizontal (`browserRight: 236 === mainLeft: 236`, `browserTop: 176 === mainTop: 176`, `e2e-340-edit-docks.png`), Smart Session (`e2e-340-smart.png`) y Exportación (`e2e-340-export.png`).
  - `screenshot_captured` (Mezcla): `mixerHeight: 471`, `channelScrollHeight: 329`, `masterHeight: 329`, `globalBrowser/Inspector/Dock: false` (`e2e-340-mix.png` / `electron-ui-e2e.png`).
  - `webmidi_permission_d01` (`sysexEnabled: false`), `midi_piano_roll_ui`, `unified_console_single_view`, `vst3_native_gui_win32_handshake` (`HWND 0xa020a`, `420×180`, cierre limpio) y `projects_modal_sqlite_save` (`E2E Electron 3.4.0`).
- **Artefacto instalador privado**: `atlas-3.4.0-candidate-setup-46534821051` (ID `15434143068`, `684,051,188` bytes / `652.36 MB`)
  - **SHA-256 de `JMC_Studio_ATLAS_3.4.0_Setup.exe` (binario extraído)**: `D543D9D59C52CDB0BA530060F90BE05C830BB91DB8190EF3022F7A8FF8BAB250`
  - **SHA-256 del archivo ZIP contenedor del artefacto**: `7fc015d32d4c8ffa711b9a83a5ec432797fe84b884a31d475ef44d31c94f97b1`
- **Artefacto de evidencias CI**: `atlas-3.4.0-ci-evidence-46534821051` (ID `15434118695`, `10,943,622` bytes, ZIP SHA-256 `e491d02f8f479e7313d4c941f7e01f4776d182127e45869196d63c0d2e477e93`)

## Dictamen de Estado
- **GO PARA VALIDACIÓN PRIVADA** (instalación y pruebas físicas del propietario en Windows con UMC1820, M-Vave SMK25, archivo binario original de Historia Negra y plugins comerciales SWAM/Ample/Mantra).
- **NO-GO PARA PRODUCCIÓN** hasta completar pruebas físicas reales del propietario y firma Authenticode.
