import type {TrackState} from '../types/studio';
import {computePlaybackStartOffset} from './audioMath';
import {clipRegions,regionStart,regionEnd,hasMovedClips,clipSourceTime} from './clipEditing';
export type ExportScope='takes'|'full';
export function exportRange(tracks:TrackState[],duration:number,scope:ExportScope='takes'){
 const full=Math.max(0,Number.isFinite(duration)?duration:0);
 const videoSpans=tracks.filter(t=>t.videoUrl&&!t.audioOnly).flatMap(t=>clipRegions(t.durationSec,t.clipRegions).map(r=>{const offset=(t.startSec??0)+(t.mix.syncOffsetMs??0)/1000;return [Math.max(0,offset+regionStart(r)),Math.max(0,offset+regionEnd(r))] as const;})).filter(([a,b])=>b>a);
 const audioSpans=tracks.filter(t=>t.audioOnly&&(t.audioBuffer||t.blob||t.videoUrl)).flatMap(t=>{const dur=t.durationSec||(t.audioBuffer?.duration??0);return clipRegions(dur,t.clipRegions).map(r=>{const offset=(t.startSec??0)+(t.mix.syncOffsetMs??0)/1000;return [Math.max(0,offset+regionStart(r)),Math.max(0,offset+regionEnd(r))] as const;});}).filter(([a,b])=>b>a);
 const midiSpans=tracks.flatMap(t=>{const notes=t.midiClip?.notes;if(!notes?.length)return [];let minS=Infinity,maxE=0;for(const n of notes){const begin=(t.startSec??0)+n.startSec;const s=Math.max(0,begin);const e=begin+Math.max(0.01,n.durationSec);if(s<minS)minS=s;if(e>maxE)maxE=e;}return maxE>minS?[[minS,maxE] as const]:[];});
 const allSpans=[...videoSpans,...audioSpans,...midiSpans];
 const end=Math.max(full,...allSpans.map(x=>x[1]));
 if(scope==='full')return {start:0,end,duration:end};
 const hasVisual=tracks.some(t=>t.videoUrl&&!t.audioOnly);
 const primarySpans=hasVisual?videoSpans:allSpans;
 if(!primarySpans.length)return hasVisual?{start:0,end:0,duration:0}:{start:0,end,duration:end};
 const start=Math.min(...primarySpans.map(x=>x[0])),last=Math.max(...primarySpans.map(x=>x[1]));return {start,end:last,duration:last-start};
}
// Positive adjustment advances video only, without moving the PCM, beat map or clip positions.
export function visualSourceOffsetSec(t: Pick<TrackState, 'audioBuffer' | 'trimStartSec' | 'mix'>): number {
 if(!t.audioBuffer)return 0;
 const trim=Math.max(-1,Math.min(2,Number(t.trimStartSec)||0));
 const advance=Math.max(-1,Math.min(1,(Number(t.mix.videoAdvanceMs)||0)/1000));
 return trim+advance;
}
export function visualPlan(time:number,t:TrackState){
 let plan=computePlaybackStartOffset(time,t.mix.syncOffsetMs,t.durationSec,0,t.startSec);
 if(hasMovedClips(t)){const local=clipSourceTime(t,time);const offset=(t.startSec??0)+t.mix.syncOffsetMs/1000;const next=t.clipRegions?.find(r=>offset+regionStart(r)>time);plan={...plan,shouldPlay:local!==null||!!next,mediaTimeSec:local??next?.start??0,delayBeforePlaySec:local!==null?0:next?offset+regionStart(next)-time:0};}
 if(!t.audioBuffer)return plan;
 const pos=plan.mediaTimeSec+visualSourceOffsetSec(t);
 return {...plan,mediaTimeSec:Math.max(0,pos),delayBeforePlaySec:plan.delayBeforePlaySec+Math.max(0,-pos)};
}
export function captureVideoTrim(pcmAligned:boolean,compensationSec:number){return pcmAligned?Math.max(0,Math.min(.5,.02+compensationSec)):0;}
