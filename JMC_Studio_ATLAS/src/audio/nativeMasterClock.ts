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
  sampleRate: number;
  baseProjectTimeSec: number;
  receivedAtPerfMs: number;
}

class NativeMasterClockController {
  private state: NativeMasterClockState = {
    active: false,
    playing: false,
    absSamplePos: 0,
    sampleRate: 48000,
    baseProjectTimeSec: 0,
    receivedAtPerfMs: 0,
  };

  public updateFromTelemetry(telemetry: {
    absSamplePos?: number;
    sampleRate?: number;
    playing?: boolean;
  } | null, active: boolean): void {
    if (!active || !telemetry) {
      this.state = { ...this.state, active: false, playing: false };
      return;
    }
    const sr = Math.max(8000, Number(telemetry.sampleRate) || 48000);
    const absPos = Math.max(0, Number(telemetry.absSamplePos) || 0);
    this.state = {
      active: true,
      playing: Boolean(telemetry.playing),
      absSamplePos: absPos,
      sampleRate: sr,
      baseProjectTimeSec: absPos / sr,
      receivedAtPerfMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
    };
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
}

export const nativeMasterClock = new NativeMasterClockController();

/**
 * Synchronize an HTMLVideoElement to the target project time in seconds.
 * Only seeks `video.currentTime` when `|video.currentTime - targetSec| > 0.04 s`
 * to prevent audio/video micro-stutters.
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
