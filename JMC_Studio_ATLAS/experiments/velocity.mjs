/** Isolated P1 spike. NOT imported by the product or enabled in a release. */
import {spawn} from 'node:child_process';
import {writeFile, mkdir} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {deflateSync} from 'node:zlib';
import path from 'node:path';
import {once} from 'node:events';
import {verifyOutput} from '../server/native-render.mjs';
import {traceProcess} from '../server/render-telemetry.mjs';
const finite=(n,l,h)=>Number.isFinite(n)&&n>=l&&n<=h;
const integer=(n,l,h)=>Number.isInteger(n)&&finite(n,l,h);
const ensure=(v,m)=>{if(!v)throw Error(m);};
export function validateVelocity(s){
 ensure(s&&integer(s.width,240,2560)&&integer(s.height,240,2560)&&s.width%2===0&&s.height%2===0,'Invalid output dimensions');
 ensure([24,30,60].includes(s.fps)&&integer(s.count,1,s.fps*600)&&integer(s.videoRate,100000,80000000)&&integer(s.audioRate,64000,512000),'Invalid output timing/rates');
 ensure(['nvenc','qsv','cpu'].includes(s.encoder)&&/^#[0-9a-f]{6}$/i.test(s.background)&&finite(s.radius??0,0,40),'Invalid codec/background/radius');
 ensure(Array.isArray(s.tiles)&&[1,2,3,4,5,6,8].includes(s.tiles.length)&&typeof s.audio==='string'&&(!s.logo||typeof s.logo==='string'),'Missing sources');
 for(const [i,t] of s.tiles.entries()){
  ensure(typeof t.file==='string'&&integer(t.x,0,s.width-1)&&integer(t.y,0,s.height-1)&&integer(t.width,2,s.width)&&integer(t.height,2,s.height)&&t.x+t.width<=s.width&&t.y+t.height<=s.height,'Invalid tile');
  ensure(finite(t.offset,-3600,3600)&&finite(t.zoom,1,3)&&['cover','contain'].includes(t.fit)&&typeof t.mirrored==='boolean','Invalid tile transform');
  ensure(!s.tiles.slice(0,i).some(q=>q.x<t.x+t.width&&t.x<q.x+q.width&&q.y<t.y+t.height&&t.y<q.y+q.height),'Overlapping tiles');
 }
 return s;
}
// Static mask generated once; no transfer of video frames between processes.
const table=Array.from({length:256},(_,i)=>{let c=i;for(let j=0;j<8;j++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
function chunk(name,bytes){const n=Buffer.from(name),b=Buffer.concat([n,bytes]);let c=0xffffffff;for(const v of b)c=table[(c^v)&255]^(c>>>8);const l=Buffer.alloc(4),r=Buffer.alloc(4);l.writeUInt32BE(bytes.length);r.writeUInt32BE((c^0xffffffff)>>>0);return Buffer.concat([l,b,r]);}
export function roundedMask(s){validateVelocity(s);const {width:w,height:h}=s,raw=Buffer.alloc((w*4+1)*h),rgb=Buffer.from(s.background.slice(1),'hex');for(const t of s.tiles){const r=Math.min(s.radius??0,t.width/2,t.height/2);for(let yy=0;yy<t.height;yy++)for(let xx=0;xx<t.width;xx++){
  if(!r)continue;const cx=xx<r?r:xx>=t.width-r?t.width-r:null,cy=yy<r?r:yy>=t.height-r?t.height-r:null;if(cx===null||cy===null)continue;
  let outside=0;for(const sy of [.125,.375,.625,.875])for(const sx of [.125,.375,.625,.875])if((xx+sx-cx)**2+(yy+sy-cy)**2>r*r)outside++;
  if(outside){const k=(t.y+yy)*(w*4+1)+1+(t.x+xx)*4;raw[k]=rgb[0];raw[k+1]=rgb[1];raw[k+2]=rgb[2];raw[k+3]=Math.round(outside*255/16);}
 }}const ih=Buffer.alloc(13);ih.writeUInt32BE(w);ih.writeUInt32BE(h,4);ih[8]=8;ih[9]=6;return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ih),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);}
const num=n=>Number(n).toFixed(9);
const codecs={nvenc:'h264_nvenc',qsv:'h264_qsv',cpu:'libx264'};
function codecArgs(s){return ['-c:v',codecs[s.encoder],...(s.encoder==='nvenc'?['-preset','p4','-rc','vbr']:s.encoder==='qsv'?['-preset','veryfast']:['-preset','veryfast','-threads','4']),'-b:v',String(s.videoRate),'-maxrate',String(s.videoRate*2),'-bufsize',String(s.videoRate*2),'-g',String(s.fps*2),'-pix_fmt',s.encoder==='qsv'?'nv12':'yuv420p'];}
export function velocityArgs(s,out,mask){validateVelocity(s);const {width,height,fps,count,tiles}=s,duration=count/fps,bg='0x'+s.background.slice(1),args=['-hide_banner','-nostdin','-loglevel','error','-y','-filter_complex_threads','2'];const filters=[];
 for(const [i,t] of tiles.entries()){
  args.push('-threads','2','-protocol_whitelist','file,pipe','-format_whitelist','matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg,flv,ogg','-i',t.file);
  const tw=t.width,th=t.height,zoom=num(t.zoom),ratio=num(tw/th);let transform;
  if(t.fit==='cover')transform=`crop=w='max(1,trunc(min(iw,ih*${ratio})/${zoom}))':h='max(1,trunc(min(ih,iw/${ratio})/${zoom}))':x='(iw-ow)/2':y='(ih-oh)/2':exact=1,scale=${tw}:${th}:flags=bicubic`;
  else transform=`scale=w='max(1,round(iw*min(${tw}/iw,${th}/ih)*${zoom}))':h='max(1,round(ih*min(${tw}/iw,${th}/ih)*${zoom}))':flags=bicubic,crop=w='min(iw,${tw})':h='min(ih,${th})':x='(iw-ow)/2':y='(ih-oh)/2':exact=1,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=0x161b21`;
  filters.push(`[${i}:v:0]setpts=PTS-STARTPTS-(${num(t.offset)})/TB,fps=fps=${fps}:start_time=0:round=up,tpad=stop_mode=clone:stop=-1,trim=end_frame=${count},settb=expr=1/${fps},setpts=N,format=rgb24,${transform}${t.mirrored?',hflip':''},setsar=1,format=rgb24[v${i}]`);
 }
 let composed='grid';if(tiles.length===1){const t=tiles[0];filters.push(`[v0]pad=${width}:${height}:${t.x}:${t.y}:color=${bg}[grid]`);}else{filters.push(`${tiles.map((_,i)=>`[v${i}]`).join('')}xstack=inputs=${tiles.length}:layout=${tiles.map(t=>`${t.x}_${t.y}`).join('|')}:fill=${bg}:shortest=1[stack]`,`[stack]pad=${width}:${height}:0:0:color=${bg}[grid]`);}
 let index=tiles.length;
 args.push('-protocol_whitelist','file,pipe','-f','wav','-i',s.audio);filters.push(`[${index++}:a:0]apad,atrim=duration=${num(duration)},asetpts=PTS-STARTPTS[a]`);
 if(mask){args.push('-loop','1','-framerate',String(fps),'-i',mask);filters.push(`[${index++}:v:0]format=rgba[mask]`,`[${composed}][mask]overlay=0:0:format=rgb:shortest=1[rounded]`);composed='rounded';}
 if(s.logo){const z=Math.min(width,height)*.14,pad=12*Math.max(.65,Math.min(2.2,Math.min(width,height)/720));args.push('-loop','1','-framerate',String(fps),'-i',s.logo);filters.push(`[${index++}:v:0]scale=${Math.round(z)}:-1:flags=bicubic,format=rgba,colorchannelmixer=aa=0.95[logo]`,`[${composed}][logo]overlay=${Math.round(width-z-pad)}:${Math.round(pad)}:format=rgb:shortest=1[branded]`);composed='branded';}
 args.push('-filter_complex',filters.join(';'),'-map',`[${composed}]`,'-map','[a]','-r',String(fps),'-fps_mode','cfr',...codecArgs(s),'-c:a','aac','-b:a',String(s.audioRate),'-t',num(duration),'-movflags','+faststart',out);return args;
}
export async function runLogged(exe,args,{timeout=600000,jobId='velocity-spike'}={}){const tr=traceProcess(exe,args,{jobId});const c=spawn(exe,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});let stdout='',stderr='',error=null,timed=false;const timer=setTimeout(()=>{timed=true;c.kill('SIGKILL');},timeout);c.stdout.on('data',b=>{tr.write('stdout',b);stdout+=b;});c.stderr.on('data',b=>{tr.write('stderr',b);stderr=(stderr+b).slice(-4000);});c.on('error',e=>{error=e;});const [code,signal]=await once(c,'close').catch(async e=>{await tr.finish(null,null,e.message);throw e;}).finally(()=>clearTimeout(timer));await tr.finish(code,signal,error?.message||(timed?'timeout':null));if(code!==0||timed||error)throw Error(`${exe} exit ${code}: ${stderr} | ${tr.file}`);return stdout;}
export async function renderVelocity(s,{ff='ffmpeg',fp='ffprobe',out,workDir}){validateVelocity(s);await mkdir(workDir,{recursive:true});const mask=s.radius?path.join(workDir,'mask.png'):null;if(mask)await writeFile(mask,roundedMask(s));const start=performance.now();await runLogged(ff,velocityArgs(s,out,mask));const seconds=(performance.now()-start)/1000;const raw=await runLogged(fp,['-v','error','-show_entries','stream=codec_type,width,height,avg_frame_rate,nb_frames,duration,bit_rate:format=duration','-of','json',out]);return {...verifyOutput(JSON.parse(raw),s),encoder:s.encoder,wallSeconds:seconds,processFps:s.count/seconds};}
