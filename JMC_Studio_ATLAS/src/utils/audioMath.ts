import type { ReverbRoomType, TimeSignature, TrackState } from '../types/studio';

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

export function linearToDb(linear: number): number {
  if (linear <= 0.00001) return -100;
  return 20 * Math.log10(linear);
}

/**
 * Maps a 0..100 studio fader value to linear audio gain.
 * 0   -> 0.0 (-inf dB)
 * 80  -> 1.0 (0 dB unity gain)
 * 100 -> ~2.0 (+6 dB boost)
 */
export function faderToGain(faderValue: number): number {
  const v = clamp(faderValue, 0, 100);
  if (v <= 0) return 0;
  if (v <= 80) {
    // Smooth logarithmic-feel taper up to unity gain
    const normalized = v / 80;
    return Math.pow(normalized, 2.2);
  }
  // 80..100 maps smoothly from 0 dB to +6 dB
  const boostDb = ((v - 80) / 20) * 6;
  return dbToLinear(boostDb);
}

export function formatFaderDb(faderValue: number): string {
  const gain = faderToGain(faderValue);
  if (gain <= 0.0001) return '-∞ dB';
  const db = linearToDb(gain);
  if (Math.abs(db) < 0.05) return '0.0 dB';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

export function formatPanLabel(pan: number): string {
  const clamped = clamp(pan, -1, 1);
  const pct = Math.round(Math.abs(clamped) * 100);
  if (pct < 3) return 'C';
  return clamped < 0 ? `L${pct}` : `R${pct}`;
}

export function formatMsOffset(ms: number): string {
  const rounded = Math.round(clamp(ms, -500, 500));
  if (rounded === 0) return '0 ms';
  return `${rounded > 0 ? '+' : ''}${rounded} ms`;
}

export function formatTimecode(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const tenths = Math.floor((safe * 10) % 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

/**
 * Solo-in-place audibility rule across active tracks:
 * - If ANY active track has solo=true, only tracks with solo=true AND muted=false are audible.
 * - Otherwise, any track with muted=false is audible.
 */
export function computeEffectiveAudible(
  trackIndex: number,
  activeTracks: Pick<TrackState, 'mix'>[]
): boolean {
  const target = activeTracks[trackIndex];
  if (!target) return false;
  if (target.mix.muted) return false;
  const anySolo = activeTracks.some((t) => t.mix.solo);
  if (anySolo) {
    return target.mix.solo;
  }
  return true;
}

export interface PlaybackSyncPlan {
  /** Media seek timestamp in seconds if starting immediately */
  mediaTimeSec: number;
  /** Positive delay in seconds before calling video.play() if track starts later */
  delayBeforePlaySec: number;
  /** Whether the track still has remaining content at this timeline position */
  shouldPlay: boolean;
}

/**
 * Computes exact synchronization parameters for a track combining its transparent
 * pre-roll/capture alignment (`trimStartSec`) with the user's fine latency slider (`syncOffsetMs`).
 *
 * Sign convention (intuitive DAW offset):
 * - syncOffsetMs < 0 (e.g. -60 ms): Track played slightly late when recorded, so advance it
 *   earlier by skipping +0.06s further into the clip.
 * - syncOffsetMs > 0 (e.g. +60 ms): Track played slightly early, so delay its start by 0.06s.
 */
export function computePlaybackStartOffset(
  masterTimeSec: number,
  syncOffsetMs: number,
  clipDurationSec: number,
  trimStartSec: number = 0,
  clipStartSec: number = 0
): PlaybackSyncPlan {
  const safeMaster = Math.max(0, masterTimeSec) - Math.max(0, clipStartSec);
  const safeTrim = Math.max(0, trimStartSec);
  const offsetSec = clamp(syncOffsetMs, -500, 500) / 1000;
  const musicalTime = safeMaster - offsetSec;

  if (clipDurationSec > 0 && musicalTime >= clipDurationSec - 0.02) {
    return {
      mediaTimeSec: safeTrim + clipDurationSec,
      delayBeforePlaySec: 0,
      shouldPlay: false,
    };
  }

  if (musicalTime < 0) {
    return {
      mediaTimeSec: safeTrim,
      delayBeforePlaySec: Math.abs(musicalTime),
      shouldPlay: true,
    };
  }

  return {
    mediaTimeSec: safeTrim + musicalTime,
    delayBeforePlaySec: 0,
    shouldPlay: true,
  };
}

/**
 * Computes the exact internal trimStartSec for a newly recorded take using:
 * - Measured pre-roll time between MediaRecorder.onstart and Beat 1 downbeat (`preRollSec`)
 * - Hardware/browser round-trip latency compensation (`roundTripLatencySec`) for overdubs
 * Clamped safely so it never exceeds the recorded blob duration.
 */
export function computeRecordedTrimStartSec(
  preRollSec: number,
  roundTripLatencySec: number,
  rawBlobDurationSec: number
): number {
  const rawTrim = Math.max(0, preRollSec) + Math.max(0, roundTripLatencySec);
  if (rawBlobDurationSec <= 0.3) return 0;
  return clamp(rawTrim, 0, Math.max(0, rawBlobDurationSec - 0.25));
}

export interface MetronomeTimings {
  beatsPerBar: number;
  beatIntervalSec: number;
  totalCountInBeats: number;
  totalCountInSec: number;
  /** Frequency in Hz for each beat index 0..beatsPerBar-1 */
  accentFrequencies: number[];
}

/**
 * Computes exact Web Audio metronome intervals and pitch accent patterns.
 * - 4/4: 4 quarter-note beats per bar (accent on 1)
 * - 3/4: 3 quarter-note beats per bar (accent on 1)
 * - 6/8: 6 eighth-note pulses per bar (strong accent on 1, secondary on 4)
 */
export function computeMetronomeTimings(
  bpm: number,
  timeSignature: TimeSignature,
  countInBars: 1 | 2
): MetronomeTimings {
  const safeBpm = clamp(bpm, 40, 240);
  const quarterSec = 60 / safeBpm;

  if (timeSignature === '6/8') {
    const beatsPerBar = 6;
    const beatIntervalSec = quarterSec / 2; // Eighth-note pulse
    const totalCountInBeats = beatsPerBar * countInBars;
    return {
      beatsPerBar,
      beatIntervalSec,
      totalCountInBeats,
      totalCountInSec: totalCountInBeats * beatIntervalSec,
      accentFrequencies: [1320, 740, 740, 990, 740, 740],
    };
  }

  const beatsPerBar = timeSignature === '3/4' ? 3 : 4;
  const totalCountInBeats = beatsPerBar * countInBars;
  const accentFrequencies = Array.from({ length: beatsPerBar }, (_, i) =>
    i === 0 ? 1320 : 880
  );

  return {
    beatsPerBar,
    beatIntervalSec: quarterSec,
    totalCountInBeats,
    totalCountInSec: totalCountInBeats * quarterSec,
    accentFrequencies,
  };
}

export interface ImpulseResponseSpec {
  durationSec: number;
  decayPower: number;
  preDelaySec: number;
  damping: number; // 0..1 low-pass smoothing factor for warmer rooms
}

export function getImpulseRoomSpec(roomType: ReverbRoomType): ImpulseResponseSpec {
  switch (roomType) {
    case 'small_room':
      return { durationSec: 0.95, decayPower: 2.8, preDelaySec: 0.008, damping: 0.42 };
    case 'hall':
      return { durationSec: 2.8, decayPower: 2.2, preDelaySec: 0.024, damping: 0.58 };
    case 'plate':
      return { durationSec: 1.85, decayPower: 1.9, preDelaySec: 0.004, damping: 0.22 };
  }
}

/**
 * Generates deterministic mathematically synthesized stereo decaying-noise
 * Impulse Response (IR) samples for Web Audio ConvolverNode without external assets.
 */
export function generateImpulseResponseSamples(
  sampleRate: number,
  roomType: ReverbRoomType
): { left: Float32Array; right: Float32Array; length: number } {
  const spec = getImpulseRoomSpec(roomType);
  const length = Math.max(1, Math.floor(sampleRate * spec.durationSec));
  const preDelaySamples = Math.min(length - 1, Math.floor(sampleRate * spec.preDelaySec));

  const left = new Float32Array(length);
  const right = new Float32Array(length);

  // Deterministic xorshift32 PRNG for reproducible stereo decorrelation
  let seedL = 0x12345678;
  let seedR = 0x9e3779b9;
  const nextRandL = () => {
    seedL ^= seedL << 13;
    seedL ^= seedL >>> 17;
    seedL ^= seedL << 5;
    return ((seedL >>> 0) / 0xffffffff) * 2 - 1;
  };
  const nextRandR = () => {
    seedR ^= seedR << 13;
    seedR ^= seedR >>> 17;
    seedR ^= seedR << 5;
    return ((seedR >>> 0) / 0xffffffff) * 2 - 1;
  };

  // Early reflections burst + one-pole lowpass damped exponential tail
  let prevL = 0;
  let prevR = 0;
  const alpha = 1 - spec.damping;

  for (let i = preDelaySamples; i < length; i++) {
    const t = (i - preDelaySamples) / Math.max(1, length - preDelaySamples);
    // Smooth attack fade-in over first 5ms to avoid digital click
    const attack = Math.min(1, (i - preDelaySamples) / Math.max(1, sampleRate * 0.005));
    const envelope = Math.pow(1 - t, spec.decayPower) * attack;

    const rawL = nextRandL() * envelope;
    const rawR = nextRandR() * envelope;

    // Frequency damping deepens gently over time for authentic acoustic decay
    const dynamicAlpha = Math.max(0.08, alpha * (1 - 0.55 * t));
    prevL = prevL + dynamicAlpha * (rawL - prevL);
    prevR = prevR + dynamicAlpha * (rawR - prevR);

    left[i] = prevL * 0.65;
    right[i] = prevR * 0.65;
  }

  return { left, right, length };
}

/**
 * Computes the real musical duration in seconds of a MIDI clip (notes + control events).
 */
export function computeMidiClipDurationSec(
  clip?: {
    notes?: readonly { startSec: number; durationSec: number }[];
    controls?: readonly { timeSec: number }[];
  } | null
): number {
  if (!clip) return 0;
  let maxEnd = 0;
  for (const n of clip.notes ?? []) {
    const end = (Number(n.startSec) || 0) + Math.max(0.015, Number(n.durationSec) || 0);
    if (end > maxEnd) maxEnd = end;
  }
  for (const c of clip.controls ?? []) {
    const t = Number(c.timeSec) || 0;
    if (t > maxEnd) maxEnd = t;
  }
  return maxEnd;
}

/**
 * Calculates master project duration from recorded audio/video takes AND first-class MIDI clips (S09).
 */
export function computeProjectDuration(
  tracks: Pick<TrackState, 'durationSec' | 'videoUrl' | 'midiClip' | 'startSec'>[],
  durationMode: 'reference' | 'fixed',
  fixedDurationSec: number
): number {
  const playable = tracks
    .map((t) => {
      const hasMedia = Boolean(t.videoUrl) && t.durationSec > 0;
      const midiDur = computeMidiClipDurationSec(t.midiClip);
      const hasMidi = Boolean(t.midiClip?.notes?.length) && (midiDur > 0 || t.durationSec > 0);
      if (!hasMedia && !hasMidi) return 0;
      return Math.max(t.durationSec || 0, midiDur);
    })
    .filter((d) => d > 0);
  if (playable.length === 0) {
    return durationMode === 'fixed' ? fixedDurationSec : 0;
  }
  if (durationMode === 'reference') {
    return playable[0];
  }
  const maxRecorded = Math.max(...playable);
  return Math.max(maxRecorded, 0);
}

/**
 * Checks whether a playing `<video>` element has drifted more than `driftThresholdSec`
 * (default 40 ms) away from the master AudioContext clock. Returns the corrected
 * target media timestamp in seconds when re-sync is needed, or `null` when locked.
 */
export function computeVideoDriftCorrection(
  masterElapsedSec: number,
  syncOffsetMs: number,
  clipDurationSec: number,
  actualVideoTimeSec: number,
  driftThresholdSec: number = 0.04,
  clipStartSec: number = 0
): number | null {
  const plan = computePlaybackStartOffset(masterElapsedSec, syncOffsetMs, clipDurationSec, 0, clipStartSec);
  if (!plan.shouldPlay || plan.delayBeforePlaySec > 0) {
    return null;
  }
  const expectedSec = clamp(plan.mediaTimeSec, 0, Math.max(0, clipDurationSec - 0.04));
  const driftSec = Math.abs(actualVideoTimeSec - expectedSec);
  if (driftSec > driftThresholdSec) {
    return expectedSec;
  }
  return null;
}

