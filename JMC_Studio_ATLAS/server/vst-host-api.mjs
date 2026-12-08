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
import { setTimeout as wait } from 'node:timers/promises';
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

export function isQaFaultPlugin(pluginPath) {
  return path.basename(pluginPath).toLowerCase().includes('fault_test_plugin');
}

export function vstHostApi(opts = {}) {
  const instances = new Map(); // instanceId -> { instanceId, pluginPath, classIndex, info, params, bypassed, dryWet, stateBase64, trackId, createdAt }
  const guiSessions = new Map(); // instanceId -> { child, status, hwnd, pid, width, height, stateDir, stateOutPath, lastError, logs }
  const catalogDir =
    opts.catalogDir ||
    process.env.JMC_LIBRARY_DIR ||
    process.env.JMC_USER_DATA_DIR ||
    path.join(os.tmpdir(), 'jmc-vst-catalog');
  const catalog = createVstCatalogManager(catalogDir);
  let activeOps = 0;

  const deviceManager = opts.deviceManager || null;

  function getActiveUnifiedBridge() {
    if (!deviceManager) return null;
    const sess = typeof deviceManager.getDeviceSession === 'function' ? deviceManager.getDeviceSession() : null;
    if (!sess || sess.owner !== 'unified') return null;
    const bridge = typeof deviceManager.getUnifiedBridge === 'function' ? deviceManager.getUnifiedBridge() : null;
    if (!bridge || !bridge.isRunning()) return null;
    return bridge;
  }

  function parseNumericTrackId(trackId) {
    if (typeof trackId === 'number' && Number.isInteger(trackId) && trackId >= 0) return trackId;
    if (typeof trackId === 'string') {
      const m = trackId.match(/^(?:track:)?(\d+)$/);
      if (m) {
        const n = Number(m[1]);
        if (Number.isInteger(n) && n >= 0) return n;
      }
    }
    return -1;
  }

  async function ensureUnifiedPluginLoaded(inst, bridge) {
    const tid = parseNumericTrackId(inst.trackId);
    if (!bridge || tid < 0) return { ok: false, error: 'missing_track_id' };
    const isInstrument = Boolean(inst.instrument);
    const slot = Number.isInteger(inst.slotIndex) ? inst.slotIndex : 0;
    if (inst.unifiedEngine && inst.ownerPid === bridge.getPid()) {
      return { ok: true, trackId: tid, isInstrument, slot };
    }
    let res = await bridge.loadPlugin({
      trackId: tid,
      isInstrument,
      slot,
      path: inst.pluginPath,
      classIndex: inst.classIndex || 0,
    });
    if (!res?.ok && /track no encontrado/i.test(String(res?.error || ''))) {
      await bridge.configureTrack({
        trackId: tid,
        kind: isInstrument ? 'instrument' : 'audio',
        inputEnabled: !isInstrument,
        muted: false,
        solo: false,
        gain: 1.0,
        pan: 0.0,
      });
      res = await bridge.loadPlugin({
        trackId: tid,
        isInstrument,
        slot,
        path: inst.pluginPath,
        classIndex: inst.classIndex || 0,
      });
    }
    if (!res?.ok) {
      return { ok: false, error: res?.error || 'unified_load_plugin_failed' };
    }
    if (typeof inst.stateBase64 === 'string' && inst.stateBase64.trim()) {
      await bridge.applyPluginState({ trackId: tid, isInstrument, slot, stateBase64: inst.stateBase64 }).catch(() => {});
    }
    if (inst.explicitParams && typeof inst.explicitParams === 'object') {
      for (const [k, v] of Object.entries(inst.explicitParams)) {
        const pid = Number(k);
        const val = Number(v);
        if (Number.isFinite(pid) && Number.isFinite(val)) {
          const norm = Math.max(0, Math.min(1, val));
          await bridge.setParam({ trackId: tid, isInstrument, slot, paramId: pid, value: norm }).catch(() => {});
        }
      }
    }
    inst.unifiedEngine = true;
    inst.ownerPid = bridge.getPid();
    return { ok: true, trackId: tid, isInstrument, slot };
  }

  function allowedRoots() {
    return catalog.allRoots({ includeDisabled: true });
  }

  function appendGuiLog(sess, line) {
    if (!sess) return;
    sess.logs.push(String(line).slice(0, 400));
    if (sess.logs.length > 50) sess.logs.shift();
  }

  async function syncGuiStateFromDisk(inst, sess) {
    if (!sess?.stateOutPath) return;
    try {
      if (fs.existsSync(sess.stateOutPath)) {
        const b = await readFile(sess.stateOutPath);
        if (b.length > 0) {
          const nextB64 = b.toString('base64');
          const changed = inst.stateBase64 !== nextB64;
          inst.stateBase64 = nextB64;
          if (changed && typeof opts.onGuiStateSaved === 'function') {
            try { opts.onGuiStateSaved(inst, nextB64); } catch { /* ignore */ }
          }
        }
      }
    } catch { /* non-fatal */ }
  }

  async function closeGuiSession(instanceId) {
    const sess = guiSessions.get(instanceId);
    if (!sess) return { ok: true, closed: false };
    const inst = instances.get(instanceId);
    if (sess.unified) {
      const bridge = getActiveUnifiedBridge();
      if (bridge) {
        try {
          const cap = sess.busId
            ? await bridge.captureRackState({ busId: sess.busId, instanceId })
            : await bridge.capturePluginState({
            trackId: sess.trackId,
            isInstrument: sess.isInstrument,
            slot: sess.slot,
          });
          if (cap?.ok && typeof cap.stateBase64 === 'string' && cap.stateBase64.length > 0 && inst) {
            const changed = inst.stateBase64 !== cap.stateBase64;
            inst.stateBase64 = cap.stateBase64;
            if (changed && typeof opts.onGuiStateSaved === 'function') {
              try { opts.onGuiStateSaved(inst, cap.stateBase64); } catch { /* ignore */ }
            }
          }
        } catch { /* ignore */ }
        if (sess.busId) {
          await bridge.closeRackEditor({ busId: sess.busId, instanceId }).catch(() => {});
        } else {
          await bridge.closeEditor({ trackId: sess.trackId, isInstrument: sess.isInstrument, slot: sess.slot }).catch(() => {});
        }
      }
      guiSessions.delete(instanceId);
      return { ok: true, closed: true, unified: true, stateSaved: Boolean(inst?.stateBase64) };
    }
    try {
      if (sess.child && !sess.child.killed && sess.child.exitCode === null) {
        try {
          sess.child.stdin.write(JSON.stringify({ cmd: 'close' }) + '\n');
        } catch { /* ignore */ }
        await new Promise((resolve) => {
          let done = false;
          const finish = () => { if (!done) { done = true; resolve(); } };
          sess.child.once('close', finish);
          setTimeout(() => {
            if (sess.child.exitCode === null) {
              try { sess.child.kill('SIGKILL'); } catch { /* ignore */ }
            }
            finish();
          }, 1500).unref();
        });
      }
    } finally {
      if (inst) await syncGuiStateFromDisk(inst, sess);
      guiSessions.delete(instanceId);
      if (sess.stateDir) {
        await rm(sess.stateDir, { recursive: true, force: true }).catch(() => {});
      }
    }
    return { ok: true, closed: true, stateSaved: Boolean(inst?.stateBase64) };
  }

  async function openGuiSession(inst) {
    // ATLAS 4.1 Phase 2: When unified engine owns the audio device, NEVER spawn jmc-vst3-host gui!
    // Open the IPlugView directly on the SAME Vst3UnifiedInstance inside jmc-audio-engine.
    const unifiedBridge = getActiveUnifiedBridge();
    const numericTid = parseNumericTrackId(inst.trackId);
    const scope = String(inst.trackId ?? '');
    const busId = scope === 'master' ? scope : scope.startsWith('bus:') ? scope.slice(4) : '';
    if (unifiedBridge && (numericTid >= 0 || busId)) {
      const loaded = busId ? { ok: true } : await ensureUnifiedPluginLoaded(inst, unifiedBridge);
      if (!loaded.ok) {
        return {
          ok: false,
          statusCode: 502,
          status: 'error',
          unified: true,
          error: loaded.error,
          message: `No se pudo cargar el plugin en el motor unificado: ${loaded.error}`,
        };
      }
      const title = inst.name || path.basename(inst.pluginPath || 'ATLAS VST3');
      let res;
      if (busId) {
        const target = { busId, instanceId: inst.instanceId, title };
        res = await unifiedBridge.openRackEditor(target);
        // Insertion commits the React rack before its native sync request arrives.
        for (let attempt = 0; res?.code === 'rack_insert_missing' && attempt < 10; attempt++) {
          await wait(50);
          res = await unifiedBridge.openRackEditor(target);
        }
      } else {
        res = await unifiedBridge.openEditor({
          trackId: loaded.trackId, isInstrument: loaded.isInstrument, slot: loaded.slot, title,
        });
      }
      if (!res?.ok) {
        return {
          ok: false,
          statusCode: process.platform !== 'win32' ? 501 : 502,
          status: 'error',
          unified: true,
          ownerPid: unifiedBridge.getPid(),
          error: res?.error || 'unified_editor_open_failed',
          message: res?.error || 'No se pudo abrir el editor nativo en el motor unificado.',
        };
      }
      const sess = {
        instanceId: inst.instanceId,
        unified: true,
        busId,
        trackId: loaded.trackId,
        isInstrument: loaded.isInstrument,
        slot: loaded.slot,
        pid: unifiedBridge.getPid(),
        status: 'open',
        hwnd: res.hwnd || null,
        width: Number(res.width) || 0,
        height: Number(res.height) || 0,
        lastError: null,
        logs: [],
      };
      guiSessions.set(inst.instanceId, sess);
      return {
        ok: true,
        status: 'open',
        unified: true,
        launched: true,
        pid: sess.pid,
        hwnd: sess.hwnd,
        width: sess.width,
        height: sess.height,
      };
    }

    const existing = guiSessions.get(inst.instanceId);
    if (existing && existing.child && existing.child.exitCode === null && existing.status === 'open') {
      try {
        existing.child.stdin.write(JSON.stringify({ cmd: 'focus' }) + '\n');
      } catch { /* ignore */ }
      return {
        ok: true,
        status: 'open',
        focused: true,
        pid: existing.pid,
        hwnd: existing.hwnd,
        width: existing.width,
        height: existing.height,
        headlessQa: existing.headlessQa,
      };
    }
    if (existing) await closeGuiSession(inst.instanceId);

    const qaHeadless = process.platform !== 'win32' && process.env.JMC_QA_HEADLESS_GUI === '1';
    if (process.platform !== 'win32' && !qaHeadless) {
      return {
        ok: false,
        statusCode: 501,
        status: 'error',
        error: 'gui_requires_windows',
        message: 'La ventana nativa Win32 IPlugView requiere Windows interactivo.',
      };
    }

    const bin = hostBinaryPath();
    if (!bin) {
      return { ok: false, statusCode: 503, status: 'error', error: 'host_unavailable', message: 'jmc-vst3-host no está disponible.' };
    }

    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'jmc-vst-gui-'));
    const stateInPath = path.join(stateDir, 'in.state');
    const stateOutPath = path.join(stateDir, 'out.state');
    const args = ['gui', '--plugin', inst.pluginPath, '--class', String(inst.classIndex), '--state-out', stateOutPath];
    if (inst.stateBase64) {
      await writeFile(stateInPath, Buffer.from(inst.stateBase64, 'base64'));
      args.push('--state-in', stateInPath);
    }
    if (inst.params && Object.keys(inst.params).length > 0) {
      args.push('--params', Object.entries(inst.params).map(([k, v]) => `${k}=${v}`).join(','));
    }
    if (qaHeadless) args.push('--qa-headless-gui', '1');

    const child = spawn(bin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: false,
      env: { ...process.env, JMC_DESKTOP_TOKEN: '' },
    });

    const sess = {
      instanceId: inst.instanceId,
      child,
      pid: child.pid,
      status: 'opening',
      hwnd: null,
      width: 0,
      height: 0,
      headlessQa: qaHeadless,
      stateDir,
      stateOutPath,
      lastError: null,
      logs: [],
    };
    guiSessions.set(inst.instanceId, sess);

    return new Promise((resolve) => {
      let settled = false;
      let stdoutBuf = '';
      const settle = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        resolve(payload);
      };

      const handshakeTimer = setTimeout(() => {
        sess.status = 'error';
        sess.lastError = 'gui_open_timeout';
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        guiSessions.delete(inst.instanceId);
        void rm(stateDir, { recursive: true, force: true }).catch(() => {});
        settle({
          ok: false,
          statusCode: 504,
          status: 'error',
          error: 'gui_open_timeout',
          message: 'Tiempo agotado (25 s) esperando apertura de la ventana nativa del plugin VST3.',
          logs: sess.logs,
        });
      }, 25000);

      child.stderr.on('data', (chunk) => {
        for (const l of chunk.toString('utf8').split(/\r?\n/)) {
          if (l.trim()) appendGuiLog(sess, `[stderr] ${l.trim()}`);
        }
      });

      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          appendGuiLog(sess, line);
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }

          if (ev.event === 'gui_open' && ev.ok) {
            sess.status = 'open';
            sess.hwnd = ev.hwnd || null;
            sess.width = Number(ev.width) || 0;
            sess.height = Number(ev.height) || 0;
            sess.clientWidth = Number(ev.clientWidth) || sess.width;
            sess.clientHeight = Number(ev.clientHeight) || sess.height;
            sess.dpi = Number(ev.dpi) || 96;
            sess.scaleFactor = Number(ev.scaleFactor) || 1;
            settle({
              ok: true,
              status: 'open',
              launched: true,
              pid: sess.pid,
              hwnd: sess.hwnd,
              width: sess.width,
              height: sess.height,
              clientWidth: sess.clientWidth,
              clientHeight: sess.clientHeight,
              dpi: sess.dpi,
              scaleFactor: sess.scaleFactor,
              headlessQa: Boolean(ev.headlessQa),
            });
          } else if (ev.ok === false && ev.error && !settled) {
            sess.status = 'error';
            sess.lastError = ev.error;
            settle({
              ok: false,
              statusCode: ev.error === 'no_editor_view' || ev.error === 'no_edit_controller' ? 422 : 502,
              status: 'error',
              error: ev.error,
              message: ev.message || `No se pudo abrir el editor nativo (${ev.error}).`,
              logs: sess.logs,
            });
          } else if (ev.event === 'param' && Number.isFinite(Number(ev.id))) {
            const pid = String(ev.id);
            const plainVal = Number.isFinite(Number(ev.plain)) ? Number(ev.plain) : Number(ev.normalized);
            inst.params[pid] = plainVal;
            const desc = (inst.parameters || []).find((d) => String(d.id) === pid);
            if (desc) {
              if (Number.isFinite(Number(ev.normalized))) desc.normalized = Number(ev.normalized);
              desc.plain = plainVal;
            }
            void syncGuiStateFromDisk(inst, sess);
            if (typeof opts.onGuiParamChange === 'function') {
              try { opts.onGuiParamChange(inst, pid, plainVal); } catch { /* ignore */ }
            }
          } else if (ev.event === 'gui_closed') {
            sess.status = 'closed';
            void syncGuiStateFromDisk(inst, sess);
          }
        }
      });

      child.on('error', (e) => {
        sess.status = 'error';
        sess.lastError = e.message;
        appendGuiLog(sess, `[spawn_error] ${e.message}`);
        guiSessions.delete(inst.instanceId);
        void rm(stateDir, { recursive: true, force: true }).catch(() => {});
        settle({ ok: false, statusCode: 500, status: 'error', error: 'spawn_failed', message: e.message, logs: sess.logs });
      });

      child.on('close', (code, signal) => {
        void syncGuiStateFromDisk(inst, sess).finally(() => {
          if (guiSessions.get(inst.instanceId) === sess) guiSessions.delete(inst.instanceId);
          void rm(stateDir, { recursive: true, force: true }).catch(() => {});
        });
        if (!settled) {
          sess.status = 'error';
          sess.lastError = signal ? `crashed:${signal}` : `exit:${code}`;
          settle({
            ok: false,
            statusCode: 502,
            status: 'error',
            error: signal ? 'gui_crashed' : 'gui_exited_early',
            message: `El editor nativo VST3 terminó inesperadamente (${sess.lastError}).`,
            exitCode: code,
            signal,
            logs: sess.logs,
          });
        }
      });
    });
  }

  async function shutdown() {
    for (const id of [...guiSessions.keys()]) {
      await closeGuiSession(id).catch(() => {});
    }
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
        if (url.searchParams.get('format') === 'csv' && typeof catalog.getReportCsv === 'function') {
          const csv = catalog.getReportCsv();
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="atlas-vst3-inventory.csv"',
            'Cache-Control': 'no-store',
          });
          res.end(csv);
          return;
        }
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

      if (p === '/api/vst3/roots/enabled' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8'));
        if (typeof body.folder !== 'string' || typeof body.enabled !== 'boolean') {
          return sendJson(res, 400, { ok: false, message: 'Selecciona una ruta y su estado.' });
        }
        try {
          return sendJson(res, 200, catalog.setCustomRootEnabled(body.folder, body.enabled));
        } catch (error) {
          return sendJson(res, 400, { ok: false, message: error.message });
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
        const result = await catalog.scanAll({ roots: catalog.allRoots(), forceFull });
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
          slotIndex: Number.isInteger(body.slotIndex) ? body.slotIndex : 0,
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
          unifiedEngine: false,
          ownerPid: null,
          createdAt: Date.now(),
        };
        const unifiedBridge = getActiveUnifiedBridge();
        if (unifiedBridge && parseNumericTrackId(inst.trackId) >= 0) {
          await ensureUnifiedPluginLoaded(inst, unifiedBridge).catch(() => {});
        }
        instances.set(instanceId, inst);
        return sendJson(res, 201, { ok: true, instance: inst });
      }

      if (p.startsWith('/api/vst3/instances/')) {
        const rest = p.slice('/api/vst3/instances/'.length).split('/');
        const id = decodeURIComponent(rest[0] || '');
        const action = rest[1] || '';
        const inst = instances.get(id);
        if (!inst) return sendJson(res, 404, { ok: false, message: 'Instancia VST3 no encontrada.' });

        if (action === 'rack-state' && req.method === 'GET') {
          const scope = String(inst.trackId ?? '');
          const busId = scope === 'master' ? scope : scope.startsWith('bus:') ? scope.slice(4) : '';
          const bridge = getActiveUnifiedBridge();
          if (!bridge || !busId) return sendJson(res, 200, { ok: true, stateBase64: null });
          const captured = await bridge.captureRackState({ busId, instanceId: id });
          if (!captured?.ok) return sendJson(res, captured?.code === 'rack_insert_missing' ? 404 : 409, captured);
          return sendJson(res, 200, captured);
        }

        if (!action && req.method === 'GET') {
          return sendJson(res, 200, { ok: true, instance: inst });
        }
        if (!action && req.method === 'DELETE') {
          await closeGuiSession(id);
          const unifiedBridge = getActiveUnifiedBridge();
          const numericTid = parseNumericTrackId(inst.trackId);
          if (unifiedBridge && inst.unifiedEngine && numericTid >= 0) {
            await unifiedBridge.unloadPlugin({
              trackId: numericTid,
              isInstrument: Boolean(inst.instrument),
              slot: Number.isInteger(inst.slotIndex) ? inst.slotIndex : 0,
            }).catch(() => {});
          }
          instances.delete(id);
          return sendJson(res, 200, { ok: true, deleted: id });
        }
        if (action === 'params' && req.method === 'POST') {
          const body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
          const sess = guiSessions.get(id);
          const unifiedBridge = getActiveUnifiedBridge();
          const numericTid = parseNumericTrackId(inst.trackId);
          if (body.params && typeof body.params === 'object') {
            for (const [k, v] of Object.entries(body.params)) {
              if (Number.isFinite(Number(v))) {
                const num = Number(v);
                inst.params[String(k)] = num;
                const desc = (inst.parameters || []).find((d) => String(d.id) === String(k));
                if (desc) desc.plain = num;
                if (unifiedBridge && inst.unifiedEngine && numericTid >= 0) {
                  await unifiedBridge.setParam({
                    trackId: numericTid,
                    isInstrument: Boolean(inst.instrument),
                    slot: Number.isInteger(inst.slotIndex) ? inst.slotIndex : 0,
                    paramId: Number(k),
                    value: num,
                  }).catch(() => {});
                } else if (sess && sess.status === 'open' && sess.child?.exitCode === null) {
                  try {
                    sess.child.stdin.write(JSON.stringify({ cmd: 'set_param', id: Number(k), plain: num }) + '\n');
                  } catch { /* ignore */ }
                }
              }
            }
          }
          if (typeof body.bypassed === 'boolean') {
            inst.bypassed = body.bypassed;
            if (unifiedBridge && inst.unifiedEngine && numericTid >= 0 && !inst.instrument) {
              await unifiedBridge.setInsertBypass({
                trackId: numericTid,
                slot: Number.isInteger(inst.slotIndex) ? inst.slotIndex : 0,
                bypassed: body.bypassed,
              }).catch(() => {});
            }
          }
          if (Number.isFinite(Number(body.dryWet))) inst.dryWet = Math.max(0, Math.min(100, Number(body.dryWet)));
          if (typeof body.stateBase64 === 'string') {
            inst.stateBase64 = body.stateBase64;
            if (unifiedBridge && inst.unifiedEngine && numericTid >= 0 && body.stateBase64.trim()) {
              await unifiedBridge.applyPluginState({
                trackId: numericTid,
                isInstrument: Boolean(inst.instrument),
                slot: Number.isInteger(inst.slotIndex) ? inst.slotIndex : 0,
                stateBase64: body.stateBase64,
              }).catch(() => {});
            }
          }
          return sendJson(res, 200, { ok: true, instance: inst });
        }
        if (action === 'render' && req.method === 'POST') {
          const contentType = String(req.headers['content-type'] || '').toLowerCase();
          const dir = await mkdtemp(path.join(os.tmpdir(), 'jmc-vst-inst-'));
          const renderAbort=new AbortController();
          const cancel=()=>{if(!res.writableEnded)renderAbort.abort();};
          res.once('close',cancel);
          if(res.destroyed)renderAbort.abort();
          try {
            const outWav = path.join(dir, 'out.wav');
            const stateInPath = path.join(dir, 'in.state');
            const stateOutPath = path.join(dir, 'out.state');
            let inputWav = null;
            let midiNotes = null;
            let midiControls = null;
            let outputBusMask = 1;
            let durationSec = Number(url.searchParams.get('duration')) || 2;
            let sampleRate = Number(url.searchParams.get('sr')) || 48000;
            const compensate = url.searchParams.get('compensate') !== '0';
            const snapshot = url.searchParams.get('snapshot') === '1';
            const bounded=(key,min,max,fallback)=>{const v=url.searchParams.get(key);const n=v===null?fallback:Number(v);return Number.isFinite(n)&&n>=min&&n<=max?n:fallback;};
            const tempo=bounded('tempo',20,300,120),sigNum=Math.round(bounded('sigNum',1,32,4)),rawDen=bounded('sigDen',1,16,4),sigDen=[1,2,4,8,16].includes(rawDen)?rawDen:4;
            const projectStartSec=bounded('projectStartSec',0,3600,0);

            if (contentType.includes('application/json')) {
              const body = JSON.parse((await readBody(req, 32 * 1024 * 1024)).toString('utf8'));
              if (Array.isArray(body.midiNotes)) midiNotes = body.midiNotes;
              if (Array.isArray(body.midiControls)) midiControls = body.midiControls;
              if (Number.isInteger(body.outputBusMask) && body.outputBusMask >= 0 && body.outputBusMask <= 0xffffffff) outputBusMask = (body.outputBusMask >>> 0) || 1;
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

            let stateBase64 = inst.stateBase64;
            let params = { ...inst.params };
            if (snapshot) {
              const bridge = getActiveUnifiedBridge();
              const trackId = parseNumericTrackId(inst.trackId);
              const scope = String(inst.trackId ?? '');
              const busId = scope === 'master' ? scope : scope.startsWith('bus:') ? scope.slice(4) : '';
              const captured = bridge && inst.unifiedEngine && trackId >= 0
                ? await bridge.capturePluginState({ trackId, isInstrument: inst.instrument, slot: inst.slotIndex })
                : bridge && busId ? await bridge.captureRackState({ busId, instanceId: id }) : null;
              if (captured?.ok && captured.stateBase64) {
                stateBase64 = captured.stateBase64;
                params = {};
              } else if (bridge && inst.unifiedEngine && trackId >= 0) {
                return sendJson(res, 409, { ok: false, message: `No se pudo capturar el estado de ${inst.name}.` });
              }
            }

            let stateIn = undefined;
            if (stateBase64 && url.searchParams.get('useState') !== '0') {
              await writeFile(stateInPath, Buffer.from(stateBase64, 'base64'));
              stateIn = stateInPath;
            }

            const renderOptions = {
              pluginPath: inst.pluginPath,
              classIndex: inst.classIndex,
              inputWav,
              outputWav: outWav,
              durationSec,
              sampleRate,
              midiNotes,
              midiControls,
              outputBusMask,
              tempo,sigNum,sigDen,projectStartSec,
              params,
              stateIn,
              stateOut: snapshot ? undefined : stateOutPath,
              compensate,
              signal:renderAbort.signal,
            };
            let result = await renderThroughPlugin(renderOptions);
            if(renderAbort.signal.aborted)return;
            let usedRealtime = false;
            const expectsMidiSignal = inst.instrument && midiNotes?.some(n=>Number(n.velocity)>0);
            const silentMidi = r => Boolean(r.ok && expectsMidiSignal && Number(r.requestedRangePeak ?? r.peak) <= 1e-8);
            const unexpectedSilence = silentMidi(result) || (result.ok && Number(result.peak) <= 1e-8 && Number(result.inputPeak) > 1e-4);
            if ((!result.ok || unexpectedSilence || Number(result.nonFiniteSamples) > 0) && snapshot && !res.destroyed) {
              // Some commercial plugins return success but no audio in kOffline.
              // Reinitialize from exactly the same captured state in kRealtime.
              // Do not substitute dry PCM or a different preset for a failed effect.
              const seconds = Number(result.inputFrames) > 0 && Number(result.sampleRate) > 0
                ? Number(result.inputFrames) / Number(result.sampleRate)
                : inputWav ? (await fs.promises.stat(inputWav)).size / (Math.max(1,sampleRate)*4)
                : Math.max(0, durationSec);
              const timeoutMs = Math.min(3_720_000, Math.max(120_000, Math.ceil(seconds*1000)+60_000));
              const retry = await renderThroughPlugin({ ...renderOptions, realtime: true, timeoutMs });
              result = retry;
              if(renderAbort.signal.aborted)return;
              usedRealtime = true;
            }
            if (snapshot && silentMidi(result)) {
              return sendJson(res, 422, {ok:false,error:'vsti_silent',message:`El instrumento ${inst.name} no produjo señal en el rango solicitado tras ${usedRealtime?'render offline y tiempo real':'render offline'}. Revisa canal MIDI, salidas y preset.`});
            }
            if (result.ok && Number(result.nonFiniteSamples) > 0) {
              return sendJson(res, 502, {ok:false,message:`El VST3 ${inst.name} produjo PCM no finito.`});
            }
            if (!result.ok) {
              return sendJson(res, 502, result);
            }
            if (!snapshot) {
              if (fs.existsSync(stateOutPath)) {
                inst.stateBase64 = (await readFile(stateOutPath)).toString('base64');
              }
              inst.latencySamples = result.latencySamples ?? inst.latencySamples;
            }
            const outBuf = await readFile(outWav);
            res.writeHead(200, {
              'Content-Type': 'audio/wav',
              'Content-Length': outBuf.length,
              'X-JMC-VST3-Latency': String(result.latencySamples ?? 0),
              'X-JMC-VST3-Compensated': compensate ? '1' : '0',
              'X-JMC-VST3-Peak': String(result.peak ?? 0),
              'X-JMC-VST3-Input-Peak': String(result.inputPeak ?? 0),
              'X-JMC-VST3-Render-Mode': usedRealtime ? 'realtime' : 'offline',
              'X-JMC-VST3-NonFinite': String(result.nonFiniteSamples ?? 0),
              'Cache-Control': 'no-store',
            });
            res.end(outBuf);
            return;
          } finally {
            res.removeListener('close',cancel);
            await rm(dir, { recursive: true, force: true }).catch(() => {});
          }
        }
        if (action === 'gui') {
          const sub = rest[2] || '';
          if (!sub && req.method === 'GET') {
            const sess = guiSessions.get(id);
            return sendJson(res, 200, {
              ok: true,
              status: sess?.status || 'closed',
              pid: sess?.pid || null,
              hwnd: sess?.hwnd || null,
              width: sess?.width || 0,
              height: sess?.height || 0,
              clientWidth: sess?.clientWidth || sess?.width || 0,
              clientHeight: sess?.clientHeight || sess?.height || 0,
              dpi: sess?.dpi || 96,
              scaleFactor: sess?.scaleFactor || 1,
              lastError: sess?.lastError || null,
              logs: sess?.logs || [],
            });
          }
          if (!sub && req.method === 'POST') {
            const result = await openGuiSession(inst);
            const code = result.ok ? 200 : (result.statusCode || 502);
            return sendJson(res, code, result);
          }
          if (!sub && req.method === 'DELETE') {
            const result = await closeGuiSession(id);
            return sendJson(res, 200, result);
          }
          if (sub === 'command' && req.method === 'POST') {
            const sess = guiSessions.get(id);
            if (!sess || sess.status !== 'open' || sess.child?.exitCode !== null) {
              return sendJson(res, 409, { ok: false, error: 'gui_not_open', message: 'La ventana GUI no está abierta.' });
            }
            const body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8'));
            const cmd = String(body.cmd || '');
            const allowQa = process.env.JMC_QA_HEADLESS_GUI === '1' || process.env.JMC_QA_GUI_COMMANDS === '1';
            if (!['focus', 'save_state', 'set_param', 'close'].includes(cmd) && !(allowQa && cmd === 'simulate_gui_edit')) {
              return sendJson(res, 403, { ok: false, error: 'cmd_not_allowed' });
            }
            sess.child.stdin.write(JSON.stringify(body) + '\n');
            await new Promise((r) => setTimeout(r, 120));
            await syncGuiStateFromDisk(inst, sess);
            return sendJson(res, 200, { ok: true, instance: inst });
          }
        }
      }

      return sendJson(res, 404, { ok: false, message: 'Ruta VST3 no disponible.' });
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { ok: false, message: String(e.message || e) });
    } finally {
      activeOps--;
    }
  }

  function resolveInstance(instanceId) {
    if (!instanceId) return null;
    return instances.get(String(instanceId)) || null;
  }

  return { handle, active: () => activeOps > 0, instances, resolveInstance, guiSessions, allowedRoots, shutdown };
}
