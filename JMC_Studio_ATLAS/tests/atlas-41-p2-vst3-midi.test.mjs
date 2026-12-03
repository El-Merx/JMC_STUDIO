import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAtlasDeviceManager } from '../server/atlas-device-manager.mjs';
import { vstHostApi } from '../server/vst-host-api.mjs';
import { signalLiveApi } from '../server/signal-live-api.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, '..');
const polySynthPath = path.join(rootDir, 'native', 'vst3', 'bundles', 'JMC_Reference_PolySynth.vst3');
const channelFxPath = path.join(rootDir, 'native', 'vst3', 'bundles', 'JMC_Reference_ChannelFX.vst3');

async function startUnifiedServer() {
  const deviceManager = createAtlasDeviceManager();
  const vstApi = vstHostApi({ deviceManager });
  const liveApi = signalLiveApi({
    allowedVstRoots: vstApi.allowedRoots,
    resolveVstInstance: vstApi.resolveInstance,
    deviceManager,
  });
  deviceManager.attachLiveEngine(liveApi.engine);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/audio/')) {
      const handled = await deviceManager.handle(req, res, url);
      if (handled !== false) return;
    }
    if (url.pathname.startsWith('/api/vst3/')) {
      const handled = await vstApi.handle(req, res, url);
      if (handled !== false) return;
    }
    if (url.pathname.startsWith('/api/live/')) {
      const handled = await liveApi.handle(req, res, url);
      if (handled !== false) return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    deviceManager,
    vstApi,
    liveApi,
    async close() {
      await liveApi.shutdown().catch(() => {});
      await vstApi.shutdown().catch(() => {});
      await deviceManager.close().catch(() => {});
      await new Promise((r) => server.close(r));
    },
  };
}

async function reqJson(baseUrl, method, p, body) {
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-jmc-studio': '1' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('Phase 2 INTEGRATION: VSTi + Live MIDI + FX Insert run inside single jmc-audio-engine PID with real audio peak (zero legacy stream/gui spawns)', async () => {
  const srv = await startUnifiedServer();
  try {
    // 1. Open unified engine
    const cfg = await reqJson(srv.baseUrl, 'POST', '/api/audio/device/configure', {
      backend: 'synthetic',
      engine: 'unified',
      sampleRate: 48000,
      bufferSize: 128,
    });
    assert.equal(cfg.status, 200, `configure failed: ${JSON.stringify(cfg.data)}`);
    assert.equal(cfg.data.status.owner, 'unified');
    const ownerPid = cfg.data.status.ownerPid;
    assert.ok(ownerPid > 0);

    // Authorize reference plugins folder via production /api/vst3/roots
    const addRoot = await reqJson(srv.baseUrl, 'POST', '/api/vst3/roots', {
      folder: path.dirname(polySynthPath),
    });
    assert.equal(addRoot.status, 200);

    // 2. Register VSTi instance on Track 1 via production /api/vst3/instances
    const instRes = await reqJson(srv.baseUrl, 'POST', '/api/vst3/instances', {
      pluginPath: polySynthPath,
      classIndex: 0,
      trackId: 'track:1',
    });
    assert.equal(instRes.status, 201, `create instance failed: ${JSON.stringify(instRes.data)}`);
    assert.equal(instRes.data.instance.unifiedEngine, true, 'VST3 instance MUST attach to unified engine');
    assert.equal(instRes.data.instance.ownerPid, ownerPid, 'VST3 instance MUST share single owner PID');

    // 3. Configure MIDI route on Track 1 via /api/live/midi/route (MUST NOT spawn openPluginStream!)
    const routeRes = await reqJson(srv.baseUrl, 'POST', '/api/live/midi/route', {
      trackId: 1,
      deviceId: 'all',
      channel: 0,
      vstiInstanceId: instRes.data.instance.instanceId,
      vstiPluginPath: polySynthPath,
      armed: true,
      monitorMode: 'on',
    });
    assert.equal(routeRes.status, 200);
    assert.equal(routeRes.data.unifiedEngine, true, 'MIDI route MUST run on unified engine');
    assert.equal(routeRes.data.ownerPid, ownerPid);

    // 4. Send real MIDI NoteOn via /api/live/midi/event and wait for RT telemetry
    const midiOn = await reqJson(srv.baseUrl, 'POST', '/api/live/midi/event', {
      type: 'noteOn',
      deviceId: 'test-kbd',
      channel: 0,
      pitch: 60,
      velocity: 110,
    });
    assert.equal(midiOn.status, 200);
    assert.deepEqual(midiOn.data.results[0].matchedTracks, [1]);

    await new Promise((r) => setTimeout(r, 200));

    // 5. Verify REAL audio peak > 0.01 on Master & Track 1 via /api/live/trace
    const trace = await reqJson(srv.baseUrl, 'GET', '/api/live/trace');
    assert.equal(trace.status, 200);
    assert.equal(trace.data.unifiedEngineActive, true);
    assert.equal(trace.data.ownerPid, ownerPid);
    assert.ok(trace.data.masterPeak > 0.01, `Expected real Master peak > 0.01 from PolySynth VSTi, got ${trace.data.masterPeak}`);
    const t1 = trace.data.routes.find((r) => Number(r.trackId) === 1);
    assert.ok(t1, 'Track 1 route must be in trace');
    assert.ok(t1.postFaderPeak > 0.01, `Expected Track 1 postFaderPeak > 0.01, got ${t1.postFaderPeak}`);

    // A reconnecting browser must not restart the legacy PCM loop under native ownership.
    const competingOutput = await reqJson(srv.baseUrl, 'POST', '/api/live/output', { sampleRate: 44100, blockSize: 512 });
    assert.equal(competingOutput.status, 200);
    assert.equal(competingOutput.data.running, false);
    assert.equal(competingOutput.data.unified, true);
    const ownerAfterReconnect = await reqJson(srv.baseUrl, 'GET', '/api/audio/unified/telemetry');
    assert.equal(ownerAfterReconnect.data.owner, 'unified');
    assert.equal(ownerAfterReconnect.data.driverOpened, true);
    assert.equal(ownerAfterReconnect.data.ownerPid, ownerPid);

    // 6. Panic / All-Notes-Off cleans up cleanly
    const panicRes = await reqJson(srv.baseUrl, 'POST', '/api/live/midi/panic', { trackId: 1 });
    assert.equal(panicRes.status, 200);

    // 7. Audio Track 2 FX Insert (like MANTRA) via /api/live/monitor/start runs on SAME unified PID
    const fxRes = await reqJson(srv.baseUrl, 'POST', '/api/live/monitor/start', {
      trackId: 2,
      inserts: [{ pluginPath: channelFxPath, classIndex: 0 }],
      monitorMode: 'on',
      armed: false,
    });
    assert.equal(fxRes.status, 200);
    assert.equal(fxRes.data.unifiedEngine, true, 'Audio FX insert MUST run on unified engine');
    assert.equal(fxRes.data.ownerPid, ownerPid, 'Audio FX insert MUST share single owner PID');
    assert.equal(fxRes.data.insertCount, 1);

    // 8. Parameter update on unified instance succeeds without spawning legacy host
    const paramRes = await reqJson(srv.baseUrl, 'POST', `/api/vst3/instances/${instRes.data.instance.instanceId}/params`, {
      params: { 0: 0.75 },
    });
    assert.equal(paramRes.status, 200);
    assert.equal(paramRes.data.ok, true);
  } finally {
    await srv.close();
  }
});
