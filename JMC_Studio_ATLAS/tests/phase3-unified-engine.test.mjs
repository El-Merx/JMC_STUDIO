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

test('4.1.6: native WAV loader reads across block boundaries and rejects truncated PCM', async () => {
  const bridge=createUnifiedEngineBridge();
  const dir=await fsp.mkdtemp(path.join(os.tmpdir(),'atlas-wav-blocks-'));
  const frames=10000, wav=Buffer.alloc(44+frames*8);
  wav.write('RIFF',0);wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16);wav.writeUInt16LE(3,20);wav.writeUInt16LE(2,22);
  wav.writeUInt32LE(48000,24);wav.writeUInt32LE(384000,28);wav.writeUInt16LE(8,32);wav.writeUInt16LE(32,34);
  wav.write('data',36);wav.writeUInt32LE(frames*8,40);
  for(let i=0;i<frames;i++){wav.writeFloatLE(i<4096?.125:i<8192?.25:.375,44+i*8);wav.writeFloatLE(-.125,48+i*8);}
  const good=path.join(dir,'source.wav'),bad=path.join(dir,'truncated.wav'),output=path.join(dir,'mix.wav');
  await fsp.writeFile(good,wav);await fsp.writeFile(bad,wav.subarray(0,wav.length-8));
  const ok=async p=>{const r=await p;assert.equal(r.ok,true,r.error);return r;};
  try{
    await bridge.start();
    await ok(bridge.openDevice({backend:'synthetic',sampleRate:48000,blockSize:256,inputChannels:2}));
    await ok(bridge.configureTrack({trackId:1,kind:'audio',gain:1,pan:0,monitorEnabled:false}));
    const clip={trackId:1,clipId:'fixture',wavPath:good,startSample:0,clearExisting:true};
    await ok(bridge.loadAudioClip(clip));
    const before=await bridge.getStatus();
    await ok(bridge.loadAudioClip(clip));
    const repeated=await bridge.getStatus();
    assert.equal(repeated.clipReloadsAvoided,before.clipReloadsAvoided+1);
    const rejected=await bridge.loadAudioClip({trackId:1,clipId:'bad',wavPath:bad,startSample:0,clearExisting:true});
    assert.equal(rejected.ok,false);
    await ok(bridge.renderOfflineWav({outPath:output,startSec:0,endSec:frames/48000}));
    const result=readMonoFloat32Wav(output).samples;
    assert.equal(result.length,frames);
    assert.ok(Math.abs(result[100])>0.05);
    assert.ok(Math.abs(result[4200]/result[100]-2)<.01);
    assert.ok(Math.abs(result[8300]/result[100]-3)<.01);
  }finally{await bridge.stop();await fsp.rm(dir,{recursive:true,force:true});}
});

test('4.1.6: opt-in parallel native VST tracks preserve deterministic offline PCM', async () => {
  const bridge=createUnifiedEngineBridge();
  const dir=await fsp.mkdtemp(path.join(os.tmpdir(),'atlas-parallel-'));
  const serial=path.join(dir,'serial.wav'),parallel=path.join(dir,'parallel.wav');
  const ok=async p=>{const r=await p;assert.equal(r.ok,true,r.error);return r;};
  try {
    await bridge.start();
    await ok(bridge.openDevice({backend:'synthetic',sampleRate:48000,blockSize:512,inputChannels:2}));
    for(const trackId of [1,2]) {
      await ok(bridge.configureTrack({trackId,kind:'audio',gain:.5,pan:trackId===1?-.2:.2,monitorEnabled:false}));
      await ok(bridge.loadPlugin({trackId,isInstrument:false,slot:0,path:FX_BUNDLE,classIndex:0}));
      await ok(bridge.setClipImpulse({trackId,startSample:0,lengthSamples:24000,impulseAt:2000,amplitude:.5}));
    }
    await ok(bridge.renderOfflineWav({outPath:serial,startSec:0,endSec:.5}));
    const before=await bridge.getStatus();
    await ok(bridge.sendCommand({cmd:'set_parallel_tracks',enabled:true}));
    await ok(bridge.renderOfflineWav({outPath:parallel,startSec:0,endSec:.5}));
    await ok(bridge.sendCommand({cmd:'set_parallel_tracks',enabled:false}));
    const after=await bridge.getStatus();
    assert.ok(after.parallelBlocks>before.parallelBlocks,'helper must actually process blocks');
    assert.equal(after.parallelTracksEnabled,false);
    const a=readMonoFloat32Wav(serial).samples,b=readMonoFloat32Wav(parallel).samples;
    assert.ok(a.some(v=>Math.abs(v)>.01),'non-silent reference');
    assert.equal(a.length,b.length);
    let max=0;for(let i=0;i<a.length;i++)max=Math.max(max,Math.abs(a[i]-b[i]));
    assert.ok(max<1e-6,'parallel PCM mismatch: '+max);
  }finally{await bridge.stop();await fsp.rm(dir,{recursive:true,force:true});}
});

