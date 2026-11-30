import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getGridRects,
  computeCoverCrop,
  getExportDimensions,
  computeExportBitrates,
  estimateExportSizeMb,
} from './gridLayout';
import {
  faderToGain,
  computeEffectiveAudible,
  computePlaybackStartOffset,
  computeRecordedTrimStartSec,
  computeMetronomeTimings,
  generateImpulseResponseSamples,
  formatTimecode,
  formatMsOffset,
  formatPanLabel,
  computeProjectDuration,
  computeVideoDriftCorrection,
} from './audioMath';
import { createDefaultMixSettings } from '../types/studio';
import type { GridTemplate, AspectRatio } from '../types/studio';
import { stitchAndTrimPcmChunks } from './pcmBuffer';
import { detectPulseLatencyMs } from './latencyCalibrator';
import { analyzeReferenceTempo } from './tempoAnalysis';
import {
  computeWaveformPeaks,
  mixTrackWaveforms,
  normalizeLoopRange,
} from './waveformMath';

test('getGridRects covers all 7 templates in both 16:9 and 9:16 without overlap or overflow', () => {
  const templates: GridTemplate[] = [1, 2, 3, 4, 5, 6, 8];
  const ratios: AspectRatio[] = ['16:9', '9:16'];

  for (const ratio of ratios) {
    const { width, height } = getExportDimensions(ratio, '720p');
    for (const tpl of templates) {
      const rects = getGridRects(tpl, ratio, width, height, 6);
      assert.equal(rects.length, tpl);
      for (const r of rects) {
        assert.ok(r.width > 50, `Tile width positive for ${tpl} ${ratio}`);
        assert.ok(r.height > 50, `Tile height positive for ${tpl} ${ratio}`);
        assert.ok(r.x >= 0 && r.x + r.width <= width + 2);
        assert.ok(r.y >= 0 && r.y + r.height <= height + 2);
      }
      // Verify pairwise non-overlap
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i];
          const b = rects[j];
          const overlaps =
            a.x < b.x + b.width &&
            a.x + a.width > b.x &&
            a.y < b.y + b.height &&
            a.y + a.height > b.y;
          assert.equal(overlaps, false, `Tiles ${i} and ${j} must not overlap`);
        }
      }
    }
  }
});

test('computeCoverCrop crops wide source for portrait target without distortion', () => {
  const crop = computeCoverCrop(1920, 1080, 360, 640);
  assert.equal(crop.sy, 0);
  assert.equal(crop.sh, 1080);
  assert.ok(Math.abs(crop.sw / crop.sh - 360 / 640) < 0.001);
  assert.ok(crop.sx > 0);
});

test('faderToGain follows studio unity at 80 and silence at 0', () => {
  assert.equal(faderToGain(0), 0);
  assert.ok(Math.abs(faderToGain(80) - 1.0) < 0.0001);
  assert.ok(faderToGain(100) > 1.9 && faderToGain(100) < 2.05); // +6 dB
});

test('computeEffectiveAudible implements solo-in-place and mute correctly', () => {
  const tracks = [
    { mix: { ...createDefaultMixSettings(), muted: false, solo: false } },
    { mix: { ...createDefaultMixSettings(), muted: false, solo: true } },
    { mix: { ...createDefaultMixSettings(), muted: true, solo: true } },
  ];
  assert.equal(computeEffectiveAudible(0, tracks), false);
  assert.equal(computeEffectiveAudible(1, tracks), true);
  assert.equal(computeEffectiveAudible(2, tracks), false);

  // Without solo, unmuted tracks play
  tracks[1].mix.solo = false;
  tracks[2].mix.solo = false;
  assert.equal(computeEffectiveAudible(0, tracks), true);
  assert.equal(computeEffectiveAudible(1, tracks), true);
  assert.equal(computeEffectiveAudible(2, tracks), false);
});

test('computePlaybackStartOffset aligns negative and positive ms latency offsets', () => {
  // Track recorded 120ms late -> syncOffsetMs = -120 -> skip 0.12s into clip at t=0
  const neg = computePlaybackStartOffset(0, -120, 10);
  assert.equal(neg.shouldPlay, true);
  assert.equal(neg.delayBeforePlaySec, 0);
  assert.ok(Math.abs(neg.mediaTimeSec - 0.12) < 0.0001);

  // Track recorded 150ms early -> syncOffsetMs = +150 -> wait 0.15s at t=0
  const pos = computePlaybackStartOffset(0, 150, 10);
  assert.equal(pos.shouldPlay, true);
  assert.equal(pos.mediaTimeSec, 0);
  assert.ok(Math.abs(pos.delayBeforePlaySec - 0.15) < 0.0001);

  // Mid-song playback at t=2.0 with +150ms offset -> seeks to 1.85s immediately
  const mid = computePlaybackStartOffset(2.0, 150, 10);
  assert.equal(mid.delayBeforePlaySec, 0);
  assert.ok(Math.abs(mid.mediaTimeSec - 1.85) < 0.0001);
});

