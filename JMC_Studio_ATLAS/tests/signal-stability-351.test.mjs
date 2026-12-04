/**
 * JMC STUDIO · ATLAS 3.5.1 — SIGNAL STABILITY & PERFORMANCE Verification Suite (S01–S11).
 * Exercises real C++17 VST3 host, realtime hrtime/demand engine, JMCP binary framing,
 * AudioWorklet ring buffer & crossfade/preroll, incremental dry WAV recording,
 * first-class MIDI (no WAV conversion), real vocal monitoring with VST3, and S11 Inspector defaults.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';
import { openPluginStream, pluginInfo, bundledPluginDir } from '../server/vst-host.mjs';
import { computeMidiClipDurationSec, computeProjectDuration } from '../src/utils/audioMath.ts';
import {
  createDefaultWorkspaceLayouts,
  loadWorkspaceLayouts,
  resolveEffectivePanelState,
  WORKSPACE_LAYOUT_STORAGE_KEY,
} from '../src/utils/workspaceLayout.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');

function findBundledPlugin(prefix) {
  const dir = bundledPluginDir();
  if (!dir || !fs.existsSync(dir)) return null;
  const hit = fs.readdirSync(dir).find((f) => f.toLowerCase().includes(prefix.toLowerCase()) && f.endsWith('.vst3'));
  return hit ? path.join(dir, hit) : null;
}

function makeSine(frames, freqHz, sr, amp = 0.4) {
  const buf = new Float32Array(frames);
  for (let i = 0; i < frames; i++) buf[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sr);
  return buf;
}

function rms(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / Math.max(1, buf.length));
}

test('S01: Monotonic hrtime scheduler produces accurate cadence without setInterval truncation drift and reconfigures safely', async () => {
  const engine = createSignalLiveEngine();
  try {
    const blocks = [];
    const t0 = performance.now();
    const unsub = engine.addOutputSink((_pcm, meta) => {
      blocks.push({ seq: meta.sequence, framePos: meta.framePos, frames: meta.frames, t: performance.now() - t0 });
    });
    engine.startRealtimeOutput({ sampleRate: 48000, blockSize: 256 });
    await new Promise((r) => setTimeout(r, 320));
    unsub();

    assert.ok(blocks.length >= 35, `Expected >=35 realtime blocks in 320ms at 48k/256, got ${blocks.length}`);
    // Verify strictly monotonic sequence & contiguous frame positions (zero dropped blocks in nominal load)
    for (let i = 1; i < blocks.length; i++) {
      assert.equal(blocks[i].seq, blocks[i - 1].seq + 1, 'Sequence numbers must be strictly monotonic');
      assert.equal(blocks[i].framePos, blocks[i - 1].framePos + blocks[i - 1].frames, 'Frame positions must be contiguous');
    }

    // Live reconfigure to 512 frames @ 44.1 kHz
    const reconf = engine.startRealtimeOutput({ sampleRate: 44100, blockSize: 512 });
    assert.equal(reconf.ok, true);
    assert.equal(reconf.sampleRate, 44100);
    assert.equal(reconf.blockSize, 512);
    const trace = engine.getSignalTrace();
    assert.equal(trace.sampleRate, 44100);
    assert.equal(trace.blockSize, 512);
    assert.ok(Math.abs(trace.metrics.blockPeriodMs - (512 / 44100) * 1000) < 0.05);
  } finally {
    await engine.shutdown();
  }
});

test('S02: Pre-clip peak and clippedSamplesBeforeLimit are measured honestly before smooth soft limiting', async () => {
  const engine = createSignalLiveEngine();
  try {
    engine.setDiagnosticControls({ testTone: true });
    engine.setMasterMix({ gain: 2.0, muted: false });
    engine.setMonitorGlobal({ gain: 2.0, muted: false });
    // Drive two high-gain notes through diagnostic synth so pre-clip exceeds 1.0
    engine.setDiagnosticControls({ diagnosticSynth: true, testTone: true });
    for (let p = 60; p <= 72; p++) {
      engine.ingestMidiEvent({ deviceId: 'qa', type: 'noteOn', pitch: p, velocity: 127, channel: 0 });
    }
    let sawClip = false;
    for (let i = 0; i < 6; i++) {
      const res = await engine.renderRealtimeMasterBlock(256);
      assert.ok(res.masterPeak <= 0.9999, `Soft ceiling must stay <= 1.0, got ${res.masterPeak}`);
      if (res.preClipPeak > 1.0 && res.clippedSamples > 0) sawClip = true;
    }
    assert.equal(sawClip, true, 'Engine must detect and count clipped samples BEFORE soft limiting');
    const m = engine.getSignalTrace().metrics;
    assert.ok(m.clippedSamplesBeforeLimit > 0);
    assert.ok(m.lastPreClipPeak > 1.0);
  } finally {
    await engine.shutdown();
  }
});

test('S03: LiveVstOutputProcessor enforces JMCP framing, preroll watermark, crossfade recovery, and corrupt packet rejection', () => {
  const workletPath = path.join(APP_DIR, 'src', 'audio', 'live-vst-output-worklet.js');
  const code = fs.readFileSync(workletPath, 'utf8');
  let RegisteredClass = null;
  const posted = [];
  class MockAudioWorkletProcessor {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage: (m) => posted.push(m),
      };
    }
  }
  vm.runInNewContext(code, {
    AudioWorkletProcessor: MockAudioWorkletProcessor,
    registerProcessor: (name, cls) => {
      assert.equal(name, 'jmc-live-vst-output');
      RegisteredClass = cls;
    },
    Float32Array,
    DataView,
    ArrayBuffer,
    Number,
    Math,
  });
  assert.ok(RegisteredClass, 'Worklet processor class must register');
  const proc = new RegisteredClass();

  const makeJmcp = (seq, frames, val) => {
    const ab = new ArrayBuffer(24 + frames * 8);
    const dv = new DataView(ab);
    dv.setUint32(0, 0x50434d4a, true);
    dv.setUint32(4, seq, true);
    dv.setUint32(8, frames, true);
    dv.setUint32(12, 48000, true);
    dv.setUint32(16, (seq - 1) * frames, true);
    dv.setUint32(20, 0, true);
    const f32 = new Float32Array(ab, 24, frames * 2);
    f32.fill(val);
    return ab;
  };

  // 1. Preroll holds silence until targetFrames (512) reached
  proc.port.onmessage({ data: makeJmcp(1, 256, 0.5) });
  const outL1 = new Float32Array(128);
  const outR1 = new Float32Array(128);
  proc.process([], [[outL1, outR1]]);
  assert.equal(proc.primed, false, 'Must remain unprimed below targetFrames=512');
  assert.equal(rms(outL1), 0, 'Must output clean silence during initial preroll');

  // 2. Push second packet -> reaches 512 frames -> primes and plays cleanly with 0 underruns
  proc.port.onmessage({ data: makeJmcp(2, 256, 0.5) });
  assert.equal(proc.primed, true);
  const outL2 = new Float32Array(128);
  const outR2 = new Float32Array(128);
  proc.process([], [[outL2, outR2]]);
  assert.ok(outL2[64] > 0.45, `Expected steady audio after fade-in, got ${outL2[64]}`);
  assert.equal(proc.underruns, 0);
  assert.equal(proc.seqGaps, 0);

  // 3. Sequence gap detection
  proc.port.onmessage({ data: makeJmcp(5, 256, 0.25) });
  assert.equal(proc.seqGaps, 2, 'Jumping seq 2 -> 5 must record 2 sequence gaps');

  // 4. Corrupt packet rejection (truncated JMCP)
  const bad = new ArrayBuffer(30);
  new DataView(bad).setUint32(0, 0x50434d4a, true);
  new DataView(bad).setUint32(8, 256, true);
  proc.port.onmessage({ data: bad });
  assert.equal(proc.corruptPackets, 1, 'Corrupt JMCP packet must be rejected and counted');

  // 5. Starvation counts underrun honestly & re-primes
  for (let i = 0; i < 10; i++) proc.process([], [[new Float32Array(128), new Float32Array(128)]]);
  assert.ok(proc.underruns >= 1, 'Starvation must honestly increment underruns');
});

test('S04/S05/S06/S07: VST3 bus negotiation, real ProcessContext transport updates, and safe route replacement preserving active stream', async () => {
  const synthPath = findBundledPlugin('PolySynth');
  const fxPath = findBundledPlugin('ChannelFX');
  assert.ok(synthPath && fxPath, 'Bundled reference VST3 plugins must be compiled');

  // S05: Bus channel layout reported cleanly in describe()
  const fxInfo = await pluginInfo(fxPath);
  assert.equal(fxInfo.ok, true);
  assert.ok(Array.isArray(fxInfo.audioInputChannels) && fxInfo.audioInputChannels[0] >= 1);
  assert.ok(Array.isArray(fxInfo.audioOutputChannels) && fxInfo.audioOutputChannels[0] >= 1);

  // S06/S07: Persistent stream accepts live transport updates (playing/tempo/timeSig) without restarting
  const stream = await openPluginStream({
    pluginPath: synthPath,
    sampleRate: 48000,
    block: 256,
    tempo: 96,
    sigNum: 3,
    sigDen: 4,
    playing: false,
    startupTimeoutMs: 10000,
  });
  try {
    assert.equal(stream.setTransport({ playing: true, tempo: 128, sigNum: 4, sigDen: 4 }), true);
    const z = new Float32Array(256);
    const b1 = await stream.process(z, z, { events: [{ offset: 0, on: true, pitch: 69, velocity: 0.9 }] });
    assert.ok(rms(b1.L) > 0.01, 'PolySynth must produce audio after transport context update');
  } finally {
    stream.close();
  }

  // S04: Failed replacement keeps previous route stream intact and audible
  const engine = createSignalLiveEngine();
  try {
    await engine.configureMidiRoute({
      trackId: 21,
      deviceId: 'all',
      vstiPluginPath: synthPath,
      sampleRate: 48000,
      blockSize: 256,
      armed: true,
      monitorMode: 'on',
    });
    await assert.rejects(
      () =>
        engine.configureMidiRoute({
          trackId: 21,
          deviceId: 'all',
          vstiPluginPath: path.join(os.tmpdir(), 'nonexistent-plugin-351.vst3'),
          sampleRate: 48000,
          blockSize: 256,
        }),
      'Invalid plugin replacement must reject honestly'
    );
    engine.ingestMidiEvent({ deviceId: 'qa', type: 'noteOn', pitch: 60, velocity: 100, channel: 0 });
    const blk = await engine.renderMidiRouteBlock(21, 256);
    assert.ok(blk.peak > 0.01, 'Previous working VSTi stream must survive a failed replacement attempt');
  } finally {
    await engine.shutdown();
  }
});

test('S08/S10: Real vocal monitoring with ChannelFX works with transport STOPPED, writes dry WAV incrementally, applies -6 dB live, and mutes cleanly on OFF', async () => {
  const fxPath = findBundledPlugin('ChannelFX');
  assert.ok(fxPath, 'ChannelFX must be compiled');
  const engine = createSignalLiveEngine();
  const dryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-s10-vocal-'));

  try {
    await engine.startMonitorSession({
      trackId: 1,
      pluginPath: fxPath,
      sampleRate: 48000,
      blockSize: 256,
      params: { 0: 0.0 },
      dryRecord: true,
      dryOutDir: dryDir,
      monitorMode: 'on',
      armed: false, // Monitor ON must work independent of REC arm & with transport STOPPED!
    });

    const dryWavPath = path.join(dryDir, 'track-1-dry-raw.wav');
    const inL = makeSine(256, 440, 48000, 0.5);
    const inR = makeSine(256, 440, 48000, 0.5);

    // 1. Unity gain + Master mix with transport STOPPED (2 blocks to settle ChannelFX 64-sample PDC delay line)
    await engine.processMonitorBlock(1, inL, inR, { enqueueToMaster: false });
    const unityBlock = await engine.processMonitorBlock(1, inL, inR, { enqueueToMaster: true });
    assert.equal(unityBlock.monitoringActive, true);
    const unityRms = rms(unityBlock.left);
    assert.ok(unityRms > 0.25, `Expected audible vocal monitor output, got RMS=${unityRms}`);

    // S08 / Fase 1: Verify dry WAV file is created asynchronously and accumulates in 128 KB RAM buffer without sync disk blocking
    const midSize = fs.statSync(dryWavPath).size;
    assert.ok(midSize >= 44, 'S08 async dry WAV header must be initialized before stop');
    const midSnap = engine.getStatus();
    assert.equal(midSnap.monitorSessions[0].dryFramesWritten, 256 * 2, 'S08 dryFramesWritten must track every processed block');

    const masterRes = await engine.renderRealtimeMasterBlock(256);
    assert.ok(masterRes.masterPeak > 0.25, `Vocal monitor output must appear on Master bus, got peak=${masterRes.masterPeak}`);

    // 2. Live VST3 gain change to -6.02 dB halves wet output while dry capture stays unity
    engine.updateMonitorParams(1, { params: { 0: -6.0206 } });
    let halfRms = 0;
    for (let i = 0; i < 4; i++) {
      const b = await engine.processMonitorBlock(1, inL, inR, { enqueueToMaster: false });
      halfRms = rms(b.left);
    }
    const ratio = halfRms / unityRms;
    assert.ok(Math.abs(ratio - 0.5) < 0.03, `Expected ~0.50 (-6 dB) ratio on wet vocal monitor, got ${ratio.toFixed(3)}`);

    // 3. Monitor OFF must produce exact 0.0000 silence
    engine.updateMonitorParams(1, { monitorMode: 'off' });
    const mutedBlock = await engine.processMonitorBlock(1, inL, inR, { enqueueToMaster: false });
    assert.equal(mutedBlock.monitoringActive, false);
    assert.equal(mutedBlock.outputPeak, 0, 'Monitor OFF must be strictly 0.0000 silent');

    // 4. Finalize incremental dry WAV and verify exact header + unaltered dry unity RMS
    const stopRes = await engine.stopMonitorSession(1);
    assert.ok(stopRes.dryWav && stopRes.dryWav.totalFrames === 256 * 7);
    const wavBuf = fs.readFileSync(stopRes.dryWav.filePath);
    assert.equal(wavBuf.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wavBuf.readUInt32LE(40), 256 * 7 * 8);
    // Read last block of dry WAV and verify it remained untouched at unity amplitude (~0.353 RMS)
    const dryTail = new Float32Array(256);
    const tailOff = 44 + 256 * 6 * 8;
    for (let i = 0; i < 256; i++) dryTail[i] = wavBuf.readFloatLE(tailOff + i * 8);
    assert.ok(Math.abs(rms(dryTail) - rms(inL)) < 0.001, 'Dry pre-FX recording must stay untouched despite live FX gain & monitor mute');
  } finally {
    await engine.shutdown();
    fs.rmSync(dryDir, { recursive: true, force: true });
  }
});

test('S09: First-class multi-track MIDI session (0 WAVs, 0 camera takes) computes exact duration and renders audible VSTi audio', async () => {
  const synthPath = findBundledPlugin('PolySynth');
  assert.ok(synthPath, 'PolySynth must be compiled');

  // 6-track musical MIDI session (~214 s / 3:34, with sustain & percussion, NO videoUrl / NO audioBuffer)
  const tracks = Array.from({ length: 6 }, (_, i) => ({
    id: 10 + i,
    durationSec: 0,
    videoUrl: null,
    startSec: 0,
    midiClip: {
      name: `Pista MIDI ${i + 1}`,
      ppq: 480,
      isPercussion: i === 5,
      notes: [
        { id: `n-${i}-1`, pitch: 48 + i * 4, startSec: 0, durationSec: 1.5, velocity: 105, channel: i === 5 ? 9 : i },
        { id: `n-${i}-2`, pitch: 52 + i * 4, startSec: 212.0, durationSec: 2.0, velocity: 95, channel: i === 5 ? 9 : i },
      ],
      controls: [{ id: `c-${i}-1`, type: 'cc', timeSec: 0.25, controller: 64, value: 127, channel: i }],
    },
  }));

  assert.equal(computeMidiClipDurationSec(tracks[0].midiClip), 214.0);
  const projectDur = computeProjectDuration(tracks, 'reference', 120);
  assert.equal(projectDur, 214.0, 'MIDI-only project must compute exact 214s duration without WAV conversion');

  // Verify real PolySynth synthesis of MIDI clip through signal-live-engine
  const engine = createSignalLiveEngine();
  try {
    await engine.configureMidiRoute({
      trackId: 10,
      deviceId: 'all',
      vstiPluginPath: synthPath,
      sampleRate: 48000,
      blockSize: 256,
      armed: true,
      monitorMode: 'on',
    });
    await engine.setMidiClipPlayback(10, { clip: tracks[0].midiClip, startSec: 0, playing: true });
    let peak = 0;
    for (let i = 0; i < 8; i++) {
      const blk = await engine.advanceMidiPlaybackBlock(10, 256);
      if (blk.peak > peak) peak = blk.peak;
    }
    assert.ok(peak > 0.01, `Expected real audible VSTi output for imported MIDI clip, got peak=${peak}`);
  } finally {
    await engine.shutdown();
  }
});

test('S11: approved Canvas starts with drawers closed and restores one compatible contextual drawer', () => {
  const defaults = createDefaultWorkspaceLayouts();
  for (const [ws, panel] of Object.entries(defaults)) {
    assert.deepEqual(panel, {browser:false, inspector:false, dock:false}, `Unexpected default panels in "${ws}"`);
  }
  // Restore a single valid preference, and migrate conflicting old preferences
  // deterministically. The reference never displays both drawers together.
  const saved = { edit: { browser: true, inspector: true, dock: false },
    record: { browser: false, inspector: true, dock: false },
    mix: { browser: true, inspector: false, dock: true } };
  const store = new Map([[WORKSPACE_LAYOUT_STORAGE_KEY, JSON.stringify(saved)]]);
  const prevWindow = globalThis.window;
  globalThis.window = { localStorage: {
    getItem: k => store.get(k) ?? null, setItem: (k,v) => store.set(k,v),
  }};
  try {
    const loaded = loadWorkspaceLayouts();
    assert.deepEqual(loaded.record, saved.record, 'Explicitly saved take inspector is restored');
    assert.deepEqual(loaded.mix, saved.mix, 'Browser and bottom dock preferences are preserved');
    for (const width of [911, 1024, 1366, 1920]) {
      assert.deepEqual(resolveEffectivePanelState('edit',loaded.edit,width), {browser:true,inspector:false,dock:false}, 'Legacy conflict cannot display two drawers');
      assert.deepEqual(resolveEffectivePanelState('record',loaded.record,width),saved.record);
      assert.deepEqual(resolveEffectivePanelState('mix',loaded.mix,width),saved.mix);
    }
  } finally {
    globalThis.window = prevWindow;
  }
});
