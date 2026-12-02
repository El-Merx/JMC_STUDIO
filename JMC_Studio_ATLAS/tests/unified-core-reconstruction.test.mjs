/**
 * ATLAS UNIFIED CORE — Comprehensive Regression & Reconstruction Verification Suite.
 *
 * Covers BUG-001 through BUG-007 with real compiled C++17 native engines (`jmc-signal-engine`,
 * `jmc-vst3-host`, reference VST3/VSTi bundles), `atlas-device-manager.mjs`,
 * `signal-live-engine.mjs`, and frontend/Electron source invariants. Zero fake passes.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAtlasDeviceManager } from '../server/atlas-device-manager.mjs';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';
import { signalEnginePath } from '../server/signal-core.mjs';
import { openPluginStream, renderThroughPlugin } from '../server/vst-host.mjs';
import { loadHardware, saveHardware } from '../src/utils/desktopU1.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const POLY_SYNTH = path.join(ROOT, 'native', 'vst3', 'bundles', 'JMC_Reference_PolySynth.vst3');
const CHANNEL_FX = path.join(ROOT, 'native', 'vst3', 'bundles', 'JMC_Reference_ChannelFX.vst3');

function readFloat32Wav(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF', 'WAV must start with RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE', 'WAV must contain WAVE');
  const audioFormat = buf.readUInt16LE(20);
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const bitsPerSample = buf.readUInt16LE(34);
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const sz = buf.readUInt32LE(offset + 4);
    if (id === 'data') {
      const frames = Math.floor(sz / (channels * (bitsPerSample / 8)));
      const planar = Array.from({ length: channels }, () => new Float32Array(frames));
      const base = offset + 8;
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < channels; c++) {
          planar[c][i] = buf.readFloatLE(base + (i * channels + c) * 4);
        }
      }
      return { audioFormat, channels, sampleRate, bitsPerSample, frames, planar };
    }
    offset += 8 + sz;
  }
  throw new Error('data chunk not found');
}

function rms(arr, skip = 0) {
  let sum = 0;
  let n = 0;
  for (let i = skip; i < arr.length; i++) {
    sum += arr[i] * arr[i];
    n++;
  }
  return n > 0 ? Math.sqrt(sum / n) : 0;
}

function makeSine(n, freq, sr, amp = 0.5) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return out;
}

async function runDuplexFixture({ extraArgs = [], commands = [], runMs = 260, dumpWavPath }) {
  const bin = signalEnginePath();
  assert.ok(bin, 'jmc-signal-engine binary must be compiled');
  const args = [
    'duplex',
    '--backend', 'synthetic',
    '--rate', '48000',
    '--block', '128',
    '--dump-out-wav', dumpWavPath,
    ...extraArgs,
  ];
  const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const events = [];
  let outBuf = '';
  const startedPromise = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('duplex start timeout')), 5000);
    child.stdout.on('data', (chunk) => {
      outBuf += chunk.toString('utf8');
      let nl;
      while ((nl = outBuf.indexOf('\n')) >= 0) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          events.push(ev);
          if (ev.event === 'started') {
            clearTimeout(t);
            resolve(ev);
          }
        } catch { /* ignore */ }
      }
    });
    child.on('error', reject);
  });

  await startedPromise;
  for (const cmd of commands) {
    child.stdin.write(JSON.stringify(cmd) + '\n');
  }
  await new Promise((r) => setTimeout(r, runMs));
  child.stdin.write(JSON.stringify({ cmd: 'status' }) + '\n');
  await new Promise((r) => setTimeout(r, 30));
  child.stdin.write(JSON.stringify({ cmd: 'stop' }) + '\n');

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('duplex stop timeout'));
    }, 3000);
    child.once('close', () => { clearTimeout(t); resolve(); });
  });
  return events;
}

