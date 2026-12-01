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
  - Checkpoints 5–6: Suite de regresión `tests/unified-core-reconstruction.test.mjs`, documentación completa y ejecución CI Windows x64.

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

- **Validación física en Windows:** Seguir paso a paso [`ATLAS_HARDWARE_VALIDATION.md`](ATLAS_HARDWARE_VALIDATION.md).
- **Reconstruir nativos C++ localmente:** `node JMC_Studio_ATLAS/scripts/build-native-cpp.mjs`
- **Ejecutar pruebas completas:** `cd JMC_Studio_ATLAS && npm run test && npm run lint && npm run verify:build`
- **Rollback instantáneo si se requiriera:** `git checkout backup/pre-atlas-unified-core`
