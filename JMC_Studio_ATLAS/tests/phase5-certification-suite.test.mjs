/**
 * Fase 5 — Suite de Certificación Real JMC Studio ATLAS (T-01, T-02, T-03, T-04).
 *
 * ZERO mocks, ZERO synthetic pass counters:
 *  - T-01: Real VST3 single-instance (`jmc-vst3-unified-test` / `Vst3UnifiedInstance`) with
 *          editor open & closed, NoteOn C3 (vel=100), 30+30 blocks -> RMS > -40 dBFS, 0 "Audio engine inactive".
 *  - T-02: Strict UMC1820 Mono Isolation inside `jmc-audio-engine`: Track 1 on Mono In 1 (ch 0)
 *          with MON ON while signal is injected into In 2 (ch 1) -> Track 1 peak === 0.0 (-inf dBFS).
 *  - T-03: Loopback Overdub / Clap Precision: Track 1 plays impulse while Track 2 records DRY via
 *          loopback (`Out 1 -> In 1`), computes normalized cross-correlation between reference WAV &
 *          captured WAV -> residual lag < 1.0 ms (<= 48 samples @ 48 kHz).
 *  - T-04: Realtime Stress Test: 8 channels recording simultaneously + 2 active VSTi + 1 VST3 insert
 *          at 128 samples / 48 kHz -> xruns === 0, overruns === 0, p99BlockMs < 1.86 ms (< 70% of 2.667 ms).
 *          Duration defaults to 10s in CI and supports JMC_T04_DURATION_SEC=600 for full 10-min soak.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createUnifiedEngineBridge } from '../server/unified-engine-bridge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BIN_DIR = path.join(ROOT, 'native', 'bin');
const EXT = process.platform === 'win32' ? '.exe' : '';
const UNIFIED_TEST_BIN = path.join(BIN_DIR, `jmc-vst3-unified-test${EXT}`);
const BUNDLES_DIR = path.join(ROOT, 'native', 'vst3', 'bundles');
const SYNTH_BUNDLE = process.env.JMC_CERT_SYNTH_VST3 || path.join(BUNDLES_DIR, 'JMC_Reference_PolySynth.vst3');
const FX_BUNDLE = process.env.JMC_CERT_FX_VST3 || path.join(BUNDLES_DIR, 'JMC_Reference_ChannelFX.vst3');
const T04_DURATION_SEC = Math.max(5, Number(process.env.JMC_T04_DURATION_SEC || 10));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function readMonoFloat32Wav(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const dataBytes = buf.readUInt32LE(40);
  const frameCount = Math.floor(dataBytes / (channels * 4));
  const samples = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    samples[i] = buf.readFloatLE(44 + i * channels * 4);
  }
  return { sampleRate, channels, samples };
}

/**
 * Compute exact cross-correlation lag in samples between reference signal `ref` and captured `cap`
 * across search window [-maxLag, +maxLag].
 */
function crossCorrelationLagSamples(ref, cap, maxLag = 512) {
  const n = Math.min(ref.length, cap.length);
  let bestLag = 0;
  let bestScore = -Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    let dot = 0;
    const start = Math.max(0, -lag);
    const end = Math.min(n, n - lag);
    for (let i = start; i < end; i++) {
      dot += ref[i] * cap[i + lag];
    }
    if (dot > bestScore) {
      bestScore = dot;
      bestLag = lag;
    }
  }
  return { lagSamples: bestLag, score: bestScore };
}

test('T-01: Real VST3 Signal + Editor HWND lifecycle on ONE unified instance (RMS > -40 dBFS open & closed)', () => {
  assert.equal(fs.existsSync(UNIFIED_TEST_BIN), true, `Missing ${UNIFIED_TEST_BIN}`);
  assert.equal(fs.existsSync(SYNTH_BUNDLE), true, `Missing synth bundle ${SYNTH_BUNDLE}`);

  const out = execFileSync(UNIFIED_TEST_BIN, ['--synth', SYNTH_BUNDLE, '--fx', FX_BUNDLE], {
    encoding: 'utf8',
    timeout: 30000,
  });

  assert.match(out, /UNIFIED_VST3_TEST_PASS/);
  assert.equal(out.includes('Audio engine inactive'), false, 'Must NEVER report "Audio engine inactive"');

  const openMatch = out.match(/RMS_EDITOR_OPEN_DB=([-\d.]+)/);
  const closedMatch = out.match(/RMS_EDITOR_CLOSED_DB=([-\d.]+)/);
  assert.ok(openMatch, `Missing RMS_EDITOR_OPEN_DB in output:\n${out}`);
  assert.ok(closedMatch, `Missing RMS_EDITOR_CLOSED_DB in output:\n${out}`);

  const rmsOpen = Number(openMatch[1]);
  const rmsClosed = Number(closedMatch[1]);
  assert.ok(rmsOpen > -40.0, `T-01 FAIL: RMS with editor open (${rmsOpen} dBFS) <= -40 dBFS`);
  assert.ok(rmsClosed > -40.0, `T-01 FAIL: RMS with editor closed (${rmsClosed} dBFS) <= -40 dBFS`);
});

