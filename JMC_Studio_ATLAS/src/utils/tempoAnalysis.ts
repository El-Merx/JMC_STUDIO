export interface MidiMeterBeat { beat:number; numerator:number; denominator:number; bar:number; quarterBpm:number; }
export type MeterBeatGrid = number[] & {meterBeats?: MidiMeterBeat[]};
export function midiMeterAt(times:readonly number[], meters:readonly MidiMeterBeat[]|undefined, position:number):MidiMeterBeat|undefined {
 if(!meters?.length||meters.length!==times.length)return undefined;
 let lo=0,hi=times.length;while(lo<hi){const mid=(lo+hi)>>1;if(times[mid]<=position+.000001)lo=mid+1;else hi=mid;}
 return meters[Math.max(0,lo-1)];
}

export interface PlannedMetronomeClick {
  timeSec: number;
  beatIndex: number;
  beatInBar: number;
  beatsPerBar: number;
  bar: number;
  numerator: number;
  denominator: number;
  quarterBpm: number;
  isAccent: boolean;
  freq: number;
}

/**
 * F02: Safely pairs beat times with per-beat metric metadata after applying guide offset/trim/clickOffset,
 * guaranteeing monotonic finite times without ever silently dropping `meterBeats`.
 */
export function buildPairedMetricGrid(
  beatTimesSec: readonly number[],
  meterBeats?: readonly MidiMeterBeat[],
  shiftSec: number = 0
): MeterBeatGrid | null {
  if (!beatTimesSec || beatTimesSec.length < 2) return null;
  const hasMeters = Boolean(meterBeats && meterBeats.length === beatTimesSec.length);
  const times: number[] = [];
  const meters: MidiMeterBeat[] = [];
  for (let i = 0; i < beatTimesSec.length; i++) {
    const t = beatTimesSec[i] + shiftSec;
    if (!Number.isFinite(t)) continue;
    if (times.length > 0 && t <= times[times.length - 1]) continue;
    times.push(t);
    if (hasMeters && meterBeats) meters.push(meterBeats[i]);
  }
  if (times.length < 2) return null;
  const out = times as MeterBeatGrid;
  if (hasMeters && meters.length === times.length) {
    out.meterBeats = meters;
  }
  return out;
}

/**
 * F02: Deterministic click event planner over a metric grid (used for verification & scheduling parity).
 * Respects variable time signatures (e.g. 3/4 -> 4/4 accents at 0, 3, 7, 11...), 6/8 compound accents,
 * tempo changes on bar/beat boundaries, seek position, and window end.
 */
export function planMetricMetronomeEvents(
  grid: MeterBeatGrid,
  fromSec: number = 0,
  toSec: number = Number.POSITIVE_INFINITY,
  fallbackNumerator: number = 4,
  fallbackDenominator: number = 4,
  fallbackBpm: number = 120
): PlannedMetronomeClick[] {
  const events: PlannedMetronomeClick[] = [];
  const meters = grid.meterBeats?.length === grid.length ? grid.meterBeats : undefined;
  let idx = 0;
  while (idx < grid.length && grid[idx] < fromSec - 0.006) idx++;
  for (; idx < grid.length; idx++) {
    const t = grid[idx];
    if (t > toSec + 1e-6) break;
    const m = meters?.[idx];
    const numerator = m?.numerator ?? fallbackNumerator;
    const denominator = m?.denominator ?? fallbackDenominator;
    const beatInBar = m ? m.beat : ((idx % numerator) + numerator) % numerator;
    const isCompound68 = numerator === 6 && denominator === 8;
    const isAccent = beatInBar === 0;
    const freq = isAccent ? 1320 : isCompound68 && beatInBar === 3 ? 990 : 880;
    events.push({
      timeSec: t,
      beatIndex: idx,
      beatInBar,
      beatsPerBar: numerator,
      bar: m?.bar ?? Math.floor(idx / numerator) + 1,
      numerator,
      denominator,
      quarterBpm: m?.quarterBpm ?? fallbackBpm,
      isAccent,
      freq,
    });
  }
  return events;
}
export interface ReferenceTempoAnalysis {
  meter?:string;
  meterBeats?:MidiMeterBeat[];
  downbeatsSec?:number[];
  /** Estimated quarter-note tempo, in beats per minute. */
  bpm: number;
  /** 0..1 confidence derived from periodicity and signal strength. */
  confidence: number;
  /** False when an external beat map provides no calibrated confidence score. */
  confidenceMeasured?: boolean;
  /** Beat locations on the reference track's own timeline, in seconds. */
  beatTimesSec: number[];
  /** Median detected beat spacing, in seconds. */
  beatIntervalSec: number;
  /** First detected beat location relative to the start of the reference. */
  phaseOffsetSec: number;
}

