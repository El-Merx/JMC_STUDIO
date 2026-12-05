import type {TrackState} from '../types/studio';
import {computePlaybackStartOffset} from './audioMath';
import {clipRegions,regionStart,regionEnd,hasMovedClips,clipSourceTime,originalClipAudio} from './clipEditing';
import {trackTimelineStart} from './sessionPlayback';
export type ExportScope='takes'|'full';
export function exportRange(tracks:TrackState[],duration:number,scope:ExportScope='takes',effectTailSec=0){
 const full=Math.max(0,Number.isFinite(duration)?duration:0);
 const spans=tracks.filter(t=>t.videoUrl&&!t.audioOnly).flatMap(t=>clipRegions(t.durationSec,t.clipRegions).map(r=>{const offset=(t.startSec??0)+(t.mix.syncOffsetMs??0)/1000;return [Math.max(0,offset+regionStart(r)),Math.max(0,offset+regionEnd(r))] as const;})).filter(([a,b])=>b>a);
 if(scope==='full'||!tracks.some(t=>t.videoUrl&&!t.audioOnly)){
  const pcmEnds=tracks.flatMap(t=>{
   if(!t.audioBuffer)return [];
   const sourceDuration=originalClipAudio(t.audioBuffer).duration;
   return clipRegions(sourceDuration,t.clipRegions).map(region=>trackTimelineStart(t)+regionEnd(region));
  });
  const contentEnd=Math.max(full,...spans.map(x=>x[1]),...pcmEnds);
  const tail=scope==='full'&&contentEnd>0&&Number.isFinite(effectTailSec)?Math.max(0,Math.min(30,effectTailSec)):0;
  const end=contentEnd+tail;
  return {start:0,end,duration:end};
 }
 if(!spans.length)return {start:0,end:0,duration:0};
 const start=Math.min(...spans.map(x=>x[0])),last=Math.max(...spans.map(x=>x[1]));return {start,end:last,duration:last-start};
}
// Positive adjustment advances video only, without moving the PCM, beat map or clip positions.
export function visualPlan(time:number,t:TrackState){
 let plan=computePlaybackStartOffset(time,t.mix.syncOffsetMs,t.durationSec,0,t.startSec);
 if(hasMovedClips(t)){const local=clipSourceTime(t,time);const offset=(t.startSec??0)+t.mix.syncOffsetMs/1000;const next=t.clipRegions?.find(r=>offset+regionStart(r)>time);plan={...plan,shouldPlay:local!==null||!!next,mediaTimeSec:local??next?.start??0,delayBeforePlaySec:local!==null?0:next?offset+regionStart(next)-time:0};}
 if(!t.audioBuffer)return plan;
 const advance=Math.max(-1,Math.min(1,(Number(t.mix.videoAdvanceMs)||0)/1000));
 const pos=plan.mediaTimeSec+Math.max(-1,Math.min(2,t.trimStartSec||0))+advance;
 return {...plan,mediaTimeSec:Math.max(0,pos),delayBeforePlaySec:plan.delayBeforePlaySec+Math.max(0,-pos)};
}
export function captureVideoTrim(pcmAligned:boolean,compensationSec:number){return pcmAligned?Math.max(0,Math.min(.5,.02+compensationSec)):0;}

const videoCalibrationKey = (deviceId: string) => `jmc.video-advance.${deviceId}`;

export function readVideoDeviceAdvance(deviceId: string | undefined): number {
  if (!deviceId) return 0;
  try {
    const value = Number(localStorage.getItem(videoCalibrationKey(deviceId)));
    return Number.isFinite(value) ? Math.max(-1000, Math.min(1000, value)) : 0;
  } catch {
    return 0;
  }
}

export function saveVideoDeviceAdvance(deviceId: string, advanceMs: number) {
  if (!deviceId || !Number.isFinite(advanceMs)) throw new Error('Calibración de cámara inválida.');
  localStorage.setItem(videoCalibrationKey(deviceId), String(Math.max(-1000, Math.min(1000, advanceMs))));
}
