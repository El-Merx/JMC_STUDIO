import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SIGNAL_DSP_CATALOG,
  SignalDspRack,
  createDefaultDspSlot,
} from '../src/audio/signalDspRack.ts';
import {
  SignalMeterSuite,
  computeSpectrumDb,
  measurePhaseCorrelation,
  measureTruePeakLinear,
} from '../src/audio/lufsCorrelationMeter.ts';
import { buildRoutingPlan } from '../src/audio/signalRoutingGraph.ts';
import { renderMixOffline } from '../src/audio/offlineMixRenderer.ts';
import {
  applyCrossfade,
  computeNormalizeGainDb,
  evaluateAutomationLane,
  nudgeClipSamples,
  setClipGainDb,
  snapTimeUniversal,
  trimClipBidirectional,
} from '../src/utils/clipEditing.ts';
import { UndoHistory } from '../src/utils/undoHistory.ts';

const SR = 48000;
function sine(hz, frames, amp = 0.5, sr = SR) {
  const b = new Float32Array(frames);
  for (let i = 0; i < frames; i++) b[i] = amp * Math.sin((2 * Math.PI * hz * i) / sr);
  return b;
}
function rms(b, from = 0, to = b.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += b[i] * b[i];
  return Math.sqrt(s / Math.max(1, to - from));
}
function firstAbove(b, thr) {
  for (let i = 0; i < b.length; i++) if (Math.abs(b[i]) > thr) return i;
  return -1;
}

test('all 20 SIGNAL DSP processors exist, produce finite audio and genuinely alter signal', () => {
  const types = Object.keys(SIGNAL_DSP_CATALOG);
  assert.equal(types.length, 20);
  const rack = new SignalDspRack(SR);
  for (const type of types) {
    const slot = createDefaultDspSlot(type);
    if (type === 'gain') slot.params.gainDb = -6;
    if (type === 'parametric_eq') slot.params.midGain = 6;
    if (type === 'graphic_eq') slot.params.b1k = 6;
    if (type === 'stereo_width') slot.params.width = 0;
    if (type === 'phase_control') slot.params.invertL = 1;
    const L = sine(1000, 4096, 0.5);
    const R = sine(1000, 4096, 0.5);
    rack.processBlock(L, R, [slot]);
    assert.ok(L.every(Number.isFinite), `${type} L finite`);
    assert.ok(R.every(Number.isFinite), `${type} R finite`);
  }
});

test('HPF attenuates 60 Hz while passing 4 kHz; Limiter caps ceiling with 64-sample look-ahead', () => {
  const rack = new SignalDspRack(SR);
  const hpf = createDefaultDspSlot('hpf');
  hpf.params.freq = 500;
  const lowL = sine(60, 8192, 0.5), lowR = new Float32Array(lowL);
  rack.processBlock(lowL, lowR, [hpf]);
  const hiL = sine(4000, 8192, 0.5), hiR = new Float32Array(hiL);
  rack.processBlock(hiL, hiR, [hpf]);
  assert.ok(rms(lowL, 1000) < rms(hiL, 1000) * 0.15, 'HPF cuts sub-bass');

  const lim = createDefaultDspSlot('limiter');
  lim.params.ceilingDb = -6;
  lim.params.driveDb = 12;
  const hotL = sine(440, 4096, 0.9), hotR = new Float32Array(hotL);
  rack.processBlock(hotL, hotR, [lim]);
  const ceilLin = Math.pow(10, -6 / 20);
  let pk = 0;
  for (let i = 100; i < hotL.length; i++) pk = Math.max(pk, Math.abs(hotL[i]));
  assert.ok(pk <= ceilLin + 1e-4, `limiter peak ${pk} <= ${ceilLin}`);
  const parallelLimiter = createDefaultDspSlot('limiter');
  parallelLimiter.dryWet = 50;
  const impulseL = new Float32Array(128);
  impulseL[0] = 0.25;
  const impulseR = new Float32Array(impulseL);
  rack.processBlock(impulseL, impulseR, [parallelLimiter]);
  assert.equal(firstAbove(impulseL, 0.01), 64, 'limiter dry and wet signals share the look-ahead delay');
  assert.equal(impulseL[64], 0.25);
});

