import type {TrackState,VstPluginSlot} from '../types/studio';
export interface FreezeContext {room:string;bpm:number;timeSignature:string;followReferenceTempo:boolean}
export interface PreparedFreeze {source:AudioBuffer;key:string;states:string;pcm:AudioBuffer}
export function freezeSlots(t:TrackState):VstPluginSlot[]{
 return (t.mix.vstInserts??[]).filter(v=>v.enabled&&!v.bypassed&&!v.isInstrument);
}
export function freezeEligible(t:TrackState):boolean{
 const m=t.mix,slots=freezeSlots(t);
 return Boolean(t.audioBuffer&&t.audioBuffer.length&& !t.isInstrumentTrack&&!t.midiClip&&!m.vstiInstrument&&slots.length&&
  slots.every(v=>!v.missingOnSystem&&(v.dryWet??100)===100&&v.sidechainSourceTrackId==null)&&
  m.sidechainSourceTrackId==null&&!(m.auxSends??[]).some(s=>s.enabled)&&
  !(t.automationLanes??[]).some(l=>l.enabled)&&!m.gateEnabled&&!m.phaseInvertL&&!m.phaseInvertR&&
  (m.stereoWidth==null||m.stereoWidth===100)&&!m.nativeFx);
}
/** Fader, pan, routing, mute and solo remain live; all signal-affecting edits invalidate the pre-fader cache. */
export function freezeKey(t:TrackState,c:FreezeContext):string{
 const m=t.mix;
 return JSON.stringify([t.id,t.startSec,t.mix.syncOffsetMs,t.clipRegions,m.eqLow,m.eqMid,m.eqHigh,m.compEnabled,
  m.reverbSend,m.gateEnabled,m.phaseInvertL,m.phaseInvertR,m.stereoWidth,m.nativeFx,m.dspChain,m.inserts,
  m.vstInserts,m.vstiInstrument,t.midiClip,t.automationLanes,m.sidechainSourceTrackId,m.auxSends,c]);
}
export function matchesFreeze(t:TrackState|undefined,c:FreezeContext,f:PreparedFreeze):boolean{
 return Boolean(t&&freezeEligible(t)&&t.audioBuffer===f.source&&freezeKey(t,c)===f.key);
}
/** The track already contains the edited timeline buffer; never reapply regions or session offset. */
export function freezeRenderTrack(t:TrackState):TrackState{
 if(!freezeEligible(t))throw Error('Freeze solo admite audio grabado con VST FX independientes (100% wet, sin sidechain, MIDI, automatización ni aux).');
 return {...t,clipRegions:undefined,startSec:0,automationLanes:[],mix:{...t.mix,volume:80,pan:0,muted:false,solo:false,
   busId:'master',auxSends:[],syncOffsetMs:0,monitorMode:'off',inputMonitorEnabled:false}};
}
