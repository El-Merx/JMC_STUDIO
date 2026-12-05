/**
 * Fase 3 — Unified C++ Audio Engine (`jmc-audio-engine`) Gate Verification Suite.
 *
 * Verifies 100% real execution inside `jmc-audio-engine` (zero PCM samples over Node.js):
 *  1. JSON control plane + 30 Hz telemetry with monotonic `absSamplePos`.
 *  2. Strict UMC1820 Mono Isolation: Track 1 on Mono In 1 (ch 0) with MON ON,
 *     signal injected ONLY on In 2 (ch 1) -> Track 1 peak === 0.0 exact!
 *  3. Independent MON / REC / MUTE contract: MON OFF mutes live mic while clip playback
 *     remains audible; MUTE ON always silences track output.
 *  4. Real VSTi (`JMC_Reference_PolySynth.vst3`) + Real VST3 Insert (`JMC_Reference_ChannelFX.vst3`,
 *     64-sample latency) + automatic PDC alignment (`pdcDelaySamples === 64` on faster track).
 *  5. Synchronized Overdub & One-Time Latency Trim via SPSC ring buffer + dedicated disk thread:
 *     loopback pulse measures exact delay, `startRecordingAt` captures Track 2 DRY while Track 1
 *     plays impulse clip, and cross-correlation residual is < 1.0 ms (<= 48 samples @ 48 kHz).
 *  6. Offline WAV bounce (`render_offline_wav`) in Float32 & PCM24 using the exact same graph,
 *     plugins, faders, pans, and PDC.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createUnifiedEngineBridge } from '../server/unified-engine-bridge.mjs';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BUNDLES_DIR = path.join(ROOT, 'native', 'vst3', 'bundles');
const SYNTH_BUNDLE = path.join(BUNDLES_DIR, 'JMC_Reference_PolySynth.vst3');
const FX_BUNDLE = path.join(BUNDLES_DIR, 'JMC_Reference_ChannelFX.vst3');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function readMonoFloat32Wav(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  const audioFormat = buf.readUInt16LE(20);
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const bits = buf.readUInt16LE(34);
  const dataBytes = buf.readUInt32LE(40);
  assert.equal(audioFormat, 3, 'Expected IEEE Float32 WAV');
  assert.equal(bits, 32);
  const frameCount = Math.floor(dataBytes / (channels * 4));
  const samples = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    samples[i] = buf.readFloatLE(44 + i * channels * 4);
  }
  return { sampleRate, channels, samples };
}

function wavRmsDb(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  const audioFormat = buf.readUInt16LE(20);
  const channels = buf.readUInt16LE(22);
  const bits = buf.readUInt16LE(34);
  const dataBytes = buf.readUInt32LE(40);
  let sumSq = 0;
  let count = 0;
  if (audioFormat === 3 && bits === 32) {
    const n = Math.floor(dataBytes / 4);
    for (let i = 0; i < n; i++) {
      const s = buf.readFloatLE(44 + i * 4);
      sumSq += s * s;
    }
    count = n;
  } else if (audioFormat === 1 && bits === 24) {
    const n = Math.floor(dataBytes / 3);
    for (let i = 0; i < n; i++) {
      const off = 44 + i * 3;
      let v = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16);
      if (v & 0x800000) v |= ~0xffffff;
      const s = v / 8388608;
      sumSq += s * s;
    }
    count = n;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, count));
  return rms <= 1e-9 ? -120 : 20 * Math.log10(rms);
}

test('Fase 3: Node RT mixing is completely bypassed when unifiedEngineActive is enabled', async () => {
  const live = createSignalLiveEngine();
  live.setUnifiedEngineActive(true);
  assert.equal(live.isUnifiedEngineActive(), true);
  const res = await live.renderRealtimeMasterBlock(256);
  assert.equal(res.bypassedForUnifiedEngine, true);
  assert.equal(res.frames, 0);
  await live.shutdown();
});

test('Fase 3: Strict UMC1820 Mono Isolation (In 2 ch 1 injected -> Track 1 Mono In 1 ch 0 peak === 0.0)', async () => {
  const bridge = createUnifiedEngineBridge();
  assert.equal(bridge.isAvailable(), true, `Missing ${bridge.binaryPath}`);
  try {
    await bridge.start();
    const open = await bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128, inputChannels: 8 });
    assert.equal(open.ok, true);

    // Track 1: Mono In 1 (ch 0), MON ON
    await bridge.configureTrack({
      trackId: 1,
      kind: 'audio',
      inputEnabled: true,
      stereo: false,
      chL: 0,
      chR: 1,
      monitorEnabled: true,
      muted: false,
      gain: 1.0,
    });
    // Track 2: Mono In 2 (ch 1), MON ON (control track proving signal IS present on ch 1)
    await bridge.configureTrack({
      trackId: 2,
      kind: 'audio',
      inputEnabled: true,
      stereo: false,
      chL: 1,
      chR: 1,
      monitorEnabled: true,
      muted: false,
      gain: 1.0,
    });

    // Inject 1 kHz sine ONLY on physical In 2 (ch 1)
    await bridge.setSyntheticSignal({ channel: 1, freqHz: 1000, amplitude: 0.7, loopbackWire: false });
    await wait(120);

    const st = await bridge.getStatus();
    const t1 = st.tracks.find((t) => t.trackId === 1);
    const t2 = st.tracks.find((t) => t.trackId === 2);
    assert.ok(t1 && t2);
    assert.equal(t1.peakL, 0, `Track 1 (Mono ch 0) must have exact 0.0 bleed from ch 1, got ${t1.peakL}`);
    assert.equal(t1.peakR, 0, `Track 1 (Mono ch 0) must have exact 0.0 bleed from ch 1, got ${t1.peakR}`);
    assert.ok(t2.peakL > 0.3, `Control Track 2 (Mono ch 1) must hear injected signal, got ${t2.peakL}`);

    // Verify MUTE ON silences Track 2 completely
    await bridge.configureTrack({
      trackId: 2,
      kind: 'audio',
      inputEnabled: true,
      stereo: false,
      chL: 1,
      chR: 1,
      monitorEnabled: true,
      muted: true,
      gain: 1.0,
    });
    await wait(80);
    const stMuted = await bridge.getStatus();
    const t2Muted = stMuted.tracks.find((t) => t.trackId === 2);
    assert.equal(t2Muted.peakL, 0, 'Muted track must output exact 0.0');
  } finally {
    await bridge.stop();
  }
});

test('Fase 3: Real VSTi + VST3 Insert + automatic PDC + Offline WAV bounce (Float32 & PCM24)', async () => {
  const bridge = createUnifiedEngineBridge();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-f3-bounce-'));
  try {
    await bridge.start();
    await bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 256, inputChannels: 4 });

    // Track 1: VSTi Instrument (0 latency)
    await bridge.configureTrack({ trackId: 1, kind: 'instrument', monitorEnabled: false, gain: 1.0 });
    const l1 = await bridge.loadPlugin({ trackId: 1, isInstrument: true, path: SYNTH_BUNDLE, classIndex: 0 });
    assert.equal(l1.ok, true, `Failed loading PolySynth: ${l1.error}`);

    // Track 2: Audio track with ChannelFX insert (64 samples latency)
    await bridge.configureTrack({ trackId: 2, kind: 'audio', monitorEnabled: false, gain: 1.0 });
    const l2 = await bridge.loadPlugin({ trackId: 2, isInstrument: false, slot: 0, path: FX_BUNDLE, classIndex: 0 });
    assert.equal(l2.ok, true, `Failed loading ChannelFX: ${l2.error}`);

    const st = await bridge.getStatus();
    const t1 = st.tracks.find((t) => t.trackId === 1);
    const t2 = st.tracks.find((t) => t.trackId === 2);
    assert.equal(st.maxGraphLatencySamples, 64, 'Max graph latency must be 64 samples from ChannelFX');
    assert.equal(t2.latencySamples, 64);
    assert.equal(t2.pdcDelaySamples, 0);
    assert.equal(t1.pdcDelaySamples, 64, 'Faster Track 1 must be PDC-delayed by 64 samples to align with Track 2');

    // Program a MIDI clip on Track 1 (even with monitorEnabled === false, clip playback MUST sound!)
    await bridge.setClipMidi({
      trackId: 1,
      notes: [{ startSample: 0, endSample: 20000, channel: 0, pitch: 60, velocity: 0.9 }],
    });

    // Render offline WAV Float32 and PCM24 using the EXACT same C++ graph & VST3 instances
    const wav32 = path.join(tmpDir, 'mix-f32.wav');
    const wav24 = path.join(tmpDir, 'mix-pcm24.wav');
    const r32 = await bridge.renderOfflineWav({ outPath: wav32, startSec: 0, endSec: 0.5, pcm24: false });
    const r24 = await bridge.renderOfflineWav({ outPath: wav24, startSec: 0, endSec: 0.5, pcm24: true });
    assert.equal(r32.ok, true);
    assert.equal(r24.ok, true);

    const db32 = wavRmsDb(wav32);
    const db24 = wavRmsDb(wav24);
    assert.ok(db32 > -40, `Expected audible Float32 offline bounce (> -40 dBFS), got ${db32.toFixed(2)} dBFS`);
    assert.ok(db24 > -40, `Expected audible PCM24 offline bounce (> -40 dBFS), got ${db24.toFixed(2)} dBFS`);
    assert.ok(Math.abs(db32 - db24) < 0.2, `Float32 (${db32}) and PCM24 (${db24}) bounces must match`);
  } finally {
    await bridge.stop();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Fase 3: Loopback calibration + synchronized Overdub SPSC capture with < 1 ms residual alignment', async () => {
  const bridge = createUnifiedEngineBridge();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-f3-overdub-'));
  try {
    await bridge.start();
    // Loopback backend with 256-sample physical roundtrip latency
    await bridge.openDevice({ backend: 'loopback', sampleRate: 48000, blockSize: 128, inputChannels: 4 });
    await bridge.setSyntheticSignal({ channel: -1, loopbackWire: true, loopbackDelaySamples: 256 });
    await bridge.transportPlay();

    // 1. Measure loopback roundtrip latency via loopback_pulse
    await bridge.loopbackPulse(0);
    let measured = -1;
    for (let i = 0; i < 40; i++) {
      await wait(25);
      const st = await bridge.getStatus();
      if (st.loopback?.completed) {
        measured = st.loopback.measuredSamples;
        break;
      }
    }
    assert.ok(measured >= 128 && measured <= 512, `Expected real loopback measurement near 256+block, got ${measured}`);
    await bridge.setLatencyComp(measured);

    // 2. Track 1 plays impulse at sample 2000; Track 2 records DRY from Mono In 1 (ch 0) with MON OFF
    await bridge.configureTrack({ trackId: 1, kind: 'audio', monitorEnabled: false, recArmed: false, gain: 1.0 });
    await bridge.setClipImpulse({ trackId: 1, startSample: 0, lengthSamples: 24000, impulseAt: 2000, amplitude: 0.9 });

    await bridge.configureTrack({
      trackId: 2,
      kind: 'audio',
      inputEnabled: true,
      stereo: false,
      chL: 0,
      chR: 0,
      recArmed: true,
      monitorEnabled: false,
      gain: 1.0,
    });

    const startRec = await bridge.startRecordingAt(0, tmpDir);
    assert.equal(startRec.ok, true);
    await wait(350);
    const stopRec = await bridge.stopRecording();
    assert.equal(stopRec.ok, true);
    assert.equal(stopRec.files.length, 1);
    assert.equal(stopRec.files[0].overruns, 0, 'SPSC recording ring must have 0 overruns');
    assert.equal(stopRec.files[0].framesTrimmed, measured, 'Compensated latency must be trimmed EXACTLY ONCE');

    // 3. Locate impulse peak in captured Track 2 WAV and verify alignment residual < 1.0 ms (<= 48 samples @ 48 kHz)
    const wav = readMonoFloat32Wav(stopRec.files[0].filePath);
    let peakIdx = -1;
    let peakVal = 0;
    for (let i = 0; i < wav.samples.length; i++) {
      const a = Math.abs(wav.samples[i]);
      if (a > peakVal) {
        peakVal = a;
        peakIdx = i;
      }
    }
    assert.ok(peakVal > 0.25, `Captured loopback impulse must be clearly detected, got peak=${peakVal}`);
    const residualSamples = Math.abs(peakIdx - 2000);
    const residualMs = (residualSamples * 1000) / 48000;
    assert.ok(
      residualSamples <= 48,
      `Overdub residual must be <= 48 samples (< 1.0 ms), got ${residualSamples} samples (${residualMs.toFixed(3)} ms, peakIdx=${peakIdx})`
    );
  } finally {
    await bridge.stop();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Canvas native rack routes bus and Master VST3, preserves dry monitoring on rejected edits, and compensates parallel paths', async () => {
  const bridge = createUnifiedEngineBridge();
  const live = createSignalLiveEngine({
    deviceManager: {
      getDeviceSession: () => ({ owner: 'unified', driverOpened: true }),
      getUnifiedBridge: () => bridge,
    },
  });
  const ok = async operation => {
    const result = await operation;
    assert.equal(result.ok, true, result.error);
    return result;
  };
  const measured = async () => {
    await wait(55);
    return bridge.getStatus();
  };
  try {
    await bridge.start();
    await ok(bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 256, inputChannels: 2 }));
    live.setUnifiedEngineActive(true);
    live.setBuses([{ id: 'bus-2', name: 'Bus de prueba' }]);
    await live.syncNativeBuses();
    await ok(bridge.configureTrack({ trackId: 1, kind: 'audio', inputEnabled: true, chL: 0, chR: 0, monitorEnabled: true, outputBusId: 'bus-2' }));
    await ok(bridge.configureTrack({ trackId: 2, kind: 'audio', inputEnabled: true, chL: 1, chR: 1, monitorEnabled: true }));
    await ok(bridge.setSyntheticSignal({ channel: 0, freqHz: 440, amplitude: 0.25 }));
    const dry = await measured();
    assert.ok(dry.masterPeakL > 0.1);

    const fx = { path: FX_BUNDLE, classIndex: 0, params: { 0: -6.0206 } };
    live.setBuses([{ id: 'bus-2', rack: [{ id: 'bus-fx', ...fx }] }]);
    await live.syncNativeBuses();
    const withBus = await measured();
    assert.equal(withBus.tracks.find(track => track.trackId === 2).pdcDelaySamples, 64);
    assert.ok(Math.abs(withBus.masterPeakL / dry.masterPeakL - 0.5) < 0.03, JSON.stringify(withBus));

    live.setMasterMix({ rack: [{ id: 'master-fx', ...fx }] });
    await live.syncNativeBuses();
    const both = await measured();
    assert.equal(both.maxGraphLatencySamples, 128);
    assert.ok(Math.abs(both.masterPeakL / dry.masterPeakL - 0.25) < 0.03);

    const before = await ok(bridge.captureRackState({ busId: 'bus-2', instanceId: 'bus-fx' }));
    assert.ok(before.stateBase64);
    const editors = new Map();
    if (process.platform === 'win32') {
      for (const [busId, instanceId] of [['bus-2', 'bus-fx'], ['master', 'master-fx']]) {
        const editor = await ok(bridge.openRackEditor({ busId, instanceId }));
        assert.match(editor.hwnd, /^[1-9]\d*$/);
        editors.set(busId, editor.hwnd);
      }
    }
    const gain = { id: 'bus-gain', dspType: 'gain', params: { gainDb: -6.0206 } };
    const saturator = { id: 'master-drive', dspType: 'saturation', params: { drive: 30, bias: 0 } };
    live.setBuses([{ id: 'bus-2', rack: [gain, { id: 'bus-fx', ...fx }] }]);
    live.setMasterMix({ rack: [saturator, { id: 'master-fx', ...fx }] });
    await live.syncNativeBuses();
    const driveFirst = await measured();
    assert.equal(driveFirst.maxGraphLatencySamples, 128);
    live.setMasterMix({ rack: [{ id: 'master-fx', ...fx }, saturator] });
    await live.syncNativeBuses();
    const driveLast = await measured();
    assert.ok(driveLast.masterPeakL > driveFirst.masterPeakL * 1.2);
    const after = await ok(bridge.captureRackState({ busId: 'bus-2', instanceId: 'bus-fx' }));
    assert.equal(after.stateBase64, before.stateBase64);
    assert.ok((await ok(bridge.captureRackState({ busId: 'master', instanceId: 'master-fx' }))).stateBase64);
    for (const [busId, hwnd] of editors) {
      const instanceId = busId === 'master' ? 'master-fx' : 'bus-fx';
      assert.equal((await ok(bridge.openRackEditor({ busId, instanceId }))).hwnd, hwnd);
      await ok(bridge.closeRackEditor({ busId, instanceId }));
    }
    live.setMasterMix({ rack: [{ id: 'master-fx', ...fx }, { ...saturator, wet: 0 }] });
    await live.syncNativeBuses();
    assert.ok(Math.abs((await measured()).masterPeakL / dry.masterPeakL - 0.125) < 0.03);
    live.setBuses([{ id: 'bus-2', rack: [{ id: 'bus-fx', ...fx }, { ...gain, params: { gainDb: 0 } }] }]);
    await live.syncNativeBuses();
    assert.ok(Math.abs((await measured()).masterPeakL / dry.masterPeakL - 0.25) < 0.03);

    const rejected = await bridge.configureBusVstRack('master', [{ id: 'invalid', path: SYNTH_BUNDLE }]);
    assert.equal(rejected.ok, false);
    assert.ok(Math.abs((await measured()).masterPeakL / dry.masterPeakL - 0.25) < 0.03);

    live.setMasterMix({ rack: [{ id: 'master-fx', ...fx, bypassed: true }] });
    await live.syncNativeBuses();
    assert.equal((await measured()).maxGraphLatencySamples, 64);
    live.setBuses([]);
    await live.syncNativeBuses();
    const removed = await measured();
    assert.equal(removed.buses.length, 0);
    assert.ok(Math.abs(removed.masterPeakL / dry.masterPeakL - Math.SQRT2) < 0.03);
  } finally {
    await bridge.stop();
  }
});


test('PDC dynamic: native delay history exact through zero, wrap, reset and changing delays', () => {
  const bin = path.join(ROOT, 'native', 'bin', 'jmc-vst3-unified-test' + (process.platform === 'win32' ? '.exe' : ''));
  const out = execFileSync(bin, ['--pdc-only'], { encoding: 'utf8', timeout: 30000 });
  assert.match(out, /PDC_DYNAMIC_HISTORY_PASS/);
});

test('PDC dynamic: actual VST3 kLatencyChanged during play, bypass and offline impulse alignment', async () => {
  const bridge = createUnifiedEngineBridge();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-dynamic-pdc-'));
  const ok = async result => {
    const value = await result;
    assert.equal(value.ok, true, JSON.stringify(value));
    return value;
  };
  const fixture = path.join(ROOT, 'native', 'vst3', 'test-bundles', 'JMC_Latency_Test_Plugin.vst3');
  const verify = async expected => {
    let st;
    for (let i = 0; i < 80; i++) {
      st = await bridge.getStatus();
      const t1 = st.tracks.find(t => t.trackId === 1);
      const t2 = st.tracks.find(t => t.trackId === 2);
      if (st.playing && st.maxGraphLatencySamples === expected &&
          t1?.pdcDelaySamples === expected && t2?.latencySamples === expected &&
          t2?.pdcDelaySamples === 0) return;
      await wait(25);
    }
    assert.fail('Dynamic latency was not propagated: ' + JSON.stringify(st));
  };
  const restore = async normalized => {
    // Reference PluginBase JMC1 state: magic, parameter count, normalized double.
    const bytes = Buffer.alloc(16);
    bytes.writeUInt32LE(0x434D4A31, 0);
    bytes.writeUInt32LE(1, 4);
    bytes.writeDoubleLE(normalized, 8);
    await ok(bridge.applyPluginState({ trackId: 2, isInstrument: false, slot: 0, stateBase64: bytes.toString('base64') }));
  };
  try {
    await bridge.start();
    await ok(bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128, inputChannels: 2 }));
    for (const trackId of [1, 2])
      await ok(bridge.configureTrack({ trackId, kind: 'audio', monitorEnabled: false, gain: 1 }));
    await ok(bridge.loadPlugin({ trackId: 2, isInstrument: false, slot: 0, path: fixture, classIndex: 0 }));
    await ok(bridge.transportPlay());
    await verify(0);
    await restore(0.5);
    await verify(64);
    await restore(1);
    await verify(128);
    await ok(bridge.setInsertBypass({ trackId: 2, slot: 0, bypassed: true }));
    await verify(0);
    await ok(bridge.setInsertBypass({ trackId: 2, slot: 0, bypassed: false }));
    await verify(128);
    await restore(0);
    await verify(0);
    await restore(1);
    await verify(128);
    await ok(bridge.transportStop());
    for (const trackId of [1, 2])
      await ok(bridge.setClipImpulse({ trackId, startSample: 0, lengthSamples: 4800, impulseAt: 1000, amplitude: 0.25 }));
    const outPath = path.join(tmpDir, 'aligned.wav');
    await ok(bridge.renderOfflineWav({ outPath, startSec: 0, endSec: 0.1, pcm24: false }));
    const wav = readMonoFloat32Wav(outPath);
    const nonzero = Array.from(wav.samples.keys()).filter(i => Math.abs(wav.samples[i]) > 1e-6);
    assert.deepEqual(nonzero, [1128, 1129, 1130, 1131], 'Both paths must meet at the same four impulse samples');
  } finally {
    await bridge.stop();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});


test('Capture ring: native contiguous copy preserves PCM, overrun count, wrap and concurrent ordering', () => {
  const bin = path.join(ROOT, 'native', 'bin', 'jmc-vst3-unified-test' + (process.platform === 'win32' ? '.exe' : ''));
  const out = execFileSync(bin, ['--capture-ring-only'], { encoding: 'utf8', timeout: 30000 });
  assert.match(out, /CAPTURE_RING_PASS/);
});

test('Track DSP: all native processors affect recorded clips with input monitor off', async () => {
  const bridge = createUnifiedEngineBridge();
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-track-dsp-'));
  try {
    const ok = async command => {
      const result = await command;
      assert.equal(result.ok, true, result.error);
    };
    await bridge.start();
    await ok(bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128 }));
    await ok(bridge.configureTrack({ trackId: 1, kind: 'audio', monitorEnabled: false, gain: 1 }));
    await ok(bridge.setClipImpulse({ trackId: 1, startSample: 0, lengthSamples: 4800, impulseAt: 1000, amplitude: 0.5 }));
    const bounce = async name => {
      const outPath = path.join(directory, name + '.wav');
      await ok(bridge.renderOfflineWav({ outPath, startSec: 0, endSec: 0.1 }));
      return readMonoFloat32Wav(outPath).samples;
    };
    const dry = await bounce('dry');
    assert.ok(dry[1000] > 0.3);
    assert.ok(dry.subarray(1004).every(sample => sample === 0));
    const setReverb = (id, preDelayMs) => ok(bridge.sendCommand({
      cmd: 'configure_track_dsp_rack', trackId: 1,
      inserts: [{ id, dspType: 'reverb', wet: 1, params: { roomSize: 0.8, preDelayMs } }],
    }));
    await setReverb('verb', 0);
    const wet = await bounce('wet');
    assert.equal(wet[1000], 0);
    const firstReflection = wet.findIndex(sample => Math.abs(sample) > 0.0001);
    assert.ok(firstReflection > 1004);
    await setReverb('verb-fresh', 20);
    const predelay = await bounce('predelay');
    assert.equal(predelay.findIndex(sample => Math.abs(sample) > 0.0001), firstReflection + 960);
    await ok(bridge.sendCommand({ cmd: 'configure_track_dsp_rack', trackId: 1, inserts: [] }));
    assert.deepEqual(await bounce('bypass'), dry);
    for (const [dspType, params] of [
      ['parametric_eq', { midFreq: 1200, midGain: 12, midQ: 1.2 }],
      ['compressor', { threshold: -48, ratio: 20, attackMs: 0.5 }],
      ['delay', { timeMs: 20, feedback: 0, pingPong: 0 }],
      ['noise_gate', { threshold: -6, rangeDb: -80, releaseMs: 15 }],
      ['de_esser', { freq: 6500, threshold: -42, amount: 18 }],
      ['limiter', { ceilingDb: -6, driveDb: 12 }],
      ['graphic_eq', { b1k: 9 }],
      ['hpf', { freq: 180 }],
      ['lpf', { freq: 1800 }],
      ['expander', { threshold: -4, ratio: 6 }],
      ['chorus', { depthMs: 7 }],
      ['flanger', { depthMs: 4 }],
      ['phaser', { feedback: 0.6 }],
      ['saturation', { drive: 12 }],
      ['distortion', { drive: 20 }],
      ['transient_shaper', { attack: 90 }],
      ['phase_control', { invertL: 1 }],
      ['gain', { gainDb: -6 }],
    ]) {
      await ok(bridge.sendCommand({
        cmd: 'configure_track_dsp_rack', trackId: 1,
        inserts: [{ id: dspType, dspType, params, wet: 1 }],
      }));
      const processed = await bounce(dspType);
      assert.ok(processed.every(Number.isFinite), `${dspType} must produce finite samples`);
      assert.ok(processed.some((sample, frame) => Math.abs(sample - dry[frame]) > 0.0001), `${dspType} must affect the recorded impulse`);
    }

    const asymmetric = await fsp.readFile(path.join(directory, 'dry.wav'));
    for (let offset = 48; offset < asymmetric.length; offset += 8) asymmetric.writeFloatLE(0, offset);
    const inputPath = path.join(directory, 'asymmetric.wav');
    await fsp.writeFile(inputPath, asymmetric);
    await ok(bridge.loadAudioClip({ trackId: 1, clipId: 'asymmetric', wavPath: inputPath, startSample: 0, clearExisting: true }));
    await ok(bridge.sendCommand({ cmd: 'configure_track_dsp_rack', trackId: 1, inserts: [] }));
    const leftOnly = await bounce('left-only');
    await ok(bridge.sendCommand({
      cmd: 'configure_track_dsp_rack', trackId: 1,
      inserts: [{ id: 'width', dspType: 'stereo_width', params: { width: 0 }, wet: 1 }],
    }));
    const narrowed = await bounce('narrowed');
    assert.ok(leftOnly[1000] > 0.1);
    assert.ok(Math.abs(narrowed[1000] / leftOnly[1000] - 0.5) < 0.01);

  } finally {
    await bridge.stop();
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('Native VST3 remains on clip playback with the input monitor off', async () => {
  const bridge = createUnifiedEngineBridge();
  const live = createSignalLiveEngine({
    deviceManager: {
      getDeviceSession: () => ({ owner: 'unified', driverOpened: true }),
      getUnifiedBridge: () => bridge,
    },
  });
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-track-vst-'));
  try {
    live.setUnifiedEngineActive(true);
    await bridge.start();
    assert.ok((await bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128 })).ok);
    assert.ok((await live.startMonitorSession({
      trackId: 1, pluginPath: FX_BUNDLE, instanceId: 'fx', monitorMode: 'on',
    })).ok);
    assert.ok((await bridge.setClipImpulse({ trackId: 1, startSample: 0, lengthSamples: 4800, impulseAt: 1000, amplitude: 0.5 })).ok);
    const bounce = async name => {
      const outPath = path.join(directory, name + '.wav');
      assert.ok((await bridge.renderOfflineWav({ outPath, startSec: 0, endSec: 0.1 })).ok);
      return Math.max(...readMonoFloat32Wav(outPath).samples.map(Math.abs));
    };
    const before = await bounce('on');
    assert.ok(before > 0.3, String(before));
    await live.syncMonitorParams(1, { monitorMode: 'off', instanceId: 'fx', params: { 0: -6.02 } });
    const after = await bounce('off');
    assert.ok(Math.abs(after / before - 0.5) < 0.02, `before=${before}, after=${after}`);
    await live.syncMonitorParams(1, { instanceId: 'fx', dryWet: 50 });
    const half = await bounce('half-wet');
    assert.ok(Math.abs(half / before - 0.75) < 0.02, 'Latency-aligned dry/wet must sum at one sample');
    assert.equal(readMonoFloat32Wav(path.join(directory,'half-wet.wav')).samples.findIndex(x=>Math.abs(x)>0.1),1064);
    assert.equal((await bridge.getStatus()).maxGraphLatencySamples,64);
    await live.syncMonitorParams(1, { instanceId: 'fx', dryWet: 0 });
    assert.ok(Math.abs((await bounce('zero-wet')) - before) < 0.001);
    assert.equal(readMonoFloat32Wav(path.join(directory,'zero-wet.wav')).samples.findIndex(x=>Math.abs(x)>0.1),1000);
    assert.equal((await bridge.getStatus()).maxGraphLatencySamples,0);
    await live.syncMonitorParams(1, { instanceId: 'fx', dryWet: 100 });
    assert.ok(Math.abs((await bounce('full-wet')) - after) < 0.001);
    await live.syncMonitorParams(1, { instanceId: 'fx', bypassed: true });
    assert.ok(Math.abs((await bounce('bypassed')) - before) < 0.001);
  } finally {
    await live.shutdown();
    await bridge.stop();
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('Low latency bypasses a delayed insert only on live input and keeps it in the bounce', async () => {
  const bridge = createUnifiedEngineBridge();
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-monitor-latency-'));
  const ok = async operation => {
    const result = await operation;
    assert.equal(result.ok, true, result.error);
  };
  try {
    await bridge.start();
    await ok(bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 32, inputChannels: 2 }));
    await ok(bridge.configureTrack({ trackId: 1, kind: 'audio', inputEnabled: true, chL: 0, monitorEnabled: true }));
    const fixture = path.join(ROOT, 'native', 'vst3', 'test-bundles', 'JMC_Latency_Test_Plugin.vst3');
    await ok(bridge.loadPlugin({ trackId: 1, isInstrument: false, slot: 0, path: fixture, classIndex: 0 }));
    const state = Buffer.alloc(16);
    state.writeUInt32LE(0x434D4A31, 0);
    state.writeUInt32LE(1, 4);
    state.writeDoubleLE(1, 8);
    await ok(bridge.applyPluginState({ trackId: 1, isInstrument: false, slot: 0, stateBase64: state.toString('base64') }));
    await ok(bridge.sendCommand({ cmd: 'set_low_latency_monitor', enabled: true }));
    const assertMask = async mask => {
      for (let attempt = 0; attempt < 40; attempt++) {
        const track = (await bridge.getStatus()).tracks.find(track => track.trackId === 1);
        if (track?.lowLatencySkippedMask === mask) return;
        await wait(10);
      }
      assert.fail(`Expected active low-latency bypass mask ${mask}`);
    };
    await assertMask(1);
    await ok(bridge.setClipImpulse({ trackId: 1, startSample: 0, lengthSamples: 4800, impulseAt: 1000, amplitude: 0.5 }));
    const outPath = path.join(directory, 'mix.wav');
    await ok(bridge.renderOfflineWav({ outPath, startSec: 0, endSec: 0.1 }));
    assert.equal(readMonoFloat32Wav(outPath).samples.findIndex(sample => sample > 0.1), 1128);
    await ok(bridge.transportPlay());
    await assertMask(0);
  } finally {
    await bridge.stop();
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('Native hybrid track: recorded PCM and real VSTi both reach the master with monitor off', async () => {
  const bridge = createUnifiedEngineBridge();
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-hybrid-source-'));
  const ok = async command => {
    const result = await command;
    assert.equal(result.ok, true, JSON.stringify(result));
  };
  try {
    await bridge.start();
    await ok(bridge.openDevice({backend:'synthetic',sampleRate:48000,blockSize:128}));
    await ok(bridge.configureTrack({trackId:1,kind:'instrument',monitorEnabled:false,gain:1}));
    await ok(bridge.loadPlugin({trackId:1,isInstrument:true,path:SYNTH_BUNDLE,classIndex:0}));
    await ok(bridge.setClipImpulse({trackId:1,startSample:0,lengthSamples:24000,impulseAt:1000,amplitude:0.5}));
    await ok(bridge.setClipMidi({trackId:1,notes:[{startSample:9600,endSample:19200,channel:0,pitch:60,velocity:0.8}]}));
    const outPath=path.join(directory,'hybrid.wav');
    await ok(bridge.renderOfflineWav({outPath,startSec:0,endSec:0.5}));
    const {samples}=readMonoFloat32Wav(outPath);
    assert.ok(Math.abs(samples[1000])>0.2,'Recorded source must survive on an instrument channel');
    const midi=samples.subarray(11000,18000);
    assert.ok(midi.some(sample=>Math.abs(sample)>0.001),'Real VSTi must also reach the master');
  } finally {
    await bridge.stop();
    await fsp.rm(directory,{recursive:true,force:true});
  }
});

test('Native track rack respects DSP before/after VST without replacing the VST instance', async () => {
  const bridge = createUnifiedEngineBridge();
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-track-order-'));
  const ok = async operation => { const result=await operation; assert.equal(result.ok,true,result.error); return result; };
  try {
    await bridge.start();
    await ok(bridge.openDevice({backend:'synthetic',sampleRate:48000,blockSize:128}));
    await ok(bridge.configureTrack({trackId:1,kind:'audio',monitorEnabled:false,gain:1}));
    await ok(bridge.loadPlugin({trackId:1,isInstrument:false,slot:0,path:FX_BUNDLE,classIndex:0}));
    await ok(bridge.setParam({trackId:1,isInstrument:false,slot:0,paramId:0,value:-6.0206,plain:true}));
    await ok(bridge.setClipImpulse({trackId:1,startSample:0,lengthSamples:4800,impulseAt:1000,amplitude:0.5}));
    const spec={id:'drive',dspType:'saturation',params:{drive:30,bias:0},wet:1};
    const setOrder = beforeVstSlot=>ok(bridge.sendCommand({cmd:'configure_track_dsp_rack',trackId:1,inserts:[{...spec,beforeVstSlot}]}));
    const bounce = async name => {
      const outPath=path.join(directory,name+'.wav');
      await ok(bridge.renderOfflineWav({outPath,startSec:0,endSec:0.1}));
      return readMonoFloat32Wav(outPath).samples.reduce((peak,x)=>Math.max(peak,Math.abs(x)),0);
    };
    await setOrder(0);
    const first=await bounce('drive-first');
    await setOrder(1);
    const last=await bounce('drive-last');
    assert.ok(first>0.01 && last>first*1.15,'Saturation order must affect signal: '+first+' / '+last);
    await setOrder(0);
    const restored=await bounce('drive-restored');
    assert.ok(Math.abs(restored-first)<0.001);
    const bad=await bridge.sendCommand({cmd:'configure_track_dsp_rack',trackId:1,inserts:[{...spec,beforeVstSlot:-2}]});
    assert.equal(bad.ok,false);
    assert.ok(Math.abs(await bounce('invalid-order-retains-chain')-first)<0.001);
    assert.equal((await bridge.getStatus()).maxGraphLatencySamples,64);
  } finally {
    await bridge.stop();
    await fsp.rm(directory,{recursive:true,force:true});
  }
});

test('Native master routes pre/post aux, same-block sidechain and project automation', async () => {
  const bridge = createUnifiedEngineBridge();
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-master-routing-'));
  const ok = async command => {
    const result = await command;
    assert.equal(result.ok, true, JSON.stringify(result));
  };
  const bounce = async name => {
    const outWav = path.join(directory, name + '.wav');
    await ok(bridge.renderOfflineWav({ outPath: outWav, startSec: 0, endSec: 0.05 }));
    return readMonoFloat32Wav(outWav).samples;
  };
  const impulse = (trackId, amplitude) => ok(bridge.setClipImpulse({
    trackId, startSample: 0, lengthSamples: 2400, impulseAt: 1000, amplitude,
  }));
  try {
    await bridge.start();
    await ok(bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128 }));
    await ok(bridge.configureBus({ busId: 'return', gain: 1, pan: 0 }));
    await ok(bridge.configureTrack({ trackId: 1, kind: 'audio', gain: 0, pan: 0 }));
    await impulse(1, 0.2);
    const send = { busId: 'return', level: 50, enabled: true };
    await ok(bridge.configureTrack({ trackId: 1, auxSends: [{ ...send, preFader: true }] }));
    const pre = await bounce('pre');
    assert.ok(Math.abs(pre[1000] - 0.2 * 0.5 * Math.SQRT1_2) < 1e-5);
    await ok(bridge.configureBusVstRack('return', [{ id: 'latency', dspType: 'limiter', wet: 1 }]));
    await ok(bridge.configureTrack({ trackId: 1, gain: 1 }));
    const aligned = await bounce('aligned');
    assert.equal(aligned.findIndex(sample => Math.abs(sample) > 1e-6), 1064);
    assert.ok(aligned[1064] > pre[1000] * 2.9, 'Aux and dry paths meet at one impulse');
    await ok(bridge.configureBusVstRack('return', []));
    await ok(bridge.configureTrack({ trackId: 1, gain: 0, auxSends: [{ ...send, preFader: false }] }));
    assert.equal((await bounce('post'))[1000], 0);
    await ok(bridge.configureTrack({
      trackId: 1, auxSends: [],
      automationLanes: [
        { target: 'volume', enabled: true, max: 1, points: [{ timeSec: 0, value: 0.5 }] },
        { target: 'pan', enabled: true, max: 1, points: [{ timeSec: 0, value: -1 }] },
      ],
    }));
    assert.ok(Math.abs((await bounce('automation'))[1000] - 0.1) < 1e-5);
    await ok(bridge.configureTrack({ trackId: 1, gain: 1, automationLanes: [], sidechainSourceTrackId: 2 }));
    await impulse(1, 0.05);
    await ok(bridge.configureTrack({ trackId: 2, kind: 'audio', muted: true }));
    await impulse(2, 0.9);
    const compressor = id => ok(bridge.sendCommand({
      cmd: 'configure_track_dsp_rack', trackId: 1,
      inserts: [{ id, dspType: 'compressor', wet: 1, params: { threshold: -48, ratio: 20, attackMs: 0.5 } }],
    }));
    await compressor('detector-on');
    const ducked = await bounce('detector-on');
    await ok(bridge.configureTrack({ trackId: 1, sidechainSourceTrackId: -1 }));
    await compressor('detector-off');
    const self = await bounce('detector-off');
    assert.ok(self[1000] > 0.03);
    assert.ok(ducked[1000] < self[1000] * 0.4);
  } finally {
    await bridge.stop();
    await fsp.rm(directory, { recursive: true, force: true });
  }
});
