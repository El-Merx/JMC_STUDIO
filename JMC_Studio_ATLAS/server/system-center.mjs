import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import os from 'node:os';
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
export async function systemReport(){
 let native=null,nativeError=null;
 if(!['win32','linux'].includes(process.platform)||process.arch!=='x64')nativeError='Binario nativo no distribuido para esta plataforma.';
 else try{const {stdout}=await exec(executable,['diagnose'],{cwd:root,windowsHide:true,timeout:5000,maxBuffer:65536,env:{...process.env,JMC_DESKTOP_TOKEN:''}});native=validateReport(JSON.parse(stdout));}catch{nativeError='El diagnóstico nativo no respondió o es incompatible. El motor anterior sigue disponible.';}
 const cpus=os.cpus();const total=native?.memoryTotal??os.totalmem(),free=native?.memoryAvailable??os.freemem();
 const profile=free<2*1024**3||cpus.length<4?'Performance':'Balanced';
 return {schema:1,capturedAt:new Date().toISOString(),native,nativeError,system:{platform:process.platform,arch:process.arch,cpuModel:cpus[0]?.model??null,logicalCpu:cpus.length||null,memoryTotal:total,memoryAvailable:free,serverRss:process.memoryUsage().rss},recommendation:{profile,reason:profile==='Performance'?'Pocos hilos o menos de 2 GiB libres: reducir trabajo visual.':'Configuración equilibrada como punto de partida; medir una sesión real antes de aumentar calidad.'},engines:{audio:'Motor Web Audio existente; streaming nativo no integrado',video:'Render FFmpeg existente; captura y composición actual conservadas',plugins:'Inventario existente; host VST3 no integrado',smart:'Motor Python existente; aceleración IA no comprobada'}};
}

const WAV_LIMIT=16*1024*1024;
export function wavParameters(params){const keys=['gain','hpf','threshold','ratio'],ranges=[[-24,12],[0,500],[-60,0],[1,20]];return keys.map((key,i)=>{const raw=params.get(key),v=raw===null||raw.trim()===''?NaN:Number(raw);if(!Number.isFinite(v)||v<ranges[i][0]||v>ranges[i][1])throw Object.assign(Error('Parámetro DSP inválido: '+key),{statusCode:400});return String(v);});}
export async function nativeWav(req,params){const args=wavParameters(params);if(req.headers['content-type']!=='audio/wav')throw Object.assign(Error('Se requiere WAV PCM16.'),{statusCode:400});if(Number(req.headers['content-length'])>WAV_LIMIT)throw Object.assign(Error('Máximo 16 MiB.'),{statusCode:413});let size=0,parts=[];for await(const chunk of req){size+=chunk.length;if(size>WAV_LIMIT)throw Object.assign(Error('Máximo 16 MiB.'),{statusCode:413});parts.push(chunk);}const input=Buffer.concat(parts,size);if(size<44)throw Object.assign(Error('WAV incompleto.'),{statusCode:400});
 return new Promise((resolve,reject)=>{const child=spawn(executable,['process-wav',...args],{cwd:root,windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,JMC_DESKTOP_TOKEN:''}});let total=0,output=[],detail='',timed=false;const timer=setTimeout(()=>{timed=true;child.kill('SIGKILL');},15000);child.stdout.on('data',v=>{total+=v.length;if(total>WAV_LIMIT){timed=true;child.kill('SIGKILL');}else output.push(v);});child.stderr.on('data',v=>{detail=(detail+v).slice(-512);});child.stdin.on('error',()=>{});child.once('error',()=>{clearTimeout(timer);reject(Error('Núcleo nativo no disponible.'));});child.once('close',code=>{clearTimeout(timer);if(timed)return reject(Error('Tiempo o tamaño máximo DSP superado.'));if(code!==0)return reject(Object.assign(Error(detail.trim()||'Procesamiento WAV fallido.'),{statusCode:code===2?400:500}));const b=Buffer.concat(output,total);if(b.length<44||b.toString('ascii',0,4)!=='RIFF')return reject(Error('Salida DSP inválida.'));resolve(b);});child.stdin.end(input);});
}
