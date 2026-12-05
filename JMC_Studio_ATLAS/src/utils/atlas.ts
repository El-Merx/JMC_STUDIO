/** Visual work is independent of the AudioContext clock. */
export function wavePath(peaks:Float32Array, amplitude:number, shift:number):string {
 return Array.from(peaks,(p,i)=>{const h=Math.min(18,p*18*amplitude);return `M${(i+.5+shift).toFixed(2)} ${(20-h).toFixed(2)}v${(2*h).toFixed(2)}`;}).join(' ');
}
const pathCache=new WeakMap<Float32Array,{amplitude:number;shift:number;path:string}>();
export function cachedWavePath(peaks:Float32Array|null, amplitude:number, shift:number):string {
 if(!peaks)return '';const e=pathCache.get(peaks);if(e&&e.amplitude===amplitude&&e.shift===shift)return e.path;
 const path=wavePath(peaks,amplitude,shift);pathCache.set(peaks,{amplitude,shift,path});return path;
}
/** Never silently move a downbeat after the audible count-in. */
export function recordingAnchor(downbeat:number,now:number,lead=.04):number|null {
 return Number.isFinite(downbeat)&&Number.isFinite(now)&&downbeat-now>=lead-1e-6?downbeat:null;
}
export async function mapSequential<T,R>(items:readonly T[],map:(item:T,index:number)=>Promise<R>):Promise<R[]> {const out:R[]=[];for(let i=0;i<items.length;i++)out.push(await map(items[i],i));return out;}
export function uiInterval():number {const hz=(globalThis as any).JMCOrigin?.getProfile()?.hz;return hz===15?64:hz===60?15:33;}

/** Suspend only a non-selected visual decoder with independently owned PCM. */
export function shouldSuspendPreview(singleTrackId:number|null,trackId:number,hasIndependentPcm:boolean):boolean {
 return hasIndependentPcm && singleTrackId!==null && trackId!==singleTrackId;
}

/** Continuous visual corrections share a decoder budget. User seeks and real
 * clip boundaries are not governed by this helper. No audio clock mutation. */
export function allowPreviewDriftSeek(nowMs:number,lastGlobalMs:number,lastTrackMs?:number):boolean {
 return nowMs-lastGlobalMs>=160 && nowMs-(lastTrackMs??-Infinity)>=1500;
}