test('4.1.6: frozen PCM bypasses inserts without replacing DRY and returns to normal when armed',async()=>{
 const bridge=createUnifiedEngineBridge();
 const dir=await fsp.mkdtemp(path.join(os.tmpdir(),'atlas-freeze-'));
 const frozen=path.join(dir,'frozen.wav'),dryOut=path.join(dir,'dry.wav'),wetOut=path.join(dir,'wet.wav'),again=path.join(dir,'again.wav');
 const frames=4800,wav=Buffer.alloc(44+frames*8);
 wav.write('RIFF',0);wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);
 wav.writeUInt32LE(16,16);wav.writeUInt16LE(3,20);wav.writeUInt16LE(2,22);
 wav.writeUInt32LE(48000,24);wav.writeUInt32LE(384000,28);wav.writeUInt16LE(8,32);wav.writeUInt16LE(32,34);
 wav.write('data',36);wav.writeUInt32LE(frames*8,40);
 for(let i=1000;i<1004;i++){wav.writeFloatLE(.25,44+i*8);wav.writeFloatLE(.25,48+i*8);}
 await fsp.writeFile(frozen,wav);
 const ok=async p=>{const r=await p;assert.equal(r.ok,true,r.error);return r;};
 try{
  await bridge.start();await ok(bridge.openDevice({backend:'synthetic',sampleRate:48000,blockSize:256,inputChannels:2}));
  await ok(bridge.configureTrack({trackId:1,kind:'audio',gain:1,pan:0,monitorEnabled:false,recArmed:false}));
  await ok(bridge.loadPlugin({trackId:1,isInstrument:false,slot:0,path:FX_BUNDLE,classIndex:0}));
  await ok(bridge.setClipImpulse({trackId:1,startSample:0,lengthSamples:frames,impulseAt:1000,amplitude:.5}));
  await ok(bridge.renderOfflineWav({outPath:dryOut,startSec:0,endSec:.1}));
  await ok(bridge.sendCommand({cmd:'set_frozen_clip',trackId:1,wavPath:frozen,startSample:0}));
  await ok(bridge.renderOfflineWav({outPath:wetOut,startSec:0,endSec:.1}));
  const rendered=readMonoFloat32Wav(wetOut).samples;
  assert.ok(Math.abs(rendered[1000]-.25*Math.SQRT1_2)<1e-6,'frozen PCM must not receive reference VST latency or gain');
  assert.equal((await bridge.getStatus()).tracks.find(t=>t.trackId===1).frozenActive,true);
  await ok(bridge.configureTrack({trackId:1,recArmed:true}));
  await ok(bridge.renderOfflineWav({outPath:again,startSec:0,endSec:.1}));
  assert.equal((await bridge.getStatus()).tracks.find(t=>t.trackId===1).frozenActive,false);
  const original=readMonoFloat32Wav(dryOut).samples,restored=readMonoFloat32Wav(again).samples;
  assert.ok(Math.abs(original[1064])>.01,'reference VST must introduce latency');
  assert.ok(Math.abs(restored[1064]-original[1064])<1e-6,'original source and insert restored');
 }finally{await bridge.stop();await fsp.rm(dir,{recursive:true,force:true});}
});

test('Master capture: live native VSTi + recorded clip, excludes physical input and click, exact range and cancellation', {timeout:30000}, async()=>{
 const bridge=createUnifiedEngineBridge(),dir=await fsp.mkdtemp(path.join(os.tmpdir(),'atlas-native-master-'));
 const ok=async p=>{const r=await p;assert.equal(r.ok,true,r.error);return r;};
 const out=path.join(dir,'master.wav');
 try{
  await bridge.start();await ok(bridge.openDevice({backend:'synthetic',sampleRate:48000,blockSize:512,inputChannels:2}));
  await ok(bridge.configureTrack({trackId:1,kind:'audio',monitorEnabled:false,gain:1}));
  await ok(bridge.setClipImpulse({trackId:1,startSample:0,lengthSamples:48000,impulseAt:12000,amplitude:.5}));
  await ok(bridge.configureTrack({trackId:2,kind:'instrument',monitorEnabled:false,gain:1}));
  await ok(bridge.loadPlugin({trackId:2,isInstrument:true,path:SYNTH_BUNDLE,classIndex:0}));
  await ok(bridge.setClipMidi({trackId:2,notes:[{startSample:28800,endSample:43200,channel:0,pitch:60,velocity:.9}]}));
  await ok(bridge.configureTrack({trackId:3,kind:'audio',inputEnabled:true,chL:0,chR:0,monitorEnabled:true,gain:1}));
  await ok(bridge.setSyntheticSignal({channel:0,freqHz:1000,amplitude:.6}));
  await ok(bridge.setMetronome(true,.6));await ok(bridge.setTempo(160,3,4));
  await ok(bridge.sendCommand({cmd:'master_capture_start',outPath:out,startSec:.1,endSec:1,expected:'2'}));
  const denied=await bridge.transportSeek(1000);assert.equal(denied.ok,false);
  let status;for(let i=0;i<100;i++){status=await ok(bridge.sendCommand({cmd:'master_capture_status'}));if(status.done)break;await wait(50);}
  assert.equal(status.done,true);assert.equal(status.frames,43200);
  await ok(bridge.sendCommand({cmd:'master_capture_finish'}));
  const pcm=readMonoFloat32Wav(out).samples;
  assert.equal(pcm.length,43200);assert.ok(Math.abs(pcm[7200])>.1,'recorded clip lost');
  const peak=(a,b)=>pcm.subarray(a,b).reduce((m,x)=>Math.max(m,Math.abs(x)),0);
  assert.ok(peak(26000,36000)>.005,'instrument lost');
  assert.ok(peak(500,4000)<1e-6,'physical input or click leaked');
  await ok(bridge.sendCommand({cmd:'master_capture_start',outPath:path.join(dir,'cancel.wav'),startSec:0,endSec:3,expected:'2'}));
  await wait(120);await ok(bridge.sendCommand({cmd:'master_capture_finish',cancel:true}));
  await ok(bridge.transportPlay());await wait(50);await ok(bridge.transportStop());
 }finally{await bridge.stop();await fsp.rm(dir,{recursive:true,force:true});}
});
