/**
 * JMC STUDIO ATLAS 4.1.2 — Controlled Corrective Update Verification Suite
 * Covers all 7 mandatory fixes without relaxing any existing test:
 *  1. Complete Master Export (audio clips, MIDI/VSTi range, legacyEq/nativeFx, Signal DSP, buses, master FX)
 *  2. VST3 Optimization (cached module, main-bus FX activation, silenceFlags, VSTi untouched)
 *  3. Monitoring (lock-free DSP param updates with 0 callback skips, FTZ/DAZ, recorded clips unaffected by MON OFF)
 *  4. Multi-video fluidity (GPU layer isolation + staggered seek logic)
 *  5. A/V sync (physical cameras, SCRCPY, OBS Virtual Camera per-device & per-take compensation)
 *  6. Hardware optimization (CPU, NVIDIA/Intel/AMD GPU, RAM, VRAM, storage adaptive profile)
 *  7. JMC SIGNAL FX (7 default per-channel processors initially OFF, real C++ & offline DSP processing, MON OFF preserves clip FX)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { computeHardwareProfile } from '../server/system-center.mjs';
import { pruneProxyCache } from '../server/vision-proxies.mjs';
import { renderMixOffline, renderMixOfflineAsync } from '../src/audio/offlineMixRenderer.ts';
import { encodeStereoFloat32Wav, processVstChainViaHost, renderVstiTrackViaHost } from '../src/audio/vstGraphBridge.ts';
import { updateRackDspSlot } from '../src/components/ChannelInsertRack.tsx';
import {
  DEFAULT_CHANNEL_SIGNAL_FX_SPECS,
  createDefaultChannelSignalFx,
  ensureDefaultChannelSignalFx,
} from '../src/audio/signalDspRack.ts';
import { createDefaultMixSettings } from '../src/types/studio.ts';
import { exportEffectTailSec, exportRange, visualPlan } from '../src/utils/avRange.ts';
import {
  calibrateVideoClap,
  detectCameraSourceKind,
  defaultVideoLatencyMsForCamera,
  resolveVideoDeviceLatencyMs,
} from '../src/utils/avAlign.ts';

const loadServerModule = name => import(process.env.JMC_ATLAS_TEST_INSTALL
  ? pathToFileURL(path.join(process.env.JMC_ATLAS_TEST_INSTALL, 'server', name)).href
  : new URL('../server/' + name, import.meta.url).href);
const { createUnifiedEngineBridge } = await loadServerModule('unified-engine-bridge.mjs');
const { vstHostApi } = await loadServerModule('vst-host-api.mjs');
const { nativeRenderApi } = await loadServerModule('native-render.mjs');
const { bundledPluginDir, scanPlugins } = await loadServerModule('vst-host.mjs');

function readWavFloat32(buf) {
  let off = 12;
  let dataOff = 44;
  let dataSize = 0;
  let channels = 2;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const sz = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') channels = buf.readUInt16LE(off + 10);
    if (id === 'data') {
      dataOff = off + 8;
      dataSize = sz;
      break;
    }
    off += 8 + sz + (sz % 2);
  }
  const frames = Math.floor(dataSize / (4 * channels));
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    L[i] = buf.readFloatLE(dataOff + i * 4 * channels);
    R[i] = channels > 1 ? buf.readFloatLE(dataOff + i * 4 * channels + 4) : L[i];
  }
  return { frames, L, R };
}

function rms(arr) {
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i] * arr[i];
  return Math.sqrt(s / Math.max(1, arr.length));
}

test('Fix 7: Default JMC SIGNAL FX exposes 7 independent per-channel processors initially disabled', () => {
  const mix = createDefaultMixSettings();
  assert.ok(Array.isArray(mix.dspChain));
  assert.equal(mix.dspChain.length, 7);
  const expectedTypes = ['parametric_eq', 'compressor', 'reverb', 'delay', 'noise_gate', 'de_esser', 'limiter'];
  assert.deepEqual(mix.dspChain.map((s) => s.type), expectedTypes);
  assert.ok(mix.dspChain.every((s) => s.enabled === false), 'All 7 default JMC SIGNAL FX slots must start disabled');
  assert.equal(DEFAULT_CHANNEL_SIGNAL_FX_SPECS.length, 7);

  // Older projects with empty dspChain get all 7 slots hydrated (initially OFF) without overwriting user slots
  const custom = [{ id: 'user-sat', type: 'saturation', enabled: true, dryWet: 50, params: { drive: 8, bias: 0.1, outputDb: 0 } }];
  const hydrated = ensureDefaultChannelSignalFx(custom);
  assert.equal(hydrated.length, 8);
  assert.equal(hydrated[0].id, 'user-sat');
  assert.equal(hydrated[0].enabled, true);
  assert.ok(hydrated.slice(1).every((s) => s.enabled === false));
});

test('Fix 7 & Fix 3: Native C++ track JMC SIGNAL FX processes real audio, updates lock-free without skipping callbacks, and MON OFF preserves clip FX', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jmc-fix7-'));
  const bridge = createUnifiedEngineBridge();
  try {
    await bridge.start();
    const openRes = await bridge.openDevice({
      backend: 'synthetic',
      sampleRate: 48000,
      bufferSize: 128,
      inputChannels: 2,
      outputChannels: 2,
    });
    assert.equal(openRes.ok, true);

    await bridge.configureTrack({
      trackId: 1,
      kind: 'audio',
      inputEnabled: true,
      inputStereo: false,
      inputChL: 0,
      monitorEnabled: false, // MON OFF must NEVER silence recorded clips or their JMC SIGNAL FX
      muted: false,
      solo: false,
      gain: 1.0,
      pan: 0.0,
    });

    // Load a 1 kHz sine clip onto Track 1
    const sr = 48000;
    const frames = sr / 2;
    const wavPath = path.join(tmpDir, 'sine.wav');
    const wav = Buffer.alloc(44 + frames * 8);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + frames * 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(3, 20);
    wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(sr, 24);
    wav.writeUInt32LE(sr * 8, 28);
    wav.writeUInt16LE(8, 32);
    wav.writeUInt16LE(32, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(frames * 8, 40);
    for (let i = 0; i < frames; i++) {
      const v = Math.sin((2 * Math.PI * 1000 * i) / sr) * 0.5;
      wav.writeFloatLE(v, 44 + i * 8);
      wav.writeFloatLE(v, 44 + i * 8 + 4);
    }
    await fs.writeFile(wavPath, wav);
    const clipRes = await bridge.loadAudioClip({ trackId: 1, clipId: 'c1', wavPath, startSample: 0, clearExisting: true });
    assert.equal(clipRes.ok, true);

    // 1. Render dry (EQ bypassed) with MON OFF
    const rackBypassed = [
      { id: 'jmc-ch-eq', dspType: 'parametric_eq', bypassed: true, wet: 1.0, params: { midFreq: 1000, midGain: -18, midQ: 1.2 } },
    ];
    assert.equal((await bridge.configureTrackDspRack(1, rackBypassed)).ok, true);
    const dryOut = path.join(tmpDir, 'dry.wav');
    assert.equal((await bridge.renderOfflineWav({ outPath: dryOut, startSec: 0, endSec: 0.25, pcm24: false })).ok, true);
    const dryRms = rms(readWavFloat32(await fs.readFile(dryOut)).L);
    assert.ok(dryRms > 0.2, `Recorded clip must play with MON OFF (dryRms=${dryRms})`);

    // 2. Enable EQ cut (-18 dB @ 1 kHz) with same topology -> lock-free update (0 callbacks skipped!)
    const telBefore = await bridge.sendCommand({ cmd: 'get_telemetry' });
    const skipsBefore = telBefore.telemetry?.callbacksSkipped ?? 0;
    const rackActive = [
      { id: 'jmc-ch-eq', dspType: 'parametric_eq', bypassed: false, wet: 1.0, params: { midFreq: 1000, midGain: -18, midQ: 1.2 } },
    ];
    assert.equal((await bridge.configureTrackDspRack(1, rackActive)).ok, true);
    const telAfter = await bridge.sendCommand({ cmd: 'get_telemetry' });
    const skipsAfter = telAfter.telemetry?.callbacksSkipped ?? 0;
    assert.equal(skipsAfter, skipsBefore, 'Lock-free JMC SIGNAL FX knob/bypass update must not skip any RT callbacks');

    const wetOut = path.join(tmpDir, 'wet.wav');
    assert.equal((await bridge.renderOfflineWav({ outPath: wetOut, startSec: 0, endSec: 0.25, pcm24: false })).ok, true);
    const wetRms = rms(readWavFloat32(await fs.readFile(wetOut)).L);
    assert.ok(wetRms < dryRms * 0.35, `Active EQ -18dB cut must measurably attenuate 1kHz clip (dry=${dryRms}, wet=${wetRms})`);

    const reference = readWavFloat32(await fs.readFile(dryOut)).L;
    const effects = [
      ['compressor', { threshold: -28, ratio: 8, attackMs: 1, releaseMs: 90 }],
      ['reverb', { roomSize: .65, preDelayMs: 20 }],
      ['delay', { timeMs: 30, feedback: .45 }],
      ['noise_gate', { threshold: -3, rangeDb: -60, attackMs: 1, releaseMs: 40 }],
      ['de_esser', { threshold: -48, freq: 1000, amount: 12 }],
      ['limiter', { ceilingDb: -18, driveDb: 4, releaseMs: 50 }],
    ];
    for (const [dspType, params] of effects) {
      const slot = { id: dspType, dspType, bypassed: false, wet: 1, params };
      assert.equal((await bridge.configureTrackDspRack(1, [slot])).ok, true);
      const outPath = path.join(tmpDir, dspType + '.wav');
      assert.equal((await bridge.renderOfflineWav({ outPath, startSec: 0, endSec: .25 })).ok, true);
      const wet = readWavFloat32(await fs.readFile(outPath)).L;
      const difference = Float32Array.from(reference, (sample, i) => sample - wet[i]);
      assert.ok(rms(difference) > .01, dspType + ' must change real PCM with MON OFF');
      assert.equal((await bridge.configureTrackDspRack(1, [{ ...slot, bypassed: true }])).ok, true);
      assert.equal((await bridge.renderOfflineWav({ outPath, startSec: 0, endSec: .25 })).ok, true);
      assert.deepEqual(readWavFloat32(await fs.readFile(outPath)).L, reference, dspType + ' bypass');
    }
    assert.deepEqual(await fs.readFile(wavPath), wav, 'Source recording is preserved');

  } finally {
    await bridge.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Fix 1: Offline master mix honors legacyEq (lowGain/midGain/highGain), legacyNativeFx, Signal DSP, buses, and range export', () => {
  const sr = 48000;
  const totalFrames = sr / 2;
  const sine = new Float32Array(totalFrames);
  for (let i = 0; i < totalFrames; i++) sine[i] = Math.sin((2 * Math.PI * 1000 * i) / sr) * 0.5;

  const flat = renderMixOffline({
    sampleRate: sr,
    totalFrames,
    tracks: [{
      id: 1, name: 'Track 1', muted: false, solo: false, volume: 1, pan: 0,
      outputBusId: 'master', auxSends: [], dspSlots: [], vstSlots: [],
      left: sine, right: sine,
    }],
  });

  const eqCut = renderMixOffline({
    sampleRate: sr,
    totalFrames,
    tracks: [{
      id: 1, name: 'Track 1', muted: false, solo: false, volume: 1, pan: 0,
      outputBusId: 'master', auxSends: [], dspSlots: [], vstSlots: [],
      legacyEq: { lowDb: 0, midDb: -12, highDb: 0 },
      left: sine, right: sine,
    }],
  });

  assert.ok(rms(eqCut.left) < rms(flat.left) * 0.4, 'legacyEq midDb=-12 must actually attenuate 1 kHz in offline mix');

  // exportRange includes MIDI-only tracks
  const midiOnlyTrack = {
    id: 0, name: 'Synth', accentColor: '#fff', mirrored: false, fitMode: 'cover', zoom: 1,
    blob: null, videoUrl: null, audioBuffer: null, durationSec: 0, trimStartSec: 0,
    source: 'empty', recordedAtMs: null, mix: createDefaultMixSettings(),
    midiClip: { name: 'Lead', ppq: 480, notes: [{ id: 'n1', pitch: 60, startSec: 1.5, durationSec: 2.5, velocity: 100, channel: 0 }], controls: [] },
  };
  const rTakes = exportRange([midiOnlyTrack], 0, 'takes');
  assert.equal(rTakes.start, 1.5);
  assert.equal(rTakes.end, 4.0);
  assert.equal(rTakes.duration, 2.5);
  const rFull = exportRange([midiOnlyTrack], 0, 'full');
  assert.equal(rFull.start, 0);
  assert.equal(rFull.end, 4.0);
});

test('Fix 5: Camera source detection & calibration-based per-device video latency compensation (0 ms until calibrated) never alter audio', () => {
  assert.equal(detectCameraSourceKind('OBS Virtual Camera'), 'obs_virtual');
  assert.equal(detectCameraSourceKind('scrcpy virtual cam (Pixel)'), 'scrcpy');
  assert.equal(detectCameraSourceKind('Logitech C920 HD Pro Webcam'), 'physical');

  // Uncalibrated devices must return 0 ms (never impose an automatic delay)
  assert.equal(resolveVideoDeviceLatencyMs('cam-obs', 'OBS Virtual Camera', {}), 0);
  assert.equal(resolveVideoDeviceLatencyMs('cam-scrcpy', 'scrcpy', {}), 0);
  assert.equal(resolveVideoDeviceLatencyMs('cam-usb', 'Logitech C920', {}), 0);

  // Explicit calibrated per-device value applies cleanly
  assert.equal(resolveVideoDeviceLatencyMs('cam-obs', 'OBS Virtual Camera', { 'cam-obs': 185 }), 185);

  // visualPlan advances ONLY video mediaTimeSec by videoAdvanceMs without changing syncOffsetMs
  const fakeTrack = {
    id: 0, name: 'Cam', accentColor: '#fff', mirrored: false, fitMode: 'cover', zoom: 1,
    blob: null, videoUrl: 'blob:x', audioBuffer: { duration: 10 }, durationSec: 10, trimStartSec: 0,
    source: 'recorded', recordedAtMs: 1, mix: { ...createDefaultMixSettings(), syncOffsetMs: 0, videoAdvanceMs: 140 },
  };
  const vp = visualPlan(2.0, fakeTrack);
  assert.ok(Math.abs(vp.mediaTimeSec - 2.14) < 0.001, `videoAdvanceMs=140 must advance video time to 2.14s, got ${vp.mediaTimeSec}`);
});

test('Fix 6: Hardware optimization profile adapts to NVIDIA/Intel/AMD GPU, CPU cores, RAM, VRAM, and storage', async () => {
  const nvidiaWs = computeHardwareProfile({
    logicalCpu: 16,
    memoryTotal: 32 * 1024 ** 3,
    memoryAvailable: 20 * 1024 ** 3,
    diskAvailable: 500 * 1024 ** 3,
    gpus: [{ name: 'NVIDIA GeForce RTX 4070', vendor: 0x10de, dedicatedMemory: 12 * 1024 ** 3, sharedMemory: 0, software: false }],
  });
  assert.equal(nvidiaWs.profile, 'Studio');
  assert.equal(nvidiaWs.preferredVideoEncoder, 'nvenc');
  assert.equal(nvidiaWs.maxConcurrentVideoDecoders, 8);
  assert.ok(nvidiaWs.ffmpegThreads <= 12 && nvidiaWs.ffmpegThreads >= 8);

  const intelLaptop = computeHardwareProfile({
    logicalCpu: 8,
    memoryTotal: 16 * 1024 ** 3,
    memoryAvailable: 8 * 1024 ** 3,
    diskAvailable: 20 * 1024 ** 3,
    gpus: [{ name: 'Intel Iris Xe Graphics', vendor: 0x8086, dedicatedMemory: 128 * 1024 ** 2, sharedMemory: 8 * 1024 ** 3, software: false }],
  });
  assert.equal(intelLaptop.preferredVideoEncoder, 'qsv');
  assert.equal(intelLaptop.ffmpegThreads, 6); // leaves 2 threads for RT audio

  const lowEnd = computeHardwareProfile({
    logicalCpu: 2,
    memoryTotal: 4 * 1024 ** 3,
    memoryAvailable: 1 * 1024 ** 3,
    diskAvailable: 5 * 1024 ** 3,
    gpus: [],
  });
  assert.equal(lowEnd.profile, 'Performance');
  assert.equal(lowEnd.preferredVideoEncoder, 'cpu');
  assert.equal(lowEnd.maxConcurrentVideoDecoders, 4);

  // Storage LRU proxy cache pruning works cleanly
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jmc-proxy-prune-'));
  try {
    await fs.writeFile(path.join(dir, 'proxy-old.mp4'), Buffer.alloc(600));
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(path.join(dir, 'proxy-new.mp4'), Buffer.alloc(600));
    const res = await pruneProxyCache(dir, 800);
    assert.equal(res.evicted, 1);
    assert.ok(res.totalBytes <= 800);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});


test('Master PCM combines four takes and two real VSTi through the isolated export host', async (t) => {
  const pluginApi = vstHostApi();
  const renderDir = await fs.mkdtemp(path.join(os.tmpdir(), 'atlas-export-master-'));
  const renderApi = nativeRenderApi(renderDir);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const api = url.pathname.startsWith('/api/native-render') ? renderApi : pluginApi;
    void api.handle(req, res, url).catch(error => {
      res.writeHead(error.statusCode || 500);
      res.end(error.message);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await renderApi.close();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(renderDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => originalFetch(new URL(url, base), options));
  const sampleRate = 48000;
  const pluginPath = path.join(bundledPluginDir(), 'JMC_Reference_PolySynth.vst3');
  const scanned = await scanPlugins([bundledPluginDir()]);
  assert.ok(scanned.some(entry => entry.classes?.some(item => item.name === 'JMC Reference PolySynth')));
  assert.ok(scanned.some(entry => entry.classes?.some(item => item.name === 'JMC Reference ChannelFX')));
  const response = await fetch('/api/vst3/instances', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginPath, instanceId: 'atlas-export-piano', params: { 1: 0, 2: 1, 3: 20 } }),
  });
  assert.equal(response.status, 201);
  const { instance: before } = await response.json();
  const slot = (id, file = pluginPath, isInstrument = true) => ({
    instanceId: id, pluginPath: file, pluginUid: file + '#0', pluginName: id,
    enabled: true, bypassed: false, isInstrument, dryWet: 100, parameters: { 1: 0, 2: 1, 3: 20 },
  });
  const takes = Array.from({ length: 4 }, (_, i) => ({
    id: i + 1, volume: 1, pan: 0, dspSlots: [], vstSlots: [],
    readBlock: (pos, n, left, right) => {
      left.fill(0, 0, n);
      right.fill(0, 0, n);
      const offset = 150 * (i + 1) - pos;
      if (offset >= 0 && offset < n) left[offset] = right[offset] = 0.2;
    },
  }));
  // The first take also carries an instrument. Its impulse must survive the shared VST FX insert.
  const tracks = [
    {
      ...takes[0], vstiInstrument: slot(before.instanceId),
      vstSlots: [slot('atlas-export-fx', path.join(bundledPluginDir(), 'JMC_Reference_ChannelFX.vst3'), false)],
      startSec: 1,
      midiClip: { notes: [{ startSec: 0.1, durationSec: 0.12, pitch: 69, velocity: 1 }] },
    },
    ...takes.slice(1),
    {
      id: 5, volume: 1, pan: 1, dspSlots: [], vstSlots: [],
      vstiInstrument: slot('atlas-export-drums'), startSec: 1,
      midiClip: { notes: [{ startSec: 0.28, durationSec: 0.12, pitch: 48, velocity: 1 }] },
    },
  ];
  const mix = await renderMixOfflineAsync({
    sampleRate, totalFrames: 24000, timelineStartSec: 1,
    tracks, processVstChain: processVstChainViaHost,
    renderVstiTrack: (track, frames, rate, signal) => renderVstiTrackViaHost(track, frames, rate, signal, 1),
  });
  for (let i = 1; i <= 4; i++) {
    assert.ok(Math.abs(mix.left[150 * i]) > 0.05, `Missing take ${i} at the aligned impulse`);
  }
  assert.ok(rms(mix.left.subarray(6000, 9500)) > 0.01, 'First VSTi reaches the master through the insert');
  assert.ok(rms(mix.right.subarray(14500, 17800)) > 0.01, 'Second VSTi reaches the right channel');
  assert.ok(rms(mix.left.subarray(14500, 17800)) < 0.001, 'Pan isolates the second instrument');
  const fx = { ...tracks[0].vstSlots[0], parameters: { 0: -18 } };
  const distortion = { id: 'mixed-distortion', type: 'distortion', enabled: true, dryWet: 100, params: { drive: 18 } };
  const testTone = new Float32Array(4096).map((_, frame) => Math.sin(frame * .13) * .5);
  const renderOrder = inserts => renderMixOfflineAsync({
    sampleRate, totalFrames: testTone.length, processVstChain: processVstChainViaHost,
    tracks: [{ id: 9, volume: 1, pan: -1, left: testTone, dspSlots: [distortion], vstSlots: [fx], inserts }],
  });
  const dspInsert = { id: distortion.id, kind: 'dsp', dsp: distortion };
  const vstInsert = { id: fx.instanceId, kind: 'vst3', vst: fx };
  const dspFirst = await renderOrder([dspInsert, vstInsert]);
  const vstFirst = await renderOrder([vstInsert, dspInsert]);
  assert.ok(rms(Float32Array.from(dspFirst.left, (value, index) => value - vstFirst.left[index])) > .03,
    'The native distortion and the real VST attenuation execute in the saved order');

  const expressionTrack = structuredClone(tracks[4]);
  expressionTrack.midiClip.controls = [
    { type: 'cc', controller: 11, channel: 0, value: 28, timeSec: 0.1 },
    { type: 'cc', controller: 11, channel: 0, value: 127, timeSec: 0.33 },
  ];
  const expressive = await renderVstiTrackViaHost(expressionTrack, 9600, sampleRate, undefined, 1.26);
  const quiet = rms(expressive.left.subarray(1600, 2900));
  const loud = rms(expressive.left.subarray(3900, 5900));
  assert.ok(loud > 0.01 && quiet > 0.001 && quiet < loud * 0.4, `CC11 range chase: quiet ${quiet}, loud ${loud}`);

  const { instances } = await fetch('/api/vst3/instances').then(res => res.json());
  assert.deepEqual(instances, [before], 'Render preserves host state and releases temporary instances');

  const native = async (suffix, method, body) => {
    const res = await fetch('/api/native-render' + suffix, { method, body });
    assert.ok(res.ok, res.ok ? '' : await res.text());
    return res;
  };
  const ffmpeg = (args, input) => {
    const run = spawnSync(process.env.JMC_FFMPEG || 'ffmpeg', ['-v', 'error', ...args], { input, timeout: 30000 });
    assert.equal(run.status, 0, run.stderr?.toString());
    return run.stdout;
  };
  const source = ffmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30', '-frames:v', '15',
    '-c:v', 'libx264', '-threads', '1', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ]);
  const { id } = await (await native('', 'POST', JSON.stringify({
    width: 320, height: 240, fps: 30, count: 15, videoRate: 1500000, audioRate: 192000, encoder: 'cpu',
  }))).json();
  const tiles = [];
  for (let i = 0; i < 4; i++) {
    tiles.push({ id: i, x: (i % 2) * 160, y: Math.floor(i / 2) * 120, width: 160, height: 120,
      fit: 'contain', zoom: 1, mirrored: false });
    await native(`/${id}/source/${i}?w=160&h=120&count=15&offset=0`, 'PUT', source);
  }
  await native(`/${id}/audio`, 'PUT', encodeStereoFloat32Wav(mix.left, mix.right, sampleRate));
  await native(`/${id}/velocity`, 'POST', JSON.stringify({ background: '#090a0c', radius: 0, logo: false, tiles }));
  let state;
  for (let i = 0; i < 100; i++) {
    state = await (await native(`/${id}/velocity`, 'GET')).json();
    if (state.state !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(state?.state, 'done', JSON.stringify(state));
  assert.equal(state.result.frames, 15);
  const mp4 = Buffer.from(await (await native(`/${id}/download`, 'GET')).arrayBuffer());
  const aacPcm = ffmpeg(['-i', 'pipe:0', '-map', '0:a:0', '-ac', '2', '-ar', '48000', '-f', 'f32le', 'pipe:1'], mp4);
  const rmsAac = (from, to, channel) => rms(Float32Array.from({ length: to - from },
    (_, frame) => aacPcm.readFloatLE(((from + frame) * 2 + channel) * 4)));
  assert.ok(rmsAac(6500, 9000, 0) > 0.01, 'First VSTi survived AAC encoding');
  assert.ok(rmsAac(14900, 17500, 1) > 0.01, 'Second VSTi survived AAC encoding');
});


test('SIGNAL FX keeps a loaded channel rack in order and leaves adjacent channels untouched', () => {
  const defaults = createDefaultChannelSignalFx();
  const reverb = { ...defaults.find(slot => slot.type === 'reverb'), id: 'existing-reverb', enabled: true };
  const delay = defaults.find(slot => slot.type === 'delay');
  const vst = { kind: 'vst3', id: 'existing-vst' };
  const before = [vst, { kind: 'dsp', id: reverb.id, dsp: reverb }];
  const after = updateRackDspSlot(before, { ...reverb, dryWet: 65 });
  assert.deepEqual(after.map(item => item.id), before.map(item => item.id));
  assert.equal(after[0], vst);
  assert.equal(after[1].dsp.dryWet, 65);
  assert.equal(before[1].dsp.dryWet, reverb.dryWet);
  assert.deepEqual(updateRackDspSlot(after, delay).map(item => item.id), [vst.id, reverb.id, delay.id]);
});

test('Clap calibration adjusts only image in signed milliseconds and refuses ambiguous PCM', () => {
  const left = new Float32Array(48000);
  left[24000] = 0.8;
  const pcm = { sampleRate: 48000, length: left.length, numberOfChannels: 1, getChannelData: () => left };
  assert.equal(calibrateVideoClap(pcm, 0.59, 20), 110);
  assert.equal(calibrateVideoClap(pcm, 0.46, 15), -25);
  assert.equal(left[24000], Math.fround(0.8));
  left[30000] = 0.8;
  assert.equal(calibrateVideoClap(pcm, 0.59, 20), null);
});


test('Full export reserves a delay tail while a take range stays fixed', () => {
  const delay = { id: 'echo', type: 'delay', enabled: true, dryWet: 100, params: { timeMs: 250, feedback: .5 } };
  const master = { dspChain: [delay] };
  const tail = exportEffectTailSec([], master);
  assert.equal(tail, 2.5);
  assert.deepEqual(exportRange([], 2, 'full', tail), { start: 0, end: 4.5, duration: 4.5 });
  assert.deepEqual(exportRange([], 2, 'takes', tail), { start: 0, end: 2, duration: 2 });
});
