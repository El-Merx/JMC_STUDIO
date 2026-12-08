import { clearTakeMedia } from "./takeMedia";
import { planRehearsalCountIn } from "./rehearsalCountIn";
import { recordingStart } from "./editorMath";
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {audibleClock,sessionPlaybackPlan,remainingSeconds,formatElapsed,type RenderTiming} from './sessionPlayback';
import {clipRegions,splitClip,renderClipAudio,originalClipAudio,playbackClipTrack} from './clipEditing';
import {createInitialTracks,type TrackState} from '../types/studio';
import {encodeStereoFloat32Wav} from '../audio/vstGraphBridge';
import {decodeNativeVstiTake} from './signalCoreClient';
import {snapshotTrack} from './recovery';
class TestAudioBuffer {
 readonly numberOfChannels:number;readonly length:number;readonly sampleRate:number;readonly duration:number;private data:Float32Array[];
 constructor(o:{length:number;numberOfChannels:number;sampleRate:number}){this.length=o.length;this.sampleRate=o.sampleRate;this.numberOfChannels=o.numberOfChannels;this.duration=o.length/o.sampleRate;this.data=Array.from({length:o.numberOfChannels},()=>new Float32Array(o.length));}
 getChannelData(c:number){return this.data[c];}
}
function withAudio(run:(src:AudioBuffer)=>void){const old=globalThis.AudioBuffer;try{globalThis.AudioBuffer=TestAudioBuffer as unknown as typeof AudioBuffer;const b=new AudioBuffer({length:48000,numberOfChannels:2,sampleRate:48000});b.getChannelData(0).fill(.5);b.getChannelData(1).fill(-.5);run(b);}finally{globalThis.AudioBuffer=old;}}
test('two scissor cuts and removal silence exactly the selected middle segment without moving samples or losing original',()=>withAudio(b=>{let r=splitClip(clipRegions(1),0,.25);r=splitClip(r,1,.75);assert.equal(renderClipAudio(b,r),b);r=r.filter((_,i)=>i!==1);const cut=renderClipAudio(b,r);assert.equal(cut.length,b.length);for(let i=12000;i<36000;i++){assert.equal(cut.getChannelData(0)[i],0);assert.equal(cut.getChannelData(1)[i],0);}assert.equal(cut.getChannelData(0)[6000],.5);assert.equal(cut.getChannelData(1)[42000],-.5);assert.equal(originalClipAudio(cut),b);assert.equal(renderClipAudio(cut,undefined),b);assert.equal(b.getChannelData(0)[24000],.5);}));
test('prepared PCM session plan retains MIDI/stem mix, offset, clips and solo on the same timeline for preview and render',()=>withAudio(b=>{const a:TrackState={...createInitialTracks()[0],audioBuffer:b,videoUrl:'blob:a',durationSec:1};const m:TrackState={...a,id:9,audioOnly:true,name:'MIDI bajo',videoUrl:'blob:m',mix:{...a.mix,volume:94,stereoInput:true,solo:true,syncOffsetMs:50},startSec:.1,clipRegions:[{start:0,end:.5,fadeIn:0,fadeOut:0}]};const p=sessionPlaybackPlan([a,m],.2);const q=sessionPlaybackPlan([a,m].map(playbackClipTrack),.2);assert.equal(p[0].audible,false);assert.equal(p[1].audible,true);assert.equal(p[1].track.mix.volume,94);assert.equal(p[1].track.mix.stereoInput,true);assert(Math.abs(p[1].plan!.mediaTimeSec-.05)<1e-8);assert.deepEqual(p[1].plan,q[1].plan);assert.equal(p[1].buffer,q[1].buffer);assert.equal(p[1].buffer!.getChannelData(0)[36000],0);assert.equal(sessionPlaybackPlan([a,m],0,0)[0].buffer,null);}));
test('audible clock uses output timestamp only when plausible and falls back to measured output latency',()=>{assert(Math.abs(audibleClock(10,1000,{contextTime:9.85,performanceTime:950},.2)-9.9)<1e-8);assert.equal(audibleClock(10,5000,{contextTime:9.85,performanceTime:950},.2),9.8);assert.equal(audibleClock(10,1000,{contextTime:11,performanceTime:950},.2),9.8);assert.equal(audibleClock(.01,1000,undefined,.2),0);});
test('export ETA uses actual video frame throughput, not audio percent; WAV countdown and time formatting',()=>{const t:RenderTiming={phase:'audio',completed:5,total:10,phaseStartedMs:0,startedMs:0,audioDuration:10,isWav:false};assert.equal(remainingSeconds(t,5000),null);assert.equal(remainingSeconds({...t,isWav:true},5000),5);assert.equal(remainingSeconds({...t,phase:'video',completed:30,total:300,phaseStartedMs:10000},13000),27);assert.equal(remainingSeconds({...t,phase:'video',completed:2,total:300},1000),null);assert.equal(formatElapsed(3661),'01:01:01');});

