import type {MasterSettings,SignalDspSlot,TrackState,VstPluginSlot} from '../types/studio';
import {computePlaybackStartOffset} from './audioMath';
import {clipRegions,regionStart,regionEnd,hasMovedClips,clipSourceTime} from './clipEditing';
export type ExportScope='takes'|'full';
export function exportRange(tracks:TrackState[],duration:number,scope:ExportScope='takes',effectTailSec=0){
 const full=Math.max(0,Number.isFinite(duration)?duration:0);
 const videoSpans=tracks.filter(t=>t.videoUrl&&!t.audioOnly).flatMap(t=>clipRegions(t.durationSec,t.clipRegions).map(r=>{const offset=(t.startSec??0)+(t.mix.syncOffsetMs??0)/1000;return [Math.max(0,offset+regionStart(r)),Math.max(0,offset+regionEnd(r))] as const;})).filter(([a,b])=>b>a);
 const audioSpans=tracks.filter(t=>t.audioOnly&&(t.audioBuffer||t.blob||t.videoUrl)).flatMap(t=>{const dur=t.durationSec||(t.audioBuffer?.duration??0);return clipRegions(dur,t.clipRegions).map(r=>{const offset=(t.startSec??0)+(t.mix.syncOffsetMs??0)/1000;return [Math.max(0,offset+regionStart(r)),Math.max(0,offset+regionEnd(r))] as const;});}).filter(([a,b])=>b>a);
 const midiSpans=tracks.flatMap(t=>{const notes=t.midiClip?.notes;if(!notes?.length)return [];let minS=Infinity,maxE=0;for(const n of notes){const begin=(t.startSec??0)+n.startSec;const s=Math.max(0,begin);const e=begin+Math.max(0.01,n.durationSec);if(s<minS)minS=s;if(e>maxE)maxE=e;}return maxE>minS?[[minS,maxE] as const]:[];});
 const allSpans=[...videoSpans,...audioSpans,...midiSpans];
 const end=Math.max(full,...allSpans.map(x=>x[1]));
 if(scope==='full'){const fullEnd=end>0?end+Math.max(0,Math.min(30,effectTailSec)):0;return {start:0,end:fullEnd,duration:fullEnd};}
 const hasVisual=tracks.some(t=>t.videoUrl&&!t.audioOnly);
 const primarySpans=hasVisual?videoSpans:allSpans;
 if(!primarySpans.length)return hasVisual?{start:0,end:0,duration:0}:{start:0,end,duration:end};
 const start=Math.min(...primarySpans.map(x=>x[0])),last=Math.max(...primarySpans.map(x=>x[1]));return {start,end:last,duration:last-start};
}
/** Full exports let active effects decay. Ranges retain their requested endpoints. */
export function exportEffectTailSec(tracks: readonly TrackState[], master: MasterSettings): number {
 const decayRepeats=(feedback:number)=>feedback>0?Math.max(1,Math.ceil(Math.log(.001)/Math.log(feedback))):1;
 const dspTail=(slot:SignalDspSlot):number=>{
  if(!slot.enabled||(slot.dryWet??100)<=0)return 0;
  if(slot.type==='delay'){
   const feedback=Math.max(0,Math.min(.92,Number(slot.params.feedback??.35)));
   return Math.max(0,Number(slot.params.timeMs??320))*decayRepeats(feedback)/1000;
  }
  if(slot.type==='reverb'){
   const feedback=Math.max(0,Math.min(.96,.5+Number(slot.params.roomSize??.6)*.45));
   return Math.max(0,Number(slot.params.preDelayMs??12))/1000+.06*decayRepeats(feedback);
  }
  return 0;
 };
 const vstTail=(slot:VstPluginSlot):number=>{
  if(!slot.enabled||slot.bypassed||slot.missingOnSystem||(slot.dryWet??100)<=0)return 0;
  if(slot.tailSamples===undefined||!Number.isFinite(slot.tailSamples))return 2;
  return Math.min(30,Math.max(0,slot.tailSamples)/(slot.tailSampleRate||48000));
 };
 const rackTail=(rack:Pick<MasterSettings,'inserts'|'dspChain'|'vstInserts'>):number=>{
  const tail=rack.inserts?.length
   ?rack.inserts.reduce((sum,insert)=>sum+(insert.kind==='dsp'?dspTail(insert.dsp):vstTail(insert.vst)),0)
   :(rack.dspChain??[]).reduce((sum,slot)=>sum+dspTail(slot),0)+(rack.vstInserts??[]).reduce((sum,slot)=>sum+vstTail(slot),0);
  return Number.isFinite(tail)?tail:0;
 };
 const solo=tracks.some(track=>track.mix.solo);
 const trackTails=tracks.filter(track=>!track.mix.muted&&(!solo||track.mix.solo)).map(({mix})=>
  rackTail(mix)+(mix.vstiInstrument&&!mix.vstInserts?.some(slot=>slot.instanceId===mix.vstiInstrument?.instanceId)
   ?vstTail(mix.vstiInstrument):0)+(mix.reverbSend>0?1:0));
 const busTail=(master.buses??[]).filter(bus=>!bus.muted).reduce((sum,bus)=>sum+rackTail(bus),0);
 return Math.min(30,Math.max(0,...trackTails)+busTail+rackTail(master));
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
