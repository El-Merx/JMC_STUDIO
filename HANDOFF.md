# HANDOFF — JMC Studio ATLAS 3.2.0 (`engineering/atlas-native-complete`)

- **Rama**: `engineering/atlas-native-complete` (protegidas: `main`=`6c5fec6`, `baseline-3.0.1`=`6c5fec6`, `audit/3.1.0`=`e50e256`)
- **Estado de hallazgos F01–F10**:
  - [x] **F01 / F04 (I3)**: `MixerPanel.tsx` reemplaza el inventario pasivo por `SignalHostPanel.tsx` conectado a `server/vst-host-api.mjs` (`/api/vst3/instances/*`, allowlist estricta, filtro QA fault, render WAV/MIDI + PDC + bypass + estado base64). Validado en `tests/e2e-full-integration.test.mjs`.
  - [x] **F02 (I2)**: `StudioAudioEngine.ts` integra `renderOfflineSignalMix` (`offlineMixRenderer.ts` + 20 FX `signalDspRack.ts` + `signalRoutingGraph.ts` + `lufsCorrelationMeter.ts`) dentro de `captureMasterPcm`, y `MixerPanel.tsx` monta `SignalFxRackPanel.tsx`.
  - [x] **F03 (I1)**: `server/signal-core-api.mjs` expone ciclo completo `/api/signal/record/start|status|stop|channel|DELETE` + `NativeSignalDevicesPanel.tsx` en `HardwareModal.tsx`. Validado E2E en `tests/e2e-full-integration.test.mjs`.
  - [x] **F05 (I6)**: `nativeVideo.ts` añade `isVelocityCompatibleFx()`, AMF, 4K (`3840`) y 3600 s con fallback limpio a Canvas para efectos no equivalentes.
  - [x] **F06 (I4)**: `projectStorage.ts` sincroniza metadatos a SQLite (`storageClient.ts`) sin destruir IndexedDB; migración 3.0.1 -> SQLite -> `.jmcp` round-trip validada en `tests/e2e-full-integration.test.mjs`.
  - [x] **F07 (I5)**: `SmartEnginePanel.tsx` montado en `ReferencePanel.tsx` (Key/Chords/Structure, Audio-to-MIDI mono/poly/drums -> `.mid`, Wiener Denoise, Model Manager SHA-256).
  - [x] **F08 (I7)**: `SystemCenter.tsx` separa diagnóstico de solo lectura de `"Aplicar perfil recomendado"` con consentimiento explícito.
  - [x] **F09**: `STATUS.md` e `INTEGRATION_TRACEABILITY.md` separan implementación aislada, integración UI/API, E2E, CI Windows y hardware físico pendiente (**NO-GO**).
  - [x] **F10 (I0)**: `desktop/main.cjs` restaura `SPLASH_MS=15000` (configurable vía `JMC_SPLASH_MS`), validado en `tests/startup.test.cjs`.
- **CI Windows x64 Verde**: Run [`46421440716`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46421440716) (commit `c9f0e4d`, 21m24s, 0 fallos, 0 skipped).
  - Artefacto privado descargable: `atlas-3.2.0-candidate-setup-46421440716` (~651.9 MiB).
  - `JMC_Studio_ATLAS_3.2.0_Setup.exe` SHA-256: `B597D83C5E43A4D158D1D7A4A2263EAB75F411006B4F754A6054B286059FD6C2`.
  - Evidencia CI: `atlas-3.2.0-ci-evidence-46421440716`.
- **Pendiente físico (NO-GO)**: GTX 1050 3 GB NVENC 1080p60 benchmark, Behringer UMC1820 ASIO/WASAPI físico, GUI Win32 VST3 comercial externa, firma Authenticode.
