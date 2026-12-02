# ATLAS HANDOVER — UNIFIED CORE RECONSTRUCTION

> **Estado:** Reconstrucción arquitectónica completada en rama de ingeniería `refactor/atlas-unified-core`.  
> **Decisión de Liberación:** **NO-GO PARA PRODUCCIÓN** hasta validar físicamente en Windows (UMC1820 + SMK25 + EZdrummer/EZbass + Loopback) y obtener autorización explícita del propietario.

## 1. Mapa de Ramas, Respaldos y Commits

- **Ramas protegidas (INTACTAS):** `main` (`6c5fec6d`), `baseline-3.0.1` (`6c5fec6d`), `audit/3.1.0` (`e50e256d`).
- **Base certificada previa:** `engineering/atlas-native-complete` @ `15cc31c` (ATLAS 3.5.4 + Hotfix instalador interactivo 3.5.4.1, CI Run `46712013476`).
- **Tag de respaldo inmediato:** `backup/pre-atlas-unified-core` → `15cc31c`.
- **Rama activa de reconstrucción:** `refactor/atlas-unified-core`:
  - `311f076` — Checkpoint 1: Auditoría forense y arquitectura (`ATLAS_MASTER_CONTEXT.md`, `ATLAS_BUG_REGISTER.md`, `ATLAS_SIGNAL_FLOW.md`, `ATLAS_SYSTEM_ARCHITECTURE.md`, `ATLAS_CORE_REFACTOR_PLAN.md`, `ATLAS_FEATURE_INVENTORY.md`).
  - `ed87754` — Checkpoint 2: Motor nativo C++17 full-duplex ASIO/WASAPI (`duplex_dsp.h`, `capture.h`, `win_audio.cpp`, `main.cpp`) + hardening Host VST3 comercial (`IPlugInterfaceSupport`, `ProcessContext`, multi-out aux, `0xFFFFFFFC` live state reload).
  - `d5df592` — Checkpoint 3: `server/atlas-device-manager.mjs`, puente TCP `JMCP` VSTi→ASIO, contrato estricto Mute-silencia-monitoreo, soporte `64 smp`, propagación viva GUI→stream para FX y VSTi.
  - `0376b7c` — Checkpoint 4: Electron `--autoplay-policy=no-user-gesture-required`, persistencia total en `desktopU1.mjs`, corrección mono-estéreo en `StudioAudioEngine.ts`, eliminación de cola 3x/512 en `midiLiveService.ts`, UI autoritativa en `NativeSignalDevicesPanel.tsx` / `SystemWorkspace.tsx`, monitoreo inmediato de VSTi en `App.tsx` / `SignalHostPanel.tsx` y menú flotante React Portal en `MixerPanel.tsx`.
  - `c8470ea` — Checkpoint 5–6: Suite de regresión integral (`tests/unified-core-reconstruction.test.mjs`), documentación (`ATLAS_REGRESSION_MATRIX.md`, `ATLAS_QA_REPORT.md`, `ATLAS_HARDWARE_VALIDATION.md`, `ATLAS_HANDOVER.md`, `CHANGELOG.md`) y habilitación de `refactor/**` en CI.
  - `031af7c` — Fix de estabilidad PowerShell 5.1 en `Instalar_ATLAS.ps1` (`Run-Logged` con `ProcessStartInfo` evitando `ExitCode = $null`).
  - `7423c5d` — Registro documental de CI Run `46774978999` (`3.5.4.1`, 27/27 verde).
- **Tag de respaldo previo a la recuperación crítica (`BUG-008`..`BUG-017`):** `backup/pre-unified-core-recovery` → `7423c5d` (preserva candidato `3.5.4.1` con monitoreo vocal ASIO aprobado).
- **Commits de recuperación crítica (`3.5.4.2`):**
  - `0132285` — Nativo C++17: reloj `JMCK`, tap `JMCI`, grabación dúplex `start_record`/`stop_record`, SPSC puro, rescate aux multi-out y `host_gui_win32.cpp` Per-Monitor DPI v2 (`BUG-008/009/012/013/014/015`).
  - `75e0118` — Servidor: propiedad única de dispositivo, reloj `JMCK`, cadena multi-FX `JMCI`, pre-master unitario, hidratación VSTi, máquina de estados coherente y monitoreo 16 slots (`BUG-008/010/011/012/013/014/015/016/017`).
  - `95f337c` — UI/Cliente: armado 0-based + `bufferFrames`, slots `0..15`, tap FX ASIO, desacople pista MIDI vs cámara armada y `SIGNAL TRACE` por etapa.
  - `a5fb609` — Suite `tests/unified-core-recovery.test.mjs`, diferenciación de instalador **`3.5.4.2`** y documentación integral.
