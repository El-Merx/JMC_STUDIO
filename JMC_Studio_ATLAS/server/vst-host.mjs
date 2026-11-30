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
export function openPluginStream({ pluginPath, classIndex = 0, sampleRate = 48000, block = 512, params, timeoutMs = 2000 }) {
  const bin = hostBinaryPath();
  if (!bin) return Promise.reject(new Error('jmc-vst3-host no esta compilado.'));
  const args = ['stream', '--plugin', pluginPath, '--class', String(classIndex), '--sr', String(sampleRate),
    '--block', String(block), '--mode', 'realtime', '--timeout-ms', String(timeoutMs)];
  if (params && Object.keys(params).length) args.push('--params', Object.entries(params).map(([k, v]) => `${k}=${v}`).join(','));
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, JMC_DESKTOP_TOKEN: '' } });
    let buf = Buffer.alloc(0);
    let ready = null;
    let faulted = null;
    let pending = null;
    let closed = false;

    const fault = (info) => {
      if (!faulted) faulted = info;
      if (pending) { pending.reject(Object.assign(new Error(info.error), { info })); pending = null; }
    };
    const pump = () => {
      if (!ready) {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString('utf8');
        buf = buf.subarray(nl + 1);
        try { ready = JSON.parse(line); } catch { ready = { ok: false, error: 'bad_ready' }; }
        if (!ready.ok) { reject(new Error(ready.error || 'stream_failed')); child.kill(); return; }
        resolve(api);
      }
      while (pending) {
        if (buf.length < 8) return;
        const frames = buf.readUInt32LE(0);
        const need = 8 + frames * 8;
        if (buf.length < need) return;
        const latency = buf.readUInt32LE(4);
        const L = new Float32Array(frames);
        const R = new Float32Array(frames);
        for (let i = 0; i < frames; i++) L[i] = buf.readFloatLE(8 + i * 4);
        for (let i = 0; i < frames; i++) R[i] = buf.readFloatLE(8 + frames * 4 + i * 4);
        buf = buf.subarray(need);
        const p = pending; pending = null;
        p.resolve({ L, R, latency });
      }
    };
    child.stdout.on('data', (d) => { buf = Buffer.concat([buf, d]); pump(); });
    child.on('error', (e) => { if (!ready) reject(e); fault({ error: 'spawn_failed', message: e.message }); });
    child.on('close', (code, signal) => {
      closed = true;
      if (!ready) reject(new Error('stream_closed_before_ready'));
      // The host prints one JSON error line before exiting on crash/timeout; frames never start a JSON line.
      const tail = parseLastJson(buf.toString('latin1'));
      fault({ error: tail?.error || (signal || code ? 'plugin_crashed' : 'closed'), code, signal, isolated: true });
    });

    const api = {
      get latencySamples() { return ready?.latencySamples ?? 0; },
      get instrument() { return !!ready?.instrument; },
      get faulted() { return faulted; },
      process(L, R, { events = [], params: pr = {} } = {}) {
        if (faulted) return Promise.reject(Object.assign(new Error(faulted.error), { info: faulted }));
        if (pending) return Promise.reject(new Error('block_in_flight'));
        const frames = L.length;
        const pEntries = Object.entries(pr);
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
        const audio = Buffer.alloc(frames * 8);
        for (let i = 0; i < frames; i++) audio.writeFloatLE(L[i], i * 4);
        for (let i = 0; i < frames; i++) audio.writeFloatLE(R[i], frames * 4 + i * 4);
        return new Promise((resolve2, reject2) => {
          pending = { resolve: resolve2, reject: reject2 };
          const guard = setTimeout(() => { child.kill('SIGKILL'); fault({ error: 'plugin_timeout', hardKill: true }); }, timeoutMs + 500);
          const clear = () => clearTimeout(guard);
          pending.resolve = (v) => { clear(); resolve2(v); };
          pending.reject = (e) => { clear(); reject2(e); };
          child.stdin.write(Buffer.concat([head, audio]), (e) => { if (e) fault({ error: 'write_failed', message: e.message }); });
        });
      },
      close() {
        if (!closed) { try { child.stdin.end(); } catch { /* already closed */ } setTimeout(() => { if (!closed) child.kill('SIGKILL'); }, 500).unref(); }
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
