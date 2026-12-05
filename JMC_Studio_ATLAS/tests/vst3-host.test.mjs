import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  hostBinaryPath, bundledPluginDir, scanPlugins, pluginInfo, renderThroughPlugin, openPluginStream, hostVersion,
} from '../server/vst-host.mjs';

const ready = hostBinaryPath() && fs.existsSync(path.join(bundledPluginDir(), 'JMC_Reference_ChannelFX.vst3'));
const B = bundledPluginDir();
const FX = path.join(B, 'JMC_Reference_ChannelFX.vst3');
const SYNTH = path.join(B, 'JMC_Reference_PolySynth.vst3');
const FAULT = path.join(B, 'JMC_Fault_Test_Plugin.vst3');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-vst3-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeWav(file, L, R, sr = 48000) {
  const n = L.length;
  const buf = Buffer.alloc(44 + n * 8);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 8, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(3, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 8, 28); buf.writeUInt16LE(8, 32); buf.writeUInt16LE(32, 34); buf.write('data', 36); buf.writeUInt32LE(n * 8, 40);
  for (let i = 0; i < n; i++) { buf.writeFloatLE(L[i], 44 + i * 8); buf.writeFloatLE(R[i], 48 + i * 8); }
  fs.writeFileSync(file, buf);
}
function readWav(file) {
  const b = fs.readFileSync(file);
  const fmt = b.readUInt16LE(20);
  const ch = b.readUInt16LE(22);
  assert.equal(fmt, 3);
  const n = (b.readUInt32LE(40)) / (4 * ch);
  const L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = b.readFloatLE(44 + i * 4 * ch); R[i] = b.readFloatLE(44 + i * 4 * ch + 4); }
  return { L, R, n };
}
function impulse(n, at) { const a = new Float32Array(n); a[at] = 1; return a; }
function firstAbove(a, thr) { for (let i = 0; i < a.length; i++) if (Math.abs(a[i]) > thr) return i; return -1; }

test('host binary and bundled reference plugins are built', { skip: ready ? false : 'native build missing' }, () => {
  assert.ok(ready);
  assert.equal(hostVersion()?.name, 'jmc-vst3-host');
});

test('scan discovers FX, instrument and fault plugins (classes, vendor, categories)', async () => {
  const res = await scanPlugins([B]);
  const names = res.flatMap((p) => (p.classes || []).map((c) => c.name)).sort();
  assert.deepEqual(names, ['JMC Fault Test Plugin', 'JMC Reference ChannelFX', 'JMC Reference PolySynth']);
  const synth = res.flatMap((p) => p.classes || []).find((c) => c.name.includes('PolySynth'));
  assert.equal(synth.instrument, true);
});

test('info exposes parameters, buses and PDC latency', async () => {
  const fx = await pluginInfo(FX);
  assert.equal(fx.ok, true);
  assert.equal(fx.latencySamples, 64);
  assert.equal(fx.parameters.length, 4);
  const syn = await pluginInfo(SYNTH);
  assert.equal(syn.instrument, true);
  assert.equal(syn.eventInputs, 1);
  assert.equal(syn.audioInputs, 0);
});

test('PDC: impulse emerges delayed by the reported latency and is realigned when compensated', async () => {
  const inFile = path.join(tmp, 'imp.wav');
  const N = 4800;
  const imp = impulse(N, 1000);
  writeWav(inFile, imp, imp);
  const raw = path.join(tmp, 'raw.wav');
  const r1 = await renderThroughPlugin({ pluginPath: FX, inputWav: inFile, outputWav: raw, compensate: false, tailSec: 0.01 });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  const w1 = readWav(raw);
  assert.equal(firstAbove(w1.L, 0.1), 1000 + r1.latencySamples);
  const comp = path.join(tmp, 'comp.wav');
  const r2 = await renderThroughPlugin({ pluginPath: FX, inputWav: inFile, outputWav: comp, compensate: true, tailSec: 0.01 });
  const w2 = readWav(comp);
  assert.equal(firstAbove(w2.L, 0.1), 1000, 'compensated impulse sits on the original sample');
  assert.equal(r2.latencySamples, 64);
});

