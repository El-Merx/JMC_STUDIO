import {spawn} from 'node:child_process';
import {readFile,stat,rm,open,writeFile} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {createAtlasJobDirectory,cleanAtlasJobs} from './atlas-jobs.mjs';
import {traceProcess} from './render-telemetry.mjs';
import {lowerRenderPriority} from './render-priority.mjs';
import {availableParallelism} from 'node:os';
import {validateVelocity,roundedMask,velocityArgs,velocityDecodeArgs,velocityEncodePipeArgs,MAX_VELOCITY_DIM,MAX_VELOCITY_SECONDS} from './velocity-graph.mjs';
import {fileURLToPath} from 'node:url';
const win=process.platform==='win32',MAX_SOURCE=2*1024*1024*1024,MAX_BATCH=64*1024*1024;
const prefix=['-hide_banner','-nostdin','-loglevel','error','-y'];
const childEnv=()=>({...process.env,JMC_DESKTOP_TOKEN:''});
const int=(v,min,max)=>Number.isInteger(v)&&v>=min&&v<=max;
function requireValue(test,message){if(!test)throw Object.assign(Error(message),{statusCode:400});}
export function validateRender(p){requireValue(p&&int(p.width,240,MAX_VELOCITY_DIM)&&int(p.height,240,MAX_VELOCITY_DIM)&&p.width%2===0&&p.height%2===0&&[24,30,60].includes(p.fps)&&int(p.count,1,p.fps*MAX_VELOCITY_SECONDS)&&int(p.videoRate,100000,120000000)&&int(p.audioRate,64000,512000)&&['auto','nvenc','qsv','amf','cpu'].includes(p.encoder),'Configuración de render no válida.');return {width:p.width,height:p.height,fps:p.fps,count:p.count,videoRate:p.videoRate,audioRate:p.audioRate,encoder:p.encoder};}
export function validateSource(p,config){requireValue(p&&int(p.width,2,MAX_VELOCITY_DIM)&&int(p.height,2,MAX_VELOCITY_DIM)&&p.width*p.height*4<=MAX_BATCH&&int(p.count,1,config.count)&&typeof p.offset==='number'&&Number.isFinite(p.offset)&&Math.abs(p.offset)<=MAX_VELOCITY_SECONDS,'Fuente de video inválida.');return {width:p.width,height:p.height,count:p.count,offset:p.offset};}
export function decoderArgs(file,p,fps,threads=1){return [...prefix,'-threads',String(threads),'-protocol_whitelist','file,pipe','-format_whitelist','matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg,flv,ogg','-i',file,'-map','0:v:0','-an','-sn','-dn','-filter_threads','1','-vf',`setpts=PTS-STARTPTS-(${p.offset.toFixed(9)})/TB,fps=fps=${fps}:start_time=0:round=up,tpad=stop_mode=clone:stop=-1,scale=${p.width}:${p.height}:flags=bicubic,format=rgba`,'-frames:v',String(p.count),'-c:v','rawvideo','-threads','1','-f','rawvideo','pipe:1'];}
const encoders={nvenc:'h264_nvenc',qsv:'h264_qsv',amf:'h264_amf',cpu:'libx264'};
function codecArgs(kind,p){return ['-c:v',encoders[kind],...(kind==='nvenc'?['-preset','p4','-rc','vbr']:kind==='qsv'?['-preset','veryfast']:kind==='amf'?[]:['-preset','veryfast','-threads',String(Math.max(1,Math.min(4,availableParallelism()-2)))]),'-b:v',String(p.videoRate),'-maxrate',String(p.videoRate*2),'-bufsize',String(p.videoRate*2),'-g',String(p.fps*2),'-pix_fmt',(kind==='qsv'||kind==='amf')?'nv12':'yuv420p'];}
export function encoderArgs(p,kind,out){return [...prefix,'-f','rawvideo','-pixel_format','rgba','-video_size',`${p.width}x${p.height}`,'-framerate',String(p.fps),'-i','pipe:0','-an','-filter_threads','2',...codecArgs(kind,p),'-frames:v',String(p.count),'-movflags','+faststart',out];}
function execute(exe,args,{timeout=30000,job}={}){return new Promise((resolve,reject)=>{if(job?.cancelled){reject(Error('Render cancelado.'));return;}const trace=traceProcess(exe,args,{jobId:job?.id});const c=spawn(exe,args,{windowsHide:true,stdio:['ignore','pipe','pipe'],env:childEnv()});if(job)lowerRenderPriority(c);job?.children.add(c);let out='',err='',timed=false,spawnError=null;const timer=setTimeout(()=>{timed=true;c.kill('SIGKILL');},timeout);c.stdout.on('data',x=>{trace.write('stdout',x);out=(out+x).slice(-256000);});c.stderr.on('data',x=>{trace.write('stderr',x);err=(err+x).slice(-4000);});c.once('error',e=>{spawnError=e;});c.once('close',async(code,signal)=>{clearTimeout(timer);job?.children.delete(c);try{await trace.finish(code,signal,spawnError?.message|| (timed?'timeout':null));if(code===0&&!timed&&!job?.cancelled&&!spawnError)resolve(out);else reject(Error((spawnError?.message||(timed?'Tiempo de espera FFmpeg agotado.':job?.cancelled?'Render cancelado.':err.trim()||`FFmpeg código ${code}`))+' | Log: '+trace.file));}catch(e){reject(e);}});});}
async function binaries(){const ext=win?'.exe':'';let config={};if(win){try{config=JSON.parse((await readFile(path.join(process.env.LOCALAPPDATA||'','JMCStudioAtlas','ffmpeg-config.json'),'utf8')).replace(/^\uFEFF/,''));}catch{}}const ff=process.env.JMC_FFMPEG||config.ffmpeg||'ffmpeg',fp=process.env.JMC_FFPROBE||config.ffprobe||(path.isAbsolute(ff)?path.join(path.dirname(ff),'ffprobe'+ext):'ffprobe');try{const v=await execute(ff,['-version'],{timeout:5000});await execute(fp,['-version'],{timeout:5000});return {ff,fp,version:v.split('\n')[0]};}catch{return null;}}
// Alternate binary is used only to encode locally generated raw frames, never to decode uploaded media.
async function nvencCompatibilityBinary(){if(!win)return null;let exe;try{const config=JSON.parse((await readFile(path.join(process.env.LOCALAPPDATA||'','JMCStudioAtlas','nvenc-compat.json'),'utf8')).replace(/^\uFEFF/,''));exe=config.ffmpeg;}catch{}for(const candidate of [exe,process.env.JMC_FFMPEG_COMPAT]){try{if(typeof candidate==='string'&&path.isAbsolute(candidate)&&path.basename(candidate).toLowerCase()==='ffmpeg.exe'&&(await stat(candidate)).isFile())return candidate;}catch{}}return null;}
export function encoderCandidates(bin,kind,alternate){return kind==='nvenc'&&alternate&&alternate!==bin.ff?[alternate,bin.ff]:[bin.ff];}
export function encoderOptions(requested){return requested==='auto'?['nvenc','qsv','amf','cpu']:requested==='nvenc'?['nvenc','qsv','amf','cpu']:[requested,'cpu'].filter((x,i,a)=>a.indexOf(x)===i);}
export function encoderFailure(kind,message){const text=String(message);const api=text.match(/Required:\s*([\d.]+)\s+Found:\s*([\d.]+)/i),driver=text.match(/minimum required Nvidia driver for nvenc is ([\d.]+)/i);if(kind==='nvenc'&&api)return `NVENC: API requerida ${api[1]}, disponible ${api[2]}${driver?`; controlador mínimo ${driver[1]}`:''}.`;return `${kind}: ${text.replace(/[\r\n]+/g,' ').slice(0,240)}`;}
function trialArgs(p,kind){return [...prefix,'-f','lavfi','-i',`color=c=black:s=${p.width}x${p.height}:r=${p.fps},format=rgba`,'-filter_threads','2','-frames:v','3','-an',...codecArgs(kind,p),'-f','null','-'];}
export async function chooseEncoder(bin,p,job,{run=execute,compat}={}){const alternate=compat===undefined?await nvencCompatibilityBinary():compat;const attempts=[];for(const kind of encoderOptions(p.encoder)){if(job?.cancelled)throw Error('Render cancelado.');const candidates=encoderCandidates(bin,kind,alternate);for(const ff of candidates){try{await run(ff,trialArgs(p,kind),{timeout:15000,job});return {kind,attempts,ff,compatibility:ff!==bin.ff};}catch(e){if(job?.cancelled)throw Error('Render cancelado.');attempts.push(encoderFailure(kind,e.message)+(ff!==bin.ff?' (FFmpeg compatible)':''));}}}throw Error('No hay codificador H.264 operativo. '+attempts.join(' | '));}
export async function probeEncoders(){const bin=await binaries();if(!bin)return {available:false,version:null,results:[]};const p={width:320,height:240,fps:30,count:3,videoRate:1500000,audioRate:192000};const results=[];const compat=await nvencCompatibilityBinary();for(const kind of ['nvenc','qsv','amf','cpu']){const candidates=encoderCandidates(bin,kind,compat);let operational=false,detail='';for(const ff of candidates){try{await execute(ff,trialArgs(p,kind),{timeout:10000});operational=true;detail=ff!==bin.ff?'NVENC operativo con FFmpeg de compatibilidad.':'';break;}catch(e){detail=encoderFailure(kind,e.message);}}results.push({kind,operational,...(detail?{detail}:{})});}return {available:true,version:bin.version,test:{width:p.width,height:p.height,fps:p.fps,frames:3},results};}
function child(job,exe,args,stdio){if(job.cancelled)throw Error('Render cancelado.');const trace=traceProcess(exe,args,{jobId:job.id,binaryStdout:stdio[1]==='pipe'});const c=spawn(exe,args,{windowsHide:true,stdio,env:childEnv()});lowerRenderPriority(c);job.children.add(c);let err='',spawnError=null;c.stderr.on('data',x=>{trace.write('stderr',x);err=(err+x).slice(-4000);});c.stdin?.on('error',()=>{});const done=new Promise((resolve,reject)=>{c.once('error',e=>{spawnError=e;});c.once('close',async(code,signal)=>{job.children.delete(c);try{await trace.finish(code,signal,spawnError?.message);if(code===0&&!job.cancelled&&!spawnError)resolve();else reject(Error((spawnError?.message||(job.cancelled?'Render cancelado.':err.trim()||`FFmpeg código ${code}`))+' | Log: '+trace.file));}catch(e){reject(e);}});});done.catch(()=>{});return {c,done,trace};}
/** One bounded reader; stdout backpressure stops the decoder until the next request. */
export class ExactReader{constructor(stream){this.it=stream[Symbol.asyncIterator]();this.rest=Buffer.alloc(0);}async take(bytes){const out=Buffer.allocUnsafe(bytes);let n=0;while(n<bytes){if(!this.rest.length){const r=await this.it.next();if(r.done)throw Error('Fuente terminó antes del fotograma solicitado.');this.rest=Buffer.from(r.value);}const size=Math.min(bytes-n,this.rest.length);this.rest.copy(out,n,0,size);this.rest=this.rest.subarray(size);n+=size;}return out;}}
async function readLimited(req,max){let n=0,parts=[];for await(const b of req){n+=b.length;if(n>max)throw Object.assign(Error('Solicitud demasiado grande.'),{statusCode:413});parts.push(b);}return Buffer.concat(parts,n);}
async function upload(req,file,max){const f=await open(file,'wx');let n=0;try{for await(const b of req){n+=b.length;if(n>max)throw Object.assign(Error('Archivo demasiado grande.'),{statusCode:413});await f.writeFile(b);}if(!n)throw Error('Archivo vacío.');}finally{await f.close();}}
function send(res,status,data){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));}
function sendBytes(res,b){res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':b.length,'Cache-Control':'no-store'});res.end(b);}
function writeFrames(stream,b){return new Promise((resolve,reject)=>{stream.write(b,e=>e?reject(e):resolve());});}
async function inspect(bin,file,job){const raw=await execute(bin.fp,['-v','error','-show_entries','stream=codec_type,width,height,avg_frame_rate,nb_frames,duration,bit_rate:format=duration','-of','json',file],{job,timeout:20000});return JSON.parse(raw);}
export function verifyOutput(info,p){const v=info.streams.find(s=>s.codec_type==='video'),a=info.streams.find(s=>s.codec_type==='audio');const [n,d]=String(v?.avg_frame_rate).split('/').map(Number),duration=p.count/p.fps;requireValue(v&&a&&v.width===p.width&&v.height===p.height&&Number(v.nb_frames)===p.count&&Math.abs(n/d-p.fps)<.001&&Math.abs(Number(v.duration)-duration)<.002&&Math.abs(Number(a.duration)-duration)<.06,'FFprobe no confirmó fotogramas, duración o audio del MP4.');return {frames:p.count,fps:p.fps,duration,videoDuration:Number(v.duration),audioDuration:Number(a.duration),videoRate:Number(v.bit_rate)||0,audioRate:Number(a.bit_rate)||0};}
function sanitizeTileFx(fx){if(!fx||typeof fx!=='object')return null;const {lutPath:_ignored,...rest}=fx;return rest;}
/** Resolve uploaded source IDs only. No client-supplied paths or codec arguments. */
export function velocitySpec(job,body){
 requireValue(body&&typeof body.logo==='boolean'&&Array.isArray(body.tiles)&&body.tiles.length===job.sources.size&&['nvenc','qsv','amf','cpu'].includes(job.kind),'Composición VELOCITY no compatible.');
 const seen=new Set();
 const tiles=body.tiles.map(t=>{
  requireValue(t&&int(t.id,0,7)&&!seen.has(t.id),'Fuente VELOCITY inválida o duplicada.');
  seen.add(t.id);const source=job.sources.get(String(t.id));
  requireValue(source&&source.count===job.p.count&&!source.decoder&&source.read===0,'Fuente VELOCITY incompleta o ya utilizada.');
  return {file:source.file,offset:source.offset,x:t.x,y:t.y,width:t.width,height:t.height,fit:t.fit,zoom:t.zoom,mirrored:t.mirrored,...(t.visualFx?{visualFx:sanitizeTileFx(t.visualFx)}:{})};
 });
 const s={...job.p,encoder:job.kind,background:body.background,radius:body.radius,audio:job.audio,logo:body.logo?fileURLToPath(new URL('../public/jmc-watermark.png',import.meta.url)):null,tiles};
 try{return validateVelocity(s);}catch(e){throw Object.assign(Error(e.message),{statusCode:400});}
}
async function runIsolatedVelocityPipe(job,s,output,mask){
 const dec=child(job,job.bin.ff,velocityDecodeArgs(s,mask),['ignore','pipe','pipe']);
 const enc=child(job,job.encoderExe,velocityEncodePipeArgs(s,output),['pipe','ignore','pipe']);
 const piped=pipeline(dec.c.stdout,enc.c.stdin).catch(err=>{try{dec.c.kill('SIGKILL');}catch{}try{enc.c.kill('SIGKILL');}catch{}throw err;});
 await Promise.all([piped,dec.done,enc.done]);
}
async function runD3D11Velocity(job,s,body,output,warp=false){
 if(process.platform!=='win32'||s.logo||s.tiles.some(t=>t.visualFx)||s.overlays?.length)throw Error('Diseño no compatible con Direct3D 11.');
 const entries=body.tiles.map((t,i)=>({tile:s.tiles[i],source:job.sources.get(String(t.id))}));
 const bytes=entries.reduce((n,{source})=>n+source.width*source.height*4,0);
 if(bytes+2*s.width*s.height*4>128*1024*1024)throw Error('Presupuesto de texturas excedido.');
 const exe=fileURLToPath(new URL('../native/bin/jmc-video-compositor.exe',import.meta.url));
 const flags=warp?['--warp']:[];
 await execute(exe,[...flags,'--probe'],{timeout:10000,job});
 const args=[...flags,'--compose','--canvas',[s.width,s.height,s.count,s.background.slice(1),s.radius??0].join(',')];
 for(const {tile:t,source:q} of entries)args.push('--tile',[t.x,t.y,t.width,t.height,q.width,q.height,t.fit==='cover'?1:0,t.zoom,t.mirrored?1:0].join(','));
 const all=[];let piped,watchdog;
 const start=(...a)=>{const p=child(job,...a);all.push(p);return p;};
 const abort=()=>{for(const p of all){try{p.c.kill('SIGKILL');}catch{}p.c.stdin?.destroy();p.c.stdout?.destroy();}};
 try{
  const comp=start(exe,args,['pipe','pipe','pipe']);
  const enc=start(job.encoderExe||job.bin.ff,velocityEncodePipeArgs(s,output,'rgba'),['pipe','ignore','pipe']);
  const dec=entries.map(({source:q})=>{const p=start(job.bin.ff,decoderArgs(q.file,q,s.fps,1),['ignore','pipe','pipe']);return {reader:new ExactReader(p.c.stdout),bytes:q.width*q.height*4};});
  const failures=all.map(p=>p.done.catch(e=>{abort();throw e;}));for(const f of failures)f.catch(()=>{});
  piped=pipeline(comp.c.stdout,enc.c.stdin).catch(e=>{abort();throw e;});piped.catch(()=>{});
  watchdog=setTimeout(abort,1800000);
  for(let i=0;i<s.count;i++){if(job.cancelled)throw Error('Render cancelado.');const frame=await Promise.all(dec.map(d=>d.reader.take(d.bytes)));for(const b of frame)await writeFrames(comp.c.stdin,b);}
  comp.c.stdin.end();
  for(const d of dec){const end=await d.reader.it.next();if(!end.done||d.reader.rest.length)throw Error('Fuente D3D11 excede número de fotogramas.');}
  await Promise.all([...failures,piped]);
 }catch(e){abort();await Promise.race([Promise.allSettled([...all.map(p=>p.done),...(piped?[piped]:[])]),new Promise(r=>setTimeout(r,3000).unref())]);await rm(output,{force:true}).catch(()=>{});throw e;}finally{clearTimeout(watchdog);}
}
export function nativeRenderApi(root,{unifiedEngine=null,d3d11TestWarp=false}={}){let current=null;let busyRequest=false;const jobs=new Map();
 async function remove(j){if(j.removing)return j.removing;j.cancelled=true;j.removing=(async()=>{const waits=[...j.pending];for(const c of j.children){waits.push(new Promise(r=>c.once('close',r)));try{c.kill('SIGKILL');}catch{}c.stdin?.destroy();c.stdout?.destroy();}await Promise.race([Promise.allSettled(waits),new Promise(r=>setTimeout(r,3000).unref())]);if(j.dir)await rm(j.dir,{recursive:true,force:true,maxRetries:4,retryDelay:150}).catch(()=>{});jobs.delete(j.id);if(current===j)current=null;})();return j.removing;}
 function expire(){const j=current;if(j&&Date.now()-j.touched>10*60*1000)void remove(j);}
 const timer=setInterval(expire,60000);timer.unref();void cleanAtlasJobs(root).catch(()=>{});
 const run=async(req,res,url)=>{
  if(url.pathname==='/api/native-render/status'&&req.method==='GET'){const bin=await binaries();return send(res,200,{available:!!bin,version:bin?.version||''});}
  if(url.pathname==='/api/native-render/proxy'&&req.method==='POST'){
   if(current||busyRequest)return send(res,409,{message:'Hay otro proceso de video activo.'});
   busyRequest=true;let j=null;let disconnected=false;let responseReady=false;
   res.once('close',()=>{if(!res.writableEnded){disconnected=true;if(j){j.cancelled=true;for(const c of j.children)c.kill('SIGKILL');}}});
   try{
    const bin=await binaries();if(disconnected)return;
    if(!bin)return send(res,503,{message:'FFmpeg/FFprobe no disponibles para generar proxy.'});
    j={id:randomUUID(),children:new Set(),pending:new Set(),cancelled:false,dir:await createAtlasJobDirectory(root,'job-')};
    if(disconnected)return;
    const source=path.join(j.dir,'source.media'),output=path.join(j.dir,'proxy.mp4');
    await upload(req,source,MAX_SOURCE);if(disconnected)return;
    const probe=async file=>JSON.parse(await execute(bin.fp,['-v','error','-protocol_whitelist','file,pipe','-show_entries','stream=codec_type,width,height,start_time,duration,avg_frame_rate:format=duration,start_time','-of','json',file],{job:j,timeout:20000}));
    const before=await probe(source),v=before.streams.find(s=>s.codec_type==='video');
    const duration=Number(v?.duration||before.format?.duration);
    const start=Number(v?.start_time??before.format?.start_time??0);
    requireValue(v&&duration>0&&duration<=3600&&Number.isFinite(start)&&Math.abs(start)<=.04,'Video sin duración válida o con origen temporal no compatible con proxy.');
    await execute(bin.ff,[...prefix,'-threads','2','-protocol_whitelist','file,pipe','-format_whitelist','matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg,flv,ogg','-i',source,
     '-map','0:v:0','-an','-sn','-dn','-filter_threads','1',
     '-vf',"scale=w='min(iw,854)':h='min(ih,480)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bilinear,fps=30",
     '-c:v','libx264','-preset','veryfast','-crf','25','-threads','2','-g','15','-bf','0','-pix_fmt','yuv420p','-movflags','+faststart',output],{job:j,timeout:900000});
    const after=await probe(output),pv=after.streams.find(s=>s.codec_type==='video');
    const pd=Number(pv?.duration||after.format?.duration),ps=Number(pv?.start_time??0);
    requireValue(pv&&pv.height<=480&&pv.width<=854&&Math.abs(pd-duration)<=.12&&Math.abs(ps)<=.04&&!after.streams.some(s=>s.codec_type==='audio'),'Proxy no conserva la duración o el origen temporal del video.');
    if(disconnected)return;
    const st=await stat(output);
    requireValue(st.size>0,'Proxy vacío.');
    // Chunked transfer: do not signal EOF to the client until the file
    // stream is closed, the job directory is removed and the slot released.
    // A Content-Length response can finish on the client before cleanup
    // completes, particularly while Windows releases file handles.
    res.writeHead(200,{'Content-Type':'video/mp4','Cache-Control':'no-store'});
    const sourceStream=createReadStream(output);
    const sourceClosed=new Promise(resolve=>sourceStream.once('close',resolve));
    try{await pipeline(sourceStream,res,{end:false});}
    finally{sourceStream.destroy();await sourceClosed;}
    responseReady=true;
   }finally{
    try{if(j?.dir)await rm(j.dir,{recursive:true,force:true,maxRetries:4,retryDelay:150});}
    catch(error){if(!res.destroyed)res.destroy(error);throw error;}
    finally{busyRequest=false;}
    if(responseReady&&!disconnected&&!res.destroyed)res.end();
   }
   return;
  }
  if(url.pathname==='/api/native-render/flac'&&req.method==='POST'){
   const bin=await binaries();if(!bin)return send(res,503,{message:'FFmpeg no disponible para codificar FLAC.'});
   const dir=await createAtlasJobDirectory(root,'flac-');
   try{
    const wavPath=path.join(dir,'in.wav'),flacPath=path.join(dir,'out.flac');
    await upload(req,wavPath,512*1024*1024);
    await execute(bin.ff,[...prefix,'-protocol_whitelist','file,pipe','-f','wav','-i',wavPath,'-c:a','flac','-compression_level','5',flacPath],{timeout:300000});
    const st=await stat(flacPath);
    res.writeHead(200,{'Content-Type':'audio/flac','Content-Length':st.size,'Cache-Control':'no-store'});
    await pipeline(createReadStream(flacPath),res);
    return;
   }finally{await rm(dir,{recursive:true,force:true}).catch(()=>{});}
  }
  if(url.pathname==='/api/native-render'&&req.method==='POST'){
   if(current||busyRequest)return send(res,409,{message:'Ya hay una exportación nativa en curso.'});busyRequest=true;
   let j;let disconnected=false;res.once('close',()=>{if(!res.writableEnded){disconnected=true;if(j)void remove(j);}});try{const p=validateRender(JSON.parse((await readLimited(req,4096)).toString()));const bin=await binaries();if(disconnected)return;if(!bin)return send(res,503,{message:'FFmpeg/FFprobe no disponibles. Verifica la instalación precompilada o elige Motor preciso anterior.'});j={id:randomUUID(),p,bin,children:new Set(),pending:new Set(),sources:new Map(),cancelled:false,touched:Date.now(),written:0,dir:await createAtlasJobDirectory(root,'job-')};if(disconnected){await remove(j);return;}current=j;jobs.set(j.id,j);const selected=await chooseEncoder(bin,p,j);j.kind=selected.kind;j.encoderExe=selected.ff;return send(res,201,{id:j.id,encoder:j.kind,attempts:selected.attempts,version:bin.version,compatibility:selected.compatibility});}catch(e){if(j)await remove(j);throw e;}finally{busyRequest=false;}
  }
  const parts=url.pathname.split('/'),id=parts[3],action=parts[4],sourceId=parts[5];const j=jobs.get(id);if(!j||j.cancelled)return send(res,404,{message:'Render no disponible.'});j.touched=Date.now();
  if(req.method==='DELETE'&&!action){await remove(j);return send(res,200,{});}
  if(action==='velocity'&&req.method==='GET')return send(res,200,j.velocity||{state:'idle'});
  if(action==='velocity'&&req.method==='POST'){
   requireValue(!j.velocity&&!j.encoder&&!j.finalized&&!j.writing&&j.audio&&j.written===0,'Render VELOCITY no está listo.');
   const body=JSON.parse((await readLimited(req,65536)).toString());
   requireValue(!j.velocity&&!j.encoder&&!j.finalized&&!j.writing&&j.written===0&&!j.cancelled,'Render VELOCITY ocupado.');
   const s=velocitySpec(j,body);j.velocity={state:'running'};
   const task=(async()=>{try{
    const mask=s.radius?path.join(j.dir,'velocity-mask.png'):null;
    if(mask)await writeFile(mask,roundedMask(s));
    const output=path.join(j.dir,'velocity.mp4'),start=performance.now();
    let isolated=Boolean(j.encoderExe&&j.encoderExe!==j.bin.ff);
    let encoderFallback,gpuFallback,gpuUsed=false;
    if(body.gpuCompose===true){try{await runD3D11Velocity(j,s,body,output,d3d11TestWarp);verifyOutput(await inspect(j.bin,output,j),j.p);gpuUsed=true;}catch(e){if(j.cancelled)throw e;gpuFallback='Direct3D 11 no disponible para este diseño; se utilizó VELOCITY. '+String(e.message||e).slice(0,220);await rm(output,{force:true}).catch(()=>{});}}
    if(!gpuUsed)try {
     if(isolated)await runIsolatedVelocityPipe(j,s,output,mask);
     else await execute(j.bin.ff,velocityArgs(s,output,mask),{timeout:1800000,job:j});
    } catch (error) {
     if(j.cancelled||s.encoder==='cpu')throw error;
     encoderFallback=encoderFailure(s.encoder,error.message);
     j.kind='cpu';
     j.encoderExe=j.bin.ff;
     isolated=false;
     await execute(j.bin.ff,velocityArgs({...s,encoder:'cpu'},output,mask),{timeout:1800000,job:j});
    }
    const seconds=(performance.now()-start)/1000;
    const result=verifyOutput(await inspect(j.bin,output,j),j.p);
    if(j.cancelled)return;
    j.output=output;j.result={...result,encoder:j.kind,route:gpuUsed?'d3d11':isolated?'velocity-isolated':'velocity',...(gpuFallback?{gpuFallback}:{}),wallSeconds:seconds,processFps:j.p.count/Math.max(.001,seconds),...(encoderFallback?{encoderFallback}:{})};
    j.finalized=true;j.velocity={state:'done',result:j.result};
   }catch(e){if(!j.cancelled)j.velocity={state:'failed',message:String(e.message||e)};}})();
   j.pending.add(task);task.finally(()=>j.pending.delete(task)).catch(()=>{});
   return send(res,202,{state:'running'});
  }
  if(j.velocity?.state==='running'||j.velocity?.state==='done'){
   if(!(req.method==='GET'&&action==='download'&&j.result))return send(res,409,{message:'Render VELOCITY activo o completado.'});
  }
  if(req.method==='PUT'&&action==='source'&&/^[0-7]$/.test(sourceId||'')){requireValue(!j.encoder&&!j.sources.has(sourceId),'Fuente ya registrada.');const p=validateSource({width:Number(url.searchParams.get('w')),height:Number(url.searchParams.get('h')),count:Number(url.searchParams.get('count')),offset:Number(url.searchParams.get('offset'))},j.p);const file=path.join(j.dir,`source-${sourceId}.media`);await upload(req,file,MAX_SOURCE);const s={...p,file,read:0,busy:false};j.sources.set(sourceId,s);return send(res,200,{});}
  if(req.method==='POST'&&action==='source'&&/^[0-9]{1,4}$/.test(sourceId||'')){const n=Number(sourceId),reuse=url.searchParams.get('reuse');requireValue(int(n,8,1031)&&String(n)===sourceId&&!j.encoder&&!j.sources.has(sourceId)&&/^[0-7]$/.test(reuse||'')&&j.sources.has(reuse)&&Math.floor((n-8)/128)===Number(reuse),'Segmento de fuente inválido.');const original=j.sources.get(reuse);const p=validateSource({width:Number(url.searchParams.get('w')),height:Number(url.searchParams.get('h')),count:Number(url.searchParams.get('count')),offset:Number(url.searchParams.get('offset'))},j.p);requireValue(p.width===original.width&&p.height===original.height,'Geometría del segmento inválida.');j.sources.set(sourceId,{...p,file:original.file,read:0,busy:false});return send(res,200,{});}
  if(req.method==='GET'&&action==='frames'&&j.sources.has(sourceId)){const s=j.sources.get(sourceId),count=Number(url.searchParams.get('count')),start=Number(url.searchParams.get('start'));const bytes=s.width*s.height*4*count;requireValue(!s.busy&&int(count,1,8)&&start===s.read&&s.read+count<=s.count&&bytes<=MAX_BATCH,'Solicitud de fotogramas fuera de orden.');s.busy=true;try{if(!s.decoder){s.decoder=child(j,j.bin.ff,decoderArgs(s.file,s,j.p.fps),['ignore','pipe','pipe']);s.reader=new ExactReader(s.decoder.c.stdout);j.pending.add(s.decoder.done);s.decoder.done.finally(()=>j.pending.delete(s.decoder.done)).catch(()=>{});}const watchdog=setTimeout(()=>{s.decoder.c.kill('SIGKILL');s.decoder.c.stdout.destroy(Error('Decodificador sin respuesta.'));},90000);let b;try{b=await s.reader.take(bytes);}finally{clearTimeout(watchdog);}s.decoder.trace.write('stdout',b);s.read+=count;if(s.read===s.count){const end=await s.reader.it.next();if(!end.done||s.reader.rest.length)throw Error('El decodificador produjo fotogramas adicionales.');await s.decoder.done;}return sendBytes(res,b);}finally{s.busy=false;}}
  if(req.method==='PUT'&&action==='audio'){requireValue(!j.encoder&&!j.audio,'Audio ya registrado.');j.audio=path.join(j.dir,'master.wav');await upload(req,j.audio,512*1024*1024);return send(res,200,{});}
  if(req.method==='POST'&&action==='audio-unified'){requireValue(!j.encoder&&!j.audio,'Audio ya registrado.');requireValue(unifiedEngine&&unifiedEngine.isRunning(),'Motor nativo unificado no esta activo.');const body=JSON.parse((await readLimited(req,65536)).toString('utf8')||'{}');const outWav=path.join(j.dir,'master.wav');const resBounce=await unifiedEngine.renderOfflineWav({outPath:outWav,startSec:Number(body.startSec)||0,endSec:Number(body.endSec)||(j.p.count/j.p.fps),pcm24:Boolean(body.pcm24)});requireValue(resBounce&&resBounce.ok,'Bounce offline nativo fallo.');j.audio=outWav;return send(res,200,{ok:true,audio:'unified-offline-wav'});}
  if(req.method==='POST'&&action==='video'){requireValue(j.audio&&!j.finalized&&!j.writing,'Render no está listo.');const count=Number(url.searchParams.get('count')),start=Number(url.searchParams.get('start')),bytes=j.p.width*j.p.height*4*count;requireValue(int(count,1,8)&&start===j.written&&start+count<=j.p.count&&bytes<=MAX_BATCH,'Lote de video fuera de orden.');j.writing=true;try{const b=await readLimited(req,bytes);requireValue(b.length===bytes,'Lote de video incompleto.');if(!j.encoder){j.video=path.join(j.dir,'video.mp4');j.encoder=child(j,j.encoderExe||j.bin.ff,encoderArgs(j.p,j.kind,j.video),['pipe','ignore','pipe']);j.pending.add(j.encoder.done);j.encoder.done.finally(()=>j.pending.delete(j.encoder.done)).catch(()=>{});}await writeFrames(j.encoder.c.stdin,b);j.written+=count;return send(res,200,{written:j.written});}finally{j.writing=false;}}
  if(req.method==='POST'&&action==='finish'){requireValue(j.encoder&&!j.finalized&&!j.writing&&j.written===j.p.count,'Faltan fotogramas.');j.finalized=true;j.encoder.c.stdin.end();await j.encoder.done;j.output=path.join(j.dir,'final.mp4');await execute(j.bin.ff,[...prefix,'-i',j.video,'-f','wav','-protocol_whitelist','file,pipe','-i',j.audio,'-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','aac','-b:a',String(j.p.audioRate),'-af','apad','-t',(j.p.count/j.p.fps).toFixed(9),'-movflags','+faststart',j.output],{timeout:180000,job:j});const result=verifyOutput(await inspect(j.bin,j.output,j),j.p);j.result={...result,encoder:j.kind};return send(res,200,j.result);}
  if(req.method==='GET'&&action==='download'&&j.result){res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':(await stat(j.output)).size,'Cache-Control':'no-store'});await pipeline(createReadStream(j.output),res);return;}
  return send(res,404,{message:'Operación no disponible.'});
 };
 return {handle:run,active:()=>!!current||busyRequest,close:()=>{clearInterval(timer);return current?remove(current):Promise.resolve();}};
}
