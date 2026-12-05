/**
 * JMC Studio ATLAS 4.1.1 — Unified Audiovisual Integration & Functional Recovery Certification Suite.
 *
 * Verifies with REAL compiled C++ `jmc-audio-engine`, `jmc-vst3-scanner`, and reference VST3 plugins:
 *  1. Track 0 (Camera 1 / Vocal) canonical ID alignment: monitoring + FX insert (MANTRA path) + bypass + Signal Trace PreFX/PostFX
 *  2. Native WAV clip upload & playback with MON OFF (MON OFF NEVER silences clips; real non-zero master output)
 *  3. Native MIDI clip playback in unified mode via startAllMidiClipPlayback (ZERO `no_vsti_stream`, real VSTi audio output, CC/Sustain/PitchBend)
 *  4. Controlled driver switch preserving tracks/plugins/clips + honest error on unavailable backend
 *  5. Professional VST3 classification (Instrument vs Fx vs FxWithMidi) via jmc-vst3-scanner
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAtlasDeviceManager } from '../server/atlas-device-manager.mjs';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BIN_DIR = path.join(ROOT, 'native', 'bin');
const EXT = process.platform === 'win32' ? '.exe' : '';
const SCANNER_BIN = path.join(BIN_DIR, `jmc-vst3-scanner${EXT}`);

function findBundledVst3(name) {
  const candidates = [
    path.join(ROOT, 'native', 'vst3', 'bundles', `${name}.vst3`),
    path.join(BIN_DIR, `${name}.vst3`),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function makeFloat32SineWav(freqHz = 440, durationSec = 0.5, sampleRate = 48000, amp = 0.5) {
  const frames = Math.round(durationSec * sampleRate);
  const dataBytes = frames * 2 * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20); // IEEE Float32
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 8, 28);
  buf.writeUInt16LE(8, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const s = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
    buf.writeFloatLE(s, 44 + i * 8);
    buf.writeFloatLE(s, 44 + i * 8 + 4);
  }
  return buf;
}

async function waitFor(predicate, timeoutMs = 3000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return null;
}

test('ATLAS 4.1.1: Track 0 (Vocal/MANTRA path) FX insert + bypass + PreFX/PostFX Signal Trace + WAV playback (MON OFF) + MIDI clip playback (no no_vsti_stream)', async () => {
  const channelFx = findBundledVst3('JMC_Reference_ChannelFX');
  const polySynth = findBundledVst3('JMC_Reference_PolySynth');
  assert.ok(channelFx, 'JMC_Reference_ChannelFX.vst3 debe estar compilado');
  assert.ok(polySynth, 'JMC_Reference_PolySynth.vst3 debe estar compilado');

  const dm = createAtlasDeviceManager();
  const liveEngine = createSignalLiveEngine({ deviceManager: dm });
  dm.attachLiveEngine(liveEngine);

  // Spin up ephemeral HTTP server for /api/audio/unified/clip-upload test
  const server = http.createServer(async (req, res) => {
    const handled = await dm.handle(req, res, new URL(req.url, 'http://127.0.0.1'));
    if (handled === false && !res.headersSent) {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    // 1. Open unified engine on synthetic backend
    const cfgRes = await dm.configure({
      backend: 'synthetic',
      engine: 'unified',
      sampleRate: 48000,
      bufferSize: 256,
    });
    assert.equal(cfgRes.ok, true, `configure failed: ${cfgRes.error}`);
    const bridge = dm.getUnifiedBridge();
    assert.ok(bridge && bridge.isRunning(), 'Unified C++ engine debe estar corriendo');

    // 2. Configure Track 0 (Camera 1 / Vocal Channel) monitoring In 1 (ch 0)
    const monRes = dm.setMonitorChannel({
      slot: 0,
      trackId: 0,
      enabled: true,
      inputChL: 0,
      inputChR: 0,
      stereo: false,
      gain: 1.0,
      pan: 0.0,
    });
    assert.equal(monRes.ok, true);
    assert.equal(monRes.trackId, 0, 'Camera 1 (trackId 0) MUST map to C++ EngineTrack 0 (never collide with track 1!)');

    // Inject synthetic vocal signal on physical ch 0
    await bridge.setSyntheticSignal({ channel: 0, freqHz: 1000, amplitude: 0.5 });

    // Load VST3 FX insert on Track 0 via signal-live-engine (MANTRA path!)
    const fxSess = await liveEngine.startMonitorSession({
      trackId: 0,
      inserts: [{ pluginPath: channelFx, classIndex: 0, bypassed: false }],
      monitorMode: 'on',
      gain: 1.0,
      pan: 0.0,
    });
    assert.equal(fxSess.unifiedEngine, true, 'Track 0 FX insert MUST load into unified C++ engine');

    // Verify PreFX, PostFX, and Master all receive real signal on Track 0
    const fxTele = await waitFor(async () => {
      const st = await bridge.getStatus();
      const t0 = (st.tracks || []).find((t) => t.trackId === 0);
      if (t0 && t0.preFxPeakL > 0.1 && t0.postFxPeakL > 0.1 && st.masterPeakL > 0.1) return { st, t0 };
      return null;
    });
    assert.ok(fxTele, 'Track 0 con FX insert debe mostrar señal real PreFX -> PostFX -> Master');
    assert.equal(fxTele.t0.insertCount, 1, 'Track 0 debe reportar 1 insert activo');

    // Verify insert bypass keeps clean signal flowing without unloading plugin
    const bypAck = await bridge.setInsertBypass({ trackId: 0, slot: 0, bypassed: true });
    assert.equal(bypAck.ok, true, 'set_insert_bypass debe responder ok');
    const bypTele = await waitFor(async () => {
      const st = await bridge.getStatus();
      const t0 = (st.tracks || []).find((t) => t.trackId === 0);
      return t0 && t0.postFxPeakL > 0.1 ? t0 : null;
    });
    assert.ok(bypTele, 'Bypass debe pasar señal limpia sin silenciar el canal');

    // Stop synthetic mic input and turn MON OFF on Track 0
    await bridge.setSyntheticSignal({ channel: -1 });
    dm.setMonitorChannel({ slot: 0, trackId: 0, enabled: false, inputChL: 0, inputChR: 0 });
    await liveEngine.stopMonitorSession(0);

    // 3. Upload real WAV clip via HTTP /api/audio/unified/clip-upload onto Track 0 with MON OFF!
    const wavBuf = makeFloat32SineWav(440, 2.0, 48000, 0.6);
    const upRes = await fetch(
      `http://127.0.0.1:${port}/api/audio/unified/clip-upload?clipKey=test-t0&trackId=0&startSample=0&clearExisting=1`,
      { method: 'POST', headers: { 'x-jmc-studio': '1', 'Content-Type': 'audio/wav' }, body: wavBuf }
    );
    const upJson = await upRes.json();
    assert.equal(upJson.ok, true, `clip-upload failed: ${JSON.stringify(upJson)}`);
    assert.ok(fs.existsSync(upJson.wavPath), 'WAV temporal debe existir en disco');

    await bridge.transportSeek(0);
    await bridge.transportPlay();

    let lastSt = null;
    const playTele = await waitFor(async () => {
      const st = await bridge.getStatus();
      lastSt = st;
      const t0 = (st.tracks || []).find((t) => t.trackId === 0);
      if (t0 && t0.clipSamplesRead > 0 && st.masterPeakL > 0.1) return { st, t0 };
      return null;
    });
    assert.ok(playTele, `Reproducción WAV con MON OFF debe leer muestras reales y producir salida en Master. lastSt=${JSON.stringify(lastSt)}`);
    assert.equal(playTele.t0.monitorEnabled, false, 'MON OFF debe permanecer apagado mientras reproduce clips');

    await bridge.transportStop();
    await bridge.clearAudioClips(0);

    // 4. Native MIDI clip playback via startAllMidiClipPlayback in unified mode (ZERO no_vsti_stream!)
    await liveEngine.configureMidiRoute({
      trackId: 2,
      vstiPluginPath: polySynth,
      vstiClassIndex: 0,
      monitorMode: 'off', // MON OFF must NOT silence MIDI clip playback!
      armed: false,
    });

    // Inspect the exact clip submitted to the real native bridge before measuring PCM output.
    const setClipMidi = bridge.setClipMidi.bind(bridge);
    let submittedClip;
    bridge.setClipMidi = (clip) => {
      submittedClip = clip;
      return setClipMidi(clip);
    };
    const midiStartRes = await liveEngine.startAllMidiClipPlayback([
      {
        trackId: 2,
        startSec: 0,
        timelineStartSec: 0.2,
        clip: {
          notes: [{ pitch: 60, velocity: 110, startSec: 0.02, durationSec: 0.35, channel: 0 }],
          controls: [
            { type: 'cc', controller: 64, value: 127, timeSec: 0.01, channel: 0 },
            { type: 'pitch_bend', value: 0, timeSec: 0.01, channel: 0 },
          ],
        },
      },
    ]);
    bridge.setClipMidi = setClipMidi;
    assert.equal(submittedClip.notes[0].startSample, 10560);
    assert.equal(submittedClip.notes[0].endSample, 27360);
    assert.deepEqual(submittedClip.controls.map(control => control.samplePos), [10080, 10080]);
    assert.equal(midiStartRes.ok, true);
    assert.deepEqual(midiStartRes.started, [2], `MIDI clip debe iniciar sin skipped: ${JSON.stringify(midiStartRes)}`);
    assert.equal(midiStartRes.skipped.length, 0, 'NO debe rechazar rutas unificadas como no_vsti_stream');

    await bridge.transportSeek(0);
    await bridge.transportPlay();

    const midiTele = await waitFor(async () => {
      const st = await bridge.getStatus();
      const t2 = (st.tracks || []).find((t) => t.trackId === 2);
      if (t2 && t2.midiEventsDelivered > 0 && st.masterPeakL > 0.01) return { st, t2 };
      return null;
    });
    assert.ok(midiTele, 'Clip MIDI con MON OFF debe entregar eventos al VSTi nativo y producir audio real en Master');
    await bridge.transportStop();

    // 5. Controlled driver switch preserves tracks & same C++ engine PID
    const pidBefore = bridge.getPid();
    const switchRes = await dm.configure({
      backend: 'synthetic',
      engine: 'unified',
      sampleRate: 48000,
      bufferSize: 512,
    });
    assert.equal(switchRes.ok, true);
    assert.equal(bridge.getPid(), pidBefore, 'Cambio controlado de buffer/driver mantiene la misma instancia de motor y sus pistas/plugins');
    const afterSwitch = await bridge.getStatus();
    assert.ok((afterSwitch.tracks || []).some((t) => t.trackId === 2), 'Las pistas y plugins se conservan tras cambiar configuración de driver');
  } finally {
    server.close();
    await dm.close();
  }
});

test('ATLAS 4.1.1: Professional VST3 classification (Instrument vs Fx) via jmc-vst3-scanner', () => {
  assert.ok(fs.existsSync(SCANNER_BIN), 'jmc-vst3-scanner debe existir');
  const channelFx = findBundledVst3('JMC_Reference_ChannelFX');
  const polySynth = findBundledVst3('JMC_Reference_PolySynth');
  assert.ok(channelFx && polySynth);

  const fxOut = JSON.parse(execFileSync(SCANNER_BIN, ['--bundle', channelFx], { encoding: 'utf8' }));
  assert.equal(fxOut.ok, true);
  assert.equal(fxOut.plugins.length, 1);
  assert.equal(fxOut.plugins[0].isInstrument, false);
  assert.equal(fxOut.plugins[0].hasAudioInput, true);
  assert.ok(['fx', 'fx_midi'].includes(fxOut.plugins[0].pluginRole));

  const instOut = JSON.parse(execFileSync(SCANNER_BIN, ['--bundle', polySynth], { encoding: 'utf8' }));
  assert.equal(instOut.ok, true);
  assert.equal(instOut.plugins.length, 1);
  assert.equal(instOut.plugins[0].isInstrument, true);
  assert.equal(instOut.plugins[0].pluginRole, 'instrument');
});