test('computeMetronomeTimings returns exact intervals and accents for 4/4, 3/4, and 6/8', () => {
  const t44 = computeMetronomeTimings(120, '4/4', 1);
  assert.equal(t44.beatsPerBar, 4);
  assert.equal(t44.beatIntervalSec, 0.5);
  assert.equal(t44.totalCountInSec, 2.0);
  assert.ok(t44.accentFrequencies[0] > t44.accentFrequencies[1]);

  const t34 = computeMetronomeTimings(90, '3/4', 2);
  assert.equal(t34.beatsPerBar, 3);
  assert.equal(t34.totalCountInBeats, 6);

  const t68 = computeMetronomeTimings(120, '6/8', 1);
  assert.equal(t68.beatsPerBar, 6);
  assert.equal(t68.beatIntervalSec, 0.25);
  assert.ok(t68.accentFrequencies[0] > t68.accentFrequencies[3]);
  assert.ok(t68.accentFrequencies[3] > t68.accentFrequencies[1]);
});

test('generateImpulseResponseSamples creates finite decaying stereo IR buffers for all room sizes', () => {
  for (const room of ['small_room', 'hall', 'plate'] as const) {
    const ir = generateImpulseResponseSamples(44100, room);
    assert.ok(ir.length > 20000);
    let earlyEnergy = 0;
    let lateEnergy = 0;
    const earlyEnd = Math.floor(ir.length * 0.25);
    const lateStart = Math.floor(ir.length * 0.75);
    for (let i = 0; i < ir.length; i++) {
      assert.ok(Number.isFinite(ir.left[i]) && Number.isFinite(ir.right[i]));
      if (i < earlyEnd) earlyEnergy += Math.abs(ir.left[i]);
      if (i >= lateStart) lateEnergy += Math.abs(ir.left[i]);
    }
    assert.ok(earlyEnergy > 0, `IR ${room} should have signal`);
    assert.ok(earlyEnergy > lateEnergy * 2, `IR ${room} should decay over time`);
  }
});

test('formatting helpers and project duration computation behave deterministically', () => {
  assert.equal(formatTimecode(65.45), '01:05.4');
  assert.equal(formatMsOffset(-25), '-25 ms');
  assert.equal(formatMsOffset(40), '+40 ms');
  assert.equal(formatMsOffset(0), '0 ms');
  assert.equal(formatPanLabel(0), 'C');
  assert.equal(formatPanLabel(-0.5), 'L50');
  assert.equal(formatPanLabel(1), 'R100');

  const dur = computeProjectDuration(
    [
      { videoUrl: 'blob:1', durationSec: 12.5 },
      { videoUrl: 'blob:2', durationSec: 14.0 },
    ],
    'reference',
    30
  );
  assert.equal(dur, 12.5);
});

test('computePlaybackStartOffset and computeRecordedTrimStartSec preserve pre-roll alignment', () => {
  const trim = computeRecordedTrimStartSec(0.32, 0.08, 10.0);
  assert.ok(Math.abs(trim - 0.4) < 0.0001);

  // At master t=0 with 0ms user offset, playback starts right at trimStartSec (0.4s)
  const plan0 = computePlaybackStartOffset(0, 0, 9.6, trim);
  assert.equal(plan0.delayBeforePlaySec, 0);
  assert.ok(Math.abs(plan0.mediaTimeSec - 0.4) < 0.0001);

  // Positive user offset (+100ms) delays start by 0.1s starting from trimStartSec
  const planPos = computePlaybackStartOffset(0, 100, 9.6, trim);
  assert.ok(Math.abs(planPos.delayBeforePlaySec - 0.1) < 0.0001);
  assert.ok(Math.abs(planPos.mediaTimeSec - 0.4) < 0.0001);

  // Negative user offset (-100ms) advances 0.1s past trimStartSec
  const planNeg = computePlaybackStartOffset(0, -100, 9.6, trim);
  assert.equal(planNeg.delayBeforePlaySec, 0);
  assert.ok(Math.abs(planNeg.mediaTimeSec - 0.5) < 0.0001);
});

