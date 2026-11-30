/** Audio preferences are local to the workstation, not part of project data. */
export type AudioProfile = 'interactive' | 'balanced' | 'stable';
export type AudioPrecision = {profile:AudioProfile; rate:0|44100|48000|96000; channels:2|18; headroom:0|-6|-12};
export const audioPrecisionDefaults:AudioPrecision={profile:'balanced',rate:0,channels:18,headroom:0};
const key='jmc-atlas-audio-precision';
export function normalizeAudioPrecision(raw:Partial<AudioPrecision>|null):AudioPrecision {
 return {profile:raw?.profile==='interactive'||raw?.profile==='stable'?raw.profile:'balanced',rate:raw?.rate===44100||raw?.rate===48000||raw?.rate===96000?raw.rate:0,channels:raw?.channels===2?2:18,headroom:raw?.headroom===-6||raw?.headroom===-12?raw.headroom:0};
}
export function readAudioPrecision():AudioPrecision {try{return normalizeAudioPrecision(JSON.parse(localStorage.getItem(key)||'null'));}catch{return {...audioPrecisionDefaults};}}
export function saveAudioPrecision(p:AudioPrecision):boolean {try{localStorage.setItem(key,JSON.stringify(normalizeAudioPrecision(p)));return true;}catch{return false;}}
export function precisionContextOptions(p:AudioPrecision):AudioContextOptions {return {latencyHint:p.profile==='balanced'?.04:p.profile==='stable'?'playback':'interactive',...(p.rate?{sampleRate:p.rate}:{})};}
// Cache the last *target*, not the instantaneous value of an unfinished ramp.
const targets=new WeakMap<AudioParam,number>();
export function setAudioTarget(p:AudioParam,v:number,now:number,tc=.015):boolean {
 if(!Number.isFinite(v)||targets.get(p)===v)return false;
 if(!targets.has(p)&&p.value===v){targets.set(p,v);return false;}
 if(typeof p.cancelAndHoldAtTime==='function')p.cancelAndHoldAtTime(now);
 else {const current=p.value;p.cancelScheduledValues(now);p.setValueAtTime(current,now);}
 p.setTargetAtTime(v,now,tc);targets.set(p,v);return true;
}
export const TRANSPORT_FADE_SEC=.006;
export function scheduleTransportEnvelope(g:AudioParam,start:number,length:number):void {
 const fade=Math.min(TRANSPORT_FADE_SEC,length/2);g.setValueAtTime(0,start);g.linearRampToValueAtTime(1,start+fade);g.setValueAtTime(1,start+length-fade);g.linearRampToValueAtTime(0,start+length);
}
