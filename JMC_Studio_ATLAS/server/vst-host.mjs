// JMC SIGNAL HOST bridge: Node <-> out-of-process jmc-vst3-host (C++17, MIT Steinberg interfaces).
// A plugin crash/hang can never take down the Electron/Node process: every call is a child process with a hard timeout.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nativeDir = path.resolve(here, '..', 'native');

export function hostBinaryPath() {
  if (process.env.JMC_VST3_HOST && fs.existsSync(process.env.JMC_VST3_HOST)) return process.env.JMC_VST3_HOST;
  const name = process.platform === 'win32' ? 'jmc-vst3-host.exe' : 'jmc-vst3-host';
  const p = path.join(nativeDir, 'bin', name);
  return fs.existsSync(p) ? p : null;
}

export function bundledPluginDir() {
  return path.join(nativeDir, 'vst3', 'bundles');
}

export function defaultScanRoots() {
  const roots = [bundledPluginDir()];
  if (process.platform === 'win32') {
    roots.push('C:\\Program Files\\Common Files\\VST3');
    if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Common', 'VST3'));
    if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, 'JMCStudioAtlas', 'VST3'));
  } else {
    roots.push('/usr/lib/vst3', path.join(os.homedir(), '.vst3'));
  }
  return roots.filter((r) => fs.existsSync(r));
}

function parseLastJson(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch { /* try previous */ }
  }
  return null;
}

/** Run one host command to completion with a hard wall-clock limit. Never throws for plugin faults. */
export function runHost(args, { timeoutMs = 60000, env } = {}) {
  const bin = hostBinaryPath();
  if (!bin) return Promise.resolve({ ok: false, error: 'host_unavailable', message: 'jmc-vst3-host no esta compilado.' });
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ...env, JMC_DESKTOP_TOKEN: '' },
    });
    let out = '';
    let err = '';
    let done = false;
    const finish = (res) => { if (!done) { done = true; clearTimeout(timer); resolve(res); } };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ok: false, error: 'plugin_timeout', isolated: true, hardKill: true });
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish({ ok: false, error: 'spawn_failed', message: e.message }));
    child.on('close', (code, signal) => {
      const json = parseLastJson(out);
      if (json) return finish({ ...json, exitCode: code });
      finish({
        ok: false,
        error: signal ? 'plugin_crashed' : 'host_failed',
        signal,
        exitCode: code,
        isolated: true,
        stderr: err.slice(-2000),
      });
    });
  });
}

export async function scanPlugins(roots = defaultScanRoots(), { timeoutMs = 20000 } = {}) {
  const results = [];
  for (const root of roots) {
    const r = await runHost(['scan', root], { timeoutMs });
    if (r.ok && Array.isArray(r.plugins)) results.push(...r.plugins);
    else results.push({ path: root, ok: false, error: r.error || 'scan_failed' });
  }
  return results;
}

export function pluginInfo(pluginPath, { classIndex = 0, sampleRate = 48000, timeoutMs = 15000 } = {}) {
  return runHost(['info', '--plugin', pluginPath, '--class', String(classIndex), '--sr', String(sampleRate)], { timeoutMs });
}

/**
 * Offline render through a VST3/VSTi. `midiNotes` -> temp JSON. `params` is {id: plainValue}.
 * `compensate` removes the plugin-reported latency so output is sample-aligned with the input (PDC).
 */
