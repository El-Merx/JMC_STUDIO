import test from 'node:test';
import assert from 'node:assert/strict';
import {createNativeTransport} from '../server/native-transport.mjs';
import {createSignalLiveEngine} from '../server/signal-live-engine.mjs';
import {openNativeSignalSession} from '../server/native-signal-session.mjs';
const profile={sampleRate:48000,blockFrames:256,inputChannels:2,outputChannels:2};
const pcm=(values)=>{const b=Buffer.alloc(values.length*4);values.forEach((v,i)=>b.writeFloatLE(v,i*4));return b.toString('base64');};
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-6,`${a} != ${b}`);
const source=(id,values,extra={})=>({trackId:id,sampleRate:48000,channels:1,pcmBase64:pcm(values),...extra});
const block=(seq,level=0)=>({sequence:seq,frames:256,channels:2,samples:new Float32Array(512).fill(level)});
test('Native transport follows absolute sample frames through callback gaps, seek and intra-block loop',()=>{
  const t=createNativeTransport(profile),left=new Float32Array(256),right=new Float32Array(256);
  const vals=Array.from({length:2048},(_,i)=>i/4096);
  const render=seq=>{left.fill(0);right.fill(0);t.render(seq,left,right,new Map(),false,false);};
  t.setTrack(source(1,vals,{startFrame:10}));t.start({frame:0,sequence:10});
  render(9);assert.equal(left[20],0);render(10);near(left[20],vals[10]);near(right[20],vals[10]);
  render(12);near(left[0],vals[502]);assert.equal(t.status().skippedBlocks,1);
  assert.equal(t.status().positionFrames,768);
  t.stop();t.configure({loopRange:{start:100,end:300}});
  t.start({frame:250});render(13);near(left[0],vals[240]);near(left[50],vals[90]);near(left[250],vals[90]);
  assert.equal(t.status().positionFrames,106);
  t.stop();render(14);assert.ok(left.every(v=>v===0));
  assert.throws(()=>t.setTrack(source(2,[.1],{sampleRate:44100})),/Invalid PCM/);
  assert.throws(()=>t.setTrack(source(2,[.1],{hasUnrenderedFx:true})),/Invalid PCM/);
  assert.throws(()=>t.configure({beatFrames:[{frame:12},{frame:12}]}),/strictly increasing/);
});
test('Native graph mixes backing, monitor and beat click exactly once; monitor mute leaves backing audible',async()=>{
  const e=createSignalLiveEngine();const token=await e.acquireNativeClock(profile);
  const cmd=body=>e.nativeTransportControl(body);
  try{
    await e.startMonitorSession({trackId:3,dryRecord:false,nativeInput:{left:0},gain:1});
    cmd({action:'track',track:source(1,Array(2048).fill(.125))});
    cmd({action:'start',frame:0});
    let out=await e.renderNativeBlock(token,block(0,.25));near(out.samples[20],.375);
    e.setMonitorGlobal({muted:true,gain:0});out=await e.renderNativeBlock(token,block(1,.25));near(out.samples[20],.125);
    e.setMasterMix({gain:.5});out=await e.renderNativeBlock(token,block(2,.25));near(out.samples[20],.0625);
    e.setMasterMix({gain:1});e.setBuses([{id:'group',gain:1,pan:0,muted:true,solo:true}]);
    assert.equal(e.updateTrackMix(1,{busId:'group'}).ok,true);
    out=await e.renderNativeBlock(token,block(3,.25));assert.ok(out.samples.every(v=>v===0));
    e.setBuses([]);cmd({action:'clear'});
    cmd({action:'configure',beatFrames:[{frame:32,accent:true},{frame:310,accent:false}],gain:.1});
    cmd({action:'start',frame:0});out=await e.renderNativeBlock(token,block(4));
    assert.ok(out.samples.subarray(0,64).every(v=>v===0));assert.ok(out.samples.subarray(66).some(v=>Math.abs(v)>.001));
    for(let i=0;i<256;i++)near(out.samples[i*2],out.samples[i*2+1]);
    e.setMasterMix({muted:true});out=await e.renderNativeBlock(token,block(5));assert.ok(out.samples.every(v=>v===0));
  }finally{await e.releaseNativeClock(token);await e.shutdown();}
});
test('Native subprocess carries backing and metronome over same duplex callback, 5 s regression', {timeout:20000}, async()=>{
  const e=createSignalLiveEngine();
  const session=await openNativeSignalSession(e,{profile:{backend:'synthetic',sampleRate:48000,blockFrames:256,inputChannels:2},configure:async engine=>{
    engine.nativeTransportControl({action:'track',track:source(1,Array(48000*6).fill(.05))});
    engine.nativeTransportControl({action:'configure',beatFrames:Array.from({length:12},(_,i)=>({frame:i*24000,accent:i%4===0})),gain:.05});
    engine.nativeTransportControl({action:'start',frame:0});
  }});
  try{await new Promise(resolve=>setTimeout(resolve,5000));}
  finally{
    const result=await session.close();await e.shutdown();
    console.log('F06 native transport counters',result);
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.ok(result.callbackBlocks>=800);
    assert.ok(result.renderedBlocks/result.callbackBlocks>=.95,JSON.stringify(result));
    assert.equal(result.captureDrops,0);assert.equal(result.graph.errors,0);
    assert.ok(result.audibleLeftBlocks>=750&&result.audibleRightBlocks>=750);
  }
});