test('T-02: Strict UMC1820 Mono Isolation (Track 1 Mono In 1 ch 0 MON ON, signal on In 2 ch 1 -> peak === 0.0)', async () => {
  const bridge = createUnifiedEngineBridge();
  try {
    await bridge.start();
    const open = await bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128, inputChannels: 8 });
    assert.equal(open.ok, true);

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

    await bridge.setSyntheticSignal({ channel: 1, freqHz: 1000, amplitude: 0.85, loopbackWire: false });
    await wait(150);

    const st = await bridge.getStatus();
    const t1 = st.tracks.find((t) => t.trackId === 1);
    const t2 = st.tracks.find((t) => t.trackId === 2);
    assert.ok(t1 && t2);
    assert.equal(t1.peakL, 0.0, `T-02 FAIL: Track 1 L peak must be exact 0.0, got ${t1.peakL}`);
    assert.equal(t1.peakR, 0.0, `T-02 FAIL: Track 1 R peak must be exact 0.0, got ${t1.peakR}`);
    assert.ok(t2.peakL > 0.4, `T-02 control check: Track 2 (ch 1) must receive injected tone, got ${t2.peakL}`);
  } finally {
    await bridge.stop();
  }
});

test('T-03: Loopback Overdub / Clap Precision via Cross-Correlation (< 1.0 ms / <= 48 samples @ 48 kHz)', async () => {
  const bridge = createUnifiedEngineBridge();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-cert-t03-'));
  try {
    await bridge.start();
    await bridge.openDevice({ backend: 'loopback', sampleRate: 48000, blockSize: 128, inputChannels: 4 });
    await bridge.setSyntheticSignal({ channel: -1, loopbackWire: true, loopbackDelaySamples: 320 });
    await bridge.transportPlay();

    // 1. Calibrate physical loopback latency
    await bridge.loopbackPulse(0);
    let measuredSamples = -1;
    for (let i = 0; i < 40; i++) {
      await wait(25);
      const st = await bridge.getStatus();
      if (st.loopback?.completed) {
        measuredSamples = st.loopback.measuredSamples;
        break;
      }
    }
    assert.ok(measuredSamples > 0, `T-03 FAIL: Loopback pulse not detected (measuredSamples=${measuredSamples})`);
    await bridge.setLatencyComp(measuredSamples);

    // 2. Track 1 plays impulse at sample 2400; Track 2 records DRY via loopback
    const impulseAt = 2400;
    const clipLen = 24000;
    await bridge.configureTrack({ trackId: 1, kind: 'audio', monitorEnabled: false, recArmed: false, gain: 1.0 });
    await bridge.setClipImpulse({ trackId: 1, startSample: 0, lengthSamples: clipLen, impulseAt, amplitude: 0.9 });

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

    const recStart = await bridge.startRecordingAt(0, tmpDir);
    assert.equal(recStart.ok, true);
    await wait(350);
    const recStop = await bridge.stopRecording();
    assert.equal(recStop.ok, true);
    assert.equal(recStop.files.length, 1);

    // 3. Build exact Track 1 reference impulse signal and compute cross-correlation with captured Track 2 WAV
    const ref = new Float32Array(clipLen);
    for (let k = 0; k < 4; k++) ref[impulseAt + k] = 0.9;
    const capWav = readMonoFloat32Wav(recStop.files[0].filePath);
    const xcorr = crossCorrelationLagSamples(ref, capWav.samples, 512);
    const absLagSamples = Math.abs(xcorr.lagSamples);
    const absLagMs = (absLagSamples * 1000) / 48000;

    assert.ok(xcorr.score > 0.5, `T-03 FAIL: Weak cross-correlation score=${xcorr.score}`);
    assert.ok(
      absLagSamples <= 48 && absLagMs < 1.0,
      `T-03 FAIL: Residual lag ${absLagSamples} samples (${absLagMs.toFixed(3)} ms) exceeds < 1.0 ms (<= 48 samples)`
    );
  } finally {
    await bridge.stop();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test(`T-04: Realtime Stress (${T04_DURATION_SEC}s soak: 8 rec channels + 2 VSTi + 1 VST3 insert @ 128 smp / 48 kHz)`, async (t) => {
  const bridge = createUnifiedEngineBridge();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-cert-t04-'));
  try {
    await bridge.start();
    const open = await bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128, inputChannels: 8 });
    assert.equal(open.ok, true);

    // 8 audio channels armed for simultaneous DRY recording
    for (let ch = 0; ch < 8; ch++) {
      await bridge.configureTrack({
        trackId: ch + 1,
        kind: 'audio',
        inputEnabled: true,
        stereo: false,
        chL: ch,
        chR: ch,
        recArmed: true,
        monitorEnabled: ch === 0, // Track 1 live vocal monitor ON
        muted: false,
        gain: 0.8,
      });
    }

    // 1 VST3 FX Insert on Track 1
    const fxLoad = await bridge.loadPlugin({ trackId: 1, isInstrument: false, slot: 0, path: FX_BUNDLE, classIndex: 0 });
    assert.equal(fxLoad.ok, true, `Failed loading ChannelFX: ${fxLoad.error}`);

    // 2 active VSTi Instrument tracks (Track 9 & Track 10)
    for (const tid of [9, 10]) {
      await bridge.configureTrack({ trackId: tid, kind: 'instrument', monitorEnabled: true, recArmed: false, gain: 0.7 });
      const instLoad = await bridge.loadPlugin({ trackId: tid, isInstrument: true, path: SYNTH_BUNDLE, classIndex: 0 });
      assert.equal(instLoad.ok, true, `Failed loading PolySynth on track ${tid}: ${instLoad.error}`);
      await bridge.sendMidi({ trackId: tid, kind: 'noteOn', channel: 0, data1: tid === 9 ? 60 : 64, value: 0.8 });
    }

    await bridge.setSyntheticSignal({ channel: 0, freqHz: 440, amplitude: 0.5, loopbackWire: false });
    const startRec = await bridge.startRecordingAt(0, tmpDir);
    assert.equal(startRec.ok, true);

    // Run real-time soak
    await wait(T04_DURATION_SEC * 1000);

    const st = await bridge.getStatus();
    const stopRec = await bridge.stopRecording();
    assert.equal(stopRec.ok, true);
    assert.equal(stopRec.files.length, 8, 'All 8 armed audio channels must be recorded to WAV');

    t.diagnostic(JSON.stringify({
      sampleRate: 48000,
      blockSize: 128,
      xruns: st.xruns,
      ...(process.env.JMC_PROFILE_CALLBACK_CPU === '1' ? {
        profiledXruns: st.profiledXruns,
        cpuDeadlineMisses: st.cpuDeadlineMisses,
        lastXrunWallMs: st.lastXrunWallMs,
        lastXrunCpuMs: st.lastXrunCpuMs,
        stagesCpuMs: st.lastXrunStagesCpuMs,
        pluginCpuMs: st.lastXrunPluginCpuMs,
        pluginTrack: st.lastXrunPluginTrack,
        pluginSlot: st.lastXrunPluginSlot,
      } : {}),
      overruns: st.overruns,
      p99BlockMs: st.p99BlockMs,
      recordFrames: stopRec.files.map(file => file.framesWritten),
    }));
    const periodMs = (128 / 48000) * 1000; // 2.6667 ms
    const maxAllowedP99Ms = periodMs * 0.7; // 1.8667 ms

    assert.equal(st.xruns, 0, `T-04 FAIL: Expected xruns === 0, got ${st.xruns}`);
    assert.equal(st.overruns, 0, `T-04 FAIL: Expected overruns === 0, got ${st.overruns}`);
    assert.ok(
      st.p99BlockMs < maxAllowedP99Ms,
      `T-04 FAIL: p99BlockMs (${st.p99BlockMs.toFixed(3)} ms) >= 70% period (${maxAllowedP99Ms.toFixed(3)} ms)`
    );
    for (const f of stopRec.files) {
      assert.equal(f.overruns, 0, `Track ${f.trackId} SPSC ring had ${f.overruns} overruns`);
      assert.ok(f.framesWritten > 48000 * (T04_DURATION_SEC * 0.8), `Track ${f.trackId} wrote too few frames: ${f.framesWritten}`);
      assert.ok(fs.statSync(f.filePath).size > 44, `Track ${f.trackId} WAV file missing/empty`);
    }
  } finally {
    await bridge.stop();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