import {moveClip,regionStart,regionEnd,clipSourceTime,clipExtent,trimClip} from './clipEditing';
import {visualPlan,exportRange} from './avRange';
test('moving a split segment preserves source samples and other clips; undo restores original',()=>withAudio(b=>{const input=b.getChannelData(0);input.fill(.2,0,12000);input.fill(.7,12000,24000);input.fill(.4,24000);const cut=splitClip(splitClip(clipRegions(1),0,.25),1,.5);const moved=moveClip(cut,1,1.1);assert.equal(moved.length,3);assert.deepEqual(moved.map(regionStart),[0,.5,1.1]);assert.equal(moveClip(cut,1,.1),cut);const restored=clipRegions(1,JSON.parse(JSON.stringify(moved)));assert.deepEqual(restored,moved);const out=renderClipAudio(b,restored);assert.equal(out.length,64800);assert.ok(Math.abs(out.getChannelData(0)[6000]-.2)<1e-6);assert.equal(out.getChannelData(0)[18000],0);assert.ok(Math.abs(out.getChannelData(0)[36000]-.4)<1e-6);assert.ok(Math.abs(out.getChannelData(0)[60000]-.7)<1e-6);assert.equal(renderClipAudio(out,cut),b);assert.equal(originalClipAudio(out),b);assert.ok(Math.abs(input[18000]-.7)<1e-6);const t={...createInitialTracks()[0],audioBuffer:b,videoUrl:'blob:a',durationSec:1,clipRegions:moved};assert.equal(clipSourceTime(t,.35),null);assert.ok(Math.abs(clipSourceTime(t,1.2)!-.35)<1e-8);assert.ok(Math.abs(visualPlan(1.2,t).mediaTimeSec-.35)<1e-8);assert.ok(Math.abs(clipExtent(t)-1.35)<1e-8);assert.ok(Math.abs(exportRange([t],1.35).duration-1.35)<1e-8);const plan=sessionPlaybackPlan([t],1.2)[0];assert.ok(plan.plan?.shouldPlay);assert.deepEqual(plan.buffer!.getChannelData(0),out.getChannelData(0));const next=splitClip(moved,2,.35);assert.ok(Math.abs(regionStart(next[3])-1.2)<1e-8);assert.ok(Math.abs(regionEnd(trimClip(moved,2,.3,.45,0,0)[2])-1.3)<1e-8); }));

