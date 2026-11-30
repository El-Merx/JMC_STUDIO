# JMC Studio ATLAS 3.2.0 — Estado de Ingeniería y Continuidad (`STATUS.md`)

- **Rama activa**: `engineering/atlas-native-complete` (protegiendo `main`, `baseline-3.0.1` y `audit/3.1.0`).
- **Versión consolidada**: `3.2.0` (candidato de ingeniería; la última instalación física verificada del propietario es `3.0.1` + reparación NVENC).
- **Trazabilidad detallada**: ver [INTEGRATION_TRACEABILITY.md](./INTEGRATION_TRACEABILITY.md) y [HANDOFF.md](./HANDOFF.md) (separando estado *Aislado*, *Integrado UI/API*, *E2E aprobado*, *CI Windows aprobado* y *Hardware físico pendiente*).
- **Estado de certificación de publicación**: **NO-GO (Hardware Físico Pendiente)** — Todos los hallazgos de auditoría **F01–F10** (`I0–I10`) están cerrados con integración UI/API y pruebas E2E reales (`155/155` pruebas Node.js, 0 fallos, 0 omitidas), pero la validación física en HP Pavilion Gaming 15 (GTX 1050 3 GB + Behringer UMC1820) sigue pendiente.

## 1. Completado y Verificado (P0–P10 Software & CI)

