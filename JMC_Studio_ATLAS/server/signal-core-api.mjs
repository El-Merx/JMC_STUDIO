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
import { createAudioDeviceOwner } from './audio-device-owner.mjs';
import { createNativeTakeJournal } from './native-take-journal.mjs';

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

export function signalCoreApi({ record = startRecording, startupTimeoutMs = 15000, owner = createAudioDeviceOwner(), workspace = null, recoveryRoot = null } = {}) {
  const journal=recoveryRoot?createNativeTakeJournal(recoveryRoot):null;
  const sessions = new Map();
  let activeRecordingId = null;

  async function cleanupSession(sess,{discard=false}={}) {
    if (!sess) return;
    if (sess.handle && ['starting', 'recording'].includes(sess.state)) {
      let timer;
      try {
        await Promise.race([sess.handle.stop(), new Promise(resolve => { timer = setTimeout(() => { sess.handle.kill(); resolve(); }, 3000); })]);
      } catch { try { sess.handle.kill(); } catch {} }
      finally { clearTimeout(timer); }
    }
    if(sess.completion){
      let timer;
      try{await Promise.race([sess.completion,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Native recording has not closed')),5000);})]);}
      finally{clearTimeout(timer);}
    }
    if (!sess.handle) sess.lease?.release();
    if (activeRecordingId === sess.id) activeRecordingId = null;
    sessions.delete(sess.id);
    if (sess.dir && (!journal||discard)) await rm(sess.dir, { recursive: true, force: true });
  }

  async function handle(req, res, url) {
    try {
      const p = url.pathname;
      if(p==='/api/signal/recovery'&&req.method==='GET'){
        const exclude=new Set([...sessions.values()].filter(s=>['starting','recording','finalizing'].includes(s.state)).map(s=>s.id));
        if(activeRecordingId)exclude.add(activeRecordingId);
        return sendJson(res,200,{ok:true,enabled:Boolean(journal),takes:journal?await journal.list(exclude):[]});
      }
      if(p.startsWith('/api/signal/recovery/')&&journal){
        const parts=p.slice('/api/signal/recovery/'.length).split('/'),id=decodeURIComponent(parts[0]);
        if(activeRecordingId===id||['starting','recording','finalizing'].includes(sessions.get(id)?.state))return sendJson(res,409,{ok:false,message:'La toma aún está activa.'});
        if(parts.length===3&&parts[1]==='channel'&&req.method==='GET'&&/^[0-9]+$/.test(parts[2]))return await journal.download(id,Number(parts[2]),res);
        if(parts.length===1&&req.method==='DELETE'){
          const existing=sessions.get(id);
          if(existing)await cleanupSession(existing,{discard:true});else await journal.discard(id);
          return sendJson(res,200,{ok:true});
        }
      }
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
        const backend = body.backend;
        if (!['synthetic', 'wasapi-shared', 'wasapi-exclusive', 'asio'].includes(backend))
          return sendJson(res, 400, { ok: false, message: 'Backend nativo no valido; no se aplica fallback sintetico.' });
        const sampleRate = Number(body.sampleRate ?? 48000);
        const block = Number(body.block ?? 256);
        if (![44100, 48000, 88200, 96000, 192000].includes(sampleRate) || !Number.isInteger(block) || block < 16 || block > 32768)
          return sendJson(res, 400, { ok: false, message: 'Frecuencia o buffer solicitado no valido.' });
        const format = body.format === 'pcm24' ? 'pcm24' : 'float32';
        const arm = Array.isArray(body.arm) ? [...new Set(body.arm)] : [0, 1];
        if (!arm.length || arm.some(c => !Number.isInteger(c) || c < 0 || c >= 32))
          return sendJson(res, 400, { ok: false, message: 'Canales de entrada invalidos.' });

        // Check again after reading the asynchronous body and reserve BEFORE creating the directory.
        if (activeRecordingId) return sendJson(res, 409, { ok: false, message: 'Ya existe una sesion de grabacion nativa activa.', activeSessionId: activeRecordingId });
        const id = `rec-${randomUUID().slice(0, 12)}`;
        const attached = Boolean(workspace?.active());
        const lease = attached ? null : owner.acquire('capture',id);
        activeRecordingId = id;
        let dir,take=null;
        try {
          if(journal){take=await journal.begin({id,backend,device:typeof body.device==='string'?body.device:undefined,arm,format,sampleRate,attached,projectPositionSec:body.projectPositionSec});dir=take.dir;}
          else dir=await mkdtemp(path.join(os.tmpdir(), 'jmc-sig-rec-'));
        }
        catch (e) { lease?.release(); if (activeRecordingId === id) activeRecordingId = null; throw e; }
        const sess = {
          id,
          dir,
          backend,
          sampleRate,
          requestedSampleRate: sampleRate,
          requestedBlockFrames: block,
          format,
          arm,
          state: 'starting',
          startedAt: Date.now(),
          progress: { elapsedSec: 0, capturedFrames: 0, overrunFrames: 0, ringFill: 0 },
          result: null,
          handle: null,
          lease,
          take,
        };
        sessions.set(id, sess);
        activeRecordingId = id;

        try {
          const h = (attached ? workspace.record : record)({
            backend,
            device: typeof body.device === 'string' ? body.device : undefined,
            arm,
            outDir: dir,
            prefix: 'take',
            sampleRate,
            deviceChannels: Number.isInteger(body.deviceChannels) ? body.deviceChannels : undefined,
            block,
            format,
            durationSec: Number.isFinite(Number(body.durationSec)) && Number(body.durationSec) > 0 ? Number(body.durationSec) : undefined,
            realtime: body.realtime !== false,
            progress: true,
            ...(attached&&take?{onCheckpoint:take.checkpoint}:{}),
          });
          sess.handle = h;
          h.on('started', (info) => {
            sess.state = 'recording';
            sess.startedInfo = info;
            sess.sampleRate = info.sampleRate;
          });
          h.on('progress', (pr) => {
            sess.progress = pr;
          });
          sess.completion=h.done.then(async(finalRes)=>{
            sess.state='finalizing';
            sess.result=finalRes;
            sess.lease?.release();
            try{if(take){const verified=await take.finish(finalRes);if(!verified.ok)sess.result={...finalRes,ok:false,interrupted:true,error:finalRes?.error||'Toma incompleta; revisa Recuperación de tomas nativas.'};}}
            catch(e){sess.result={...finalRes,ok:false,error:'No se confirmó el respaldo de la toma: '+e.message};}
            sess.state=sess.result?.ok?'done':'error';
            if(activeRecordingId===id)activeRecordingId=null;
            return sess.result;
          });

          // A configured preference is not an active device. Require the native started event.
          let startupTimer;
          try {
            await Promise.race([
              new Promise(resolve => h.once('started', resolve)),
              sess.completion,
              new Promise(resolve => { startupTimer = setTimeout(resolve, startupTimeoutMs); }),
            ]);
          } finally { clearTimeout(startupTimer); }
          if (!sess.startedInfo || sess.state === 'error') {
            const errRes = sess.result;
            await cleanupSession(sess);
            return sendJson(res, 400, { ...errRes, ok: false, message: errRes?.message || errRes?.error || 'El driver no confirmo el inicio de captura.' });
          }
          return sendJson(res, 201, {
            ok: true,
            sessionId: id,
            state: sess.state,
            backend: sess.startedInfo.backend || backend,
            sampleRate: sess.sampleRate,
            requestedSampleRate: sampleRate,
            requestedBlockFrames: block,
            blockFrames: sess.startedInfo.blockFrames || null,
            format,
            arm,
            startedInfo: sess.startedInfo,
            attachedToWorkspace: attached,
          });
        } catch (e) {
          await cleanupSession(sess);
          return sendJson(res, e.statusCode || 500, { ok: false, message: String(e.message || e) });
        }
      }

      if (p.startsWith('/api/signal/record/')) {
        const rest = p.slice('/api/signal/record/'.length).split('/');
        const id = decodeURIComponent(rest[0] || '');
        const action = rest[1] || '';
        const sess = sessions.get(id);
        if (!sess) return sendJson(res, 404, { ok: false, message: 'Sesión de grabación no encontrada.' });

        if (action === 'status' && req.method === 'GET') {
          return sendJson(res, 200, {
            ok: true,
            sessionId: sess.id,
            state: sess.state,
            backend: sess.backend,
            sampleRate: sess.sampleRate,
            requestedSampleRate: sess.requestedSampleRate,
            requestedBlockFrames: sess.requestedBlockFrames,
            blockFrames: sess.startedInfo?.blockFrames || null,
            startedInfo: sess.startedInfo || null,
            format: sess.format,
            arm: sess.arm,
            progress: sess.progress,
            result: sess.result,
          });
        }
        if (action === 'stop' && req.method === 'POST') {
          if(!sess.result&&sess.handle)await sess.handle.stop();
          const finalRes=sess.completion?await sess.completion:sess.result;
          sess.result = finalRes;
          sess.state = finalRes?.ok ? 'done' : 'error';
          if (activeRecordingId === id) activeRecordingId = null;
          return sendJson(res, finalRes?.ok ? 200 : 500, {
            ok: Boolean(finalRes?.ok),
            sessionId: sess.id,
            state: sess.state,
            result: finalRes,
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
          await cleanupSession(sess,{discard:true});
          return sendJson(res, 200, { ok: true, deleted: id });
        }
      }

      return sendJson(res, 404, { ok: false, message: 'Ruta SIGNAL CORE no disponible.' });
    } catch (e) {
      if(res.headersSent){res.destroy(e);return;}
      return sendJson(res, e.statusCode || 500, { ok: false, message: String(e.message || e) });
    }
  }

  return {
    handle,
    active: () => Boolean(activeRecordingId),
    close: async () => {
      await Promise.allSettled([...sessions.values()].map(s=>cleanupSession(s)));
    },
  };
}
