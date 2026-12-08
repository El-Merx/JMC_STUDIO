import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';
import { createUnifiedEngineBridge } from '../server/unified-engine-bridge.mjs';
import { renderMixOfflineAsync } from '../src/audio/offlineMixRenderer.ts';
import { renderVstiTrackViaHost } from '../src/audio/vstGraphBridge.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function findRefVst3(name) {
  const candidates = [
    path.join(ROOT, 'native', 'vst3', 'bundles', `JMC_Reference_${name}.vst3`),
    path.join(ROOT, 'native', 'vst3', 'bundles', `${name}.vst3`),
    path.join(ROOT, 'native', 'vst3', 'build', 'VST3', 'Release', `${name}.vst3`),
    path.join(ROOT, 'native', 'bin', `${name}.vst3`),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function writeTestWav(filePath, samplesL, samplesR, sampleRate = 48000) {
  const frames = samplesL.length;
  const dataBytes = frames * 8;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20); // IEEE float32
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 8, 28);
  buf.writeUInt16LE(8, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  let off = 44;
  for (let i = 0; i < frames; i++) {
    buf.writeFloatLE(samplesL[i], off);
    buf.writeFloatLE(samplesR[i], off + 4);
    off += 8;
  }
  fs.writeFileSync(filePath, buf);
}

function readWavPeakRms(filePath) {
  const buf = fs.readFileSync(filePath);
  let off = 12;
  let audioFmt = 3;
  let channels = 2;
  let bits = 32;
  let dataOff = 44;
  let dataLen = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const sz = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      audioFmt = buf.readUInt16LE(off + 8);
      channels = buf.readUInt16LE(off + 10);
      bits = buf.readUInt16LE(off + 22);
    } else if (id === 'data') {
      dataOff = off + 8;
      dataLen = sz;
      break;
    }
    off += 8 + sz + (sz & 1);
  }
  const bytesPerSample = bits / 8;
  const totalSamples = Math.floor(dataLen / bytesPerSample);
  let peak = 0;
  let sumSq = 0;
  const samples = [];
  for (let i = 0; i < totalSamples; i++) {
    const pos = dataOff + i * bytesPerSample;
    let v = 0;
    if (audioFmt === 3 && bits === 32) v = buf.readFloatLE(pos);
    else if (audioFmt === 1 && bits === 16) v = buf.readInt16LE(pos) / 32768;
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sumSq += v * v;
    samples.push(v);
  }
  return { peak, rms: Math.sqrt(sumSq / Math.max(1, totalSamples)), frames: Math.floor(totalSamples / channels), samples };
}

test('ATLAS 4.1.5 P0: MIDI -> VSTi route delivers events, processes blocks, produces non-silent PCM, and reconciles mode', async () => {
  const polySynth = findRefVst3('PolySynth');
  assert.ok(polySynth, 'PolySynth.vst3 reference plugin must be built');

  const engine = createSignalLiveEngine();
  try {
    engine.registerMidiPort({ id: 'kb-1', name: 'Test Controller' });
    const cfg = await engine.configureMidiRoute({
      trackId: 1,
      deviceId: 'kb-1',
      channel: 0,
      vstiPluginPath: polySynth,
      sampleRate: 48000,
      blockSize: 512,
      armed: true,
      monitorMode: 'on',
    });
    assert.equal(cfg.ok, true);
    assert.equal(cfg.hasVstiStream, true);

    engine.ingestMidiEvent({ deviceId: 'kb-1', type: 'noteOn', channel: 0, pitch: 60, velocity: 110 });
    engine.ingestMidiEvent({ deviceId: 'kb-1', type: 'noteOn', channel: 0, pitch: 64, velocity: 105 });

    let maxPeak = 0;
    for (let i = 0; i < 6; i++) {
      const blk = await engine.renderRealtimeMasterBlock(512);
      if (blk.masterPeak > maxPeak) maxPeak = blk.masterPeak;
    }
    const trace = engine.getSignalTrace();
    const r = trace.routes.find((x) => x.trackId === 1);
    assert.ok(r, 'Route 1 must appear in signal trace');
    assert.ok(r.eventsDelivered >= 2, `Expected eventsDelivered >= 2, got ${r.eventsDelivered}`);
    assert.ok(r.eventsSentToVsti >= 2, `Expected eventsSentToVsti >= 2, got ${r.eventsSentToVsti}`);
    assert.ok(maxPeak > 0.01, `Expected audible VSTi PCM peak > 0.01, got ${maxPeak}`);

    // Reconcile stays idempotent when already in compatibility mode
    const rec = await engine.reconcileMidiRoutesForEngineMode();
    assert.equal(rec.ok, true);
  } finally {
    await engine.deleteMidiRoute(1).catch(() => {});
    engine.stopRealtimeOutput();
  }
});

