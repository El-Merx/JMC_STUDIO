/**
 * JMC Studio ATLAS — Native C++ Master Clock Synchronizer (Fase 4).
 *
 * Keeps `<video>` tiles and `TrackTimeline` playhead smoothly locked to the single
 * authoritative C++ sample clock (`projectTimeSec = absSamplePos / sampleRate`)
 * with `performance.now()` interpolation and drift correction ONLY when
 * `|video.currentTime - target| > 0.04 s` (40 ms).
 */

export const VIDEO_DRIFT_THRESHOLD_SEC = 0.04;

export interface NativeMasterClockState {
  active: boolean;
  playing: boolean;
  absSamplePos: number;
  audibleSamplePos: number;
  sampleRate: number;
  clockEpoch: number;
  baseProjectTimeSec: number;
  baseAudibleTimeSec: number;
  receivedAtPerfMs: number;
}

class NativeMasterClockController {
  private state: NativeMasterClockState = {
    active: false,
    playing: false,
    absSamplePos: 0,
    audibleSamplePos: 0,
    sampleRate: 48000,
    clockEpoch: 0,
    baseProjectTimeSec: 0,
    baseAudibleTimeSec: 0,
    receivedAtPerfMs: 0,
  };
  private primedUntilPerfMs = 0;

  public updateFromTelemetry(telemetry: {
    absSamplePos?: number;
    projectSamplePos?: number;
    audibleSamplePos?: number;
    outputLatencySamples?: number;
    maxGraphLatencySamples?: number;
    clockEpoch?: number;
    sampleRate?: number;
    playing?: boolean;
  } | null, active: boolean): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!active || !telemetry) {
      this.state = { ...this.state, active: false, playing: false };
      this.primedUntilPerfMs = 0;
      return;
    }
    const sr = Math.max(8000, Number(telemetry.sampleRate) || 48000);
    const absPos = Math.max(0, Number(telemetry.projectSamplePos ?? telemetry.absSamplePos) || 0);
    const outLat = Math.max(0, Number(telemetry.outputLatencySamples) || 0);
    const graphLat = Math.max(0, Number(telemetry.maxGraphLatencySamples) || 0);
    const audiblePos =
      typeof telemetry.audibleSamplePos === 'number' && Number.isFinite(telemetry.audibleSamplePos)
        ? Math.max(0, telemetry.audibleSamplePos)
        : Math.max(0, absPos - outLat - graphLat);
    const nextPlaying = Boolean(telemetry.playing);
    const nextEpoch = Number(telemetry.clockEpoch) || 0;

    // If we just primed play/seek on the frontend, ignore stale pre-transition telemetry for up to 180ms
    if (now < this.primedUntilPerfMs && this.state.playing && !nextPlaying) {
      return;
    }

    const rawProjectSec = absPos / sr;
    const rawAudibleSec = audiblePos / sr;

    // Monotonic jitter-dampening when continuously playing within the same clock epoch:
    // HTTP telemetry roundtrips have ~10-40ms jitter; blend small residuals instead of jumping backwards.
    let smoothedProjectSec = rawProjectSec;
    let smoothedAudibleSec = rawAudibleSec;
    if (
      this.state.active &&
      this.state.playing &&
      nextPlaying &&
      this.state.clockEpoch === nextEpoch &&
      this.state.receivedAtPerfMs > 0 &&
      now >= this.state.receivedAtPerfMs
    ) {
      const dt = Math.max(0, Math.min(0.25, (now - this.state.receivedAtPerfMs) / 1000));
      const predictedProject = this.state.baseProjectTimeSec + dt;
      const predictedAudible = this.state.baseAudibleTimeSec + dt;
      const errProj = rawProjectSec - predictedProject;
      const errAud = rawAudibleSec - predictedAudible;
      // Only blend small jitter (< 120ms); large jumps (seek, loop wrap) snap immediately!
      if (Math.abs(errProj) < 0.12) {
        smoothedProjectSec = Math.max(this.state.baseProjectTimeSec, predictedProject + errProj * 0.35);
      }
      if (Math.abs(errAud) < 0.12) {
        smoothedAudibleSec = Math.max(this.state.baseAudibleTimeSec, predictedAudible + errAud * 0.35);
      }
    }

    this.state = {
      active: true,
      playing: nextPlaying,
      absSamplePos: absPos,
      audibleSamplePos: audiblePos,
      sampleRate: sr,
      clockEpoch: nextEpoch,
      baseProjectTimeSec: smoothedProjectSec,
      baseAudibleTimeSec: smoothedAudibleSec,
      receivedAtPerfMs: now,
    };
  }

  /**
   * Immediately prime the clock when transportPlay() is issued so frame 1 of the
   * playback loop never reads stale pre-play telemetry.
   */
  public primeOnPlay(startSec: number, sampleRate?: number): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const sr = Math.max(8000, Number(sampleRate) || this.state.sampleRate || 48000);
    const posSec = Math.max(0, Number.isFinite(startSec) ? startSec : 0);
    const samples = Math.round(posSec * sr);
    this.state = {
      ...this.state,
      active: true,
      playing: true,
      sampleRate: sr,
      absSamplePos: samples,
      audibleSamplePos: samples,
      baseProjectTimeSec: posSec,
      baseAudibleTimeSec: posSec,
      receivedAtPerfMs: now,
    };
    this.primedUntilPerfMs = now + 220;
  }

  /**
   * Immediately prime the clock on an explicit seek or loop wrap.
   */
  public primeOnSeek(targetSec: number, sampleRate?: number): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const sr = Math.max(8000, Number(sampleRate) || this.state.sampleRate || 48000);
    const posSec = Math.max(0, Number.isFinite(targetSec) ? targetSec : 0);
    const samples = Math.round(posSec * sr);
    this.state = {
      ...this.state,
      sampleRate: sr,
      absSamplePos: samples,
      audibleSamplePos: samples,
      baseProjectTimeSec: posSec,
      baseAudibleTimeSec: posSec,
      receivedAtPerfMs: now,
    };
  }

  /**
   * Immediately mark stopped/paused so interpolation halts cleanly.
   */
  public markStopped(posSec = 0): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const sr = this.state.sampleRate || 48000;
    const clamped = Math.max(0, Number.isFinite(posSec) ? posSec : 0);
    const samples = Math.round(clamped * sr);
    this.state = {
      ...this.state,
      playing: false,
      absSamplePos: samples,
      audibleSamplePos: samples,
      baseProjectTimeSec: clamped,
      baseAudibleTimeSec: clamped,
      receivedAtPerfMs: now,
    };
    this.primedUntilPerfMs = 0;
  }

  public isActive(): boolean {
    return this.state.active;
  }

  public getSnapshot(): NativeMasterClockState {
    return { ...this.state };
  }

  /**
   * Returns smoothly interpolated project time in seconds from C++ `absSamplePos / sampleRate`.
   */
  public getInterpolatedProjectTimeSec(nowPerfMs?: number): number {
    if (!this.state.active) return 0;
    if (!this.state.playing) return this.state.baseProjectTimeSec;
    const now = nowPerfMs ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const dtSec = Math.max(0, Math.min(0.25, (now - this.state.receivedAtPerfMs) / 1000));
    return this.state.baseProjectTimeSec + dtSec;
  }

  /**
   * Returns smoothly interpolated AUDIBLE project time in seconds (compensated for output + PDC graph latency),
   * matching Web Audio's `getAudibleAudioTime()` semantics for audiovisual video lock.
   */
  public getInterpolatedAudibleTimeSec(nowPerfMs?: number): number {
    if (!this.state.active) return 0;
    if (!this.state.playing) return this.state.baseAudibleTimeSec;
    const now = nowPerfMs ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const dtSec = Math.max(0, Math.min(0.25, (now - this.state.receivedAtPerfMs) / 1000));
    return this.state.baseAudibleTimeSec + dtSec;
  }
}

export const nativeMasterClock = new NativeMasterClockController();

/**
 * Synchronize an HTMLVideoElement to the target project time in seconds.
 * Only seeks `video.currentTime` when `|video.currentTime - targetSec| > thresholdSec`
 * (default 40ms for explicit sync checks).
 */
export function syncVideoElementToMasterClock(
  video: HTMLVideoElement | null,
  targetSec: number,
  thresholdSec: number = VIDEO_DRIFT_THRESHOLD_SEC
): boolean {
  if (!video || !Number.isFinite(targetSec)) return false;
  const clampedTarget = Math.max(0, Number.isFinite(video.duration) && video.duration > 0 ? Math.min(targetSec, video.duration) : targetSec);
  const drift = Math.abs((video.currentTime || 0) - clampedTarget);
  if (drift > thresholdSec) {
    try {
      video.currentTime = clampedTarget;
      return true;
    } catch {
      return false;
    }
  }
  return false;
}
