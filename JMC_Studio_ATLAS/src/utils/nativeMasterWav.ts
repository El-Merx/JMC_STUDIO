import {MasterWavWriter} from './masterWavWriter';
// The native asynchronous disk writer emits the canonical 44-byte Float32 stereo WAV.
export async function readNativeMasterHeader(blob:Blob,duration:number){
 const header=await blob.slice(0,44).arrayBuffer(),v=new DataView(header);
 if(header.byteLength!==44)throw Error('Cabecera del máster nativo incompleta.');
 const label=(p:number)=>String.fromCharCode(...new Uint8Array(header,p,4));
 const sr=v.getUint32(24,true),bytes=v.getUint32(40,true),frames=bytes/8;
 if(label(0)!=='RIFF'||label(8)!=='WAVE'||label(12)!=='fmt '||label(36)!=='data'||v.getUint32(16,true)!==16||v.getUint16(20,true)!==3||v.getUint16(22,true)!==2||v.getUint16(34,true)!==32||v.getUint16(32,true)!==8||sr<8000||sr>384000||bytes+44!==blob.size||v.getUint32(4,true)!==blob.size-8||!Number.isInteger(frames)||frames!==Math.round(duration*sr))
   throw Error('Formato, frecuencia o longitud del máster nativo incorrectos.');
 return {sr,frames};
}
export async function nativeMasterToPcm16(blob:Blob,duration:number,signal?:AbortSignal){
 const {sr,frames}=await readNativeMasterHeader(blob,duration),writer=new MasterWavWriter(sr,frames,false);
 for(let offset=0;offset<frames;offset+=16384){
   signal?.throwIfAborted();
   const count=Math.min(16384,frames-offset),bytes=await blob.slice(44+offset*8,44+(offset+count)*8).arrayBuffer(),v=new DataView(bytes);
   const l=new Float32Array(count),r=new Float32Array(count);
   for(let i=0;i<count;i++){l[i]=v.getFloat32(i*8,true);r[i]=v.getFloat32(i*8+4,true);}
   writer.write(l,r,offset);
 }
 signal?.throwIfAborted();return writer.finish();
}
