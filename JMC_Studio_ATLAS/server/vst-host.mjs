// JMC SIGNAL HOST bridge: Node <-> out-of-process jmc-vst3-host (C++17, MIT Steinberg interfaces).
// A plugin crash/hang can never take down the Electron/Node process: every call is a child process with a hard timeout.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {lowerRenderPriority} from './render-priority.mjs';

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
    roots.push('C:\\Program Files\\VSTPlugins');
    roots.push('C:\\Program Files\\Steinberg\\VSTPlugins');
    roots.push('C:\\Program Files\\Common Files\\CLAP');
  } else {
    roots.push('/usr/lib/vst3', path.join(os.homedir(), '.vst3'));
  }
  const seen = new Set();
  const out = [];
  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    let canon = path.resolve(r);
    try { canon = fs.realpathSync(canon); } catch { /* ignore */ }
    const key = process.platform === 'win32' ? canon.toLowerCase() : canon;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

function parseLastJson(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch { /* try previous */ }
  }
  return null;
}

/** Run one host command to completion with a hard wall-clock limit. Never throws for plugin faults. */
export function runHost(args, { timeoutMs = 60000, env, signal, background = false } = {}) {
  if(signal?.aborted)return Promise.resolve({ok:false,error:'render_cancelled',isolated:true});
  const bin = hostBinaryPath();
  if (!bin) return Promise.resolve({ ok: false, error: 'host_unavailable', message: 'jmc-vst3-host no esta compilado.' });
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ...env, JMC_DESKTOP_TOKEN: '' },
    });
    if(background)lowerRenderPriority(child);
    let out = '';
    let err = '';
    let done = false, termination = null, spawnError = null;
    const terminate = reason => {
      if(termination)return;
      termination=reason;
      child.kill('SIGKILL');
    };
    const abort=()=>terminate('render_cancelled');
    const finish = (res) => { if (!done) { done = true; clearTimeout(timer); signal?.removeEventListener('abort',abort); resolve(res); } };
    // Await the child close event, including on cancellation, before deleting its WAV/state files.
    const timer = setTimeout(() => terminate('plugin_timeout'), timeoutMs);
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)abort();
    child.stdout.on('data', (d) => { out = (out+d).slice(-4*1024*1024); });
    child.stderr.on('data', (d) => { err = (err+d).slice(-16000); });
    child.on('error', (e) => {spawnError=e;});
    child.on('close', (code, exitSignal) => {
      if(termination)return finish({ok:false,error:termination,isolated:true,hardKill:true});
      if(spawnError)return finish({ok:false,error:'spawn_failed',message:spawnError.message});
      const json = parseLastJson(out);
      if (json) return finish({ ...json, exitCode: code });
      finish({
        ok: false,
        error: exitSignal ? 'plugin_crashed' : 'host_failed',
        signal: exitSignal,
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
  midiNotes, midiControls, outputBusMask, params, stateIn, stateOut, compensate = true, tailSec, format = 'float32', timeoutMs = 120000, realtime = false, signal,tempo=120,sigNum=4,sigDen=4,projectStartSec=0,
}) {
  const args = ['render', '--plugin', pluginPath, '--class', String(classIndex), '--out', outputWav,
    '--sr', String(sampleRate), '--block', String(block), '--format', format, '--timeout-ms', String(Math.max(1000, timeoutMs - 2000))];
  if (realtime) args.push('--mode', 'realtime');
  args.push('--tempo',String(tempo),'--sig-num',String(sigNum),'--sig-den',String(sigDen),'--project-start-sec',String(projectStartSec));
  if (outputBusMask != null) args.push('--output-bus-mask', String((Number(outputBusMask) >>> 0) || 1));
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
  if (midiNotes?.length || midiControls?.length) {
    tmpMidi = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-midi-')), 'notes.json');
    fs.writeFileSync(tmpMidi, JSON.stringify({ notes: midiNotes, controls: midiControls }));
    args.push('--midi', tmpMidi);
  }
  try {
    return await runHost(args, { timeoutMs, signal, background:true });
  } finally {
    if (tmpMidi) fs.rmSync(path.dirname(tmpMidi), { recursive: true, force: true });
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
  stateBase64 = null,
  timeoutMs = 2000,
  startupTimeoutMs = 45000,
  tempo = 120,
  sigNum = 4,
  sigDen = 4,
  playing = true,
}) {
  const bin = hostBinaryPath();
  if (!bin) return Promise.reject(new Error('jmc-vst3-host no esta compilado.'));
  const effStartupTimeout = Math.max(2000, Math.min(60000, Number(startupTimeoutMs) || 45000));
  const effBlockTimeout = Math.max(250, Math.min(15000, Number(timeoutMs) || 2000));
  const args = [
    'stream', '--plugin', pluginPath, '--class', String(classIndex),
    '--sr', String(sampleRate), '--block', String(block),
    '--mode', 'realtime', '--timeout-ms', String(effBlockTimeout),
    '--tempo', String(tempo), '--sig-num', String(sigNum), '--sig-den', String(sigDen),
    '--playing', playing ? '1' : '0',
  ];
  if (params && Object.keys(params).length) args.push('--params', Object.entries(params).map(([k, v]) => `${k}=${v}`).join(','));
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, JMC_DESKTOP_TOKEN: '' } });
    let buf = Buffer.alloc(0);
    let stderrTail = '';
    let ready = null;
    let settledReady = false;
    let faulted = null;
    let pending = null;
    let closed = false;

    // Drain stderr continuously into a bounded 8 KiB ring so pipe buffers never deadlock the plugin process (S07)
    child.stderr.on('data', (chunk) => {
      stderrTail += chunk.toString('utf8');
      if (stderrTail.length > 8192) stderrTail = stderrTail.slice(stderrTail.length - 8192);
    });

    const startupGuard = setTimeout(() => {
      if (!settledReady) {
        settledReady = true;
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
      if (ok) resolve(errOrApi);
      else reject(errOrApi);
    };

    const stateAckQueue = [];
    let stateAccepted = false;
    let stateError = null;

    const fault = (info) => {
      const enriched = { ...info, stderrTail: stderrTail.trim() || undefined };
      if (!faulted) faulted = enriched;
      while (stateAckQueue.length > 0) {
        const s = stateAckQueue.shift();
        clearTimeout(s.timer);
        s.resolve({ ok: false, accepted: false, error: enriched.error || 'plugin_fault' });
      }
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
        if (typeof stateBase64 === 'string' && stateBase64.trim()) {
          void api.setStateBase64(stateBase64).then((res) => {
            if (!res.ok) {
              stateAccepted = false;
              stateError = res.error || 'setState_rejected';
            }
            finishReady(true, api);
          });
          return;
        }
        finishReady(true, api);
      }
      while (buf.length >= 8) {
        const frames = buf.readUInt32LE(0);
        // Binary state ACK sentinel (0xFFFFFFFC | u32 ok(0/1) | u32 errLen | utf8 err)
        if (frames === 0xfffffffc) {
          if (buf.length < 12) return;
          const okFlag = buf.readUInt32LE(4) === 1;
          const errLen = buf.readUInt32LE(8);
          if (errLen > 65536) {
            buf = Buffer.alloc(0);
            fault({ error: 'corrupt_state_ack', isolated: true });
            return;
          }
          if (buf.length < 12 + errLen) return;
          const errMsg = errLen > 0 ? buf.subarray(12, 12 + errLen).toString('utf8') : null;
          buf = buf.subarray(12 + errLen);
          stateAccepted = okFlag;
          stateError = okFlag ? null : (errMsg || 'setState_failed');
          const waiter = stateAckQueue.shift();
          if (waiter) {
            clearTimeout(waiter.timer);
            waiter.resolve({ ok: okFlag, accepted: okFlag, error: stateError });
          }
          continue;
        }
        if (!pending) return;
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
        if (frames === 0 || frames > 65536) {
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

    child.stdout.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      pump();
    });
    child.on('error', (e) => {
      finishReady(false, e);
      fault({ error: 'spawn_failed', message: e.message });
    });
    child.on('close', (code, signal) => {
      closed = true;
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
      get maxBlock() { return ready?.maxBlock ?? block; },
      get instrument() { return !!ready?.instrument; },
      get outputBusCount() { return Number(ready?.outputBusCount ?? 1); },
      get faulted() { return faulted; },
      get stderrTail() { return stderrTail.trim(); },
      get stateAccepted() { return stateAccepted; },
      get stateError() { return stateError; },
      setOutputBusMask(mask = 1) {
        if (faulted || closed) return false;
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
      setStateBase64(stateB64, ackTimeoutMs = 15000) {
        if (faulted || closed || typeof stateB64 !== 'string' || !stateB64.trim()) {
          stateAccepted = false;
          stateError = 'invalid_or_closed_stream';
          return Promise.resolve({ ok: false, accepted: false, error: stateError });
        }
        const raw = Buffer.from(stateB64, 'base64');
        if (raw.length === 0 || raw.length > 64 * 1024 * 1024) {
          stateAccepted = false;
          stateError = 'invalid_state_length';
          return Promise.resolve({ ok: false, accepted: false, error: stateError });
        }
        const hdr = Buffer.allocUnsafe(12);
        hdr.writeUInt32LE(0xfffffffc, 0);
        hdr.writeUInt32LE(raw.length >>> 0, 4);
        hdr.writeUInt32LE(0, 8);
        return new Promise((resolveAck) => {
          const entry = {
            resolve: resolveAck,
            timer: setTimeout(() => {
              const idx = stateAckQueue.indexOf(entry);
              if (idx >= 0) stateAckQueue.splice(idx, 1);
              stateAccepted = false;
              stateError = 'state_ack_timeout';
              resolveAck({ ok: false, accepted: false, error: 'state_ack_timeout' });
            }, ackTimeoutMs),
          };
          entry.timer.unref?.();
          stateAckQueue.push(entry);
          try {
            child.stdin.write(Buffer.concat([hdr, raw]));
          } catch (e) {
            const idx = stateAckQueue.indexOf(entry);
            if (idx >= 0) stateAckQueue.splice(idx, 1);
            clearTimeout(entry.timer);
            stateAccepted = false;
            stateError = e?.message || 'stdin_write_failed';
            resolveAck({ ok: false, accepted: false, error: stateError });
          }
        });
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
        const audio = Buffer.allocUnsafe(frames * 8);
        for (let i = 0; i < frames; i++) audio.writeFloatLE(L[i], i * 4);
        for (let i = 0; i < frames; i++) audio.writeFloatLE(R[i], frames * 4 + i * 4);
        return new Promise((resolve2, reject2) => {
          pending = { resolve: resolve2, reject: reject2 };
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
        if (!closed) {
          try {
            const bye = Buffer.alloc(12);
            bye.writeUInt32LE(0xffffffff, 0);
            child.stdin.write(bye);
            child.stdin.end();
          } catch { /* already closed */ }
          setTimeout(() => { if (!closed) try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 500).unref();
        }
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
