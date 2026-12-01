import test from 'node:test';
import assert from 'node:assert/strict';
import {midiLiveService as svc} from '../src/audio/midiLiveService.ts';
import {createInitialTracks,createDefaultMixSettings} from '../src/types/studio.ts';

test('Renderer ASIO validation mode switches routes, preserves negotiated format, selects mono input and restores compatibility',async t=>{
  const calls=[];
  let active=false,failOpen=false;
  const actual={backend:'asio:fixture',sampleRate:44100,blockFrames:512,inputChannels:18,outputChannels:2,inputLatencyFrames:512,outputLatencyFrames:512};
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    const body=opts?.body?JSON.parse(opts.body):{};
    calls.push({url,body});
    if(url==='/api/live/native-workspace'){
      if(body.action==='start'){
        if(failOpen)return {ok:false,status:409,json:async()=>({message:'Driver occupied'})};
        active=true;
      }else active=false;
      return {ok:true,json:async()=>({ok:true,enabled:true,state:active?'active':'closed',profile:active?actual:null})};
    }
    return {ok:true,json:async()=>({ok:true,hasVstiStream:true})};
  });
  const compat=svc.getSnapshot();
  const voice={...createInitialTracks()[0],mix:{...createDefaultMixSettings(),monitorMode:'on'},inputRoute:{deviceId:'saved',leftChannel:0,rightChannel:1,mono:false}};
  const piano={...createInitialTracks()[1],id:12,audioOnly:true,isInstrumentTrack:true,mix:{...createDefaultMixSettings(),monitorMode:'auto',vstiInstrument:{instanceId:'piano',pluginUid:'fixture#0',pluginPath:'piano.vst3',enabled:true,bypassed:false,parameters:{}}}};
  const wanted={backend:'asio',device:'fixture',sampleRate:48000,blockFrames:128};
  await svc.reconcileWorkspaceTracks([voice,piano],0,12,0);
  calls.length=0;
  const ready=await svc.openNativeMonitoring(wanted,7);
  assert.equal(ready.profile.sampleRate,44100);
  const startIndex=calls.findIndex(c=>c.url==='/api/live/native-workspace');
  assert.ok(startIndex>=4,'Old routes must be released before opening driver');
  await svc.reconcileWorkspaceTracks([voice,piano],0,12,0);
  const audio=calls.find(c=>c.url==='/api/live/monitor/start');
  assert.deepEqual(audio.body.nativeInput,{left:7});
  assert.equal(audio.body.sampleRate,44100);assert.equal(audio.body.blockSize,512);
  assert.equal(audio.body.dryRecord,false);assert.equal(audio.body.pluginPath,undefined);
  const midi=calls.findLast(c=>c.url==='/api/live/midi/route');
  assert.equal(midi.body.sampleRate,44100);assert.equal(midi.body.blockSize,512);assert.equal(midi.body.instanceId,'piano');
  assert.equal(await svc.ensureAudioOutput(),true);
  assert.equal(await svc.getInternalVstiCaptureStream(),null);
  assert.equal(svc.sendMonitorAudioBlock(0,new Float32Array(256),new Float32Array(256)),false);
  const count=calls.length;
  await svc.configureOutputProfile({sampleRate:96000,blockSize:64});
  assert.equal(calls.length,count);assert.equal(svc.getSnapshot().sampleRate,44100);
  await svc.closeNativeMonitoring();
  const restoredOutput=calls.findLast(c=>c.url==='/api/live/output');
  assert.ok(restoredOutput,'Compatibility output must be restarted after native close');
  assert.equal(restoredOutput.body.sampleRate,compat.sampleRate);
  assert.equal(restoredOutput.body.blockSize,compat.blockSize);
  assert.equal(svc.getSnapshot().sampleRate,compat.sampleRate);
  assert.equal(svc.getSnapshot().blockSize,compat.blockSize);
  assert.equal(svc.getSnapshot().audioOutputActive,false);
  await svc.reconcileWorkspaceTracks([voice,piano],0,12,0);
  assert.equal(calls.findLast(c=>c.url==='/api/live/midi/route').body.sampleRate,compat.sampleRate);
  failOpen=true;
  await assert.rejects(svc.openNativeMonitoring(wanted,0),/Driver occupied/);
  const afterFailure=calls.length;
  assert.equal(await svc.ensureAudioOutput(),false);
  await svc.reconcileWorkspaceTracks([voice,piano],0,12,0);
  assert.equal(calls.length,afterFailure,'Ambiguous failure cannot silently rebuild compatibility routes');
  await svc.closeNativeMonitoring();
  failOpen=false;
  await svc.openNativeMonitoring(wanted,0);
  svc.markNativeMonitoringLost('Driver disconnected');
  assert.equal(await svc.ensureAudioOutput(),false);
  assert.equal(svc.getSnapshot().audioOutputActive,false);
  assert.match(svc.getSnapshot().lastError,/disconnected/);
  await svc.closeNativeMonitoring();
});