test('parameter automation is real DSP: -6.02 dB gain halves the amplitude; bypass restores unity', async () => {
  const inFile = path.join(tmp, 'sine.wav');
  const N = 48000;
  const s = new Float32Array(N).map((_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48000));
  writeWav(inFile, s, s);
  const out = path.join(tmp, 'g.wav');
  const r = await renderThroughPlugin({ pluginPath: FX, inputWav: inFile, outputWav: out, params: { 0: -6.0206 } });
  assert.equal(r.ok, true);
  const w = readWav(out);
  let pk = 0; for (let i = 2000; i < N - 2000; i++) pk = Math.max(pk, Math.abs(w.L[i]));
  assert.ok(Math.abs(pk - 0.25) < 0.01, `peak ${pk}`);
  const out2 = path.join(tmp, 'by.wav');
  await renderThroughPlugin({ pluginPath: FX, inputWav: inFile, outputWav: out2, params: { 0: -24, 3: 1 } });
  const w2 = readWav(out2);
  let pk2 = 0; for (let i = 2000; i < N - 2000; i++) pk2 = Math.max(pk2, Math.abs(w2.L[i]));
  assert.ok(Math.abs(pk2 - 0.5) < 0.01);
});

test('state save/restore reproduces the same sound', async () => {
  const inFile = path.join(tmp, 'sine.wav');
  const st = path.join(tmp, 'fx.state');
  const a = path.join(tmp, 'sa.wav');
  const b = path.join(tmp, 'sb.wav');
  const r1 = await renderThroughPlugin({ pluginPath: FX, inputWav: inFile, outputWav: a, params: { 0: -12, 1: 2000 }, stateOut: st });
  assert.equal(r1.ok, true);
  assert.ok(fs.statSync(st).size > 8);
  const r2 = await renderThroughPlugin({ pluginPath: FX, inputWav: inFile, outputWav: b, stateIn: st });
  assert.equal(r2.ok, true);
  assert.deepEqual(fs.readFileSync(a), fs.readFileSync(b));
});

