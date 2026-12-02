/**
 * JMC STUDIO · ATLAS 3.5.4.3 — Professional Audio Architecture Certification Suite
 *
 * Causal, zero-fake-pass tests covering:
 *   Group A: BUG-018 Physical Input Isolation (Goertzel DFT on real jmc-signal-engine duplex WAVs:
 *            In 1 mono, In 2 mono, In 1/2 stereo, out-of-range channel silence, mono WAV recording isolation)
 *   Group B: VST3 Host Recovery (0xFFFFFFFC explicit ACK accept/reject, multi-point sample-accurate ParamQueue,
 *            standalone scripts/vst3-lab.mjs CLI on PolySynth.vst3 & ChannelFX.vst3)
 *   Group C: Hardware Clock 32-byte JMCK (sessionId, clockEpoch, 64-bit absSamplePos) + Capture Integrity
 *            (firstSamplePos, lastSamplePos, receivedFrames === writtenFrames, gapCount) +
 *            Multi-Track Simultaneous JMCI FX Taps (2 independent tracks with ChannelFX.vst3)
 *   Group D: Frontend Single-Source-of-Truth Routing, Non-Destructive Recording & Mixed Playback Guards
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAtlasDeviceManager } from '../server/atlas-device-manager.mjs';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';
import { bundledPluginDir, openPluginStream, renderThroughPlugin } from '../server/vst-host.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SIGNAL_BIN = path.join(ROOT, 'native', 'bin', process.platform === 'win32' ? 'jmc-signal-engine.exe' : 'jmc-signal-engine');
const POLY_SYNTH = path.join(bundledPluginDir(), 'JMC_Reference_PolySynth.vst3');
const CHANNEL_FX = path.join(bundledPluginDir(), 'JMC_Reference_ChannelFX.vst3');

/** Parse standard IEEE float32 WAV (mono or stereo) into planar Float32Arrays. */
function parseFloat32Wav(buf) {
  assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF', 'WAV must start with RIFF');
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const bitsPerSample = buf.readUInt16LE(34);
  assert.equal(bitsPerSample, 32, 'Expected 32-bit float WAV');
  let offset = 12;
  let dataOffset = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii');
    const sz = buf.readUInt32LE(offset + 4);
    if (id === 'data') {
      dataOffset = offset + 8;
      dataSize = sz;
      break;
    }
    offset += 8 + sz;
  }
  assert.ok(dataOffset > 0, 'WAV data chunk not found');
  const frames = Math.floor(dataSize / (channels * 4));
  const planar = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      planar[c][i] = buf.readFloatLE(dataOffset + (i * channels + c) * 4);
    }
  }
  return { channels, sampleRate, frames, planar };
}

/** Goertzel single-frequency normalized amplitude estimator (exact DFT bin magnitude). */
function goertzelAmplitude(samples, sampleRate, targetFreq) {
  const N = samples.length;
  if (N === 0) return 0;
  const k = Math.round((N * targetFreq) / sampleRate);
  const w = (2 * Math.PI * k) / N;
  const coeff = 2 * Math.cos(w);
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < N; i++) {
    // Hann window to eliminate spectral leakage between 440 Hz, 660 Hz, and 880 Hz
    const win = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
    s0 = samples[i] * win + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  return (4 * Math.sqrt(Math.max(0, power))) / N;
}