test('export quality presets compute monotonic bitrates, resolutions, and file sizes', () => {
  assert.deepEqual(getExportDimensions('16:9', '480p'), { width: 854, height: 480 });
  assert.deepEqual(getExportDimensions('9:16', '1440p'), { width: 1440, height: 2560 });

  const low = computeExportBitrates('720p', 'low', 30);
  const std = computeExportBitrates('720p', 'standard', 30);
  const high = computeExportBitrates('1080p', 'high', 30);
  const studio60 = computeExportBitrates('1080p', 'studio', 60);

  assert.ok(low.videoBitsPerSecond < std.videoBitsPerSecond);
  assert.ok(std.videoBitsPerSecond < high.videoBitsPerSecond);
  assert.ok(high.videoBitsPerSecond < studio60.videoBitsPerSecond);
  assert.equal(studio60.audioBitsPerSecond, 320_000);
  assert.ok(estimateExportSizeMb(30, high.videoBitsPerSecond, high.audioBitsPerSecond) > 20);
});

test('stitchAndTrimPcmChunks aligns Beat 1 to sample 0 with exact pre-roll trim and late-start pad', () => {
  const sr = 1000; // 1 sample = 1 ms for exact arithmetic verification
  const c1 = new Float32Array(500).fill(0.25);
  const c2 = new Float32Array(500).fill(0.75);
  // Put an impulse marker at exact t = 1.300s (index 300 in chunk 1)
  c1[300] = 1.0;

  const trimmed = stitchAndTrimPcmChunks(
    [
      { left: c1, right: c1, startTimeSec: 1.0 },
      { left: c2, right: c2, startTimeSec: 1.5 },
    ],
    sr,
    1.3 // Target Beat 1 at 1.300s -> trims 300 samples
  );
  assert.ok(trimmed !== null);
  assert.equal(trimmed.left.length, 700);
  assert.ok(Math.abs(trimmed.durationSec - 0.7) < 0.0001);

  // Late capture start (chunk starts 50ms AFTER downbeat): prepends 50ms silence
  const late = stitchAndTrimPcmChunks(
    [{ left: new Float32Array(400).fill(0.5), right: new Float32Array(400).fill(0.5), startTimeSec: 2.05 }],
    sr,
    2.0
  );
  assert.ok(late !== null);
  assert.equal(late.left.length, 450);
  assert.equal(late.left[0], 0);
  assert.equal(late.left[50], 0.5);

  // A delayed callback must not compress the timeline: the missing samples remain silence.
  const withGap = stitchAndTrimPcmChunks(
    [
      { left: new Float32Array(100).fill(0.25), right: new Float32Array(100).fill(0.25), startTimeSec: 3.0 },
      { left: new Float32Array(100).fill(0.75), right: new Float32Array(100).fill(0.75), startTimeSec: 3.102 },
    ],
    sr,
    3.0
  );
  assert.ok(withGap !== null);
  assert.equal(withGap.left.length, 202);
  assert.equal(withGap.left[100], 0);
  assert.equal(withGap.left[101], 0);
  assert.equal(withGap.left[99], 0);
  assert.equal(withGap.left[102], 0);
  assert.equal(withGap.left[104], 0.75);
  assert.equal(withGap.gapSamples, 2);

  // Overlapping callback blocks are not concatenated twice: the first valid
  // samples remain in place and the overlap is measured in audio frames.
  const withOverlap = stitchAndTrimPcmChunks(
    [
      { left: new Float32Array(100).fill(0.2), right: new Float32Array(100).fill(0.2), startTimeSec: 5.0 },
      { left: new Float32Array(100).fill(0.8), right: new Float32Array(100).fill(0.8), startTimeSec: 5.05 },
    ],
    sr,
    5.0
  );
  assert.ok(withOverlap !== null);
  assert.equal(withOverlap.left.length, 150);
  assert.ok(Math.abs(withOverlap.left[75] - 0.2) < 1e-6);
  assert.ok(Math.abs(withOverlap.left[100] - 0.8) < 1e-6);
  assert.equal(withOverlap.overlapSamples, 50);

  // The exact stop boundary trims the final render quantum instead of extending the take.
  const stopBounded = stitchAndTrimPcmChunks(
    [{ left: new Float32Array(100).fill(0.6), right: new Float32Array(100).fill(0.6), startTimeSec: 6.0 }],
    sr,
    6.0,
    6.04
  );
  assert.ok(stopBounded !== null);
  assert.equal(stopBounded.left.length, 40);

  // If the timestamped capture ends before the requested downbeat, it must fail
  // rather than return unrelated audio from the pre-count.
  const missingDownbeat = stitchAndTrimPcmChunks(
    [{ left: new Float32Array(40).fill(0.4), right: new Float32Array(40).fill(0.4), startTimeSec: 4.0 }],
    sr,
    4.05
  );
  assert.equal(missingDownbeat, null);
});

