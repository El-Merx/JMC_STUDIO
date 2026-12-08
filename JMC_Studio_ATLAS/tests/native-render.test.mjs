import test from 'node:test';import assert from 'node:assert/strict';import {spawnSync} from 'node:child_process';import {mkdtemp,rm,readFile,readdir} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';import http from 'node:http';import {nativeRenderApi,validateRender,validateSource,verifyOutput,ExactReader,chooseEncoder,encoderFailure,encoderOptions} from '../server/native-render.mjs';import {readFileSync} from 'node:fs';import {Readable} from 'node:stream';
const p={width:320,height:240,fps:30,count:60,videoRate:1500000,audioRate:192000,encoder:'cpu'};
test('native rejects invalid dimensions, engine, time and frame count',()=>{assert.throws(()=>validateRender({...p,width:321}));assert.throws(()=>validateRender({...p,encoder:'arbitrary'}));assert.throws(()=>validateSource({width:640,height:360,offset:Infinity,count:3},p));assert.throws(()=>validateRender({...p,count:108001}));assert.equal(validateRender({...p,width:3840,height:2160,count:108000}).width,3840);});
test('native reader reassembles short chunks exactly and rejects truncated data',async()=>{const r=new ExactReader(Readable.from([Buffer.from([1,2]),Buffer.from([3,4,5]),Buffer.from([6])]));assert.deepEqual([...await r.take(4)],[1,2,3,4]);assert.deepEqual([...await r.take(2)],[5,6]);await assert.rejects(r.take(1));});
test('native verifies actual frame count, dimensions, FPS and audio duration',()=>{const v={codec_type:'video',width:320,height:240,nb_frames:'60',avg_frame_rate:'30/1',duration:'2.0'},a={codec_type:'audio',duration:'2.0'};assert.equal(verifyOutput({streams:[v,a]},p).frames,60);assert.throws(()=>verifyOutput({streams:[{...v,nb_frames:'59'},a]},p));assert.throws(()=>verifyOutput({streams:[v,{...a,duration:'1.5'}]},p));});
if(process.platform==='win32'&&!process.env.JMC_FFMPEG){try{const c=JSON.parse(readFileSync(path.join(process.env.LOCALAPPDATA,'JMCStudioAtlas','ffmpeg-config.json'),'utf8').replace(/^\uFEFF/,''));process.env.JMC_FFMPEG=c.ffmpeg;process.env.JMC_FFPROBE=c.ffprobe;}catch{}}
const available=spawnSync(process.env.JMC_FFMPEG||'ffmpeg',['-version'],{stdio:'ignore'}).status===0;
test('FFmpeg integration: two sequential sources, exact CFR MP4, stereo audio, cancellation and cleanup',{skip:!available,timeout:120000},async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'atlas-render-test-')),api=nativeRenderApi(path.join(root,'jobs'));const server=http.createServer((req,res)=>api.handle(req,res,new URL(req.url,'http://localhost')).catch(e=>{res.writeHead(e.statusCode||500,{'Content-Type':'application/json'});res.end(JSON.stringify({message:e.message}));}));await new Promise(r=>server.listen(0,'127.0.0.1',r));const url=`http://127.0.0.1:${server.address().port}/api/native-render`;let job;
 const call=async(s='',method='GET',body)=>{const r=await fetch(url+s,{method,body});if(!r.ok)throw Error(await r.text());return r;};
 const run=(args)=>{const x=spawnSync(process.env.JMC_FFMPEG||'ffmpeg',['-hide_banner','-loglevel','error','-y',...args],{encoding:'utf8',timeout:30000});assert.equal(x.status,0,x.stderr);};
 try{const a=path.join(root,'test.webm'),b=path.join(root,'test.mp4'),wav=path.join(root,'master.wav');run(['-f','lavfi','-i','testsrc2=size=320x240:rate=25','-t','1.2','-c:v','libvpx','-threads','2',a]);run(['-f','lavfi','-i','testsrc2=size=320x240:rate=30','-t','2','-c:v','libx264','-threads','2',b]);run(['-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','2','-ac','2','-c:a','pcm_f32le',wav]);
  const big=process.env.JMC_NATIVE_BENCH==='1',cfg=big?{...p,width:1280,height:720,count:90,videoRate:7000000}:p,tw=cfg.width/2,th=cfg.height/2,sourceCount=big?4:2;
  if(big)run(['-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','3','-ac','2','-c:a','pcm_f32le',wav]);
  const status=await (await call('/status')).json();assert.equal(status.available,true);const start=performance.now();job=(await (await call('','POST',JSON.stringify(cfg))).json()).id;const base='/'+job;
  for(let k=0;k<sourceCount;k++)await call(`${base}/source/${k}?w=${tw}&h=${th}&count=${cfg.count}&offset=${k%2?.1:-.08}`,'PUT',await readFile(k%2?b:a));await call(`${base}/source/9?w=${tw}&h=${th}&count=2&offset=-.08&reuse=0`,'POST');await assert.rejects(call(`${base}/source/137?w=${tw}&h=${th}&count=2&offset=0&reuse=0`,'POST'));const alias=Buffer.from(await (await call(`${base}/frames/9?start=0&count=2`)).arrayBuffer());await call(base+'/audio','PUT',await readFile(wav));
  for(let i=0;i<cfg.count;i+=4){const n=Math.min(4,cfg.count-i);const inputs=await Promise.all(Array.from({length:sourceCount},(_,k)=>k).map(async k=>Buffer.from(await (await call(`${base}/frames/${k}?start=${i}&count=${n}`)).arrayBuffer())));assert.equal(inputs[0].length,n*tw*th*4);if(i===0)assert.deepEqual(inputs[0].subarray(0,alias.length),alias);const output=Buffer.alloc(n*cfg.width*cfg.height*4,0);for(let f=0;f<n;f++)for(let y=0;y<th;y++)for(let k=0;k<sourceCount;k++){const off=(f*tw*th+y*tw)*4;inputs[k].copy(output,(f*cfg.width*cfg.height+(y+Math.floor(k/2)*th)*cfg.width+(k%2)*tw)*4,off,off+tw*4);}await call(`${base}/video?start=${i}&count=${n}`,'POST',output);}
  const info=await (await call(base+'/finish','POST')).json();assert.equal(info.frames,cfg.count);assert.equal(info.encoder,'cpu');assert.ok((await (await call(base+'/download')).arrayBuffer()).byteLength>1000);console.log(`native synthetic ${cfg.width}x${cfg.height} / 30fps / ${cfg.count/30}s / ${sourceCount} sources:`,Math.round(performance.now()-start),'ms',info);await call(base,'DELETE');job=null;assert.equal(api.active(),false);
  job=(await (await call('','POST',JSON.stringify({...p,count:30}))).json()).id;await call('/'+job,'DELETE');job=null;assert.equal(api.active(),false);
 }finally{if(job)await call('/'+job,'DELETE').catch(()=>{});await api.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true});}
});

