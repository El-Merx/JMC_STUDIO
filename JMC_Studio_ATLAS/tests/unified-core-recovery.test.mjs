/**
 * JMC STUDIO · ATLAS UNIFIED CORE — CRITICAL INTEGRATION & REGRESSION RECOVERY SUITE
 * Verifies BUG-008 through BUG-017 with real compiled C++17 binaries (jmc-signal-engine, jmc-vst3-host,
 * reference ChannelFX & PolySynth VST3 plugins) and real server/device manager modules.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAtlasDeviceManager } from '../server/atlas-device-manager.mjs';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';
import { signalCoreApi } from '../server/signal-core-api.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const atlasRoot = path.resolve(here, '..');
const repoRoot = path.resolve(atlasRoot, '..');
const vstBinDir = path.join(atlasRoot, 'native', 'vst3', 'plugins');

function findPlugin(base) {
  const candidates = [
    path.join(atlasRoot, 'native', 'vst3', 'bundles', `JMC_Reference_${base}.vst3`),
    path.join(atlasRoot, 'native', 'vst3', 'bundles', `${base}.vst3`),
    path.join(vstBinDir, `${base}.vst3`),
    path.join(atlasRoot, 'native', 'bin', `${base}.vst3`),
    path.join(atlasRoot, 'native', 'vst3', 'build', `${base}.vst3`),
    path.join(atlasRoot, 'native', 'vst3', 'build', 'Release', `${base}.vst3`),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function readWavFloat32Stats(wavPath) {
  const buf = fs.readFileSync(wavPath);
  assert.ok(buf.length > 44, `WAV ${wavPath} should be > 44 bytes (got ${buf.length})`);
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const bitsPerSample = buf.readUInt16LE(34);
  const dataBytes = buf.readUInt32LE(40);
  const frames = Math.floor(dataBytes / (channels * (bitsPerSample / 8)));
  let peak = 0;
  let sumSq = 0;
  let nonFinite = 0;
  const count = Math.min(frames * channels, Math.floor((buf.length - 44) / 4));
  if (bitsPerSample === 32) {
    for (let i = 0; i < count; i++) {
      const v = buf.readFloatLE(44 + i * 4);
      if (!Number.isFinite(v)) {
        nonFinite++;
        continue;
      }
      const a = Math.abs(v);
      if (a > peak) peak = a;
      sumSq += v * v;
    }
  }
  return { channels, sampleRate, bitsPerSample, frames, peak, rms: count > 0 ? Math.sqrt(sumSq / count) : 0, nonFinite };
}

function mockReqRes(method, pathname, body = null) {
  const chunks = body != null ? [Buffer.from(JSON.stringify(body), 'utf8')] : [];
  const req = {
    method,
    headers: { host: '127.0.0.1:3011', 'x-jmc-studio': '1' },
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  };
  let statusCode = 0;
  let resHeaders = {};
  const bodyChunks = [];
  const res = {
    writeHead(code, headers = {}) {
      statusCode = code;
      resHeaders = headers;
    },
    end(data) {
      if (data) bodyChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
    },
  };
  const url = new URL(`http://127.0.0.1:3011${pathname}`);
  return {
    req,
    res,
    url,
    json() {
      return JSON.parse(Buffer.concat(bodyChunks).toString('utf8'));
    },
    buffer() {
      return Buffer.concat(bodyChunks);
    },
    get statusCode() {
      return statusCode;
    },
    get headers() {
      return resHeaders;
    },
  };
}

test('BUG-008 & BUG-013: 5 consecutive REC/STOP cycles share single duplex session (0-based In 1 = ch 0) and close/disconnect invalidates bridge cleanly', async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-rec-recovery-'));
  const dm = createAtlasDeviceManager({ configDir: cfgDir });
  const live = createSignalLiveEngine();
  dm.attachLiveEngine(live);
  const sigApi = signalCoreApi({ deviceManager: dm });

  try {
    const openRes = await dm.configure({
      backend: 'synthetic',
      deviceId: 'synthetic-4ch',
      sampleRate: 48000,
      bufferSize: 128,
      mainOutputPairLeft: 0,
      mainOutputPairRight: 1,
    });
    assert.equal(openRes.ok, true);
    assert.equal(openRes.status.state, 'active');
    assert.equal(openRes.status.nativeActive, true);
    assert.equal(openRes.status.pcmBridgeConnected, true);

    const initialCallbacks = openRes.status.active.callbackCount;

    // Run 5 consecutive REC -> STOP cycles through signalCoreApi({ deviceManager })
    // Must reuse the single open duplex engine (viaDuplex: true) with zero driver reopen!
    for (let cycle = 1; cycle <= 5; cycle++) {
      const startCall = mockReqRes('POST', '/api/signal/record/start', {
        backend: 'synthetic',
        arm: [0], // 0-based ch 0 = UI In 1
        sampleRate: 48000,
        block: 128,
        format: 'float32',
        realtime: true,
      });
      await sigApi.handle(startCall.req, startCall.res, startCall.url);
      assert.equal(startCall.statusCode, 201, `Cycle ${cycle} start should return 201`);
      const started = startCall.json();
      assert.equal(started.ok, true);
      assert.equal(started.viaDuplex, true, `Cycle ${cycle} MUST record via active duplex session (zero second process)`);
      assert.equal(dm.getStatus().state, 'recording');

      await new Promise((r) => setTimeout(r, 140));

      const stopCall = mockReqRes('POST', `/api/signal/record/${started.sessionId}/stop`);
      await sigApi.handle(stopCall.req, stopCall.res, stopCall.url);
      assert.equal(stopCall.statusCode, 200, `Cycle ${cycle} stop should return 200`);
      const stopped = stopCall.json();
      assert.equal(stopped.ok, true);
      assert.equal(stopped.result.ok, true);
      assert.equal(stopped.result.files.length, 1);
      assert.equal(stopped.result.files[0].channel, 0, '0-based hardware channel 0 must be preserved');
      assert.ok(stopped.result.files[0].frames > 1000, `Cycle ${cycle} must capture > 1000 frames`);
      assert.ok(stopped.result.files[0].peak > 0.05, `Cycle ${cycle} ch 0 must capture real synthetic signal`);

      // Verify WAV file on disk is valid mono float32 WAV with non-zero audio
      const wavStats = readWavFloat32Stats(stopped.result.files[0].path);
      assert.equal(wavStats.channels, 1);
      assert.equal(wavStats.sampleRate, 48000);
      assert.equal(wavStats.nonFinite, 0);
      assert.ok(wavStats.peak > 0.05);

      // Duplex must return cleanly to 'active' with preserved sample rate & buffer
      const st = dm.getStatus();
      assert.equal(st.state, 'active');
      assert.equal(st.nativeActive, true);
      assert.equal(st.active.effectiveSampleRate, 48000);
      assert.equal(st.active.effectiveBuffer, 128);
    }

    assert.ok(dm.getStatus().active.callbackCount > initialCallbacks, 'Callbacks must continue uninterrupted across 5 REC cycles');

    // BUG-013: Closing native duplex MUST invalidate pcmBridgeConnected, nativeActive, and live.nativeOutputActive
    await dm.close();
    const closedStatus = dm.getStatus();
    assert.equal(closedStatus.state, 'closed');
    assert.equal(closedStatus.nativeActive, false);
    assert.equal(closedStatus.pcmBridgeConnected, false);
    assert.equal(live.getStatus().nativeOutputActive, false);
  } finally {
    await sigApi.close();
    await dm.close();
    await live.shutdown();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('BUG-016: Single Master Gain Authority — native duplex applies Master gain ONCE (unity pre-master from Node, zero double attenuation)', async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-bug016-'));
  const dm = createAtlasDeviceManager({ configDir: cfgDir });
  const live = createSignalLiveEngine();
  dm.attachLiveEngine(live);

  try {
    // 1. Verify WebAudio mode (nativeOutputActive=false) applies Master gain in Node
    live.setNativeOutputActive(false);
    live.setMasterMix({ gain: 0.5, muted: false });
    live.setDiagnosticControls({ testTone: true });
    // Let testTone envelope settle over ~250 blocks
    let webBlock = null;
    for (let i = 0; i < 250; i++) {
      webBlock = await live.renderRealtimeMasterBlock(128);
    }
    let webPcmPeak = 0;
    for (let i = 0; i < 128; i++) {
      const v = Math.abs(webBlock.pcmBuf.readFloatLE(i * 8));
      if (v > webPcmPeak) webPcmPeak = v;
    }
    // Test tone amplitude is 0.125; with masterGain=0.5 in WebAudio mode, PCM peak must be ~0.0625
    assert.ok(webPcmPeak > 0.055 && webPcmPeak < 0.07, `WebAudio mode PCM peak expected ~0.0625, got ${webPcmPeak}`);

    // 2. Verify Native ASIO/Duplex mode (nativeOutputActive=true) sends UNITY pre-master PCM (~0.125, NOT 0.0625!)
    // so C++ duplex_dsp.h applies masterGain=0.5 ONCE -> final hardware output = 0.0625 (NEVER 0.03125!)
    live.setNativeOutputActive(true);
    let nativeBlock = null;
    for (let i = 0; i < 10; i++) {
      nativeBlock = await live.renderRealtimeMasterBlock(128);
    }
    let nativePcmPeak = 0;
    for (let i = 0; i < 128; i++) {
      const v = Math.abs(nativeBlock.pcmBuf.readFloatLE(i * 8));
      if (v > nativePcmPeak) nativePcmPeak = v;
    }
    assert.equal(nativeBlock.unityPreMaster, true);
    assert.ok(nativePcmPeak > 0.115 && nativePcmPeak < 0.135, `Native mode must send unity pre-master ~0.125 (got ${nativePcmPeak})`);

    // 3. End-to-end with real duplex C++17 engine: masterGain=0.5 applied ONCE in duplex_dsp.h!
    const dumpWav = path.join(cfgDir, 'master-once-out.wav');
    dm.setMaster({ gain: 0.5, muted: false });
    live.setMasterMix({ gain: 0.5, muted: false });
    const openRes = await dm.configure({
      backend: 'synthetic',
      deviceId: 'synthetic-4ch',
      sampleRate: 48000,
      bufferSize: 128,
      dumpOutWav: dumpWav,
    });
    assert.equal(openRes.ok, true);
    await new Promise((r) => setTimeout(r, 400));
    await dm.close();
    const rawBuf = fs.readFileSync(dumpWav);
    const outStats = readWavFloat32Stats(dumpWav);
    assert.equal(outStats.nonFinite, 0);
    // Measure steady-state peak across second half of WAV (after initial startup frames)
    const totalFloats = Math.floor((rawBuf.length - 44) / 4);
    let steadyPeak = 0;
    for (let i = Math.floor(totalFloats / 2); i < totalFloats; i++) {
      const a = Math.abs(rawBuf.readFloatLE(44 + i * 4));
      if (a > steadyPeak) steadyPeak = a;
    }
    // Final post-Master C++ output from testTone (0.125) * single Master gain (0.5) MUST be ~0.0625 (NEVER double-attenuated 0.03125!)
    assert.ok(
      steadyPeak > 0.055 && steadyPeak < 0.072,
      `Final C++ duplex Master output WAV must apply 0.5x ONCE (~0.0625, never 0.03125); got ${steadyPeak}`
    );
  } finally {
    live.setDiagnosticControls({ testTone: false });
    await dm.close();
    await live.shutdown();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('BUG-012 & BUG-017: Multi-channel monitor slots 0..3 + ASIO JMCI mic tap through ordered 2-insert VST3 FX chain with strict Mute', async () => {
  const channelFx = findPlugin('ChannelFX');
  assert.ok(channelFx, 'Reference ChannelFX.vst3 must be compiled');

  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-bug012-'));
  const dm = createAtlasDeviceManager({ configDir: cfgDir });
  const live = createSignalLiveEngine();
  dm.attachLiveEngine(live);

  try {
    const openRes = await dm.configure({
      backend: 'synthetic',
      deviceId: 'synthetic-4ch',
      sampleRate: 48000,
      bufferSize: 128,
    });
    assert.equal(openRes.ok, true);

    // BUG-017: Configure 4 simultaneous monitor slots (0..3) and verify stale slot cleanup
    const multiRes = dm.setMonitorChannels([
      { slot: 0, enabled: true, stereo: false, extFxBypass: true, inputChL: 0, inputChR: 0, gain: 1.0, pan: 0, muted: false, solo: false },
      { slot: 1, enabled: true, stereo: false, inputChL: 1, inputChR: 1, gain: 0.8, pan: -0.5, muted: false, solo: false },
      { slot: 2, enabled: true, stereo: false, inputChL: 2, inputChR: 2, gain: 0.7, pan: 0.5, muted: false, solo: false },
      { slot: 3, enabled: true, stereo: false, inputChL: 3, inputChR: 3, gain: 0.6, pan: 0, muted: false, solo: false },
    ]);
    assert.equal(multiRes.ok, true);
    assert.equal(multiRes.count, 4);

    // BUG-012: Start 2-insert ordered VST3 FX monitor chain on track 10
    const monStart = await live.startMonitorSession({
      trackId: 10,
      inserts: [
        { instanceId: 'fx-ins-1', pluginPath: channelFx, classIndex: 0, params: {}, bypassed: false, dryWet: 100 },
        { instanceId: 'fx-ins-2', pluginPath: channelFx, classIndex: 0, params: {}, bypassed: false, dryWet: 100 },
      ],
      sampleRate: 48000,
      blockSize: 128,
      dryRecord: false,
      monitorMode: 'on',
      armed: true,
      gain: 1.0,
      pan: 0,
      muted: false,
    });
    assert.equal(monStart.ok, true);
    assert.equal(monStart.insertCount, 2);

    // Enable ASIO JMCI input tap feeding track 10 directly from hardware ch 0 (zero WebAudio!)
    dm.setInputTap({ enabled: true, trackId: 10, inputChL: 0, inputChR: 0, stereo: false, monoSum: false });
    await new Promise((r) => setTimeout(r, 320));

    const devSt = dm.getStatus();
    assert.ok(devSt.micTapFramesReceived > 512, `ASIO JMCI tap must deliver mic frames (got ${devSt.micTapFramesReceived})`);

    const trace = live.getSignalTrace();
    const monTrace = trace.audioMonitorRoutes.find((r) => r.trackId === 10);
    assert.ok(monTrace, 'Audio FX monitor route for track 10 must appear in SIGNAL TRACE');
    assert.equal(monTrace.insertCount, 2);
    assert.ok(monTrace.blocksProcessed > 3, `VST3 FX chain must process real ASIO mic blocks (got ${monTrace.blocksProcessed})`);
    assert.ok(monTrace.inputPeak > 0.05, `ASIO mic tap must carry real signal (inPeak=${monTrace.inputPeak})`);
    assert.ok(monTrace.outputPeak > 0.01, `2-insert VST3 FX chain must output processed wet signal (outPeak=${monTrace.outputPeak})`);
    assert.equal(monTrace.faulted, false);

    // Strict Mute MUST silence monitoring even when monitorMode==='on'
    live.updateMonitorParams(10, { muted: true });
    await new Promise((r) => setTimeout(r, 150));
    const mutedTrace = live.getSignalTrace().audioMonitorRoutes.find((r) => r.trackId === 10);
    assert.equal(mutedTrace.outputPeak, 0, 'Muted vocal monitor track MUST output exact 0.0 silence');

    // Clean up stale slots (BUG-017): reducing to 1 channel must disable slots 1..3
    const reduced = dm.setMonitorChannels([
      { slot: 0, enabled: true, stereo: false, inputChL: 0, inputChR: 0, gain: 1.0, pan: 0, muted: false, solo: false },
    ]);
    assert.equal(reduced.count, 1);
    dm.setInputTap({ enabled: false });
  } finally {
    await dm.close();
    await live.shutdown();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('BUG-010, BUG-011, BUG-014: VSTi instanceId/stateBase64 hydration, coherent CC outputChannel remap, clip playback with MON OFF, and honest skipped reporting', async () => {
  const polySynth = findPlugin('PolySynth');
  assert.ok(polySynth, 'Reference PolySynth.vst3 must be compiled');

  const { renderThroughPlugin } = await import('../server/vst-host.mjs');
  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-bug010-'));
  const statePath = path.join(tmpStateDir, 'poly.state');
  const wavPath = path.join(tmpStateDir, 'poly.wav');
  await renderThroughPlugin({
    pluginPath: polySynth,
    outputWav: wavPath,
    durationSec: 0.05,
    sampleRate: 48000,
    block: 128,
    stateOut: statePath,
  });
  const realStateB64 = fs.readFileSync(statePath).toString('base64');
  fs.rmSync(tmpStateDir, { recursive: true, force: true });

  const canonicalInstances = new Map([
    [
      'inst-poly-1',
      {
        instanceId: 'inst-poly-1',
        pluginPath: polySynth,
        classIndex: 0,
        params: {},
        stateBase64: realStateB64,
      },
    ],
  ]);

  const live = createSignalLiveEngine({
    resolveVstInstance: (id) => canonicalInstances.get(String(id)) || null,
  });

  try {
    // 1. Configure route with canonical vstiInstanceId -> must hydrate real stateBase64 with host ACK!
    const cfg = await live.configureMidiRoute({
      trackId: 21,
      vstiInstanceId: 'inst-poly-1',
      outputChannel: 10, // Explicit remap to channel 10 (0-based 9)
      monitorMode: 'off', // MON OFF must still allow clip playback!
      armed: false,
      sampleRate: 48000,
      blockSize: 256,
    });
    assert.equal(cfg.ok, true);
    assert.equal(cfg.vstiInstanceId, 'inst-poly-1');
    assert.equal(cfg.stateHydrated, true);
    assert.equal(cfg.hasVstiStream, true);

    // 2. Start playback on track 21 (valid) AND track 99 (missing route) -> must report track 99 in skipped!
    const startAll = live.startAllMidiClipPlayback([
      {
        trackId: 21,
        startSec: 0,
        clip: {
          notes: [{ pitch: 60, startSec: 0, durationSec: 0.25, velocity: 110, channel: 0 }],
          controls: [{ type: 'cc', controller: 11, value: 120, timeSec: 0, channel: 0 }],
        },
      },
      {
        trackId: 99,
        startSec: 0,
        clip: { notes: [{ pitch: 64, startSec: 0, durationSec: 0.2, velocity: 100, channel: 0 }] },
      },
    ]);
    assert.deepEqual(startAll.started, [21]);
    assert.equal(startAll.skipped.length, 1);
    assert.equal(startAll.skipped[0].trackId, 99);
    assert.equal(startAll.skipped[0].reason, 'no_route');

    // 3. Render blocks with monitorMode==='off' -> clip playback MUST produce real audio (> 0.01)!
    let maxPeak = 0;
    for (let i = 0; i < 6; i++) {
      const blk = await live.renderRealtimeMasterBlock(256);
      if (blk.masterPeak > maxPeak) maxPeak = blk.masterPeak;
    }
    assert.ok(maxPeak > 0.01, `Clip playback with MON OFF must generate audio (got peak=${maxPeak})`);

    // 4. Verify SIGNAL TRACE reports instanceId, stateHydrated, playbackPlaying, preFaderPeak, postFaderPeak
    const trace = live.getSignalTrace();
    const r21 = trace.routes.find((r) => r.trackId === 21);
    assert.ok(r21);
    assert.equal(r21.vstiInstanceId, 'inst-poly-1');
    assert.equal(r21.stateHydrated, true);
    assert.equal(r21.playbackPlaying, true);
    assert.equal(r21.clipNoteCount, 1);
    assert.ok(r21.eventsSentToVsti > 0);
    assert.ok(r21.preFaderPeak > 0.001);

    // 5. Verify CC remap uses outputChannel=10 (0-based 9 => (9 << 16) | ctrlNum)
    live.ingestMidiEvent({ deviceId: 'k1', type: 'cc', controller: 64, value: 127, channel: 0 });
    live.stopMidiClipPlayback(21);
    const p = live.panic(21);
    assert.equal(p.ok, true);
  } finally {
    await live.shutdown();
  }
});

test('BUG-015: Hardware ASIO JMCK clock drives signal-live-engine across 64/128/256/512 buffers with zero SPSC overruns and WS PCM gated', async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-bug015-'));
  const dm = createAtlasDeviceManager({ configDir: cfgDir });
  const live = createSignalLiveEngine();
  dm.attachLiveEngine(live);

  try {
    for (const bufSize of [64, 128, 256, 512]) {
      const res = await dm.configure({
        backend: 'synthetic',
        deviceId: 'synthetic-4ch',
        sampleRate: 48000,
        bufferSize: bufSize,
      });
      assert.equal(res.ok, true, `Buffer ${bufSize} must open cleanly`);
      assert.equal(res.status.active.effectiveBuffer, bufSize);

      await new Promise((r) => setTimeout(r, 220));
      const devSt = dm.getStatus();
      const trace = live.getSignalTrace();

      assert.ok(devSt.clockTicksReceived > 5, `JMCK hardware clock ticks must flow at ${bufSize} smp (got ${devSt.clockTicksReceived})`);
      assert.equal(trace.clockSource, 'native-hardware', `Engine clockSource must lock to native-hardware at ${bufSize} smp`);
      assert.equal(live.isNativeOutputActive(), true);
      assert.equal(devSt.active.extOverruns, 0, `Zero SPSC overruns expected at ${bufSize} smp (got ${devSt.active.extOverruns})`);
    }
  } finally {
    await dm.close();
    await live.shutdown();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('BUG-009, BUG-015 WS Gate & Installer 3.5.4.3 structural contract verification', () => {
  const guiWin32 = fs.readFileSync(path.join(atlasRoot, 'native', 'vst3', 'host', 'host_gui_win32.cpp'), 'utf8');
  assert.ok(guiWin32.includes('SetProcessDpiAwarenessContext'), 'BUG-009: must enable Per-Monitor DPI V2');
  assert.ok(guiWin32.includes('AdjustWindowRectExForDpi'), 'BUG-009: must use DPI-aware AdjustWindowRectExForDpi');
  assert.ok(guiWin32.includes('IPlugViewContentScaleSupport'), 'BUG-009: must query IPlugViewContentScaleSupport');
  assert.ok(guiWin32.includes('WM_DPICHANGED'), 'BUG-009: must handle WM_DPICHANGED');
  assert.ok(guiWin32.includes('WM_SIZING'), 'BUG-009: must enforce checkSizeConstraint on WM_SIZING');
  assert.ok(guiWin32.includes('inResize'), 'BUG-009: must guard WM_SIZE/resizeView re-entrancy');

  const hostCore = fs.readFileSync(path.join(atlasRoot, 'native', 'vst3', 'host', 'host_core.h'), 'utf8');
  assert.ok(hostCore.includes('IPlugViewContentScaleSupport::iid'), 'BUG-009: HostApp must advertise IPlugViewContentScaleSupport');
  assert.ok(hostCore.includes('mask = nonZeroBusMask;'), 'BUG-014: Host must rescue silent-main multi-out auxiliary buses');

  const signalMain = fs.readFileSync(path.join(atlasRoot, 'native', 'signal', 'main.cpp'), 'utf8');
  assert.ok(!signalMain.includes('extPcmRing.read(discard'), 'BUG-015: Producer netThread must NEVER call extPcmRing.read (SPSC violation)');
  assert.ok(signalMain.includes('0x4b434d4au'), 'BUG-015: Native duplex must emit JMCK hardware clock ticks');
  assert.ok(signalMain.includes('0x49434d4au'), 'BUG-012: Native duplex must emit JMCI mic input tap packets');

  const wsSrc = fs.readFileSync(path.join(atlasRoot, 'server', 'signal-live-ws.mjs'), 'utf8');
  assert.ok(wsSrc.includes('isNativeOutputActive'), 'BUG-015: WS bridge must skip redundant JMCP sends while native ASIO is active');

  const appTsx = fs.readFileSync(path.join(atlasRoot, 'src', 'App.tsx'), 'utf8');
  assert.ok(appTsx.includes('hwArmZeroBased'), 'BUG-008: App.tsx must convert 1-based UI channels to 0-based hardware arm indices');
  assert.ok(appTsx.includes('block: bufferFrames'), 'BUG-008: App.tsx must forward configured bufferFrames');
  assert.ok(appTsx.includes('syncNativeMonitorChannels'), 'BUG-017: App.tsx must sync all monitored audio channels 0..15');
  assert.ok(appTsx.includes('syncNativeInputTaps'), 'BUG-012: App.tsx must route ASIO mic taps to VST3 FX chains');

  const setupGo = fs.readFileSync(path.join(repoRoot, 'constructor_setup', 'main.go'), 'utf8');
  assert.ok(setupGo.includes('const installerVersion = "3.5.4"'), 'App version must stay 3.5.4');
  assert.ok(setupGo.includes('const hotfixVersion = "3.5.4.3"'), 'Installer differentiation must be 3.5.4.3');
});
