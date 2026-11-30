/**
 * JMC SIGNAL HOST — HTTP Instance Supervisor & Strict Path Allowlist for VST3/VSTi.
 * Never loads arbitrary DLLs or paths outside authorized scan roots.
 * Hides QA fault-injection plugins from normal user scans unless JMC_ALLOW_FAULT_PLUGIN=1.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  hostBinaryPath,
  hostVersion,
  pluginInfo,
  renderThroughPlugin,
} from './vst-host.mjs';
import { createVstCatalogManager } from './vst-catalog.mjs';

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req, maxBytes = 64 * 1024 * 1024) {
  let total = 0;
  const chunks = [];
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('Carga útil VST3 demasiado grande.'), { statusCode: 413 });
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks, total);
}

function realPathSafe(p) {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

export function isAuthorizedVstPath(pluginPath, allowedRoots) {
  if (typeof pluginPath !== 'string' || !pluginPath.trim()) return false;
  if (!pluginPath.toLowerCase().endsWith('.vst3')) return false;
  if (!fs.existsSync(pluginPath)) return false;
  const realTarget = realPathSafe(pluginPath);
  return allowedRoots.some((root) => {
    const realRoot = realPathSafe(root);
    return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
  });
}

function isQaFaultPlugin(pluginPath) {
  return path.basename(pluginPath).toLowerCase().includes('fault_test_plugin');
}

export function vstHostApi(opts = {}) {
  const instances = new Map(); // instanceId -> { instanceId, pluginPath, classIndex, info, params, bypassed, dryWet, stateBase64, trackId, createdAt }
  const catalogDir =
    opts.catalogDir ||
    process.env.JMC_LIBRARY_DIR ||
    process.env.JMC_USER_DATA_DIR ||
    path.join(os.tmpdir(), 'jmc-vst-catalog');
  const catalog = createVstCatalogManager(catalogDir);
  let activeOps = 0;

  function allowedRoots() {
    return catalog.allRoots();
  }

  async function handle(req, res, url) {
    activeOps++;
    try {
      const p = url.pathname;

      if (p === '/api/vst3/version' && req.method === 'GET') {
        return sendJson(res, 200, hostVersion() || { ok: false, error: 'host_unavailable' });
      }

      if (p === '/api/vst3/catalog' && req.method === 'GET') {
        return sendJson(res, 200, catalog.getCatalog());
      }

      if (p === '/api/vst3/catalog/report' && req.method === 'GET') {
        return sendJson(res, 200, catalog.getReport());
      }

      if (p === '/api/vst3/scan/status' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, scanJob: catalog.getStatus() });
      }

      if (p === '/api/vst3/scan/cancel' && req.method === 'POST') {
        return sendJson(res, 200, catalog.cancelScan());
      }

      if (p === '/api/vst3/roots' && req.method === 'GET') {
        const view = catalog.getCatalog();
        return sendJson(res, 200, { ok: true, roots: view.roots, customRoots: view.customRoots });
      }

      if (p === '/api/vst3/roots' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8'));
        try {
          const added = catalog.addCustomRoot(String(body.folder || ''));
          return sendJson(res, 200, { ok: true, added, roots: catalog.allRoots() });
        } catch (e) {
          return sendJson(res, 400, { ok: false, message: e.message });
        }
      }

      if (p === '/api/vst3/roots' && req.method === 'DELETE') {
        const body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8'));
        const customRoots = catalog.removeCustomRoot(String(body.folder || ''));
        return sendJson(res, 200, { ok: true, customRoots, roots: catalog.allRoots() });
      }

      if (p === '/api/vst3/catalog/favorite' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 32 * 1024)).toString('utf8'));
        const favorites = catalog.toggleFavorite(String(body.uid || ''));
        return sendJson(res, 200, { ok: true, favorites });
      }

      if (p === '/api/vst3/catalog/retry' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 32 * 1024)).toString('utf8'));
        const target = String(body.path || '');
        if (!isAuthorizedVstPath(target, allowedRoots())) {
          return sendJson(res, 403, { ok: false, message: 'Ruta de plugin .vst3 fuera de las carpetas autorizadas.' });
        }
        const entry = await catalog.retryModule(target);
        return sendJson(res, 200, { ok: true, entry, catalog: catalog.getCatalog() });
      }

      if (p === '/api/vst3/scan' && req.method === 'GET') {
        const folderParam = url.searchParams.get('folder');
        if (folderParam) {
          try {
            catalog.addCustomRoot(folderParam);
          } catch (e) {
            return sendJson(res, 400, { ok: false, message: e.message });
          }
        }
        const forceFull = url.searchParams.get('full') === '1';
        const result = await catalog.scanAll({ roots: allowedRoots(), forceFull });
        return sendJson(res, 200, result);
      }

      if (p === '/api/vst3/info' && req.method === 'GET') {
        const pluginPath = url.searchParams.get('plugin') || '';
        if (!isAuthorizedVstPath(pluginPath, allowedRoots())) {
          return sendJson(res, 403, { ok: false, message: 'Ruta de plugin .vst3 fuera de las carpetas autorizadas.' });
        }
        if (isQaFaultPlugin(pluginPath) && process.env.JMC_ALLOW_FAULT_PLUGIN !== '1') {
          return sendJson(res, 403, { ok: false, message: 'Plugin de inyección de fallos reservado para QA.' });
        }
        const info = await pluginInfo(pluginPath, { classIndex: Number(url.searchParams.get('class')) || 0 });
        return sendJson(res, info.ok ? 200 : 400, info);
      }

      if (p === '/api/vst3/instances' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, instances: [...instances.values()] });
      }

      if (p === '/api/vst3/instances' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8'));
        const pluginPath = String(body.pluginPath || '');
        const classIndex = Number.isInteger(body.classIndex) ? body.classIndex : 0;
        if (!isAuthorizedVstPath(pluginPath, allowedRoots())) {
          return sendJson(res, 403, { ok: false, message: 'Ruta de plugin .vst3 no autorizada.' });
        }
        if (isQaFaultPlugin(pluginPath) && process.env.JMC_ALLOW_FAULT_PLUGIN !== '1') {
          return sendJson(res, 403, { ok: false, message: 'Plugin de prueba de fallos bloqueado en uso normal.' });
        }
        const info = await pluginInfo(pluginPath, { classIndex, sampleRate: Number(body.sampleRate) || 48000 });
        if (!info.ok) return sendJson(res, 400, info);

        const params = {};
        for (const pr of info.parameters || []) {
          params[String(pr.id)] = pr.plain;
        }
        if (body.params && typeof body.params === 'object') {
          for (const [k, v] of Object.entries(body.params)) {
            if (Number.isFinite(Number(v))) params[String(k)] = Number(v);
          }
        }
        const instanceId = typeof body.instanceId === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(body.instanceId)
          ? body.instanceId
          : `vst-${randomUUID().slice(0, 12)}`;
        const inst = {
          instanceId,
          pluginPath,
          classIndex,
          name: info.name,
          vendor: info.vendor,
          instrument: Boolean(info.instrument),
          latencySamples: info.latencySamples || 0,
          hasEditor: Boolean(info.hasEditor),
          parameters: info.parameters || [],
          params,
          bypassed: Boolean(body.bypassed),
          dryWet: Number.isFinite(Number(body.dryWet)) ? Math.max(0, Math.min(100, Number(body.dryWet))) : 100,
          stateBase64: typeof body.stateBase64 === 'string' ? body.stateBase64 : null,
          trackId: body.trackId ?? null,
          createdAt: Date.now(),
        };
        instances.set(instanceId, inst);
        return sendJson(res, 201, { ok: true, instance: inst });
      }

      if (p.startsWith('/api/vst3/instances/')) {
        const rest = p.slice('/api/vst3/instances/'.length).split('/');
        const id = decodeURIComponent(rest[0] || '');
        const action = rest[1] || '';
        const inst = instances.get(id);
        if (!inst) return sendJson(res, 404, { ok: false, message: 'Instancia VST3 no encontrada.' });

        if (!action && req.method === 'GET') {
          return sendJson(res, 200, { ok: true, instance: inst });
        }
        if (!action && req.method === 'DELETE') {
          instances.delete(id);
          return sendJson(res, 200, { ok: true, deleted: id });
        }
        if (action === 'params' && req.method === 'POST') {
          const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
          if (body.params && typeof body.params === 'object') {
            for (const [k, v] of Object.entries(body.params)) {
              if (Number.isFinite(Number(v))) inst.params[String(k)] = Number(v);
            }
          }
          if (typeof body.bypassed === 'boolean') inst.bypassed = body.bypassed;
          if (Number.isFinite(Number(body.dryWet))) inst.dryWet = Math.max(0, Math.min(100, Number(body.dryWet)));
          if (typeof body.stateBase64 === 'string') inst.stateBase64 = body.stateBase64;
          return sendJson(res, 200, { ok: true, instance: inst });
        }
        if (action === 'render' && req.method === 'POST') {
          const contentType = String(req.headers['content-type'] || '').toLowerCase();
          const dir = await mkdtemp(path.join(os.tmpdir(), 'jmc-vst-inst-'));
          try {
            const outWav = path.join(dir, 'out.wav');
            const stateInPath = path.join(dir, 'in.state');
            const stateOutPath = path.join(dir, 'out.state');
            let inputWav = null;
            let midiNotes = null;
            let durationSec = Number(url.searchParams.get('duration')) || 2;
            let sampleRate = Number(url.searchParams.get('sr')) || 48000;
            const compensate = url.searchParams.get('compensate') !== '0';

            if (contentType.includes('application/json')) {
              const body = JSON.parse((await readBody(req, 32 * 1024 * 1024)).toString('utf8'));
              if (Array.isArray(body.midiNotes)) midiNotes = body.midiNotes;
              if (Number.isFinite(Number(body.durationSec))) durationSec = Number(body.durationSec);
              if (Number.isFinite(Number(body.sampleRate))) sampleRate = Number(body.sampleRate);
              if (typeof body.audioBase64 === 'string' && body.audioBase64) {
                inputWav = path.join(dir, 'in.wav');
                await writeFile(inputWav, Buffer.from(body.audioBase64, 'base64'));
              }
            } else {
              const wavBuf = await readBody(req, 128 * 1024 * 1024);
              if (wavBuf.length > 44) {
                inputWav = path.join(dir, 'in.wav');
                await writeFile(inputWav, wavBuf);
              }
            }

            if (inst.bypassed && inputWav) {
              const passthrough = await readFile(inputWav);
              res.writeHead(200, {
                'Content-Type': 'audio/wav',
                'Content-Length': passthrough.length,
                'X-JMC-VST3-Bypassed': '1',
                'X-JMC-VST3-Latency': '0',
                'Cache-Control': 'no-store',
              });
              res.end(passthrough);
              return;
            }

            let stateIn = undefined;
            if (inst.stateBase64 && url.searchParams.get('useState') !== '0') {
              await writeFile(stateInPath, Buffer.from(inst.stateBase64, 'base64'));
              stateIn = stateInPath;
            }

            const result = await renderThroughPlugin({
              pluginPath: inst.pluginPath,
              classIndex: inst.classIndex,
              inputWav,
              outputWav: outWav,
              durationSec,
              sampleRate,
              midiNotes,
              params: inst.params,
              stateIn,
              stateOut: stateOutPath,
              compensate,
            });
            if (!result.ok) {
              return sendJson(res, 502, result);
            }
            if (fs.existsSync(stateOutPath)) {
              inst.stateBase64 = (await readFile(stateOutPath)).toString('base64');
            }
            inst.latencySamples = result.latencySamples ?? inst.latencySamples;
            const outBuf = await readFile(outWav);
            res.writeHead(200, {
              'Content-Type': 'audio/wav',
              'Content-Length': outBuf.length,
              'X-JMC-VST3-Latency': String(result.latencySamples ?? 0),
              'X-JMC-VST3-Compensated': compensate ? '1' : '0',
              'X-JMC-VST3-Peak': String(result.peak ?? 0),
              'X-JMC-VST3-NonFinite': String(result.nonFiniteSamples ?? 0),
              'Cache-Control': 'no-store',
            });
            res.end(outBuf);
            return;
          } finally {
            await rm(dir, { recursive: true, force: true }).catch(() => {});
          }
        }
        if (action === 'gui' && req.method === 'POST') {
          if (process.platform !== 'win32') {
            return sendJson(res, 501, { ok: false, error: 'gui_requires_windows', message: 'La ventana nativa Win32 IPlugView requiere Windows interactivo.' });
          }
          const bin = hostBinaryPath();
          if (!bin) return sendJson(res, 503, { ok: false, error: 'host_unavailable' });
          const child = spawn(bin, ['gui', '--plugin', inst.pluginPath, '--class', String(inst.classIndex)], {
            detached: true,
            stdio: 'ignore',
            env: { ...process.env, JMC_DESKTOP_TOKEN: '' },
          });
          child.unref();
          return sendJson(res, 202, { ok: true, launched: true, pid: child.pid });
        }
      }

      return sendJson(res, 404, { ok: false, message: 'Ruta VST3 no disponible.' });
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { ok: false, message: String(e.message || e) });
    } finally {
      activeOps--;
    }
  }

  return { handle, active: () => activeOps > 0, instances, allowedRoots };
}
