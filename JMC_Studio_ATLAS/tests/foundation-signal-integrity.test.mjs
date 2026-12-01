import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';
import { openNativeSignalSession } from '../server/native-signal-session.mjs';
import { bundledPluginDir } from '../server/vst-host.mjs';

const profile = { sampleRate:48000, blockFrames:256, inputChannels:2, outputChannels:2 };
const frame = (sequence, l=.2, r=.4, frames=256) => {
  const samples = new Float32Array(frames*2);
  for(let i=0;i<frames;i++){samples[2*i]=l;samples[2*i+1]=r;}
  return { sequence, frames, channels:2, samples };
};
const closeTo = (actual, expected, tolerance=1e-5) => assert.ok(Math.abs(actual-expected)<tolerance, `${actual} != ${expected}`);

test('Hardware clock: processed mono is centered, gain is applied once, mute and dry input are independent', async () => {
  let opens=0, compatBlocks=0, dryBlocks=0;
  const engine=createSignalLiveEngine({openStream:async options=>{
    opens++;
    assert.equal(options.sampleRate,48000); assert.equal(options.block,256);
    return {process:async(l,r)=>({L:l.map(v=>v*.5),R:r.map(v=>v*.5)}),close:async()=>{}};
  }});
  const token=await engine.acquireNativeClock(profile);
  try {
    const unsub=engine.addOutputSink(()=>compatBlocks++);
    assert.equal(engine.startRealtimeOutput({sampleRate:96000,blockSize:512}).sampleRate,48000);
    await engine.startMonitorSession({trackId:1,pluginPath:'mock-fx',sampleRate:44100,blockSize:512,dryRecord:false,nativeInput:{left:0},monitorMode:'on',gain:1});
    engine.setMonitorGlobal({gain:.5});
    const source=frame(0);
    const result=await engine.renderNativeBlock(token,source,{onDryInput:raw=>{dryBlocks++;closeTo(raw.samples[0],.2);closeTo(raw.samples[1],.4);}});
    closeTo(result.samples[0],.05); closeTo(result.samples[1],.05);
    assert.equal(opens,1); assert.equal(compatBlocks,0); assert.equal(dryBlocks,1);
    await assert.rejects(engine.renderRealtimeMasterBlock(256),/Hardware clock/);
    await assert.rejects(engine.processMonitorBlock(1,new Float32Array(256),new Float32Array(256)),/Hardware clock/);
    engine.updateMonitorParams(1,{muted:true});
    const muted=await engine.renderNativeBlock(token,frame(1),{onDryInput:()=>dryBlocks++});
    assert.ok(muted.samples.every(v=>v===0)); assert.equal(dryBlocks,2);
    engine.updateMonitorParams(1,{muted:false,pan:1});
    const right=await engine.renderNativeBlock(token,frame(2));
    closeTo(right.samples[0],0); closeTo(right.samples[1],.05);
    await engine.stopMonitorSession(1);
    await engine.startMonitorSession({trackId:2,dryRecord:false,nativeInput:{left:0,right:1},monitorMode:'auto',armed:true});
    const stereo=await engine.renderNativeBlock(token,frame(3));
    closeTo(stereo.samples[0],.1); closeTo(stereo.samples[1],.2);
    engine.updateMonitorParams(2,{armed:false});
    assert.ok((await engine.renderNativeBlock(token,frame(4))).samples.every(v=>v===0));
    await assert.rejects(engine.renderNativeBlock(token,frame(4)),/Invalid native capture/);
    assert.equal(engine.getSignalTrace().clockSource,'native'); unsub();
  } finally { await engine.releaseNativeClock(token); await engine.shutdown(); }
});

test('Slow route misses deadline without freezing the healthy route or replaying late audio', async () => {
  let finish, requests=0;
  const engine=createSignalLiveEngine({openStream:async()=>({
    process:()=>{requests++;return new Promise(resolve=>{finish=resolve;});},close:async()=>{}
  })});
  const token=await engine.acquireNativeClock(profile);
  try {
    await engine.startMonitorSession({trackId:1,pluginPath:'slow',dryRecord:false,nativeInput:{left:0}});
    await engine.startMonitorSession({trackId:2,dryRecord:false,nativeInput:{left:1}});
    const a=await engine.renderNativeBlock(token,frame(0,.2,.1));
    closeTo(a.samples[0],.1); closeTo(a.samples[1],.1);
    const b=await engine.renderNativeBlock(token,frame(1,.2,.1));
    closeTo(b.samples[0],.1); assert.equal(requests,1);
    const late=new Float32Array(256).fill(.8);
    finish({L:late,R:late}); await new Promise(resolve=>setImmediate(resolve));
    await engine.stopMonitorSession(1);
    const c=await engine.renderNativeBlock(token,frame(2,.2,.1));
    closeTo(c.samples[0],.1); closeTo(c.samples[1],.1);
    const trace=engine.getSignalTrace();
    assert.ok(trace.nativeDeadlineMisses>=1); assert.ok(trace.nativeBusyRoutes>=1);
  } finally { if(finish)finish({L:new Float32Array(256),R:new Float32Array(256)}); await engine.releaseNativeClock(token); await engine.shutdown(); }
});

