import test from 'node:test';import assert from 'node:assert/strict';
import {cachedWavePath,wavePath,recordingAnchor,mapSequential,uiInterval} from './atlas';
test('late camera never shifts audible count-in anchor',()=>{assert.equal(recordingAnchor(10,9.91),10);assert.equal(recordingAnchor(10,9.96),10);assert.equal(recordingAnchor(10,9.99),null);assert.equal(recordingAnchor(10,10.1),null);assert.equal(recordingAnchor(NaN,0),null);});
test('cached SVG path exact and invalidates amplitude and offset',()=>{const p=Float32Array.of(.1,.5,1);for(const a of [1,2,4])for(const s of [0,-5,5]){assert.equal(cachedWavePath(p,a,s),wavePath(p,a,s));assert.equal(cachedWavePath(p,a,s),wavePath(p,a,s));}assert.equal(cachedWavePath(null,1,0),'');});
test('project decode sequential with order and no overlapping decodes',async()=>{let active=0,max=0;const result=await mapSequential([3,2,1],async n=>{max=Math.max(max,++active);await new Promise(r=>setTimeout(r,1));active--;return n*2;});assert.deepEqual(result,[6,4,2]);assert.equal(max,1);});
test('project decode stops on failure',async()=>{let seen:number[]=[];await assert.rejects(mapSequential([1,2,3],async n=>{seen.push(n);if(n===2)throw Error('decode');return n;}));assert.deepEqual(seen,[1,2]);});
test('visual frequency does not depend on audio settings',()=>{const g=globalThis as any;const before=g.JMCOrigin;try{for(const [hz,ms] of [[15,64],[30,33],[60,15],[999,33]]){g.JMCOrigin={getProfile:()=>({hz})};assert.equal(uiInterval(),ms);}}finally{g.JMCOrigin=before;}});
import {listSavedProjects,summarizeProject} from './projectStorage';
test('project summary excludes all binary data and counts only recorded camera takes',()=>{const record:any={id:'a',name:'A',updatedAt:1,template:2,aspectRatio:'16:9',metronome:{bpm:120},tracks:[{blob:new Blob(['video']),pcm:{},audioOnly:false},{blob:new Blob(['audio']),audioOnly:true}]};const row=summarizeProject(record);assert.deepEqual(row,{id:'a',name:'A',updatedAt:1,template:2,aspectRatio:'16:9',bpm:120,recordedCount:1});assert.equal('tracks' in row,false);});
test('listing reads only projects_meta, never project media',async()=>{const g=globalThis as any,old=g.indexedDB;const records=[{id:'a',updatedAt:1,recordedCount:1},{id:'b',updatedAt:2,recordedCount:0}];let closed=0;const req:any={result:records};const tx:any={objectStore:(name:string)=>{assert.equal(name,'projects_meta');return {getAll:()=>{queueMicrotask(()=>{req.onsuccess();tx.oncomplete();});return req;}}}};g.indexedDB={open:(_name:string,version:number)=>{assert.equal(version,2);const open:any={result:{transaction:(name:string)=>{assert.equal(name,'projects_meta');return tx;},close:()=>closed++}};queueMicrotask(()=>open.onsuccess());return open;}};try{const rows=await listSavedProjects();assert.deepEqual(rows.map(x=>x.id),['b','a']);assert.equal(rows[1].recordedCount,1);assert.equal(closed,1);}finally{g.indexedDB=old;}});