const analysisCache = new WeakMap<AudioBuffer, ReferenceTempoAnalysis | null>();

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Analyses up to five minutes of a guide AudioBuffer and returns an estimated
 * beat grid. This is intentionally a guide, not a destructive time-stretch:
 * the reference recording is never sped up, slowed down, or re-sampled.
 *
 * The grid is built from transient energy, then each predicted beat is gently
 * nudged toward a nearby onset. That lets the click follow small tempo changes
 * in a live performance instead of running forever at one fixed BPM.
 */
export function analyzeReferenceTempo(
  buffer: AudioBuffer,
  options: { minBpm?: number; maxBpm?: number; maxAnalysisSec?: number } = {}
): ReferenceTempoAnalysis | null {
  const cached = analysisCache.get(buffer);
  if (cached !== undefined) return cached;

  const minBpm = Math.max(40, options.minBpm ?? 50);
  const maxBpm = Math.min(240, options.maxBpm ?? 220);
  const maxAnalysisSec = Math.max(10, options.maxAnalysisSec ?? 300);
  const sampleRate = buffer.sampleRate;
  const channelCount = Math.max(1, buffer.numberOfChannels);
  const sampleCount = Math.min(
    buffer.length,
    Math.floor(sampleRate * maxAnalysisSec)
  );

  if (
    !Number.isFinite(sampleRate) ||
    sampleRate < 8000 ||
    sampleCount < sampleRate * 4 ||
    channelCount < 1
  ) {
    analysisCache.set(buffer, null);
    return null;
  }

  const channels = Array.from({ length: channelCount }, (_, channel) =>
    buffer.getChannelData(channel)
  );
  const hopSamples = Math.max(128, Math.round(sampleRate * 0.01));
  const hopSec = hopSamples / sampleRate;
  const windowSamples = Math.min(hopSamples * 2, sampleCount);
  const frameCount = Math.floor((sampleCount - windowSamples) / hopSamples);
  if (frameCount < 300) {
    analysisCache.set(buffer, null);
    return null;
  }

  // Short-window RMS envelope. A positive energy rise acts as a lightweight
  // onset detector and works well for drums, strummed instruments and accents.
  const energy = new Float64Array(frameCount);
  for (let frame = 0; frame < frameCount; frame++) {
    const start = frame * hopSamples;
    let sumSq = 0;
    for (let i = 0; i < windowSamples; i++) {
      let mono = 0;
      for (let channel = 0; channel < channelCount; channel++) {
        mono += channels[channel][start + i] || 0;
      }
      mono /= channelCount;
      sumSq += mono * mono;
    }
    energy[frame] = Math.sqrt(sumSq / windowSamples);
  }

  const onset = new Float64Array(frameCount);
  let onsetPeak = 0;
  let onsetEnergy = 0;
  for (let i = 1; i < frameCount; i++) {
    // Log compression prevents one loud hit from hiding quieter beat markers.
    const current = Math.log1p(energy[i] * 80);
    const previous = Math.log1p(energy[i - 1] * 80);
    const rise = Math.max(0, current - previous);
    // A small part of the absolute envelope keeps legato but rhythmically
    // pulsing material usable when it has no sharp attacks.
    const value = rise + Math.max(0, current - 0.02) * 0.025;
    onset[i] = value;
    onsetPeak = Math.max(onsetPeak, value);
    onsetEnergy += value;
  }

  if (onsetPeak < 0.002 || onsetEnergy < 0.15) {
    analysisCache.set(buffer, null);
    return null;
  }

  const mean = onsetEnergy / frameCount;
  const centered = new Float64Array(frameCount);
  let totalVariance = 0;
  for (let i = 0; i < frameCount; i++) {
    centered[i] = onset[i] - mean;
    totalVariance += centered[i] * centered[i];
  }
  if (totalVariance < 1e-8) {
    analysisCache.set(buffer, null);
    return null;
  }

  const minLag = Math.max(1, Math.floor(60 / (maxBpm * hopSec)));
  const maxLag = Math.min(
    Math.floor(60 / (minBpm * hopSec)),
    Math.floor(frameCount / 3)
  );
  const correlation = new Float64Array(maxLag + 1);
  let bestLag = 0;
  let bestScore = -Infinity;
  let secondScore = -Infinity;

  // Normalized autocorrelation over plausible beat intervals.
  for (let lag = minLag; lag <= maxLag; lag++) {
    let cross = 0;
    let leftEnergy = 0;
    let rightEnergy = 0;
    for (let i = lag; i < frameCount; i++) {
      const a = centered[i];
      const b = centered[i - lag];
      cross += a * b;
      leftEnergy += a * a;
      rightEnergy += b * b;
    }
    const score = leftEnergy > 0 && rightEnergy > 0
      ? cross / Math.sqrt(leftEnergy * rightEnergy)
      : 0;
    correlation[lag] = score;
    if (score > bestScore) {
      secondScore = bestScore;
      bestScore = score;
      bestLag = lag;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }

  if (bestLag <= 0 || bestScore < 0.045) {
    analysisCache.set(buffer, null);
    return null;
  }

  // Autocorrelation often locks to every second or third beat (half-time) even
  // when the recording contains a clear pulse on each beat. Test shorter
  // harmonic candidates and prefer a musically useful 80..190 BPM pulse when
  // its periodicity is nearly as strong as the slower candidate. A genuine
  // slow track will not have the same correlation at the shorter interval.
  let selectedLag = bestLag;
  for (const divisor of [2, 3, 4]) {
    const candidateLag = Math.round(bestLag / divisor);
    if (candidateLag < minLag || candidateLag > maxLag) continue;
    const candidateBpm = 60 / (candidateLag * hopSec);
    if (candidateBpm < 80 || candidateBpm > 220) continue;
    const candidateScore = correlation[candidateLag] ?? 0;
    if (candidateScore >= Math.max(0.42, bestScore * 0.55) && candidateLag < selectedLag) {
      selectedLag = candidateLag;
    }
  }

  const periodFrames = selectedLag;
  const periodSec = periodFrames * hopSec;

  // Determine phase from the opening bars rather than the full song. A live
  // drummer can gradually push or relax the tempo, so averaging phase over the
  // entire file would smear the start point and misplace Beat 1.
  let bestPhase = -1;
  // Prefer the first clear transient as the first beat. This preserves an intro
  // or leading silence instead of forcing the click to begin at t=0.
  const phaseSearchEnd = Math.min(frameCount, Math.round(12 / hopSec));
  const firstOnsetThreshold = Math.max(onsetPeak * 0.055, mean * 1.5);
  for (let frame = 1; frame < phaseSearchEnd; frame++) {
    if (onset[frame] >= firstOnsetThreshold) {
      bestPhase = frame;
      break;
    }
  }

  // If the opening is too soft to identify a first transient, fall back to a
  // periodic phase estimate over the opening bars, not the entire performance.
  if (bestPhase < 0) {
    bestPhase = 0;
    let bestPhaseScore = -Infinity;
    const phaseWindowFrames = Math.min(frameCount, Math.round(16 / hopSec));
    for (let phase = 0; phase < periodFrames; phase++) {
      let score = 0;
      let count = 0;
      for (let frame = phase; frame < phaseWindowFrames; frame += periodFrames) {
        score += onset[frame];
        count++;
      }
      const normalized = count > 0 ? score / Math.sqrt(count) : 0;
      if (normalized > bestPhaseScore) {
        bestPhaseScore = normalized;
        bestPhase = phase;
      }
    }
  }

  // Follow the detected beats recursively. Each new beat is predicted from the
  // previous one, then adjusted toward a nearby transient. A slow smoothing
  // loop follows live tempo changes without snapping to off-beat fills.
  const searchRadius = Math.max(2, Math.min(9, Math.round(periodFrames * 0.16)));
  const rawBeatFrames: number[] = [];
  let adaptivePeriodFrames = periodFrames;
  let predictedFrame = bestPhase;
  while (predictedFrame < frameCount) {
    const predicted = Math.round(predictedFrame);
    let bestFrame = predicted;
    let bestOnset = onset[predicted] ?? 0;
    const from = Math.max(0, predicted - searchRadius);
    const to = Math.min(frameCount - 1, predicted + searchRadius);
    for (let frame = from; frame <= to; frame++) {
      if (onset[frame] > bestOnset) {
        bestOnset = onset[frame];
        bestFrame = frame;
      }
    }
    // Ignore weak local peaks; keep the predicted beat when this part has no
    // clear transient (for example, a sustained vocal or pad).
    const refined = bestOnset >= Math.max(onsetPeak * 0.055, mean * 1.8)
      ? bestFrame
      : predicted;
    rawBeatFrames.push(refined);

    if (rawBeatFrames.length > 1) {
      const observedInterval = refined - rawBeatFrames[rawBeatFrames.length - 2];
      if (
        observedInterval >= adaptivePeriodFrames * 0.72 &&
        observedInterval <= adaptivePeriodFrames * 1.28
      ) {
        adaptivePeriodFrames = adaptivePeriodFrames * 0.72 + observedInterval * 0.28;
        adaptivePeriodFrames = Math.min(
          periodFrames * 1.22,
          Math.max(periodFrames * 0.78, adaptivePeriodFrames)
        );
      }
    }
    predictedFrame = refined + adaptivePeriodFrames;
  }

  if (rawBeatFrames.length < 8) {
    analysisCache.set(buffer, null);
    return null;
  }

  // Keep the adaptive beat positions. Re-projecting every beat onto the
  // original fixed-period grid would quietly erase the very tempo changes this
  // tracker is meant to follow, producing a click that slowly walks away again.
  // The PLL above already smooths interval changes; only remove impossible
  // duplicate/near-duplicate positions here.
  const beatFrames = rawBeatFrames;

  const beatTimesSec = beatFrames
    .map((frame) => Math.max(0, frame * hopSec))
    .filter((time, index, values) => index === 0 || time - values[index - 1] > periodSec * 0.55);

  const intervals: number[] = [];
  for (let i = 1; i < beatTimesSec.length; i++) {
    const interval = beatTimesSec[i] - beatTimesSec[i - 1];
    if (interval >= periodSec * 0.75 && interval <= periodSec * 1.25) {
      intervals.push(interval);
    }
  }
  intervals.sort((a, b) => a - b);
  const medianInterval = intervals.length
    ? intervals[Math.floor(intervals.length / 2)]
    : periodSec;
  const bpm = Math.min(240, Math.max(40, Math.round((60 / medianInterval) * 10) / 10));

  // The detailed analysis is bounded to keep UI work predictable. For unusually
  // long sessions, continue the last measured beat spacing through the rest of
  // the reference instead of letting the click unexpectedly stop at five minutes.
  const lastBeat = beatTimesSec[beatTimesSec.length - 1] ?? 0;
  for (let nextBeat = lastBeat + medianInterval; nextBeat < buffer.duration; nextBeat += medianInterval) {
    beatTimesSec.push(nextBeat);
  }

  const periodicity = clamp01((bestScore - 0.025) / 0.55);
  const separation = bestScore > 0
    ? clamp01((bestScore - Math.max(0, secondScore)) / Math.max(0.08, bestScore))
    : 0;
  const signalStrength = clamp01(onsetPeak / 0.12);
  const confidence = clamp01(periodicity * 0.72 + separation * 0.18 + signalStrength * 0.10);

  const result: ReferenceTempoAnalysis = {
    bpm,
    confidence,
    beatTimesSec,
    beatIntervalSec: medianInterval,
    phaseOffsetSec: beatTimesSec[0] ?? 0,
  };
  analysisCache.set(buffer, result);
  return result;
}