- **CI Windows x64 Vigente (`3.5.4.2`, privado de ingeniería — NO producción):** Run [`46786676085`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46786676085) (`PASS`, 27/27 pasos, 10m 43s) sobre `a5fb609c26eaff0d591b60c3c30b824127d20e15`:
  - `JMC_Studio_ATLAS_3.5.4.2_Setup.exe` SHA-256: `397A73AC681BD8690C73C4ABF40BDE70517A27DEC9E7D41F6495AC1AAF39C737`
  - Artefacto ZIP `atlas-3.5.4.2-candidate-setup-46786676085` (`684,216,669` bytes) SHA-256: `91a44c34c08487323b413e83cd3041815a3f366a731ae8a17ab9923bb33b132d`
  - Payload (`230` archivos) SHA-256: `1443609899745ccd6af9f8d5a58330de03f2c8d8679c35a71fdaba3fa4454418`
  - Evidencia CI `atlas-3.5.4.2-ci-evidence-46786676085` (`13,158,822` bytes) SHA-256: `7e9c500ff2c83a0265729e4f74aeb81f412c69ce2acabce9401a5607804d7e3c`
- **CI Windows x64 Previo (`3.5.4.1`, preservado):** Run [`46774978999`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46774978999) (`PASS`, 27/27 pasos) sobre `031af7c`.

## 2. Arquitectura Unificada Resultante

1. **Plano Real-Time C++17 (`jmc-signal-engine duplex`):**
   - `AsioDuplex` y `WasapiDuplex` bidireccionales con un solo callback real-time, cero asignaciones en heap, procesamiento in-callback (`RealtimeMonitorMixer`: EQ 3 bandas RBJ, compresor soft-knee, reverb Schroeder, pan law de potencia constante Mono→Estéreo, Mute/Solo estrictos), grabación simultánea pre-FX en WAV mono real y sonda `LoopbackCalibrator`.
   - Puente TCP local `127.0.0.1` (`JMCP`) para inyectar el Master de VSTi (`signal-live-engine`) directamente al anillo de salida ASIO/WASAPI, silenciando automáticamente el AudioWorklet del navegador para evitar doble salida.
2. **Autoridad Única de Dispositivos (`server/atlas-device-manager.mjs`):**
   - Persiste configuración en `device-config.json`.
   - Expone `/api/audio/device/{status,configure,close,monitor,master,loopback}` y `/api/audio/diagnostics/export`.
   - Jamás simula ASIO sobre WebAudio; cualquier fallo de apertura reporta error explícito.
3. **Host VST3 / VSTi Comercial (`jmc-vst3-host`):**
   - `IPlugInterfaceSupport` + `ProcessContext` completo + tolerancia a buses auxiliares multi-out + recarga viva de estado binario (`0xFFFFFFFC`) desde GUI→stream + timeouts adecuados (45 s stream / 25 s GUI).

## 3. Cómo Retomar o Validar

- **Tag de respaldo previo a 3.5.4.3 (`BUG-018`..`BUG-022`):** `backup/pre-3543-audio-arch-recovery` → `0608441` (preserva candidato `3.5.4.2`, CI `46786676085`).
- **Documentación arquitectónica 3.5.4.3:** `ATLAS_AUDIO_ARCHITECTURE.md`, `ATLAS_TRANSPORT_ARCHITECTURE.md`, `ATLAS_ROUTING_ARCHITECTURE.md`, `ATLAS_CAPTURE_ARCHITECTURE.md`, `VST_HOST_ARCHITECTURE.md`.
- **Banco de pruebas VST3 independiente:** `node JMC_Studio_ATLAS/scripts/vst3-lab.mjs --plugin "<ruta.vst3>" --sr 48000 --block 128 --note 60 --out-wav out.wav`
- **Validación física en Windows:** Seguir paso a paso [`ATLAS_HARDWARE_VALIDATION.md`](ATLAS_HARDWARE_VALIDATION.md).
- **Reconstruir nativos C++ localmente:** `node JMC_Studio_ATLAS/scripts/build-native-cpp.mjs`
- **Ejecutar pruebas completas:** `cd JMC_Studio_ATLAS && npm run test && npm run lint && npm run verify:build`
- **Rollback instantáneo si se requiriera:** `git checkout backup/pre-3543-audio-arch-recovery` (o `backup/pre-atlas-unified-core`)
