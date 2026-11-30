# HANDOFF — JMC Studio ATLAS 3.2.1 (`engineering/atlas-native-complete`)

- **Rama**: `engineering/atlas-native-complete` (protegidas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`)
- **Candidato previo preservado**: ATLAS `3.2.0` — CI Run `46421440716`, artefacto privado `atlas-3.2.0-candidate-setup-46421440716` (ID `15379799876`, EXE SHA-256 `B597D83C5E43A4D158D1D7A4A2263EAB75F411006B4F754A6054B286059FD6C2`).
- **Estado A01–A08 en ATLAS 3.2.1**:
  - [x] **A01**: `renderMixOfflineAsync` + `vstGraphBridge.ts` + `StudioAudioEngine.ts` + `SignalHostPanel.tsx` (VST3 Track/Bus/Master en Play & Export, PDC exacto sin doble compensación ni PDC fantasma).
  - [x] **A02**: `renderVstiTrackViaHost` + `expandMidiClipForVsti` (CC64 sustain, MIDI sin WAV/cámara, notas reales del proyecto).
  - [x] **A03**: `NativeSignalDevicesPanel.tsx` + `HardwareModal.tsx` + `App.tsx` REC/STOP conectados a `jmc-signal-engine` (WASAPI/ASIO/Multicanal/QA Synthetic).
  - [x] **A04**: `StudioAudioEngine.ts` + `SignalFxRackPanel.tsx` (Buses, Aux, Sidechain, Master DSP, EQ legacy, automatización, paridad Play/Export, avisos explícitos).
  - [x] **A05**: `projectStorage.ts` + `ProjectsModal.tsx` (SQLite WAL esperado sin ocultar errores, reconciliación de biblioteca, `.jmcp` Export/Import).
  - [x] **A06**: `offlineMixRenderer.ts` + `StudioAudioEngine.ts` (lectores O(blockSize) `readBlock` + `ClipRegion` + streaming `skipOutputBuffer`).
  - [x] **A07**: `SmartEnginePanel.tsx` + `ReferencePanel.tsx` + `App.tsx` (aplicación directa de pista MIDI, pista Wiener A/B no destructiva y marcadores de estructura).
  - [x] **A08**: `tests/atlas-321-acceptance.test.mjs` + `tests/electron-ui-e2e.mjs` (CDP nativo contra `electron.exe` instalado en CI Windows).
- **Próximo paso inmediato**: ejecutar CI Windows x64 `3.2.1`, verificar `atlas-3.2.1-candidate-setup-<run_id>` + `electron-ui-e2e.png/json` y registrar hashes finales.
- **Pendiente físico (NO-GO Producción)**: GTX 1050 3 GB NVENC 1080p60/4K, Behringer UMC1820 ASIO/WASAPI físico, GUI Win32 VST3 comercial externa, firma Authenticode.
