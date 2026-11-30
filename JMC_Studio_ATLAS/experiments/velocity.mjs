/** P1 experiment harness using the shared graph. */
import {spawn} from 'node:child_process';
import {writeFile, mkdir} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import path from 'node:path';
import {once} from 'node:events';
import {verifyOutput} from '../server/native-render.mjs';
import {traceProcess} from '../server/render-telemetry.mjs';
import {validateVelocity,roundedMask,velocityArgs} from '../server/velocity-graph.mjs';
export {validateVelocity,roundedMask,velocityArgs} from '../server/velocity-graph.mjs';
export async function runLogged(exe,args,{timeout=600000,jobId='velocity-spike'}={}){const tr=traceProcess(exe,args,{jobId});const c=spawn(exe,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});let stdout='',stderr='',error=null,timed=false;const timer=setTimeout(()=>{timed=true;c.kill('SIGKILL');},timeout);c.stdout.on('data',b=>{tr.write('stdout',b);stdout+=b;});c.stderr.on('data',b=>{tr.write('stderr',b);stderr=(stderr+b).slice(-4000);});c.on('error',e=>{error=e;});const [code,signal]=await once(c,'close').catch(async e=>{await tr.finish(null,null,e.message);throw e;}).finally(()=>clearTimeout(timer));await tr.finish(code,signal,error?.message||(timed?'timeout':null));if(code!==0||timed||error)throw Error(`${exe} exit ${code}: ${stderr} | ${tr.file}`);return stdout;}
export async function renderVelocity(s,{ff='ffmpeg',fp='ffprobe',out,workDir}){validateVelocity(s);await mkdir(workDir,{recursive:true});const mask=s.radius?path.join(workDir,'mask.png'):null;if(mask)await writeFile(mask,roundedMask(s));const start=performance.now();await runLogged(ff,velocityArgs(s,out,mask));const seconds=(performance.now()-start)/1000;const raw=await runLogged(fp,['-v','error','-show_entries','stream=codec_type,width,height,avg_frame_rate,nb_frames,duration,bit_rate:format=duration','-of','json',out]);return {...verifyOutput(JSON.parse(raw),s),encoder:s.encoder,wallSeconds:seconds,processFps:s.count/seconds};}
