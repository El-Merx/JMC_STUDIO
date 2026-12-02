# ATLAS QA REPORT — UNIFIED CORE RECONSTRUCTION

> Rama: `refactor/atlas-unified-core`  
> Fecha: 2026-12-01  
> Decisión actual de liberación: **NO-GO PARA PRODUCCIÓN** (hasta completar validación física en Windows con Behringer UMC1820, M-Vave SMK25, Toontrack EZdrummer/EZbass y firma Authenticode comercial).

## 1. Resumen Ejecutivo de Validación

| Capa de Validación | Entorno | Estado | Alcance Real Verificado |
|---|---|---|---|
| Compilación C++17 (`jmc-signal-engine` + `jmc-vst3-host` + bundles VST3) | Linux x64 (`g++` / CMake) | `PASS` | Binarios compilados y ejecutados en tests reales |
| Compilación cruzada C++17 Win64 (`win_audio.cpp` ASIO/WASAPI + `host_gui_win32.cpp`) | MinGW-w64 `x86_64-w64-mingw32-g++` | `PASS` | Enlace completo Win64 verificado (`jmc-signal-engine.exe` 2.9 MB, `win_audio.cpp` cero errores/warnings) |
| TypeScript (`tsc --noEmit`) + Bundle Vite producción | Linux x64 Node 22 | `PASS` | 0 errores TS, bundle limpio |
| Suite de regresión integral (`npm run test` + `unified-core-reconstruction.test.mjs` + `unified-workflow-354.test.mjs`) | Linux x64 Node 22 | `PASS` | 100 % verde, 0 fallos, 0 omitidas + build determinístico bit-a-bit (`verify:build`) |
| Go core + Instalador `constructor_setup` (`go test -tags test`) | Linux x64 Go 1.23 | `PASS` | `ok jmc/constructorsetup`, `ok jmc/nativecore` |
| CI Consolidado Windows x64 (`windows-build.yml`, Run `46774978999` @ `031af7c`) | GitHub Actions `windows-latest` | `PASS` (27/27 pasos) | MSVC C++17 (`win_audio.cpp` ASIO/WASAPI + `host_core.h`), Go core, Node/TS/Vite, Python MIDI, Electron E2E (`2.667 ms`, 0 drops), Setup interactivo GUI sin `--silent`. Payload SHA-256: `5f53eece71d79619f8bb2a9d02c99aa623fdb9e535fd5cfc67b93977297787f2` · Candidato ZIP SHA-256: `ea7fa701a2fea21df89220406c9c3de118b163b14f775ff4cda811d0e837b86f` |
| Hardware físico Windows (UMC1820 ASIO/WASAPI + SMK25 + EZdrummer + EZbass + Loopback) | PC físico del propietario | `BLOCKED` | No existe hardware físico ni licencias Toontrack en VM/CI; protocolo en `ATLAS_HARDWARE_VALIDATION.md` |

## 2. Evidencia de Pruebas Automatizadas Reales (`tests/unified-core-reconstruction.test.mjs`)

1. **BUG-001 (Persistencia + Device Manager):**
   - `loadHardware()` persiste y restaura íntegros `audioDriverBackend`, `nativeAudioDeviceId`, `nativeOutputDeviceId`, `sampleRatePreferred`, `bufferSizeSamples`, `nativeFormat`, `nativeArmedChannels`, `lowLatencyMode`, `hardwareDirectMonitor`, `mainOutputPairLeft`, `mainOutputPairRight`.
   - `AtlasDeviceManager` abre `jmc-signal-engine duplex` real a `64 smp`, conecta puente TCP `JMCP` (`pcmBridgeConnected: true`), reconfigura limpiamente a `128 smp`, exporta el informe diagnóstico completo y rechaza explícitamente backends no disponibles (`asio` en Linux) con `state: 'error'`, `nativeActive: false`, `openedDevice: ''` y cero fallback silencioso.
2. **BUG-002 (Full-Duplex + 64 smp + Loopback):**
   - `jmc-signal-engine duplex --synthetic-loopback-delay 256` medido por `LoopbackCalibrator` en C++17 arrojó exactamente `256` muestras (`5.33 ms @ 48 kHz`).
   - Eliminada la cola artificial `Math.max(512, blockSize * 3)` en `midiLiveService.ts`.
3. **BUG-003 (Mono-to-Stereo Equal-Power Pan Law — Casos A–H):**
   - Caso A (Mono In 1, Pan 0.0): WAV real de `jmc-signal-engine duplex` confirmó `|rmsL - rmsR| / rmsL < 1%` y ambos canales audibles (> 0.2 RMS).
   - Caso B/C (Pan -1.0 / +1.0): aislamiento completo L/R (< 0.001 en canal opuesto).
   - Caso D (Estéreo verdadero): cero sangrado entre L y R.
   - Caso E (Grabación simultánea): WAV grabado en disco = **1 canal mono real** mientras el monitoreo sale estéreo centrado.
   - Caso F/G (Mute y Solo): silencio exacto `0.0000`.
   - Caso H (`StudioAudioEngine.setInputRoute`): preserva `mono_left` / `mono_right` / `mono_sum`.
