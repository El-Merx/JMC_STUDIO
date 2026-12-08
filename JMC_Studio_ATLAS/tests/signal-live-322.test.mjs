/**
 * ATLAS 3.2.2 SIGNAL LIVE — Measurable Acceptance Suite for:
 *  - LIVE-03: Persistent realtime VST3 monitoring, live parameter change, untouched dry RAW WAV, latency metrics, fault isolation
 *  - LIVE-04: Two simultaneous MIDI controllers -> two independent persistent VSTi streams (zero cross-bleed), hotplug disconnect Panic, MIDI clip recording
 *  - LIVE-05: Storage Manager multi-drive telemetry, safety rejections, SHA-256 verified migration preserving source, regenerable cache cleanup
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';
import { createStorageManager, validateStorageDestination } from '../server/storage-manager.mjs';
import { bundledPluginDir, pluginInfo } from '../server/vst-host.mjs';

function rms(arr) {
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i] * arr[i];
  return Math.sqrt(s / Math.max(1, arr.length));
}

function readWavFloat32Rms(wavPath) {
  const buf = fs.readFileSync(wavPath);
  const dataSize = buf.readUInt32LE(40);
  const frames = Math.floor(dataSize / 8);
  let sumSq = 0;
  for (let i = 0; i < frames; i++) {
    const l = buf.readFloatLE(44 + i * 8);
    sumSq += l * l;
  }
  return { frames, rms: Math.sqrt(sumSq / Math.max(1, frames)) };
}

test('LIVE-03: Persistent realtime VST3 monitor changes gain live (-6.02 dB) while recording untouched DRY RAW WAV', async () => {
  const bundles = bundledPluginDir();
  const fxPath = path.join(bundles, 'JMC_Reference_ChannelFX.vst3');
  assert.ok(fs.existsSync(fxPath), 'JMC_Reference_ChannelFX.vst3 must exist');
  const info = await pluginInfo(fxPath);
  assert.equal(info.ok, true);
  const gainParam = info.parameters.find((p) => p.title.toLowerCase().includes('gain'));
  assert.ok(gainParam, 'ChannelFX must expose Gain parameter');

  const dryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-live03-'));
  const engine = createSignalLiveEngine();
  try {
    const sr = 48000;
    const blk = 256;
    const started = await engine.startMonitorSession({
      trackId: 1,
      pluginPath: fxPath,
      classIndex: 0,
      sampleRate: sr,
      blockSize: blk,
      params: { [String(gainParam.id)]: 0 }, // 0 dB unity
      dryRecord: true,
      dryOutDir: dryDir,
    });
    assert.equal(started.ok, true);

    const makeSineBlock = (blockIdx) => {
      const l = new Float32Array(blk);
      const r = new Float32Array(blk);
      for (let i = 0; i < blk; i++) {
        const s = 0.5 * Math.sin((2 * Math.PI * 1000 * (blockIdx * blk + i)) / sr);
        l[i] = s;
        r[i] = s;
      }
      return { l, r };
    };

    // 10 consecutive blocks at 0 dB
    let unityRms = 0;
    for (let b = 0; b < 10; b++) {
      const { l, r } = makeSineBlock(b);
      const res = await engine.processMonitorBlock(1, l, r);
      if (b === 9) unityRms = rms(res.left);
    }

    // Live parameter change to -6.02 dB WITHOUT restarting audio stream!
    engine.updateMonitorParams(1, { params: { [String(gainParam.id)]: -6.02 } });

    let attenRms = 0;
    for (let b = 10; b < 20; b++) {
      const { l, r } = makeSineBlock(b);
      const res = await engine.processMonitorBlock(1, l, r);
      if (b === 19) attenRms = rms(res.left);
    }

    const ratio = attenRms / unityRms;
    assert.ok(Math.abs(ratio - 0.5) < 0.04, `Expected live -6.02 dB (~0.5x) on persistent stream, got ${ratio.toFixed(4)}`);

    const metrics = engine.getStatus().metrics;
    assert.ok(metrics.blocksMeasured >= 20, 'Metrics must track processed blocks');

    const stopped = await engine.stopMonitorSession(1);
    assert.ok(stopped.dryWav && fs.existsSync(stopped.dryWav.filePath), 'Dry RAW WAV must be written on stop');
    const dryStats = readWavFloat32Rms(stopped.dryWav.filePath);
    assert.equal(dryStats.frames, 20 * blk, 'Dry RAW WAV must contain all 20 blocks');
    // Dry RAW input sine amplitude is 0.5 -> RMS = 0.5 / sqrt(2) ~= 0.3535 (completely untouched by -6.02 dB VST!)
    assert.ok(Math.abs(dryStats.rms - 0.3535) < 0.02, `Dry RAW WAV must stay untouched (~0.3535 RMS), got ${dryStats.rms.toFixed(4)}`);
  } finally {
    await engine.shutdown();
    fs.rmSync(dryDir, { recursive: true, force: true });
  }
});

test('LIVE-04: Two simultaneous MIDI controllers route independently to two persistent VSTi streams with zero cross-bleed, hotplug Panic, and clip recording', async () => {
  const bundles = bundledPluginDir();
  const synthPath = path.join(bundles, 'JMC_Reference_PolySynth.vst3');
  assert.ok(fs.existsSync(synthPath), 'JMC_Reference_PolySynth.vst3 must exist');

  const engine = createSignalLiveEngine();
  try {
    engine.registerMidiPort({ id: 'qa-kbd-A', name: 'QA M-Vave SMK25 A', physical: false });
    engine.registerMidiPort({ id: 'qa-kbd-B', name: 'QA Controller B', physical: false });

    await engine.configureMidiRoute({
      trackId: 10,
      deviceId: 'qa-kbd-A',
      channel: 0, // Omni
      vstiPluginPath: synthPath,
      armed: true,
      monitorMode: 'on',
    });
    await engine.configureMidiRoute({
      trackId: 11,
      deviceId: 'qa-kbd-B',
      channel: 0,
      vstiPluginPath: synthPath,
      armed: true,
      monitorMode: 'on',
    });

    engine.startMidiRecording([10, 11], 0);

    // Send NoteOn ONLY from Controller A (pitch 69 = A4 440 Hz)
    engine.ingestMidiEvent({ deviceId: 'qa-kbd-A', type: 'noteOn', pitch: 69, velocity: 110, channel: 0, timeSec: 0.05 });

    // Render 4 blocks from BOTH persistent VSTi tracks
    let peakA = 0;
    let peakB = 0;
    for (let i = 0; i < 4; i++) {
      const a = await engine.renderMidiRouteBlock(10, 256);
      const b = await engine.renderMidiRouteBlock(11, 256);
      if (a.peak > peakA) peakA = a.peak;
      if (b.peak > peakB) peakB = b.peak;
    }
    assert.ok(peakA > 0.02, `Track 10 (Controller A) must produce real VSTi audio, peak=${peakA}`);
    assert.equal(peakB, 0, `Track 11 (Controller B) must remain silent (zero cross-bleed), peak=${peakB}`);

    // Now send NoteOn + Sustain CC64 ONLY from Controller B
    engine.ingestMidiEvent({ deviceId: 'qa-kbd-B', type: 'cc', controller: 64, value: 127, channel: 0, timeSec: 0.1 });
    engine.ingestMidiEvent({ deviceId: 'qa-kbd-B', type: 'noteOn', pitch: 60, velocity: 100, channel: 0, timeSec: 0.12 });
    let peakB2 = 0;
    for (let i = 0; i < 4; i++) {
      const b = await engine.renderMidiRouteBlock(11, 256);
      if (b.peak > peakB2) peakB2 = b.peak;
    }
    assert.ok(peakB2 > 0.02, `Track 11 (Controller B) must produce real VSTi audio, peak=${peakB2}`);

    // Simulate hotplug disconnect on Controller A -> held note must release cleanly (zero stuck notes)
    const disc = engine.disconnectMidiPort('qa-kbd-A');
    assert.equal(disc.releasedNotes, 1, 'Disconnect must auto-release held note on Controller A');

    // Stop MIDI recording -> both clips must contain their exact recorded notes/CCs
    const stopped = engine.stopMidiRecording([10, 11]);
    assert.equal(stopped.clips['10'].notes.length, 1);
    assert.equal(stopped.clips['10'].notes[0].pitch, 69);
    assert.equal(stopped.clips['11'].notes.length, 1);
    assert.equal(stopped.clips['11'].notes[0].pitch, 60);
    assert.ok(stopped.clips['11'].controls.some((c) => c.type === 'cc' && c.controller === 64 && c.value === 127));
  } finally {
    await engine.shutdown();
  }
});

test('LIVE-05: Storage Manager rejects unsafe paths, migrates with SHA-256 verification preserving source, and cleans only regenerable cache', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-live05-'));
  const baseDir = path.join(tmp, 'bootstrap');
  const appRoot = path.join(tmp, 'app-bin');
  const foreignDir = path.join(tmp, 'foreign-non-empty');
  const newLibDest = path.join(tmp, 'DriveD_Sim', 'JMCStudioData', 'library');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(foreignDir, { recursive: true });
  fs.writeFileSync(path.join(foreignDir, 'other.txt'), 'do not touch');

  try {
    // 1. Safety rejections
    assert.throws(() => validateStorageDestination('/', { appRoot }), /raíz/i);
    assert.throws(() => validateStorageDestination(appRoot, { appRoot }), /programa instalado/i);
    assert.throws(() => validateStorageDestination(foreignDir, { appRoot }), /no está vacía/i);

    // 2. Seed sample project file in library + temp cache file
    const mgr = createStorageManager({ baseDir, appRoot });
    const status0 = mgr.getStatus();
    const libCat = status0.categories.find((c) => c.key === 'libraryDir');
    const cacheCat = status0.categories.find((c) => c.key === 'cacheDir');
    fs.mkdirSync(libCat.path, { recursive: true });
    fs.mkdirSync(cacheCat.path, { recursive: true });
    const sampleFile = path.join(libCat.path, 'session.sqlite');
    fs.writeFileSync(sampleFile, 'ATLAS-SQLITE-FIXTURE-DATA-1234567890');
    fs.writeFileSync(path.join(cacheCat.path, 'proxy-480p.mp4'), 'REGENERABLE-PROXY-BYTES');

    // 3. Verified SHA-256 migration to new location
    const mig = mgr.migrateCategory('libraryDir', newLibDest);
    assert.equal(mig.ok, true);
    assert.equal(mig.filesVerified, 1);
    assert.equal(mig.sourcePreserved, true);
    assert.ok(fs.existsSync(sampleFile), 'Original source file must be preserved for rollback');
    assert.ok(fs.existsSync(path.join(newLibDest, 'session.sqlite')), 'Migrated file must exist in destination');
    assert.ok(fs.existsSync(mig.manifestPath), 'SHA-256 manifest must be written');

    // 4. Reload manager -> persisted location survives restart
    const mgr2 = createStorageManager({ baseDir, appRoot });
    const reloadedLib = mgr2.getStatus().categories.find((c) => c.key === 'libraryDir');
    assert.equal(reloadedLib.path, path.resolve(newLibDest));

    // 5. Regenerable cache cleanup frees cacheDir while forbidding essential libraryDir
    assert.throws(() => mgr2.cleanRegenerableCache(['libraryDir']), /esencial/i);
    const cleaned = mgr2.cleanRegenerableCache(['cacheDir', 'tempDir']);
    assert.ok(cleaned.freedBytes > 0 && cleaned.removedFiles >= 1);
    assert.ok(fs.existsSync(path.join(newLibDest, 'session.sqlite')), 'Migrated user library must remain untouched');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4.1.6: native VST chain stays loaded when MON changes and registry retains actual slot ownership', async () => {
  const calls=[];
  const ack=async (method, payload)=>{calls.push([method,payload]);return {ok:true}};
  const bridge={
    getPid:()=>123, isRunning:()=>true,
    configureTrack:p=>ack('track',p),
    loadPlugin:p=>ack('load',p),
    unloadPlugin:p=>ack('unload',p),
    setParam:p=>ack('param',p),
    setInsertBypass:p=>ack('bypass',p),
    applyPluginState:p=>ack('restore',p),
    capturePluginState:async p=>{calls.push(['capture',p]);return {ok:true,stateBase64:'dGVzdA=='}}
  };
  const canonical={instanceId:'instance-1',trackId:3,slotIndex:0,unifiedEngine:true,ownerPid:123,pluginPath:'voice.vst3',classIndex:0,params:{0:.4}};
  const engine=createSignalLiveEngine({
    resolveVstInstance:id=>id===canonical.instanceId?canonical:null,
    deviceManager:{getDeviceSession:()=>({owner:'unified',driverOpened:true}),getUnifiedBridge:()=>bridge}
  });
  engine.setUnifiedEngineActive(true);
  try {
    const result=await engine.startMonitorSession({trackId:3,monitorMode:'auto',armed:false,
      inserts:[{instanceId:'instance-1',pluginPath:'voice.vst3',classIndex:0,params:{0:.4}}]});
    assert.equal(result.ok,true);
    assert.equal(calls.filter(([type])=>type==='load').length,0,'reuse already loaded VST instance');
    assert.equal(calls.find(([type])=>type==='track')[1].monitorEnabled,false,'unarmed AUTO must not monitor');
    calls.length=0;
    assert.equal((await engine.updateMonitorParams(3,{instanceId:'instance-1',monitorMode:'on',armed:false,params:{0:.4}})).ok,true);
    assert.equal((await engine.updateMonitorParams(3,{instanceId:'instance-1',monitorMode:'off',armed:false,params:{0:.4}})).ok,true);
    assert.deepEqual(calls.map(([type,p])=>[type,p.monitorEnabled]),[['track',true],['track',false]]);
    assert.equal(canonical.unifiedEngine,true);
    assert.equal((await engine.stopMonitorSession(3)).ok,true);
    assert.equal(canonical.unifiedEngine,false);
    assert.equal(canonical.stateBase64,'dGVzdA==');
  } finally {
    await engine.stopMonitorSession(3);
  }
});

test('4.1.7: a VSTi loaded by MIDI routing registers its actual native owner for export snapshots',async()=>{
 const calls=[];
 const ack=async(type,p)=>{calls.push([type,p]);return {ok:true};};
 const bridge={getPid:()=>123,isRunning:()=>true,configureTrack:p=>ack('track',p),
  loadPlugin:p=>ack('load',p),unloadPlugin:p=>ack('unload',p),
  applyPluginState:p=>ack('state',p),setParam:p=>ack('param',p),
  capturePluginState:async p=>{calls.push(['capture',p]);return {ok:true,stateBase64:'bGl2ZQ=='};}};
 const canonical={instanceId:'synth-1',instrument:true,trackId:8,slotIndex:0,unifiedEngine:false,ownerPid:null,pluginPath:'synth.vst3',classIndex:0,params:{}};
 const engine=createSignalLiveEngine({resolveVstInstance:id=>id==='synth-1'?canonical:null,
  deviceManager:{getDeviceSession:()=>({owner:'unified',driverOpened:true}),getUnifiedBridge:()=>bridge}});
 engine.setUnifiedEngineActive(true);
 try{
  const route={trackId:8,vstiInstanceId:'synth-1',vstiPluginPath:'synth.vst3',vstiClassIndex:0,armed:false,monitorMode:'off'};
  assert.equal((await engine.configureMidiRoute(route)).ok,true);
  assert.equal(canonical.unifiedEngine,true);assert.equal(canonical.ownerPid,123);
  assert.equal(canonical.trackId,8);assert.equal(canonical.slotIndex,0);
  assert.equal((await engine.configureMidiRoute(route)).ok,true);
  assert.equal(calls.filter(([t])=>t==='load').length,1);
  await engine.deleteMidiRoute(8);
  assert.equal(canonical.unifiedEngine,false);assert.equal(canonical.stateBase64,'bGl2ZQ==');
  assert.equal(calls.filter(([t])=>t==='capture').length,1);
 }finally{await engine.deleteMidiRoute(8);}
});