test('A/V VSTi take saves PCM separately from video and reopens with stereo samples and timeline offsets', async () => {
  const old = globalThis.AudioBuffer;
  globalThis.AudioBuffer = TestAudioBuffer as unknown as typeof AudioBuffer;
  try {
    const sampleRate = 44100;
    const left = new Float32Array(sampleRate).fill(0.3);
    const right = new Float32Array(sampleRate).fill(-0.2);
    const wav = encodeStereoFloat32Wav(left, right, sampleRate);
    const take: TrackState = {
      ...createInitialTracks()[0],
      source: 'recorded',
      blob: new Blob(['video'], { type: 'video/webm' }),
      nativeVstiWav: new Blob([new Uint8Array(wav)], { type: 'audio/wav' }),
      audioBuffer: decodeNativeVstiTake(wav.buffer as ArrayBuffer),
      startSec: 2,
      trimStartSec: 0.025,
      durationSec: 1,
    };
    // IndexedDB uses the structured clone algorithm for project records.
    const saved = structuredClone(snapshotTrack(take, 0, [take], 1));
    assert.equal(saved.pcm, undefined, 'Do not duplicate the retained WAV as a PCM snapshot');
    assert.equal(await saved.blob?.text(), 'video');
    const restored = decodeNativeVstiTake(await saved.nativeVstiWav!.arrayBuffer());
    assert.equal(restored.sampleRate, sampleRate);
    assert.deepEqual(restored.getChannelData(0), left);
    assert.deepEqual(restored.getChannelData(1), right);
    const reopened = { ...take, ...saved, audioBuffer: restored };
    assert.equal(sessionPlaybackPlan([reopened], 2.2)[0].plan?.mediaTimeSec,
                 sessionPlaybackPlan([take], 2.2)[0].plan?.mediaTimeSec);
    assert.equal(visualPlan(2.2, reopened).mediaTimeSec, visualPlan(2.2, take).mediaTimeSec);
  } finally {
    globalThis.AudioBuffer = old;
  }
});

test('deleting a take clears media references and keeps its channel and other takes', () => withAudio(buffer => {
  const [camera, neighbour] = createInitialTracks();
  const track = {
    ...camera,
    blob: new Blob(['old-video']),
    nativeVstiWav: new Blob(['old-pcm']),
    pagedPcmSessionId: 'old-session',
    proxyVideoUrl: 'blob:proxy',
    videoUrl: 'blob:take',
    audioBuffer: buffer,
    durationSec: 1,
    mix: { ...camera.mix, volume: 73, pan: -0.3, solo: true },
    inputRoute: { deviceId: 'synthetic', leftChannel: 1, rightChannel: 1, mono: true },
  };
  const emptied = clearTakeMedia(track);
  assert.equal(emptied.mix, track.mix);
  assert.equal(emptied.inputRoute, track.inputRoute);
  assert.equal(emptied.id, track.id);
  assert.equal(emptied.nativeVstiWav, undefined);
  assert.equal(emptied.pagedPcmSessionId, null);
  assert.equal(emptied.proxyVideoUrl, null);
  assert.equal(emptied.blob, null);
  assert.equal(emptied.videoUrl, null);
  assert.equal(emptied.audioBuffer, null);
  assert.equal(track.audioBuffer, buffer);
  const guide = { ...neighbour, videoUrl: null, audioBuffer: buffer, audioOnly: true, durationSec: 1 };
  assert.equal(recordingStart([guide], 0.25, 1), 0.25);
}));

test('rehearsal count-in is optional and keeps variable grid timing', () => {
  const grid = Object.assign([0, 0.5, 1, 1.5, 2.1, 2.7, 3.3, 3.9], {
    meterBeats: Array.from({ length: 8 }, (_, index) => ({
      bar: index < 3 ? 1 : 2,
      beat: index < 3 ? index : (index - 3) % 4,
      numerator: index < 3 ? 3 : 4,
      denominator: 4,
      quarterBpm: index < 3 ? 120 : 100,
    })),
  });
  assert.deepEqual(planRehearsalCountIn('off', 2.1, 120, '4/4', grid), []);
  const ticks = planRehearsalCountIn('countdown_321', 2.1, 120, '4/4', grid);
  assert.deepEqual(ticks.map(tick => tick.beat), [3, 2, 1]);
  assert.deepEqual(ticks.map(tick => Number(tick.beforeStartSec.toFixed(2))), [1.6, 1.1, 0.6]);
  assert.equal(planRehearsalCountIn('1_bar', 1.5, 120, '4/4', grid).length, 3);
  const twoBars = planRehearsalCountIn('2_bars', 3.9, 120, '4/4', grid);
  assert.equal(twoBars.length, 7);
  assert.deepEqual(twoBars.map(tick => Number(tick.beforeStartSec.toFixed(2))), [3.9, 3.4, 2.9, 2.4, 1.8, 1.2, 0.6]);
});

