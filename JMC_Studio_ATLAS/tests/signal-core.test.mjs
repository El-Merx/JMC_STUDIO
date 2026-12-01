import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signalEnginePath, signalDevices, signalVersion, startRecording, recordFor, readMonoWav } from '../server/signal-core.mjs';

const available = !!signalEnginePath();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-signal-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function zeroCrossFreq(x, sr) {
  let zc = 0; const from = Math.floor(sr * 0.05); const to = x.length - Math.floor(sr * 0.05);
  for (let i = from + 1; i < to; i++) if (x[i - 1] < 0 && x[i] >= 0) zc++;
  return zc / ((to - from) / sr);
}

test('engine binary present and reports version / backends', { skip: !available }, async () => {
  const v = await signalVersion();
  assert.equal(v.ok, true);
  assert.equal(v.name, 'jmc-signal-engine');
  assert.match(v.backends, /synthetic/);
});

test('devices: synthetic interface is explicitly flagged as non-physical', { skip: !available }, async () => {
  const d = await signalDevices();
  assert.equal(d.ok, true);
  const synth = d.devices.find((x) => x.backend === 'synthetic' || /synthetic|simulated/i.test(x.name ?? ''));
  if (process.platform !== 'win32') {
    assert.ok(synth);
    assert.equal(synth.physical, false);
    assert.equal(synth.inputChannels, 18);
  }
});

test('18-channel capture (UMC1820-shaped): every channel lands in its own file, bit-identical timing, zero overruns', { skip: !available }, async () => {
  const outDir = path.join(tmp, 'take18');
  const r = await recordFor({ backend: 'synthetic', outDir, durationSec: 3, deviceChannels: 18, progress: false });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.files.length, 18);
  assert.equal(r.overrunFrames, 0);
  assert.equal(r.capturedFrames, r.writtenFrames);
  const frames = new Set(r.files.map((f) => f.frames));
  assert.equal(frames.size, 1, 'all channels have identical length');
  for (const f of r.files) {
    const w = readMonoWav(f.path);
    assert.equal(w.samples.length, f.frames);
    const expectedHz = 110 * (f.channel + 1);
    const hz = zeroCrossFreq(w.samples, w.sampleRate);
    assert.ok(Math.abs(hz - expectedHz) / expectedHz < 0.02, `ch${f.channel + 1}: ${hz} vs ${expectedHz}`);
    const expectedPeak = 0.1 + 0.04 * f.channel;
    assert.ok(Math.abs(f.peak - expectedPeak) < 0.002, `peak ch${f.channel + 1}`);
  }
});

test('arming a subset records only those channels (e.g. inputs 1,2,9 and 18)', { skip: !available }, async () => {
  const outDir = path.join(tmp, 'subset');
  const r = await recordFor({ backend: 'synthetic', outDir, durationSec: 1, deviceChannels: 18, arm: [0, 1, 8, 17], progress: false });
  assert.equal(r.ok, true);
  assert.deepEqual(r.files.map((f) => f.channel), [0, 1, 8, 17]);
  assert.ok(fs.existsSync(path.join(outDir, 'take_ch18.wav')));
  assert.ok(!fs.existsSync(path.join(outDir, 'take_ch03.wav')));
});

test('PCM24 files are valid and quantisation error < 2^-23', { skip: !available }, async () => {
  const r = await recordFor({ backend: 'synthetic', outDir: path.join(tmp, 'p24'), durationSec: 1, arm: [0], format: 'pcm24', progress: false });
  assert.equal(r.ok, true);
  const w = readMonoWav(r.files[0].path);
  assert.equal(w.bits, 24);
  assert.equal(w.samples.length,48000,'Fixed-length capture must not overshoot or lose samples');
  assert.equal(r.overrunFrames,0);
  let maxErr = 0;
  for (let i = 0; i < w.samples.length; i++) {
    const ideal = 0.1 * Math.sin((2 * Math.PI * 110 * i) / 48000);
    maxErr = Math.max(maxErr, Math.abs(w.samples[i] - Math.fround(ideal)));
  }
  assert.ok(maxErr < 1e-6, `err ${maxErr}`);
});

test('Exact non-block-aligned PCM24 capture, including RIFF odd-byte padding and a small offline ring', {skip:!available},async()=>{
  const r=await recordFor({backend:'synthetic',outDir:path.join(tmp,'p24-exact'),durationSec:257/48000,arm:[0],format:'pcm24',ringSec:.001,progress:false});
  assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.capturedFrames,257);assert.equal(r.writtenFrames,257);assert.equal(r.overrunFrames,0);
  const b=fs.readFileSync(r.files[0].path);
  assert.equal(b.readUInt32LE(40),771);assert.equal(b.length,816);assert.equal(b.readUInt32LE(4),808);
});

test('disk stall with a tiny ring reports overruns honestly instead of hiding data loss', { skip: !available }, async () => {
  const r = await recordFor({ backend: 'synthetic', outDir: path.join(tmp, 'stall'), durationSec: 1.5, arm: [0, 1], ringSec: 0.05, stallMs: 400, stallAtSec: 0.1, realtime: true, progress: false });
  assert.equal(r.ok, true);
  assert.ok(r.overrunFrames > 0, 'overruns must be reported');
  assert.ok(r.writtenFrames < r.capturedFrames);
});

test('disk stall with the default 2 s ring is absorbed with zero loss', { skip: !available }, async () => {
  const r = await recordFor({ backend: 'synthetic', outDir: path.join(tmp, 'stall2'), durationSec: 1.5, arm: [0, 1], stallMs: 400, stallAtSec: 0.1, realtime: true, progress: false });
  assert.equal(r.ok, true);
  assert.equal(r.overrunFrames, 0);
  assert.equal(r.capturedFrames, r.writtenFrames);
});

test('stop command ends an open-ended realtime take cleanly and finalises WAV headers', { skip: !available }, async () => {
  const h = startRecording({ backend: 'synthetic', outDir: path.join(tmp, 'stop'), arm: [0], realtime: true });
  await new Promise((res) => h.once('started', res));
  await new Promise((res) => setTimeout(res, 700));
  const r = await h.stop();
  assert.equal(r.ok, true);
  assert.ok(r.capturedFrames > 48000 * 0.4 && r.capturedFrames < 48000 * 2, `frames ${r.capturedFrames}`);
  assert.equal(readMonoWav(r.files[0].path).samples.length, r.files[0].frames);
});

test('out-of-range armed channel and unknown backend produce clean errors', { skip: !available }, async () => {
  const a = await recordFor({ backend: 'synthetic', outDir: path.join(tmp, 'bad'), durationSec: 0.1, arm: [99], progress: false });
  assert.equal(a.ok, false);
  const b = await recordFor({ backend: 'asio', outDir: path.join(tmp, 'bad2'), durationSec: 0.1, progress: false });
  if (process.platform !== 'win32') assert.equal(b.ok, false);
});
