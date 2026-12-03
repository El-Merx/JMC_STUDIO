/**
 * ATLAS 4.1 — P0 Causal Integration Test (Single Device Owner + Unified MON/REC/STOP)
 *
 * Exercises the REAL production HTTP endpoints:
 *   - POST /api/audio/device/configure
 *   - GET  /api/audio/device/status
 *   - POST /api/audio/device/monitors
 *   - POST /api/signal/record/start
 *   - POST /api/signal/record/:id/stop
 *   - GET  /api/signal/record/:id/file/:ch
 *
 * Type: CI_INTEGRATION (uses explicit synthetic backend on jmc-audio-engine; NEVER claims physical hardware).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAtlasDeviceManager } from '../server/atlas-device-manager.mjs';
import { signalCoreApi } from '../server/signal-core-api.mjs';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';

function startTestHttpServer(deviceManager, signalApi) {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/audio/')) {
        const handled = await deviceManager.handle(req, res, url);
        if (handled !== false) return;
      }
      if (url.pathname.startsWith('/api/signal/')) {
        const handled = await signalApi.handle(req, res, url);
        if (handled !== false) return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        srv,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

async function apiReq(baseUrl, method, p, body) {
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json', 'x-jmc-studio': '1' } : { 'x-jmc-studio': '1' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    return { status: res.status, json: await res.json() };
  }
  return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) };
}

test('P0-INTEGRATION: Unified owner opens device, monitors In 1, and records/stops/fetches WAV on the SAME PID & epoch (zero legacy proc mismatch)', async () => {
  const tmpCfg = await mkdtemp(path.join(os.tmpdir(), 'atlas-41-p0-'));
  const deviceManager = createAtlasDeviceManager({ configDir: tmpCfg });
  const liveEngine = createSignalLiveEngine();
  deviceManager.attachLiveEngine(liveEngine);
  const signalApi = signalCoreApi({ deviceManager });
  const httpSrv = await startTestHttpServer(deviceManager, signalApi);

  try {
    // 1. Open unified engine on synthetic backend (explicit CI integration harness)
    const cfg = await apiReq(httpSrv.baseUrl, 'POST', '/api/audio/device/configure', {
      backend: 'synthetic',
      engine: 'unified',
      sampleRate: 48000,
      bufferSize: 128,
    });
    assert.equal(cfg.status, 200, `configure must return 200, got ${cfg.status}: ${JSON.stringify(cfg.json)}`);
    assert.equal(cfg.json.ok, true);
    assert.equal(cfg.json.unified, true, 'configure must open unified jmc-audio-engine');

    // Wait briefly for callbacks & telemetry
    await new Promise((r) => setTimeout(r, 150));

    // 2. Check unified DeviceSession / status authority
    const st1 = await apiReq(httpSrv.baseUrl, 'GET', '/api/audio/device/status');
    assert.equal(st1.status, 200);
    assert.equal(st1.json.owner, 'unified', `owner must be unified (got ${st1.json.owner})`);
    assert.equal(st1.json.driverOpened, true, 'driverOpened must be true');
    assert.ok(st1.json.ownerPid > 0, 'ownerPid must be a real PID');
    const pidBeforeRec = st1.json.ownerPid;
    const epochBeforeRec = st1.json.sessionEpoch;
    assert.ok(epochBeforeRec >= 1, 'sessionEpoch must be >= 1');

    // 3. Configure live monitor on In 1 mono via production /api/audio/device/monitors
    const mon = await apiReq(httpSrv.baseUrl, 'POST', '/api/audio/device/monitors', {
      channels: [
        { slot: 0, trackId: 1, enabled: true, stereo: false, inputChL: 0, inputChR: 0, gain: 1.0, pan: 0.0, muted: false, solo: false },
      ],
    });
    assert.equal(mon.status, 200);
    assert.equal(mon.json.ok, true);

    // Inject synthetic 440 Hz tone on physical In 1 (ch 0) inside unified engine to verify real audio path
    await deviceManager.getUnifiedBridge().setSyntheticSignal({ channel: 0, freqHz: 440, amplitude: 0.5 });
    await new Promise((r) => setTimeout(r, 160));
    const stMon = await apiReq(httpSrv.baseUrl, 'GET', '/api/audio/device/status');
    assert.ok((stMon.json.active?.masterPeakL || 0) > 0.05, `Unified monitor must produce real Master peak on In 1 (got ${stMon.json.active?.masterPeakL})`);

    // 4. Start recording via production /api/signal/record/start (the exact path that failed with 409 in 4.0.0!)
    const recStart = await apiReq(httpSrv.baseUrl, 'POST', '/api/signal/record/start', {
      backend: 'synthetic',
      arm: [0],
      sampleRate: 48000,
      block: 128,
      format: 'float32',
    });
    assert.equal(recStart.status, 201, `REC start must return 201 (not 409 legacy error!), got ${recStart.status}: ${JSON.stringify(recStart.json)}`);
    assert.equal(recStart.json.ok, true);
    assert.equal(recStart.json.viaDuplex, true);
    assert.equal(recStart.json.owner, 'unified');
    assert.equal(recStart.json.ownerPid, pidBeforeRec, 'REC must reuse exact same PID (no second process)');
    assert.equal(recStart.json.sessionEpoch, epochBeforeRec, 'REC must NOT bump epoch or reopen driver');
    const recSessionId = recStart.json.sessionId;

    await new Promise((r) => setTimeout(r, 220));

    // 5. Stop recording via production /api/signal/record/:id/stop
    const recStop = await apiReq(httpSrv.baseUrl, 'POST', `/api/signal/record/${recSessionId}/stop`);
    assert.equal(recStop.status, 200, `REC stop must return 200, got ${recStop.status}: ${JSON.stringify(recStop.json)}`);
    assert.equal(recStop.json.ok, true);
    assert.ok(Array.isArray(recStop.json.result?.files) && recStop.json.result.files.length >= 1, 'REC stop must return recorded WAV file metadata');
    assert.equal(recStop.json.result.files[0].channel, 0, 'Recorded file channel must be 0 (In 1)');
    assert.ok(recStop.json.result.files[0].frames > 1024, `Recorded WAV must contain real frames (got ${recStop.json.result.files[0].frames})`);

    // 6. Fetch WAV via production /api/signal/record/:id/channel/0
    const wavRes = await apiReq(httpSrv.baseUrl, 'GET', `/api/signal/record/${recSessionId}/channel/0`);
    assert.equal(wavRes.status, 200, 'Fetching recorded WAV must return 200');
    assert.equal(wavRes.buf.subarray(0, 4).toString('ascii'), 'RIFF', 'Fetched file must be a valid RIFF WAV');
    assert.ok(wavRes.buf.length > 44 + 4096, 'WAV must contain real PCM audio bytes');

    // 7. Verify same PID and epoch after STOP
    const stAfter = await apiReq(httpSrv.baseUrl, 'GET', '/api/audio/device/status');
    assert.equal(stAfter.json.ownerPid, pidBeforeRec);
    assert.equal(stAfter.json.sessionEpoch, epochBeforeRec);
  } finally {
    await httpSrv.close();
    await liveEngine.shutdown();
    await deviceManager.close();
    await rm(tmpCfg, { recursive: true, force: true });
  }
});

test('Native VSTi takes capture selected Pre-FX stereo PCM on the existing device clock', async () => {
  const tmpCfg = await mkdtemp(path.join(os.tmpdir(), 'atlas-vsti-rec-'));
  const deviceManager = createAtlasDeviceManager({ configDir: tmpCfg });
  const signalApi = signalCoreApi({ deviceManager });
  const { baseUrl, close } = await startTestHttpServer(deviceManager, signalApi);
  const bridge = deviceManager.getUnifiedBridge();
  const activeIds = new Set();
  const post = (route, body) => apiReq(baseUrl, 'POST', route, body);
  const sampleRate = 44100;
  const synth = new URL('../native/vst3/bundles/JMC_Reference_PolySynth.vst3', import.meta.url);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const unavailable = await post('/api/signal/record/start', { vstiTrackId: 11, arm: [] });
    assert.equal(unavailable.status, 409);

    const configured = await post('/api/audio/device/configure', {
      backend: 'synthetic', engine: 'unified', sampleRate, bufferSize: 128,
    });
    assert.equal(configured.status, 200, JSON.stringify(configured.json));
    assert.ok((await bridge.setMetronome(true, 0.8)).ok);
    assert.ok((await bridge.setSyntheticSignal({ channel: 0, freqHz: 997, amplitude: 0.7, loopbackWire: false })).ok);
    assert.ok((await bridge.configureTrack({
      trackId: 1, kind: 'audio', inputEnabled: true, chL: 0, monitorEnabled: true, recArmed: true,
    })).ok);
    assert.ok((await bridge.setClipImpulse({
      trackId: 1, startSample: 0, lengthSamples: sampleRate, impulseAt: 400, amplitude: 0.9,
    })).ok);
    for (const trackId of [11, 12]) {
      assert.ok((await bridge.configureTrack({ trackId, kind: 'instrument', monitorEnabled: true, gain: 0 })).ok);
      const loaded = await bridge.loadPlugin({ trackId, isInstrument: true, classIndex: 0, path: fileURLToPath(synth) });
      assert.ok(loaded.ok, loaded.error);
    }
    const missing = await post('/api/signal/record/start', { vstiTrackId: 99, arm: [] });
    assert.equal(missing.status, 409);
    assert.match(missing.json.message, /VSTi/);

    async function take(vstiTrackId, durationMs) {
      const clockEpoch = (await bridge.getStatus()).clockEpoch;
      const start = await post('/api/signal/record/start', { backend: 'synthetic', arm: [0], vstiTrackId, projectStartSec: 1.25 });
      assert.equal(start.status, 201, JSON.stringify(start.json));
      const { sessionId, ownerPid, sessionEpoch } = start.json;
      activeIds.add(sessionId);
      assert.equal(start.json.sampleRate, sampleRate);
      assert.equal(ownerPid, configured.json.status.ownerPid);
      assert.equal(sessionEpoch, configured.json.status.sessionEpoch);
      await wait(durationMs);
      const stop = await post(`/api/signal/record/${sessionId}/stop`);
      assert.equal(stop.status, 200, JSON.stringify(stop.json));
      const { files: [file], vstiTrackId: selected } = stop.json.result;
      assert.equal(selected, vstiTrackId);
      assert.equal(file.trackId, vstiTrackId);
      assert.equal(file.projectStartSample, Math.round(1.25 * sampleRate));
      assert.equal(file.channels, 2);
      assert.equal(file.projectStartSample, start.json.startedInfo.armSamplePos);
      assert.equal(file.clockEpoch, clockEpoch);
      assert.ok(file.firstDeviceSamplePos >= 0);
      assert.equal(file.lastDeviceSamplePos - file.firstDeviceSamplePos + 1, file.frames);
      const { status, buf } = await apiReq(baseUrl, 'GET', `/api/signal/record/${sessionId}/channel/0`);
      assert.equal(status, 200);
      assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
      assert.equal(buf.readUInt16LE(20), 3);
      assert.equal(buf.readUInt16LE(22), 2);
      assert.equal(buf.readUInt32LE(24), sampleRate);
      assert.equal(buf.length, 44 + file.frames * 8);
      assert.equal((await apiReq(baseUrl, 'DELETE', `/api/signal/record/${sessionId}`)).status, 200);
      activeIds.delete(sessionId);
      return buf.subarray(44);
    }

    const silence = await take(-1, 65);
    assert.ok(silence.every((byte) => byte === 0), 'Physical input, backing impulse and click must stay out of VSTi PCM');
    for (const [trackId, note] of [[11, 69], [12, 74]]) {
      assert.ok((await bridge.sendMidi({ trackId, kind: 'noteOn', channel: 0, data1: note, value: 0.8 })).ok);
    }
    const a = await take(11, 280);
    const b = await take(12, 280);
    const master = await take(-1, 280);
    const secondFrequency = 440 * 2 ** (5 / 12);
    function tone(pcm, hz, channel) {
      const frames = 8820; // 200 ms
      assert.ok(pcm.length >= frames * 8);
      const start = pcm.length - frames * 8;
      let cosine = 0;
      let sine = 0;
      for (let i = 0; i < frames; i++) {
        const window = (1 - Math.cos(2 * Math.PI * i / frames)) / 2;
        const sample = window * pcm.readFloatLE(start + i * 8 + channel * 4);
        const phase = 2 * Math.PI * hz * i / sampleRate;
        cosine += sample * Math.cos(phase);
        sine += sample * Math.sin(phase);
      }
      return 4 * Math.hypot(cosine, sine) / frames;
    }
    for (const channel of [0, 1]) {
      const fundamentalA = tone(a, 440, channel);
      const fundamentalB = tone(b, secondFrequency, channel);
      assert.ok(fundamentalA > 0.05 && fundamentalB > 0.05, 'Each VSTi remains audible in capture at zero track fader');
      assert.ok(tone(a, secondFrequency, channel) < 0.002 && tone(b, 440, channel) < 0.002);
      assert.ok(Math.abs(tone(master, 440, channel) - fundamentalA) < 0.002);
      assert.ok(Math.abs(tone(master, secondFrequency, channel) - fundamentalB) < 0.002);
      assert.ok(tone(master, 997, channel) < 0.002);
    }
  } finally {
    for (const id of activeIds) await apiReq(baseUrl, 'DELETE', `/api/signal/record/${id}`);
    await close();
    await deviceManager.close();
    await rm(tmpCfg, { recursive: true, force: true });
  }
});

test('native clip staging preserves distinct uploads and releases only the requested cache entry', async () => {
  const configDir = await mkdtemp(path.join(os.tmpdir(), 'atlas-clip-test-'));
  const manager = createAtlasDeviceManager({ configDir });
  const { baseUrl, close } = await startTestHttpServer(manager, signalCoreApi({ deviceManager: manager }));
  const { readFile } = await import('node:fs/promises');
  try {
    const first = Buffer.alloc(48);
    first.write('RIFF');
    first.write('WAVE', 8);
    first.writeFloatLE(0.25, 44);
    const second = Buffer.from(first);
    second.writeFloatLE(-0.5, 44);
    async function upload(body) {
      const response = await fetch(`${baseUrl}/api/audio/unified/clip-upload?clipKey=same-take`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav', 'x-jmc-studio': '1' },
        body,
      });
      assert.equal(response.status, 200);
      return response.json();
    }
    const [a, b] = await Promise.all([upload(first), upload(second)]);
    assert.notEqual(a.wavPath, b.wavPath);
    assert.deepEqual(await readFile(a.wavPath), first);
    assert.deepEqual(await readFile(b.wavPath), second);
    const released = await apiReq(baseUrl, 'POST', '/api/audio/unified/clip-release', { uploadId: a.uploadId });
    assert.equal(released.status, 200);
    await assert.rejects(readFile(a.wavPath), { code: 'ENOENT' });
    assert.deepEqual(await readFile(b.wavPath), second);
    await manager.close();
    await assert.rejects(readFile(b.wavPath), { code: 'ENOENT' });
  } finally {
    await manager.close();
    await close();
    await rm(configDir, { recursive: true, force: true });
  }
});