import { createTimelinePcmReader } from './sessionPlayback';
import { renderMixOfflineAsync } from '../audio/offlineMixRenderer';

test('4.1.6: edited PCM export applies clip movement, gain, track start and sync offset exactly once', () => withAudio(b => {
  const track = { ...createInitialTracks()[0], audioBuffer:b, videoUrl:'blob:a', durationSec:1,
    startSec:0.2, mix:{...createInitialTracks()[0].mix,syncOffsetMs:50},
    clipRegions:[{start:0.25,end:0.5,timelineStart:0.6,gainDb:-6,fadeIn:0,fadeOut:0}] };
  const plan = sessionPlaybackPlan([track],0)[0];
  const reader = createTimelinePcmReader(plan.buffer!,0,track.startSec,50,48000);
  const l = new Float32Array(48000), r = new Float32Array(48000);
  reader(0,l.length,l,r);
  assert.equal(l[24000],0);
  assert.ok(Math.abs(l[45600] - .5 * Math.pow(10,-6/20)) < 1e-6);
  assert.ok(Math.abs(r[45600] + .5 * Math.pow(10,-6/20)) < 1e-6);
  assert.equal(b.getChannelData(0)[24000],.5);
}));

test('4.1.6: 44.1 kHz recorded PCM retains duration and pitch at 48 kHz output', () => {
  const b = new TestAudioBuffer({length:44100,numberOfChannels:2,sampleRate:44100}) as unknown as AudioBuffer;
  for(let i=0;i<b.length;i++) {
    b.getChannelData(0)[i]=Math.sin(2*Math.PI*440*i/44100)*.5;
    b.getChannelData(1)[i]=b.getChannelData(0)[i];
  }
  const read=createTimelinePcmReader(b,0,0,0,48000);
  const l=new Float32Array(48100),r=new Float32Array(l.length);
  read(0,l.length,l,r);
  let err=0;
  for(let i=100;i<47900;i++) err=Math.max(err,Math.abs(l[i]-.5*Math.sin(2*Math.PI*440*i/48000)));
  assert.ok(err<.001,'Resampler error '+err);
  assert.equal(l[48000],0);
  assert.equal(l[48099],0);
  const x=new Float32Array(512),y=new Float32Array(512);
  read(20000,512,x,y);
  assert.deepEqual(x,l.subarray(20000,20512));
});

test('4.1.6: output streaming waits for sink backpressure and does not retain a full master PCM', async () => {
  let expected=0, pending=false;
  const result=await renderMixOfflineAsync({
    sampleRate:48000,totalFrames:4096,blockSize:256,skipOutputBuffer:true,
    tracks:[{id:1,name:'voice',muted:false,solo:false,volume:1,pan:0,outputBusId:'master',
      auxSends:[],dspSlots:[],vstSlots:[],left:new Float32Array(4096).fill(.25),right:new Float32Array(4096).fill(.125)}],
    onOutputBlock:async(l,r,off)=>{
      assert.equal(pending,false); pending=true;
      assert.equal(off,expected);
      const before=l[0];
      await new Promise(resolve=>setTimeout(resolve,1));
      assert.equal(l[0],before); assert.ok(Math.abs(l[0])>.1);
      expected+=l.length; pending=false;
    }
  });
  assert.equal(expected,4096);
  assert.equal(result.left.length,0);
  assert.equal(result.right.length,0);
});

import {encodeAudioBufferToFloat32Wav,encodeAudioBufferToFloat32WavBlob} from '../audio/unifiedEngineClient';
test('4.1.6 chunked native staging is byte-identical for mono and stereo, including final partial chunk',async()=>{
 for(const channels of [1,2]){
  const buffer=new TestAudioBuffer({length:33001,numberOfChannels:channels,sampleRate:44100}) as unknown as AudioBuffer;
  for(let ch=0;ch<channels;ch++)for(let i=0;i<buffer.length;i++)buffer.getChannelData(ch)[i]=Math.sin(i*.019+ch)*.75;
  const expected=encodeAudioBufferToFloat32Wav(buffer),blob=await encodeAudioBufferToFloat32WavBlob(buffer);
  assert.equal(blob.type,'audio/wav');assert.equal(blob.size,expected.byteLength);
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()),new Uint8Array(expected));
 }
});

