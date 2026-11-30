# HANDOFF — JMC Studio ATLAS 3.2.2 SIGNAL LIVE (`engineering/atlas-native-complete`)

- **Rama**: `engineering/atlas-native-complete` (protegidas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Candidato previo preservado**: ATLAS `3.2.1` — Run `46434526998`, artefacto `atlas-3.2.1-candidate-setup-46434526998` (ID `15387502688`, EXE SHA-256 `F34DEF7C2453D1560D7D09DBBEC7CD09019715D9FF0E8F0DE87DFD3BA7E3853C`).
- **Estado LIVE-01..LIVE-08**:
  - [x] **LIVE-01**: `ChannelInsertRack.tsx` + `PluginBrowserDrawer.tsx` integrados en `MixerPanel.tsx` (Track + Master).
  - [x] **LIVE-02**: `server/vst-catalog.mjs` + `server/vst-host-api.mjs` + `tests/vst-catalog-100.test.mjs` (102 candidatos mixtos OK).
  - [x] **LIVE-03**: `server/signal-live-engine.mjs` + `server/signal-live-api.mjs` + `tests/signal-live-322.test.mjs` (live VST3 monitor + dry RAW WAV OK).
  - [x] **LIVE-04**: `MidiLivePanel.tsx` + `/api/live/midi/*` + `tests/signal-live-322.test.mjs` (2 controladores simultáneos, 0 cruce, hotplug Panic, grabación MIDI OK).
  - [x] **LIVE-05**: `server/storage-manager.mjs` + `StorageManagerPanel.tsx` + `tests/signal-live-322.test.mjs` (telemetría disco, migración SHA-256 + origen intacto, limpieza caché OK).
  - [x] **LIVE-06/07/08**: `tests/electron-ui-e2e.mjs` ampliado, versión `3.2.2`, pendiente run verde de CI Windows x64.
