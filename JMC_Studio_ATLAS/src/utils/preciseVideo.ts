import {SequentialVp8} from './sequentialVideo';
import {clipSourceTime,hasMovedClips} from './clipEditing';
import {compositionTiles,outputAspect,paintComposition,loadCompositionLogo} from './exportComposition';
import {computeExportBitrates,getExportDimensions} from './gridLayout';
import {frameClock,muxMp4,muxWebm,type EncodedSample} from './frameMux';
import type {ExportOptions,ExportCompositeResult} from './videoExporter';
import {sessionChannels} from './backingTracks';
import {playbackClipTrack} from './clipEditing';
import {wavBlob} from './reference';
const sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
// Do not silently draw a stale or unavailable image. Abort with the affected track/time.
function ready(v:HTMLVideoElement,event:string,signal:AbortSignal|undefined,action:()=>void,ok:()=>boolean){return new Promise<void>((resolve,reject)=>{const clean=()=>{clearTimeout(timer);v.removeEventListener(event,done);v.removeEventListener('error',error);signal?.removeEventListener('abort',abort);};const error=()=>{clean();reject(Error('No se pudo decodificar el fotograma.'));};const abort=()=>{clean();reject(Error('Exportación cancelada.'));};const done=()=>{if(ok()){clean();resolve();}};const timer=setTimeout(error,12000);v.addEventListener(event,done);v.addEventListener('error',error);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted){abort();return;}try{action();done();}catch(e){clean();reject(e);}});}
export async function exportFixedVideo(o:ExportOptions):Promise<ExportCompositeResult>{
 const {config,signal,onProgress,audioEngine}=o;const timing=o.onTiming??(()=>{});const isMp4=config.format==='mp4';const scope=o.rangeStartSec??0,audioTracks=sessionChannels(o.tracks,o.template),tracks=audioTracks.map(playbackClipTrack),fps=config.fps;
 const {width,height}=getExportDimensions(outputAspect(o.aspectRatio,config.visual),config.resolution),rates=computeExportBitrates(config.resolution,config.quality,fps);
 const AE=(globalThis as any).AudioEncoder,AD=(globalThis as any).AudioData;
 if(typeof VideoEncoder==='undefined'||!AE||!AD)throw Error('Este entorno no admite WebCodecs. Actualiza ATLAS/Electron; no se generó un video de FPS incorrectos.');
 const count=Math.max(1,Math.ceil(o.durationSec*fps)),duration=count/fps;
 if(!Number.isFinite(duration)||duration<=0||duration>600)throw Error('Exportación precisa: máximo 10 minutos por fragmento.');
 const ctx=await audioEngine.ensureContextAsync(),sr=ctx.sampleRate;
 const audioRate=isMp4&&sr===44100?44100:48000,blockSize=isMp4?1024:960;
 const vc:VideoEncoderConfig={codec:'avc1.640034',width,height,bitrate:rates.videoBitsPerSecond,framerate:fps,latencyMode:'realtime',...(isMp4?{avc:{format:'avc'} as AvcEncoderConfig}:{})};
 const candidates=isMp4?['avc1.640034','avc1.4d0034','avc1.420034']:[config.format==='webm_vp9'?'vp09.00.51.08':'vp8'];let supported=false;
 for(const codec of candidates){vc.codec=codec;try{if((await VideoEncoder.isConfigSupported(vc)).supported){supported=true;break;}}catch{}}
 const ac={codec:isMp4?'mp4a.40.2':'opus',sampleRate:audioRate,numberOfChannels:2,bitrate:rates.audioBitsPerSecond,...(isMp4?{}:{opus:{frameDuration:20000}})};
 if(!supported)throw Error('Codificador de video no disponible para esta resolución. Prueba 720p u otro formato.');let audioSupported=false;for(const bitrate of [...new Set([rates.audioBitsPerSecond,192000,128000])]){ac.bitrate=bitrate;try{if((await AE.isConfigSupported(ac)).supported){audioSupported=true;break;}}catch{}}if(!audioSupported)throw Error('Codificador de audio no disponible. Prueba WebM/Opus o salida de 48 kHz.');
 const video:EncodedSample[]=[],audio:EncodedSample[]=[];let avcc=new Uint8Array(),asc=new Uint8Array(),failure:Error|null=null,allocated=0;
 const consume=(target:EncodedSample[],chunk:any,meta:any,kind:'v'|'a')=>{const d=meta?.decoderConfig?.description;if(d){const x=new Uint8Array(d instanceof ArrayBuffer?d:d.buffer,d.byteOffset??0,d.byteLength).slice();const prev=kind==='v'?avcc:asc;if(prev.length&&(!x.every((v,i)=>prev[i]===v)||x.length!==prev.length)){failure=Error('El codificador cambió de configuración durante el render.');return;}if(kind==='v')avcc=x;else asc=x;}allocated+=chunk.byteLength;if(allocated>0x70000000){failure=Error('Límite de memoria de exportación superado.');return;}const data=new Uint8Array(chunk.byteLength);chunk.copyTo(data);target.push({data,timestamp:chunk.timestamp,duration:chunk.duration??0,key:chunk.type==='key'});};
 const ve=new VideoEncoder({output:(c,m)=>consume(video,c,m,'v'),error:e=>{failure=e;}});const ae=new AE({output:(c:any,m:any)=>consume(audio,c,m,'a'),error:(e:Error)=>{failure=e;}});
 const videos=new Map<number,HTMLVideoElement>(),canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
 const check=()=>{signal?.throwIfAborted();if(failure)throw failure;};
 const finishEncoder=async(enc:any)=>{let timer:ReturnType<typeof setTimeout>;let abort:()=>void;try{await Promise.race([enc.flush(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Tiempo de espera al finalizar codificador.')),30000);abort=()=>reject(Error('Exportación cancelada.'));signal?.addEventListener('abort',abort,{once:true});})]);}finally{clearTimeout(timer!);signal?.removeEventListener('abort',abort!);}};
 const waitQueue=async(enc:EventTarget&{encodeQueueSize:number})=>{const until=performance.now()+30000;while(enc.encodeQueueSize>6){check();if(performance.now()>until)throw Error('Codificador sin respuesta.');await new Promise<void>(resolve=>{const done=()=>{clearTimeout(timer);enc.removeEventListener('dequeue',done);signal?.removeEventListener('abort',done);resolve();};const timer=setTimeout(done,8);enc.addEventListener('dequeue',done,{once:true});signal?.addEventListener('abort',done,{once:true});if(enc.encodeQueueSize<=6||signal?.aborted)done();});}};
 const profile={seek:0,paint:0,queue:0,video:0};
 const sequential=new Map<number,SequentialVp8>(), sources=new Map<number,HTMLVideoElement|VideoFrame>(), fastTracks=new Set<number>();let fallbackCount=0;
 try{ve.configure(vc);ae.configure(ac);check();
   // Capture audio without concurrent video decoding. Uses the existing master FX, mute/solo and sample clock.
   timing('audio',0,duration);let pcm=await audioEngine.captureMasterPcm(audioTracks,scope,duration,signal,n=>{onProgress(Math.round(n*.25));timing('audio',n/100*duration,duration);});check();timing('encodeAudio',0,1);
   if(pcm.sampleRate!==audioRate){const off=new OfflineAudioContext(2,Math.round(duration*audioRate),audioRate),src=off.createBufferSource();src.buffer=pcm;src.connect(off.destination);src.start();pcm=await off.startRendering();check();}
   o.onMasterPcm?.(pcm);
   if(o.onMasterWav)o.onMasterWav(wavBlob(pcm));
   for(let i=0;i<pcm.length+2*blockSize;i+=blockSize){check();await waitQueue(ae);const planar=new Float32Array(blockSize*2);for(let c=0;c<2;c++)planar.set(pcm.getChannelData(c).subarray(i,i+blockSize),c*blockSize);const a=new AD({format:'f32-planar',sampleRate:audioRate,numberOfFrames:blockSize,numberOfChannels:2,timestamp:Math.round(i/audioRate*1e6),data:planar});try{ae.encode(a);}finally{a.close();}}
   await finishEncoder(ae);check();onProgress(27);
   timing('prepare',0,count);const tiles=compositionTiles(tracks,o.template,outputAspect(o.aspectRatio,config.visual),width,height,config.visual);
   await Promise.all(tiles.map(async tile=>{const t=tile.track;if(!t||t.audioOnly||!t.videoUrl||videos.has(t.id))return;const v=document.createElement('video');videos.set(t.id,v);v.muted=true;v.playsInline=true;v.preload='auto';await ready(v,'loadeddata',signal,()=>{v.src=t.videoUrl!;v.load();},()=>v.readyState>=2&&v.videoWidth>0);}));
   let budget=256*1024*1024;
   for(const tile of tiles){const tr=tile.track;if(!tr||hasMovedClips(tr)||tr.source!=='recorded'||!tr.blob||!videos.has(tr.id)||tr.blob.size>budget||!tr.blob.type.includes('webm')||sequential.has(tr.id))continue;check();try{const reader=await SequentialVp8.open(tr.blob);const original=videos.get(tr.id)!;if(reader.width!==original.videoWidth||reader.height!==original.videoHeight){reader.close();continue;}sequential.set(tr.id,reader);fastTracks.add(tr.id);budget-=tr.blob.size;}catch{check();}}
   const g=canvas.getContext('2d');if(!g)throw Error('No se pudo iniciar lienzo.');const logo=config.visual.showLogo?await loadCompositionLogo():null;
   if(config.visual.showLogo&&!logo)throw Error('No se pudo cargar la marca de agua ORIGIN.');
   timing('video',0,count);const videoStarted=performance.now();
   for(let i=0;i<count;i++){check();const queueStarted=performance.now();await waitQueue(ve);profile.queue+=performance.now()-queueStarted;const t=scope+i/fps;const seekStarted=performance.now();
     // Seek only tracks visible in the composition. Await decode before painting.
     await Promise.all(tiles.map(async tile=>{const tr=tile.track,v=tr&&videos.get(tr.id);if(!tr||!v)return;const local=clipSourceTime(tr,t);if(local===null)return;const target=Math.max(0,local+(tr.audioBuffer?(tr.trimStartSec||0)+(tr.mix.videoAdvanceMs??0)/1000:0));const at=Number.isFinite(v.duration)?Math.min(target,Math.max(0,v.duration-.001)):target;
       const reader=sequential.get(tr.id);if(reader){try{sources.set(tr.id,await reader.frameAt(at,signal));return;}catch{reader.close();sequential.delete(tr.id);fastTracks.delete(tr.id);fallbackCount++;check();}}
       sources.set(tr.id,v);try{if(v.seeking||v.readyState<2||Math.abs(v.currentTime-at)>.0005)await ready(v,'seeked',signal,()=>{v.currentTime=at;},()=>!v.seeking&&v.readyState>=2&&Math.abs(v.currentTime-at)<.003);}catch{throw Error(`No se pudo decodificar ${tr.name} en ${t.toFixed(3)} s. No se exportó un fotograma negro.`);}
     }));check();profile.seek+=performance.now()-seekStarted;const paintStarted=performance.now();paintComposition(g,width,height,tiles,config.visual,sources,logo,t);profile.paint+=performance.now()-paintStarted;
     const timestamp=frameClock(i,fps),frame=new VideoFrame(canvas,{timestamp,duration:frameClock(i+1,fps)-timestamp});try{ve.encode(frame,{keyFrame:i%(fps*2)===0});}finally{frame.close();}
     if(i%Math.max(1,Math.floor(fps/4))===0){onProgress(27+Math.floor(72*(i+1)/count));timing('video',i+1,count);await sleep(0);}
   }
   profile.video=performance.now()-videoStarted;timing('video',count,count);timing('finalize',0,1);await finishEncoder(ve);check();if(video.length!==count||video.some((s,i)=>Math.abs(s.timestamp-frameClock(i,fps))>2))throw Error('El codificador no conservó todos los fotogramas.');
   if(!audio.length||audio[0].timestamp>2||Math.abs(audio[0].timestamp)>blockSize/audioRate*1e6*4||audio.some((s,i)=>i>0&&Math.abs(s.timestamp-audio[i-1].timestamp-blockSize/audioRate*1e6)>3))throw Error('Cadencia de audio irregular. No se descargó un archivo incompleto.');
   // Trim surplus padding after encoder priming; never label an undersized audio stream as complete.
   const delay=isMp4?Math.max(0,-audio[0].timestamp):asc.length>=19?new DataView(asc.buffer,asc.byteOffset,asc.byteLength).getUint16(10,true)/48000*1e6:0;
   const usable=audio.filter(s=>s.timestamp-audio[0].timestamp-delay<duration*1e6);
   if(!usable.length||(usable.at(-1)!.timestamp-audio[0].timestamp-delay+blockSize/audioRate*1e6)<duration*1e6-1000)throw Error('El audio codificado no cubre la duración solicitada.');
   const blob=isMp4?muxMp4(video,usable,avcc,asc,width,height,fps,audioRate):muxWebm(video,usable,asc,width,height,fps,config.format==='webm_vp9'?'vp9':'vp8');onProgress(100);
   return {blob,extension:isMp4?'mp4':'webm',warnings:[`Render preciso: ${count} fotogramas a ${fps} FPS. Duración ${duration.toFixed(3)} s. Audio maestro PCM codificado ${isMp4?'AAC':'Opus'}.`, `Perfil de render: ${(count/Math.max(.001,profile.video/1000)).toFixed(2)} FPS procesados/s. Espera de fuentes ${(profile.seek/1000).toFixed(1)} s; composición ${(profile.paint/1000).toFixed(1)} s (tiempo de CPU observado); cola de codificador ${(profile.queue/1000).toFixed(1)} s. No incluye preparación de audio. Fuentes VP8 secuenciales: ${fastTracks.size}; retorno al modo preciso: ${fallbackCount}.`],actualVideoBitsPerSecond:video.reduce((s,x)=>s+x.data.length,0)*8/duration,actualAudioBitsPerSecond:audio.reduce((s,x)=>s+x.data.length,0)*8/duration};
 }finally{for(const reader of sequential.values())reader.close();try{ve.close();}catch{}try{ae.close();}catch{}for(const v of videos.values()){v.pause();v.removeAttribute('src');v.load();}}
}
