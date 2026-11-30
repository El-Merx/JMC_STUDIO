export interface PulseCalibrationResult {
  latencyMs: number;
  confidence: number; // 0..1 signal-to-noise ratio score
  peakAmplitude: number;
}

/**
 * Pure loopback pulse detector used by the automatic audio latency calibrator.
 * Compares pre-pulse ambient noise floor against short windowed RMS envelopes
 * after `emitOffsetSec` to pinpoint the exact onset of the returning pulse.
 */
export function detectPulseLatencyMs(
  samples: Float32Array,
  sampleRate: number,
  emitOffsetSec: number,
  minLatencyMs: number = 12,
  maxLatencyMs: number = 350
): PulseCalibrationResult | null {
  if (samples.length === 0 || sampleRate <= 0) return null;

  const emitIdx = Math.floor(emitOffsetSec * sampleRate);
  const searchStart = Math.max(0, emitIdx + Math.floor((minLatencyMs / 1000) * sampleRate));
  const searchEnd = Math.min(
    samples.length,
    emitIdx + Math.floor((maxLatencyMs / 1000) * sampleRate)
  );

  if (searchEnd - searchStart < Math.floor(sampleRate * 0.01)) {
    return null;
  }

  // Measure ambient noise floor in the pre-pulse quiet region
  const baselineEnd = Math.max(0, Math.min(samples.length, emitIdx - Math.floor(sampleRate * 0.02)));
  let noiseSumSq = 0;
  let noisePeak = 0;
  for (let i = 0; i < baselineEnd; i++) {
    const v = Math.abs(samples[i]);
    noiseSumSq += v * v;
    if (v > noisePeak) noisePeak = v;
  }
  const noiseRms = baselineEnd > 0 ? Math.sqrt(noiseSumSq / baselineEnd) : 0.002;

  // Slide a 4ms RMS window across the search zone to find the peak energy burst
  const winLen = Math.max(8, Math.floor(sampleRate * 0.004));
  const hop = Math.max(2, Math.floor(winLen / 4));

  let maxWindowRms = 0;
  let bestWindowStart = -1;
  let peakAmplitude = 0;

  for (let start = searchStart; start + winLen <= searchEnd; start += hop) {
    let sumSq = 0;
    let localPeak = 0;
    for (let j = 0; j < winLen; j++) {
      const s = Math.abs(samples[start + j]);
      sumSq += s * s;
      if (s > localPeak) localPeak = s;
    }
    const rms = Math.sqrt(sumSq / winLen);
    if (rms > maxWindowRms) {
      maxWindowRms = rms;
      bestWindowStart = start;
      peakAmplitude = localPeak;
    }
  }

  const minRequiredRms = Math.max(0.015, noiseRms * 3.2);
  if (bestWindowStart < 0 || maxWindowRms < minRequiredRms) {
    return null;
  }

  // Walk slightly backward from the peak window to locate the leading edge (35% of peak RMS)
  const onsetThreshold = Math.max(noiseRms * 2.5, maxWindowRms * 0.35);
  let onsetIdx = bestWindowStart;
  const maxBacktrack = Math.floor(sampleRate * 0.02);
  const earliestCheck = Math.max(searchStart, bestWindowStart - maxBacktrack);

  for (let pos = bestWindowStart; pos >= earliestCheck; pos -= hop) {
    let sumSq = 0;
    for (let j = 0; j < winLen && pos + j < samples.length; j++) {
      const s = samples[pos + j];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / winLen);
    if (rms >= onsetThreshold) {
      onsetIdx = pos;
    } else {
      break;
    }
  }

  const latencyMs = Math.round(((onsetIdx - emitIdx) / sampleRate) * 1000);
  if (latencyMs < minLatencyMs || latencyMs > maxLatencyMs) {
    return null;
  }

  const snr = maxWindowRms / Math.max(0.0005, noiseRms);
  const confidence = Math.min(1, Math.max(0.1, (snr - 2) / 14));

  return {
    latencyMs,
    confidence: Number(confidence.toFixed(2)),
    peakAmplitude: Number(peakAmplitude.toFixed(3)),
  };
}