/** Run jmc-signal-engine duplex with deterministic synthetic inputs and dump output WAV. */
async function runDuplexIsolationCase(tmpDir, name, commands) {
  const wavPath = path.join(tmpDir, `${name}.wav`);
  const child = spawn(SIGNAL_BIN, [
    'duplex',
    '--backend', 'synthetic',
    '--rate', '48000',
    '--block', '128',
    '--channels', '4',
    '--ch0-freq', '440',
    '--ch1-freq', '880',
    '--ch0-amp', '0.5',
    '--ch1-amp', '0.5',
    '--realtime', '1',
    '--dump-out-wav', wavPath,
  ], { stdio: ['pipe', 'pipe', 'pipe'] });

  let buf = '';
  const events = [];
  const waitFor = (pred, timeoutMs = 4000) => new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const hit = events.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timeout waiting for event in ${name}`));
      setTimeout(check, 15);
    };
    check();
  });

  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try { events.push(JSON.parse(line)); } catch { /* ignore */ }
    }
  });

  await waitFor((e) => e.event === 'started');
  for (const cmd of commands) {
    child.stdin.write(JSON.stringify(cmd) + '\n');
  }
  await new Promise((r) => setTimeout(r, 220));
  child.stdin.write(JSON.stringify({ cmd: 'status' }) + '\n');
  const statusEv = await waitFor((e) => e.event === 'status');
  child.stdin.write(JSON.stringify({ cmd: 'stop' }) + '\n');
  await new Promise((r) => child.once('close', r));

  const wav = parseFloat32Wav(await readFile(wavPath));
  return { wav, statusEv, events };
}

test('Group A — BUG-018 Physical Input Isolation (Cases A, B, C, D, E with Goertzel DFT)', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'atlas-3543-iso-'));
  try {
    // Case A: Input 1 mono ONLY -> 440 Hz on L & R, ZERO bleed of 880 Hz (Mic 2) or 660 Hz (Mic 3)
    const caseA = await runDuplexIsolationCase(tmpDir, 'caseA_in1_mono', [
      { cmd: 'set_monitor', slot: 0, enabled: true, stereo: false, monoSum: false, inputChL: 0, inputChR: 0, gain: 1.0, pan: 0.0, muted: false },
    ]);
    assert.ok(caseA.wav.frames >= 2048, 'Case A should capture at least 2048 frames');
    const tailL = caseA.wav.planar[0].subarray(512);
    const tailR = caseA.wav.planar[1].subarray(512);
    assert.ok(goertzelAmplitude(tailL, 48000, 440) > 0.25, 'Case A L must carry 440 Hz from In 1');
    assert.ok(goertzelAmplitude(tailR, 48000, 440) > 0.25, 'Case A R must carry 440 Hz from In 1 (centered mono)');
    assert.ok(goertzelAmplitude(tailL, 48000, 880) < 0.001, 'Case A L must have ZERO bleed of 880 Hz from In 2');
    assert.ok(goertzelAmplitude(tailR, 48000, 880) < 0.001, 'Case A R must have ZERO bleed of 880 Hz from In 2');
    assert.ok(goertzelAmplitude(tailL, 48000, 660) < 0.001, 'Case A L must have ZERO bleed of 660 Hz from In 3');

    // Case B: Input 2 mono ONLY -> 880 Hz on L & R, ZERO bleed of 440 Hz (Mic 1)
    const caseB = await runDuplexIsolationCase(tmpDir, 'caseB_in2_mono', [
      { cmd: 'set_monitor', slot: 0, enabled: true, stereo: false, monoSum: false, inputChL: 1, inputChR: 1, gain: 1.0, pan: 0.0, muted: false },
    ]);
    const bL = caseB.wav.planar[0].subarray(512);
    const bR = caseB.wav.planar[1].subarray(512);
    assert.ok(goertzelAmplitude(bL, 48000, 880) > 0.25, 'Case B L must carry 880 Hz from In 2');
    assert.ok(goertzelAmplitude(bR, 48000, 880) > 0.25, 'Case B R must carry 880 Hz from In 2');
    assert.ok(goertzelAmplitude(bL, 48000, 440) < 0.001, 'Case B L must have ZERO bleed of 440 Hz from In 1');
    assert.ok(goertzelAmplitude(bR, 48000, 440) < 0.001, 'Case B R must have ZERO bleed of 440 Hz from In 1');

    // Case C: Input 1/2 Stereo -> Left = 440 Hz ONLY, Right = 880 Hz ONLY
    const caseC = await runDuplexIsolationCase(tmpDir, 'caseC_in12_stereo', [
      { cmd: 'set_monitor', slot: 0, enabled: true, stereo: true, monoSum: false, inputChL: 0, inputChR: 1, gain: 1.0, pan: 0.0, muted: false },
    ]);
    const cL = caseC.wav.planar[0].subarray(512);
    const cR = caseC.wav.planar[1].subarray(512);
    assert.ok(goertzelAmplitude(cL, 48000, 440) > 0.35, 'Case C L must carry 440 Hz');
    assert.ok(goertzelAmplitude(cL, 48000, 880) < 0.001, 'Case C L must have ZERO 880 Hz bleed');
    assert.ok(goertzelAmplitude(cR, 48000, 880) > 0.35, 'Case C R must carry 880 Hz');
    assert.ok(goertzelAmplitude(cR, 48000, 440) < 0.001, 'Case C R must have ZERO 440 Hz bleed');

    // Case D: Out-of-range channel (ch 99 on 4-ch device) -> STRICT SILENCE (never clamp to Ch 3!)
    const caseD = await runDuplexIsolationCase(tmpDir, 'caseD_out_of_range', [
      { cmd: 'set_monitor', slot: 0, enabled: true, stereo: false, monoSum: false, inputChL: 99, inputChR: 99, gain: 1.0, pan: 0.0, muted: false },
    ]);
    let maxD = 0;
    for (let i = 0; i < caseD.wav.frames; i++) {
      maxD = Math.max(maxD, Math.abs(caseD.wav.planar[0][i]), Math.abs(caseD.wav.planar[1][i]));
    }
    assert.equal(maxD, 0, 'Out-of-range physical channel must produce exact 0.0 silence (no clamping)');

    // Case E: Live Mono Recording Isolation + Capture Core Integrity (firstSamplePos, writtenFrames, gapCount)
    const recDir = path.join(tmpDir, 'rec');
    await mkdir(recDir, { recursive: true });
    const dm = createAtlasDeviceManager({ configDir: path.join(tmpDir, 'cfg') });
    try {
      const cfgRes = await dm.configure({ backend: 'synthetic', sampleRate: 48000, bufferSize: 128 });
      assert.equal(cfgRes.ok, true);
      const startRes = await dm.startDuplexRecording({ outDir: recDir, prefix: 'iso', arm: [0], format: 'float32' });
      assert.equal(startRes.ok, true);
      assert.ok(Number.isFinite(startRes.armSamplePos), 'record_started must include armSamplePos');
      await new Promise((r) => setTimeout(r, 180));
      const stopRes = await dm.stopDuplexRecording();
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.files.length, 1, 'Arming only In 1 must record exactly 1 WAV file');
      assert.equal(stopRes.files[0].channel, 0, 'Recorded channel must be 0 (In 1)');
      assert.ok(stopRes.firstSamplePos >= 0, 'firstSamplePos must be latched from hardware clock');
      assert.ok(stopRes.lastSamplePos > stopRes.firstSamplePos, 'lastSamplePos must advance beyond firstSamplePos');
      assert.equal(stopRes.droppedFrames, 0, 'Zero dropped frames expected');
      assert.equal(stopRes.gapCount, 0, 'Zero gaps expected');
      assert.equal(stopRes.writtenFrames, stopRes.receivedFrames, 'writtenFrames must equal receivedFrames');

      const recWav = parseFloat32Wav(await readFile(stopRes.files[0].path));
      assert.equal(recWav.channels, 1, 'Recorded WAV must be mono');
      assert.ok(goertzelAmplitude(recWav.planar[0], 48000, 440) > 0.35, 'Recorded In 1 WAV must contain 440 Hz');
      assert.ok(goertzelAmplitude(recWav.planar[0], 48000, 880) < 0.001, 'Recorded In 1 WAV must have ZERO 880 Hz bleed');
    } finally {
      await dm.close();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Group B — VST3 Host Contract (0xFFFFFFFC State ACK, Multi-Point ParamQueue, vst3-lab.mjs)', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'atlas-3543-vst3-'));
  try {
    // 1. Capture valid binary state from PolySynth.vst3 via offline render
    const stateFile = path.join(tmpDir, 'poly.state');
    const wavOut = path.join(tmpDir, 'poly.wav');
    const inWav = path.join(tmpDir, 'silence.wav');
    // Write tiny 0.1s silence WAV as input
    const frames = 4800;
    const wbuf = Buffer.alloc(44 + frames * 8);
    wbuf.write('RIFF', 0); wbuf.writeUInt32LE(36 + frames * 8, 4); wbuf.write('WAVEfmt ', 8);
    wbuf.writeUInt32LE(16, 16); wbuf.writeUInt16LE(3, 20); wbuf.writeUInt16LE(2, 22);
    wbuf.writeUInt32LE(48000, 24); wbuf.writeUInt32LE(48000 * 8, 28); wbuf.writeUInt16LE(8, 32);
    wbuf.writeUInt16LE(32, 34); wbuf.write('data', 36); wbuf.writeUInt32LE(frames * 8, 40);
    await writeFile(inWav, wbuf);

    await renderThroughPlugin({
      pluginPath: POLY_SYNTH,
      inputWav: inWav,
      outputWav: wavOut,
      midiNotes: [{ startSec: 0, endSec: 0.08, pitch: 60, velocity: 0.8 }],
      stateOut: stateFile,
    });
    const validStateB64 = (await readFile(stateFile)).toString('base64');
    assert.ok(validStateB64.length > 8, 'PolySynth must emit non-empty state');

    // 2. Open stream, verify empty state is rejected honestly, valid state is accepted with 0xFFFFFFFC ACK
    const stream = await openPluginStream({ pluginPath: POLY_SYNTH, sampleRate: 48000, block: 128 });
    try {
      const badRes = await stream.setStateBase64('');
      assert.equal(badRes.accepted, false, 'Empty state must be rejected');
      assert.equal(stream.stateAccepted, false, 'stream.stateAccepted must stay false on rejection');

      const goodRes = await stream.setStateBase64(validStateB64);
      assert.equal(goodRes.ok, true, 'Valid state must return ok=true from 0xFFFFFFFC ACK');
      assert.equal(goodRes.accepted, true, 'Valid state must return accepted=true from 0xFFFFFFFC ACK');
      assert.equal(stream.stateAccepted, true, 'stream.stateAccepted must reflect real host ACK');

      // 3. Multi-point sample-accurate events in one block (NoteOn + multiple CC offsets)
      const z = new Float32Array(128);
      const out = await stream.process(z, z, {
        events: [
          { offset: 0, kind: 1, on: true, pitch: 64, velocity: 0.9 },
          { offset: 16, kind: 2, on: true, pitch: 7, velocity: 0.5 },
          { offset: 64, kind: 2, on: true, pitch: 7, velocity: 0.9 },
          { offset: 96, kind: 2, on: true, pitch: 11, velocity: 0.85 },
        ],
      });
      let pk = 0;
      for (let i = 0; i < out.L.length; i++) pk = Math.max(pk, Math.abs(out.L[i]), Math.abs(out.R[i]));
      assert.ok(pk > 0.01, `PolySynth must produce audible signal after state restore + multi-point events (peak=${pk})`);
    } finally {
      await stream.close();
    }

    // 4. Standalone VST3 Engineering Test Bench (scripts/vst3-lab.mjs)
    const { stdout: synthOut } = await execFileAsync(process.execPath, [
      path.join(ROOT, 'scripts', 'vst3-lab.mjs'),
      '--plugin', POLY_SYNTH,
      '--sr', '48000',
      '--block', '128',
      '--blocks', '16',
    ], { cwd: ROOT });
    const synthReport = JSON.parse(synthOut);
    assert.equal(synthReport.ok, true, 'vst3-lab.mjs must PASS on PolySynth.vst3');
    assert.ok(synthReport.report.stages.streamProcess.peak > 0.01);

    const { stdout: fxOut } = await execFileAsync(process.execPath, [
      path.join(ROOT, 'scripts', 'vst3-lab.mjs'),
      '--plugin', CHANNEL_FX,
      '--sr', '48000',
      '--block', '128',
      '--blocks', '16',
    ], { cwd: ROOT });
    const fxReport = JSON.parse(fxOut);
    assert.equal(fxReport.ok, true, 'vst3-lab.mjs must PASS on ChannelFX.vst3');
    assert.ok(fxReport.report.stages.streamProcess.peak > 0.01);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Group C — 32-byte JMCK Hardware Clock + Multi-Track Simultaneous JMCI FX Taps (Section 30)', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'atlas-3543-multitap-'));
  const dm = createAtlasDeviceManager({ configDir: tmpDir });
  const live = createSignalLiveEngine({ allowedVstRoots: [path.join(ROOT, 'native', 'vst3')] });
  try {
    dm.attachLiveEngine(live);
    const cfg = await dm.configure({ backend: 'synthetic', sampleRate: 48000, bufferSize: 128 });
    assert.equal(cfg.ok, true);

    // Start TWO independent audio monitor tracks with real ChannelFX.vst3 inserts
    await live.startMonitorSession({
      trackId: 101,
      pluginPath: CHANNEL_FX,
      sampleRate: 48000,
      blockSize: 128,
      monitorMode: 'on',
      armed: true,
    });
    await live.startMonitorSession({
      trackId: 102,
      pluginPath: CHANNEL_FX,
      sampleRate: 48000,
      blockSize: 128,
      monitorMode: 'on',
      armed: true,
    });

    // Enable BOTH independent physical mic taps simultaneously (In 1 -> Track 101, In 2 -> Track 102)
    const tapRes = dm.setInputTaps([
      { enabled: true, trackId: 101, inputChL: 0, inputChR: 0, stereo: false, monoSum: false },
      { enabled: true, trackId: 102, inputChL: 1, inputChR: 1, stereo: false, monoSum: false },
    ]);
    assert.equal(tapRes.ok, true);
    assert.equal(tapRes.count, 2);

    await new Promise((r) => setTimeout(r, 260));
    const st = dm.getStatus();
    assert.ok(st.clockTicksReceived > 5, `32-byte JMCK clock ticks must flow (got ${st.clockTicksReceived})`);
    assert.ok(st.absSamplePos > 0, `64-bit absSamplePos must advance (got ${st.absSamplePos})`);
    assert.ok(st.clockEpoch >= 1, 'clockEpoch must be >= 1');

    const trace = live.getSignalTrace();
    const mon101 = trace.audioMonitorRoutes.find((r) => Number(r.trackId) === 101);
    const mon102 = trace.audioMonitorRoutes.find((r) => Number(r.trackId) === 102);
    assert.ok(mon101 && mon101.blocksProcessed > 0 && mon101.outputPeak > 0.01, `Track 101 FX tap must process real audio (${JSON.stringify(mon101)})`);
    assert.ok(mon102 && mon102.blocksProcessed > 0 && mon102.outputPeak > 0.01, `Track 102 FX tap must process real audio simultaneously (${JSON.stringify(mon102)})`);
  } finally {
    await live.shutdown();
    await dm.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Group D — Structural Source Guards (BUG-018 Single Source of Truth, Non-Destructive REC, Mixed Playback)', async () => {
  const appSrc = await readFile(path.join(ROOT, 'src', 'App.tsx'), 'utf8');
  assert.ok(appSrc.includes('const savedSlotRoute = readRoute(t.id)'), 'resolveTrackInputChannels must consult desktopU1 readRoute(t.id)');
  assert.ok(appSrc.includes('const signalGraphTrackIds = new Set<number>()'), 'scheduleAllTrackAudio must not early-return and drop non-FX audio tracks');
  assert.ok(appSrc.includes('syncNativeInputTaps(activeFxTaps)'), 'App.tsx must sync multi-track FX taps');
  assert.ok(!appSrc.includes('t.audioOnly && t.inputRoute?.leftChannel === entry.channel'), 'stopRecordingTake must never destructively overwrite unrelated tracks by channel match');
  assert.ok(appSrc.includes("window.addEventListener('jmc:input-route-changed'"), 'App.tsx must re-sync monitoring when desktopU1 route changes');
});
