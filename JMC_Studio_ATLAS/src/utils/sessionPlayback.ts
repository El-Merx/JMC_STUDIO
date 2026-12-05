import type {TrackState} from '../types/studio';
import {computeEffectiveAudible,computePlaybackStartOffset} from './audioMath';
import {playbackClipTrack} from './clipEditing';
export function trackTimelineStart(track: Pick<TrackState, 'startSec' | 'mix'>): number {
  return (track.startSec ?? 0) + (track.mix.syncOffsetMs ?? 0) / 1000;
}
/** Identical PCM selection, mute/solo and timeline offsets for playback and export. */
export function sessionPlaybackPlan(tracks:TrackState[],from:number,exclude:number|null=null){
 return tracks.map((raw,index)=>{const t=playbackClipTrack(raw);const audible=computeEffectiveAudible(index,tracks);const buffer=t.audioBuffer;const plan=buffer?computePlaybackStartOffset(from,t.mix.syncOffsetMs,buffer.duration,0,t.startSec):null;return {track:t,audible,buffer: t.id===exclude?null:buffer,plan:t.id===exclude?null:plan};});
}
export function audibleClock(renderTime:number,nowMs:number,stamp:{contextTime:number;performanceTime:number}|undefined,latency:number){
 const fallback=Math.max(0,renderTime-Math.max(0,Math.min(1,Number.isFinite(latency)?latency:0)));
 if(!stamp||!Number.isFinite(stamp.contextTime)||!Number.isFinite(stamp.performanceTime)||stamp.performanceTime<=0||stamp.contextTime<0||Math.abs(nowMs-stamp.performanceTime)>1000)return fallback;
 const t=stamp.contextTime+(nowMs-stamp.performanceTime)/1000;
 return t>=renderTime-1&&t<=renderTime+.02?Math.max(0,Math.min(renderTime,t)):fallback;
}
export type RenderPhase='prepare'|'audio'|'encodeAudio'|'video'|'finalize'|'done';
export interface RenderTiming {phase:RenderPhase;completed:number;total:number;phaseStartedMs:number;startedMs:number;audioDuration:number;isWav:boolean;}
/** Never extrapolate the audio phase's speed to a per-frame video workload. */
export function remainingSeconds(t:RenderTiming,now:number):number|null {
 if(t.phase==='done')return 0;
 if(t.phase==='audio'&&t.isWav)return Math.max(0,t.total-t.completed);
 if(t.phase!=='video'||t.completed<8||t.total<=0)return null;
 const elapsed=Math.max(0,(now-t.phaseStartedMs)/1000);return Math.max(0,(t.total-t.completed)*elapsed/t.completed);
}
export function formatElapsed(seconds:number){const n=Math.max(0,Math.floor(seconds));return [Math.floor(n/3600),Math.floor(n/60)%60,n%60].map(x=>String(x).padStart(2,'0')).join(':');}
