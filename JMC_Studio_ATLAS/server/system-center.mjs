import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import os from 'node:os';
import {ffmpegThreadBudget} from './velocity-graph.mjs';
const exec=promisify(execFile);
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const executable=path.join(root,'native','bin',process.platform==='win32'?'jmc-native-core.exe':'jmc-native-core');
const counter=v=>v===null||(Number.isSafeInteger(v)&&v>=0);
const mixFormat=v=>v===null||(v&&["channels","sampleRate","bitsPerSample"].every(k=>Number.isSafeInteger(v[k])&&v[k]>0)&&["defaultPeriod100ns","minimumPeriod100ns"].every(k=>Number.isSafeInteger(v[k])&&v[k]>=0));
export function validateReport(r,platform=process.platform){
 if(!r||r.protocol!==1||r.os!==(platform==='win32'?'windows':platform)||r.arch!=='amd64'||!Number.isInteger(r.logicalCpu)||r.logicalCpu<1||!['memoryTotal','memoryAvailable','diskAvailable','audioInputs','audioOutputs','asioRegistered','midiInputs','midiOutputs'].every(k=>counter(r[k]))||!mixFormat(r.wasapiCapture)||!mixFormat(r.wasapiRender)||typeof r.audioStatus!=='string'||typeof r.gpuStatus!=='string'||!(r.gpus===null||(Array.isArray(r.gpus)&&r.gpus.length<=32&&r.gpus.every(g=>g&&typeof g.name==='string'&&Number.isInteger(g.vendor)&&counter(g.dedicatedMemory)&&g.dedicatedMemory!==null&&counter(g.sharedMemory)&&g.sharedMemory!==null&&typeof g.software==='boolean')))||!Number.isFinite(Date.parse(r.capturedAt)))throw Error('Respuesta nativa inválida o incompatible.');
 if(r.memoryTotal!==null&&r.memoryAvailable!==null&&r.memoryAvailable>r.memoryTotal)throw Error('Memoria nativa incoherente.');
 return r;
}
export function computeHardwareProfile({ logicalCpu = 4, memoryTotal = 0, memoryAvailable = 0, diskAvailable = null, gpus = null } = {}) {
 const cores = Math.max(1, Number(logicalCpu) || 1);
 const ramGb = memoryTotal > 0 ? memoryTotal / (1024 ** 3) : 0;
 const freeRamGb = memoryAvailable > 0 ? memoryAvailable / (1024 ** 3) : 0;
 const diskGb = typeof diskAvailable === 'number' && diskAvailable >= 0 ? diskAvailable / (1024 ** 3) : null;
 const hwGpus = Array.isArray(gpus) ? gpus.filter(g => g && !g.software) : [];
 const nvidia = hwGpus.find(g => g.vendor === 0x10de || /nvidia|geforce|rtx|gtx|quadro/i.test(g.name || ''));
 const intel = hwGpus.find(g => g.vendor === 0x8086 || /intel|uhd|iris|arc/i.test(g.name || ''));
 const amd = hwGpus.find(g => g.vendor === 0x1002 || /amd|radeon/i.test(g.name || ''));
 const primaryGpu = nvidia || amd || intel || hwGpus[0] || null;
 const vramMb = primaryGpu ? Math.round((primaryGpu.dedicatedMemory || 0) / (1024 ** 2)) : 0;
 const preferredVideoEncoder = nvidia ? 'nvenc' : intel ? 'qsv' : amd ? 'amf' : 'cpu';
 // Always reserve at least 2 logical threads for realtime audio/ASIO when >= 6 threads exist
 const ffmpegThreads = ffmpegThreadBudget(cores);
 const maxConcurrentVideoDecoders = (cores >= 8 && ramGb >= 14 && (vramMb >= 2048 || Boolean(nvidia || intel))) ? 8
  : (cores >= 4 && ramGb >= 7) ? 6 : 4;
 const proxyCacheLimitMb = diskGb === null ? 1024
  : Math.max(256, Math.min(4096, Math.round(diskGb * 1024 * 0.08)));
 const profile = (freeRamGb > 0 && freeRamGb < 2) || cores < 4 ? 'Performance'
  : (cores >= 8 && ramGb >= 15 && (vramMb >= 3072 || Boolean(nvidia))) ? 'Studio' : 'Balanced';
 return {
  profile,
  logicalCpu: cores,
  ramTotalGb: Number(ramGb.toFixed(1)),
  ramAvailableGb: Number(freeRamGb.toFixed(1)),
  diskAvailableGb: diskGb !== null ? Number(diskGb.toFixed(1)) : null,
  gpuName: primaryGpu?.name || null,
  gpuVendor: nvidia ? 'nvidia' : intel ? 'intel' : amd ? 'amd' : primaryGpu ? 'other' : 'none',
  vramMb,
  preferredVideoEncoder,
  ffmpegThreads,
  maxConcurrentVideoDecoders,
  proxyCacheLimitMb,
 };
}

