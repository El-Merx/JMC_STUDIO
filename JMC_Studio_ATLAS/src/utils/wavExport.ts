import { studioAudioEngine as engine, type StudioAudioEngine } from '../audio/StudioAudioEngine';
import type { TrackState } from '../types/studio';
import { MasterWavWriter } from './masterWavWriter';

/** One master graph execution, with sequential PCM sinks for the muxer and optional WAV. */
export async function captureMasterWavBlocks(audioEngine:StudioAudioEngine,tracks:TrackState[],duration:number,signal:AbortSignal|undefined,progress:(n:number)=>void,rangeStartSec=0,options:{float32:boolean;pcm16:boolean}={float32:false,pcm16:true}){
  if(audioEngine.hasNativeMasterExportCapture?.()){
    const buffer=await audioEngine.captureMasterPcm(tracks,rangeStartSec,duration,signal,n=>progress(Math.min(99,n)));
    const float=options.float32?new MasterWavWriter(buffer.sampleRate,buffer.length,true):null;
    const pcm=options.pcm16?new MasterWavWriter(buffer.sampleRate,buffer.length,false):null;
    for(let offset=0;offset<buffer.length;offset+=16384){
      signal?.throwIfAborted();
      const l=buffer.getChannelData(0).subarray(offset,offset+16384),r=buffer.getChannelData(1).subarray(offset,offset+16384);
      float?.write(l,r,offset);pcm?.write(l,r,offset);
    }
    progress(100);return {float32:float?.finish(),pcm16:pcm?.finish()};
  }
  const ctx=await audioEngine.ensureContextAsync();
  const frames=Math.max(1,Math.round(duration*ctx.sampleRate));
  const float=options.float32?new MasterWavWriter(ctx.sampleRate,frames,true):null;
  const pcm=options.pcm16?new MasterWavWriter(ctx.sampleRate,frames,false):null;
  await audioEngine.renderOfflineSignalMix(tracks,rangeStartSec,duration,{
    signal,progress:n=>progress(Math.min(99,n)),skipOutputBuffer:true,
    onOutputBlock:(l,r,offset)=>{signal?.throwIfAborted();float?.write(l,r,offset);pcm?.write(l,r,offset);}
  });
  signal?.throwIfAborted();
  const result={float32:float?.finish(),pcm16:pcm?.finish()};
  progress(100);
  return result;
}
/** Exact sample-clock stereo master capture; no full-length master AudioBuffer. */
export async function exportMasterWav(tracks:TrackState[],duration:number,signal:AbortSignal,progress:(n:number)=>void,rangeStartSec=0){
  const result=await captureMasterWavBlocks(engine,tracks,duration,signal,progress,rangeStartSec);
  if(!result.pcm16)throw Error('No se generó el máster WAV.');
  return result.pcm16;
}