export async function renderThroughPlugin({
  pluginPath, classIndex = 0, inputWav, outputWav, durationSec, sampleRate = 48000, block = 512,
  midiNotes, params, stateIn, stateOut, compensate = true, tailSec, format = 'float32', timeoutMs = 120000,
}) {
  const args = ['render', '--plugin', pluginPath, '--class', String(classIndex), '--out', outputWav,
    '--sr', String(sampleRate), '--block', String(block), '--format', format, '--timeout-ms', String(Math.max(1000, timeoutMs - 2000))];
  if (inputWav) args.push('--in', inputWav);
  else args.push('--duration', String(durationSec ?? 2));
  if (compensate) args.push('--compensate', '1');
  if (tailSec != null) args.push('--tail-sec', String(tailSec));
  if (stateIn) args.push('--state-in', stateIn);
  if (stateOut) args.push('--state-out', stateOut);
  if (params && Object.keys(params).length) {
    args.push('--params', Object.entries(params).map(([k, v]) => `${k}=${v}`).join(','));
  }
  let tmpMidi = null;
  if (midiNotes?.length) {
    tmpMidi = path.join(os.tmpdir(), `jmc-midi-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(tmpMidi, JSON.stringify({ notes: midiNotes }));
    args.push('--midi', tmpMidi);
  }
  try {
    return await runHost(args, { timeoutMs });
  } finally {
    if (tmpMidi) fs.rmSync(tmpMidi, { force: true });
  }
}

/**
 * Persistent block stream for live use. `process(L, R, {events, params})` resolves processed stereo blocks.
 * If the plugin dies or hangs the session reports `faulted` and the caller must bypass it (isolation).
 */
export function openPluginStream({
  pluginPath,
  classIndex = 0,
  sampleRate = 48000,
  block = 512,
  params,
  stateBase64,
  outputBusMask = 1,
  timeoutMs = 2000,
  startupTimeoutMs = 15000,
  tempo = 120,
  sigNum = 4,
  sigDen = 4,
  playing = true,
}) {
  const bin = hostBinaryPath();
  if (!bin) return Promise.reject(new Error('jmc-vst3-host no esta compilado.'));
  const busMask = (Number(outputBusMask) >>> 0) || 1;
  const effStartupTimeout = Math.max(2000, Math.min(30000, Number(startupTimeoutMs) || 15000));
  const effBlockTimeout = Math.max(250, Math.min(15000, Number(timeoutMs) || 2000));
  const args = [
    'stream', '--plugin', pluginPath, '--class', String(classIndex),
    '--sr', String(sampleRate), '--block', String(block),
    '--mode', 'realtime', '--timeout-ms', String(effBlockTimeout), '--output-bus-mask', String(busMask),
    '--tempo', String(tempo), '--sig-num', String(sigNum), '--sig-den', String(sigDen),
    '--playing', playing ? '1' : '0',
  ];
  if (params && Object.keys(params).length) args.push('--params', Object.entries(params).map(([k, v]) => `${k}=${v}`).join(','));
  let stateDir = null;
  const clearState = () => { if (stateDir) { try { fs.rmSync(stateDir, {recursive:true,force:true}); } catch {} stateDir = null; } };
  if (stateBase64 != null && stateBase64 !== '') {
    if (typeof stateBase64 !== 'string' || stateBase64.length > 16 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(stateBase64) || stateBase64.length % 4 !== 0) return Promise.reject(new Error('Invalid or oversized VST state'));
    try {
      stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-live-state-'));
      const stateFile = path.join(stateDir, 'plugin.state');
      fs.writeFileSync(stateFile, Buffer.from(stateBase64, 'base64'), {mode:0o600,flag:'wx'});
      args.push('--state-in', stateFile);
    } catch (error) { clearState(); return Promise.reject(error); }
  }
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, JMC_DESKTOP_TOKEN: '' } }); }
    catch (error) { clearState(); reject(error); return; }
    let buf = Buffer.alloc(0);
    let stderrTail = '';
    let ready = null;
    let settledReady = false;
    let faulted = null;
    let pending = null;
    let closed = false, closing = false;
    let resolveClosed;
    const closedPromise = new Promise(resolve => { resolveClosed = resolve; });

    // Drain stderr continuously into a bounded 8 KiB ring so pipe buffers never deadlock the plugin process (S07)
    child.stderr.on('data', (chunk) => {
      stderrTail += chunk.toString('utf8');
      if (stderrTail.length > 8192) stderrTail = stderrTail.slice(stderrTail.length - 8192);
    });

    const startupGuard = setTimeout(() => {
      if (!settledReady) {
        settledReady = true;
        clearState();
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(Object.assign(new Error(`plugin_startup_timeout (${effStartupTimeout} ms)`), {
          stage: 'startup',
          startupTimeoutMs: effStartupTimeout,
          stderrTail: stderrTail.trim(),
        }));
      }
    }, effStartupTimeout);
    startupGuard.unref?.();

    const finishReady = (ok, errOrApi) => {
      if (settledReady) return;
      settledReady = true;
      clearTimeout(startupGuard);
      clearState();
      if (ok) resolve(errOrApi);
      else reject(errOrApi);
    };

    const fault = (info) => {
      const enriched = { ...info, stderrTail: stderrTail.trim() || undefined };
      if (!faulted) faulted = enriched;
      if (pending) {
        const p = pending;
        pending = null;
        p.reject(Object.assign(new Error(enriched.error || 'plugin_fault'), { info: enriched }));
      }
    };

    const pump = () => {
      if (!ready) {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString('utf8');
        buf = buf.subarray(nl + 1);
        try { ready = JSON.parse(line); } catch { ready = { ok: false, error: 'bad_ready', raw: line.slice(0, 200) }; }
        if (!ready.ok) {
          finishReady(false, Object.assign(new Error(ready.error || 'stream_failed'), { stage: 'ready', stderrTail: stderrTail.trim() }));
          try { child.kill(); } catch { /* ignore */ }
          return;
        }
        finishReady(true, api);
      }
      while (pending) {
        if (buf.length < 8) return;
        const frames = buf.readUInt32LE(0);
        // S07: Clean binary error sentinel (0xFFFFFFFF | u32 errByteLen | utf8 JSON error)
        if (frames === 0xffffffff) {
          const errLen = buf.readUInt32LE(4);
          if (errLen > 65536) {
            buf = Buffer.alloc(0);
            fault({ error: 'corrupt_error_sentinel', isolated: true });
            return;
          }
          if (buf.length < 8 + errLen) return;
          const payloadStr = buf.subarray(8, 8 + errLen).toString('utf8');
          buf = buf.subarray(8 + errLen);
          let parsed = null;
          try { parsed = JSON.parse(payloadStr); } catch { /* raw text */ }
          fault({ error: parsed?.error || payloadStr || 'stream_error_sentinel', isolated: true });
          return;
        }
        if (frames === 0 || frames > 65536 || frames !== pending.frames) {
          buf = Buffer.alloc(0);
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          fault({ error: `corrupt_stream_frames(${frames})`, isolated: true });
          return;
        }
        const need = 8 + frames * 8;
        if (buf.length < need) return;
        const latency = buf.readUInt32LE(4);
        const L = new Float32Array(frames);
        const R = new Float32Array(frames);
        for (let i = 0; i < frames; i++) L[i] = buf.readFloatLE(8 + i * 4);
        for (let i = 0; i < frames; i++) R[i] = buf.readFloatLE(8 + frames * 4 + i * 4);
        buf = buf.subarray(need);
        const p = pending;
        pending = null;
        p.resolve({ L, R, latency });
      }
    };

    child.stdout.on('data', (d) => { buf = Buffer.concat([buf, d]); pump(); });
    child.stdin.on('error', e => { if (!closing) fault({error:'stdin_failed',message:e.message}); });
    child.on('error', (e) => {
      finishReady(false, e);
      fault({ error: 'spawn_failed', message: e.message });
    });
    child.on('close', (code, signal) => {
      closed = true;
      clearState(); resolveClosed();
      const tail = parseLastJson(buf.toString('latin1'));
      const reason = tail?.error || (signal || code ? 'plugin_crashed' : 'closed');
      if (!settledReady) {
        finishReady(false, Object.assign(new Error(reason === 'closed' ? 'stream_closed_before_ready' : reason), {
          code,
          signal,
          stderrTail: stderrTail.trim(),
        }));
      }
      fault({ error: reason, code, signal, isolated: true });
    });

    const api = {
      get latencySamples() { return ready?.latencySamples ?? 0; },
      get activeOutputBusMask() { return Number(ready?.activeOutputBusMask ?? 1) >>> 0; },
      get maxBlock() { return ready?.maxBlock ?? block; },
      get instrument() { return !!ready?.instrument; },
      get outputBusCount() { return Number(ready?.outputBusCount ?? 1); },
      get faulted() { return faulted; },
      get stderrTail() { return stderrTail.trim(); },
      setOutputBusMask(mask = 1) {
        const selected = (Number(mask) >>> 0) || 1;
        if (faulted || closed || closing || (selected & ~api.activeOutputBusMask) !== 0) return false;
        const ctrlBuf = Buffer.allocUnsafe(12);
        ctrlBuf.writeUInt32LE(0xfffffffd, 0);
        ctrlBuf.writeUInt32LE((Number(mask) >>> 0) || 1, 4);
        ctrlBuf.writeUInt32LE(0, 8);
        try {
          child.stdin.write(ctrlBuf);
          return true;
        } catch {
          return false;
        }
      },
      setTransport({ playing: isPlaying = true, tempo: bpm = 120, sigNum: num = 4, sigDen: den = 4 } = {}) {
        if (faulted || closed) return false;
        const ctrlBuf = Buffer.allocUnsafe(20);
        ctrlBuf.writeUInt32LE(0xfffffffe, 0);
        ctrlBuf.writeUInt32LE(isPlaying ? 1 : 0, 4);
        ctrlBuf.writeUInt32LE((((num & 0xffff) << 16) | (den & 0xffff)) >>> 0, 8);
        ctrlBuf.writeDoubleLE(Number(bpm) || 120, 12);
        try {
          child.stdin.write(ctrlBuf);
          return true;
        } catch {
          return false;
        }
      },
      process(L, R, { events = [], params: pr = {} } = {}) {
        if (closed || closing) return Promise.reject(new Error('stream_closed'));
        if (faulted) return Promise.reject(Object.assign(new Error(faulted.error), { info: faulted }));
        if (pending) return Promise.reject(new Error('block_in_flight'));
        const frames = L.length;
        const pEntries = Object.entries(pr);
        if (!(L instanceof Float32Array) || !(R instanceof Float32Array) || R.length !== frames || frames < 1 || frames > 65536 || events.length > 4096 || pEntries.length > 4096) return Promise.reject(new Error('invalid_stream_block'));
        if (events.some(e => !Number.isInteger(e.offset) || e.offset < 0 || e.offset >= frames) || pEntries.some(([id,v]) => !Number.isInteger(Number(id)) || Number(id)<0 || Number(id)>0xffffffff || !Number.isFinite(Number(v)))) return Promise.reject(new Error('invalid_stream_events_or_params'));
        const head = Buffer.alloc(12 + events.length * 16 + pEntries.length * 12);
        head.writeUInt32LE(frames, 0); head.writeUInt32LE(events.length, 4); head.writeUInt32LE(pEntries.length, 8);
        let o = 12;
        for (const e of events) {
          head.writeUInt32LE(e.offset >>> 0, o);
          head.writeUInt32LE(e.kind != null ? (e.kind >>> 0) : (e.on ? 1 : 0), o + 4);
          head.writeInt32LE(e.pitch | 0, o + 8);
          head.writeFloatLE(e.velocity ?? 0.8, o + 12);
          o += 16;
        }
        for (const [id, v] of pEntries) { head.writeUInt32LE(Number(id) >>> 0, o); head.writeDoubleLE(Number(v), o + 4); o += 12; }
        const audio = Buffer.allocUnsafe(frames * 8);
        for (let i = 0; i < frames; i++) audio.writeFloatLE(L[i], i * 4);
        for (let i = 0; i < frames; i++) audio.writeFloatLE(R[i], frames * 4 + i * 4);
        return new Promise((resolve2, reject2) => {
          pending = { resolve: resolve2, reject: reject2, frames };
          const guard = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
            fault({ error: 'plugin_timeout', hardKill: true });
          }, effBlockTimeout + 500);
          guard.unref?.();
          const clear = () => clearTimeout(guard);
          pending.resolve = (v) => { clear(); resolve2(v); };
          pending.reject = (e) => { clear(); reject2(e); };
          child.stdin.write(Buffer.concat([head, audio]), (e) => { if (e) fault({ error: 'write_failed', message: e.message }); });
        });
      },
      close() {
        if (!closed && !closing) {
          closing = true;
          try {
            const bye = Buffer.alloc(12);
            bye.writeUInt32LE(0xffffffff, 0);
            child.stdin.write(bye);
            child.stdin.end();
          } catch { /* already closed */ }
          setTimeout(() => { if (!closed) try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 500).unref();
        }
        return closedPromise;
      },
    };
  });
}

export function hostVersion() {
  const bin = hostBinaryPath();
  if (!bin) return null;
  const r = spawnSync(bin, ['version'], { encoding: 'utf8', timeout: 5000 });
  return parseLastJson(r.stdout || '');
}
