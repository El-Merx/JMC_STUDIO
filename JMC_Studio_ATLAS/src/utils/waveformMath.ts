export interface TrackWaveformInput {
  peaks: Float32Array;
  offsetSec: number;
  durationSec: number;
  audible: boolean;
}

/**
 * Downsamples a raw Float32 PCM channel into normalized peak amplitude buckets (0..1)
 * for high-FPS canvas waveform rendering.
 */
export function computeWaveformPeaks(
  channelData: Float32Array,
  bucketCount: number
): Float32Array {
  const safeBuckets = Math.max(1, Math.floor(bucketCount));
  const out = new Float32Array(safeBuckets);
  if (channelData.length === 0) return out;

  const samplesPerBucket = channelData.length / safeBuckets;
  for (let b = 0; b < safeBuckets; b++) {
    const start = Math.floor(b * samplesPerBucket);
    const end = Math.min(channelData.length, Math.max(start + 1, Math.floor((b + 1) * samplesPerBucket)));
    let peak = 0;
    // Stride large buckets to stay instantaneous even on 3-minute 48kHz takes
    const stride = Math.max(1, Math.floor((end - start) / 64));
    for (let i = start; i < end; i += stride) {
      const abs = Math.abs(channelData[i]);
      if (abs > peak) peak = abs;
    }
    out[b] = Math.min(1, peak);
  }
  return out;
}

/**
 * Mixes multiple aligned track peak envelopes into a single master timeline waveform,
 * honoring per-track latency offsets (`offsetSec`) and mute/solo audibility.
 */
export function mixTrackWaveforms(
  tracks: TrackWaveformInput[],
  totalDurationSec: number,
  bucketCount: number
): Float32Array {
  const safeBuckets = Math.max(1, Math.floor(bucketCount));
  const mixed = new Float32Array(safeBuckets);
  if (totalDurationSec <= 0 || tracks.length === 0) return mixed;

  let maxVal = 0;
  for (const track of tracks) {
    if (!track.audible || track.peaks.length === 0 || track.durationSec <= 0) continue;
    for (let b = 0; b < safeBuckets; b++) {
      const timelineSec = (b / safeBuckets) * totalDurationSec;
      const trackSec = timelineSec - track.offsetSec;
      if (trackSec < 0 || trackSec >= track.durationSec) continue;
      const srcIdx = Math.min(
        track.peaks.length - 1,
        Math.floor((trackSec / track.durationSec) * track.peaks.length)
      );
      mixed[b] += track.peaks[srcIdx];
      if (mixed[b] > maxVal) maxVal = mixed[b];
    }
  }

  if (maxVal > 1) {
    for (let b = 0; b < safeBuckets; b++) {
      mixed[b] = Math.min(1, mixed[b] / maxVal);
    }
  }
  return mixed;
}

/**
 * Ensures Loop A–B markers stay strictly ordered, clamped inside `[0, totalDurationSec]`,
 * and separated by at least `minSpanSec`.
 */
export function normalizeLoopRange(
  startSec: number,
  endSec: number,
  totalDurationSec: number,
  minSpanSec: number = 0.4
): { startSec: number; endSec: number } {
  const dur = Math.max(0, totalDurationSec);
  if (dur <= 0) return { startSec: 0, endSec: 0 };

  let a = Math.min(dur, Math.max(0, Math.min(startSec, endSec)));
  let b = Math.min(dur, Math.max(0, Math.max(startSec, endSec)));

  if (b - a < minSpanSec) {
    if (a + minSpanSec <= dur) {
      b = a + minSpanSec;
    } else {
      b = dur;
      a = Math.max(0, dur - minSpanSec);
    }
  }

  return {
    startSec: Number(a.toFixed(3)),
    endSec: Number(b.toFixed(3)),
  };
}
