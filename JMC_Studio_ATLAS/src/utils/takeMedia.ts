import type { TrackState } from '../types/studio';

/** Clear the recorded media while keeping the channel's routing and processing. */
export function clearTakeMedia(track: TrackState): TrackState {
  return {
    ...track,
    blob: null,
    videoUrl: null,
    proxyVideoUrl: null,
    audioBuffer: null,
    nativeVstiWav: undefined,
    pagedPcmSessionId: null,
    frozenStemBuffer: null,
    isFrozen: false,
    durationSec: 0,
    trimStartSec: 0,
    startSec: 0,
    recordedAtMs: null,
    source: 'empty',
    referenceInfo: undefined,
    clipRegions: undefined,
    zoom: 1,
    fitMode: 'cover',
    visualFx: undefined,
  };
}
