# JMC Studio ATLAS 4.1.5 — Functional Recovery Log

## Base Obligatoria

- **Repositorio**: `https://github.com/El-Merx/JMC_STUDIO`
- **Base aprobada**: ATLAS 4.1.2 (`21e1ad9715d9245069568280038f7593a42360ae`, respaldo `backup/atlas-canvas-v5-4.1.2-2026-12-04`, artefacto `atlas-4.1.2-setup-47351645343`)
- **Rama de recuperación**: `engineering/atlas-4.1.5-functional-recovery`
- **Referencia solo de comparación (NO fusionada)**: ATLAS 4.1.4 (`c6d702df890e310d0f3e84549a4776bda55edead`)

## Matriz de Incidencias Resueltas

| Área | Prioridad | Causa Raíz Verificada | Solución Quirúrgica Aplicada |
|---|---|---|---|
| **Base estable** | Base | Regresiones de 4.1.3 / 4.1.4 en `vst3_unified_instance.cpp`, `win_audio_driver.cpp` y UI del mezclador | Rama limpia creada exactamente desde `21e1ad9715d9245069568280038f7593a42360ae`, preservando `vst3_unified_instance.cpp` y `win_audio_driver.cpp` originales de 4.1.2 |
| **VST3 / VSTi (`SRX PIANO`, `EZbass`, `EZdrummer 3`)** | P0 | En modo compatibilidad WebAudio/HRTIME, `routeBudgetMs` (16 ms @ 48 kHz / 512 smp) marcaba el primer bloque como `LATE_SENTINEL`, descartaba bloques completados tardíamente y bloqueaba la entrega (`eventsDelivered > 0`, `eventsSentToVsti = 0`, `Late: 65`); además, cambiar entre motor unificado y WebAudio dejaba rutas MIDI sin reconciliar (`route.stream = null`) | Ventana de calentamiento para el primer bloque (`firstBlockCompleted`), consumo de bloques tardíos (`lateCompletedBlock`), desacoplo de `routeBudgetMs` en render manual, reconciliación automática `reconcileMidiRoutesForEngineMode()` al abrir/cambiar dispositivo en `atlas-device-manager.mjs`, y reutilización sin copia de paquetes intactos en `vst-host.mjs` |
| **Monitorización** | P0 | Optimizaciones de 4.1.4 en `win_audio_driver.cpp` y `audio_graph.cpp` alteraron copias de entrada y limpieza ASIO | Se preservó íntegramente la implementación aprobada de 4.1.2 en `win_audio_driver.cpp` y entradas de `audio_graph.cpp` (Monitor OFF/AUTO/IN, armado independiente, grabación DRY, aislamiento mono UMC1820) |
| **Exportación del máster real** | P1 | `captureMasterPcm` divergía entre worklet WebAudio y `renderOfflineSignalMix`, omitía efectos nativos legacy (`reverbSend`, `compEnabled`), no preservaba audio grabado junto a MIDI+VSTi ni orden mixto de insertos, y omitía silenciosamente plugins `missingOnSystem` | Única referencia maestra (`captureMasterPcm` siempre delega a `renderOfflineSignalMix` para WAV y MP4), render aislado por snapshot (`snapshot=1`) sin mutar estado en vivo, controles MIDI (CC/pitch bend/pressure) + offset `startSec` en `vstGraphBridge.ts` y `vst3/host/main.cpp`, preservación de audio grabado junto a VSTi, orden mixto DSP+VST3, y fallo explícito ante `missingOnSystem` |
| **Efectos nativos por canal** | P1 | Barra horizontal `jmc-channel-signal-fx-bar` no solicitada y patrón `lastTrackDspSigRef` en 4.1.4 que guardaba firma antes del ACK y silenciaba errores | Eliminada cualquier barra horizontal; integradas 4 perillas rotatorias compactas (**Agudos**, **Medios**, **Graves**, **Reverb**) en sección desplegable `EQ / Rev` dentro de cada canal + rack `FX` preservado; `NativeDspSlot` con tabla atómica libre de carreras + `configure_track_dsp_rack` con actualización in-place sin reconstruir el rack ni tocar VST3; sincronización en `App.tsx` confirmada solo tras ACK exitoso con secuencia monotónica, invalidación por sesión y reintentos acotados |
| **Recuperación visual del mezclador** | P1 | `.signal-strip` con `overflow: hidden` recortaba `.signal-strip-name` al reducir altura o abrir controles | `.signal-strip` con `overflow-y: auto` y `.signal-strip-name` con `flex: 0 0 auto; min-height: 19px; position: sticky; bottom: 0;`, validado geométricamente en `electron-ui-e2e.mjs` (colapsado y con `EQ / Rev` desplegado) |
| **Rendimiento y A/V** | P2 | Hilos FFmpeg sin presupuesto acotado y fallo de codificador hardware sin reintento CPU seguro | `ffmpegThreadBudget()` acotado en `velocity-graph.mjs`, fallback automático seguro a CPU en `native-render.mjs` y `contain: layout paint style` en `VideoTile.tsx`; umbrales originales T-04 preservados (`xruns: 0`, `p99BlockMs: 0.213 ms` en Linux) |
| **Pruebas y Empaquetado 4.1.5** | Release | Faltaban puertas de aceptación de visibilidad DOM real, DSP nativo sobre voz grabada con MON OFF y actualización desde 4.1.2 | Nueva suite `tests/atlas-415-functional-recovery.test.mjs`, verificación DOM en `tests/electron-ui-e2e.mjs`, versión unificada a `4.1.5`, validación CI de actualización/restauración desde `atlas-4.1.2-setup-47351645343` y empaquetado de `JMC_Studio_ATLAS_4.1.5_Setup.exe` |

## Limitaciones de Hardware Físico Pendientes de Certificación en Estudio

Este entorno de ingeniería (Linux VM + GitHub Actions `ubuntu-24.04` / `windows-latest`) **no** cuenta con el hardware ni plugins propietarios físicos del estudio del usuario:
- Interfaz física **Behringer UMC1820** y sus controladores ASIO nativos.
- Plugins comerciales propietarios: **EZbass**, **EZdrummer 3**, **SRX PIANO**, **MANTRA**, **Ozone**.
- GPU física **NVIDIA / Intel** (NVENC / QSV hardware).
- Cámaras virtuales físicas **SCRCPY** y **OBS Virtual Camera**.

La versión candidata `JMC_Studio_ATLAS_4.1.5_Setup.exe` supera todas las pruebas automatizadas de compilación, motor C++17, VST3 de referencia, DSP nativo, exportación, T-04, Electron E2E y actualización/restauración desde 4.1.2 en Windows CI, pero **no debe declararse estable definitiva** hasta completar la verificación física en el estudio del usuario.

## Procedimiento de Restauración a ATLAS 4.1.2

Si durante la validación física en el estudio se requiere volver a la versión aprobada 4.1.2:
1. Ejecutar `Restaurar_Beta_Anterior.cmd` (o el script `Restaurar_Beta_Anterior.ps1` generado automáticamente en `%LOCALAPPDATA%\JMCStudioAtlas\ultimo-respaldo.txt`).
2. Alternativamente, ejecutar directamente el instalador aprobado `JMC_Studio_ATLAS_4.1.2_Setup.exe` (artefacto `atlas-4.1.2-setup-47351645343`). Los proyectos y perfiles en `%LOCALAPPDATA%\JMCStudioAtlas\Profile` se preservan intactos.
