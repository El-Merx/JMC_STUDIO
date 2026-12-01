import type {TrackState} from '../types/studio';
import {createDefaultMixSettings} from '../types/studio';

// Native recorder emits exactly this canonical mono WAV layout. Do not decode through an
// AudioContext (which can resample the source or reopen the suspended hardware device).
export function parseNativeMonoWav(raw:ArrayBuffer,expected?:{frames:number;sampleRate:number}){
  const v=new DataView(raw);
  if(raw.byteLength<44)throw Error('WAV nativo incompleto.');
  const tag=(at:number)=>String.fromCharCode(...new Uint8Array(raw,at,4));
  const format=v.getUint16(20,true),rate=v.getUint32(24,true),bits=v.getUint16(34,true),bytes=bits/8,n=v.getUint32(40,true);
  if(tag(0)!=='RIFF'||tag(8)!=='WAVE'||tag(12)!=='fmt '||v.getUint32(16,true)!==16||tag(36)!=='data'||
    v.getUint16(22,true)!==1||!((format===3&&bits===32)||(format===1&&bits===24))||rate<8000||rate>384000||
    v.getUint16(32,true)!==bytes||v.getUint32(28,true)!==rate*bytes||n%bytes!==0||
    v.getUint32(4,true)!==raw.byteLength-8||raw.byteLength!==44+n+n%2||n===0)throw Error('Formato WAV nativo no válido.');
  const frames=n/bytes;
  if(expected&&(frames!==expected.frames||rate!==expected.sampleRate))throw Error('El WAV no coincide con la toma confirmada.');
  const pcm=new Float32Array(frames);
  for(let i=0;i<frames;i++){
    const at=44+i*bytes;
    let x:number;
    if(format===3)x=v.getFloat32(at,true);
    else{const u=v.getUint8(at)|(v.getUint8(at+1)<<8)|(v.getUint8(at+2)<<16);x=(u>=0x800000?u-0x1000000:u)/8388608;}
    if(!Number.isFinite(x))throw Error('Muestras WAV no válidas.');
    pcm[i]=x;
  }
  return {pcm,frames,sampleRate:rate};
}
export function nativeTakeBuffer(raw:ArrayBuffer,expected?:{frames:number;sampleRate:number}){
  const parsed=parseNativeMonoWav(raw,expected);
  const buffer=new AudioBuffer({length:parsed.frames,numberOfChannels:1,sampleRate:parsed.sampleRate});
  buffer.getChannelData(0).set(parsed.pcm);
  return buffer;
}
export interface NativeTakeEntry {channel:number;blob:Blob;audioBuffer:AudioBuffer;videoUrl:string}
export function appendNativeTakeTracks(existing:TrackState[],entries:NativeTakeEntry[],meta:{device:string;backend:string;startSec:number;recordedAt:number;recovered?:boolean}):TrackState[]{
  let id=existing.reduce((m,t)=>Math.max(m,t.id),7);
  const palette=['#38bdf8','#a78bfa','#34d399','#fbbf24','#fb7185','#f97316','#22d3ee','#c084fc'];
  return [...existing,...entries.map(entry=>({
    id:++id,name:(meta.recovered?'Recuperada · ':'')+'In '+(entry.channel+1)+' ('+meta.backend.toUpperCase()+')',
    accentColor:palette[entry.channel%palette.length],mirrored:false,fitMode:'cover' as const,zoom:1,
    blob:entry.blob,videoUrl:entry.videoUrl,audioBuffer:entry.audioBuffer,durationSec:entry.audioBuffer.duration,
    trimStartSec:0,startSec:meta.startSec,recordedAtMs:meta.recordedAt,source:'recorded' as const,audioOnly:true,
    inputRoute:{deviceId:meta.device,leftChannel:entry.channel,rightChannel:entry.channel,mono:true},
    mix:createDefaultMixSettings(),
  }))];
}