test('ATLAS 4.1.5 P1: Native C++ per-track DSP rack processes Reverb + EQ on recorded vocal (MON OFF) and updates atomically', async () => {
  const bridge = createUnifiedEngineBridge();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-415-dsp-'));
  try {
    await bridge.start();
    const openRes = await bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 256 });
    assert.equal(openRes.ok, true);

    await bridge.configureTrack({
      trackId: 1,
      kind: 'audio',
      inputEnabled: false,
      monitorEnabled: false,
      recArmed: false,
      muted: false,
      solo: false,
      gain: 1.0,
      pan: 0.0,
    });

    // Create a short recorded vocal burst (0.2s tone followed by 0.8s silence so reverb tail is measurable!)
    const sr = 48000;
    const totalFrames = sr;
    const L = new Float32Array(totalFrames);
    const R = new Float32Array(totalFrames);
    for (let i = 0; i < Math.floor(sr * 0.2); i++) {
      const v = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.5;
      L[i] = v;
      R[i] = v;
    }
    const clipWav = path.join(tmpDir, 'vocal.wav');
    writeTestWav(clipWav, L, R, sr);

    const loadRes = await bridge.loadAudioClip({ trackId: 1, wavPath: clipWav, startSample: 0 });
    assert.equal(loadRes.ok, true);

    // 1. Dry bounce (no DSP)
    const dryOut = path.join(tmpDir, 'dry.wav');
    const dryRes = await bridge.renderOfflineWav({ outPath: dryOut, startSec: 0, endSec: 0.8 });
    assert.equal(dryRes.ok, true);
    const dryStat = readWavPeakRms(dryOut);
    // Tail region [0.35s .. 0.75s] should be silent in dry bounce
    const tailStart = Math.floor(0.35 * sr) * 2;
    const tailEnd = Math.floor(0.75 * sr) * 2;
    let dryTailPeak = 0;
    for (let i = tailStart; i < Math.min(tailEnd, dryStat.samples.length); i++) {
      dryTailPeak = Math.max(dryTailPeak, Math.abs(dryStat.samples[i]));
    }
    assert.ok(dryTailPeak < 1e-4, `Expected silent dry tail, got ${dryTailPeak}`);

    // 2. Apply per-track EQ + Reverb via configureTrackDspRack
    const dspAck = await bridge.configureTrackDspRack(1, [
      { id: '__legacy_eq_1', dspType: 'parametric_eq', bypassed: false, wet: 1, params: { lowFreq: 160, lowGain: 3, midFreq: 1000, midGain: 0, highFreq: 4200, highGain: 4 } },
      { id: '__legacy_rev_1', dspType: 'reverb', bypassed: false, wet: 0.45, params: { roomSize: 0.84, damping: 0.35, preDelayMs: 12 } },
    ]);
    assert.equal(dspAck.ok, true);

    // 3. In-place atomic parameter update (knob turn without rebuilding rack)
    const knobAck = await bridge.configureTrackDspRack(1, [
      { id: '__legacy_eq_1', dspType: 'parametric_eq', bypassed: false, wet: 1, params: { lowFreq: 160, lowGain: 2, midFreq: 1000, midGain: 1, highFreq: 4200, highGain: 5 } },
      { id: '__legacy_rev_1', dspType: 'reverb', bypassed: false, wet: 0.5, params: { roomSize: 0.84, damping: 0.35, preDelayMs: 12 } },
    ]);
    assert.equal(knobAck.ok, true);

    const wetOut = path.join(tmpDir, 'wet.wav');
    const wetRes = await bridge.renderOfflineWav({ outPath: wetOut, startSec: 0, endSec: 0.8 });
    assert.equal(wetRes.ok, true);
    const wetStat = readWavPeakRms(wetOut);
    let wetTailPeak = 0;
    for (let i = tailStart; i < Math.min(tailEnd, wetStat.samples.length); i++) {
      wetTailPeak = Math.max(wetTailPeak, Math.abs(wetStat.samples[i]));
    }
    assert.ok(wetTailPeak > 0.005, `Expected audible reverb tail > 0.005 on recorded vocal with MON OFF, got ${wetTailPeak}`);

    // Regression: the atomic parameter table must honor boolean phase and balance controls.
    assert.equal((await bridge.configureTrackDspRack(1, [
      { id: 'phase', dspType: 'phase_control', bypassed: false, wet: 1, params: { invertL: true } },
      { id: 'balance', dspType: 'gain', bypassed: false, wet: 1, params: { balance: -1 } },
    ])).ok, true);
    const phaseOut = path.join(tmpDir, 'phase.wav');
    assert.equal((await bridge.renderOfflineWav({ outPath: phaseOut, startSec: 0, endSec: 0.8 })).ok, true);
    const phase = readWavPeakRms(phaseOut);
    let corr = 0, leftEnergy = 0, rightEnergy = 0;
    for (let i = 2; i < Math.min(phase.samples.length, dryStat.samples.length, sr * 0.15 * 2); i += 2) {
      corr += phase.samples[i] * dryStat.samples[i];
      leftEnergy += phase.samples[i] ** 2;
      rightEnergy += phase.samples[i + 1] ** 2;
    }
    assert.ok(leftEnergy > 0.01 && corr < -0.01, 'invertL must invert actual PCM');
    assert.ok(rightEnergy < leftEnergy * 1e-6, 'balance=-1 must silence right channel');
    assert.equal((await bridge.configureTrackDspRack(1, [
      { id: 'phase', dspType: 'phase_control', bypassed: false, wet: 1, params: { invertL: false } },
      { id: 'balance', dspType: 'gain', bypassed: true, wet: 1, params: { balance: -1 } },
    ])).ok, true);
    const unbypassedOut = path.join(tmpDir, 'normal.wav');
    assert.equal((await bridge.renderOfflineWav({ outPath: unbypassedOut, startSec: 0, endSec: 0.8 })).ok, true);
    const normal = readWavPeakRms(unbypassedOut);
    let restoredCorr = 0, restoredRight = 0;
    for (let i = 2; i < Math.min(normal.samples.length, dryStat.samples.length, sr * 0.15 * 2); i += 2) {
      restoredCorr += normal.samples[i] * dryStat.samples[i];
      restoredRight += normal.samples[i + 1] ** 2;
    }
    assert.ok(restoredCorr > 0.01 && restoredRight > 0.01, 'live atomic bypass/parameter update must restore PCM');
  } finally {
    await bridge.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ATLAS 4.1.5 P1: Master export fails fast when an enabled VSTi is missingOnSystem and applies legacy EQ + Reverb', async () => {
  await assert.rejects(
    () =>
      renderVstiTrackViaHost(
        {
          id: 1,
          name: 'Piano',
          muted: false,
          solo: false,
          volume: 1,
          pan: 0,
          outputBusId: 'master',
          auxSends: [],
          dspSlots: [],
          vstSlots: [],
          midiClip: {
            id: 'c1',
            name: 'Clip',
            notes: [{ id: 'n1', pitch: 60, startSec: 0, durationSec: 0.3, velocity: 100, channel: 0 }],
            controls: [],
          },
          vstiInstrument: {
            instanceId: 'missing-1',
            pluginPath: '/nonexistent/SRX.vst3',
            pluginName: 'SRX PIANO',
            vendor: 'Roland',
            isInstrument: true,
            enabled: true,
            bypassed: false,
            missingOnSystem: true,
            dryWet: 100,
            parameters: {},
          },
        },
        24000,
        48000,
        undefined,
        0,
        true
      ),
    /Instrumento VST3 no disponible para exportar: SRX PIANO/
  );

  // Verify legacyNativeFx reverb produces audible tail in offlineMixRenderer
  const sr = 48000;
  const frames = sr;
  const burstL = new Float32Array(frames);
  const burstR = new Float32Array(frames);
  for (let i = 0; i < Math.floor(sr * 0.15); i++) {
    const s = Math.sin((2 * Math.PI * 520 * i) / sr) * 0.4;
    burstL[i] = s;
    burstR[i] = s;
  }
  const mixed = await renderMixOfflineAsync({
    sampleRate: sr,
    totalFrames: frames,
    tracks: [
      {
        id: 0,
        name: 'Voz',
        muted: false,
        solo: false,
        volume: 1,
        pan: 0,
        outputBusId: 'master',
        auxSends: [],
        dspSlots: [],
        vstSlots: [],
        left: burstL,
        right: burstR,
        legacyEq: { lowDb: 2, midDb: 0, highDb: 3 },
        legacyNativeFx: { reverbMix: 45, reverbRoom: 'hall' },
      },
    ],
  });
  let tailPeak = 0;
  for (let i = Math.floor(sr * 0.3); i < Math.floor(sr * 0.7); i++) {
    tailPeak = Math.max(tailPeak, Math.abs(mixed.left[i]), Math.abs(mixed.right[i]));
  }
  assert.ok(tailPeak > 0.005, `Expected offline master mix to preserve legacy Reverb tail > 0.005, got ${tailPeak}`);
});

