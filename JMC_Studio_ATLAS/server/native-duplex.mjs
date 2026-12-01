/**
 * Experimental JMD2 duplex transport. The native callback is the clock.
 * This is an isolated engineering module, NOT enabled in production audio routing yet.
 * No direct monitoring, no separate hardware capture client. Consumers must own the device exclusively.
 */
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { signalEnginePath } from './signal-core.mjs';

export const DUPLEX_MAGIC = 0x32444d4a;
export const DUPLEX_HEADER = 24;
const MAX_FRAMES = 32768;
const MAX_INPUTS = 64;
const MAX_PACKET = DUPLEX_HEADER + MAX_FRAMES * MAX_INPUTS * 4;

export function encodeDuplexBlock(sequence, frames, channels, samples) {
  if (!Number.isSafeInteger(sequence) || sequence < 0 ||
      !Number.isInteger(frames) || frames < 1 || frames > MAX_FRAMES ||
      !Number.isInteger(channels) || channels < 1 || channels > MAX_INPUTS ||
      !(samples instanceof Float32Array) || samples.length !== frames * channels) {
    throw new Error('Invalid duplex PCM block');
  }
  const packet = Buffer.allocUnsafe(DUPLEX_HEADER + samples.length * 4);
  packet.writeUInt32LE(DUPLEX_MAGIC, 0);
  packet.writeUInt32LE(frames, 4);
  packet.writeUInt32LE(channels, 8);
  packet.writeUInt32LE(0, 12);
  packet.writeBigUInt64LE(BigInt(sequence), 16);
  for (let i = 0; i < samples.length; i++) packet.writeFloatLE(Number.isFinite(samples[i]) ? samples[i] : 0, DUPLEX_HEADER + i * 4);
  return packet;
}

// Bounded incremental packet parser; reject malformed headers instead of guessing framing.
export function createDuplexParser(onBlock) {
  let pending = Buffer.alloc(0);
  let previous = -1;
  return {
    push(chunk) {
      // Node streams generally deliver <=64 KiB. A packet can be larger for multichannel capture.
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let offset = 0;
      while (pending.length - offset >= DUPLEX_HEADER) {
        const frames = pending.readUInt32LE(offset + 4), channels = pending.readUInt32LE(offset + 8);
        const seq = pending.readBigUInt64LE(offset + 16);
        if (pending.readUInt32LE(offset) !== DUPLEX_MAGIC || pending.readUInt32LE(offset + 12) !== 0 ||
            !frames || frames > MAX_FRAMES || !channels || channels > MAX_INPUTS || seq > BigInt(Number.MAX_SAFE_INTEGER) || Number(seq) <= previous) {
          throw new Error('Invalid or out-of-order native duplex packet');
        }
        const bytes = DUPLEX_HEADER + frames * channels * 4;
        if (pending.length - offset < bytes) break;
        const sequence = Number(seq);
        const samples = new Float32Array(frames * channels);
        for (let i = 0; i < samples.length; i++) samples[i] = pending.readFloatLE(offset + DUPLEX_HEADER + i * 4);
        onBlock({ sequence, frames, channels, samples, gap: previous < 0 ? sequence : sequence - previous - 1 });
        previous = sequence;
        offset += bytes;
      }
      if (offset) pending = pending.subarray(offset);
      if (pending.length > MAX_PACKET) throw new Error('Native duplex packet exceeds limit');
    },
    finish() { if (pending.length) throw new Error('Truncated native duplex packet'); },
  };
}

