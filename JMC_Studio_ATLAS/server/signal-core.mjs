// JMC SIGNAL CORE bridge: Node <-> jmc-signal-engine (C++17; WASAPI shared/exclusive, ASIO, WinMM MIDI, Media Foundation cameras).
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nativeDir = path.resolve(here, '..', 'native');

export function signalEnginePath() {
  if (process.env.JMC_SIGNAL_ENGINE && fs.existsSync(process.env.JMC_SIGNAL_ENGINE)) return process.env.JMC_SIGNAL_ENGINE;
  const p = path.join(nativeDir, 'bin', process.platform === 'win32' ? 'jmc-signal-engine.exe' : 'jmc-signal-engine');
  return fs.existsSync(p) ? p : null;
}

const cleanEnv = () => ({ ...process.env, JMC_DESKTOP_TOKEN: '' });

function lastJson(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch { /* next */ } }
  return null;
}

export function runEngine(args, { timeoutMs = 20000 } = {}) {
  const bin = signalEnginePath();
  if (!bin) return Promise.resolve({ ok: false, error: 'engine_unavailable', message: 'jmc-signal-engine no esta compilado.' });
  return new Promise((resolve) => {
    const c = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: cleanEnv() });
    let out = ''; let err = ''; let done = false;
    const t = setTimeout(() => { c.kill('SIGKILL'); fin({ ok: false, error: 'engine_timeout' }); }, timeoutMs);
    const fin = (r) => { if (!done) { done = true; clearTimeout(t); resolve(r); } };
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('error', (e) => fin({ ok: false, error: 'spawn_failed', message: e.message }));
    c.on('close', (code, signal) => fin(lastJson(out) ?? { ok: false, error: signal ? 'engine_crashed' : 'engine_failed', exitCode: code, stderr: err.slice(-1500) }));
  });
}

export const signalDevices = () => runEngine(['devices']);
export const signalVersion = () => runEngine(['version']);

/**
 * Start a multichannel recording. Returns an EventEmitter-like handle:
 *   .on('progress', fn) .stop() -> Promise<final result> .done -> Promise<final result>
 * `arm` is an array of zero-based device channels; one mono WAV is written per armed channel (float32 or pcm24).
 */
export function startRecording({
  backend = 'synthetic', device, arm, outDir, prefix = 'take', sampleRate = 48000, deviceChannels, block = 256,
  format = 'float32', durationSec, ringSec = 2, realtime = false, stallMs, stallAtSec, progress = true,
}) {
  const bin = signalEnginePath();
  if (!bin) throw new Error('jmc-signal-engine no esta compilado.');
  const args = ['record', '--backend', backend, '--out-dir', outDir, '--prefix', prefix, '--rate', String(sampleRate),
    '--block', String(block), '--format', format, '--ring-sec', String(ringSec), '--progress', progress ? '1' : '0'];
  if (device) args.push('--device', device);
  if (arm?.length) args.push('--arm', arm.join(','));
  if (deviceChannels) args.push('--device-channels', String(deviceChannels));
  if (durationSec) args.push('--duration', String(durationSec));
  if (realtime) args.push('--realtime', '1');
  if (stallMs) args.push('--stall-ms', String(stallMs), '--stall-at-sec', String(stallAtSec ?? 0.2));
  const ev = new EventEmitter();
  const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: cleanEnv() });
  let buf = ''; let errTxt = ''; let final = null;
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try {
        const j = JSON.parse(line);
        if (j.event === 'progress') ev.emit('progress', j);
        else if (j.event === 'started') ev.emit('started', j);
        else final = j;
      } catch { /* ignore noise */ }
    }
  });
  child.stderr.on('data', (d) => { errTxt += d; });
  ev.done = new Promise((resolve) => {
    child.on('error', (e) => resolve({ ok: false, error: 'spawn_failed', message: e.message }));
    child.on('close', (code, signal) => resolve(final ?? { ok: false, error: signal ? 'engine_crashed' : 'engine_failed', exitCode: code, stderr: errTxt.slice(-1500) }));
  });
  ev.stop = () => { try { child.stdin.write('stop\n'); } catch { /* already closed */ } return ev.done; };
  ev.kill = () => child.kill('SIGKILL');
  return ev;
}

export const recordFor = (opts) => startRecording(opts).done;

/** Minimal PCM reader for mono WAV produced by the engine (float32 or pcm24). */
export function readMonoWav(file) {
  const b = fs.readFileSync(file);
  const fmt = b.readUInt16LE(20); const bits = b.readUInt16LE(34); const sr = b.readUInt32LE(24);
  const dataBytes = b.readUInt32LE(40); const bps = bits / 8; const n = dataBytes / bps;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = 44 + i * bps;
    out[i] = fmt === 3 ? b.readFloatLE(o) : ((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) << 8 >> 8) / 8388607;
  }
  return { sampleRate: sr, samples: out, bits, format: fmt };
}