test('detectPulseLatencyMs accurately detects loopback burst delay and rejects quiet noise', () => {
  const sr = 48000;
  const totalSamples = Math.floor(sr * 0.7);
  const buf = new Float32Array(totalSamples);
  // Subtle ambient room noise (-55 dB)
  for (let i = 0; i < totalSamples; i++) {
    buf[i] = Math.sin(i * 0.1) * 0.0015;
  }

  // Emit at 0.20s, return pulse arrives 84 ms later (at 0.284s)
  const emitOffsetSec = 0.2;
  const trueLatencyMs = 84;
  const pulseStart = Math.floor((emitOffsetSec + trueLatencyMs / 1000) * sr);
  const pulseLen = Math.floor(0.018 * sr);
  for (let i = 0; i < pulseLen; i++) {
    buf[pulseStart + i] += Math.sin((2 * Math.PI * 2200 * i) / sr) * 0.65;
  }

  const res = detectPulseLatencyMs(buf, sr, emitOffsetSec);
  assert.ok(res !== null);
  assert.ok(
    Math.abs(res.latencyMs - trueLatencyMs) <= 4,
    `Expected ~${trueLatencyMs}ms, got ${res.latencyMs}ms`
  );
  assert.ok(res.confidence > 0.7);

  // Pure silence / noise must return null
  const quiet = new Float32Array(totalSamples).fill(0.001);
  assert.equal(detectPulseLatencyMs(quiet, sr, emitOffsetSec), null);
});

test('computeWaveformPeaks, mixTrackWaveforms, and normalizeLoopRange behave accurately', () => {
  const raw = new Float32Array(1000);
  raw[250] = 0.9;
  raw[750] = -0.5;
  const peaks = computeWaveformPeaks(raw, 10);
  assert.equal(peaks.length, 10);
  assert.ok(Math.abs(peaks[2] - 0.9) < 0.001);
  assert.ok(Math.abs(peaks[7] - 0.5) < 0.001);
  assert.equal(peaks[0], 0);

  const mixed = mixTrackWaveforms(
    [
      { peaks, offsetSec: 0, durationSec: 10, audible: true },
      { peaks, offsetSec: 0, durationSec: 10, audible: false }, // muted track ignored
    ],
    10,
    10
  );
  assert.ok(Math.abs(mixed[2] - 0.9) < 0.01);

  const norm = normalizeLoopRange(8.2, 2.4, 10);
  assert.equal(norm.startSec, 2.4);
  assert.equal(norm.endSec, 8.2);

  const clamped = normalizeLoopRange(9.9, 9.95, 10, 0.5);
  assert.equal(clamped.endSec, 10);
  assert.equal(clamped.startSec, 9.5);
});

test('computeCoverCrop applies centered zoom crop accurately', () => {
  const base = computeCoverCrop(1920, 1080, 1280, 720, 1);
  const zoomed = computeCoverCrop(1920, 1080, 1280, 720, 1.5);
  assert.ok(Math.abs(zoomed.sw - base.sw / 1.5) < 0.5);
  assert.ok(Math.abs(zoomed.sh - base.sh / 1.5) < 0.5);
  assert.ok(zoomed.sx > base.sx);
  assert.ok(zoomed.sy > base.sy);
});