export function openNativeDuplex({ backend = 'asio', device, sampleRate = 48000, blockFrames = 256, inputChannels = 0, outputFirst = 0, startupTimeoutMs = 15000 } = {}) {
  if (!['asio', 'synthetic'].includes(backend) || ![44100, 48000, 88200, 96000, 192000].includes(sampleRate) ||
      !Number.isInteger(blockFrames) || blockFrames < 16 || blockFrames > MAX_FRAMES ||
      !Number.isInteger(inputChannels) || inputChannels < 0 || inputChannels > MAX_INPUTS ||
      !Number.isInteger(outputFirst) || outputFirst < 0 || outputFirst > 254) throw new Error('Invalid native duplex profile');
  const bin = signalEnginePath();
  if (!bin) throw new Error('Native SIGNAL engine unavailable');
  const args = ['duplex-stream', '--backend', backend, '--rate', String(sampleRate), '--block', String(blockFrames), '--output-first', String(outputFirst)];
  if (device) args.push('--device', String(device));
  if (inputChannels) args.push('--device-channels', String(inputChannels));
  const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, JMC_DESKTOP_TOKEN: '' } });
  const events = new EventEmitter();
  let active = true, closing = false, info = null, final = null, lastError = '', lastSubmitted = -1, lastCapture = -1;
  let readyResolve, readyReject, doneResolve;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const done = new Promise(resolve => { doneResolve = resolve; });
  // Suppress unhandled rejection for callers who only await done; explicit await ready still rejects.
  void ready.catch(() => {});
  let closeTimer;
  function fail(message) {
    lastError = message;
    if (!info) readyReject(new Error(message));
    active = false;
    try { child.kill(); } catch {}
  }
  const startupTimer = setTimeout(() => fail('Native duplex startup timed out'), startupTimeoutMs);
  const parser = createDuplexParser(block => {
    lastCapture = block.sequence;
    // stderr and stdout have independent scheduling; discard initial capture until format is confirmed.
    if (!active || closing || !info) return;
    if (block.frames !== info.blockFrames || block.channels !== info.inputChannels) {
      fail('Native duplex format changed unexpectedly'); return;
    }
    events.emit('capture', block);
  });
  child.stdout.on('data', chunk => {
    try { parser.push(chunk); } catch (e) { fail(e.message); }
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderr += chunk;
    if (stderr.length > 65536) { fail('Native duplex status overflow'); return; }
    let newline;
    while ((newline = stderr.indexOf('\n')) !== -1) {
      const line = stderr.slice(0, newline); stderr = stderr.slice(newline + 1);
      let status;
      try { status = JSON.parse(line); } catch { continue; }
      if (status.event === 'ready') {
        if (info || !status.ok || status.physical !== (backend !== 'synthetic') ||
            !Number.isInteger(status.sampleRate) || status.sampleRate < 8000 || status.sampleRate > 384000 ||
            !Number.isInteger(status.blockFrames) || status.blockFrames < 1 || status.blockFrames > MAX_FRAMES ||
            !Number.isInteger(status.inputChannels) || status.inputChannels < 1 || status.inputChannels > MAX_INPUTS ||
            status.outputChannels !== 2 || status.outputFirst !== outputFirst) {
          fail('Invalid negotiated native duplex format'); continue;
        }
        info = Object.freeze(status); clearTimeout(startupTimer); readyResolve(info);
      } else if (status.event === 'done') final = status;
      else if (status.event === 'error') { lastError = status.error || 'Native duplex error'; if (!info) readyReject(new Error(lastError)); }
    }
  });
  child.stdin.on('error', e => { if (!closing) fail(e.message); });
  child.on('error', e => { lastError = e.message; readyReject(e); });
  child.on('close', (code, signal) => {
    clearTimeout(startupTimer); clearTimeout(closeTimer); active = false;
    try { parser.finish(); } catch (e) { lastError ||= e.message; }
    if (!info) readyReject(new Error(lastError || 'Native duplex closed before ready'));
    const result = { ...final, ok: Boolean(final?.ok && code === 0 && !lastError), exitCode: code, signal, error: lastError || undefined };
    doneResolve(result); events.emit('done', result);
  });
  return {
    events, ready, done,
    get profile() { return info; },
    // Do not queue into an unbounded Node stream. Each render targets a future native callback sequence.
    submit(sequence, samples) {
      if (!active || closing || !info || !Number.isSafeInteger(sequence) || sequence <= lastSubmitted ||
          sequence <= lastCapture || sequence - lastCapture > 8 || !child.stdin.writable || child.stdin.writableNeedDrain) return false;
      const packet = encodeDuplexBlock(sequence, info.blockFrames, info.outputChannels, samples);
      try { child.stdin.write(packet); lastSubmitted = sequence; return true; } catch (e) { fail(e.message); return false; }
    },
    close() {
      if (!closing && active) {
        closing = true;
        try { child.stdin.end(); } catch { child.kill(); }
        closeTimer = setTimeout(() => { lastError ||= 'Native duplex stop timeout'; child.kill(); }, 3000);
      }
      return done;
    },
  };
}