import {freezeEligible,freezeKey,freezeRenderTrack,matchesFreeze} from './smartFreeze';
test('4.1.6 freeze eligibility and neutral pre-fader render do not modify original source or settings',()=>withAudio(b=>{
 const t=createInitialTracks()[0];t.audioBuffer=b;t.startSec=.4;t.mix={...t.mix,volume:55,pan:.7,muted:true,solo:true,syncOffsetMs:80,busId:'group',
 vstInserts:[{instanceId:'fx',pluginUid:'fx#0',pluginName:'Reference',pluginPath:'reference.vst3',enabled:true,bypassed:false,latencySamples:64,parameters:{},dryWet:100}]};
 const c={room:'hall',bpm:120,timeSignature:'4/4',followReferenceTempo:false};
 assert.equal(freezeEligible(t),true);
 const render=freezeRenderTrack(t);
 assert.equal(render.audioBuffer,b);assert.equal(render.startSec,0);assert.equal(render.mix.syncOffsetMs,0);
 assert.equal(render.mix.volume,80);assert.equal(render.mix.pan,0);assert.equal(render.mix.muted,false);assert.equal(render.mix.busId,'master');
 assert.equal(t.mix.volume,55);assert.equal(t.startSec,.4);assert.equal(t.mix.muted,true);
 const f={source:b,key:freezeKey(t,c),states:'state',pcm:b};
 assert.ok(matchesFreeze({...t,mix:{...t.mix,volume:67,pan:-.5,muted:false}},c,f));
 assert.equal(matchesFreeze({...t,mix:{...t.mix,eqLow:2}},c,f),false);
 assert.equal(matchesFreeze(t,{...c,bpm:90},f),false);
 assert.equal(freezeEligible({...t,mix:{...t.mix,sidechainSourceTrackId:4}}),false);
 assert.equal(freezeEligible({...t,mix:{...t.mix,vstInserts:t.mix.vstInserts!.map(v=>({...v,dryWet:50}))}}),false);
}));

import {audioEditorTracks} from './sessionPlayback';
test('4.1.7 Audio view includes MIDI without PCM, without mutating the session',()=>withAudio(b=>{
 const [a,empty]=createInitialTracks();
 const midi={...a,id:8,name:'Drums',audioOnly:true,isInstrumentTrack:true,midiClip:{name:'Drums',ppq:480,notes:[],controls:[]}};
 const recorded={...a,audioBuffer:b};
 const all=[recorded,empty,midi];
 assert.deepEqual(audioEditorTracks(all).map(t=>t.id),[recorded.id,8]);
 assert.equal(sessionPlaybackPlan(all,0).length,3);assert.equal(all.length,3);
}));

