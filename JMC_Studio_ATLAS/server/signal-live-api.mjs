/**
 * JMC SIGNAL LIVE — HTTP Control & Realtime Block Bridge API (LIVE-03 + LIVE-04).
 * Mounted in server/studio.mjs behind local-only Host/Origin/X-JMC-Studio protection.
 */
import { createSignalLiveEngine } from './signal-live-engine.mjs';
import { isAuthorizedVstPath } from './vst-host-api.mjs';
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

export function signalLiveApi({ allowedVstRoots = defaultScanRoots, engine = createSignalLiveEngine(), workspace = null, enableNativeWorkspace = false } = {}) {

  async function handle(req, res, url) {
    try {
      const p = url.pathname;

      if (p === '/api/live/native-workspace' && req.method === 'GET') {
        return sendJson(res, 200, { ...workspace?.status(), enabled: enableNativeWorkspace });
      }
      if (p === '/api/live/native-workspace' && req.method === 'POST') {
        if (!workspace || !enableNativeWorkspace) return sendJson(res, 409, {ok:false,message:'La integración del motor bidireccional todavía está reservada para validación técnica.'});
        const body=await readJson(req,32*1024);
        if (body.action==='start') return sendJson(res,200,await workspace.start(body.profile));
        if (body.action==='stop') return sendJson(res,200,await workspace.stop());
        return sendJson(res,400,{ok:false,message:'Acción de sesión nativa no válida.'});
      }
      if (p === '/api/live/native-transport' && req.method === 'POST') {
        if (!enableNativeWorkspace || !workspace?.active()) return sendJson(res,409,{ok:false,message:'Native transport is only available in an active validation session.'});
        // Maximum 64 MiB decoded PCM across the session; base64 requires approximately 4/3.
        const body=await readJson(req,90*1024*1024);
        return sendJson(res,200,engine.nativeTransportControl(body));
      }
      if (p === '/api/live/status' && req.method === 'GET') {
        return sendJson(res, 200, engine.getStatus());
      }

      if (p === '/api/live/monitor/global' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, engine.setMonitorGlobal(body));
      }

      if (p === '/api/live/monitor/start' && req.method === 'POST') {
        const body = await readJson(req, 17 * 1024 * 1024);
        if (body.pluginPath && !isAuthorizedVstPath(body.pluginPath, allowedVstRoots())) {
          return sendJson(res, 403, { ok: false, message: 'Ruta de plugin .vst3 no autorizada.' });
        }
        const result = await engine.startMonitorSession(body);
        return sendJson(res, 200, result);
      }

      if (p === '/api/live/monitor/params' && req.method === 'POST') {
        const body = await readJson(req, 64 * 1024);
        return sendJson(res, 200, engine.updateMonitorParams(body.trackId, body));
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
        const body = await readJson(req, 17 * 1024 * 1024);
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
        const body = await readJson(req, 64 * 1024);
        return sendJson(res, 200, engine.setBuses(body.buses ?? []));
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
        return sendJson(res, 200, engine.setMidiClipPlayback(body.trackId, body));
      }

      if (p === '/api/live/midi/playback/start-all' && req.method === 'POST') {
        const body = await readJson(req, 8 * 1024 * 1024);
        return sendJson(res, 200, engine.startAllMidiClipPlayback(body.entries ?? []));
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
        const result = engine.updateTrackMix(body.trackId, body);
        return sendJson(res, result.ok ? 200 : 409, result);
      }

      if (p === '/api/live/master' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, engine.setMasterMix(body));
      }

      if (p === '/api/live/diagnostic' && req.method === 'POST') {
        const body = await readJson(req, 32 * 1024);
        return sendJson(res, 200, engine.setDiagnosticControls(body));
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
    active: () => Boolean(workspace?.active()) || engine.active(),
    shutdown: async () => { if(workspace) await workspace.stop({force:true}); await engine.shutdown(); },
  };
}