// =========================================================================
// BUG-001: Authoritative Device Manager + Persistence + Zero Silent Fallback
// =========================================================================
test('BUG-001: loadHardware persists all native ASIO/WASAPI/buffer/SR/output-pair settings across restarts', () => {
  const store = new Map();
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
  try {
    const saved = {
      videoDeviceId: 'cam-1',
      audioInputDeviceId: 'in-1',
      audioOutputDeviceId: 'out-1',
      channelMode: 'mono_left',
      musicMode: true,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      recordingLatencyCompMs: 12,
      audioDriverBackend: 'asio',
      nativeAudioDeviceId: 'UMC ASIO Driver',
      nativeOutputDeviceId: 'UMC ASIO Driver',
      sampleRatePreferred: 48000,
      bufferSizeSamples: 64,
      nativeFormat: 'pcm24',
      nativeArmedChannels: [1, 2, 3, 4],
      lowLatencyMode: true,
      hardwareDirectMonitor: false,
      mainOutputPairLeft: 2,
      mainOutputPairRight: 3,
    };
    assert.equal(saveHardware(saved), true);
    const restored = loadHardware({
      videoDeviceId: '',
      audioInputDeviceId: '',
      audioOutputDeviceId: '',
      channelMode: 'stereo',
      musicMode: false,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      recordingLatencyCompMs: 65,
    });
    assert.equal(restored.audioDriverBackend, 'asio');
    assert.equal(restored.nativeAudioDeviceId, 'UMC ASIO Driver');
    assert.equal(restored.sampleRatePreferred, 48000);
    assert.equal(restored.bufferSizeSamples, 64);
    assert.equal(restored.nativeFormat, 'pcm24');
    assert.deepEqual(restored.nativeArmedChannels, [1, 2, 3, 4]);
    assert.equal(restored.lowLatencyMode, true);
    assert.equal(restored.channelMode, 'mono_left');
    assert.equal(restored.mainOutputPairLeft, 2);
    assert.equal(restored.mainOutputPairRight, 3);
  } finally {
    globalThis.localStorage = prevLS;
  }
});

