// Per-process persistent logs. Raw video stdout is intentionally not copied into logs;
// it is binary media, not diagnostic text. Record byte count and command instead.
import {mkdirSync,createWriteStream,readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
let telemetryVersion='4.0.0';try{telemetryVersion=JSON.parse(readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../version.json'),'utf8')).version||telemetryVersion;}catch{}
export function traceProcess(exe,args,{binaryStdout=false,jobId=null}={}) {
 const dir=process.env.JMC_RENDER_LOG_DIR||path.join(process.env.LOCALAPPDATA||homedir(),'JMCStudioAtlas','logs','render');
 mkdirSync(dir,{recursive:true});
 const id=Date.now()+'-'+randomUUID(), file=path.join(dir,id+'.log');
 const stream=createWriteStream(file,{flags:'wx',mode:0o600});let bytes=0,closed=false,failed=null;
 stream.on('error',e=>{failed=e;process.stderr.write('ATLAS: no se pudo persistir diagnóstico '+file+': '+e.message+'\n');});
 stream.write(JSON.stringify({event:'start',at:new Date().toISOString(),version:process.env.JMC_DESKTOP_VERSION||telemetryVersion,commit:process.env.JMC_BUILD_COMMIT||'unverified',jobId,exe,args,binaryStdout})+'\n');
 const write=(channel,x)=>{if(channel==='stdout'&&binaryStdout){bytes+=x.length;return;}if(!closed)stream.write(JSON.stringify({channel,text:x.toString('utf8')})+'\n');};
 return {file,write,async finish(code,signal,error){if(closed)return;closed=true;await new Promise(resolve=>{if(failed){resolve();return;}stream.once('error',resolve);stream.end(JSON.stringify({event:'exit',at:new Date().toISOString(),code,signal,error:error||null,binaryStdoutBytes:bytes})+'\n',resolve);});if(failed)throw Error('No se pudo guardar el registro '+file);}};
}
