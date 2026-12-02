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
