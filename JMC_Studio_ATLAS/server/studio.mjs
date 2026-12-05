import {systemReport,nativeWav} from './system-center.mjs';
import {nativeRenderApi,probeEncoders} from './native-render.mjs';
import {traceProcess} from './render-telemetry.mjs';
import { inventoryVst, standardVstRoots, validateVstFolder } from './vst-inventory.mjs';
import { storageEngineApi } from './storage-engine.mjs';
import { createStorageManager } from './storage-manager.mjs';
import { smartEngineApi } from './smart-engine.mjs';
import { vstHostApi } from './vst-host-api.mjs';
import { signalCoreApi } from './signal-core-api.mjs';
import { signalLiveApi } from './signal-live-api.mjs';
import { attachSignalLiveWebSocket } from './signal-live-ws.mjs';
import { createAtlasDeviceManager } from './atlas-device-manager.mjs';
import { hostVersion } from './vst-host.mjs';
import { signalDevices, signalVersion } from './signal-core.mjs';
import http from 'node:http';
import fs from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile, open } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { cleanAtlasJobs, createAtlasJobDirectory } from './atlas-jobs.mjs';
import { selectStemHardwarePolicy } from './model-manager.mjs';

const here=path.dirname(fileURLToPath(import.meta.url)), root=path.resolve(here,'../dist');
let appVersion='4.1.3';try{appVersion=JSON.parse(fs.readFileSync(path.resolve(here,'../version.json'),'utf8')).version||appVersion;}catch{}
const windows=process.platform==='win32';
const cache=path.resolve(process.env.JMC_STEMS_DIR || path.join(process.env.LOCALAPPDATA || homedir(),'JMCStudio','stems-2')); 
const jobsRoot=path.join(cache,'atlas-jobs-v1');
const deviceManager=createAtlasDeviceManager();
const nativeRender=nativeRenderApi(path.join(cache,'atlas-native-render-v1'),{unifiedEngine:deviceManager.getUnifiedBridge()});
const storageApi=storageEngineApi();
const smartApi=smartEngineApi();
let liveApi = null;
const vstApi=vstHostApi({
  deviceManager,
  captureTrackPluginState: (trackId, instanceId) =>
    liveApi?.engine.captureTrackPluginState(trackId, instanceId) ?? {ok:true,stateBase64:null},
  onGuiParamChange: (inst, paramId, plainVal) => {
    if (!liveApi?.engine) return;
    const m = String(inst.trackId || '').match(/^track:(\d+)$/);
    if (m) {
      const tid = Number(m[1]);
      try { liveApi.engine.updateMonitorParams(tid, { instanceId: inst.instanceId, params: { [paramId]: plainVal } }); } catch { /* not active */ }
      try { liveApi.engine.updateVstiRouteParams(tid, { [paramId]: plainVal }); } catch { /* not active */ }
    }
  },
  onGuiStateSaved: (inst, stateBase64) => {
    if (!liveApi?.engine || !stateBase64) return;
    const m = String(inst.trackId || '').match(/^track:(\d+)$/);
    if (m) {
      const tid = Number(m[1]);
      try { liveApi.engine.updateMonitorParams(tid, { instanceId: inst.instanceId, stateBase64 }); } catch { /* not active */ }
      try { void Promise.resolve(liveApi.engine.updateVstiRouteState(tid, stateBase64)).catch(() => {}); } catch { /* not active */ }
    }
  },
});
const signalApi=signalCoreApi({ deviceManager });
liveApi=signalLiveApi({
  allowedVstRoots: vstApi.allowedRoots,
  resolveVstInstance: vstApi.resolveInstance,
  deviceManager,
});
deviceManager.attachLiveEngine(liveApi.engine);
const storageManager=createStorageManager({
  appRoot: path.resolve(here, '..'),
  isBusy: () => !!active || nativeRender.active() || signalApi.active() || liveApi.active(),
});
const shutdownAll=()=>Promise.allSettled([nativeRender.close(),storageApi.close(),signalApi.close(),deviceManager.close(),vstApi.shutdown(),liveApi.shutdown()]).finally(()=>process.exit(0));
process.on('SIGTERM',()=>{void shutdownAll();});
process.on('SIGINT',()=>{void shutdownAll();});
const configFile=path.join(process.env.LOCALAPPDATA||homedir(),'JMCStudioAtlas','music-config.json');
const configKeys=['JMC_SOUNDFONT','JMC_SOUNDFONT_SHA256','JMC_DEMUCS_WHEEL','JMC_DEMUCS_SHA256','JMC_ROFORMER_WHEEL','JMC_ROFORMER_SHA256'];
function musicConfig(){try{const data=JSON.parse(fs.readFileSync(configFile,'utf8').replace(/^\uFEFF/,''));return Object.fromEntries(configKeys.filter(k=>typeof data[k]==='string'&&data[k].trim()).map(k=>[k,data[k].trim()]));}catch{return {};}}
const python=path.join(cache,'venv',windows?'Scripts/python.exe':'bin/python');
const profiles={demucs4:['vocals','drums','bass','other'],demucs6:['vocals','drums','bass','guitar','piano','other'],roformer6:['vocals','drums','bass','guitar','piano','other'],mega7:['vocals','drums','bass','guitar','piano','wind','other'],wind:['wind','other'],trumpet:['trumpet','other'],saxophone:['saxophone','other'],trombone:['trombone','other']};
const port=Number(process.env.JMC_ATLAS_PORT||3011);if(!Number.isInteger(port)||port<1024||port>65535)throw Error("Puerto ATLAS inválido");
const allowedHosts=new Set(['localhost:'+port,'127.0.0.1:'+port]);
const limit=176*1024*1024;
let active=null,systemBusy=false;
const jobs=new Map();
const mime={'.html':'text/html; charset=utf-8','.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.webp':'image/webp','.png':'image/png','.svg':'image/svg+xml','.wav':'audio/wav','.ico':'image/x-icon','.json':'application/json','.webm':'video/webm','.mp4':'video/mp4','.woff2':'font/woff2','.jpg':'image/jpeg','.jpeg':'image/jpeg','.wasm':'application/wasm'};
async function receiveFile(req,file,max){
 const fd=await open(file,'wx');let total=0;
 try{
  for await(const chunk of req){
   total+=chunk.length;
   if(total>max){
    req.pause();
    const e=Error('Archivo demasiado grande.');e.statusCode=413;throw e;
   }
   await fd.writeFile(chunk);
  }
 }finally{await fd.close();}
}
function tokenMatches(provided,expected){if(typeof provided!=='string'||typeof expected!=='string'||!expected)return false;const a=Buffer.from(provided,'utf8'),b=Buffer.from(expected,'utf8');return a.length===b.length&&timingSafeEqual(a,b);}
function json(res,status,data){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));}
function command(program,args,cwd,job){
 if(job?.cancelled)return Promise.reject(Error("Proceso cancelado."));
 return new Promise((resolve,reject)=>{
  const trace=traceProcess(program,args,{jobId:job?.id||'music'});
  const child=spawn(program,args,{cwd,windowsHide:true,env:{...process.env,...musicConfig(),JMC_DESKTOP_TOKEN:'',TORCH_HOME:path.join(cache,'torch-models'),PIP_NO_CACHE_DIR:'1',PYTHONUTF8:'1'},stdio:['ignore','pipe','pipe']});
  if(job)job.child=child;
  let tail='';const log=data=>{tail=(tail+data.toString()).slice(-1500);process.stdout.write(data);if(job){const line=data.toString().replace(/\r/g,'\n').trim().split('\n').filter(Boolean).at(-1);if(line)job.detail=line.slice(-240);}};
  child.stdout.on('data',d=>{trace.write('stdout',d);log(d);});child.stderr.on('data',d=>{trace.write('stderr',d);log(d);});
  let spawnError=null;child.on('error',e=>{spawnError=e;});
  child.on('close',async(code,signal)=>{if(job)job.child=null;try{await trace.finish(code,signal,spawnError?.message);if(spawnError)reject(Error(spawnError.code==='ENOENT'?'Instala Python 3.11 de 64 bits con el lanzador py para separar stems.':spawnError.message));else job?.cancelled?reject(Error('Proceso cancelado.')):code===0?resolve():reject(Error('El proceso terminó con error. '+tail.slice(-800)));}catch(e){reject(e);}});
 });
}
async function resolveStemHardwarePolicy(){
 try{
  const rep=await systemReport();
  const gpus=Array.isArray(rep?.native?.gpus)?rep.native.gpus:[];
  const nvidiaGpu=gpus.find(g=>!g.software&&(g.vendor===0x10de||/nvidia/i.test(String(g.name||''))));
  const vramMb=nvidiaGpu?Math.floor(Number(nvidiaGpu.dedicatedMemory||0)/(1024*1024)):0;
  const preferGpu=process.env.JMC_STEMS_DEVICE!=='cpu';
  return selectStemHardwarePolicy({vramMb,cudaAvailable:Boolean(nvidiaGpu&&vramMb>0),preferGpu});
 }catch{
  return selectStemHardwarePolicy({vramMb:0,cudaAvailable:false,preferGpu:false});
 }
}
async function separate(job){
 try{
  const ready=path.join(cache,'runtime-2.6.ready');
  await mkdir(cache,{recursive:true});
  if(!fs.existsSync(ready)||!fs.existsSync(python)){
   job.message='Preparando entorno Python 3.11 y PyTorch CPU. Solo la primera vez.';
   if(!fs.existsSync(python))await command(windows?'py':'python3.11',[...(windows?['-3.11']:[]),'-m','venv',path.join(cache,'venv')],cache,job);
   await command(python,['-m','pip','install','--no-cache-dir','numpy<2','soundfile>=0.12'],cache,job);
   await command(python,['-m','pip','install','--no-cache-dir','torch==2.6.0','torchaudio==2.6.0','--index-url','https://download.pytorch.org/whl/cpu'],cache,job);
   await writeFile(ready,'ok');
  }
  const demucs=job.profile.startsWith('demucs');
  const marker=path.join(cache,demucs?'demucs-infer-ready-v1':'roformer-ready-v1');
  if(!fs.existsSync(marker)){
   job.message=demucs?'Instalando Demucs':'Instalando BS-RoFormer Infer (sin Git ni GUI)';
   const prefix=demucs?'JMC_DEMUCS':'JMC_ROFORMER';
   const config={...process.env,...musicConfig()};const wheel=config[prefix+'_WHEEL'],expected=config[prefix+'_SHA256'];
   if(!wheel||!expected||!/^[0-9a-f]{64}$/i.test(expected)||!wheel.toLowerCase().endsWith('.whl'))throw Error('Falta paquete local verificado '+prefix+'. Conserva el entorno instalado o configura WHEEL y SHA256; ATLAS no instala ramas main.zip.');
   const digest=createHash('sha256');for await(const data of fs.createReadStream(wheel))digest.update(data);
   if(digest.digest('hex')!==expected.toLowerCase())throw Error('SHA-256 del paquete de separación no coincide.');
   await command(python,['-m','pip','install','--no-cache-dir',path.resolve(wheel)],cache,job);
   await writeFile(marker,'ok');
  }
  const hwPolicy=await resolveStemHardwarePolicy();
  job.message=`Separando con ${job.profile} en ${hwPolicy.device.toUpperCase()}. Deja abierto el estudio.`;
  await command(python,[path.join(here,'separate.py'),job.dir,job.profile,cache,'--device',hwPolicy.device,'--segment',String(hwPolicy.segmentSec),'--shifts',String(hwPolicy.shifts)],job.dir,job);
  for(const n of profiles[job.profile])if((await stat(path.join(job.dir,n+'.wav'))).size<=44)throw Error('Una pista quedó vacía.');
  // ZIP is generated only if requested; importing WAVs no longer writes an unnecessary duplicate.
  if(job.cancelled)throw Error('Proceso cancelado.');job.state='done';
 }catch(e){job.state='error';job.message=e.message;}
 finally{active=null;const timer=setTimeout(()=>discard(job),30*60*1000);timer.unref();}
}
async function music(job){
 try{
  await mkdir(cache,{recursive:true});
  if(!fs.existsSync(python))await command(windows?'py':'python3.11',[...(windows?['-3.11']:[]),'-m','venv',path.join(cache,'venv')],cache,job);
  const marker=path.join(cache,'music-'+job.profile+'-v1.ready');
  if(!fs.existsSync(marker)){
   job.message='Preparando el motor '+job.profile+' (primera vez).';
   if(job.profile==='midi')await command(python,['-m','pip','install','--no-cache-dir','mido==1.3.3','numpy<2','soundfile>=0.12'],cache,job);
   else{
    if(!fs.existsSync(path.join(cache,'runtime-2.6.ready'))){
     await command(python,['-m','pip','install','--no-cache-dir','numpy<2','soundfile>=0.12'],cache,job);
     await command(python,['-m','pip','install','--no-cache-dir','torch==2.6.0','torchaudio==2.6.0','--index-url','https://download.pytorch.org/whl/cpu'],cache,job);
     await writeFile(path.join(cache,'runtime-2.6.ready'),'ok');
    }
    await writeFile(path.join(cache,'music-constraints.txt'),'torch==2.6.0\ntorchaudio==2.6.0\nnumpy<2\n');
    await command(python,['-m','pip','install','--no-cache-dir','-c',path.join(cache,'music-constraints.txt'),'beat-this==1.1.0','soxr','einops','rotary-embedding-torch','tqdm'],cache,job);
   }
   await writeFile(marker,'ok');
  }
  job.message=job.profile==='midi'?'Renderizando MIDI por pista con FluidSynth…':'Analizando pulsos con Beat This!…';
  await command(python,[path.join(here,'music.py'),job.dir,job.profile,cache],job.dir,job);
  job.result=JSON.parse(await readFile(path.join(job.dir,'result.json'),'utf8'));
  if(job.cancelled)throw Error('Proceso cancelado.');job.state='done';job.message=job.profile==='midi'?`MIDI tipo ${job.result.midiFormat}: ${job.result.parts.length} pistas musicales (${job.result.noteRouteCount} rutas MIDI), ${job.result.memoryMode==='stereo'?'estéreo':'modo compacto mono'}.`:'Procesamiento terminado.';
 }catch(e){job.state='error';job.message=e.message;}
 finally{active=null;const timer=setTimeout(()=>discard(job),30*60*1000);timer.unref();}
}
async function discard(job){jobs.delete(job.id);if(job.dir)await rm(job.dir,{recursive:true,force:true}).catch(()=>{});}
function cancelJob(job){job.cancelled=true;job.message='Cancelando proceso…';const child=job.child;if(!child||child.exitCode!==null||!child.pid)return;try{if(windows){const killer=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});killer.on('error',()=>{if(job.child===child&&child.exitCode===null)child.kill();});}else child.kill();}catch{if(job.child===child&&child.exitCode===null)child.kill();}}

