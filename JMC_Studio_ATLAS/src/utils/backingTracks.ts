import type { TrackState } from '../types/studio';
import type { ImportedAudio } from './reference';

export function isDrums(t: Pick<TrackState,'name'>){
 return /\b(drums?|drumkit|bateria|batería|kit de bateria)\b/i.test(t.name.normalize('NFD').replace(/[\u0300-\u036f]/g,''));
}
export function cameras(tracks:TrackState[], template:number){return tracks.filter(t=>t.id<8&&!t.audioOnly).slice(0,template);}
export function sessionChannels(tracks:TrackState[], template:number){return [...cameras(tracks,template),...tracks.filter(t=>t.audioOnly&&(t.blob||t.audioBuffer||t.pagedPcmSessionId||t.isInstrumentTrack||t.midiClip))];}
export function masterGuide(tracks:TrackState[]){return tracks.find(t=>t.audioOnly&&t.referenceInfo&&t.referenceInfo.role!=='rhythm')??tracks.find(t=>t.audioOnly&&t.referenceInfo);}
export function tempoPriority(t:TrackState){
 if(t.referenceInfo?.source==='manual'||t.referenceInfo?.midi)return 0;
 if(t.audioOnly&&isDrums(t))return 1;
 if(t.referenceInfo)return 2;
 if(t.source==='recorded')return 3;
 return t.audioOnly?9:4;
}
/** Old sessions used the eight camera slots for audio; migrate without deleting any take. */
export function migrateBacking(tracks:TrackState[], defaults:TrackState[], analyze?:(b:AudioBuffer)=>import('./reference').ReferenceGrid|null){
 const camera=defaults.map(t=>tracks.find(x=>x.id===t.id&&!x.audioOnly)??t);
 const candidates=tracks.filter(t=>t.audioOnly&&(t.blob||t.audioBuffer||t.pagedPcmSessionId||t.isInstrumentTrack||t.midiClip));
 // Existing track IDs are project identities, not positions in the mixer. Only migrate
 // legacy camera-slot audio or duplicate/invalid IDs, without colliding with valid saved IDs.
 const reserved=new Set(candidates.map(t=>t.id).filter(id=>Number.isSafeInteger(id)&&id>=8));
 const used=new Set<number>();let nextId=8;
 const backing=candidates.map(t=>{
  if(Number.isSafeInteger(t.id)&&t.id>=8&&!used.has(t.id)){used.add(t.id);return {...t};}
  while(reserved.has(nextId)||used.has(nextId))nextId++;
  const id=nextId++;used.add(id);return {...t,id};
 });
 const drums=backing.find(t=>isDrums(t)&&t.audioBuffer);
 if(drums&&!drums.referenceInfo&&analyze)drums.referenceInfo={midi:false,role:'rhythm',source:'drums',grid:analyze(drums.audioBuffer!)};
 return [...camera,...backing];
}
export function makeBackingTrack(d:ImportedAudio,id:number,base:TrackState,muted=false):TrackState {
 return {...base,id,name:d.name.replace(/\.[a-z0-9]+$/i,''),blob:d.blob,videoUrl:URL.createObjectURL(d.blob),audioBuffer:d.buffer,durationSec:d.buffer.duration,source:'uploaded',trimStartSec:0,startSec:0,recordedAtMs:null,audioOnly:true,referenceInfo:d.referenceInfo,mix:{...base.mix,muted,stereoInput:d.buffer.numberOfChannels>1,reverbSend:0}};
}

export function chooseTempoTrack(tracks:TrackState[],exclude:number|null=null){
 return tracks.filter(t=>t.id!==exclude&&tempoPriority(t)<9&&((t.referenceInfo?.midi&&t.referenceInfo?.grid)||(t.audioBuffer&&(t.referenceInfo||t.audioBuffer.duration>=4)))).sort((a,b)=>tempoPriority(a)-tempoPriority(b)||((a.recordedAtMs??a.id)-(b.recordedAtMs??b.id)))[0];
}
export async function prepareBacking(files:File[],asGuide:boolean,tracks:TrackState[],deps:{defaults:()=>TrackState[];decode:(f:File,g:boolean)=>Promise<ImportedAudio>;analyze:(b:AudioBuffer)=>import('./reference').ReferenceGrid|null;wav:(b:AudioBuffer)=>Blob;music:typeof import('./musicClient').musicRequest},progress:(s:string)=>void=()=>{},neural=true){
 if(!files.length||files.length>24)throw Error('Importa de 1 a 24 pistas de acompañamiento.');
 const original=masterGuide(tracks);let decoded:ImportedAudio[];let midi=false;let warning='';
 if(asGuide&&/\.midi?$/i.test(files[0].name)){
  midi=true;progress('Preparando MIDI multipista con SoundFont…');
  const result=await deps.music('midi',files[0],progress);
  if(result.memoryMode==='compact-mono')warning=' · Modo compacto: instrumentos MONO, referencia estéreo; tempo y pistas intactos.';
  decoded=[];
  for(const [i,file] of result.files.entries()){progress(`Cargando audio MIDI ${i+1}/${result.files.length}…`);decoded.push(await deps.decode(file,false));}
  if(decoded.length<2)throw Error('El motor MIDI no devolvió pistas.');
  decoded[0].name=files[0].name;decoded[0].referenceInfo={midi:true,grid:result.grid,source:'midi',role:'master'};
 }else{
  decoded=[];for(const f of files){decoded.push(await deps.decode(f,asGuide));}
  if(asGuide&&decoded[0].referenceInfo)decoded[0].referenceInfo={...decoded[0].referenceInfo,source:'audio',role:'master'};
 }
 if(!asGuide&&original?.referenceInfo?.role!=='rhythm'&&original&&decoded.some(d=>Math.abs(d.buffer.duration-original.durationSec)>.35))throw Error('Los stems deben tener la misma duración que la referencia. No se cambió la sesión.');
 if(!asGuide){
  const drums=decoded.find(d=>isDrums(d));
  if(drums){let grid=deps.analyze(drums.buffer);let source:'drums'|'neural'='drums';
   if(neural&&drums.buffer.duration<=300){try{progress('Analizando batería con Beat This!…');grid=(await deps.music('tempo',deps.wav(drums.buffer),progress)).grid;source='neural';}catch(e){warning=' · IA de tempo no disponible: se conservó la estimación local de batería. '+(e instanceof Error?e.message.slice(0,180):'');}}
   drums.referenceInfo={midi:false,grid:grid&&(grid.confidence>=.16||(source==='neural'&&grid.confidenceMeasured===false))?grid:null,role:'rhythm',source};
  }else if(!original){const candidate=decoded.find(d=>/\b(percussion|percusion)\b/i.test(d.name.normalize('NFD').replace(/[\u0300-\u036f]/g,'')));if(candidate)candidate.referenceInfo={midi:false,grid:deps.analyze(candidate.buffer),role:'rhythm',source:'drums'};}
 }
 const keep=asGuide?[]:original&&original.referenceInfo?.role!=='rhythm'?[{...original,id:8,mix:{...original.mix,muted:true,solo:false}}]:[];
 const base=deps.defaults();const next=[...base.map(t=>tracks.find(x=>x.id===t.id&&!x.audioOnly)??t),...keep];
 decoded.forEach((d,i)=>next.push(makeBackingTrack(d,8+keep.length+i,base[i%base.length],midi&&i===0)));
 return {next,grid:chooseTempoTrack(next)?.referenceInfo?.grid??null,midi,warning,count:midi?decoded.length-1:decoded.length};
}