4. **BUG-004 (Instrumentos Virtuales en Vivo + Mute Estricto):**
   - `JMC_Reference_PolySynth.vst3` con transporte detenido (`playing: false`) genera audio inmediato tanto en `monitorMode='on'` como en `monitorMode='auto'` con pista seleccionada (`setSelectedTrack`).
   - `muted: true` silencia estrictamente el monitoreo (`masterPeak === 0`) incluso con `monitorMode='on'`.
   - Monitoreo vocal + VSTi simultáneos suman limpiamente en Master.
   - `desktop/main.cjs` incluye `--autoplay-policy=no-user-gesture-required`.
5. **BUG-005 (Host VST3 Comercial):**
   - Recarga viva de estado `0xFFFFFFFC` verificada en stream persistente real de `JMC_Reference_ChannelFX.vst3` (`0 dB` → `-12 dB`, ratio medido `~0.251` sin reiniciar proceso).
   - `HostApp` implementa `Steinberg::Vst::IPlugInterfaceSupport`; `ProcessContext` entrega `kSystemTimeValid` + `kContTimeValid` + `systemTime` + `continousTimeSamples`; `activateBus` tolera `kResultFalse` en buses auxiliares multi-out.
   - Validación física con binarios comerciales Toontrack EZdrummer / EZbass clasificada honestamente como **`BLOCKED`**.
6. **BUG-006 (Menú de Pista del Mezclador):**
   - `MixerPanel.tsx` renderiza `track-context-menu-${track.id}` mediante `ReactDOM.createPortal(..., document.body)` con `position: fixed`, `zIndex: 9999`, clamping al viewport y navegación `Escape`/`ArrowDown`/`ArrowUp`.

## 3. Riesgos Residuales y Condiciones para Cambiar a GO

1. Ejecutar las pruebas físicas en `ATLAS_HARDWARE_VALIDATION.md` sobre Windows 10/11 con Behringer UMC1820 + M-Vave SMK25 + Superior Drummer 3 / EZdrummer 3 / EZbass / MANTRA / Roland SRX PIANO 1 / SWAM.
2. Confirmar en CI Windows x64 (`windows-build.yml`) compilación nativa MSVC de `win_audio.cpp`, `main.cpp`, `host_core.h`, `host_gui_win32.cpp` + instalador interactivo **`3.5.4.2`**.
3. Firma digital Authenticode pendiente antes de distribución comercial pública.

## 4. Evidencia de Recuperación Crítica (`3.5.4.2` · `BUG-008`–`BUG-017`)

- **Compilación cruzada Win64 (MinGW-w64 `x86_64-w64-mingw32-g++`):** `PASS` — `jmc-signal-engine.exe` (`win_audio.cpp`, `duplex_dsp.h`, `main.cpp`) y `jmc-vst3-host.exe` (`host_gui_win32.cpp`, `host_core.h`, `main.cpp`) enlazados sin errores.
- **Suite `tests/unified-core-recovery.test.mjs`:** `PASS` (6/6 pruebas reales contra binarios C++17 compilados):
  1. `BUG-008/013`: 5 ciclos consecutivos `REC/STOP` reutilizando la sesión dúplex única (`viaDuplex: true`, `ch 0` = In 1, `48000 Hz`, `128 smp`) + cierre/invalidación atómica de `pcmBridgeConnected` y `nativeOutputActive`.
  2. `BUG-016`: Ganancia Master `0.5` aplicada **una sola vez** (WAV C++17 `0.125 × 0.5 = 0.0625`, nunca `0.03125`).
  3. `BUG-012/017`: 4 slots simultáneos (`0..3`) con limpieza de obsoletos + derivación ASIO `JMCI` → cadena ordenada de 2 inserts `ChannelFX.vst3` con Mute estricto.
  4. `BUG-010/011/014`: Hidratación canónica `vstiInstanceId`/`stateBase64`, reproducción MIDI con `MON OFF`, remapeo coherente CC/PB y reporte explícito de `skipped`.
  5. `BUG-015`: Reloj hardware `JMCK` (`clockSource = 'native-hardware'`) en `64/128/256/512 smp` con **`0` overruns SPSC** y gate de WS `JMCP`.
  6. `BUG-009` + contrato `3.5.4.2`: Per-Monitor DPI v2, `IPlugViewContentScaleSupport`, `AdjustWindowRectExForDpi`, `WM_DPICHANGED`, `WM_SIZING`, `inResize` y diferenciación `3.5.4.2`.