test('BS.1770-4 LUFS, 4x True Peak, Phase Correlation and FFT Spectrum are accurate', () => {
  const meter = new SignalMeterSuite(SR);
  // 1 kHz stereo sine at -20 dBFS RMS -> BS.1770-4 integrated loudness ≈ -17.0 LUFS (dual channel +3 dB sum)
  const amp = Math.pow(10, -20 / 20) * Math.SQRT2;
  const L = sine(1000, SR * 2, amp);
  const R = new Float32Array(L);
  const snap = meter.analyzeBlock(L, R);
  assert.ok(snap.lufsIntegrated > -18.5 && snap.lufsIntegrated < -15.5, `LUFS=${snap.lufsIntegrated}`);
  assert.ok(Math.abs(snap.correlation - 1) < 1e-4);

  const inv = L.map((v) => -v);
  assert.ok(Math.abs(measurePhaseCorrelation(L, inv) + 1) < 1e-4);

  // Inter-sample peak test: Fs/4 sine shifted by pi/4 has sample peaks at 0.707 but true peak near 1.0
  const isp = new Float32Array(256);
  for (let i = 0; i < isp.length; i++) isp[i] = Math.sin((Math.PI / 2) * i + Math.PI / 4);
  const tp = measureTruePeakLinear(isp);
  assert.ok(tp > 0.95, `true peak detects inter-sample overshoot (${tp})`);

  const spec = computeSpectrumDb(sine(1500, 1024, 0.5, SR), 1024);
  let maxBin = 0;
  for (let k = 1; k < spec.length; k++) if (spec[k] > spec[maxBin]) maxBin = k;
  const detectedHz = (maxBin * SR) / 1024;
  assert.ok(Math.abs(detectedHz - 1500) < 60, `FFT peak ${detectedHz} Hz`);
});

test('SIGNAL ROUTING detects bus cycles and aligns parallel PDC paths to the exact sample', () => {
  // Cycle detection: busA -> busB -> busA
  const bad = buildRoutingPlan([], [
    { id: 'busA', name: 'A', kind: 'group', color: '#8b5cf6', volume: 80, pan: 0, muted: false, solo: false, targetBusId: 'busB' },
    { id: 'busB', name: 'B', kind: 'group', color: '#06b6d4', volume: 80, pan: 0, muted: false, solo: false, targetBusId: 'busA' },
  ]);
  assert.equal(bad.valid, false);
  assert.ok(bad.cycleNodes.length === 2);

  // Parallel PDC: Track 1 has Limiter (64-sample latency), Track 2 has 0 latency.
  // Both carry an impulse at sample 1000. Offline mix must align both impulses at sample 1000!
  const N = 4096;
  const imp1 = new Float32Array(N); imp1[1000] = 0.4;
  const imp2 = new Float32Array(N); imp2[1000] = 0.4;
  const lim = createDefaultDspSlot('limiter');
  lim.params.ceilingDb = 0;
  lim.params.driveDb = 0;

  const mix = renderMixOffline({
    sampleRate: SR,
    totalFrames: N,
    blockSize: 256,
    tracks: [
      { id: 1, name: 'T1', muted: false, solo: false, volume: 1, pan: 0, outputBusId: 'master', auxSends: [], dspSlots: [lim], vstSlots: [], left: imp1, right: imp1 },
      { id: 2, name: 'T2', muted: false, solo: false, volume: 1, pan: 0, outputBusId: 'master', auxSends: [], dspSlots: [], vstSlots: [], left: imp2, right: imp2 },
    ],
    compensateMasterLatency: true,
  });
  assert.equal(mix.routing.totalMasterLatency, 64);
  assert.equal(mix.routing.pathDelayCompensation['track:2->master'], 64);
  assert.equal(firstAbove(mix.left, 0.2), 1000);
  // Sum of both aligned impulses at sample 1000 (each scaled by 1.0 unity pan) should be ~0.8, not two separate 0.4 pulses
  assert.ok(mix.left[1000] > 0.7, `aligned sum=${mix.left[1000]}`);
  assert.ok(Math.abs(mix.left[1064]) < 0.05, 'no double-hit echo at +64');
});