test('computeVideoDriftCorrection ignores drift <= 40ms and corrects drift > 40ms with syncOffsetMs', () => {
  // Within 40ms threshold -> null (no seek jitter)
  assert.equal(computeVideoDriftCorrection(2.0, 0, 10, 2.025, 0.04), null);
  assert.equal(computeVideoDriftCorrection(2.0, 0, 10, 1.965, 0.04), null);

  // Exceeds 40ms threshold -> returns exact expected mediaTimeSec
  const fixedLate = computeVideoDriftCorrection(2.0, 0, 10, 1.93, 0.04);
  assert.ok(fixedLate !== null && Math.abs(fixedLate - 2.0) < 0.0001);

  // Respects negative syncOffsetMs (-100ms -> clip plays 0.1s ahead: expected 2.1s)
  const fixedNeg = computeVideoDriftCorrection(2.0, -100, 10, 2.02, 0.04);
  assert.ok(fixedNeg !== null && Math.abs(fixedNeg - 2.1) < 0.0001);

  // Respects positive syncOffsetMs (+150ms -> clip delayed 0.15s: at t=0.05 not started yet -> null)
  assert.equal(computeVideoDriftCorrection(0.05, 150, 10, 0, 0.04), null);
  const fixedPos = computeVideoDriftCorrection(2.0, 150, 10, 2.0, 0.04);
  assert.ok(fixedPos !== null && Math.abs(fixedPos - 1.85) < 0.0001);
});




test('analyzeReferenceTempo detects the guide BPM and returns a beat grid for overdub click-follow', () => {
  const sampleRate = 10000;
  const durationSec = 24;
  const samples = new Float32Array(sampleRate * durationSec);
  const firstBeatSec = 0.12;
  const beatIntervalSec = 0.5;

  for (let beatTime = firstBeatSec; beatTime < durationSec; beatTime += beatIntervalSec) {
    const start = Math.floor(beatTime * sampleRate);
    const pulseLength = Math.floor(sampleRate * 0.018);
    for (let i = 0; i < pulseLength && start + i < samples.length; i++) {
      const envelope = 1 - i / pulseLength;
      samples[start + i] += Math.sin((2 * Math.PI * 1800 * i) / sampleRate) * 0.8 * envelope;
    }
  }

  const fakeBuffer = {
    sampleRate,
    length: samples.length,
    duration: durationSec,
    numberOfChannels: 1,
    getChannelData: () => samples,
  } as unknown as AudioBuffer;

  const analysis = analyzeReferenceTempo(fakeBuffer);
  assert.ok(analysis, 'A clear periodic reference should produce a tempo analysis');
  assert.ok(Math.abs(analysis.bpm - 120) <= 1.5, `Expected about 120 BPM, got ${analysis.bpm}`);
  assert.ok(analysis.confidence >= 0.16, `Expected usable confidence, got ${analysis.confidence}`);
  assert.ok(analysis.beatTimesSec.length >= 40);
  assert.ok(Math.abs(analysis.phaseOffsetSec - firstBeatSec) <= 0.06);
});

test('analyzeReferenceTempo resolves common half-time autocorrelation locks', () => {
  const sampleRate = 10000;
  for (const expectedBpm of [110, 140, 160]) {
    const durationSec = 24;
    const samples = new Float32Array(sampleRate * durationSec);
    const beatIntervalSec = 60 / expectedBpm;
    for (let beatTime = 0.14; beatTime < durationSec; beatTime += beatIntervalSec) {
      const start = Math.floor(beatTime * sampleRate);
      const pulseLength = Math.floor(sampleRate * 0.018);
      for (let i = 0; i < pulseLength && start + i < samples.length; i++) {
        const envelope = 1 - i / pulseLength;
        samples[start + i] += Math.sin((2 * Math.PI * 1800 * i) / sampleRate) * 0.8 * envelope;
      }
    }
    const fakeBuffer = {
      sampleRate,
      length: samples.length,
      duration: durationSec,
      numberOfChannels: 1,
      getChannelData: () => samples,
    } as unknown as AudioBuffer;
    const analysis = analyzeReferenceTempo(fakeBuffer);
    assert.ok(analysis, `A clear ${expectedBpm} BPM pulse should be detected`);
    assert.ok(
      Math.abs(analysis.bpm - expectedBpm) <= 3,
      `Expected ${expectedBpm} BPM, got ${analysis.bpm}`
    );
  }
});