import {prepareVstiRenderEvents} from '../audio/vstGraphBridge';
import {activeVstiSlot} from '../audio/offlineMixRenderer';
test('4.1.7 MIDI export honors output-channel, drum map and controller range seed without mutating clip',()=>{
 const clip={name:'Drums',ppq:480,notes:[{id:'a',startSec:1,durationSec:.2,pitch:35,velocity:100,channel:9}],controls:[{id:'c',type:'cc' as const,timeSec:.1,controller:7,value:80,channel:9}]};
 const before=JSON.stringify(clip);
 const result=prepareVstiRenderEvents({midiClip:clip,midiOutputChannel:1,midiDrumMap:'ezdrummer'},.5,2);
 assert.equal(result.notes.length,1);assert.equal(result.notes[0].channel,0);assert.equal(result.notes[0].pitch,36);assert.equal(result.notes[0].startSec,.5);
 assert.equal(result.controls[0].channel,0);assert.equal(result.controls[0].timeSec,0);assert.equal(JSON.stringify(clip),before);
 const original=prepareVstiRenderEvents({midiClip:clip,midiOutputChannel:0,midiDrumMap:'none'},0,2);
 assert.equal(original.notes[0].channel,9);assert.equal(original.notes[0].pitch,35);
});
test('4.1.7 disabled primary instrument does not hide active alternative',()=>{
 const slot={instanceId:'synth',pluginUid:'synth#0',pluginName:'Synth',pluginPath:'synth.vst3',isInstrument:true,enabled:true,bypassed:false,latencySamples:0,parameters:{}};
 assert.equal(activeVstiSlot({vstiInstrument:{...slot,enabled:false},vstSlots:[slot]}),slot);
 assert.equal(activeVstiSlot({vstiInstrument:{...slot,bypassed:true},vstSlots:[]}),null);
});
test('4.1.7 active MIDI synthesis must not silently return missing or incomplete PCM',async()=>{
 const slot={instanceId:'synth',pluginUid:'synth#0',pluginName:'Synth',pluginPath:'synth.vst3',isInstrument:true,enabled:true,bypassed:false,latencySamples:0,parameters:{}};
 const track={id:8,name:'MIDI',muted:false,solo:false,volume:1,pan:0,outputBusId:'master',auxSends:[],dspSlots:[],vstSlots:[],vstiInstrument:slot,midiClip:{name:'MIDI',ppq:480,notes:[{id:'n',startSec:0,durationSec:.01,pitch:60,velocity:100,channel:0}],controls:[]}};
 await assert.rejects(()=>renderMixOfflineAsync({sampleRate:48000,totalFrames:1024,tracks:[track],renderVstiTrack:async()=>null}),/No se generó PCM/);
 await assert.rejects(()=>renderMixOfflineAsync({sampleRate:48000,totalFrames:1024,tracks:[track],renderVstiTrack:async()=>({left:new Float32Array(1),right:new Float32Array(1)})}),/PCM VSTi incompleto/);
});

import {sessionChannels as masterSessionChannels} from './backingTracks';
test('4.1.7: session audio projection retains MIDI/VSTi and PCM-only guides outside video grid',()=>{
 const raw=createInitialTracks(),base=raw[0];
 const synth={...base,id:8,audioOnly:true,isInstrumentTrack:true,midiClip:{name:'Drums',ppq:480,notes:[],controls:[]},blob:null,videoUrl:null,audioBuffer:null};
 const pcm={...base,id:9,audioOnly:true,blob:null,videoUrl:null,audioBuffer:new TestAudioBuffer({length:512,numberOfChannels:1,sampleRate:48000}) as unknown as AudioBuffer};
 const tracks=masterSessionChannels([...raw,synth,pcm] as TrackState[],1);
 assert.deepEqual(tracks.map(t=>t.id),[0,8,9]);
});

import {readNativeMasterHeader,nativeMasterToPcm16} from './nativeMasterWav';
test('4.1.8 native master preserves WAV rate, channels and exact frame count; converts PCM16 in chunks',async()=>{
 const frames=40001,sr=44100,l=new Float32Array(frames),r=new Float32Array(frames);l.fill(.25);r.fill(-.5);
 const bytes=encodeStereoFloat32Wav(l,r,sr);
 const wav=new Blob([bytes.slice().buffer],{type:'audio/wav'});
 assert.deepEqual(await readNativeMasterHeader(wav,frames/sr),{sr,frames});
 const pcm=await nativeMasterToPcm16(wav,frames/sr);
 const v=new DataView(await pcm.arrayBuffer());
 assert.equal(v.getUint16(20,true),1);assert.equal(v.getUint16(22,true),2);assert.equal(v.getUint32(24,true),sr);
 assert.equal(v.getUint32(40,true),frames*4);assert.equal(pcm.size,44+frames*4);
 assert.equal(v.getInt16(44,true),8192);assert.equal(v.getInt16(46,true),-16384);
 await assert.rejects(readNativeMasterHeader(wav.slice(0,-4),frames/sr));
 const abort=new AbortController();abort.abort();await assert.rejects(nativeMasterToPcm16(wav,frames/sr,abort.signal));
});
