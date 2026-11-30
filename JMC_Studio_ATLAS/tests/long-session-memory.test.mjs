import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMixOffline } from '../src/audio/offlineMixRenderer.ts';
import { createDefaultDspSlot } from '../src/audio/signalDspRack.ts';

test('Golden Signal start/mid/end impulse alignment across 8 layers with DSP + bounded memory', () => {
  const sr = 48000;
  // 10-second 8-layer Golden Signal precision check (start=0.5s, mid=5.0s, end=9.5s)
  const totalFrames = sr * 10;
  const pts = [Math.round(0.5 * sr), Math.round(5.0 * sr), Math.round(9.5 * sr)];
  const rss0 = process.memoryUsage().rss;

  const tracks = Array.from({ length: 8 }, (_, idx) => {
    const L = new Float32Array(totalFrames);
    for (const p of pts) L[p] = 0.08;
    const dsp = idx % 2 === 0 ? [createDefaultDspSlot('limiter')] : [];
    if (dsp[0]) { dsp[0].params.ceilingDb = 0; dsp[0].params.driveDb = 0; }
    return {
      id: idx + 1,
      name: `Layer ${idx + 1}`,
      muted: false,
      solo: false,
      volume: 1,
      pan: 0,
      outputBusId: 'master',
      auxSends: [],
      dspSlots: dsp,
      vstSlots: [],
      left: L,
      right: L,
    };
  });

  const res = renderMixOffline({
    sampleRate: sr,
    totalFrames,
    blockSize: 1024,
    tracks,
    compensateMasterLatency: true,
  });

  for (const p of pts) {
    assert.ok(res.left[p] > 0.5, `aligned 8-layer sum at sample ${p} (${res.left[p]})`);
    assert.ok(Math.abs(res.left[p + 64]) < 0.05, `no latency drift echo at ${p + 64}`);
  }
  const rssDeltaMb = (process.memoryUsage().rss - rss0) / (1024 * 1024);
  assert.ok(rssDeltaMb < 256, `bounded RSS growth (${rssDeltaMb.toFixed(1)} MB)`);
  assert.ok(res.elapsedMs < 10000, `fast faster-than-realtime render (${res.elapsedMs.toFixed(0)} ms for 10s x 8ch)`);
});