test('NVENC API mismatch is explicit and retains QSV fallback',async()=>{const error='Driver does not support the required nvenc API version. Required: 13.1 Found: 13.0\nThe minimum required Nvidia driver for nvenc is 610.00 or newer';assert.match(encoderFailure('nvenc',error),/13.1.*13.0.*610.00/);assert.deepEqual(encoderOptions('qsv'),['qsv','cpu']);const calls=[];const result=await chooseEncoder({ff:'primary'}, {...p,encoder:'nvenc'}, {cancelled:false},{compat:null,run:async (exe,args)=>{calls.push([exe,args[args.indexOf('-c:v')+1]]);if(args.includes('h264_nvenc'))throw Error(error);}});assert.equal(result.kind,'qsv');assert.equal(result.ff,'primary');assert.deepEqual(calls,[['primary','h264_nvenc'],['primary','h264_qsv']]);});
test('NVENC alternate requires successful encoding before selection',async()=>{const calls=[];const run=async (exe,args)=>{calls.push(exe);if(exe==='primary'&&args.includes('h264_nvenc'))throw Error('Required: 13.1 Found: 13.0');};const r=await chooseEncoder({ff:'primary'},{...p,encoder:'auto'},{cancelled:false},{compat:'compat',run});assert.equal(r.kind,'nvenc');assert.equal(r.ff,'compat');assert.equal(r.compatibility,true);assert.deepEqual(calls,['compat']);assert.deepEqual(r.attempts,[]);const fallback=await chooseEncoder({ff:'primary'},{...p,encoder:'auto'},{cancelled:false},{compat:'compat',run:async(exe,args)=>{if(args.includes('h264_nvenc'))throw Error('NVENC unavailable');}});assert.equal(fallback.kind,'qsv');assert.equal(fallback.ff,'primary');});
import {traceProcess} from '../server/render-telemetry.mjs';
test('persistent trace retains stdout, full stderr, command and real exit code',async()=>{const dir=await mkdtemp(path.join(tmpdir(),'atlas-trace-'));const old=process.env.JMC_RENDER_LOG_DIR;process.env.JMC_RENDER_LOG_DIR=dir;try{const t=traceProcess('fixture',['-x'],{jobId:'test'});const long='E'.repeat(20000);t.write('stderr',Buffer.from(long));t.write('stdout',Buffer.from('result'));await t.finish(42,null,'fixture failure');const entries=(await readFile(t.file,'utf8')).trim().split('\n').map(JSON.parse);assert.equal(entries[0].exe,'fixture');assert.deepEqual(entries[0].args,['-x']);assert.equal(entries[1].text,long);assert.equal(entries[2].text,'result');assert.equal(entries.at(-1).code,42);}finally{if(old===undefined)delete process.env.JMC_RENDER_LOG_DIR;else process.env.JMC_RENDER_LOG_DIR=old;await rm(dir,{recursive:true,force:true});}});