test('ATLAS 4.1.5 P1: Structural guards — no jmc-channel-signal-fx-bar, collapsible EQ/Reverb knobs, sticky strip names, ACK-safe DSP sync', () => {
  const mixerSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'MixerPanel.tsx'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'src', 'index.css'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'App.tsx'), 'utf8');

  assert.ok(!mixerSrc.includes('jmc-channel-signal-fx-bar'), 'Rejected horizontal bar jmc-channel-signal-fx-bar must not exist');
  assert.ok(mixerSrc.includes('CompactRotaryKnob'), 'CompactRotaryKnob must exist inside MixerPanel.tsx');
  assert.ok(mixerSrc.includes('label="Agudos"') && mixerSrc.includes('label="Medios"') && mixerSrc.includes('label="Graves"') && mixerSrc.includes('label="Reverb"'), 'Per-channel EQ/Reverb knobs must be present');
  assert.ok(cssSrc.includes('.signal-strip-name{flex:0 0 auto;min-height:19px;') && cssSrc.includes('position:sticky;bottom:0;'), 'signal-strip-name must be structurally reserved and sticky');
  assert.ok(appSrc.includes('confirmedTrackDspSigRef') && appSrc.includes('trackDspSeqRef') && appSrc.includes('configureTrackDspRack'), 'App.tsx must use ACK-confirmed sequence-guarded track DSP sync');
});