test('analyzeReferenceTempo follows gradual tempo changes instead of freezing one BPM', () => {
  const sampleRate = 10000;
  const durationSec = 24;
  const samples = new Float32Array(sampleRate * durationSec);
  const expectedBeatTimes: number[] = [];
  let beatTime = 0.12;
  let beatIndex = 0;

  while (beatTime < durationSec) {
    expectedBeatTimes.push(beatTime);
    const start = Math.floor(beatTime * sampleRate);
    const pulseLength = Math.floor(sampleRate * 0.018);
    for (let i = 0; i < pulseLength && start + i < samples.length; i++) {
      const envelope = 1 - i / pulseLength;
      samples[start + i] += Math.sin((2 * Math.PI * 1800 * i) / sampleRate) * 0.8 * envelope;
    }
    beatTime += 0.48 + beatIndex * 0.00085;
    beatIndex++;
  }

  const fakeBuffer = {
    sampleRate,
    length: samples.length,
    duration: durationSec,
    numberOfChannels: 1,
    getChannelData: () => samples,
  } as unknown as AudioBuffer;

  const analysis = analyzeReferenceTempo(fakeBuffer);
  assert.ok(analysis, 'A clear but gradually changing pulse should be tracked');
  const count = Math.min(expectedBeatTimes.length, analysis.beatTimesSec.length);
  const errors = Array.from({ length: count }, (_, index) =>
    Math.abs(expectedBeatTimes[index] - analysis.beatTimesSec[index])
  );
  assert.ok(Math.max(...errors) < 0.06, 'The beat grid should remain close to the changing reference');
});


test('new and reset mixes default to mono with pan centered', () => {
  const mix = createDefaultMixSettings();
  assert.equal(mix.pan, 0);
  assert.equal(mix.stereoInput, false);
});

import { compositionTiles, outputAspect } from './exportComposition';
import { createDefaultExportVisual, createInitialTracks } from '../types/studio';

test('composition layouts cover all recorded tracks with nonoverlapping in-bounds tiles', () => {
  const tracks=createInitialTracks();
  for(const aspect of ['16:9','9:16','1:1'] as const) for(const resolution of ['480p','720p','1440p'] as const) for(const n of [1,2,3,4,5,6,7,8]) for(const layout of ['balanced','focus','strip'] as const) {
    const active=tracks.map((t,i)=>({...t,videoUrl:i<n?'blob:test':null,durationSec:i<n?1:0}));
    const visual={...createDefaultExportVisual(),layout,gapPx:14,featuredTrackId:n-1};
    const {width,height}=getExportDimensions(aspect,resolution);
    const tiles=compositionTiles(active,8,aspect,width,height,visual);
    assert.equal(tiles.length,n);assert.equal(new Set(tiles.map(t=>t.track?.id)).size,n);
    if(layout==='focus')assert.equal(tiles[0].track?.id,n-1);
    for(const t of tiles){assert.ok(t.x>=0&&t.y>=0&&t.width>0&&t.height>0&&t.x+t.width<=width&&t.y+t.height<=height);}
    for(let a=0;a<tiles.length;a++)for(let b=a+1;b<tiles.length;b++){const x=tiles[a],y=tiles[b];assert.ok(x.x+x.width<=y.x||y.x+y.width<=x.x||x.y+x.height<=y.y||y.y+y.height<=x.y);}
  }
});
test('export aspect independent from studio and original layout retains slots',()=>{
  const visual={...createDefaultExportVisual(),layout:'original' as const,outputAspect:'1:1' as const,hideEmpty:false};
  assert.equal(outputAspect('9:16',visual),'1:1');assert.deepEqual(getExportDimensions('1:1','1080p'),{width:1080,height:1080});
  const tiles=compositionTiles(createInitialTracks(),4,'1:1',1080,1080,visual);assert.equal(tiles.length,4);
});

test('overdub at a timeline cursor uses the same clip start in playback, export and video drift', () => {
  const start=2.5, dur=4;
  assert.equal(computePlaybackStartOffset(0, 0, dur, 0, start).delayBeforePlaySec,start);
  assert.equal(computePlaybackStartOffset(3.5, 0, dur, 0, start).mediaTimeSec,1);
  assert.equal(computeVideoDriftCorrection(1,0,dur,0,0.04,start),null);
  assert.equal(computeVideoDriftCorrection(3.5,0,dur,0,0.04,start),1);
});

import { cameras, sessionChannels, migrateBacking, chooseTempoTrack, prepareBacking } from './backingTracks';
import { scaleGrid } from './musicClient';