import {velocitySpec} from '../server/native-render.mjs';
test('VELOCITY resolves server-owned source IDs, ignoring client paths and offsets',()=>{
 const job={p,kind:'cpu',audio:'master.wav',sources:new Map([['0',{file:'server-owned.media',offset:.25,count:p.count,read:0}]])};
 const body={background:'#090a0c',radius:0,logo:false,tiles:[{id:0,x:0,y:0,width:320,height:240,fit:'cover',zoom:1,mirrored:false,file:'client-path',offset:999}]};
 const s=velocitySpec(job,body);assert.equal(s.tiles[0].file,'server-owned.media');assert.equal(s.tiles[0].offset,.25);
 assert.throws(()=>velocitySpec(job,{...body,tiles:[{...body.tiles[0],id:1}]}));assert.throws(()=>velocitySpec(job,{...body,tiles:[{...body.tiles[0],x:1}]}));
 assert.equal(velocitySpec({...job,kind:'amf'},body).encoder,'amf');assert.throws(()=>velocitySpec({...job,kind:'invalid'},body));assert.throws(()=>velocitySpec({...job,sources:new Map([['0',{file:'x',offset:0,count:1,read:0}]])},body));
});
test('VELOCITY API: direct CPU MP4, malformed request rejection, download and cleanup',{skip:!available,timeout:120000},async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'atlas-velocity-api-')),api=nativeRenderApi(path.join(root,'jobs'),{d3d11TestWarp:process.platform==='win32'});
 const server=http.createServer((req,res)=>api.handle(req,res,new URL(req.url,'http://localhost')).catch(e=>{res.writeHead(e.statusCode||500,{'Content-Type':'application/json'});res.end(JSON.stringify({message:e.message}));}));
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port+'/api/native-render';let id;
 const call=async(s='',method='GET',body)=>{const r=await fetch(url+s,{method,body});if(!r.ok)throw Error(await r.text());return r;};
 const run=args=>{const x=spawnSync(process.env.JMC_FFMPEG||'ffmpeg',['-v','error','-y',...args],{encoding:'utf8',timeout:30000});assert.equal(x.status,0,x.stderr);};
 try{
  const source=path.join(root,'source.mp4'),wav=path.join(root,'master.wav');
  run(['-f','lavfi','-i','testsrc2=size=320x240:rate=30','-t','3','-c:v','libx264','-threads','2',source]);
  run(['-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','1','-ac','2','-c:a','pcm_f32le',wav]);
  const config={...p,count:30};id=(await (await call('','POST',JSON.stringify(config))).json()).id;const base='/'+id;
  await call(base+'/source/0?w=320&h=240&count=30&offset=0.5','PUT',await readFile(source));await call(base+'/audio','PUT',await readFile(wav));
  const spec={background:'#090a0c',radius:6,logo:true,tiles:[{id:0,x:8,y:8,width:304,height:224,fit:'cover',zoom:1,mirrored:true}]};
  await assert.rejects(call(base+'/velocity','POST',JSON.stringify({...spec,tiles:[{...spec.tiles[0],id:9}]})));
  assert.equal((await (await call(base+'/velocity','POST',JSON.stringify(spec))).json()).state,'running');
  let state;for(let i=0;i<120;i++){state=await (await call(base+'/velocity')).json();if(state.state!=='running')break;await new Promise(r=>setTimeout(r,250));}
  assert.equal(state?.state,'done',JSON.stringify(state));assert.equal(state.result.route,'velocity');assert.equal(state.result.frames,30);
  assert.ok((await (await call(base+'/download')).arrayBuffer()).byteLength>1000);
  await assert.rejects(call(base+'/frames/0?start=0&count=1'));await call(base,'DELETE');id=null;assert.equal(api.active(),false);
  id=(await (await call('','POST',JSON.stringify(config))).json()).id;const gpu='/'+id;
  await call(gpu+'/source/0?w=320&h=240&count=30&offset=0.5','PUT',await readFile(source));await call(gpu+'/audio','PUT',await readFile(wav));
  await call(gpu+'/velocity','POST',JSON.stringify({...spec,logo:false,gpuCompose:true}));
  for(let i=0;i<120;i++){state=await (await call(gpu+'/velocity')).json();if(state.state!=='running')break;await new Promise(r=>setTimeout(r,250));}
  assert.equal(state?.state,'done',JSON.stringify(state));assert.equal(state.result.route,process.platform==='win32'?'d3d11':'velocity',JSON.stringify(state));assert.equal(state.result.frames,30);
  assert.ok((await (await call(gpu+'/download')).arrayBuffer()).byteLength>1000);await call(gpu,'DELETE');id=null;assert.equal(api.active(),false);
 }finally{if(id)await call('/'+id,'DELETE').catch(()=>{});await api.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true});}
});

