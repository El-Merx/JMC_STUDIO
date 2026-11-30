# Checklist de Regresión y Benchmarks (`REGRESSION_CHECKLIST.md`)

## Verificación Automatizada (CI + Local)
- [x] `npm run lint` (`tsc --noEmit` exit 0)
- [x] `npm run verify:build` (dos builds Vite 8.3.8 bit-idénticos)
- [x] `npm run test` (0 fallos, 0 skipped en todas las suites TS/JS/CJS/MJS)
- [x] `tests/vst3-host.test.mjs` (13/13: scan, info, PDC 64-sample, automatización real, estado, VSTi 440 Hz, polifonía, crash/abort/hang isolation, NaN sanitization, stream live)
- [x] `tests/signal-core.test.mjs` (9/9: 18 canales UMC1820-shaped, subconjunto armado, PCM24 < 2^-23, overrun honesto con ring pequeño, 0 pérdida con ring 2s, stop limpio)
- [x] `tests/storage-engine.test.mjs` (8/8: WAL/FULL/FK, 6 plantillas, versiones, dedup SHA-256 + relink, `.jmcp` round-trip, zip-slip/zip-bomb rechazados, stream PCM 60 min)
- [x] `tests/velocity-fx-parity.test.mjs` + `tests/native-render.test.mjs` + `experiments/velocity.test.mjs` (22/22: 4K/3600s/AMF, aislamiento `8.1.2 -> pipe -> 8.0.1`, Visual FX, FLAC, proxies/thumbs, `.cube` 3D LUT)
- [x] `tests/signal-dsp-routing.test.mjs` + `tests/long-session-memory.test.mjs` (7/7: 20 DSP reales, BS.1770 LUFS, True Peak 4x, correlación, FFT, detección de ciclos DAG, PDC paralelo sample-exact, sidechain, 8 capas Golden Signal, SIGNAL EDIT II + 100-step undo)
- [x] `tests/smart-engine.test.mjs` (5/5: ModelManager SHA-256, guardia VRAM 3 GB GTX 1050, Key/Chords/Structure, Audio-to-MIDI mono/poly -> `.mid`, Wiener denoiser, MIDI Studio)
- [x] `tests/server-security.test.cjs` + `tests/startup.test.cjs` + `tests/system-center.test.mjs`
- [x] `constructor_setup` Go tests + `tools/nvenc-repair` Go tests + `native/core` Go tests

## Validación Pendiente en Hardware Físico del Propietario (NO-GO)
- [ ] Exportación física 1080p60 / 4K en HP Pavilion Gaming 15 (GTX 1050 3 GB, NVENC API 13.0 con FFmpeg 8.0.1)
- [ ] Grabación simultánea multicanal real con Behringer UMC1820 (ASIO x64 / WASAPI Exclusive)
- [ ] Ventana `IPlugView` Win32 con plugins VST3 comerciales de terceros
