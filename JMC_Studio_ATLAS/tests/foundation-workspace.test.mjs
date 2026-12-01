import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createAudioDeviceOwner } from '../server/audio-device-owner.mjs';
import { createNativeDryRecorder } from '../server/native-dry-recorder.mjs';
import { createNativeWorkspace } from '../server/native-workspace.mjs';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';
import { signalCoreApi } from '../server/signal-core-api.mjs';
import { signalLiveApi } from '../server/signal-live-api.mjs';
const profile={backend:'synthetic',sampleRate:48000,blockFrames:256,inputChannels:2,outputChannels:2,requestedSampleRate:48000,requestedBlockFrames:256};
const block=(sequence,frames=256)=>{
  const samples=new Float32Array(frames*2);
  for(let i=0;i<frames;i++){samples[i*2]=.25;samples[i*2+1]=-.5;}
  return {sequence,frames,channels:2,samples};
};
test('Native owner excludes competing capture and stale releases cannot clear a new lease',()=>{
  const owner=createAudioDeviceOwner(),a=owner.acquire('capture','a');
  assert.throws(()=>owner.acquire('native-workspace','b'),{statusCode:409});
  a.release();const b=owner.acquire('native-workspace','b');
  a.release();assert.equal(owner.status().id,'b');b.release();assert.equal(owner.status(),null);
});
test('Raw multi-channel recorder writes independent mono WAV, exact frame counts, and reports gaps without inventing samples',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'atlas-f05-'));
  try{
    const recorder=createNativeDryRecorder(profile,{arm:[0,1],outDir:dir,format:'pcm24',durationSec:257/48000});
    await once(recorder,'started');
    recorder.push(block(10));recorder.push(block(11));
    const result=await recorder.done;assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(result.writtenFrames,257);
    for(const f of result.files){
      const wav=await readFile(f.path);
      assert.equal(wav.readUInt16LE(22),1);assert.equal(wav.readUInt32LE(24),48000);
      assert.equal(wav.readUInt32LE(40),771);assert.equal(wav.length,816);
      assert.equal(wav.readUInt32LE(4),wav.length-8);
      assert.equal(wav.readIntLE(44,3),f.channel===0?2097152:-4194304);
    }
    const broken=createNativeDryRecorder(profile,{arm:[0],outDir:dir,prefix:'gap'});
    await once(broken,'started');broken.push(block(20));broken.push(block(22));
    const failed=await broken.done;
    assert.equal(failed.ok,false);assert.equal(failed.interrupted,true);
    assert.match(failed.error,/sequence gap/);assert.equal(failed.writtenFrames,256);
    const short=await readFile(failed.files[0].path);assert.equal(short.readUInt32LE(40),1024);
    const cancelled=createNativeDryRecorder(profile,{arm:[0,1],outDir:dir,prefix:'cancel'});
    const empty=await cancelled.stop();assert.equal(empty.ok,false);assert.equal(empty.writtenFrames,0);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('Native workspace HTTP lifecycle: one hardware clock survives recording and playback monitor mute', {timeout:25000},async()=>{
  const owner=createAudioDeviceOwner(),engine=createSignalLiveEngine();
  const workspace=createNativeWorkspace(engine,owner,{allowSynthetic:true});
  let legacyStarts=0;
  const core=signalCoreApi({owner,workspace,record:()=>{legacyStarts++;throw Error('Unexpected second driver');}});
  const live=signalLiveApi({engine,workspace,enableNativeWorkspace:true});
  const server=http.createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost');
    void (url.pathname.startsWith('/api/signal/')?core:live).handle(req,res,url);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const post=async(p,body)=>{const r=await fetch(base+p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {status:r.status,body:await r.json()};};
  const sessionPath='/api/live/native-workspace',recordPath='/api/signal/record/';
  try{
    const captureOwner=owner.acquire('capture','legacy');
    const conflict=await post(sessionPath,{action:'start',profile:{backend:'synthetic',sampleRate:48000,blockFrames:256,inputChannels:2}});
    assert.equal(conflict.status,409);captureOwner.release();
    const start=await post(sessionPath,{action:'start',profile:{backend:'synthetic',sampleRate:48000,blockFrames:256,inputChannels:2}});
    assert.equal(start.status,200,JSON.stringify(start));assert.equal(start.body.state,'active');
    const ownerId=owner.status().id;
    assert.equal((await post('/api/live/monitor/start',{trackId:1,nativeInput:{left:0},dryRecord:false,monitorMode:'on'})).status,200);
    const mismatch=await post(recordPath+'start',{backend:'synthetic',arm:[0],sampleRate:44100,block:256});
    assert.equal(mismatch.status,409);assert.equal(legacyStarts,0);
    const rec=await post(recordPath+'start',{backend:'synthetic',arm:[0,1],sampleRate:48000,block:256,format:'float32'});
    assert.equal(rec.status,201,JSON.stringify(rec));assert.equal(rec.body.attachedToWorkspace,true);
    assert.equal((await post(sessionPath,{action:'stop'})).status,409);
    await post('/api/live/monitor/global',{muted:true});
    await new Promise(resolve=>setTimeout(resolve,300));
    const ended=await post(recordPath+rec.body.sessionId+'/stop',{});
    assert.equal(ended.status,200,JSON.stringify(ended));assert.ok(ended.body.result.writtenFrames>1000);
    assert.equal(ended.body.result.files.length,2);
    assert.equal(ended.body.result.overrunFrames,0);assert.equal(owner.status().id,ownerId);
    assert.equal(workspace.status().state,'active');assert.equal(engine.getSignalTrace().clockSource,'native');
    const wav=await fetch(base+recordPath+rec.body.sessionId+'/channel/0').then(r=>r.arrayBuffer());
    const raw=Buffer.from(wav);assert.equal(raw.readUInt16LE(22),1);
    assert.ok(ended.body.result.files.every(f=>f.peak>.01),'Mute must not affect dry input');
    assert.equal(legacyStarts,0);
    const closed=await post(sessionPath,{action:'stop'});assert.equal(closed.status,200,JSON.stringify(closed));
    assert.equal(owner.status(),null);assert.equal(engine.getSignalTrace().clockSource,'compatibility');
  }finally{await core.close();await live.shutdown();await new Promise(resolve=>server.close(resolve));}
});
