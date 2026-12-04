/**
 * JMC SIGNAL LIVE — HTTP Control & Realtime Block Bridge API (LIVE-03 + LIVE-04).
 * Mounted in server/studio.mjs behind local-only Host/Origin/X-JMC-Studio protection.
 */
import { createSignalLiveEngine } from './signal-live-engine.mjs';
import { isAuthorizedVstPath, isQaFaultPlugin } from './vst-host-api.mjs';
import { defaultScanRoots } from './vst-host.mjs';

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readJson(req, maxBytes = 4 * 1024 * 1024) {
  let total = 0;
  const chunks = [];
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw Object.assign(new Error('Payload SIGNAL LIVE demasiado grande.'), { statusCode: 413 });
    chunks.push(c);
  }
  return total ? JSON.parse(Buffer.concat(chunks, total).toString('utf8')) : {};
}

export function signalLiveApi({ allowedVstRoots = defaultScanRoots, resolveVstInstance = null, deviceManager = null } = {}) {
  const engine = createSignalLiveEngine({ resolveVstInstance, deviceManager });

  function validatedRack(inserts) {
    if (inserts === undefined) return undefined;
    if (!Array.isArray(inserts) || inserts.filter(slot => !slot?.dspType).length > 8) {
      throw Object.assign(new Error('El Rack nativo admite hasta ocho efectos VST3 por destino.'), { statusCode: 400 });
    }
    const roots = inserts.length ? allowedVstRoots() : [];
    for (const slot of inserts) {
      if (slot && typeof slot.dspType === 'string' && !slot.path) continue;
      if (!slot || typeof slot.path !== 'string' || !isAuthorizedVstPath(slot.path, roots) ||
          (process.env.JMC_ALLOW_FAULT_PLUGIN !== '1' && isQaFaultPlugin(slot.path))) {
        throw Object.assign(new Error('Ruta de efecto VST3 no autorizada.'), { statusCode: 403 });
      }
    }
    return inserts;
  }

  async function handle(req, res, url) {
    try {
      const p = url.pathname;

      if (p === '/api/live/status' && req.method === 'GET') {
        return sendJson(res, 200, engine.getStatus());
      }

      if (p === '/api/live/monitor/global' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, await engine.setMonitorGlobal(body));
      }

      if (p === '/api/live/monitor/start' && req.method === 'POST') {
        const body = await readJson(req, 16 * 1024 * 1024);
        const roots = allowedVstRoots();
        if (body.pluginPath && !isAuthorizedVstPath(body.pluginPath, roots)) {
          return sendJson(res, 403, { ok: false, message: 'Ruta de plugin .vst3 no autorizada.' });
        }
        if (Array.isArray(body.inserts)) {
          for (const ins of body.inserts) {
            if (ins?.pluginPath && !isAuthorizedVstPath(ins.pluginPath, roots)) {
              return sendJson(res, 403, { ok: false, message: `Ruta de plugin .vst3 no autorizada: ${ins.pluginPath}` });
            }
          }
        }
        const result = await engine.startMonitorSession(body);
        return sendJson(res, 200, result);
      }

      if (p === '/api/live/monitor/params' && req.method === 'POST') {
        const body = await readJson(req, 16 * 1024 * 1024);
        return sendJson(res, 200, await engine.syncMonitorParams(body.trackId, body));
      }

      if (p === '/api/live/monitor/stop' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, await engine.stopMonitorSession(body.trackId));
      }

      if (p === '/api/live/monitor/audio' && req.method === 'POST') {
        const body = await readJson(req, 2 * 1024 * 1024);
        const left = new Float32Array(body.left || []);
        const right = new Float32Array(body.right || body.left || []);
        const result = await engine.processMonitorBlock(body.trackId, left, right, {
          enqueueToMaster: body.enqueueToMaster !== false,
        });
        return sendJson(res, 200, {
          ok: true,
          inputPeak: result.inputPeak,
          outputPeak: result.outputPeak,
          clipping: result.clipping,
          faulted: result.faulted,
          faultReason: result.faultReason,
          monitoringActive: result.monitoringActive,
          blocksProcessed: result.blocksProcessed,
          elapsedMs: result.elapsedMs,
        });
      }

      if (p === '/api/live/transport' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, engine.setTransportContext(body));
      }

      if (p === '/api/live/midi/ports' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, ports: engine.getStatus().midiPorts });
      }

      if (p === '/api/live/midi/ports' && req.method === 'POST') {
        const body = await readJson(req, 64 * 1024);
        const port = engine.registerMidiPort(body);
        return sendJson(res, 200, { ok: true, port });
      }

      if (p === '/api/live/midi/route' && req.method === 'POST') {
        const body = await readJson(req, 16 * 1024 * 1024);
        if (body.vstiPluginPath && !isAuthorizedVstPath(body.vstiPluginPath, allowedVstRoots())) {
          return sendJson(res, 403, { ok: false, message: 'Ruta de instrumento .vst3 no autorizada.' });
        }
        const result = await engine.configureMidiRoute(body);
        return sendJson(res, 200, result);
      }

      if (p === '/api/live/midi/route/delete' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, await engine.deleteMidiRoute(body.trackId));
      }

      if (p === '/api/live/buses' && req.method === 'POST') {
        const body = await readJson(req, 16 * 1024 * 1024);
        const buses = Array.isArray(body.buses) ? body.buses.map(bus =>
          bus && { ...bus, rack: validatedRack(bus.rack) }) : [];
        const result = engine.setBuses(buses);
        await engine.syncNativeBuses();
        return sendJson(res, 200, result);
      }

      if (p === '/api/live/midi/event' && req.method === 'POST') {
        const body = await readJson(req, 256 * 1024);
        const events = Array.isArray(body.events) ? body.events : [body];
        const results = events.map((ev) => engine.ingestMidiEvent(ev));
        return sendJson(res, 200, { ok: true, results });
      }

      if (p === '/api/live/midi/panic' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, engine.panic(body.trackId ?? null));
      }

      if (p === '/api/live/midi/record/start' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, engine.startMidiRecording(body.trackIds ?? null, Number(body.startOffsetSec) || 0));
      }

      if (p === '/api/live/midi/record/stop' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, engine.stopMidiRecording(body.trackIds ?? null));
      }

      if (p === '/api/live/midi/playback/set' && req.method === 'POST') {
        const body = await readJson(req, 4 * 1024 * 1024);
        return sendJson(res, 200, await engine.setMidiClipPlayback(body.trackId, body));
      }

      if (p === '/api/live/midi/playback/start-all' && req.method === 'POST') {
        const body = await readJson(req, 8 * 1024 * 1024);
        return sendJson(res, 200, await engine.startAllMidiClipPlayback(body.entries ?? []));
      }

      if (p === '/api/live/midi/playback/seek' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, engine.seekMidiClipPlayback(body.trackId, body.targetSec));
      }

      if (p === '/api/live/midi/playback/stop' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, engine.stopMidiClipPlayback(body.trackId ?? null));
      }

      if (p === '/api/live/trace' && req.method === 'GET') {
        return sendJson(res, 200, engine.getSignalTrace());
      }

      if (p === '/api/live/mix' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, engine.updateTrackMix(body.trackId, body));
      }

      if (p === '/api/live/select-track' && req.method === 'POST') {
        const body = await readJson(req, 16 * 1024);
        return sendJson(res, 200, engine.setSelectedTrack(body.trackId ?? null));
      }

      if (p === '/api/live/vsti/params' && req.method === 'POST') {
        const body = await readJson(req, 64 * 1024);
        return sendJson(res, 200, engine.updateVstiRouteParams(body.trackId, body.params || {}));
      }

      if (p === '/api/live/vsti/state' && req.method === 'POST') {
        const body = await readJson(req, 16 * 1024 * 1024);
        return sendJson(res, 200, await engine.updateVstiRouteState(body.trackId, body.stateBase64));
      }

      if (p === '/api/live/master' && req.method === 'POST') {
        const body = await readJson(req, 16 * 1024 * 1024);
        const rack = validatedRack(body.rack);
        if (Array.isArray(body.buses)) {
          const buses = body.buses.map(bus => bus && { ...bus, rack: validatedRack(bus.rack) });
          engine.setBuses(buses);
        }
        const result = engine.setMasterMix({ gain: body.gain, muted: body.muted, rack });
        if (rack !== undefined || Array.isArray(body.buses)) await engine.syncNativeBuses();
        return sendJson(res, 200, result);
      }

      if (p === '/api/live/diagnostic' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, await engine.setDiagnosticControls(body));
      }

      if (p === '/api/live/output' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        if (body.action === 'stop') return sendJson(res, 200, engine.stopRealtimeOutput());
        return sendJson(res, 200, engine.startRealtimeOutput(body));
      }

      return false;
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { ok: false, message: e instanceof Error ? e.message : String(e) });
    }
  }

  return {
    handle,
    engine,
    active: () => engine.active(),
    shutdown: () => engine.shutdown(),
  };
}