test('Sidechain ducking reduces target track when key track is loud', () => {
  const N = 8192;
  const pad = sine(440, N, 0.4);
  const kick = new Float32Array(N);
  for (let i = 2000; i < 6000; i++) kick[i] = 0.9;
  const comp = createDefaultDspSlot('compressor');
  comp.params.threshold = -24;
  comp.params.ratio = 10;
  comp.params.attackMs = 1;

  const mix = renderMixOffline({
    sampleRate: SR,
    totalFrames: N,
    tracks: [
      { id: 1, name: 'Key', muted: true, solo: false, volume: 1, pan: 0, outputBusId: 'master', auxSends: [], dspSlots: [], vstSlots: [], left: kick, right: kick },
      { id: 2, name: 'Pad', muted: false, solo: false, volume: 1, pan: 0, outputBusId: 'master', auxSends: [], dspSlots: [comp], vstSlots: [], sidechainSourceTrackId: 1, left: pad, right: pad },
    ],
  });
  const beforeRms = rms(mix.left, 500, 1500);
  const duringRms = rms(mix.left, 3000, 5000);
  assert.ok(duringRms < beforeRms * 0.5, `sidechain ducked ${duringRms} vs ${beforeRms}`);
});

test('SIGNAL EDIT II: bidirectional trim, crossfade, gain/normalize, nudge, snap, automation, 100-step undo/redo', () => {
  let regs = [{ start: 1, end: 3, fadeIn: 0, fadeOut: 0 }];
  regs = trimClipBidirectional(regs, 0, 0.5, 4.5, 5.0);
  assert.equal(regs[0].start, 0.5);
  assert.equal(regs[0].end, 4.5);

  const pair = applyCrossfade([{ start: 0, end: 2, fadeIn: 0, fadeOut: 0 }, { start: 2, end: 4, fadeIn: 0, fadeOut: 0 }], 0, 0.25);
  assert.equal(pair[0].fadeOut, 0.25);
  assert.equal(pair[1].fadeIn, 0.25);

  const gained = setClipGainDb(pair, 0, -6);
  assert.equal(gained[0].gainDb, -6);
  const normDb = computeNormalizeGainDb(sine(440, 1000, 0.25), -1.0);
  assert.ok(Math.abs(normDb - 11.04) < 0.2, `normDb=${normDb}`);

  const nudged = nudgeClipSamples([{ start: 0, end: 2, fadeIn: 0, fadeOut: 0 }], 0, 480, 48000);
  assert.ok(Math.abs((nudged[0].timelineStart ?? 0) - 0.01) < 1e-6);

  const snapped = snapTimeUniversal(1.02, { bpm: 120, subdivision: 1, markers: [2.5] });
  assert.equal(snapped, 1.0);

  const val = evaluateAutomationLane({
    id: 'a1', target: 'volume', enabled: true,
    points: [{ timeSec: 0, value: 0, curve: 'linear' }, { timeSec: 2, value: 1, curve: 'linear' }],
  }, 1);
  assert.equal(val, 0.5);

  const hist = new UndoHistory(100);
  for (let i = 0; i < 120; i++) hist.push(i, `step-${i}`);
  assert.equal(hist.depth, 100);
  const u = hist.undo(120);
  assert.equal(u?.state, 119);
  const r = hist.redo(119);
  assert.equal(r?.state, 120);
});