import http from 'node:http';
import {spawnSync} from 'node:child_process';
import {vstHostApi} from '../server/vst-host-api.mjs';
import {nativeRenderApi} from '../server/native-render.mjs';

test('4.1.7: recorded signal and real reference VSTi both reach decoded MP4 audio',{timeout:180000},async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-417-master-'));
 const vapi=vstHostApi({catalogDir:path.join(dir,'catalog')});
 const api=nativeRenderApi(path.join(dir,'jobs'));
 const server=http.createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,'http://localhost');
   if(url.pathname.startsWith('/api/vst3/'))await vapi.handle(req,res,url);
   else await api.handle(req,res,url);
  }catch(e){if(!res.headersSent){res.writeHead(e.statusCode||500,{'Content-Type':'application/json'});res.end(JSON.stringify({message:e.message}));}else res.destroy(e);}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+server.address().port;
 const originalFetch=globalThis.fetch;
 globalThis.fetch=(input,init)=>originalFetch(typeof input==='string'&&input.startsWith('/')?base+input:input,init);
 const call=async(url,method='GET',body)=>{
  const r=await fetch(url,{method,body,...(typeof body==='string'?{headers:{'Content-Type':'application/json'}}:{})});
  if(!r.ok)throw Error(await r.text());return r;
 };
 const run=args=>{const r=spawnSync(process.env.JMC_FFMPEG||'ffmpeg',['-v','error','-y',...args],{encoding:'utf8',timeout:30000});assert.equal(r.status,0,r.stderr);};
 let job=null;
 try{
  const plugin=findRefVst3('PolySynth');assert.ok(plugin);
  const sr=48000,frames=sr*2;
  const L=new Float32Array(frames),R=new Float32Array(frames);
  for(let i=0;i<sr*.7;i++)L[i]=R[i]=Math.sin(i*2*Math.PI*440/sr)*.25;
  const track={id:0,name:'Toma',muted:false,solo:false,volume:1,pan:0,outputBusId:'master',auxSends:[],dspSlots:[],vstSlots:[],left:L,right:R};
  const midi={...track,id:8,name:'Instrumento',left:undefined,right:undefined,
   vstiInstrument:{instanceId:'fixture-synth-417',pluginPath:plugin,pluginName:'Reference PolySynth',vendor:'JMC',isInstrument:true,enabled:true,bypassed:false,dryWet:100,parameters:{}},
   midiClip:{id:'clip',name:'MIDI',ppq:480,notes:[{id:'n',startSec:1,durationSec:.6,pitch:72,velocity:100,channel:0}],controls:[]}};
  // This is the actual offline mix and VST HTTP snapshot path, not injected silent fixture PCM.
  const mix=await renderMixOfflineAsync({sampleRate:sr,totalFrames:frames,tracks:[track,midi],renderVstiTrack:(t,n,rate,s)=>renderVstiTrackViaHost(t,n,rate,s,0)});
  const energy=(samples,a,b)=>{let sum=0;for(let i=Math.floor(a*sr);i<Math.floor(b*sr);i++)sum+=samples[i]*samples[i];return Math.sqrt(sum/Math.floor((b-a)*sr));};
  assert.ok(energy(mix.left,.1,.5)>.03,'recorded source missing');
  assert.ok(energy(mix.left,1.15,1.45)>.005,'VSTi missing from PCM master');
  const master=path.join(dir,'master.wav'),source=path.join(dir,'source.mp4'),out=path.join(dir,'final.mp4'),decoded=path.join(dir,'decoded.f32');
  writeTestWav(master,mix.left,mix.right,sr);
  run(['-f','lavfi','-i','testsrc2=size=320x240:rate=30','-t','2','-c:v','libx264','-threads','1',source]);
  const cfg={width:320,height:240,fps:30,count:60,videoRate:1500000,audioRate:192000,encoder:'cpu'};
  job=(await (await call('/api/native-render','POST',JSON.stringify(cfg))).json()).id;
  const route='/api/native-render/'+job;
  await call(route+'/source/0?w=320&h=240&count=60&offset=0','PUT',fs.readFileSync(source));
  await call(route+'/audio','PUT',fs.readFileSync(master));
  await call(route+'/velocity','POST',JSON.stringify({background:'#090a0c',radius:0,logo:false,tiles:[{id:0,x:0,y:0,width:320,height:240,fit:'cover',zoom:1,mirrored:false}]}));
  let status;
  for(let i=0;i<240;i++){status=await (await call(route+'/velocity')).json();if(status.state!=='running')break;await new Promise(r=>setTimeout(r,250));}
  assert.equal(status?.state,'done',JSON.stringify(status));
  fs.writeFileSync(out,Buffer.from(await (await call(route+'/download')).arrayBuffer()));
  run(['-i',out,'-map','0:a:0','-ac','1','-ar','48000','-f','f32le',decoded]);
  const b=fs.readFileSync(decoded),samples=new Float32Array(b.length/4);
  for(let i=0;i<samples.length;i++)samples[i]=b.readFloatLE(i*4);
  assert.ok(samples.length>=frames-1024);
  assert.ok(energy(samples,.1,.5)>.025,'recording missing after AAC mux');
  assert.ok(energy(samples,1.15,1.45)>.004,'VSTi missing after AAC mux');
  assert.ok(energy(samples,.8,.95)<.008,'test windows must distinguish sources');
 }finally{
  if(job)await call('/api/native-render/'+job,'DELETE').catch(()=>{});
  await api.close();await vapi.shutdown();
  globalThis.fetch=originalFetch;
  server.closeAllConnections();await new Promise(r=>server.close(r));
  fs.rmSync(dir,{recursive:true,force:true});
 }
});

