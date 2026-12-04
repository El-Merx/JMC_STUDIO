/**
 * JMC SIGNAL CORE — HTTP Multichannel Recording Session Supervisor.
 * Exposes /api/signal/devices, /api/signal/version, and full session lifecycle:
 *   POST /api/signal/record/start
 *   GET  /api/signal/record/:id/status
 *   POST /api/signal/record/:id/stop
 *   GET  /api/signal/record/:id/channel/:ch
 *   DELETE /api/signal/record/:id
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { signalDevices, signalVersion, startRecording } from './signal-core.mjs';

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  let total = 0;
  const chunks = [];
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw Object.assign(new Error('Solicitud demasiado grande.'), { statusCode: 413 });
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks, total).toString('utf8')) : {};
}

export function signalCoreApi({ deviceManager = null } = {}) {
  const sessions = new Map();
  let activeRecordingId = null;

  async function cleanupSession(sess) {
    if (!sess) return;
    if (sess.state === 'recording') {
      if (sess.viaDuplex && deviceManager) {
        try { await deviceManager.stopDuplexRecording(); } catch { /* ignore */ }
      } else if (sess.handle) {
        try { await sess.handle.stop(); } catch { try { sess.handle.kill(); } catch { /* ignore */ } }
      }
    }
    if (activeRecordingId === sess.id) activeRecordingId = null;
    sessions.delete(sess.id);
    if (sess.dir) await rm(sess.dir, { recursive: true, force: true }).catch(() => {});
  }

  async function handle(req, res, url) {
    try {
      const p = url.pathname;
      if (p === '/api/signal/devices' && req.method === 'GET') {
        return sendJson(res, 200, await signalDevices());
      }
      if (p === '/api/signal/version' && req.method === 'GET') {
        return sendJson(res, 200, await signalVersion());
      }
      if (p === '/api/signal/record/start' && req.method === 'POST') {
        if (activeRecordingId) {
          return sendJson(res, 409, { ok: false, message: 'Ya existe una sesión de grabación nativa activa.', activeSessionId: activeRecordingId });
        }
        const body = await readJsonBody(req);
        const backend = ['synthetic', 'wasapi-shared', 'wasapi-exclusive', 'asio'].includes(body.backend)
          ? body.backend
          : 'synthetic';
        const sampleRate = [44100, 48000, 88200, 96000].includes(Number(body.sampleRate)) ? Number(body.sampleRate) : 48000;
        const projectStartSec = body.projectStartSec;
        if (projectStartSec !== undefined && (!Number.isFinite(projectStartSec) || projectStartSec < 0 ||
            !Number.isSafeInteger(Math.round(projectStartSec * 192000)))) {
          return sendJson(res, 400, { ok: false, message: 'Posición de grabación inválida.' });
        }
        const excludePlaybackTrackId = body.excludePlaybackTrackId;
        if (excludePlaybackTrackId !== undefined && (!Number.isInteger(excludePlaybackTrackId) ||
            excludePlaybackTrackId < 0 || excludePlaybackTrackId > 0x7fffffff)) {
          return sendJson(res, 400, { ok: false, message: 'Pista excluida inválida.' });
        }
        const vstiTrackId = body.vstiTrackId;
        const captureVsti = vstiTrackId !== undefined;
        if (captureVsti && (!Number.isInteger(vstiTrackId) || vstiTrackId < -1 || vstiTrackId > 0x7fffffff)) {
          return sendJson(res, 400, { ok: false, message: 'Identificador de fuente VSTi inválido.' });
        }
        if (captureVsti && !deviceManager?.active()) {
          return sendJson(res, 409, { ok: false, message: 'La captura digital VSTi requiere una sesión activa del motor unificado.' });
        }
        const format = !captureVsti && body.format === 'pcm24' ? 'pcm24' : 'float32';
        const arm = captureVsti ? [] : Array.isArray(body.arm)
          ? body.arm.map(Number).filter((c) => Number.isInteger(c) && c >= 0 && c < 32)
          : [0, 1];
        if (!captureVsti && !arm.length) return sendJson(res, 400, { ok: false, message: 'Debes armar al menos un canal.' });

        const id = `rec-${randomUUID().slice(0, 12)}`;
        const dir = await mkdtemp(path.join(os.tmpdir(), 'jmc-sig-rec-'));
        if (activeRecordingId) {
          await rm(dir, { recursive: true, force: true });
          return sendJson(res, 409, { ok: false, message: 'Ya existe una sesión de grabación nativa activa.' });
        }
        const sess = {
          id,
          dir,
          backend,
          sampleRate,
          format,
          arm,
          viaDuplex: false,
          state: 'starting',
          startedAt: Date.now(),
          progress: { elapsedSec: 0, capturedFrames: 0, overrunFrames: 0, ringFill: 0 },
          result: null,
          handle: null,
        };
        sessions.set(id, sess);
        activeRecordingId = id;

        // BUG-008: SINGLE-OWNER DEVICE OWNERSHIP!
        // If AtlasDeviceManager already owns an open native full-duplex session (ASIO/WASAPI/synthetic),
        // record INSIDE that live session — ZERO second process, ZERO ASIO reopen, ZERO monitor drop!
        if (captureVsti || (deviceManager && deviceManager.active())) {
          const dRec = await deviceManager.startDuplexRecording({
            arm,
            outDir: dir,
            prefix: 'take',
            format,
            vstiTrackId,
            projectStartSec,
            excludePlaybackTrackId,
          });
          if (!dRec.ok) {
            await cleanupSession(sess);
            return sendJson(res, 409, { ok: false, message: dRec.error || 'No se pudo iniciar grabación en la sesión dúplex activa.' });
          }
          sess.viaDuplex = true;
          sess.owner = dRec.owner || 'legacy';
          sess.ownerPid = dRec.ownerPid || 0;
          sess.sessionEpoch = dRec.sessionEpoch || 0;
          sess.backend = dRec.backend || backend;
          sess.sampleRate = dRec.sampleRate || sampleRate;
          sess.arm = dRec.arm || arm;
          sess.state = 'recording';
          sess.startedInfo = dRec;
          sess.vstiTrackId = vstiTrackId;
          return sendJson(res, 201, {
            ok: true,
            sessionId: id,
            state: 'recording',
            viaDuplex: true,
            owner: sess.owner,
            ownerPid: sess.ownerPid,
            sessionEpoch: sess.sessionEpoch,
            backend: sess.backend,
            sampleRate: sess.sampleRate,
            effectiveBuffer: dRec.effectiveBuffer,
            format,
            arm: sess.arm,
            startedInfo: dRec,
          });
        }

        try {
          const h = startRecording({
            backend,
            device: typeof body.device === 'string' ? body.device : undefined,
            arm,
            outDir: dir,
            prefix: 'take',
            sampleRate,
            deviceChannels: Number.isInteger(body.deviceChannels) ? body.deviceChannels : undefined,
            block: Number.isInteger(body.block) ? body.block : 256,
            format,
            durationSec: Number.isFinite(Number(body.durationSec)) && Number(body.durationSec) > 0 ? Number(body.durationSec) : undefined,
            realtime: body.realtime !== false,
            progress: true,
          });
          sess.handle = h;
          h.on('started', (info) => {
            sess.state = 'recording';
            sess.startedInfo = info;
          });
          h.on('progress', (pr) => {
            sess.progress = pr;
          });
          h.done.then((finalRes) => {
            sess.result = finalRes;
            sess.state = finalRes?.ok ? 'done' : 'error';
            if (activeRecordingId === id) activeRecordingId = null;
          });

          await Promise.race([
            new Promise((resolve) => h.once('started', resolve)),
            h.done,
            new Promise((resolve) => setTimeout(resolve, 2000)),
          ]);
          if (sess.state === 'error') {
            const errRes = sess.result;
            await cleanupSession(sess);
            return sendJson(res, 400, errRes || { ok: false, message: 'No se pudo iniciar la grabación nativa.' });
          }
          return sendJson(res, 201, {
            ok: true,
            sessionId: id,
            state: sess.state,
            viaDuplex: false,
            backend,
            sampleRate,
            format,
            arm,
            startedInfo: sess.startedInfo || null,
          });
        } catch (e) {
          await cleanupSession(sess);
          return sendJson(res, 500, { ok: false, message: String(e.message || e) });
        }
      }

      if (p.startsWith('/api/signal/record/')) {
        const rest = p.slice('/api/signal/record/'.length).split('/');
        const id = decodeURIComponent(rest[0] || '');
        const action = rest[1] || '';
        const sess = sessions.get(id);
        if (!sess) return sendJson(res, 404, { ok: false, message: 'Sesión de grabación no encontrada.' });

        if (action === 'status' && req.method === 'GET') {
          let progress = sess.progress;
          if (sess.viaDuplex && deviceManager) {
            const st = deviceManager.getStatus();
            const cap = Number(st.active.capturedFrames || 0);
            progress = {
              elapsedSec: cap / Math.max(8000, sess.sampleRate),
              capturedFrames: cap,
              overrunFrames: Number(st.active.recordOverrunFrames || 0),
              ringFill: 0,
            };
          }
          return sendJson(res, 200, {
            ok: true,
            sessionId: sess.id,
            state: sess.state,
            viaDuplex: sess.viaDuplex,
            backend: sess.backend,
            sampleRate: sess.sampleRate,
            format: sess.format,
            arm: sess.arm,
            progress,
            result: sess.result,
          });
        }
        if (action === 'stop' && req.method === 'POST') {
          let finalRes = sess.result;
          if (!finalRes) {
            if (sess.viaDuplex && deviceManager) {
              finalRes = await deviceManager.stopDuplexRecording();
            } else if (sess.handle) {
              finalRes = await sess.handle.stop();
            }
          }
          if (sess.vstiTrackId !== undefined && finalRes?.ok) {
            const file = finalRes.files?.[0];
            const wavSize = file?.path ? (await stat(file.path).catch(() => null))?.size : 0;
            if (finalRes.files?.length !== 1 || file.trackId !== sess.vstiTrackId ||
                file.channels !== 2 || file.frames === 0 || finalRes.overrunFrames > 0 ||
                wavSize !== 44 + file.frames * 8) {
              finalRes = { ok: false, error: 'La captura PCM estéreo VSTi no se completó correctamente.' };
            } else {
              finalRes = { ...finalRes, files: [{ ...file, channel: 0 }], vstiTrackId: sess.vstiTrackId };
            }
          }
          sess.result = finalRes;
          sess.state = finalRes?.ok ? 'done' : 'error';
          if (activeRecordingId === id) activeRecordingId = null;
          return sendJson(res, finalRes?.ok ? 200 : 500, {
            ok: Boolean(finalRes?.ok),
            sessionId: sess.id,
            viaDuplex: sess.viaDuplex,
            state: sess.state,
            result: finalRes,
            ...(!finalRes?.ok && finalRes?.error ? { error: finalRes.error } : {}),
          });
        }
        if (action === 'channel' && req.method === 'GET') {
          const ch = Number(rest[2]);
          const fileEntry = sess.result?.files?.find((f) => f.channel === ch);
          if (!fileEntry || !fs.existsSync(fileEntry.path)) {
            return sendJson(res, 404, { ok: false, message: `Canal ${ch} no disponible.` });
          }
          const st = await stat(fileEntry.path);
          res.writeHead(200, {
            'Content-Type': 'audio/wav',
            'Content-Length': st.size,
            'Cache-Control': 'no-store',
          });
          await pipeline(fs.createReadStream(fileEntry.path), res);
          return;
        }
        if (!action && req.method === 'DELETE') {
          await cleanupSession(sess);
          return sendJson(res, 200, { ok: true, deleted: id });
        }
      }

      return sendJson(res, 404, { ok: false, message: 'Ruta SIGNAL CORE no disponible.' });
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { ok: false, message: String(e.message || e) });
    }
  }

  return {
    handle,
    active: () => Boolean(activeRecordingId),
    close: async () => {
      for (const s of [...sessions.values()]) await cleanupSession(s);
    },
  };
}
