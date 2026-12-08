import {test} from 'node:test';import assert from 'node:assert/strict';import {sourceFramePlan,decodeDimensions,floatMasterWav} from './nativeVideo';
import type {TrackState} from '../types/studio';
test('native source clock preserves project start, sync, trim and video advance',()=>{const t={startSec:1.2,durationSec:2,mix:{syncOffsetMs:50,videoAdvanceMs:10},trimStartSec:.25,audioBuffer:{}} as TrackState;const p=sourceFramePlan(t,0,30,150);assert.equal(p.first,38);assert.equal(p.end,98);assert.ok(Math.abs(p.offset-(38/30-1.25+.26))<1e-9);const q=sourceFramePlan(t,2,30,90);assert.equal(q.first,0);assert.ok(Math.abs(q.offset-1.01)<1e-9);});
test('native decode dimensions preserve aspect and do not enlarge source; zoom requests more pixels',()=>{const a=decodeDimensions(1920,1080,640,360,1,1,'cover'),b=decodeDimensions(1920,1080,640,360,2,1,'cover');assert.ok(Math.abs(a.width/a.height-16/9)<.01);assert.ok(b.width>a.width);assert.deepEqual(decodeDimensions(320,180,640,360,1,1,'cover'),{width:320,height:180});});
test('native float WAV keeps stereo PCM samples without normalizing or quantizing',async()=>{const a=new Float32Array([.25,1.125,-.5]),b=new Float32Array([-.125,.75,.5]);const wav=floatMasterWav({length:3,sampleRate:48000,numberOfChannels:2,getChannelData:(c:number)=>c?b:a} as AudioBuffer);const v=new DataView(await wav.arrayBuffer());assert.equal(v.getUint16(20,true),3);assert.equal(v.getUint32(24,true),48000);assert.equal(v.getUint16(34,true),32);assert.equal(v.getUint32(40,true),24);for(let i=0;i<3;i++){assert.equal(v.getFloat32(44+i*8,true),a[i]);assert.equal(v.getFloat32(48+i*8,true),b[i]);}});

import {sourceFramePlans} from './nativeVideo';
test('native render maps moved segments to ordered output frames and original source times',()=>{const t={id:0,startSec:0,durationSec:3,mix:{syncOffsetMs:0,videoAdvanceMs:0},trimStartSec:0,audioBuffer:{},clipRegions:[{start:1,end:2,timelineStart:0,fadeIn:0,fadeOut:0},{start:0,end:1,timelineStart:2,fadeIn:0,fadeOut:0}]} as TrackState;assert.deepEqual(sourceFramePlans(t,0,30,90),[{first:0,end:30,offset:1},{first:60,end:90,offset:0}]);assert.deepEqual(sourceFramePlans(t,2.5,30,15),[{first:0,end:15,offset:.5}]);});

import {velocityPlan} from './nativeVideo';
import {compositionTiles} from './exportComposition';
import {createInitialTracks,createDefaultExportVisual,type GridTemplate} from '../types/studio';
test('VELOCITY uses production geometry for all seven templates and orientations, including logo and interval',()=>{
 const visual={...createDefaultExportVisual(),showLogo:true,layout:'original' as const};
 for(const [w,h,aspect] of [[1920,1080,'16:9'],[1080,1920,'9:16']] as const)for(const n of [1,2,3,4,5,6,8] as GridTemplate[]){
  const tracks=createInitialTracks().slice(0,n).map(t=>({...t,videoUrl:'blob:fixture',durationSec:3}));
  const tiles=compositionTiles(tracks,n,aspect,w,h,visual),plan=velocityPlan(tiles,visual,w,h,1,30,30);
  assert.ok(plan,'Missing fast route: '+n+' '+aspect);assert.equal(plan.tiles.length,n);assert.equal(plan.logo,true);
  assert.deepEqual(plan.tiles.map(({x,y,width,height})=>({x,y,width,height})),tiles.map(({x,y,width,height})=>({x,y,width,height})));
 }
});
test('VELOCITY falls back for missing frames, edits, effects, labels and decorations',()=>{
 const visual=createDefaultExportVisual(),track={...createInitialTracks()[0],videoUrl:'blob:fixture',durationSec:2};
 const plan=(t:TrackState,v=visual,scope=0,count=30)=>velocityPlan(compositionTiles([t],1,'16:9',320,240,v),v,320,240,scope,30,count);
 assert.ok(plan(track));assert.equal(plan(track,visual,1.5,30),null);
 assert.equal(plan({...track,clipRegions:[{start:0,end:1,timelineStart:0,fadeIn:0,fadeOut:0}]}),null);
 assert.equal(plan({...track,visualFx:{brightness:120} as TrackState['visualFx']}),null);
 assert.equal(plan(track,{...visual,showTrackNames:true}),null);assert.equal(plan(track,{...visual,watermarkTitle:'title'}),null);
 assert.equal(plan(track,{...visual,frameStyle:'outline'}),null);assert.equal(plan({...track,videoUrl:null}),null);
});

import {MasterWavWriter} from './masterWavWriter';
test('4.1.6 chunked master WAV preserves PCM across chunk boundaries in both formats',async()=>{
 const length=33001,l=new Float32Array(length),r=new Float32Array(length);
 for(let i=0;i<length;i++){l[i]=Math.sin(i*.03)*1.1;r[i]=Math.cos(i*.05)*.8;}
 const float=new MasterWavWriter(48000,length,true),pcm=new MasterWavWriter(48000,length,false);
 for(let pos=0;pos<length;pos+=777){const a=l.subarray(pos,pos+777),b=r.subarray(pos,pos+777);float.write(a,b,pos);pcm.write(a,b,pos);}
 const expected=floatMasterWav({length,sampleRate:48000,numberOfChannels:2,getChannelData:(c:number)=>c?r:l} as AudioBuffer);
 assert.deepEqual(new Uint8Array(await float.finish().arrayBuffer()),new Uint8Array(await expected.arrayBuffer()));
 const v=new DataView(await pcm.finish().arrayBuffer());
 assert.equal(v.getUint32(40,true),length*4);
 for(const i of [0,777,16383,16384,32768,length-1]){
  const sample=Math.min(1,Math.max(-1,l[i]));
  assert.equal(v.getInt16(44+i*4,true),Math.round(sample*(sample<0?32768:32767)));
 }
 const bad=new MasterWavWriter(48000,4,true);
 assert.throws(()=>bad.write(l.subarray(0,1),r.subarray(0,1),1),/fuera de orden/);
 assert.throws(()=>bad.finish(),/incompleta/);
});
