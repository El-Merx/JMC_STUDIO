import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bundledPluginDir, openPluginStream, renderThroughPlugin } from '../server/vst-host.mjs';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';
const multi=path.join(path.dirname(bundledPluginDir()),'qa-bundles','JMC_QA_MultiOut.vst3');
const fx=path.join(bundledPluginDir(),'JMC_Reference_ChannelFX.vst3');
const zero=new Float32Array(256);
const closeTo=(v,e,t=1e-5)=>assert.ok(Math.abs(v-e)<t,`${v} != ${e}`);

test('Native VST3 host activates explicit non-default auxiliary output and reports real active buses',async()=>{
  assert.ok(fs.existsSync(multi),'QA multi-output fixture was not built');
  const main=await openPluginStream({pluginPath:multi,block:256,outputBusMask:1});
  try{
    assert.equal(main.outputBusCount,2);assert.equal(main.activeOutputBusMask,1);
    const a=await main.process(zero,zero);closeTo(a.L[0],.1);closeTo(a.R[0],.2);
    assert.equal(main.setOutputBusMask(2),false);
    const b=await main.process(zero,zero);closeTo(b.L[0],.1);
  }finally{await main.close();}
  const aux=await openPluginStream({pluginPath:multi,block:256,outputBusMask:2});
  try{
    assert.equal(aux.activeOutputBusMask,3);
    const a=await aux.process(zero,zero);closeTo(a.L[0],.3);closeTo(a.R[0],.4);
    assert.equal(aux.setOutputBusMask(3),true);
    const sum=await aux.process(zero,zero);closeTo(sum.L[0],.4);closeTo(sum.R[0],.6);
    assert.equal(aux.setOutputBusMask(1),true);
    const mainAgain=await aux.process(zero,zero);closeTo(mainAgain.L[0],.1);closeTo(mainAgain.R[0],.2);
    await assert.rejects(aux.process(zero,new Float32Array(128)),/invalid_stream_block/);
  }finally{await aux.close();}
  await assert.rejects(openPluginStream({pluginPath:multi,outputBusMask:4}),/busNegotiation|invalid output bus/i);
});

test('Live plugin restores actual saved component state, and rejects corrupt state',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-f04-'));
  try{
    const inFile=path.join(dir,'in.wav'),outFile=path.join(dir,'out.wav'),state=path.join(dir,'fx.state');
    const n=2048,b=Buffer.alloc(44+n*8);
    b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
    b.writeUInt16LE(3,20);b.writeUInt16LE(2,22);b.writeUInt32LE(48000,24);b.writeUInt32LE(384000,28);
    b.writeUInt16LE(8,32);b.writeUInt16LE(32,34);b.write('data',36);b.writeUInt32LE(n*8,40);
    for(let i=0;i<n*2;i++)b.writeFloatLE(.2,44+i*4);
    fs.writeFileSync(inFile,b);
    const saved=await renderThroughPlugin({pluginPath:fx,inputWav:inFile,outputWav:outFile,stateOut:state,params:{0:-6.02}});
    assert.equal(saved.ok,true,JSON.stringify(saved));
    const a=await openPluginStream({pluginPath:fx,block:256,stateBase64:fs.readFileSync(state).toString('base64')});
    const normal=await openPluginStream({pluginPath:fx,block:256});
    try{
      const x=new Float32Array(256).fill(.2);
      let wa,wb;
      for(let i=0;i<8;i++){wa=await a.process(x,x);wb=await normal.process(x,x);}
      closeTo(wa.L[255]/wb.L[255],.5,.03);
      await assert.rejects(a.process(x,x,{params:{0:Infinity}}),/invalid_stream_events_or_params/);
    }finally{await a.close();await normal.close();}
    await assert.rejects(openPluginStream({pluginPath:fx,stateBase64:'%%%'}),/Invalid or oversized/);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('Live instrument instance identity, GUI parameter isolation, saved state and bus reconfiguration',async()=>{
  const engine=createSignalLiveEngine();
  const route={vstiPluginPath:multi,sampleRate:48000,blockSize:256,deviceId:'keyboard',monitorMode:'on',armed:true,params:{0:1}};
  try{
    await engine.configureMidiRoute({...route,trackId:10,instanceId:'instrument-A'});
    await engine.configureMidiRoute({...route,trackId:11,instanceId:'instrument-B'});
    assert.equal(engine.updatePluginInstanceParams('instrument-A',{0:.5}).updated,1);
    // A stale repeated project snapshot must not overwrite the actual editor change.
    await engine.configureMidiRoute({...route,trackId:10,instanceId:'instrument-A'});
    let a=await engine.renderMidiRouteBlock(10,256),b=await engine.renderMidiRouteBlock(11,256);
    closeTo(a.left[0],.05);closeTo(b.left[0],.1);
    await engine.configureMidiRoute({...route,trackId:10,instanceId:'instrument-A',outputBusMask:2});
    a=await engine.renderMidiRouteBlock(10,256);
    closeTo(a.left[0],.15);closeTo(a.right[0],.2);
    assert.equal(engine.updateTrackMix(11,{outputBusMask:2}).ok,false);
    await assert.rejects(engine.configureMidiRoute({...route,trackId:10,instanceId:'instrument-A',outputBusMask:4}),/busNegotiation|invalid output bus/i);
    a=await engine.renderMidiRouteBlock(10,256);closeTo(a.left[0],.15);
    await engine.configureMidiRoute({...route,trackId:10,instanceId:'instrument-C'});
    a=await engine.renderMidiRouteBlock(10,256);closeTo(a.left[0],.3);
    assert.equal(engine.updatePluginInstanceParams('instrument-A',{0:0}).updated,0);
    assert.equal(engine.updatePluginInstanceParams('instrument-C',{0:.25}).updated,1);
    a=await engine.renderMidiRouteBlock(10,256);closeTo(a.left[0],.075);
    b=await engine.renderMidiRouteBlock(11,256);closeTo(b.left[0],.1);
    console.log('F04: main/aux stereo routing, instance isolation, state continuity and rejection verified');
  }finally{await engine.shutdown();}
});