test('4.1.6: preview proxy preserves original duration, removes audio and bounds decoded dimensions',{skip:!available,timeout:120000},async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'atlas-proxy-test-')),api=nativeRenderApi(path.join(root,'jobs'));
 const server=http.createServer((req,res)=>api.handle(req,res,new URL(req.url,'http://localhost')).catch(e=>{if(!res.headersSent)res.writeHead(e.statusCode||500,{'Content-Type':'application/json'});res.end(JSON.stringify({message:e.message}));}));
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{
  const source=path.join(root,'source.mp4'),output=path.join(root,'proxy.mp4');
  const made=spawnSync(process.env.JMC_FFMPEG||'ffmpeg',['-v','error','-y','-f','lavfi','-i','testsrc2=size=1280x720:rate=60','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','2','-c:v','libx264','-threads','2','-c:a','aac',source],{encoding:'utf8',timeout:30000});
  assert.equal(made.status,0,made.stderr);
  const original=await readFile(source);
  const url='http://127.0.0.1:'+server.address().port+'/api/native-render/proxy';
  const r=await fetch(url,{method:'POST',body:original});
  assert.equal(r.ok,true,r.ok?'':await r.text());
  const bytes=Buffer.from(await r.arrayBuffer());
  await import('node:fs/promises').then(fs=>fs.writeFile(output,bytes));
  const probe=spawnSync(process.env.JMC_FFPROBE||'ffprobe',['-v','error','-show_streams','-of','json',output],{encoding:'utf8',timeout:30000});
  assert.equal(probe.status,0,probe.stderr);
  const streams=JSON.parse(probe.stdout).streams;
  assert.equal(streams.length,1);assert.equal(streams[0].codec_type,'video');
  assert.ok(streams[0].width<=854&&streams[0].height<=480);
  assert.ok(Math.abs(Number(streams[0].duration)-2)<=.12);
  assert.deepEqual(await readFile(source),original);
  assert.equal(api.active(),false,'response EOF must follow release of proxy job');
  assert.deepEqual(await readdir(path.join(root,'jobs')),[],'temporary proxy directory must be removed');
  const invalid=await fetch(url,{method:'POST',body:Buffer.from('not a video')});
  assert.equal(invalid.ok,false);assert.notEqual(invalid.status,409,'invalid input must be rejected by decoding, not a busy slot');
  await invalid.arrayBuffer();
  assert.equal(api.active(),false);
  assert.deepEqual(await readdir(path.join(root,'jobs')),[],'failed decode must also clean up');
 }finally{await api.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true});}
});

test('4.1.6 D3D11 WARP: persistent tiles, mirror, background and truncated input',()=>{if(process.platform!=='win32')return;const exe=path.resolve('native/bin/jmc-video-compositor.exe');const args=['--warp','--compose','--canvas','10,4,2,112233,0','--tile','0,0,4,4,2,2,1,1,1','--tile','6,0,4,4,2,2,1,1,0'];const l=Buffer.from([255,0,0,255,0,0,255,255,255,0,0,255,0,0,255,255]),r=Buffer.from(Array.from({length:4},()=>[0,255,0,255]).flat());const input=Buffer.concat([l,r,l,r]);const result=spawnSync(exe,args,{input,timeout:30000,maxBuffer:1024*1024});assert.equal(result.status,0,String(result.stderr));assert.equal(result.stdout.length,320);assert.deepEqual([...result.stdout.subarray(0,4)],[0,0,255,255]);assert.deepEqual([...result.stdout.subarray(12,16)],[255,0,0,255]);assert.deepEqual([...result.stdout.subarray(16,20)],[17,34,51,255]);assert.deepEqual([...result.stdout.subarray(24,28)],[0,255,0,255]);assert.deepEqual(result.stdout.subarray(0,160),result.stdout.subarray(160));assert.notEqual(spawnSync(exe,args,{input:input.subarray(0,3),timeout:30000}).status,0);});