test('VSTi: MIDI note renders a 440 Hz tone exactly at the scheduled sample and releases', async () => {
  const out = path.join(tmp, 'synth.wav');
  const r = await renderThroughPlugin({
    pluginPath: SYNTH, outputWav: out, durationSec: 1, tailSec: 0.5, params: { 1: 0, 2: 1, 3: 20 }, // sine, fast attack/release
    midiNotes: [{ startSec: 0.25, durationSec: 0.25, pitch: 69, velocity: 1 }],
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  const w = readWav(out);
  const onset = firstAbove(w.L, 1e-4);
  assert.ok(Math.abs(onset - 0.25 * 48000) <= 2, `onset ${onset}`);
  // frequency: count zero crossings in 0.30..0.45 s
  let zc = 0;
  for (let i = Math.floor(0.3 * 48000); i < Math.floor(0.45 * 48000); i++) if (w.L[i - 1] < 0 && w.L[i] >= 0) zc++;
  assert.ok(Math.abs(zc / 0.15 - 440) < 12, `freq ${zc / 0.15}`);
  const tailStart = Math.floor(1.0 * 48000);
  let tailPeak = 0; for (let i = tailStart; i < w.n; i++) tailPeak = Math.max(tailPeak, Math.abs(w.L[i]));
  assert.ok(tailPeak < 1e-6, 'note released');
});

test('polyphony: a triad is louder than one note and contains three pitches', async () => {
  const one = path.join(tmp, 'p1.wav'); const three = path.join(tmp, 'p3.wav');
  const base = { pluginPath: SYNTH, durationSec: 0.6, params: { 1: 0, 2: 1 } };
  await renderThroughPlugin({ ...base, outputWav: one, midiNotes: [{ startSec: 0, durationSec: 0.5, pitch: 60, velocity: 1 }] });
  const r = await renderThroughPlugin({ ...base, outputWav: three, midiNotes: [60, 64, 67].map((p) => ({ startSec: 0, durationSec: 0.5, pitch: p, velocity: 1 })) });
  assert.equal(r.ok, true);
  const rms = (f) => { const w = readWav(f); let s = 0; for (let i = 4800; i < 24000; i++) s += w.L[i] * w.L[i]; return Math.sqrt(s / 19200); };
  assert.ok(rms(three) > rms(one) * 1.4);
});

test('crash isolation: null-write inside the plugin kills only the child; Node keeps running', async () => {
  const r = await renderThroughPlugin({ pluginPath: FAULT, durationSec: 0.2, outputWav: path.join(tmp, 'x.wav'), params: { 0: 1 } });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'plugin_crashed');
  assert.equal(r.isolated, true);
  const ok = await renderThroughPlugin({ pluginPath: FAULT, durationSec: 0.2, outputWav: path.join(tmp, 'ok.wav'), params: { 0: 0 } });
  assert.equal(ok.ok, true);
});

test('crash isolation: abort() and hangs are contained (watchdog + hard kill)', async () => {
  const ab = await renderThroughPlugin({ pluginPath: FAULT, durationSec: 0.2, outputWav: path.join(tmp, 'y.wav'), params: { 0: 4 } });
  assert.equal(ab.ok, false);
  const hang = await renderThroughPlugin({ pluginPath: FAULT, durationSec: 0.2, outputWav: path.join(tmp, 'h.wav'), params: { 0: 2 }, timeoutMs: 2500 });
  assert.equal(hang.ok, false);
  assert.equal(hang.error, 'plugin_timeout');
});

test('NaN output from a misbehaving plugin is counted and sanitized, never written as NaN', async () => {
  const out = path.join(tmp, 'nan.wav');
  const r = await renderThroughPlugin({ pluginPath: FAULT, durationSec: 0.2, outputWav: out, params: { 0: 3 } });
  assert.equal(r.ok, true);
  assert.ok(r.nonFiniteSamples > 0);
  const w = readWav(out);
  assert.ok(w.L.every(Number.isFinite));
});

test('missing / invalid plugin reports a clean error instead of crashing', async () => {
  const r = await pluginInfo(path.join(tmp, 'nope.vst3'));
  assert.equal(r.ok, false);
  assert.match(r.error, /VST3|encontro/i);
});

test('live stream: blocks round-trip, latency reported, events + params applied; crash faults the session only', async () => {
  const s = await openPluginStream({ pluginPath: FX, block: 256 });
  assert.equal(s.latencySamples, 64);
  const L = new Float32Array(256), R = new Float32Array(256);
  L[10] = 1; R[10] = 1;
  const o1 = await s.process(L, R);
  const o2 = await s.process(new Float32Array(256), new Float32Array(256));
  const all = new Float32Array(512); all.set(o1.L, 0); all.set(o2.L, 256);
  assert.equal(firstAbove(all, 0.1), 10 + 64);
  s.close();

  const syn = await openPluginStream({ pluginPath: SYNTH, block: 512, params: { 1: 0, 2: 1 } });
  const z = new Float32Array(512);
  const o = await syn.process(z, z, { events: [{ offset: 100, on: true, pitch: 69, velocity: 1 }] });
  assert.ok(Math.abs(firstAbove(o.L, 1e-4) - 100) <= 2);
  syn.close();

  const f = await openPluginStream({ pluginPath: FAULT, block: 256 });
  await f.process(z.subarray(0, 256), z.subarray(0, 256));
  await assert.rejects(f.process(z.subarray(0, 256), z.subarray(0, 256), { params: { 0: 1 } }));
  assert.ok(f.faulted);
  await assert.rejects(f.process(z.subarray(0, 256), z.subarray(0, 256)));
});


test('VST render retries an explicit offline setup rejection in realtime but never retries a crash', async () => {
  const calls=[];
  const base={pluginPath:FX,outputWav:path.join(tmp,'fallback.wav'),durationSec:.1};
  const result=await renderThroughPlugin({...base,run:async(args)=>{
    calls.push(args);
    return args.includes('realtime')?{ok:true}:{ok:false,error:'stage=setupProcessing: fallo (kResultFalse)'};
  }});
  assert.equal(result.ok,true);
  assert.equal(result.renderMode,'realtime');
  assert.equal(calls.length,2);
  let faults=0;
  const crash=await renderThroughPlugin({...base,run:async()=>{faults++;return {ok:false,error:'plugin_crashed'};}});
  assert.equal(crash.ok,false);assert.equal(faults,1);
});
test('Paced realtime VST render produces the same compensated PCM as offline', async () => {
  const input=path.join(tmp,'rt-mode-input.wav'), a=path.join(tmp,'rt-mode-off.wav'), b=path.join(tmp,'rt-mode-on.wav');
  const sig=impulse(4800,321);writeWav(input,sig,sig);
  const opts={pluginPath:FX,inputWav:input,compensate:true,tailSec:0};
  const off=await renderThroughPlugin({...opts,outputWav:a});
  const start=performance.now();
  const rt=await renderThroughPlugin({...opts,outputWav:b,realtime:true});
  assert.equal(off.ok,true,JSON.stringify(off));assert.equal(rt.ok,true,JSON.stringify(rt));
  assert.equal(rt.renderMode,'realtime');assert.ok(performance.now()-start>=90,'Realtime render must be paced');
  assert.deepEqual(readWav(a).L,readWav(b).L);assert.deepEqual(readWav(a).R,readWav(b).R);
});
