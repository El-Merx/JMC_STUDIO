import { studioAudioEngine as engine } from '../audio/StudioAudioEngine';
import type { TrackState } from '../types/studio';
import { wavBlob } from './reference';
/** Exact sample-clock master capture; no lossy MediaRecorder/decoding round trip. */
export async function exportMasterWav(tracks:TrackState[], duration:number, signal:AbortSignal, progress:(n:number)=>void,rangeStartSec=0){
 const pcm=await engine.captureMasterPcm(tracks,rangeStartSec,duration,signal,progress);signal.throwIfAborted();const out=wavBlob(pcm);progress(100);return out;
}
