import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,appendFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createNativeTakeJournal} from '../server/native-take-journal.mjs';
import {signalCoreApi} from '../server/signal-core-api.mjs';

async function serverFor(api){
  const server=http.createServer((req,res)=>void api.handle(req,res,new URL(req.url,'http://localhost')));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  return {base,async post(p,b){const r=await fetch(base+p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});return {status:r.status,body:await r.json()};},
    async close(){await api.close();await new Promise(resolve=>server.close(resolve));}};
}
test('Final native WAV take survives server shutdown/restart; explicit deletion only', {timeout:20000},async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'atlas-journal-'));
  let server;
  try{
    server=await serverFor(signalCoreApi({recoveryRoot:root}));
    const started=await server.post('/api/signal/record/start',{backend:'synthetic',arm:[0,1],sampleRate:48000,block:256,format:'pcm24',realtime:true,durationSec:.25,projectPositionSec:12.5});
    assert.equal(started.status,201,JSON.stringify(started));
    const id=started.body.sessionId;
    await new Promise(resolve=>setTimeout(resolve,350));
    const stopped=await server.post('/api/signal/record/'+id+'/stop',{});
    assert.equal(stopped.status,200,JSON.stringify(stopped));
    const bytes=Buffer.from(await fetch(server.base+'/api/signal/record/'+id+'/channel/0').then(r=>r.arrayBuffer()));
    await server.close();server=null;
    server=await serverFor(signalCoreApi({recoveryRoot:root}));
    const catalog=await fetch(server.base+'/api/signal/recovery').then(r=>r.json());
    assert.equal(catalog.takes.length,1);
    const t=catalog.takes[0];assert.equal(t.id,id);assert.equal(t.state,'done');assert.equal(t.frames,12000);assert.equal(t.projectPositionSec,12.5);
    const recovered=await fetch(server.base+'/api/signal/recovery/'+id+'/channel/0');
    assert.equal(recovered.status,200);assert.deepEqual(Buffer.from(await recovered.arrayBuffer()),bytes);
    const invalid=await fetch(server.base+'/api/signal/recovery/'+id+'/channel/31');assert.equal(invalid.status,404);
    const deleted=await fetch(server.base+'/api/signal/recovery/'+id,{method:'DELETE'});assert.equal(deleted.status,200);
    assert.deepEqual((await fetch(server.base+'/api/signal/recovery').then(r=>r.json())).takes,[]);
  }finally{if(server)await server.close();await rm(root,{recursive:true,force:true});}
});
test('Unclean process exit retains only a synchronized multi-channel prefix, not an unconfirmed tail', {timeout:20000},async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'atlas-crash-journal-')),id='rec-123456789abc';
  let server,child;
  try{
    const journalUrl=new URL('../server/native-take-journal.mjs',import.meta.url).href;
    const recorderUrl=new URL('../server/native-dry-recorder.mjs',import.meta.url).href;
    const script=`
      import {once} from 'node:events';
      import {createNativeTakeJournal} from ${JSON.stringify(journalUrl)};
      import {createNativeDryRecorder} from ${JSON.stringify(recorderUrl)};
      const profile={backend:'synthetic',sampleRate:8000,blockFrames:256,inputChannels:2,outputChannels:2};
      const journal=createNativeTakeJournal(process.argv[1]);
      const take=await journal.begin({id:process.argv[2],arm:[0,1],backend:'synthetic',format:'pcm24',sampleRate:8000,attached:true,projectPositionSec:3});
      const recorder=createNativeDryRecorder(profile,{arm:[0,1],format:'pcm24',outDir:take.dir,onCheckpoint:async info=>{await take.checkpoint(info);process.exit(77);}});
      await once(recorder,'started');
      const samples=new Float32Array(512);
      for(let i=0;i<256;i++){samples[2*i]=.25;samples[2*i+1]=-.5;}
      for(let sequence=0;sequence<32;sequence++)recorder.push({sequence,frames:256,channels:2,samples});
      await recorder.done;
    `;
    child=spawn(process.execPath,['--input-type=module','-e',script,root,id],{stdio:['ignore','ignore','pipe']});
    let stderr='';child.stderr.on('data',b=>stderr+=b);
    const [code]=await once(child,'exit');assert.equal(code,77,stderr);
    const source=path.join(root,id,'take-ch0.wav');
    // Simulate an extra unacknowledged tail. Recovery must not alter the source.
    await appendFile(source,Buffer.alloc(300,17));const original=await readFile(source);
    assert.equal(original.readUInt32LE(40),0,'The recorder never finalized the WAV header');
    server=await serverFor(signalCoreApi({recoveryRoot:root}));
    const catalog=await fetch(server.base+'/api/signal/recovery').then(r=>r.json());
    const t=catalog.takes[0];assert.equal(t.state,'interrupted');assert.equal(t.recoverable,true);assert.equal(t.frames,8192);
    for(const ch of [0,1]){
      const r=await fetch(server.base+'/api/signal/recovery/'+id+'/channel/'+ch);assert.equal(r.status,200);
      const b=Buffer.from(await r.arrayBuffer());assert.equal(b.readUInt32LE(40),8192*3);assert.equal(b.length,44+8192*3);
      assert.equal(b.readIntLE(44,3),ch===0?2097152:-4194304);
    }
    assert.deepEqual(await readFile(source),original);
  }finally{if(child&&child.exitCode===null)child.kill();if(server)await server.close();await rm(root,{recursive:true,force:true});}
});
test('Missing or short channel never appears as a synchronized recovered take',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'atlas-missing-'));
  try{
    const journal=createNativeTakeJournal(root),id='rec-abcdef123456';
    const take=await journal.begin({id,arm:[0,1],sampleRate:48000,format:'float32',backend:'synthetic',attached:true});
    await take.checkpoint({frames:256,sampleRate:48000});
    const [result]=await journal.list();
    assert.equal(result.recoverable,false);assert.equal(result.frames,0);
  }finally{await rm(root,{recursive:true,force:true});}
});