test('old stems leave all camera slots free and remain available at every grid size',()=>{
 const base=createInitialTracks();const mock={duration:20} as AudioBuffer;
 const old=base.map((t,i)=>({...t,name:['Lead Vocals','Backing Vocals','2 Drums','Bass','Keyboard','Percussion','Synth','Other'][i],audioOnly:true,blob:new Blob(['a']),videoUrl:'blob:'+i,audioBuffer:mock,durationSec:20}));
 const all=migrateBacking(old,base);assert.equal(all.length,16);assert.equal(cameras(all,4).filter(t=>t.blob).length,0);assert.equal(cameras(all,8).filter(t=>t.blob).length,0);assert.equal(sessionChannels(all,1).length,9);assert.equal(sessionChannels(all,8).length,16);assert.equal(chooseTempoTrack(all)?.name,'2 Drums');
 assert.equal(new Set(all.map(t=>t.id)).size,16);
});
test('a muted drum guide remains tempo master; manual and MIDI grids override it',()=>{
 const base=createInitialTracks();const audioBuffer={duration:20} as AudioBuffer;const grid={bpm:120,confidence:1,beatIntervalSec:.5,phaseOffsetSec:0,beatTimesSec:[0,.5,1,1.5]};
 const original={...base[0],id:8,name:'Original',audioOnly:true,audioBuffer,referenceInfo:{midi:false,grid}};
 const drums={...base[1],id:9,name:'Batería',audioOnly:true,audioBuffer,mix:{...base[1].mix,muted:true}};
 const vocal={...base[2],id:10,name:'Lead Vocals',audioOnly:true,audioBuffer};
 assert.equal(chooseTempoTrack([vocal,original,drums])?.id,9);
 assert.equal(chooseTempoTrack([vocal,{...original,referenceInfo:{midi:true,grid}},drums])?.id,8);
 assert.equal(chooseTempoTrack([vocal,{...original,referenceInfo:{midi:false,grid,source:'manual'}},drums])?.id,8);
 assert.equal(chooseTempoTrack([vocal]),undefined);
 assert.deepEqual(scaleGrid(grid,.5).beatTimesSec,[0,1]);assert.deepEqual(scaleGrid(grid,2).beatTimesSec,[0,.25,.5,.75,1,1.25,1.5]);
});
test('reference import preserves recorded camera data and does not consume camera slots',async()=>{
 const base=createInitialTracks();const kept={...base[0],blob:new Blob(['recorded']),videoUrl:'blob:take',source:'recorded' as const};base[0]=kept;
 const buffer={duration:12,numberOfChannels:2} as AudioBuffer,grid={bpm:120,confidence:.6,beatIntervalSec:.5,phaseOffsetSec:0,beatTimesSec:[0,.5,1]};
 const deps={defaults:createInitialTracks,decode:async(f:File,asGuide:boolean)=>({name:f.name,buffer,blob:f,referenceInfo:asGuide?{midi:false,grid}:undefined}),analyze:()=>grid,wav:()=>new Blob(),music:async()=>({grid,files:[],memoryMode:undefined,estimatedBytes:undefined})};
 const original=await prepareBacking([new File(['x'],'song.wav')],true,base,deps,()=>{},false);
 assert.equal(original.next[0],kept);assert.equal(original.next[8].audioOnly,true);
 const stems=await prepareBacking([new File(['x'],'Vocals.wav'),new File(['x'],'Drums.wav')],false,original.next,deps,()=>{},false);
 assert.equal(stems.next[0],kept);assert.equal(stems.next[8].mix.muted,true);assert.equal(chooseTempoTrack(stems.next)?.name,'Drums');assert.equal(cameras(stems.next,4).filter(t=>t.blob).length,1);
});

import {exportRange,visualPlan,captureVideoTrim} from './avRange';
const avTake=(start:number,duration:number,audioOnly=false)=>({id:1,name:'test',videoUrl:'blob:test',startSec:start,durationSec:duration,audioOnly,trimStartSec:0,audioBuffer:{} as AudioBuffer,mix:{syncOffsetMs:0}} as import('../types/studio').TrackState);
test('export: only captured interval even with long guide',()=>{
 const takes=[avTake(60,30),avTake(0,190,true)];assert.deepEqual(exportRange(takes,190),{start:60,end:90,duration:30});assert.deepEqual(exportRange(takes,190,'full'),{start:0,end:190,duration:190});
});
test('export: trimmed takes, silent gaps and offsets',()=>{
 const a=avTake(60,30);a.clipRegions=[{start:5,end:15,fadeIn:0,fadeOut:0}];a.mix.syncOffsetMs=100;
 assert.deepEqual(exportRange([a,avTake(80,10)],190),{start:65.1,end:90,duration:24.900000000000006});
 assert.deepEqual(exportRange([avTake(0,190,true)],190),{start:0,end:190,duration:190});
 a.clipRegions=[];assert.deepEqual(exportRange([a],190),{start:0,end:0,duration:0});
});
test('video-only advance preserves PCM plan and range',()=>{
 const t=avTake(60,30);t.trimStartSec=.1;t.mix.videoAdvanceMs=200;assert.ok(Math.abs(visualPlan(61,t).mediaTimeSec-1.3)<1e-9);assert.equal(exportRange([t],190).start,60);t.mix.videoAdvanceMs=-300;assert.ok(Math.abs(visualPlan(60,t).delayBeforePlaySec-.2)<1e-9);assert.equal(captureVideoTrim(false,.1),0);assert.ok(Math.abs(captureVideoTrim(true,.1)-.12)<1e-9);
});

