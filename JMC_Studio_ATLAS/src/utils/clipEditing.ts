import type {AutomationLane, TrackState} from '../types/studio';
export interface ClipRegion {start:number;end:number;fadeIn:number;fadeOut:number;timelineStart?:number;gainDb?:number;}
const MIN=.01;
export const regionStart=(r:ClipRegion)=>r.timelineStart??r.start;
export const regionEnd=(r:ClipRegion)=>regionStart(r)+r.end-r.start;
export const hasMovedClips=(t:Pick<TrackState,'clipRegions'>)=>!!t.clipRegions?.some(r=>Math.abs(regionStart(r)-r.start)>1e-8);
export function clipSourceTime(t:Pick<TrackState,'clipRegions'|'startSec'|'mix'|'durationSec'>,time:number):number|null {const local=time-(t.startSec??0)-t.mix.syncOffsetMs/1000;if(t.clipRegions===undefined)return local>=0&&local<t.durationSec?local:null;const r=t.clipRegions.find(r=>local>=regionStart(r)&&local<regionEnd(r));const source=r?r.start+local-regionStart(r):null;return source!==null&&source>=0&&source<t.durationSec?source:null;}
export function moveClip(regions:ClipRegion[],index:number,at:number):ClipRegion[]{const r=regions[index];if(!r||!Number.isFinite(at))return regions;const dest=Math.max(0,Math.round(at*1000)/1000),end=dest+r.end-r.start;if(end>3600||regions.some((x,i)=>i!==index&&dest<regionEnd(x)-1e-8&&end>regionStart(x)+1e-8)||Math.abs(dest-regionStart(r))<1e-8)return regions;return regions.map((x,i)=>i===index?{...x,timelineStart:dest}:x).sort((a,b)=>regionStart(a)-regionStart(b));}
export const clipExtent=(t:Pick<TrackState,'durationSec'|'clipRegions'>)=>Math.max(t.durationSec,...(t.clipRegions??[]).map(regionEnd));
export function clipRegions(duration:number, edits?:readonly ClipRegion[]):ClipRegion[]{
 if(!Number.isFinite(duration)||duration<=0)return [];
 if(edits===undefined)return [{start:0,end:duration,fadeIn:0,fadeOut:0}];
 let last=0;const result:ClipRegion[]=[];const moved=edits.some(r=>r&&r.timelineStart!==undefined);
 for(const r of edits.slice(0,128)){
  if(!r||![r.start,r.end,r.fadeIn,r.fadeOut].every(Number.isFinite))continue;
  const start=Math.max(moved?0:last,Math.min(duration,r.start)),end=Math.min(duration,r.end);if(end-start<MIN-1e-8)continue;
  const fadeIn=Math.max(0,Math.min(end-start,r.fadeIn)),fadeOut=Math.max(0,Math.min(end-start,r.fadeOut));const dest=r.timelineStart===undefined?start:r.timelineStart;if(!Number.isFinite(dest)||dest<0||dest+end-start>Math.max(3600,duration)+1e-8)continue;
  const gainDb=typeof r.gainDb==='number'&&Number.isFinite(r.gainDb)?Math.max(-48,Math.min(24,r.gainDb)):undefined;
  result.push({start,end,fadeIn,fadeOut,...(r.timelineStart===undefined?{}:{timelineStart:dest}),...(gainDb===undefined||gainDb===0?{}:{gainDb})});last=end;
 }
 if(!moved)return result;const ordered=result.sort((a,b)=>regionStart(a)-regionStart(b)),valid:ClipRegion[]=[];for(const r of ordered)if(!valid.length||regionStart(r)>=regionEnd(valid[valid.length-1])-1e-8)valid.push(r);return valid;
}
export function splitClip(regions:ClipRegion[],index:number,at:number):ClipRegion[]{const r=regions[index];if(!r||regions.length>=128||at-r.start<MIN||r.end-at<MIN)return regions;return [...regions.slice(0,index),{...r,end:at,fadeIn:Math.min(r.fadeIn,at-r.start),fadeOut:0},{...r,start:at,...(r.timelineStart===undefined?{}:{timelineStart:regionStart(r)+at-r.start}),fadeIn:0,fadeOut:Math.min(r.fadeOut,r.end-at)},...regions.slice(index+1)];}
export function trimClip(regions:ClipRegion[],index:number,start:number,end:number,fadeIn:number,fadeOut:number):ClipRegion[]{const r=regions[index];if(!r||![start,end,fadeIn,fadeOut].every(Number.isFinite))return regions;start=Math.max(r.start,start);end=Math.min(r.end,end);if(end-start<MIN)return regions;return regions.map((v,i)=>i===index?{...v,start,end,...(v.timelineStart===undefined?{}:{timelineStart:regionStart(v)+start-v.start}),fadeIn:Math.max(0,Math.min(end-start,fadeIn)),fadeOut:Math.max(0,Math.min(end-start,fadeOut))}:v);}
/** Bidirectional non-destructive trim: can both shorten and re-extend within [0, sourceDuration] without colliding with neighbours. */
export function trimClipBidirectional(regions:ClipRegion[],index:number,newStart:number,newEnd:number,sourceDuration:number):ClipRegion[]{
 const r=regions[index];if(!r||![newStart,newEnd,sourceDuration].every(Number.isFinite)||sourceDuration<=0)return regions;
 const clampedStart=Math.max(0,Math.min(sourceDuration-MIN,newStart));
 const clampedEnd=Math.max(clampedStart+MIN,Math.min(sourceDuration,newEnd));
 const nextTimelineStart=Math.max(0,regionStart(r)+(clampedStart-r.start));
 const nextTimelineEnd=nextTimelineStart+(clampedEnd-clampedStart);
 if(regions.some((x,i)=>i!==index&&nextTimelineStart<regionEnd(x)-1e-8&&nextTimelineEnd>regionStart(x)+1e-8))return regions;
 const dur=clampedEnd-clampedStart;
 return regions.map((v,i)=>i===index?{...v,start:clampedStart,end:clampedEnd,...(v.timelineStart===undefined&&Math.abs(nextTimelineStart-clampedStart)<1e-8?{}:{timelineStart:nextTimelineStart}),fadeIn:Math.min(v.fadeIn,dur),fadeOut:Math.min(v.fadeOut,dur)}:v);
}
export function applyCrossfade(regions:ClipRegion[],leftIndex:number,durationSec:number):ClipRegion[]{
 const a=regions[leftIndex],b=regions[leftIndex+1];
 if(!a||!b||!Number.isFinite(durationSec)||durationSec<=0)return regions;
 const maxDur=Math.min((a.end-a.start)*0.5,(b.end-b.start)*0.5,durationSec);
 if(maxDur<=0)return regions;
 return regions.map((v,i)=>i===leftIndex?{...v,fadeOut:maxDur}:i===leftIndex+1?{...v,fadeIn:maxDur}:v);
}
export function setClipGainDb(regions:ClipRegion[],index:number,gainDb:number):ClipRegion[]{
 if(!regions[index]||!Number.isFinite(gainDb))return regions;
 const clamped=Math.max(-48,Math.min(24,Math.round(gainDb*100)/100));
 return regions.map((v,i)=>i===index?{...v,gainDb:clamped}:v);
}
export function computeNormalizeGainDb(samples:Float32Array,targetPeakDb=-1.0):number{
 let peak=0;for(let i=0;i<samples.length;i++){const a=Math.abs(samples[i]);if(a>peak)peak=a;}
 if(peak<=1e-6)return 0;
 const curDb=20*Math.log10(peak);
 return Math.max(-48,Math.min(24,Math.round((targetPeakDb-curDb)*100)/100));
}
export function nudgeClipSamples(regions:ClipRegion[],index:number,deltaSamples:number,sampleRate:number):ClipRegion[]{
 const r=regions[index];if(!r||!Number.isFinite(deltaSamples)||sampleRate<=0)return regions;
 const dest=Math.max(0,regionStart(r)+deltaSamples/sampleRate);
 const end=dest+(r.end-r.start);
 if(end>3600||regions.some((x,i)=>i!==index&&dest<regionEnd(x)-1e-8&&end>regionStart(x)+1e-8))return regions;
 return regions.map((v,i)=>i===index?{...v,timelineStart:dest}:v).sort((a,b)=>regionStart(a)-regionStart(b));
}
export function snapTimeUniversal(
 timeSec:number,
 opts:{bpm:number;beatsPerBar?:number;subdivision?:number;markers?:number[];clipEdges?:number[];thresholdSec?:number}
):number{
 if(!Number.isFinite(timeSec)||timeSec<0)return 0;
 const bpm=Math.max(20,Math.min(300,opts.bpm||120));
 const sub=Math.max(0.25,opts.subdivision??1); // 1=beat, 4=bar(4/4), 0.25=16th
 const gridStep=(60/bpm)*sub;
 const gridSnap=Math.round(timeSec/gridStep)*gridStep;
 const thr=opts.thresholdSec??Math.min(0.08,gridStep*0.35);
 let best=timeSec;
 let bestDist=thr;
 const consider=(cand:number)=>{const d=Math.abs(cand-timeSec);if(d<bestDist){bestDist=d;best=cand;}};
 consider(gridSnap);
 for(const m of opts.markers??[])consider(m);
 for(const e of opts.clipEdges??[])consider(e);
 return Math.max(0,best);
}
export function evaluateAutomationLane(lane:AutomationLane,timeSec:number):number|null{
 if(!lane.enabled||!lane.points.length)return null;
 const pts=[...lane.points].sort((a,b)=>a.timeSec-b.timeSec);
 if(timeSec<=pts[0].timeSec)return pts[0].value;
 if(timeSec>=pts[pts.length-1].timeSec)return pts[pts.length-1].value;
 for(let i=0;i<pts.length-1;i++){
  const a=pts[i],b=pts[i+1];
  if(timeSec>=a.timeSec&&timeSec<=b.timeSec){
   const span=b.timeSec-a.timeSec;
   if(span<=1e-9)return b.value;
   const t=(timeSec-a.timeSec)/span;
   if(a.curve==='step')return a.value;
   if(a.curve==='smooth')return a.value+(b.value-a.value)*(t*t*(3-2*t));
   return a.value+(b.value-a.value)*t;
  }
 }
 return pts[pts.length-1].value;
}
export function clipVisible(track:Pick<TrackState,'clipRegions'|'startSec'|'mix'|'durationSec'>,time:number){return track.clipRegions===undefined||clipSourceTime(track,time)!==null;}
const clipCache=new WeakMap<AudioBuffer,{key:string;buffer:AudioBuffer}>();
const clipOriginals=new WeakMap<AudioBuffer,AudioBuffer>();
export function originalClipAudio(b:AudioBuffer){return clipOriginals.get(b)??b;}
export function renderClipAudio(source:AudioBuffer,edits:readonly ClipRegion[]|undefined):AudioBuffer{
 source=originalClipAudio(source);
 if(edits===undefined){clipCache.delete(source);return source;}
 const regions=clipRegions(source.duration,edits);const key=JSON.stringify(regions);const cached=clipCache.get(source);if(cached?.key===key)return cached.buffer;
 // A split with no gaps, gain changes or fades is metadata only, and produces the original samples.
 if(regions.length&&regions[0].start===0&&Math.abs(regions.at(-1)!.end-source.duration)<1e-8&&regions.every((r,i)=>regionStart(r)===r.start&&!r.fadeIn&&!r.fadeOut&&!r.gainDb&&(i===0||Math.abs(r.start-regions[i-1].end)<1e-8))){clipCache.delete(source);return source;}
 const length=Math.max(source.length,...regions.map(r=>Math.round(regionStart(r)*source.sampleRate)+Math.round(r.end*source.sampleRate)-Math.round(r.start*source.sampleRate)));
 if(length*source.numberOfChannels*4>256*1024*1024)throw Error('Esta toma supera el límite de 256 MB para edición de clips.');
 const b=new AudioBuffer({length,numberOfChannels:source.numberOfChannels,sampleRate:source.sampleRate}),sr=source.sampleRate;
 for(let c=0;c<source.numberOfChannels;c++){const input=source.getChannelData(c),out=b.getChannelData(c);for(const [ri,r] of regions.entries()){const a=Math.max(0,Math.round(r.start*sr)),z=Math.min(source.length,Math.round(r.end*sr)),dest=Math.round(regionStart(r)*sr),previous=regions[ri-1],next=regions[ri+1],edge=Math.min(Math.round(sr*.003),Math.floor((z-a)/2)),fi=Math.max(Math.round(r.fadeIn*sr),(a>0||dest>0)&&(!previous||Math.abs(previous.end-r.start)>1/sr||Math.abs(regionEnd(previous)-regionStart(r))>1/sr)?edge:0),fo=Math.max(Math.round(r.fadeOut*sr),(z<source.length||dest+z-a<length)&&(!next||Math.abs(next.start-r.end)>1/sr||Math.abs(regionEnd(r)-regionStart(next))>1/sr)?edge:0),clipGain=r.gainDb?Math.pow(10,r.gainDb/20):1;out.set(input.subarray(a,z),dest);for(let i=a;i<z;i++){let gain=clipGain;if(fi>0&&i-a<fi)gain*=((i-a)/fi);if(fo>0&&z-1-i<fo)gain*=((z-1-i)/fo);if(gain!==1)out[dest+i-a]*=gain;}}}
 clipCache.set(source,{key,buffer:b});clipOriginals.set(b,source);return b;
}
export function playbackClipTrack(t:TrackState):TrackState{if(!t.audioBuffer||t.clipRegions===undefined)return t;return {...t,audioBuffer:renderClipAudio(t.audioBuffer,t.clipRegions)};}