async function handle(req,res){
 const host=req.headers.host;
 if(!allowedHosts.has(host))return json(res,403,{message:'Acceso local solamente.'});
 const url=new URL(req.url,'http://'+host);
 if(url.pathname==='/api/desktop/status' && req.method==='GET')return json(res,200,{app:'JMCStudioDesktop',version:process.env.JMC_DESKTOP_VERSION||appVersion,commit:process.env.JMC_BUILD_COMMIT||'unverified',active:!!active||nativeRender.active()||storageApi.active()||smartApi.active()||vstApi.active()||signalApi.active()||liveApi.active()||systemBusy,pid:process.pid});
 if(url.pathname==='/api/system/preferences'){
  const prefDir=process.env.JMC_USER_BASE||path.join(process.env.LOCALAPPDATA||process.env.HOME||os.tmpdir(),'JMCStudioAtlas');
  const prefFile=path.join(prefDir,'ui-prefs.json');
  if(req.method==='GET'){
   try{return json(res,200,{ok:true,...JSON.parse(fs.readFileSync(prefFile,'utf8'))});}catch{return json(res,200,{ok:true,theme:'atlas'});}
  }
  if(req.method==='POST'){
   let raw='';for await(const c of req){raw+=c;if(raw.length>8192)break;}
   try{
    const body=raw?JSON.parse(raw):{};
    let prev={};try{prev=JSON.parse(fs.readFileSync(prefFile,'utf8'));}catch{}
    const next={...prev};
    if(typeof body.theme==='string'&&/^[a-z0-9-]{2,24}$/.test(body.theme))next.theme=body.theme;
    fs.mkdirSync(prefDir,{recursive:true});
    fs.writeFileSync(prefFile,JSON.stringify(next,null,2),'utf8');
    return json(res,200,{ok:true,...next});
   }catch{return json(res,400,{ok:false,message:'Preferencias inválidas.'});}
  }
 }
 if(url.pathname==='/api/desktop/shutdown' && req.method==='POST'){
  if(!tokenMatches(req.headers['x-jmc-desktop-token'],process.env.JMC_DESKTOP_TOKEN))return json(res,403,{message:'No autorizado.'});
  if(active||nativeRender.active()||storageApi.active()||smartApi.active()||vstApi.active()||signalApi.active()||liveApi.active()||systemBusy)return json(res,409,{message:'Hay un proceso musical o render activo.'});
  const shutdownTimeoutMs=2200;
  let timedOut=false;
  const tasks=[
   {name:'nativeRender',p:Promise.resolve().then(()=>nativeRender.close())},
   {name:'deviceManager',p:Promise.resolve().then(()=>deviceManager.close())},
   {name:'signalApi',p:Promise.resolve().then(()=>signalApi.close())},
   {name:'vstApi',p:Promise.resolve().then(()=>vstApi.shutdown())},
   {name:'liveApi',p:Promise.resolve().then(()=>liveApi.shutdown())},
   {name:'storageApi',p:Promise.resolve().then(()=>storageApi.close())},
  ];
  const settled=await Promise.race([
   Promise.allSettled(tasks.map(t=>t.p)),
   new Promise(r=>setTimeout(()=>{timedOut=true;r(null);},shutdownTimeoutMs)),
  ]);
  const summary=Array.isArray(settled)?tasks.map((t,i)=>({name:t.name,status:settled[i]?.status||'unknown'})):[];
  json(res,200,{ok:true,clean:!timedOut,timedOut,summary});
  server.close(()=>process.exit(0));
  setTimeout(()=>process.exit(0),500).unref();
  return;
 }
 if(url.pathname.startsWith('/api/audio/')){
  if(req.headers['x-jmc-studio']!=='1'||(req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  return deviceManager.handle(req,res,url,{
   getVstSummary: () => ({ version: hostVersion(), allowedRoots: vstApi.allowedRoots() }),
  });
 }
 if(url.pathname==='/api/system/wav'){
  if(req.method!=='POST'||req.headers['x-jmc-studio']!=='1'||(req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  if(active||nativeRender.active()||systemBusy)return json(res,409,{message:'Finaliza el proceso actual antes de procesar audio.'});
  systemBusy=true;try{const wav=await nativeWav(req,url.searchParams);res.writeHead(200,{'Content-Type':'audio/wav','Content-Length':wav.length,'Cache-Control':'no-store'});res.end(wav);return;}finally{systemBusy=false;}
 }
 if(url.pathname==='/api/system/diagnose'){
  if(req.method!=='GET'||req.headers['x-jmc-studio']!=='1'||(req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  if(active||nativeRender.active()||systemBusy)return json(res,409,{message:'Finaliza el proceso actual antes de diagnosticar.'});
  systemBusy=true;try{
   const report=await systemReport();
   if(url.searchParams.get('encoders')==='1')report.encoders=await probeEncoders();
   report.vstHost=hostVersion();
   report.signalEngine=await signalVersion().catch(()=>null);
   report.signalDevices=await signalDevices().catch(()=>null);
   report.models=smartApi.manager.listModels();
   return json(res,200,report);
  }finally{systemBusy=false;}
 }
 if(url.pathname==='/api/storage/locations'||url.pathname.startsWith('/api/storage/locations/')||url.pathname==='/api/storage/cache/clean'){
  if(req.headers['x-jmc-studio']!=='1'||(req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  return storageManager.handle(req,res,url);
 }
 if(url.pathname==='/api/storage'||url.pathname.startsWith('/api/storage/')){
  if(req.headers['x-jmc-studio']!=='1'||(req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  return storageApi.handle(req,res,url);
 }
 if(url.pathname.startsWith('/api/live/')){
  if(req.headers['x-jmc-studio']!=='1'||(req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  return liveApi.handle(req,res,url);
 }
 if(url.pathname.startsWith('/api/smart/')||url.pathname==='/api/models'||url.pathname.startsWith('/api/models/')){
  if(req.headers['x-jmc-studio']!=='1'||(req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  return smartApi.handle(req,res,url);
 }
 if(url.pathname.startsWith('/api/signal/')){
  if(req.headers['x-jmc-studio']!=='1'||(req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  return signalApi.handle(req,res,url);
 }
 if(url.pathname==='/api/vst3/inventory'){
  if(req.method!=='GET'||req.headers['x-jmc-studio']!=='1'||(req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  let extra;try{extra=validateVstFolder(url.searchParams.get('folder'));}catch(e){return json(res,400,{message:e.message});}
  return json(res,200,await inventoryVst([...standardVstRoots(),extra]));
 }
 if(url.pathname.startsWith('/api/vst3/')){
  if(req.headers['x-jmc-studio']!=='1'||(req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  return vstApi.handle(req,res,url);
 }
 if(url.pathname==='/api/native-render'||url.pathname.startsWith('/api/native-render/')){
  if(req.headers['x-jmc-studio']!=='1'||(req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  if((active||systemBusy)&&req.method==='POST'&&(url.pathname==='/api/native-render'||url.pathname==='/api/native-render/proxy'))return json(res,409,{message:'Hay un proceso musical activo.'});
  return nativeRender.handle(req,res,url);
 }
 if(url.pathname.startsWith('/api/music')){
  if(req.headers['x-jmc-studio']!=='1'||(req.headers.origin&&req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  if(req.method==='POST'&&url.pathname==='/api/music'){
   if(active||nativeRender.active()||systemBusy)return json(res,409,{message:'Ya hay un proceso musical en curso.'});
   const mode=url.searchParams.get('mode');if(!['midi','tempo'].includes(mode))return json(res,400,{message:'Modo desconocido.'});
   const max=mode==='midi'?32*1024*1024:limit;
   if(Number(req.headers['content-length'])>max)return json(res,413,{message:mode==='midi'?'El MIDI supera 32 MB.':'Archivo demasiado grande.'});
   const job={id:randomUUID(),profile:mode,state:'running',message:'Recibiendo archivo…',dir:null};active=job;
   try{job.dir=await createAtlasJobDirectory(jobsRoot,'music-');
    await receiveFile(req,path.join(job.dir,mode==='midi'?'input.mid':'input.wav'),max);
    jobs.set(job.id,job);json(res,202,{id:job.id});void music(job);
   }catch(e){active=null;if(job.dir)await discard(job);throw e;}return;
  }
  const [,,,id,file]=url.pathname.split('/'),job=jobs.get(id);
  if(!job||!['midi','tempo'].includes(job.profile))return json(res,404,{message:'Proceso no disponible.'});
  if(req.method==='GET'&&!file)return json(res,200,{state:job.state,message:job.message,detail:job.detail||'',result:job.result});
  if(req.method==='DELETE'&&!file){if(job.state==='running'){cancelJob(job);return json(res,202,{state:'cancelling'});}await discard(job);return json(res,200,{});}
  if(req.method==='GET'&&job.state==='done'&&job.profile==='midi'&&(file==='guide'||job.result.parts.some(p=>p.key===file))){res.writeHead(200,{'Content-Type':'audio/wav','Cache-Control':'no-store'});await pipeline(fs.createReadStream(path.join(job.dir,file+'.wav')),res);return;}
  return json(res,404,{message:'Pista no disponible.'});
 }
 if(url.pathname.startsWith('/api/stems')){
  if(req.headers['x-jmc-studio']!=='1' || (req.headers.origin && req.headers.origin!=='http://'+host))return json(res,403,{message:'Solicitud no autorizada.'});
  if(req.method==='POST' && url.pathname==='/api/stems'){
   if(active||nativeRender.active()||systemBusy)return json(res,409,{message:'Ya hay una separación en curso.'});
   if(req.headers['content-type']!=='audio/wav'||Number(req.headers['content-length'])>limit)return json(res,413,{message:'Usa una canción más corta.'});
   const profile=url.searchParams.get('profile')||'demucs6';
   if(!Object.hasOwn(profiles,profile))return json(res,400,{message:'Motor desconocido.'});
   const job={id:randomUUID(),profile,state:'running',message:'Recibiendo audio…',dir:null};active=job;
   try{
    job.dir=await createAtlasJobDirectory(jobsRoot,'job-');
    await receiveFile(req,path.join(job.dir,'input.wav'),limit);
    jobs.set(job.id,job);json(res,202,{id:job.id});void separate(job);
   }catch(e){active=null;if(job.dir)await discard(job);throw e;}return;
  }
  const [, , ,id,file]=url.pathname.split('/'),job=jobs.get(id);
  if(!job||!Object.hasOwn(profiles,job.profile))return json(res,404,{message:'La separación ya no está disponible.'});
  if(req.method==='GET'&&!file)return json(res,200,{state:job.state,message:job.message,detail:job.detail||'',parts:profiles[job.profile]});
  if(req.method==='DELETE'&&!file){if(job.state==='running'){cancelJob(job);return json(res,202,{state:'cancelling'});}await discard(job);return json(res,200,{});}
  if(req.method==='GET'&&job.state==='done'&&file==='zip'){const f=path.join(job.dir,'stems.zip');
   if(!job.zipPromise)job.zipPromise=command(python,['-c','import sys,zipfile,pathlib; p=pathlib.Path(sys.argv[1]); z=zipfile.ZipFile(p/"stems.zip","w",compression=zipfile.ZIP_STORED); [z.write(p/(n+".wav"),n+".wav") for n in sys.argv[2:]]; z.close()',job.dir,...profiles[job.profile]],job.dir).catch(async e=>{job.zipPromise=null;await rm(f,{force:true}).catch(()=>{});throw e;});
   await job.zipPromise;res.writeHead(200,{'Content-Type':'application/zip','Content-Length':(await stat(f)).size,'Cache-Control':'no-store'});await pipeline(fs.createReadStream(f),res);return;}
  if(req.method==='GET'&&job.state==='done'&&profiles[job.profile].includes(file)){res.writeHead(200,{'Content-Type':'audio/wav','Cache-Control':'no-store'});await pipeline(fs.createReadStream(path.join(job.dir,file+'.wav')),res);return;}
  return json(res,404,{message:'Pista no disponible.'});
 }
 if(req.method!=='GET'&&req.method!=='HEAD')return json(res,405,{});
 let pathname;try{pathname=decodeURIComponent(url.pathname);}catch{return json(res,400,{message:"Ruta inválida."});}
 const file=path.resolve(root,'.'+(pathname==='/'?'/index.html':pathname));
 if(!file.startsWith(root+path.sep))return json(res,404,{});
 const info=await stat(file).catch(()=>null);
 if(!info?.isFile())return json(res,404,{});
 res.writeHead(200,{'Content-Type':mime[path.extname(file)]||'application/octet-stream','Content-Length':info.size,'Cache-Control':'no-cache'});
 if(req.method==='HEAD')res.end();else await pipeline(fs.createReadStream(file),res);
}
const server=http.createServer((req,res)=>{res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Content-Security-Policy',`default-src 'self'; script-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob: data:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self' ws://localhost:${port} ws://127.0.0.1:${port}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`);handle(req,res).catch(e=>{if(!res.headersSent&&!res.destroyed){if(e.statusCode===413){res.writeHead(413,{'Content-Type':'application/json','Cache-Control':'no-store','Connection':'close'});res.end(JSON.stringify({message:e.message}),()=>{req.destroy();});return;}json(res,[400,413].includes(e.statusCode)?e.statusCode:500,{message:e.message});}else res.destroy();});});
attachSignalLiveWebSocket(server,{signalLive:liveApi,port});
server.on('error',e=>{console.error(e.code==='EADDRINUSE'?'El puerto '+port+' está ocupado. Cierra ATLAS o configura JMC_ATLAS_PORT; no se detuvo ningún proceso ajeno.':e.message);process.exitCode=1;});
await cleanAtlasJobs(jobsRoot).catch(e=>console.warn('Limpieza temporal:',e.message));
server.listen(port,'127.0.0.1',()=>{
 const url='http://localhost:'+port;console.log('JMC Studio ATLAS — '+url);
 if(windows&&process.argv.includes('--open'))spawn('rundll32',['url.dll,FileProtocolHandler',url],{windowsHide:true}).on('error',()=>console.log('Abre '+url));
});