test('4.1.8: captured live C++ master with recorded PCM and native VSTi survives MP4 AAC mux',{timeout:180000},async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-418-native-mp4-'));
 const bridge=createUnifiedEngineBridge(),api=nativeRenderApi(path.join(dir,'jobs'));
 const server=http.createServer(async(req,res)=>{
   try{await api.handle(req,res,new URL(req.url,'http://localhost'));}
   catch(e){if(!res.headersSent){res.writeHead(e.statusCode||500,{'Content-Type':'application/json'});res.end(JSON.stringify({message:e.message}));}else res.destroy(e);}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+server.address().port;
 const call=async(url,method='GET',body)=>{
   const r=await fetch(base+url,{method,body,...(typeof body==='string'?{headers:{'Content-Type':'application/json'}}:{})});
   if(!r.ok)throw Error(await r.text());return r;
 };
 const ok=async p=>{const r=await p;assert.equal(r.ok,true,r.error);return r;};
 const run=args=>{const r=spawnSync(process.env.JMC_FFMPEG||'ffmpeg',['-v','error','-y',...args],{encoding:'utf8',timeout:30000});assert.equal(r.status,0,r.stderr);};
 let job=null,capturing=false;
 try{
   const plugin=findRefVst3('PolySynth');assert.ok(plugin);
   const sr=48000,frames=sr*2,L=new Float32Array(frames),R=new Float32Array(frames);
   for(let i=0;i<sr*.7;i++)L[i]=R[i]=Math.sin(i*2*Math.PI*440/sr)*.25;
   const take=path.join(dir,'take.wav'),master=path.join(dir,'master.wav'),source=path.join(dir,'source.mp4'),out=path.join(dir,'final.mp4'),decoded=path.join(dir,'decoded.f32');
   writeTestWav(take,L,R,sr);
   await bridge.start();await ok(bridge.openDevice({backend:'synthetic',sampleRate:sr,blockSize:512,inputChannels:2}));
   await ok(bridge.configureTrack({trackId:0,kind:'audio',gain:1,monitorEnabled:false}));
   await ok(bridge.loadAudioClip({trackId:0,clipId:'take',wavPath:take,startSample:0,clearExisting:true}));
   await ok(bridge.configureTrack({trackId:8,kind:'instrument',gain:1,monitorEnabled:false}));
   await ok(bridge.loadPlugin({trackId:8,isInstrument:true,path:plugin,classIndex:0}));
   await ok(bridge.setClipMidi({trackId:8,notes:[{startSample:sr,endSample:Math.round(sr*1.6),channel:0,pitch:72,velocity:.8}]}));
   await ok(bridge.setTempo(160,3,4));
   await ok(bridge.sendCommand({cmd:'master_capture_start',outPath:master,startSec:0,endSec:2,expected:'8'}));
   capturing=true;
   let cap;for(let i=0;i<160;i++){cap=await ok(bridge.sendCommand({cmd:'master_capture_status'}));if(cap.done)break;await new Promise(r=>setTimeout(r,50));}
   assert.equal(cap.done,true);assert.equal(cap.frames,frames);
   await ok(bridge.sendCommand({cmd:'master_capture_finish'}));capturing=false;
   assert.equal(readWavPeakRms(master).frames,frames);
   run(['-f','lavfi','-i','testsrc2=size=320x240:rate=30','-t','2','-c:v','libx264','-threads','1',source]);
   job=(await (await call('/api/native-render','POST',JSON.stringify({width:320,height:240,fps:30,count:60,videoRate:1500000,audioRate:192000,encoder:'cpu'}))).json()).id;
   const route='/api/native-render/'+job;
   await call(route+'/source/0?w=320&h=240&count=60&offset=0','PUT',fs.readFileSync(source));
   await call(route+'/audio','PUT',fs.readFileSync(master));
   await call(route+'/velocity','POST',JSON.stringify({background:'#090a0c',radius:0,logo:false,tiles:[{id:0,x:0,y:0,width:320,height:240,fit:'cover',zoom:1,mirrored:false}]}));
   let status;for(let i=0;i<240;i++){status=await (await call(route+'/velocity')).json();if(status.state!=='running')break;await new Promise(r=>setTimeout(r,250));}
   assert.equal(status?.state,'done',JSON.stringify(status));
   fs.writeFileSync(out,Buffer.from(await (await call(route+'/download')).arrayBuffer()));
   run(['-i',out,'-map','0:a:0','-ac','1','-ar','48000','-f','f32le',decoded]);
   const b=fs.readFileSync(decoded);
   const energy=(a,end)=>{let sum=0;const first=Math.floor(a*sr),last=Math.floor(end*sr);for(let i=first;i<last;i++)sum+=b.readFloatLE(i*4)**2;return Math.sqrt(sum/(last-first));};
   assert.ok(b.length>=4*(frames-1024));
   assert.ok(energy(.1,.5)>.025,'recorded source absent from captured MP4');
   assert.ok(energy(1.15,1.45)>.004,'native instrument absent from captured MP4');
   assert.ok(energy(.8,.95)<.008,'unexpected input between sources');
 }finally{
   if(capturing)await bridge.sendCommand({cmd:'master_capture_finish',cancel:true}).catch(()=>{});
   await bridge.stop();
   if(job)await call('/api/native-render/'+job,'DELETE').catch(()=>{});
   await api.close();server.closeAllConnections();await new Promise(r=>server.close(r));
   fs.rmSync(dir,{recursive:true,force:true});
 }
});