test('Real native host: reference VST3 gain affects native master, not dry input; VSTi plays with transport stopped', async () => {
  const fx=path.join(bundledPluginDir(),'JMC_Reference_ChannelFX.vst3');
  const synth=path.join(bundledPluginDir(),'JMC_Reference_PolySynth.vst3');
  assert.ok(fs.existsSync(fx)&&fs.existsSync(synth),'Reference bundles must be built');
  const engine=createSignalLiveEngine();
  // 1024-frame block in this deterministic reference-host functional test gives the subprocess
  // a realistic but generous deadline. Low-latency performance is a separate measured gate.
  const token=await engine.acquireNativeClock({...profile,blockFrames:1024});
  const rms=(samples)=>Math.sqrt(samples.reduce((a,v)=>a+v*v,0)/samples.length);
  let seq=0, rawRms=0;
  try {
    await engine.startMonitorSession({trackId:1,pluginPath:fx,params:{'0':0},dryRecord:false,nativeInput:{left:0}});
    const render=async()=>engine.renderNativeBlock(token,frame(seq++,.2,0,1024),{onDryInput:b=>{rawRms=b.samples[0];}});
    let unity=0, atten=0;
    for(let i=0;i<8;i++)unity=Math.max(unity,rms((await render()).samples));
    engine.updateMonitorParams(1,{params:{'0':-6.02}});
    for(let i=0;i<8;i++){const value=rms((await render()).samples);if(i>=3)atten=Math.max(atten,value);}
    assert.ok(unity>.12,`Reference FX silent: ${unity}`);closeTo(atten/unity,.5,.08);closeTo(rawRms,.2);
    engine.updateMonitorParams(1,{muted:true});
    await engine.configureMidiRoute({trackId:10,vstiPluginPath:synth,deviceId:'keyboard',armed:true,monitorMode:'auto'});
    assert.equal(engine.getSignalTrace().transportContext.playing,false);
    assert.deepEqual(engine.ingestMidiEvent({type:'noteOn',deviceId:'keyboard',channel:0,pitch:69,velocity:100}).matchedTracks,[10]);
    let peak=0;
    for(let i=0;i<12;i++){const b=await render();peak=Math.max(peak,...b.samples.map(Math.abs));}
    assert.ok(peak>.005,`Reference instrument silent while stopped: ${peak}`);
    engine.updateTrackMix(10,{muted:true});
    assert.ok((await render()).samples.every(v=>Math.abs(v)<1e-7));
    console.log('Reference native graph:',{unity,atten,ratio:atten/unity,peak,deadlineMisses:engine.getSignalTrace().nativeDeadlineMisses});
  } finally { await engine.releaseNativeClock(token);await engine.shutdown(); }
});

test('Batched native capture packets are processed serially within the render lead', async () => {
  const { EventEmitter } = await import('node:events');
  const events = new EventEmitter();
  let finish, released=false;
  const submitted=[], rendered=[];
  const done=new Promise(resolve=>{finish=resolve;});
  const worker={events,profile,ready:Promise.resolve(profile),done,
    submit:(sequence)=>{submitted.push(sequence);return true;},
    close:async()=>{finish({ok:true});return done;}
  };
  const engine={
    acquireNativeClock:async()=>Symbol('clock'),
    renderNativeBlock:async(_token,block)=>{rendered.push(block.sequence);return {sequence:block.sequence,samples:new Float32Array(512)};},
    releaseNativeClock:async()=>{released=true;}
  };
  const session=await openNativeSignalSession(engine,{openDevice:()=>worker,leadBlocks:4});
  events.emit('capture',frame(10));
  events.emit('capture',frame(11));
  events.emit('capture',frame(12));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(rendered,[10,11,12]);
  assert.deepEqual(submitted,[14,15,16]);
  assert.equal(session.stats().renderBusyDrops,0);
  assert.equal(session.stats().maxQueuedBlocks,3);
  // A burst longer than the lead cannot be rendered in time: keep only the usable tail.
  for(let seq=13;seq<=18;seq++)events.emit('capture',frame(seq));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(rendered,[10,11,12,15,16,17,18]);
  assert.equal(session.stats().renderBusyDrops,2);
  const result=await session.close();
  assert.equal(result.ok,true);assert.equal(released,true);
});
test('Native subprocess -> SIGNAL -> native stereo output with independent raw input tap', {timeout:20000},async()=>{
  const engine=createSignalLiveEngine();
  let dry=0;
  const session=await openNativeSignalSession(engine,{
    profile:{backend:'synthetic',sampleRate:48000,blockFrames:256,inputChannels:2},
    configure:async(e)=>{await e.startMonitorSession({trackId:1,dryRecord:false,nativeInput:{left:0},gain:.5});},
    onDryInput:block=>{if(block.samples.some(v=>Math.abs(v)>.001))dry++;}
  });
  try {await new Promise(resolve=>setTimeout(resolve,1300));}
  finally {
    const result=await session.close();await engine.shutdown();
    console.log('Integrated native graph counters:',result);
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.ok(dry>=40);assert.equal(result.graph.errors,0);
    assert.equal(result.graph.renderBusyDrops,0);
    assert.equal(result.captureDrops,0);
    assert.ok(result.renderedBlocks/result.callbackBlocks>=.95,JSON.stringify(result));
    assert.ok(result.audibleLeftBlocks>=40);
    assert.equal(result.audibleLeftBlocks,result.audibleRightBlocks);
  }
});
