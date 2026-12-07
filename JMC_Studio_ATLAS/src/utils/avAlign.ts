// Match the same microphone signal in the PCM and the recorder's encoded audio.
// A positive result means video time must advance relative to PCM time.
export function matchRecordedAudio(pcm:AudioBuffer, encoded:AudioBuffer):{offsetSec:number;score:number}|null {
 const rate=500;
 function envelope(b:AudioBuffer){
  const n=Math.min(Math.floor(b.duration*rate),rate*60),out=new Float32Array(n),a=b.getChannelData(0),r=b.numberOfChannels>1?b.getChannelData(1):a;
  for(let i=0;i<n;i++){let sum=0;const lo=Math.floor(i*b.sampleRate/rate),hi=Math.min(a.length,Math.floor((i+1)*b.sampleRate/rate));for(let j=lo;j<hi;j+=2)sum+=a[j]*a[j]+r[j]*r[j];out[i]=Math.log1p(100*Math.sqrt(sum/Math.max(1,hi-lo)));}
  // Local changes are more discriminative than steady tones or silence.
  for(let i=n-1;i>0;i--)out[i]=out[i]-out[i-1];out[0]=0;return out;
 }
 const a=envelope(pcm),b=envelope(encoded),maxLag=rate*2,minLag=-rate;
 const scores:{lag:number;score:number}[]=[];
 // At most 12 seconds of informative audio; bounded cost on long sessions.
 const limit=Math.min(a.length,rate*12);
 if(limit<rate*.35)return null;
 for(let lag=minLag;lag<=maxLag;lag++){
  let xy=0,xx=0,yy=0,count=0;
  for(let i=Math.max(2,-lag+2);i<Math.min(limit,b.length-lag);i++){const x=a[i],y=b[i+lag];xy+=x*y;xx+=x*x;yy+=y*y;count++;}
  if(count<rate*.3||xx<.02||yy<.02)continue;
  scores.push({lag,score:xy/Math.sqrt(xx*yy)});
 }
 scores.sort((x,y)=>y.score-x.score);const best=scores[0];if(!best)return null;
 const rival=scores.find(s=>Math.abs(s.lag-best.lag)>rate*.035);
 if(best.score<.43||best.score-(rival?.score??0)<.065)return null;
 return {offsetSec:best.lag/rate,score:best.score};
}

// Time from the chosen project cursor to the next beat. The pre-count finishes
// on the cursor but follows the same rhythmic phase as the ongoing click.
export function countInPhase(position:number,interval:number,beats?:readonly number[]|null):number {
 if(!Number.isFinite(position)||!Number.isFinite(interval)||interval<=0)return 0;
 const next=beats?.find(b=>b>=position-.006);
 if(beats?.length&&next===undefined)return 0;
 const delta=next===undefined?(interval-(position%interval))%interval:Math.max(0,next-position);
 return delta<.006||interval-delta<.006?0:Math.max(0,Math.min(interval-.006,delta));
}

// Reject an implausible automatic shift relative to the recorder's start estimate.
// This is a conservative guard, not a measurement of physical camera latency.
export function plausibleAvMatch<T extends {offsetSec:number;score:number}>(match:T|null,expectedSec:number):T|null {
 return match&&Number.isFinite(expectedSec)&&Math.abs(match.offsetSec-expectedSec)<=.35?match:null;
}

export type CameraSourceKind = 'scrcpy' | 'obs_virtual' | 'physical';

/** Classify camera pipeline by device label to suggest realistic image delay compensation (video-only, never alters audio). */
export function detectCameraSourceKind(label?: string | null): CameraSourceKind {
 const s = String(label || '').toLowerCase();
 if (/scrcpy|android|droidcam|iriun|camo|epoccam|ivcam/.test(s)) return 'scrcpy';
 if (/obs\s*virtual|obs-camera|obs\s*camera|virtual\s*cam|snap\s*camera|ndi\s*webcam/.test(s)) return 'obs_virtual';
 return 'physical';
}

export function defaultVideoLatencyMsForCamera(label?: string | null): number {
 const kind = detectCameraSourceKind(label);
 if (kind === 'scrcpy') return 140;
 if (kind === 'obs_virtual') return 100;
 return 45;
}

/**
 * Resolve per-device video image delay compensation (ms).
 * Never imposes an automatic uncalibrated delay: returns 0 ms until the user
 * calibrates or explicitly configures compensation for this device.
 */
export function resolveVideoDeviceLatencyMs(
 deviceId: string | null | undefined,
 _label: string | null | undefined,
 overrides?: Record<string, number> | null
): number {
 const key = deviceId && deviceId.trim() ? deviceId.trim() : '__default__';
 const raw = overrides?.[key];
 if (typeof raw === 'number' && Number.isFinite(raw)) {
  return Math.max(-500, Math.min(1000, Math.round(raw)));
 }
 return 0;
}

/** A visible clap marks the search centre in the take's unshifted PCM timeline. */
export function calibrateVideoClap(
 pcm: AudioBuffer, visibleClapSourceSec: number, priorVideoAdvanceMs: number
): number | null {
 if(!Number.isFinite(visibleClapSourceSec)||!Number.isFinite(priorVideoAdvanceMs))return null;
 const sr=pcm.sampleRate,step=Math.max(1,Math.round(sr*.005));
 const first=Math.max(0,Math.round((visibleClapSourceSec-.45)*sr));
 const end=Math.min(pcm.length,Math.round((visibleClapSourceSec+.4)*sr));
 const left=pcm.getChannelData(0),right=pcm.numberOfChannels>1?pcm.getChannelData(1):left;
 const windows:{frame:number;peak:number;score:number}[]=[];
 for(let start=first;start+step<=end;start+=step){
  let peak=0,frame=start;
  for(let i=start;i<start+step;i++){
   const level=Math.max(Math.abs(left[i]),Math.abs(right[i]));
   if(level>peak){peak=level;frame=i;}
  }
  const previous=windows.slice(-5);
  const floor=previous.reduce((sum,win)=>sum+win.peak,0)/Math.max(1,previous.length);
  windows.push({frame,peak,score:previous.length===5&&peak>=.025?Math.max(0,peak-4*floor):0});
 }
 const strongest=windows.reduce<typeof windows[number]|null>((best,win)=>!best||win.score>best.score?win:best,null);
 if(!strongest||strongest.score<.02)return null;
 if(windows.some(win=>Math.abs(win.frame-strongest.frame)>sr*.05&&win.score>=strongest.score*.65))return null;
 const deltaMs=Math.round((visibleClapSourceSec-strongest.frame/sr)*1000);
 return Math.max(-1000,Math.min(1000,priorVideoAdvanceMs+deltaMs));
}