- **CI Consolidado Windows x64 (`3.5.4.2`, Run [`46786676085`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46786676085) @ `a5fb609c26ea`):** `PASS` (27/27 pasos, 10m 43s — MSVC C++17 `win_audio.cpp`/`host_gui_win32.cpp`/`host_core.h`, Go core, Node + `unified-core-recovery.test.mjs`, Python MIDI, Electron E2E `2.667 ms` / `0` drops + Win32 HWND `0x6023c`, e instalador interactivo GUI sin `--silent`):
  - `JMC_Studio_ATLAS_3.5.4.2_Setup.exe` SHA-256: `397A73AC681BD8690C73C4ABF40BDE70517A27DEC9E7D41F6495AC1AAF39C737`
  - Artefacto ZIP `atlas-3.5.4.2-candidate-setup-46786676085` (`684,216,669` bytes) SHA-256: `91a44c34c08487323b413e83cd3041815a3f366a731ae8a17ab9923bb33b132d`
  - Payload (`230` archivos) SHA-256: `1443609899745ccd6af9f8d5a58330de03f2c8d8679c35a71fdaba3fa4454418`
  - Evidencia CI `atlas-3.5.4.2-ci-evidence-46786676085` (`13,158,822` bytes) SHA-256: `7e9c500ff2c83a0265729e4f74aeb81f412c69ce2acabce9401a5607804d7e3c`
- **Validación física comercial (`Superior Drummer 3`, `EZdrummer 3`, `EZbass`, `MANTRA`, `Roland SRX PIANO 1`, `SWAM` + `UMC1820` + `SMK25`):** `BLOCKED` en VM/CI; pendiente en PC físico del propietario con el instalador privado **`3.5.4.2`**.

## 5. Evidencia de Recuperación de Arquitectura de Audio Profesional (`3.5.4.3` · `BUG-018`–`BUG-022`)

- **Compilación C++17 Linux + Cruzada Win64 (MinGW-w64):** `PASS` — `jmc-signal-engine` (`win_audio.cpp` con `kSupportsTimeInfo=1` y `getSamplePosition()` 64-bit, `duplex_dsp.h`, `main.cpp`) y `jmc-vst3-host` (`host_core.h`, `main.cpp`) compilados sin errores.
- **Suite causal `tests/audio-arch-3543-certification.test.mjs`:** `PASS` (4/4 grupos reales):
  1. **Grupo A (`BUG-018`):** Aislamiento físico verificado por DFT Goertzel sobre WAVs reales de `jmc-signal-engine duplex` (Ch 0 = 440 Hz, Ch 1 = 880 Hz, Ch 2 = 660 Hz, Ch 3 = impulso): rechazo > 60 dB (fuga = `0.0`) en In 1 mono, In 2 mono, In 1/2 estéreo, silencio `0.0` en canal fuera de rango (`ch 99`), y captura WAV mono de In 1 con `firstSamplePos >= 0`, `lastSamplePos > firstSamplePos`, `receivedFrames === writtenFrames`, `droppedFrames === 0`, `gapCount === 0`.
  2. **Grupo B (`BUG-019`):** `0xFFFFFFFC` ACK binario verificado (rechazo honesto de estado vacío `accepted=false` + aceptación real de estado binario válido `accepted=true`), eventos multipunto intra-bloque con `sampleOffset` por muestra, y ejecución verde del banco independiente `scripts/vst3-lab.mjs` sobre `JMC_Reference_PolySynth.vst3` y `JMC_Reference_ChannelFX.vst3`.
  3. **Grupo C (`BUG-021`/`BUG-022`):** Paquetes `JMCK` de 32 bytes con `absSamplePos` de 64 bits y `clockEpoch >= 1` + 2 pistas independientes simultáneas con `ChannelFX.vst3` alimentadas por `set_input_taps` / `JMCI` sin bloqueo mutuo.
  4. **Grupo D (`BUG-018`/`BUG-020`/`BUG-021`):** Guardias estructurales de fuente única de verdad (`readRoute(t.id)`), reproducción mixta sin `return` prematuro (`signalGraphTrackIds`) y compromiso de grabación no destructivo.
- **CI Consolidado Windows x64 (`3.5.4.3`):** Pendiente de ejecución tras push consolidado a `refactor/atlas-unified-core`.
- **Validación física comercial (`UMC1820`, `SMK25`, `Roland SRX PIANO 2`, `EZdrummer 3`, `EZbass`, `Superior Drummer 3`, `MANTRA`, `SWAM`):** `BLOCKED` en VM/CI; ejecutable directamente por el propietario con `JMC_Studio_ATLAS_3.5.4.3_Setup.exe` y `node JMC_Studio_ATLAS/scripts/vst3-lab.mjs`.