import {matchRecordedAudio} from './avAlign';
function sampleTrack(data:Float32Array,rate=8000){return {duration:data.length/rate,sampleRate:rate,length:data.length,numberOfChannels:1,getChannelData:()=>data} as unknown as AudioBuffer;}
test('A/V alignment recovers a known positive recorder pre-roll without moving PCM',()=>{
 const rate=8000,pcm=new Float32Array(rate*4);let seed=123456;
 for(let i=0;i<pcm.length;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;let t=i/rate;let env=([.21,.72,1.51,2.17,3.62].reduce((v,c)=>v+Math.exp(-Math.pow((t-c)/.028,2)),0));pcm[i]=(seed/4294967296-.5)*env*.7;}
 const original=pcm.slice(),encoded=new Float32Array(pcm.length+rate);encoded.set(pcm,Math.round(rate*.312));const m=matchRecordedAudio(sampleTrack(pcm),sampleTrack(encoded));assert.ok(m);assert.ok(Math.abs(m.offsetSec-.312)<.004);assert.deepEqual(pcm,original);
 const negative=matchRecordedAudio(sampleTrack(pcm),sampleTrack(pcm.slice(Math.round(rate*.12))));assert.ok(negative);assert.ok(Math.abs(negative.offsetSec+.12)<.004);
});
test('A/V match refuses silence and ambiguous signals',()=>{const zero=sampleTrack(new Float32Array(32000));assert.equal(matchRecordedAudio(zero,zero),null);});
test('signed measured image trim preserves musical interval',()=>{const t=avTake(60,30);t.trimStartSec=-.125;assert.ok(Math.abs(visualPlan(61,t).mediaTimeSec-.875)<1e-8);assert.equal(exportRange([t],190).duration,30);});
import {countInPhase} from './avAlign';
test('count-in shares the phase of a manually selected cursor and the beat map',()=>{assert.equal(countInPhase(60,.5),0);assert.ok(Math.abs(countInPhase(60.2,.5)-.3)<1e-8);assert.ok(Math.abs(countInPhase(60.2,.5,[59.5,60,60.5])- .3)<1e-8);assert.equal(countInPhase(60.503,.5,[60,60.5,61]),0);});

import {swapTiles,hasVisualContent,reorderComposition} from './exportComposition';
test('export omits empty camera slots and deleted regions, preserves audio guides, and shares requested order across layouts',()=>{const t=createInitialTracks().slice(0,4).map((x,i)=>({...x,videoUrl:i<3?'blob:test':null,durationSec:i<3?2:0,clipRegions:i===1?[]:undefined}));const guide={...t[0],id:8,audioOnly:true};const tracks=[...t,guide];const v={...createDefaultExportVisual(),layout:'original' as const};assert.equal(hasVisualContent(t[1]),false);assert.deepEqual(compositionTiles(tracks,4,'16:9',1280,720,v).map(x=>x.track?.id),[0,2]);const order=swapTiles(tracks,v,0,2);assert.deepEqual(compositionTiles(tracks,4,'16:9',1280,720,{...v,tileOrder:order}).map(x=>x.track?.id),[2,0]);assert.equal(compositionTiles(tracks,4,'16:9',1280,720,{...v,hideEmpty:false}).length,4);assert.equal(tracks.length,5);});

test('reordering focused composition swaps the visible tiles including the featured performer',()=>{const tracks=createInitialTracks().slice(0,4).map(t=>({...t,videoUrl:'blob:test',durationSec:2}));const v={...createDefaultExportVisual(),layout:'focus' as const,featuredTrackId:2};const tiles=compositionTiles(tracks,4,'16:9',1280,720,v);assert.deepEqual(tiles.map(t=>t.track?.id),[2,0,1,3]);const patch=reorderComposition(tiles,tracks,v,2,1);assert.deepEqual(compositionTiles(tracks,4,'16:9',1280,720,{...v,...patch}).map(t=>t.track?.id),[1,0,2,3]);});