import {warmRecorder} from './recorderPreflight';
function mockRecorder(mode:'ok'|'timeout'|'error'):{rec:any;stops:()=>number}{let n=0;const rec:any={state:'inactive',start(){rec.state='recording';if(mode==='ok')queueMicrotask(()=>rec.onstart?.());if(mode==='error')queueMicrotask(()=>rec.onerror?.());},stop(){n++;rec.state='inactive';queueMicrotask(()=>rec.onstop?.());}};return {rec,stops:()=>n};}
test('warmup confirms start and stop without retaining data',async()=>{const {rec,stops}=mockRecorder('ok');await warmRecorder(rec,100);assert.equal(stops(),1);assert.equal(rec.ondataavailable,null);assert.equal(rec.state,'inactive');});
test('warmup timeout stops encoder and rejects before count-in',async()=>{const {rec,stops}=mockRecorder('timeout');await assert.rejects(warmRecorder(rec,5),/preparación/);assert.equal(stops(),1);assert.equal(rec.state,'inactive');});
test('warmup error cleans up',async()=>{const {rec,stops}=mockRecorder('error');await assert.rejects(warmRecorder(rec,100),/codificador/);assert.equal(stops(),1);});
import {assertProjectSchema,PROJECT_SCHEMA_VERSION} from './projectStorage';
test('legacy unversioned and current schema readable, future schema rejected',()=>{assert.equal(PROJECT_SCHEMA_VERSION,1);assert.doesNotThrow(()=>assertProjectSchema({}));assert.doesNotThrow(()=>assertProjectSchema({schemaVersion:1}));assert.throws(()=>assertProjectSchema({schemaVersion:2}),/incompatible/);assert.throws(()=>assertProjectSchema({schemaVersion:0}));});

import {AudioPriorityGovernor,deadlineLoad} from './audioPriorityGovernor';
test('4.1.6 audio priority: callback pressure throttles UI only; hysteresis, stale telemetry and new driver reset',()=>{
 const g=new AudioPriorityGovernor();
 const t={sampleRate:48000,blockSize:480,callbacksProcessed:0,xruns:20,lastBlockMs:8,p99BlockMs:8};
 assert.equal(deadlineLoad(t),.8);
 const sample=(now:number,patch:Partial<typeof t>={})=>{Object.assign(t,patch);t.callbacksProcessed++;g.update('driver-a',true,t,now);};
 sample(0);sample(100);
 assert.equal(g.uiInterval(33,100),33);
 // Duplicate telemetry must not count as another callback.
 g.update('driver-a',true,t,150);assert.equal(g.uiInterval(33,150),33);
 sample(200);assert.equal(g.uiInterval(33,200),100);
 assert.equal(g.uiInterval(150,200),150);
 assert.equal(g.uiInterval(33,1801),33,'stale status cannot throttle indefinitely');
 for(let ms=300;ms<5300;ms+=100)sample(ms,{lastBlockMs:4,p99BlockMs:5});
 assert.equal(g.uiInterval(33,5200),100);
 sample(5300);assert.equal(g.uiInterval(33,5300),33);
 sample(5400,{xruns:21});assert.equal(g.uiInterval(33,5400),100);
 g.update('driver-b',true,{...t,callbacksProcessed:1,xruns:0},5500);
 assert.equal(g.uiInterval(33,5500),33,'old xruns do not transfer across driver owners');
 g.update('driver-b',false,null,5600);assert.equal(g.uiInterval(33,5600),33);
 assert.equal(deadlineLoad({sampleRate:0}),null);
});

import {SessionCommandBarrier,retireProjectTracks} from './sessionTransition';
test('4.1.7 drains old writes before reusing native track IDs',async()=>{
 const b=new SessionCommandBarrier(),events:string[]=[];let finish!:()=>void;
 b.track(new Promise<void>(resolve=>{finish=()=>{events.push('old write');resolve();};}));
 assert.equal(b.begin(),true);assert.equal(b.begin(),false);
 const native=new Set([0,8,99]);
 const work=(async()=>{await b.drain();await retireProjectTracks([0,8,9],{
 stopTransport:async()=>{events.push('stop');},readNativeTrackIds:async()=>[...native],
 retireRoute:async id=>{events.push('route '+id);},retireInstances:async()=>{events.push('instances');},
 removeNativeTrack:async id=>{native.delete(id);events.push('native '+id);},releaseMedia:async()=>{events.push('media');}
 });b.end();})();
 await Promise.resolve();assert.deepEqual(events,[]);finish();await work;
 assert.deepEqual(events,['old write','stop','route 0','route 8','route 9','route 99','instances','native 0','native 8','native 99','media']);
 assert.equal(b.transitioning,false);
});
test('4.1.7 refuses to release media while native tracks remain',async()=>{
 let released=false;
 await assert.rejects(retireProjectTracks([8],{stopTransport:async()=>{},readNativeTrackIds:async()=>[8],retireRoute:async()=>{},retireInstances:async()=>{},removeNativeTrack:async()=>{},releaseMedia:async()=>{released=true;}}),/conserva pistas/);
 assert.equal(released,false);
});
