import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelManager, selectStemHardwarePolicy } from '../server/model-manager.mjs';
import { analyzeAudioWav, convertAudioToMidi, denoiseAudioWav } from '../server/smart-engine.mjs';
import { exportNotesToMidiBytes, midiPitchToLabel, quantizeMidiNotes, transposeMidiNotes } from '../src/utils/midiStudio.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-smart-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// Use the scratch pyvenv if available (has numpy/scipy/mido) when system python3 lacks numpy
const venvPy = '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/12bfcd20-068f-4dfc-8f59-48c702c9e6f7/scratch/pyvenv/bin/python3';
if (!process.env.JMC_PYTHON && fs.existsSync(venvPy)) {
  process.env.JMC_PYTHON = venvPy;
}

function writeMonoWav(filePath, samples, sr = 48000) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

test('ModelManager verifies SHA-256, rejects tampered models, and enforces GTX 1050 3 GB VRAM guard', () => {
  const mgr = new ModelManager(path.join(tmp, 'models'));
  const list = mgr.listModels();
  assert.ok(list.some((m) => m.builtin && m.installed));

  const fakeModel = path.join(tmp, 'htdemucs.th');
  const payload = Buffer.from('JMC-MODEL-TEST-PAYLOAD-1234567890');
  fs.writeFileSync(fakeModel, payload);
  const realHash = createHash('sha256').update(payload).digest('hex');

  // Wrong hash rejected
  assert.throws(() => mgr.installLocalModel('htdemucs-4stems', fakeModel, { expectedSha256: '0'.repeat(64) }));
  // Correct hash installed & verified
  const inst = mgr.installLocalModel('htdemucs-4stems', fakeModel, { expectedSha256: realHash });
  assert.equal(inst.ok, true);
  assert.equal(mgr.verifyModel('htdemucs-4stems').verified, true);
  mgr.removeModel('htdemucs-4stems');
  assert.equal(mgr.verifyModel('htdemucs-4stems').verified, false);

  const gtx1050 = selectStemHardwarePolicy({ vramMb: 3072, cudaAvailable: true });
  assert.equal(gtx1050.device, 'cuda');
  assert.equal(gtx1050.vramGuard, true);
  assert.equal(gtx1050.segmentSec, 7);

  const lowVram = selectStemHardwarePolicy({ vramMb: 1024, cudaAvailable: true });
  assert.equal(lowVram.device, 'cpu');
});

test('SMART ENGINE analyzes Key, Chords and Structure from real harmonic WAV', async () => {
  const sr = 22050;
  const n = sr * 3;
  const x = new Float32Array(n);
  // C major triad (C4=261.63, E4=329.63, G4=392.00)
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    x[i] = 0.25 * Math.sin(2 * Math.PI * 261.63 * t) + 0.22 * Math.sin(2 * Math.PI * 329.63 * t) + 0.22 * Math.sin(2 * Math.PI * 392.0 * t);
  }
  const wav = path.join(tmp, 'cmaj.wav');
  writeMonoWav(wav, x, sr);
  const res = await analyzeAudioWav(wav);
  assert.equal(res.ok, true);
  assert.equal(res.key.tonic, 'C');
  assert.equal(res.key.mode, 'major');
  assert.ok(res.chords.length >= 1 && res.chords[0].chord === 'C');
  assert.ok(res.structure.length >= 1);
});

test('SMART ENGINE Audio-to-MIDI (mono & poly) detects real pitches and writes valid .mid SMF', async () => {
  const sr = 22050;
  const n = sr * 1;
  const a4 = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (i >= sr * 0.1 && i <= sr * 0.8) a4[i] = 0.6 * Math.sin((2 * Math.PI * 440 * i) / sr);
  }
  const wav = path.join(tmp, 'a4.wav');
  const mid = path.join(tmp, 'a4.mid');
  writeMonoWav(wav, a4, sr);

  const mono = await convertAudioToMidi(wav, { mode: 'mono', bpm: 120, outMidiPath: mid });
  assert.equal(mono.ok, true);
  assert.ok(mono.notes.some((nt) => nt.pitch === 69), `expected A4 (69), got ${JSON.stringify(mono.notes)}`);
  const rawMid = fs.readFileSync(mid);
  assert.equal(rawMid.subarray(0, 4).toString('ascii'), 'MThd');

  const poly = await convertAudioToMidi(wav, { mode: 'poly', bpm: 120 });
  assert.equal(poly.ok, true);
  assert.ok(poly.notes.some((nt) => nt.pitch === 69));
});

test('SMART ENGINE spectral denoiser reduces stationary noise floor measurably', async () => {
  const sr = 16000;
  const n = sr * 2;
  const x = new Float32Array(n);
  // Deterministic pseudo-random noise everywhere + 440 Hz tone in second half
  let seed = 123456789;
  const rand = () => { seed = (1664525 * seed + 1013904223) >>> 0; return (seed / 0xffffffff) * 2 - 1; };
  for (let i = 0; i < n; i++) {
    const noise = 0.08 * rand();
    const tone = i > sr ? 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr) : 0;
    x[i] = noise + tone;
  }
  const inp = path.join(tmp, 'noisy.wav');
  const out = path.join(tmp, 'clean.wav');
  writeMonoWav(inp, x, sr);

  const res = await denoiseAudioWav(inp, out, { strength: 0.9 });
  assert.equal(res.ok, true);
  const rawOut = fs.readFileSync(out);
  // Compare RMS in the noise-only first half [0.2s..0.8s]
  let inSq = 0, outSq = 0, cnt = 0;
  for (let i = Math.floor(sr * 0.2); i < Math.floor(sr * 0.8); i++) {
    const oSample = rawOut.readInt16LE(44 + i * 2) / 32768;
    inSq += x[i] * x[i];
    outSq += oSample * oSample;
    cnt++;
  }
  const noiseIn = Math.sqrt(inSq / cnt);
  const noiseOut = Math.sqrt(outSq / cnt);
  assert.ok(noiseOut < noiseIn * 0.6, `noise floor dropped ${noiseIn.toFixed(4)} -> ${noiseOut.toFixed(4)}`);
});

test('MIDI Studio quantizes, transposes and exports valid Standard MIDI bytes', () => {
  assert.equal(midiPitchToLabel(69), 'A4');
  const notes = [{ id: '1', pitch: 60, startSec: 0.49, durationSec: 0.5, velocity: 100, channel: 0 }];
  const q = quantizeMidiNotes(notes, 120, 1, 1);
  assert.equal(q[0].startSec, 0.5);
  const tr = transposeMidiNotes(q, 12);
  assert.equal(tr[0].pitch, 72);
  const bytes = exportNotesToMidiBytes(tr, 120);
  assert.equal(Buffer.from(bytes.subarray(0, 4)).toString('ascii'), 'MThd');
});