| Fase | Módulo | Estado | Evidencia verificable |
|---|---|---|---|
| **P0** | Consolidación, instalador `3.2.0` (`Essential`/`Complete`/`Custom`), respaldo pre-upgrade SHA-256, Electron SHA-256 pin, CycloneDX SBOM | Completado | `constructor_setup/main_test.go`, `tools/nvenc-repair`, `SBOM.cdx.json`, `Instalar_ATLAS.ps1`, `Respaldar_Proyectos_ATLAS.ps1` |
| **P1** | **VELOCITY II** (4K `3840x2160`, 3600 s, AMF, Visual FX en grafo, aislamiento de decodificación `8.1.2 -> pipe -> 8.0.1 NVENC`, FLAC) | Completado | `tests/velocity-fx-parity.test.mjs`, `tests/native-render.test.mjs`, `experiments/velocity.test.mjs` (22/22 OK) |
| **P2** | **Golden Signal** (alineación AV, impulsos inicio/medio/fin, 8 capas con PDC) | Completado | `tests/golden-signal.test.mjs`, `tests/long-session-memory.test.mjs` |
| **P3** | **SIGNAL CORE** (`jmc-signal-engine` C++17: WASAPI Shared/Exclusive + MMCSS, ASIO COM clean-room x64, WinMM MIDI, Media Foundation cámaras, SPSC lock-free ring + grabador multicanal 18 canales WAV float32/PCM24) | Completado (software + cross-build Win x64) | `tests/signal-core.test.mjs` (9/9 OK), `native/bin-win/jmc-signal-engine.exe` PE32+ |
| **P4** | **SIGNAL DSP** (20 procesadores estéreo Float32 reales + 5 medidores: Peak, RMS, ITU-R BS.1770-4 LUFS, True Peak 4x, Correlación + FFT) & **SIGNAL ROUTING** (DAG Buses/Grupos/Pre-Post Aux/Sidechain/detección de ciclos/PDC global) + **Offline Mix Renderer** | Completado | `tests/signal-dsp-routing.test.mjs`, `tests/long-session-memory.test.mjs` (7/7 OK) |
| **P5** | **SIGNAL HOST** (`jmc-vst3-host` C++17 fuera de proceso con `vst3_pluginterfaces` MIT `v3.8.1_build_84`, 3 plugins de referencia MIT FX/VSTi/Fault, Win32 `IPlugView` GUI, PDC, aislamiento de crash/hang/NaN) | Completado (software + cross-build Win x64) | `tests/vst3-host.test.mjs` (13/13 OK), `native/bin-win/jmc-vst3-host.exe` + 3 `.vst3` PE32+ |
| **P6** | **VISION NATIVE** (proxies FFmpeg 480p/720p con caché SHA-256, miniaturas, `Visual FX II` orden de recorte + grain dinámico + parser/aplicador `.cube` 3D LUT) | Completado | `server/vision-proxies.mjs`, `src/utils/visualFx.ts`, `tests/velocity-fx-parity.test.mjs` |
| **P7** | **SMART ENGINE** (Model Manager SHA-256 + guardia VRAM 3 GB GTX 1050, detección local Key/Chords/Structure, Audio-to-MIDI mono/poly/drums con `.mid`, Denoising espectral Wiener, MIDI Studio `@tonejs/midi` + WebMIDI) | Completado | `tests/smart-engine.test.mjs` (5/5 OK) |
| **P8** | **STORAGE ENGINE** (Node 22 `node:sqlite` WAL + FULL sync + FK, 6 plantillas, versiones, relink de medios, paquetes portables `.jmcp` seguros contra zip-slip/zip-bomb, streaming PCM paginado 60 min) & **SIGNAL EDIT II** (trim bidireccional, crossfade, clip gain/normalize, nudge en muestras, snap universal, automatización, Undo/Redo 100 pasos) | Completado | `tests/storage-engine.test.mjs` (8/8 OK), `src/utils/clipEditing.ts`, `src/utils/undoHistory.ts` |
| **P9** | **WORKSPACE II & SYSTEM CENTER** (rutas HTTP integradas en `server/studio.mjs`, CSRF/Origin/timingSafeEqual, diagnóstico read-only + `"Aplicar perfil recomendado"` con consentimiento, splash `15 s` configurable vía `JMC_SPLASH_MS`, Piano Roll desocultado, fix `OverconstrainedError`) | Completado | `tests/server-security.test.cjs`, `tests/startup.test.cjs`, `tests/system-center.test.mjs`, `npm run verify:build` (2 builds idénticos) |
| **P10** | **Windows x64 CI** (`.github/workflows/windows-build.yml` compilando Go + C++17 + Vite + 155 pruebas + `JMC_Studio_ATLAS_3.2.0_Setup.exe` + `smoke-deploy.ps1` migración 3.0.1->3.2.0 + rollback + subida de candidato privado) | Completado (CI Verde) | GitHub Actions run `46421440716` (commit `c9f0e4d`, 21m24s, 0 fallos, 0 skipped), artefacto privado `atlas-3.2.0-candidate-setup-46421440716` (`JMC_Studio_ATLAS_3.2.0_Setup.exe` SHA-256 `B597D83C5E43A4D158D1D7A4A2263EAB75F411006B4F754A6054B286059FD6C2`, 223 archivos payload SHA-256 `a341fbd9a5c4f112e8e13bf18d7d5b78bce7e55a8c60eb62440f776d9174591a`) |

## 2. Bloqueado / Pendiente de Validación en Hardware Físico del Propietario (NO-GO)

1. **Benchmark físico NVIDIA GTX 1050 3 GB (Pascal)**: confirmar rendimiento real 1080p60 / 4K y tubería aislada `FFmpeg 8.1.2 -> pipe -> FFmpeg 8.0.1 h264_nvenc` (NVENC API 13.0) en la HP Pavilion Gaming 15 real.
2. **Captura física Behringer UMC1820 (ASIO x64 / WASAPI Exclusive)**: confirmar apertura real del driver ASIO del fabricante y captura simultánea de entradas físicas sin xruns en Windows 10/11 real.
3. **GUI VST3 de terceros (`IPlugView` Win32)**: validar ventanas de plugins VST3 comerciales externos en escritorio Windows interactivo.
4. **Firma digital de código (Authenticode)**: los ejecutables generados en CI no están firmados con certificado EV/OV del propietario.

## 3. Reglas de Seguridad y Protección de Ramas
- `main`, `baseline-3.0.1` y `audit/3.1.0` permanecen intactas (nunca reescritas ni eliminadas).
- Ninguna prueba se ha desactivado ni saltado (`0 skipped`).
