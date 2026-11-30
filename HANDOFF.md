# HANDOFF — JMC Studio ATLAS 3.2.0 (`engineering/atlas-native-complete`)

- **Rama**: `engineering/atlas-native-complete` (protegidas: `main`=`6c5fec6`, `baseline-3.0.1`=`6c5fec6`, `audit/3.1.0`=`e50e256`)
- **Último CI Windows x64 verde**: run `46415492781` (commit `ad5ae10`, 154/154 tests, 0 fallos, 0 omitidas)
- **Bloque actual en curso**: Cierre de brechas de integración E2E **F01–F10** (`I0–I10`):
  - [x] **I0 / F10**: Splash 15 s restaurado (`SPLASH_MS=15000`, configurable vía `JMC_SPLASH_MS`), `INTEGRATION_TRACEABILITY.md` y `HANDOFF.md` creados.
  - [ ] **I3 / F01, F04**: Contrato completo de instancias VST3/VSTi en `studio.mjs` + `vstHostClient.ts` + `SignalHostPanel.tsx` en `MixerPanel.tsx` + E2E.
  - [ ] **I2 / F02**: Conectar `signalDspRack.ts`, `signalRoutingGraph.ts`, `lufsCorrelationMeter.ts` y `offlineMixRenderer.ts` en `StudioAudioEngine.ts` + `SignalFxRackPanel.tsx` en `MixerPanel.tsx` + E2E.
  - [ ] **I1 / F03**: Rutas completas de grabación multicanal nativa en `studio.mjs` + `signalCoreClient.ts` + `HardwareModal.tsx` + E2E.
  - [ ] **I4 / F06**: Conectar `storageClient.ts` en `projectStorage.ts` + `ProjectsModal.tsx` + migración 3.0.1/3.1.0 E2E.
  - [ ] **I5, I6, I7 / F05, F07, F08**: `velocityPlan` con paridad Visual FX/AMF en `nativeVideo.ts`, `SmartEnginePanel.tsx` + `PianoRollStudio.tsx`, `ClipTools.tsx` (trim bidireccional, crossfade, gain, normalize, nudge, Undo/Redo), System Center consentido.
  - [ ] **I9, I10**: Batería E2E completa + CI Windows x64 verde + actualización final de documentación.