export async function systemReport(){
 let native=null,nativeError=null;
 if(!['win32','linux'].includes(process.platform)||process.arch!=='x64')nativeError='Binario nativo no distribuido para esta plataforma.';
 else try{const {stdout}=await exec(executable,['diagnose'],{cwd:root,windowsHide:true,timeout:5000,maxBuffer:65536,env:{...process.env,JMC_DESKTOP_TOKEN:''}});native=validateReport(JSON.parse(stdout));}catch{nativeError='El diagnóstico nativo no respondió o es incompatible. El motor anterior sigue disponible.';}
 const cpus=os.cpus();const availableCpu=os.availableParallelism();const total=native?.memoryTotal??os.totalmem(),free=native?.memoryAvailable??os.freemem();
 const hw=computeHardwareProfile({logicalCpu:Math.min(native?.logicalCpu??availableCpu,availableCpu),memoryTotal:total,memoryAvailable:free,diskAvailable:native?.diskAvailable??null,gpus:native?.gpus??null});
 const profile=hw.profile==='Performance'?'Performance':'Balanced';
 const reason=hw.profile==='Performance'
  ?'Pocos hilos o menos de 2 GiB libres: priorizar estabilidad de audio y reducir carga visual.'
  :hw.profile==='Studio'
  ?`Hardware de alto rendimiento (${hw.logicalCpu} hilos, ${hw.ramTotalGb} GiB RAM${hw.gpuName?`, ${hw.gpuName}`:''}): codificador preferente ${hw.preferredVideoEncoder.toUpperCase()} y hasta ${hw.maxConcurrentVideoDecoders} videos simultáneos.`
  :`Configuración equilibrada (${hw.logicalCpu} hilos, codificador ${hw.preferredVideoEncoder.toUpperCase()}, ${hw.ffmpegThreads} hilos FFmpeg reservando margen al audio).`;
 return {schema:1,capturedAt:new Date().toISOString(),native,nativeError,system:{platform:process.platform,arch:process.arch,cpuModel:cpus[0]?.model??null,logicalCpu:cpus.length||null,memoryTotal:total,memoryAvailable:free,serverRss:process.memoryUsage().rss},hardwareProfile:hw,recommendation:{profile,reason},engines:{audio:'Motor C++17 unificado (ASIO/WASAPI + JMC SIGNAL FX) con respaldo WebAudio',video:`Render FFmpeg nativo (${hw.preferredVideoEncoder.toUpperCase()} / ${hw.ffmpegThreads} hilos) + proxies adaptativos`,plugins:'Host VST3 SDK 3.8 unificado instancia única con optimización silenceFlags',smart:'Motor Python local (análisis y separación)'}};
}

const WAV_LIMIT=16*1024*1024;
export function wavParameters(params){const keys=['gain','hpf','threshold','ratio'],ranges=[[-24,12],[0,500],[-60,0],[1,20]];return keys.map((key,i)=>{const raw=params.get(key),v=raw===null||raw.trim()===''?NaN:Number(raw);if(!Number.isFinite(v)||v<ranges[i][0]||v>ranges[i][1])throw Object.assign(Error('Parámetro DSP inválido: '+key),{statusCode:400});return String(v);});}
export async function nativeWav(req,params){const args=wavParameters(params);if(req.headers['content-type']!=='audio/wav')throw Object.assign(Error('Se requiere WAV PCM16.'),{statusCode:400});if(Number(req.headers['content-length'])>WAV_LIMIT)throw Object.assign(Error('Máximo 16 MiB.'),{statusCode:413});let size=0,parts=[];for await(const chunk of req){size+=chunk.length;if(size>WAV_LIMIT)throw Object.assign(Error('Máximo 16 MiB.'),{statusCode:413});parts.push(chunk);}const input=Buffer.concat(parts,size);if(size<44)throw Object.assign(Error('WAV incompleto.'),{statusCode:400});
 return new Promise((resolve,reject)=>{const child=spawn(executable,['process-wav',...args],{cwd:root,windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,JMC_DESKTOP_TOKEN:''}});let total=0,output=[],detail='',timed=false;const timer=setTimeout(()=>{timed=true;child.kill('SIGKILL');},15000);child.stdout.on('data',v=>{total+=v.length;if(total>WAV_LIMIT){timed=true;child.kill('SIGKILL');}else output.push(v);});child.stderr.on('data',v=>{detail=(detail+v).slice(-512);});child.stdin.on('error',()=>{});child.once('error',()=>{clearTimeout(timer);reject(Error('Núcleo nativo no disponible.'));});child.once('close',code=>{clearTimeout(timer);if(timed)return reject(Error('Tiempo o tamaño máximo DSP superado.'));if(code!==0)return reject(Object.assign(Error(detail.trim()||'Procesamiento WAV fallido.'),{statusCode:code===2?400:500}));const b=Buffer.concat(output,total);if(b.length<44||b.toString('ascii',0,4)!=='RIFF')return reject(Error('Salida DSP inválida.'));resolve(b);});child.stdin.end(input);});
}