test('BUG-001 & BUG-002: AtlasDeviceManager opens 64-smp full-duplex, reconfigures safely, rejects invalid backend without silent fallback, and calibrates loopback accurately', async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-devmgr-'));
  const dm = createAtlasDeviceManager({ configDir: cfgDir });
  const live = createSignalLiveEngine();
  dm.attachLiveEngine(live);

  try {
    // 1. Open 64-sample synthetic full-duplex with exact 256-sample synthetic loopback delay
    const openRes = await dm.configure({
      backend: 'synthetic',
      sampleRate: 48000,
      bufferSize: 64,
      mainOutputPairLeft: 0,
      mainOutputPairRight: 1,
      syntheticLoopbackDelay: 256,
    });
    assert.equal(openRes.ok, true, `Expected synthetic duplex open, got: ${openRes.error}`);
    assert.equal(openRes.status.nativeActive, true);
    assert.equal(openRes.status.active.effectiveSampleRate, 48000);
    assert.equal(openRes.status.active.effectiveBuffer, 64);
    assert.equal(openRes.status.active.inputChannels, 18);
    assert.equal(openRes.status.active.outputChannels, 2);
    assert.equal(openRes.status.latency.calculatedRoundtripMs, 2.67);

    // Wait briefly for TCP PCM bridge to connect and verify live engine knows native output is active
    await new Promise((r) => setTimeout(r, 80));
    const stBridge = dm.getStatus();
    assert.equal(stBridge.pcmBridgeConnected, true, 'TCP JMCP bridge must connect to duplex engine');
    assert.equal(live.getStatus().nativeOutputActive, true, 'Live engine must report nativeOutputActive=true');

    // 2. Measure loopback latency inside compiled C++17 duplex callback (exact 256-sample delay)
    const lb = await dm.runLoopbackCalibration({ inputCh: 0, timeoutMs: 2500 });
    assert.equal(lb.ok, true, `Loopback calibration should succeed: ${lb.error || lb.message}`);
    assert.equal(lb.measuredSamples, 256, `Expected exact 256-sample loopback delay, got ${lb.measuredSamples}`);
    assert.ok(Math.abs(lb.measuredMs - 5.33) < 0.05, `Expected ~5.33 ms, got ${lb.measuredMs}`);

    // 3. Reconfigure cleanly from 64 smp -> 128 smp without leaks
    const reconf = await dm.configure({
      backend: 'synthetic',
      sampleRate: 48000,
      bufferSize: 128,
    });
    assert.equal(reconf.ok, true);
    assert.equal(reconf.status.active.effectiveBuffer, 128);

    // 4. Persisted device-config.json must match last valid configuration
    const persisted = JSON.parse(fs.readFileSync(path.join(cfgDir, 'device-config.json'), 'utf8'));
    assert.equal(persisted.backend, 'synthetic');
    assert.equal(persisted.bufferSize, 128);

    // 5. Diagnostic report (Section 24)
    const report = await dm.buildDiagnosticReport();
    assert.ok(report.generatedAt && report.host && report.audioDevice && report.liveEngine);
    assert.equal(report.audioDevice.active.effectiveBuffer, 128);

    // 6. Request unavailable backend on Linux ('asio') -> MUST fail explicitly with ZERO silent fallback!
    if (process.platform !== 'win32') {
      const failRes = await dm.configure({ backend: 'asio', sampleRate: 48000, bufferSize: 128 });
      assert.equal(failRes.ok, false, 'ASIO must explicitly fail on non-Windows without silent fallback');
      assert.equal(failRes.status.state, 'driver_error');
      assert.equal(failRes.status.nativeActive, false);
      assert.equal(failRes.status.active.openedDevice, '');
      assert.equal(live.getStatus().nativeOutputActive, false);
    }
  } finally {
    await dm.close();
    await live.shutdown();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

// =========================================================================
// BUG-003: Mono-to-Stereo Equal-Power Pan Law (Cases A-G in REAL C++17 DSP!)
// =========================================================================
test('BUG-003 Cases A-C: Mono mic on Ch 1 monitors equally in BOTH ears at Center, Hard-Left at -1, Hard-Right at +1', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-bug003-'));
  try {
    // Case A: Mono Input 1 (Ch 0 = 440Hz, Ch 1 = silent), Pan = 0.0 -> L == R (centered in both headphones!)
    const wavCenter = path.join(tmp, 'caseA_center.wav');
    await runDuplexFixture({
      extraArgs: ['--ch0-amp', '0.5', '--ch1-amp', '0.0'],
      commands: [{ cmd: 'set_monitor', slot: 0, enabled: true, stereo: false, inputChL: 0, gain: 1.0, pan: 0.0, muted: false }],
      dumpWavPath: wavCenter,
    });
    const wA = readFloat32Wav(wavCenter);
    assert.ok(wA.frames > 2000, 'Must capture audio frames');
    const rmsAL = rms(wA.planar[0], 512);
    const rmsAR = rms(wA.planar[1], 512);
    assert.ok(rmsAL > 0.2, `Case A L must be audible, got ${rmsAL}`);
    assert.ok(rmsAR > 0.2, `Case A R must be audible (NOT one ear!), got ${rmsAR}`);
    assert.ok(Math.abs(rmsAL - rmsAR) / rmsAL < 0.01, `Case A L/R mismatch: L=${rmsAL}, R=${rmsAR}`);

    // Case B: Mono Input 1, Pan = -1.0 (Hard Left) -> L audible, R silent
    const wavLeft = path.join(tmp, 'caseB_left.wav');
    await runDuplexFixture({
      extraArgs: ['--ch0-amp', '0.5', '--ch1-amp', '0.0'],
      commands: [{ cmd: 'set_monitor', slot: 0, enabled: true, stereo: false, inputChL: 0, gain: 1.0, pan: -1.0, muted: false }],
      dumpWavPath: wavLeft,
    });
    const wB = readFloat32Wav(wavLeft);
    assert.ok(rms(wB.planar[0], 512) > 0.3, 'Case B L must be strong');
    assert.ok(rms(wB.planar[1], 512) < 0.001, 'Case B R must be silent at pan -1');

    // Case C: Mono Input 1, Pan = +1.0 (Hard Right) -> R audible, L silent
    const wavRight = path.join(tmp, 'caseC_right.wav');
    await runDuplexFixture({
      extraArgs: ['--ch0-amp', '0.5', '--ch1-amp', '0.0'],
      commands: [{ cmd: 'set_monitor', slot: 0, enabled: true, stereo: false, inputChL: 0, gain: 1.0, pan: 1.0, muted: false }],
      dumpWavPath: wavRight,
    });
    const wC = readFloat32Wav(wavRight);
    assert.ok(rms(wC.planar[1], 512) > 0.3, 'Case C R must be strong');
    assert.ok(rms(wC.planar[0], 512) < 0.001, 'Case C L must be silent at pan +1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-003 Cases D-G: True Stereo separation, simultaneous true-mono WAV capture, strict Mute & Solo in C++17 duplex', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-bug003-dg-'));
  try {
    // Case D: Stereo Input (Ch 0 = 440 Hz only, Ch 1 = 0) in stereo mode -> stays ONLY on Left (true L/R preservation!)
    const wavStereo = path.join(tmp, 'caseD_stereo.wav');
    await runDuplexFixture({
      extraArgs: ['--ch0-amp', '0.5', '--ch1-amp', '0.0'],
      commands: [{ cmd: 'set_monitor', slot: 0, enabled: true, stereo: true, inputChL: 0, inputChR: 1, gain: 1.0, pan: 0.0, muted: false }],
      dumpWavPath: wavStereo,
    });
    const wD = readFloat32Wav(wavStereo);
    assert.ok(rms(wD.planar[0], 512) > 0.2, 'Case D stereo L must carry Ch 0');
    assert.ok(rms(wD.planar[1], 512) < 0.001, 'Case D stereo R must carry Ch 1 (silent) with zero bleed');

    // Case E: Simultaneous true-mono WAV recording of Ch 0 while monitoring mono->stereo centered!
    const wavMonE = path.join(tmp, 'caseE_mon.wav');
    const recDir = path.join(tmp, 'rec');
    fs.mkdirSync(recDir, { recursive: true });
    const eventsE = await runDuplexFixture({
      extraArgs: ['--ch0-amp', '0.5', '--ch1-amp', '0.0'],
      commands: [
        { cmd: 'set_monitor', slot: 0, enabled: true, stereo: false, inputChL: 0, gain: 1.0, pan: 0.0, muted: false },
        { cmd: 'start_record', outDir: recDir, prefix: 'vox', arm: [0], format: 'float32' },
      ],
      runMs: 280,
      dumpWavPath: wavMonE,
    });
    const wMonE = readFloat32Wav(wavMonE);
    assert.ok(rms(wMonE.planar[0], 512) > 0.2 && rms(wMonE.planar[1], 512) > 0.2, 'Monitor must be stereo centered during mono REC');
    const recFile = path.join(recDir, 'vox_ch01.wav');
    assert.ok(fs.existsSync(recFile), 'True mono WAV take must be written to disk');
    const wRec = readFloat32Wav(recFile);
    assert.equal(wRec.channels, 1, 'Recorded vocal take MUST be 1-channel true MONO WAV');
    assert.ok(rms(wRec.planar[0], 128) > 0.25, 'Recorded mono WAV must contain full dry signal');
    assert.ok(eventsE.some((e) => e.event === 'record_started'));

    // Case F: Mute silences monitoring completely
    const wavMute = path.join(tmp, 'caseF_mute.wav');
    await runDuplexFixture({
      extraArgs: ['--ch0-amp', '0.5', '--ch1-amp', '0.0'],
      commands: [{ cmd: 'set_monitor', slot: 0, enabled: true, stereo: false, inputChL: 0, gain: 1.0, pan: 0.0, muted: true }],
      dumpWavPath: wavMute,
    });
    const wF = readFloat32Wav(wavMute);
    assert.equal(rms(wF.planar[0], 512), 0, 'Case F Mute must produce exact 0.0 on L');
    assert.equal(rms(wF.planar[1], 512), 0, 'Case F Mute must produce exact 0.0 on R');

    // Case G: Solo on slot 1 silences non-soloed slot 0
    const wavSolo = path.join(tmp, 'caseG_solo.wav');
    await runDuplexFixture({
      extraArgs: ['--ch0-amp', '0.5', '--ch1-amp', '0.0'],
      commands: [
        { cmd: 'set_monitor', slot: 0, enabled: true, stereo: false, inputChL: 0, gain: 1.0, pan: 0.0, muted: false, solo: false },
        { cmd: 'set_monitor', slot: 1, enabled: true, stereo: false, inputChL: 1, gain: 1.0, pan: 0.0, muted: false, solo: true },
      ],
      dumpWavPath: wavSolo,
    });
    const wG = readFloat32Wav(wavSolo);
    assert.equal(rms(wG.planar[0], 512), 0, 'Case G Solo on silent slot 1 must silence non-soloed slot 0');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =========================================================================
// BUG-004: Live VSTi Monitoring Matrix (Transport Stopped + Strict Mute + Auto-Select)
// =========================================================================
test('BUG-004: Virtual instruments sound immediately with transport stopped, honor monitor OFF/AUTO/ON, strict Mute, and simultaneous vocal monitor', async () => {
  assert.ok(fs.existsSync(POLY_SYNTH), 'PolySynth.vst3 must exist');
  assert.ok(fs.existsSync(CHANNEL_FX), 'ChannelFX.vst3 must exist');
  const engine = createSignalLiveEngine();
  try {
    // Transport explicitly STOPPED
    engine.setTransportContext({ playing: false, tempo: 120, sigNum: 4, sigDen: 4 });
    // Verify 64-sample block size is accepted (BUG-002)
    const rtCfg = engine.startRealtimeOutput({ sampleRate: 48000, blockSize: 64 });
    assert.equal(rtCfg.blockSize, 64);
    engine.stopRealtimeOutput();

    await engine.configureMidiRoute({
      trackId: 10,
      deviceId: 'all',
      channel: 0,
      vstiPluginPath: POLY_SYNTH,
      sampleRate: 48000,
      blockSize: 128,
      armed: false,
      monitorMode: 'on',
    });

    // 1. Live MIDI NoteOn with transport STOPPED and unarmed track (monitorMode='on') -> MUST SOUND!
    engine.ingestMidiEvent({ type: 'noteOn', deviceId: 'smk25', channel: 0, pitch: 60, velocity: 110 });
    let peakOn = 0;
    for (let i = 0; i < 4; i++) {
      const m = await engine.renderRealtimeMasterBlock(128);
      peakOn = Math.max(peakOn, m.masterPeak);
    }
    assert.ok(peakOn > 0.05, `Live VSTi with transport STOPPED must produce audio, got peak=${peakOn}`);

    // 2. Strict Mute contract: muted=true MUST silence monitoring even with monitorMode='on'!
    engine.updateTrackMix(10, { muted: true });
    const mutedBlock = await engine.renderRealtimeMasterBlock(128);
    assert.equal(mutedBlock.masterPeak, 0, 'BUG-004/Section 12: Mute MUST silence live VSTi monitoring');

    // Unmute -> audio resumes immediately
    engine.updateTrackMix(10, { muted: false });
    const unmutedBlock = await engine.renderRealtimeMasterBlock(128);
    assert.ok(unmutedBlock.masterPeak > 0.02, 'Unmuting must restore held VSTi note');

    // Release note
    engine.ingestMidiEvent({ type: 'noteOff', deviceId: 'smk25', channel: 0, pitch: 60, velocity: 0 });
    engine.panic(10);
    for (let i = 0; i < 6; i++) await engine.renderRealtimeMasterBlock(128);

    // 3. monitorMode='auto' with unarmed track: silent when unselected, audible immediately when selected!
    engine.updateTrackMix(10, { monitorMode: 'auto', armed: false });
    engine.setSelectedTrack(999);
    const rej = engine.ingestMidiEvent({ type: 'noteOn', deviceId: 'smk25', channel: 0, pitch: 64, velocity: 100 });
    assert.equal(rej.matchedTracks.length, 0, 'Unarmed & unselected AUTO track must not trigger');

    engine.setSelectedTrack(10);
    const acc = engine.ingestMidiEvent({ type: 'noteOn', deviceId: 'smk25', channel: 0, pitch: 64, velocity: 100 });
    assert.deepEqual(acc.matchedTracks, [10], 'Selected AUTO instrument track must receive live MIDI immediately');
    let autoPeak = 0;
    for (let i = 0; i < 3; i++) {
      const m = await engine.renderRealtimeMasterBlock(128);
      autoPeak = Math.max(autoPeak, m.masterPeak);
    }
    assert.ok(autoPeak > 0.05, `Selected AUTO VSTi must produce audio with transport stopped, got peak=${autoPeak}`);

    // 4. Simultaneous live vocal monitor + live VSTi on Master bus
    await engine.startMonitorSession({
      trackId: 1,
      pluginPath: CHANNEL_FX,
      sampleRate: 48000,
      blockSize: 128,
      monitorMode: 'on',
      armed: false,
    });
    const vox = makeSine(128, 330, 48000, 0.3);
    await engine.processMonitorBlock(1, vox, vox, { enqueueToMaster: true });
    await engine.processMonitorBlock(1, vox, vox, { enqueueToMaster: true });
    const combined = await engine.renderRealtimeMasterBlock(128);
    assert.ok(combined.masterPeak > 0.1, 'Simultaneous vocal monitor + live VSTi must sum cleanly on Master');
  } finally {
    await engine.shutdown();
  }
});

// =========================================================================
// BUG-005: Commercial VST3 Host Hardening (IPlugInterfaceSupport, ProcessContext, 0xFFFFFFFC Live State Reload)
// =========================================================================
test('BUG-005: VST3 stream supports 0xFFFFFFFC live state reload without process restart & implements IPlugInterfaceSupport + full ProcessContext', async () => {
  // 1. Capture a valid plugin state with Gain = -12 dB from ChannelFX via offline render
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-bug005-'));
  try {
    const stateFile = path.join(tmp, 'fx_minus12.state');
    const dummyWav = path.join(tmp, 'out.wav');
    await renderThroughPlugin({
      pluginPath: CHANNEL_FX,
      outputWav: dummyWav,
      durationSec: 0.05,
      sampleRate: 48000,
      block: 128,
      params: { 0: -12.0 },
      stateOut: stateFile,
    });
    const stateB64 = fs.readFileSync(stateFile).toString('base64');
    assert.ok(stateB64.length > 0, 'ChannelFX state file must be non-empty');

    // 2. Open persistent stream at 0 dB unity -> verify unity RMS -> push 0xFFFFFFFC state (-12 dB) LIVE -> verify ~0.25x amplitude!
    const stream = await openPluginStream({
      pluginPath: CHANNEL_FX,
      sampleRate: 48000,
      block: 128,
      params: { 0: 0.0 },
    });
    try {
      const s = makeSine(128, 440, 48000, 0.5);
      await stream.process(s, s);
      const bUnity = await stream.process(s, s);
      const rUnity = rms(bUnity.L);
      assert.ok(rUnity > 0.3, `Expected unity RMS > 0.3, got ${rUnity}`);

      const stAck = await stream.setStateBase64(stateB64);
      assert.equal(stAck.ok, true, '0xFFFFFFFC setStateBase64 must succeed on active stream');
      assert.equal(stAck.accepted, true, '0xFFFFFFFC setStateBase64 must be accepted by plugin');
      let rAtten = 0;
      for (let i = 0; i < 4; i++) {
        const b = await stream.process(s, s);
        rAtten = rms(b.L);
      }
      const ratio = rAtten / rUnity;
      assert.ok(Math.abs(ratio - 0.2512) < 0.04, `Expected ~0.251 (-12 dB) after live 0xFFFFFFFC state reload, got ${ratio.toFixed(4)}`);
    } finally {
      stream.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 3. Verify C++17 host_core.h contract for commercial plugins (EZdrummer / EZbass)
  const hostCore = fs.readFileSync(path.join(ROOT, 'native', 'vst3', 'host', 'host_core.h'), 'utf8');
  assert.ok(hostCore.includes('public IPlugInterfaceSupport'), 'HostApp must implement Steinberg Vst::IPlugInterfaceSupport');
  assert.ok(hostCore.includes('isPlugInterfaceSupported'), 'HostApp must override isPlugInterfaceSupported');
  assert.ok(hostCore.includes('ProcessContext::kSystemTimeValid'), 'ProcessContext must supply kSystemTimeValid');
  assert.ok(hostCore.includes('ProcessContext::kContTimeValid'), 'ProcessContext must supply kContTimeValid');
  assert.ok(hostCore.includes('continousTimeSamples'), 'ProcessContext must populate continousTimeSamples');
});

// =========================================================================
// BUG-003, BUG-004, BUG-006 Structural Frontend/Electron Invariants
// =========================================================================
test('BUG-003/004/006: Electron autoplay switch, StudioAudioEngine mono preservation, worklet queue cap, and MixerPanel React Portal menu', () => {
  const electronMain = fs.readFileSync(path.join(ROOT, 'desktop', 'main.cjs'), 'utf8');
  assert.ok(
    electronMain.includes("appendSwitch('autoplay-policy','no-user-gesture-required')"),
    'BUG-004: Electron must allow no-user-gesture audio output for immediate live WebMIDI'
  );

  const audioEng = fs.readFileSync(path.join(ROOT, 'src', 'audio', 'StudioAudioEngine.ts'), 'utf8');
  assert.ok(
    audioEng.includes("this.setInputChannelMode(route && left === right ? 'mono_left' : mode);"),
    'BUG-003: StudioAudioEngine.setInputRoute must NEVER overwrite mono_left/mono_right/mono_sum back to stereo'
  );

  const midiSvc = fs.readFileSync(path.join(ROOT, 'src', 'audio', 'midiLiveService.ts'), 'utf8');
  assert.ok(
    !midiSvc.includes('Math.max(512, Math.min(3072, this.state.blockSize * 3))'),
    'BUG-002: Artificial 512-frame / 3x queue bloat must be removed from midiLiveService.ts'
  );

  const mixerSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'MixerPanel.tsx'), 'utf8');
  assert.ok(mixerSrc.includes("import { createPortal } from 'react-dom'"), 'BUG-006: MixerPanel must import createPortal');
  assert.ok(mixerSrc.includes('createPortal('), 'BUG-006: Track context menu must render through React Portal');
  assert.ok(mixerSrc.includes('document.body'), 'BUG-006: Portal must target document.body to escape overflow:hidden');
  assert.ok(mixerSrc.includes("position: 'fixed'") && mixerSrc.includes('zIndex: 9999'), 'BUG-006: Portal menu must use fixed positioning and zIndex 9999');
  assert.ok(mixerSrc.includes("e.key === 'Escape'") && mixerSrc.includes("e.key === 'ArrowDown'"), 'BUG-006: Portal menu must support Escape and Arrow keyboard navigation');
});
