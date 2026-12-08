import type {ExportOptions,ExportCompositeResult} from './videoExporter';
import type {TrackState} from '../types/studio';
import {captureMasterWavBlocks} from './wavExport';
import {compositionTiles,outputAspect,paintComposition,loadCompositionLogo} from './exportComposition';
import {getExportDimensions,computeExportBitrates} from './gridLayout';
import {sessionChannels} from './backingTracks';
import {playbackClipTrack,hasMovedClips,clipRegions,regionStart,regionEnd} from './clipEditing';
import {effectiveVisualFx,hasVisualFx} from './visualFx';
import {frameClock} from './frameMux';
const api='/api/native-render';
const cap=32*1024*1024;
const wait=()=>new Promise<void>(r=>setTimeout(r,0));
async function request(path:string,init:RequestInit={},signal?:AbortSignal){const timeout=AbortSignal.timeout(240000);const r=await fetch(api+path,{...init,headers:{'x-jmc-studio':'1',...init.headers},signal:signal?AbortSignal.any([signal,timeout]):timeout});if(!r.ok){let message=`HTTP ${r.status}`;try{message=(await r.json()).message||message;}catch{}throw Error(message);}return r;}
export async function nativeAvailability(signal?:AbortSignal):Promise<{available:boolean;version:string}>{try{return await (await request('/status',{},signal)).json();}catch{return {available:false,version:''};}}
export function sourceFramePlan(t:Pick<TrackState,'startSec'|'mix'|'durationSec'|'audioBuffer'|'trimStartSec'>,scope:number,fps:number,count:number){const start=(t.startSec??0)+t.mix.syncOffsetMs/1000;const first=Math.max(0,Math.min(count,Math.ceil((start-scope)*fps-1e-8)));const end=Math.max(first,Math.min(count,Math.ceil((start+t.durationSec-scope)*fps-1e-8)));const offset=scope+first/fps-start+(t.audioBuffer?(t.trimStartSec||0)+(t.mix.videoAdvanceMs??0)/1000:0);return {first,end,offset};}
export function sourceFramePlans(t:TrackState,scope:number,fps:number,count:number){if(!hasMovedClips(t))return [sourceFramePlan(t,scope,fps,count)];const base=(t.startSec??0)+t.mix.syncOffsetMs/1000;return clipRegions(t.durationSec,t.clipRegions).map(r=>{const start=base+regionStart(r),end=base+regionEnd(r),first=Math.max(0,Math.min(count,Math.ceil((start-scope)*fps-1e-8))),last=Math.max(first,Math.min(count,Math.ceil((end-scope)*fps-1e-8)));return {first,end:last,offset:scope+first/fps-start+r.start+(t.audioBuffer?(t.trimStartSec||0)+(t.mix.videoAdvanceMs??0)/1000:0)};}).filter(p=>p.end>p.first);}
export function floatMasterWav(pcm:AudioBuffer){const frames=pcm.length,channels=2,bytes=frames*channels*4;const v=new DataView(new ArrayBuffer(44+bytes));const text=(p:number,s:string)=>{for(let i=0;i<s.length;i++)v.setUint8(p+i,s.charCodeAt(i));};text(0,'RIFF');v.setUint32(4,bytes+36,true);text(8,'WAVE');text(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,3,true);v.setUint16(22,channels,true);v.setUint32(24,pcm.sampleRate,true);v.setUint32(28,pcm.sampleRate*8,true);v.setUint16(32,8,true);v.setUint16(34,32,true);text(36,'data');v.setUint32(40,bytes,true);const l=pcm.getChannelData(0),r=pcm.getChannelData(Math.min(1,pcm.numberOfChannels-1));for(let i=0;i<frames;i++){v.setFloat32(44+i*8,l[i],true);v.setFloat32(48+i*8,r[i],true);}return new Blob([v.buffer],{type:'audio/wav'});}
async function dimensions(url:string,signal?:AbortSignal){const v=document.createElement('video');v.preload='metadata';try{return await new Promise<{width:number;height:number}>((resolve,reject)=>{const clean=()=>{clearTimeout(timer);v.removeEventListener('loadedmetadata',done);v.removeEventListener('error',error);signal?.removeEventListener('abort',abort);};const error=()=>{clean();reject(Error('No se pudo leer la geometría de una toma.'));};const abort=()=>{clean();reject(Error('Exportación cancelada.'));};const done=()=>{clean();v.videoWidth>0&&v.videoHeight>0?resolve({width:v.videoWidth,height:v.videoHeight}):reject(Error('Video sin geometría.'));};const timer=setTimeout(error,12000);v.addEventListener('loadedmetadata',done);v.addEventListener('error',error);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted){abort();return;}v.src=url;v.load();});}finally{v.removeAttribute('src');v.load();}}
/** Downscale only when the source exceeds the pixels needed by the tile and zoom. */
export function decodeDimensions(w:number,h:number,tileW:number,tileH:number,zoom:number,scale:number,fit:string){const ratio=(fit==='contain'?Math.min(tileW/w,tileH/h):Math.max(tileW/w,tileH/h))*Math.max(1,zoom*scale);const f=Math.min(1,Math.max(ratio,.1)*1.10,3840/Math.max(w,h));return {width:Math.max(2,Math.round(w*f)),height:Math.max(2,Math.round(h*f))};}
type Source={id:number;trackId:number;first:number;end:number;width:number;height:number;next:number;batch:Uint8Array|null;batchStart:number;batchCount:number};
async function nextFrame(s:Source,i:number,base:string,fps:number,signal?:AbortSignal){const local=i-s.first;if(local!==s.next)throw Error('Reloj de fuente fuera de orden.');const size=s.width*s.height*4;if(!s.batch||local>=s.batchStart+s.batchCount){const n=Math.min(4,s.end-i,Math.floor(cap/size));const r=await request(`${base}/frames/${s.id}?start=${local}&count=${n}`,{},signal);const b=new Uint8Array(await r.arrayBuffer());if(b.byteLength!==n*size)throw Error('Lote de fuente incompleto.');s.batch=b;s.batchStart=local;s.batchCount=n;}const off=(local-s.batchStart)*size;s.next++;return new VideoFrame(s.batch.subarray(off,off+size),{format:'RGBA',codedWidth:s.width,codedHeight:s.height,timestamp:frameClock(i,fps)});}
export type VelocityTile={id:number;x:number;y:number;width:number;height:number;fit:'cover'|'contain';zoom:number;mirrored:boolean;visualFx?:ReturnType<typeof effectiveVisualFx>};
export type VelocityPlan={background:string;radius:number;logo:boolean;gpuCompose?:boolean;tiles:VelocityTile[]};
/** Explicit parity matrix: checks whether active Visual FX are 100% expressible in FFmpeg tileVisualFxFilters without Canvas. */
export function isVelocityCompatibleFx(value:unknown):boolean{
 if(!hasVisualFx(value))return true;
 const f=effectiveVisualFx(value);
 // Geometry/grain/chroma/curves/opacity still require Canvas for pixel-identical parity
 return f.opacity===100&&f.scale===100&&f.x===0&&f.y===0&&f.rotation===0&&f.cropX===0&&f.cropY===0&&f.grain===0&&f.chroma===0&&f.shadows===0&&f.midtones===0&&f.highlights===0&&f.redCurve===0&&f.greenCurve===0&&f.blueCurve===0;
}
/** Eligibility with explicit FX parity option. Preserves Canvas for gaps, edited clips, incompatible FX and text/decorations. */
export function velocityPlan(tiles:ReturnType<typeof compositionTiles>,visual:ExportOptions['config']['visual'],width:number,height:number,scope:number,fps:number,count:number,allowCompatibleFx=false):VelocityPlan|null{
 if(![1,2,3,4,5,6,8].includes(tiles.length)||visual.frameStyle!=='clean'||visual.showTrackNames||(visual.watermarkTitle??'').trim())return null;
 const background=visual.borderColor||'#090A0C';
 if(!/^#[0-9a-f]{6}$/i.test(background))return null;
 const scale=Math.max(.65,Math.min(2.2,Math.min(width,height)/720)),radius=Math.max(0,Math.min(40,(visual.borderRadiusPx??8)*scale));
 if(!Number.isFinite(radius))return null;
 const result:VelocityTile[]=[];
 for(const tile of tiles){
  const t=tile.track;
  const fxActive=hasVisualFx(t?.visualFx);
  if(!t?.videoUrl||t.audioOnly||result.some(v=>v.id===t.id))return null;
  if(fxActive&&(!allowCompatibleFx||!isVelocityCompatibleFx(t.visualFx)))return null;
  if(t.clipRegions!==undefined){
   const rs=t.clipRegions;
   if(rs.length!==1||Math.abs(rs[0].start)>1e-8||Math.abs(regionStart(rs[0]))>1e-8||Math.abs(rs[0].end-t.durationSec)>1e-8)return null;
  }
  const p=sourceFramePlans(t,scope,fps,count);
  if(p.length!==1||p[0].first!==0||p[0].end!==count||!Number.isFinite(p[0].offset)||p[0].offset<0||p[0].offset>3600)return null;
  const fit=visual.fit&&visual.fit!=='track'?visual.fit:t.fitMode,zoom=t.zoom??1;
  if(!['cover','contain'].includes(fit)||!Number.isFinite(zoom)||zoom<1||zoom>3||typeof t.mirrored!=='boolean')return null;
  const {x,y,width:w,height:h}=tile;
  if(![x,y,w,h].every(Number.isInteger)||x<0||y<0||w<2||h<2||x+w>width||y+h>height||result.some(q=>q.x<x+w&&x<q.x+q.width&&q.y<y+h&&y<q.y+q.height))return null;
  result.push({id:t.id,x,y,width:w,height:h,fit,zoom,mirrored:t.mirrored,...(fxActive?{visualFx:effectiveVisualFx(t.visualFx)}:{})});
 }
 return {background,radius,logo:!!visual.showLogo,tiles:result};
}
type NativeResult={frames:number;fps:number;duration:number;videoDuration:number;audioDuration:number;videoRate:number;audioRate:number;encoder:string};
type VelocityStatus={state:'running'|'done'|'failed';result?:NativeResult&{route:string;wallSeconds:number;processFps:number;gpuFallback?:string};message?:string};
async function waitVelocity(base:string,plan:VelocityPlan,signal?:AbortSignal):Promise<VelocityStatus>{
 await request(base+'/velocity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(plan)},signal);
 for(;;){
  signal?.throwIfAborted();
  const status=await (await request(base+'/velocity',{},signal)).json() as VelocityStatus;
  if(status.state==='done'||status.state==='failed')return status;
  if(status.state!=='running')throw Error('Estado VELOCITY inesperado.');
  await new Promise<void>(r=>setTimeout(r,500));
 }
}
export async function exportNativeVideo(o:ExportOptions,route:'auto'|'canvas'='auto'):Promise<ExportCompositeResult>{const {config,signal,onProgress,audioEngine}=o;const timing=o.onTiming??(()=>{}),scope=o.rangeStartSec??0,fps=config.fps,count=Math.max(1,Math.ceil(o.durationSec*fps)),duration=count/fps;
 if(!Number.isFinite(duration)||duration>3600)throw Error('Render nativo: máximo 60 minutos por exportación.');if(typeof VideoFrame==='undefined')throw Error('Este entorno no admite fotogramas de video. Selecciona Preciso anterior.');
 const audioTracks=sessionChannels(o.tracks,o.template),tracks=audioTracks.map(playbackClipTrack),{width,height}=getExportDimensions(outputAspect(o.aspectRatio,config.visual),config.resolution),rates=computeExportBitrates(config.resolution,config.quality,fps),tiles=compositionTiles(tracks,o.template,outputAspect(o.aspectRatio,config.visual),width,height,config.visual);
 timing('prepare',0,count);const selected=await (await request('',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({width,height,fps,count,videoRate:rates.videoBitsPerSecond,audioRate:rates.audioBitsPerSecond,encoder:config.renderEngine==='precise'?'cpu':config.renderEngine??'auto'})},signal)).json() as {id:string;encoder:string;attempts:string[];version:string;compatibility?:boolean};const base='/'+selected.id;const sources:Source[]=[];const profile={sources:0,paint:0,upload:0,prepare:0};
 try{const prep=performance.now();for(const tile of tiles){const tr=tile.track;if(!tr?.videoUrl||tr.audioOnly||sources.some(s=>s.trackId===tr.id))continue;const plans=sourceFramePlans(tr,scope,fps,count).filter(p=>p.end>p.first);if(!plans.length)continue;signal?.throwIfAborted();const original=await dimensions(tr.videoUrl,signal),fx=effectiveVisualFx(tr.visualFx),fit=config.visual.fit&&config.visual.fit!=='track'?config.visual.fit:tr.fitMode;const {width:w,height:h}=decodeDimensions(original.width,original.height,tile.width,tile.height,tr.zoom??1,fx.enabled?fx.scale/100:1,fit);const blob=tr.blob??await (await fetch(tr.videoUrl,{signal})).blob();for(const [index,plan] of plans.entries()){const id=index===0?tr.id:8+tr.id*128+index;const query=`w=${w}&h=${h}&count=${plan.end-plan.first}&offset=${plan.offset}`;if(index===0)await request(`${base}/source/${id}?${query}`,{method:'PUT',body:blob},signal);else await request(`${base}/source/${id}?${query}&reuse=${tr.id}`,{method:'POST'},signal);sources.push({id,trackId:tr.id,first:plan.first,end:plan.end,width:w,height:h,next:0,batch:null,batchStart:0,batchCount:0});}}profile.prepare=performance.now()-prep;
 timing('audio',0,duration);
 const audioProgress=(n:number)=>{onProgress(Math.round(n*.25));timing('audio',n/100*duration,duration);};
 let masterWav:Blob;
 if(o.onMasterPcm){
  const pcm=await audioEngine.captureMasterPcm(audioTracks,scope,duration,signal,audioProgress);
  o.onMasterPcm(pcm);masterWav=floatMasterWav(pcm);
 }else{
  const master=await captureMasterWavBlocks(audioEngine,audioTracks,duration,signal,audioProgress,scope,{float32:true,pcm16:Boolean(o.onMasterWav)});
  if(!master.float32)throw Error('No se generó el máster de video.');
  if(master.pcm16)o.onMasterWav?.(master.pcm16);
  masterWav=master.float32;
 }
 signal?.throwIfAborted();timing('encodeAudio',0,1);await request(base+'/audio',{method:'PUT',body:masterWav},signal);onProgress(27);
 let velocityFallback:string|undefined;
 const direct=route==='auto'&&['nvenc','qsv','amf','cpu'].includes(selected.encoder)?velocityPlan(tiles,config.visual,width,height,scope,fps,count,true):null;
 if(direct){
  timing('video',0,count);
  const status=await waitVelocity(base,{...direct,gpuCompose:Boolean(config.gpuCompose)},signal);
  if(status.state==='done'&&status.result){
   const r=status.result;timing('video',count,count);timing('finalize',0,1);
   const blob=await (await request(base+'/download',{},signal)).blob();
   if(!blob.size)throw Error('VELOCITY devolvió un video vacío.');
   onProgress(100);
   return {blob,extension:'mp4',warnings:[...(selected.compatibility?['NVENC: FFmpeg de compatibilidad activo.']:[]),r.route==='d3d11'?'Ruta D3D11 experimental: texturas reutilizadas, transferencia RGBA.':'Ruta VELOCITY: composición FFmpeg sin transferencia de fotogramas RGBA.',...(r.gpuFallback?[r.gpuFallback]:[]),`Native Render: ${r.encoder.toUpperCase()}, ${r.frames} fotogramas a ${r.fps} FPS verificados por FFprobe; video ${r.videoDuration.toFixed(3)} s, audio ${r.audioDuration.toFixed(3)} s.`,`${r.processFps.toFixed(2)} FPS de proceso ${r.route}; ${r.wallSeconds.toFixed(2)} s de composición/codificación.`,...(selected.attempts.length?['Fallback de codificador informativo; consultar logs/render.']:[])],actualVideoBitsPerSecond:r.videoRate,actualAudioBitsPerSecond:r.audioRate};
  }
  if(status.state!=='failed')throw Error('Resultado VELOCITY incompleto.');
  velocityFallback='VELOCITY no completó el render; se utilizó Canvas. Consultar logs/render.';
 }
 const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;const g=canvas.getContext('2d');if(!g)throw Error('No se pudo iniciar lienzo.');const logo=config.visual.showLogo?await loadCompositionLogo():null;if(config.visual.showLogo&&!logo)throw Error('No se pudo cargar la marca de agua ORIGIN.');const size=width*height*4,batchSize=Math.min(4,Math.floor(cap/size));const frames=new Map<number,VideoFrame>();let batch=new Uint8Array(size*batchSize),used=0;timing('video',0,count);const started=performance.now();
 for(let i=0;i<count;i++){signal?.throwIfAborted();const t=scope+i/fps,decodeStart=performance.now();try{const done=await Promise.allSettled(sources.filter(s=>i>=s.first&&i<s.end).map(async s=>{const f=await nextFrame(s,i,base,fps,signal);frames.set(s.trackId,f);}));const error=done.find(x=>x.status==='rejected');if(error?.status==='rejected')throw error.reason;profile.sources+=performance.now()-decodeStart;const paintStart=performance.now();paintComposition(g,width,height,tiles,config.visual,frames,logo,t);batch.set(g.getImageData(0,0,width,height).data,used*size);used++;profile.paint+=performance.now()-paintStart;}finally{for(const f of frames.values())f.close();frames.clear();}
 if(used===batchSize||i===count-1){const before=performance.now();await request(`${base}/video?start=${i-used+1}&count=${used}`,{method:'POST',body:new Blob([batch.subarray(0,used*size)])},signal);profile.upload+=performance.now()-before;used=0;onProgress(27+Math.floor(71*(i+1)/count));timing('video',i+1,count);await wait();}}
 const elapsed=(performance.now()-started)/1000;timing('finalize',0,1);const result=await (await request(base+'/finish',{method:'POST'},signal)).json() as {frames:number;fps:number;duration:number;videoDuration:number;audioDuration:number;videoRate:number;audioRate:number;encoder:string};const blob=await (await request(base+'/download',{},signal)).blob();if(!blob.size)throw Error('FFmpeg devolvió un video vacío.');onProgress(100);return {blob,extension:'mp4',warnings:[...(selected.compatibility?['NVENC: FFmpeg de compatibilidad activo.']:[]),...(velocityFallback?[velocityFallback]:[]),'Ruta Canvas: composición compatible original.',`Native Render: ${result.encoder.toUpperCase()}, ${result.frames} fotogramas a ${result.fps} FPS verificados por FFprobe; video ${result.videoDuration.toFixed(3)} s, audio ${result.audioDuration.toFixed(3)} s.`,`${(count/Math.max(.001,elapsed)).toFixed(2)} FPS de proceso; ${sources.length} fuentes nativas; preparación ${(profile.prepare/1000).toFixed(1)} s, decodificación/transferencia ${(profile.sources/1000).toFixed(1)} s, composición/lectura ${(profile.paint/1000).toFixed(1)} s, envío/codificación ${(profile.upload/1000).toFixed(1)} s.`,...(selected.attempts.length?[`Fallback informativo: ${result.encoder.toUpperCase()} completó el render; ${selected.attempts.length} intento(s) previo(s) registrados en logs/render.`]:[])],actualVideoBitsPerSecond:result.videoRate,actualAudioBitsPerSecond:result.audioRate};
 }finally{await request(base,{method:'DELETE'}).catch(()=>{});}}
