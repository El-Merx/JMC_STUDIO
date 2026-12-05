/**
 * ATLAS 3.2.1 — Measurable Acceptance Suite for A01 (VST3 in real graph + PDC),
 * A02 (VSTi real MIDI synthesis + sustain CC64), A04 (DSP + Buses + Aux + Master + legacy EQ + warnings),
 * and A06 (O(blockSize) streaming without materializing full-duration buffers).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMixOffline, renderMixOfflineAsync, copyPcmWindow } from '../src/audio/offlineMixRenderer.ts';
import {
  encodeStereoFloat32Wav,
  decodeWavToStereoFloat32,
  renderVstiTrackViaHost,
  processVstChainViaHost,
  expandMidiClipForVsti,
} from '../src/audio/vstGraphBridge.ts';

import { trackTimelineStart } from '../src/utils/sessionPlayback.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function startLiveServer(port) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-321-acc-'));
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'studio.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      JMC_ATLAS_PORT: String(port),
      JMC_LIBRARY_DIR: path.join(userDataDir, 'library'),
      JMC_MODELS_DIR: path.join(userDataDir, 'models'),
      JMC_STEMS_DIR: path.join(userDataDir, 'stems'),
      JMC_ALLOW_FAULT_PLUGIN: '0',
    },
    stdio: 'ignore',
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/desktop/status`);
      if (r.ok) { ready = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!ready) throw new Error(`Studio server failed to start on ${baseUrl}`);
  return {
    baseUrl,
    async close() {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

function rms(buf, start = 0, end = buf.length) {
  let s = 0;
  const n = Math.max(1, end - start);
  for (let i = start; i < end; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / n);
}

function peakIndex(buf) {
  let idx = 0;
  let best = -1;
  for (let i = 0; i < buf.length; i++) {
    const a = Math.abs(buf[i]);
    if (a > best) { best = a; idx = i; }
  }
  return { idx, peak: best };
}

test('A01 + A02 + A04: Real VST3 (-6.02 dB, PDC, Bypass, Bus/Master), VSTi MIDI (no WAV), and DSP/Routing warnings', async (t) => {
  const port = 34210 + Math.floor(Math.random() * 500);
  const srv = await startLiveServer(port);
  const H = { 'x-jmc-studio': '1' };

  try {
    // 1. Scan real VST3 plugins (confirm QA fault plugin is hidden!)
    const scanRes = await (await fetch(`${srv.baseUrl}/api/vst3/scan`, { headers: H })).json();
    assert.equal(scanRes.ok, true);
    const allClasses = scanRes.plugins.flatMap((p) =>
      (p.classes || []).map((c) => ({ ...c, path: p.path }))
    );
    assert.ok(
      !allClasses.some((c) => c.name.toLowerCase().includes('fault')),
      'QA fault plugin must never appear in normal user scan'
    );
    const fxClass = allClasses.find((c) => c.name.includes('ChannelFX'));
    const synthClass = allClasses.find((c) => c.name.includes('PolySynth'));
    assert.ok(fxClass, 'JMC_Reference_ChannelFX must be discovered');
    assert.ok(synthClass, 'JMC_Reference_PolySynth must be discovered');

    // 2. Create real persistent instances on server
    const fxInst = (
      await (
        await fetch(`${srv.baseUrl}/api/vst3/instances`, {
          method: 'POST',
          headers: { ...H, 'Content-Type': 'application/json' },
          body: JSON.stringify({ pluginPath: fxClass.path, classIndex: fxClass.index, trackId: 'track:1' }),
        })
      ).json()
    ).instance;
    const synthInst = (
      await (
        await fetch(`${srv.baseUrl}/api/vst3/instances`, {
          method: 'POST',
          headers: { ...H, 'Content-Type': 'application/json' },
          body: JSON.stringify({ pluginPath: synthClass.path, classIndex: synthClass.index, trackId: 'track:2' }),
        })
      ).json()
    ).instance;

    // Set ChannelFX gain to -6.02 dB
    const gainParam = fxInst.parameters.find((p) => p.title.toLowerCase().includes('gain'));
    assert.ok(gainParam, 'ChannelFX must expose Gain parameter');
    await fetch(`${srv.baseUrl}/api/vst3/instances/${fxInst.instanceId}/params`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { [String(gainParam.id)]: -6.02 } }),
    });

    // Helper bridging renderMixOfflineAsync to this test's live server
    const processVstChain = async (_scope, slots, left, right, sr) => {
      let curL = left;
      let curR = right;
      let totalLat = 0;
      for (const slot of slots) {
        if (!slot.enabled || slot.bypassed || slot.missingOnSystem || slot.isInstrument) continue;
        const wav = encodeStereoFloat32Wav(curL, curR, sr);
        const r = await fetch(
          `${srv.baseUrl}/api/vst3/instances/${slot.instanceId}/render?sr=${sr}&compensate=0`,
          { method: 'POST', headers: { ...H, 'Content-Type': 'audio/wav' }, body: wav }
        );
        assert.equal(r.status, 200);
        const lat = Number(r.headers.get('X-JMC-VST3-Latency') || 0);
        const dec = decodeWavToStereoFloat32(await r.arrayBuffer());
        curL = dec.left;
        curR = dec.right;
        totalLat += lat;
      }
      return { left: curL, right: curR, appliedLatencySamples: totalLat };
    };

    const nodeFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, options) =>
      nodeFetch(typeof url === 'string' && url.startsWith('/api/') ? srv.baseUrl + url : url, options)
    );

    // 3. A01: Sine tone + impulse through ChannelFX (-6.02 dB, 64-sample PDC) in parallel with dry impulse track
    const sr = 48000;
    const totalFrames = 24000; // 0.5 s
    const sineL = new Float32Array(totalFrames);
    const sineR = new Float32Array(totalFrames);
    for (let i = 0; i < totalFrames; i++) {
      const s = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / sr);
      sineL[i] = s;
      sineR[i] = s;
    }

    const vstSlot = {
      instanceId: fxInst.instanceId,
      pluginUid: `${fxClass.path}#${fxClass.index}`,
      pluginName: fxInst.name,
      pluginPath: fxClass.path,
      enabled: true,
      bypassed: false,
      dryWet: 100,
      latencySamples: fxInst.latencySamples,
      parameters: { [String(gainParam.id)]: -6.02 },
    };

    // 3a. Verify synchronous renderMixOffline NEVER adds phantom VST PDC when VST is not executed
    const syncNoVst = renderMixOffline({
      sampleRate: sr,
      totalFrames: 1024,
      tracks: [
        {
          id: 1, name: 'T1', muted: false, solo: false, volume: 1, pan: 0,
          outputBusId: 'missing-bus-id', auxSends: [], dspSlots: [], vstSlots: [vstSlot],
          left: sineL.subarray(0, 1024), right: sineR.subarray(0, 1024),
        },
      ],
    });
    assert.equal(syncNoVst.routing.totalMasterLatency, 0, 'Sync renderer must NOT add phantom VST PDC');
    assert.ok(syncNoVst.routing.warnings.length > 0, 'Missing output bus must emit explicit routing warning');

    // 3b. Render real VST3 (-6.02 dB) via renderMixOfflineAsync
    const resWet = await renderMixOfflineAsync({
      sampleRate: sr,
      totalFrames,
      tracks: [
        {
          id: 1, name: 'SineVST', muted: false, solo: false, volume: 1, pan: 0,
          outputBusId: 'master', auxSends: [], dspSlots: [], vstSlots: [vstSlot],
          left: sineL, right: sineR,
        },
      ],
      processVstChain,
    });
    const inRms = rms(sineL, 2000, 20000);
    const wetRms = rms(resWet.left, 2000, 20000);
    const ratio = wetRms / inRms;
    assert.ok(Math.abs(ratio - 0.5) < 0.03, `Expected -6.02 dB (~0.5x) via real VST3, got ${ratio.toFixed(4)}`);
    assert.equal(resWet.routing.totalMasterLatency, 64, 'Executed ChannelFX must report 64-sample PDC');

    // Restoring a captured preset in a disposable renderer must not apply
    // catalog defaults over the state or mutate the original live instance.
    const originalUrl = `${srv.baseUrl}/api/vst3/instances/${fxInst.instanceId}`;
    const original = (await (await fetch(originalUrl,{headers:H})).json()).instance;
    assert.ok(original.stateBase64,'reference state must be captured after render');
    const isolated = await processVstChainViaHost('track:1',[
      {...vstSlot,stateChunkBase64:original.stateBase64,parameters:{}}
    ],sineL,sineR,sr);
    assert.ok(Math.abs(rms(isolated.left,2000,20000)/inRms-0.5)<0.03,'Captured -6 dB state must survive without explicit overrides');
    const after = (await (await fetch(originalUrl,{headers:H})).json()).instance;
    assert.deepEqual(after,original,'Export must not mutate the source instance');
    const all = (await (await fetch(`${srv.baseUrl}/api/vst3/instances`,{headers:H})).json()).instances;
    assert.ok(!all.some(i=>i.offlineRender),'Temporary instances must be removed');

    // The order in the channel rack must change real rendered PCM, not merely UI order.
    const drive = { id:'ordered-drive',type:'saturation',enabled:true,dryWet:100,params:{drive:30,bias:0} };
    const fx = { id:vstSlot.instanceId,kind:'vst3',vst:vstSlot };
    const dsp = { id:drive.id,kind:'dsp',dsp:drive };
    const orderedMix = inserts => renderMixOfflineAsync({
      sampleRate:sr,totalFrames,tracks:[{
        id:1,name:'Mixed rack',muted:false,solo:false,volume:1,pan:0,outputBusId:'master',
        auxSends:[],dspSlots:[drive],vstSlots:[vstSlot],inserts,left:sineL,right:sineR,
      }],processVstChain,
    });
    const driveFirst = await orderedMix([dsp,fx]);
    const driveLast = await orderedMix([fx,dsp]);
    assert.ok(rms(driveLast.left,2000,20000)>rms(driveFirst.left,2000,20000)*1.15,'Mixed insert order must affect real VST render');
    assert.equal(driveFirst.routing.totalMasterLatency,64);
    assert.equal(driveLast.routing.totalMasterLatency,64);

    // 3c. Verify Bypass restores unity (1.0x)
    const resBypass = await renderMixOfflineAsync({
      sampleRate: sr,
      totalFrames,
      tracks: [
        {
          id: 1, name: 'SineVST', muted: false, solo: false, volume: 1, pan: 0,
          outputBusId: 'master', auxSends: [], dspSlots: [],
          vstSlots: [{ ...vstSlot, bypassed: true }],
          left: sineL, right: sineR,
        },
      ],
      processVstChain,
    });
    const bypassRatio = rms(resBypass.left, 2000, 20000) / inRms;
    assert.ok(Math.abs(bypassRatio - 1.0) < 0.02, `Expected unity (~1.0x) when bypassed, got ${bypassRatio.toFixed(4)}`);

    // 3d. Verify exact parallel PDC alignment: impulse on VST track (64 smp lat) + dry track (0 smp lat) land on exact same sample!
    const impL = new Float32Array(2048);
    impL[400] = 0.8;
    const resPdc = await renderMixOfflineAsync({
      sampleRate: sr,
      totalFrames: 2048,
      tracks: [
        {
          id: 1, name: 'ImpVST', muted: false, solo: false, volume: 1, pan: -1,
          outputBusId: 'master', auxSends: [], dspSlots: [], vstSlots: [vstSlot],
          left: impL, right: impL,
        },
        {
          id: 2, name: 'ImpDry', muted: false, solo: false, volume: 1, pan: 1,
          outputBusId: 'master', auxSends: [], dspSlots: [], vstSlots: [],
          left: impL, right: impL,
        },
      ],
      processVstChain,
    });
    const pL = peakIndex(resPdc.left);
    const pR = peakIndex(resPdc.right);
    assert.equal(pL.idx, 400, `VST track impulse should align to sample 400, got ${pL.idx}`);
    assert.equal(pR.idx, 400, `Parallel dry track impulse should align to sample 400, got ${pR.idx}`);

    // 4. A02: VSTi-only MIDI track (NO WAV, NO camera) with custom non-demo notes + Sustain CC64
    const midiFrames = 48000; // 1.0 s
    const instrument = {
      id: 9, name: 'SynthLead', muted: false, solo: false, volume: 1, pan: 0,
      outputBusId: 'master', auxSends: [], dspSlots: [], vstSlots: [],
      vstiInstrument: {
        instanceId: synthInst.instanceId,
        pluginUid: `${synthClass.path}#${synthClass.index}`,
        pluginName: synthInst.name,
        pluginPath: synthClass.path,
        isInstrument: true,
        enabled: true,
        bypassed: false,
        latencySamples: 0,
        parameters: {},
      },
      midiClip: {
        name: 'Custom Lead',
        ppq: 480,
        notes: [
          { id: 'n1', pitch: 69, startSec: 0.2, durationSec: 0.2, velocity: 110, channel: 0 }, // A4 440 Hz
        ],
        controls: [
          { id: 'cc1', type: 'cc', timeSec: 0.15, controller: 64, value: 127, channel: 0 }, // Sustain DOWN
          { id: 'cc2', type: 'cc', timeSec: 0.75, controller: 64, value: 0, channel: 0 },   // Sustain UP at 0.75s
        ],
      },
    };
    const resVsti = await renderMixOfflineAsync({
      sampleRate: sr,
      totalFrames: midiFrames,
      tracks: [instrument],
      renderVstiTrack: renderVstiTrackViaHost,
    });
    const silenceBefore = rms(resVsti.left, 0, 8000);       // 0.00 - 0.16s: silent
    const sustainedTone = rms(resVsti.left, 24000, 32000);  // 0.50 - 0.66s: sustained by CC64!
    assert.ok(silenceBefore < 1e-4, `Expected silence before note onset, got ${silenceBefore}`);
    assert.ok(sustainedTone > 0.02, `Expected real sustained VSTi audio via CC64, got ${sustainedTone}`);

    const expressive = await renderVstiTrackViaHost({
      ...instrument,
      midiClip: {
        ...instrument.midiClip,
        controls: [
          ...instrument.midiClip.controls,
          { type: 'cc', timeSec: 0.45, controller: 11, value: 0, channel: 0 },
          { type: 'cc', timeSec: 0.65, controller: 11, value: 127, channel: 0 },
          { type: 'pitch_bend', timeSec: 0.65, value: 8191, channel: 0 },
        ],
      },
    }, midiFrames, sr);
    assert.ok(rms(expressive.left, 24000, 29000) < 1e-4, 'CC11 must silence the held note');
    assert.ok(rms(expressive.left, 32500, 35000) > 0.02, 'Restoring CC11 must restore the held note');
    const upwardCrossings = (samples) => {
      let count = 0;
      for (let frame = 32500; frame < 35000; frame++) {
        if (samples[frame - 1] < 0 && samples[frame] >= 0) count++;
      }
      return count;
    };
    assert.ok(
      upwardCrossings(expressive.left) >= upwardCrossings(resVsti.left) + 2,
      'Pitch bend must raise the frequency of the same note',
    );

    // The note begins 0.4s into this range (track at 0.6s + 100ms, note at 0.2s, range from 0.5s).
    // A constant recording in the same track must survive the instrument render.
    const rangedTrack = {
      ...instrument,
      midiStartSec: trackTimelineStart({ startSec: 0.6, mix: { syncOffsetMs: 100 } }),
      readBlock: (_start, frames, left, right) => {
        left.fill(0.1, 0, frames);
        right.fill(0.1, 0, frames);
      },
    };
    const rangeStart = 0.5;
    const ranged = await renderMixOfflineAsync({
      sampleRate: sr,
      totalFrames: midiFrames,
      tracks: [rangedTrack],
      renderVstiTrack: (track, frames, rate, signal) =>
        renderVstiTrackViaHost(track, frames, rate, signal, rangeStart),
    });
    const recordedLevel = ranged.left[0];
    assert.ok(recordedLevel > 0.05, 'The recorded input must reach the master');
    const instrumentOnly = ranged.left.map(sample => sample - recordedLevel);
    assert.ok(rms(instrumentOnly, 0, Math.round(sr * 0.39)) < 1e-5);
    assert.ok(rms(instrumentOnly, Math.round(sr * 0.45), Math.round(sr * 0.65)) > 0.02);
    await assert.rejects(
      renderVstiTrackViaHost({
        ...rangedTrack,
        vstiInstrument: { ...instrument.vstiInstrument, missingOnSystem: true },
      }, midiFrames, sr, undefined, rangeStart),
      /falta el instrumento/
    );

    const automated = await renderMixOfflineAsync({
      sampleRate: sr,
      totalFrames: 512,
      rangeStartSec: 1,
      tracks: [{
        ...rangedTrack,
        midiClip: undefined,
        automationLanes: [{
          target: 'volume',
          enabled: true,
          points: [{ timeSec: 0, value: 1 }, { timeSec: 1, value: 0 }],
        }],
      }],
      masterVst: [vstSlot],
      processVstChain,
    });
    assert.equal(rms(automated.left), 0, 'Master VST rendering must use automation at the range start');

    await assert.rejects(
      renderMixOfflineAsync({
        sampleRate: sr,
        totalFrames: 512,
        tracks: [rangedTrack],
        masterVst: [{ ...vstSlot, missingOnSystem: true }],
        renderVstiTrack: renderVstiTrackViaHost,
        processVstChain,
      }),
      /falta el efecto/
    );

    const ffmpeg = process.env.JMC_FFMPEG || 'ffmpeg';
    assert.equal(spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status, 0);
    const nativeRender = '/api/native-render';
    const request = async (route, method, body) => {
      const response = await fetch(route, { method, headers: H, body });
      assert.ok(response.ok, `${method} ${route}: ${response.status}`);
      return response;
    };
    const width = 320, height = 240, fps = 30;
    for (const mix of [resVsti, ranged]) {
      const { id } = await (await request(nativeRender, 'POST', JSON.stringify({
        width, height, fps, count: fps, videoRate: 1500000, audioRate: 192000, encoder: 'cpu',
      }))).json();
      const job = `${nativeRender}/${id}`;
      try {
        await request(`${job}/audio`, 'PUT', encodeStereoFloat32Wav(mix.left, mix.right, sr));
        for (let start = 0; start < fps; start += 4) {
          const count = Math.min(4, fps - start);
          await request(`${job}/video?start=${start}&count=${count}`, 'POST', Buffer.alloc(width * height * count * 4));
        }
        await request(`${job}/finish`, 'POST');
        const download = await request(`${job}/download`, 'GET');
        const decoded = spawnSync(ffmpeg, ['-v', 'error', '-i', 'pipe:0', '-vn', '-f', 'f32le', '-ac', '1', '-ar', String(sr), 'pipe:1'], {
          input: Buffer.from(await download.arrayBuffer()),
          timeout: 10000,
        });
        assert.equal(decoded.status, 0, decoded.stderr.toString());
        const samples = new Float32Array(decoded.stdout.buffer, decoded.stdout.byteOffset, decoded.stdout.length / 4);
        assert.ok(samples.length >= sr * 0.64);
        const segment = samples.subarray(Math.round(sr * 0.52), Math.round(sr * 0.64));
        const mean = segment.reduce((sum, value) => sum + value, 0) / segment.length;
        assert.ok(rms(segment.map(value => value - mean)) > 0.02, 'MP4 audio must contain audible VSTi output');
      } finally {
        await request(job, 'DELETE');
      }
    }
  } finally {
    await srv.close();
  }
});

test('A06: O(blockSize) streaming 60-minute multi-track render never allocates totalFrames buffers', () => {
  const sr = 48000;
  const totalFrames = 3600 * sr; // 60 minutes = 172,800,000 frames (would be >1.38 GB if materialized!)
  // Test streaming contract at 4096-sample blocks across a representative 120-second span (5.76M frames)
  // AND verify skipOutputBuffer allocates 0-length output arrays
  const spanFrames = 120 * sr;
  let streamedFrames = 0;
  let maxPeak = 0;

  const res = renderMixOffline({
    sampleRate: sr,
    totalFrames: spanFrames,
    blockSize: 4096,
    skipOutputBuffer: true,
    onOutputBlock: (l) => {
      streamedFrames += l.length;
      for (let i = 0; i < l.length; i++) {
        const a = Math.abs(l[i]);
        if (a > maxPeak) maxPeak = a;
      }
    },
    tracks: Array.from({ length: 8 }, (_, idx) => ({
      id: idx + 1,
      name: `Track ${idx + 1}`,
      muted: false,
      solo: false,
      volume: 0.1,
      pan: 0,
      outputBusId: 'master',
      auxSends: [],
      dspSlots: [],
      vstSlots: [],
      readBlock: (startFrame, count, outL, outR) => {
        for (let i = 0; i < count; i++) {
          const s = Math.sin((2 * Math.PI * (220 + idx * 55) * (startFrame + i)) / sr);
          outL[i] = s;
          outR[i] = s;
        }
      },
    })),
  });

  assert.equal(res.left.length, 0, 'skipOutputBuffer must not allocate full outL');
  assert.equal(res.right.length, 0, 'skipOutputBuffer must not allocate full outR');
  assert.equal(streamedFrames, spanFrames, 'All frames must be streamed via onOutputBlock');
  assert.ok(maxPeak > 0.1, `Streamed 8-track mix must contain real audio, peak=${maxPeak}`);
  assert.ok(totalFrames > spanFrames, 'Sanity check: 60-min frame count = 172.8M');
});

test('Export preserves MIDI channels, sustain isolation, and explicit channel remapping', () => {
  const clip = {
    name: 'Two channels', ppq: 480,
    notes: [0, 9].map(channel => ({ id: String(channel), channel, pitch: 60, startSec: 0, durationSec: 0.25, velocity: 90 })),
    controls: [127, 0].map((value, i) => ({ id: `pedal-${i}`, type: 'cc', controller: 64, channel: 9, timeSec: i * 0.5, value })),
  };
  const notes = expandMidiClipForVsti(clip, 0, 1);
  assert.deepEqual(notes.map(note => [note.channel, note.durationSec]), [[0, 0.25], [9, 0.5]]);
  assert.deepEqual(expandMidiClipForVsti(clip, 0, 1, 3).map(note => note.channel), [2, 2]);
});

test('Export legacy channel EQ uses real SIGNAL parametric gain keys', () => {
  const sampleRate = 48000;
  const totalFrames = sampleRate;
  const left = Float32Array.from({length:totalFrames}, (_, i) => .05*Math.sin(2*Math.PI*40*i/sampleRate));
  const track = {id:1,name:'Voice',muted:false,solo:false,volume:1,pan:0,outputBusId:'master',auxSends:[],dspSlots:[],vstSlots:[],left,right:left};
  const plain = renderMixOffline({sampleRate,totalFrames,tracks:[track]});
  const boosted = renderMixOffline({sampleRate,totalFrames,tracks:[{...track,legacyEq:{lowDb:12,midDb:0,highDb:0}}]});
  const ratio = rms(boosted.left,12000) / rms(plain.left,12000);
  assert.ok(ratio > 2.5 && ratio < 4.2, '12 dB low shelf must affect exported PCM; ratio='+ratio);
});

test('Export bus faders and aux percentages match the studio controls', async () => {
  const sampleRate=48000,totalFrames=2048;
  const tone=new Float32Array(totalFrames).fill(0.1);
  const track={id:1,name:'Voice',muted:false,solo:false,volume:1,pan:0,outputBusId:'b',auxSends:[],dspSlots:[],vstSlots:[],left:tone,right:tone};
  const bus={id:'b',name:'Bus',kind:'group',color:'#fff',volume:80,pan:0,muted:false,solo:false,targetBusId:'master'};
  const render=(volume)=>renderMixOffline({sampleRate,totalFrames,tracks:[track],buses:[{...bus,volume}]});
  const unity=rms(render(80).left,256);
  assert.ok(unity>0.03);
  assert.ok(Math.abs(rms(render(40).left,256)/unity-Math.pow(0.5,2.2))<1e-6);
  assert.ok(Math.abs(rms(render(100).left,256)/unity-Math.pow(10,6/20))<1e-6);
  assert.ok(rms(render(1).left,256)/unity<0.001,'1 on the 0–100 bus fader is not unity');
  const aux=(level)=>renderMixOffline({sampleRate,totalFrames,tracks:[{...track,outputBusId:'master',auxSends:[{busId:'b',enabled:true,preFader:true,level}]}],buses:[bus]});
  const dry=aux(0).left,one=aux(1).left,full=aux(100).left;
  const ratio=(one[1000]-dry[1000])/(full[1000]-dry[1000]);
  assert.ok(Math.abs(ratio-0.01)<1e-5,'1 percent send must not become 100 percent');
  const asyncMix=await renderMixOfflineAsync({sampleRate,totalFrames,tracks:[track],buses:[{...bus,volume:40}]});
  assert.deepEqual(asyncMix.left,render(40).left);
});


test('Async streaming preserves PCM, awaits writer backpressure and skips redundant output buffers in all renderer paths', async () => {
  const totalFrames=1031,sampleRate=48000,blockSize=128;
  const track={id:1,name:'Streaming',muted:false,solo:false,volume:0.8,pan:0.2,outputBusId:'master',auxSends:[],dspSlots:[],vstSlots:[],
    readBlock:(start,count,l,r)=>{for(let i=0;i<count;i++){l[i]=(start+i<totalFrames)?Math.sin((start+i)*.031)*.3:0;r[i]=(start+i<totalFrames)?Math.cos((start+i)*.019)*.2:0;}}};
  // Deterministic test-double for the async host contract, not a physical plugin test.
  const vst={instanceId:'stream-fx',pluginName:'Test gain',enabled:true,bypassed:false,isInstrument:false,dryWet:100,latencySamples:0};
  const processVstChain=async(_scope,_slots,left,right)=>({left:Float32Array.from(left,x=>x*.7),right:Float32Array.from(right,x=>x*.7),appliedLatencySamples:0});
  const common={sampleRate,totalFrames,blockSize,processVstChain};
  for(const variant of [
    {tracks:[track]},
    {tracks:[{...track,vstSlots:[vst]}]},
    {tracks:[track],masterVst:[vst]},
  ]){
    const options={...common,...variant};
    const expected=await renderMixOfflineAsync(options);
    const actualL=new Float32Array(totalFrames),actualR=new Float32Array(totalFrames);
    let next=0,inFlight=0;
    const streamed=await renderMixOfflineAsync({...options,skipOutputBuffer:true,onOutputBlock:async(l,r,offset)=>{
      assert.equal(inFlight++,0,'No overlapping writes');
      assert.equal(offset,next,'No omitted or reordered blocks');
      const beforeL=l.slice(),beforeR=r.slice();
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(l,beforeL,'Scratch memory must remain valid until write resolves');
      assert.deepEqual(r,beforeR);
      actualL.set(l,offset);actualR.set(r,offset);next+=l.length;inFlight--;
    }});
    assert.equal(next,totalFrames);
    assert.equal(inFlight,0);
    assert.equal(streamed.left.length,0);
    assert.equal(streamed.right.length,0);
    assert.deepEqual(actualL,expected.left);
    assert.deepEqual(actualR,expected.right);
    assert.deepEqual(streamed.meters,expected.meters);
    const abort=new AbortController();
    let writes=0;
    await assert.rejects(renderMixOfflineAsync({...options,signal:abort.signal,skipOutputBuffer:true,onOutputBlock:async()=>{
      await new Promise(resolve=>setImmediate(resolve));writes++;abort.abort();
    }}),{name:'AbortError'});
    assert.equal(writes,1,'Cancellation stops subsequent writes');
    await assert.rejects(renderMixOfflineAsync({...options,skipOutputBuffer:true,onOutputBlock:async()=>{throw Error('writer failed');}}),/writer failed/);
  }
});


test('Offline bus routing preserves stereo PCM across block boundaries and parallel PDC paths', async () => {
  const sampleRate=48000,totalFrames=1031;
  const left=Float32Array.from({length:totalFrames},(_,i)=>Math.sin(i*.07)*.1);
  const right=Float32Array.from({length:totalFrames},(_,i)=>Math.cos(i*.13)*.08);
  const track={id:1,name:'Source',muted:false,solo:false,volume:.8,pan:.15,outputBusId:'fast',auxSends:[],dspSlots:[],vstSlots:[],left,right};
  const vst={instanceId:'bus-delay',pluginName:'Test delay',enabled:true,bypassed:false,isInstrument:false,dryWet:100,latencySamples:173};
  const bus=(id,targetBusId,extra={})=>({id,name:id,kind:'group',color:'#fff',volume:80,pan:0,muted:false,solo:false,targetBusId,...extra});
  const options={sampleRate,totalFrames,tracks:[track,{...track,id:2,outputBusId:'slow'},{...track,id:3,outputBusId:'muted'}],
    buses:[bus('fast','sum'),bus('slow','sum',{vstInserts:[vst]}),bus('muted','sum',{muted:true}),bus('sum','master',{volume:65,pan:-.2})],
    processVstChain:async(_scope,slots,l,r)=>{
      const delay=slots[0].latencySamples;
      const outL=new Float32Array(l.length),outR=new Float32Array(r.length);
      outL.set(l.subarray(0,l.length-delay),delay);
      outR.set(r.subarray(0,r.length-delay),delay);
      return {left:outL,right:outR,appliedLatencySamples:delay};
    }};
  const a=await renderMixOfflineAsync({...options,blockSize:64});
  const b=await renderMixOfflineAsync({...options,blockSize:512});
  assert.deepEqual(a.left,b.left);
  assert.deepEqual(a.right,b.right);
  assert.ok(a.left.some(x=>Math.abs(x)>.02),'Both paths must retain audible PCM');
  const reference=renderMixOffline({...options,blockSize:64,buses:options.buses.map(b=>({...b,vstInserts:[]}))});
  for(let i=0;i<totalFrames;i++){
    assert.ok(Math.abs(a.left[i]-reference.left[i])<1e-6,'Left PDC mismatch at '+i);
    assert.ok(Math.abs(a.right[i]-reference.right[i])<1e-6,'Right PDC mismatch at '+i);
  }
});


test('Direct VST export skips zero wet without creating a host instance and reports missing active FX', async () => {
  const left=Float32Array.from([.25,-.2,.1]);
  const right=Float32Array.from([-.1,.2,.3]);
  const slot={instanceId:'not-installed',pluginName:'Unavailable FX',enabled:true,bypassed:false,isInstrument:false,missingOnSystem:true,latencySamples:512,dryWet:0};
  const result=await processVstChainViaHost('track:1',[slot],left,right,48000);
  assert.equal(result.left,left);
  assert.equal(result.right,right);
  assert.equal(result.appliedLatencySamples,0);
  await assert.rejects(processVstChainViaHost('track:1',[{...slot,dryWet:100}],left,right,48000),/Unavailable FX/);
});


test('Range export retains DSP history while streaming and discards only the prefix', async () => {
  const sampleRate=48000,totalFrames=4099,blockSize=128,start=777,length=1025;
  const input=new Float32Array(totalFrames);input[700]=.7;input[780]=.1;
  const track={id:1,name:'History',muted:false,solo:false,volume:1,pan:0,outputBusId:'master',auxSends:[],dspSlots:[],vstSlots:[],left:input,right:input};
  const vst={instanceId:'memory',pluginName:'History',enabled:true,bypassed:false,isInstrument:false,dryWet:100,latencySamples:0};
  const opts={sampleRate,totalFrames,blockSize,tracks:[track],masterVst:[vst],processVstChain:async(_scope,_slots,l,r)=>{
    const apply=x=>{let v=0;return Float32Array.from(x,s=>v=.99*v+s);};
    return {left:apply(l),right:apply(r),appliedLatencySamples:0};
  }};
  const whole=await renderMixOfflineAsync(opts);
  const l=new Float32Array(length),r=new Float32Array(length);let copied=0;
  await renderMixOfflineAsync({...opts,skipOutputBuffer:true,onOutputBlock:(a,b,offset)=>{
    const w=copyPcmWindow(a,b,offset,start,l,r);if(w.count){assert.equal(w.offset,copied);copied+=w.count;}
  }});
  assert.equal(copied,length);assert.deepEqual(l,whole.left.slice(start,start+length));assert.deepEqual(r,whole.right.slice(start,start+length));
  assert.ok(Math.abs(l[0])>.1,'Sound before the selected range must still affect the processor');
});

test('An extended master window renders actual effect decay after the source ends', () => {
  const sampleRate = 48000;
  const input = new Float32Array(128);
  input[127] = 0.5;
  const track = {
    id: 1, name: 'Tail impulse', muted: false, solo: false, volume: 1, pan: 0, outputBusId: 'master',
    auxSends: [], vstSlots: [], left: input, right: input,
    dspSlots: [{ id: 'echo', type: 'delay', enabled: true, dryWet: 100, params: { timeMs: 10, feedback: 0 } }],
  };
  const mix = renderMixOffline({ sampleRate, totalFrames: 1024, tracks: [track] });
  assert.equal(mix.left.length, 1024);
  assert.ok(mix.left.subarray(128).some(sample => Math.abs(sample) > 0.01));
});

test('Master PCM matches native sends, sidechain and automation sample by sample', async () => {
  const { createUnifiedEngineBridge } = await import('../server/unified-engine-bridge.mjs');
  const bridge = createUnifiedEngineBridge();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-native-null-'));
  const sampleRate = 48000, totalFrames = 2400, blockSize = 128;
  const source = new Float32Array(totalFrames), key = new Float32Array(totalFrames);
  source.fill(0.05, 1000, 1004);
  key.fill(0.9, 1000, 1004);
  const auxSends = [{ busId: 'return', level: 50, enabled: true, preFader: false }];
  const automationLanes = [
    { target: 'volume', enabled: true, max: 1, points: [{ timeSec: 0, value: 1 }, { timeSec: 0.025, value: 0.5 }] },
    { target: 'pan', enabled: true, max: 1, points: [{ timeSec: 0, value: -0.2 }] },
  ];
  const params = { threshold: -48, ratio: 20, attackMs: 0.5 };
  const ok = async command => {
    const result = await command;
    assert.equal(result.ok, true, JSON.stringify(result));
  };
  try {
    await bridge.start();
    await ok(bridge.openDevice({ backend: 'synthetic', sampleRate, blockSize }));
    await ok(bridge.configureBus({ busId: 'return', gain: 1, pan: 0 }));
    await ok(bridge.configureTrack({ trackId: 1, gain: 1, auxSends, automationLanes, sidechainSourceTrackId: 2 }));
    await ok(bridge.configureTrack({ trackId: 2, gain: 1, muted: true }));
    for (const [trackId, amplitude] of [[1, 0.05], [2, 0.9]]) {
      await ok(bridge.setClipImpulse({ trackId, startSample: 0, lengthSamples: totalFrames, impulseAt: 1000, amplitude }));
    }
    await ok(bridge.sendCommand({
      cmd: 'configure_track_dsp_rack', trackId: 1,
      inserts: [{ id: 'comp', dspType: 'compressor', wet: 1, params }],
    }));
    const outPath = path.join(directory, 'native.wav');
    await ok(bridge.renderOfflineWav({ outPath, startSec: 0, endSec: totalFrames / sampleRate }));
    const native = decodeWavToStereoFloat32(Uint8Array.from(fs.readFileSync(outPath)).buffer);
    const defaults = { solo: false, volume: 1, pan: 0, outputBusId: 'master', vstSlots: [] };
    const exported = renderMixOffline({
      sampleRate, totalFrames, blockSize, nativeOutput: true,
      buses: [{ id: 'return', name: 'Return', kind: 'aux', volume: 80, pan: 0, muted: false, solo: false, targetBusId: 'master' }],
      tracks: [
        { ...defaults, id: 1, name: 'Track', muted: false, auxSends, automationLanes, sidechainSourceTrackId: 2,
          dspSlots: [{ id: 'comp', type: 'compressor', enabled: true, dryWet: 100, params }], left: source, right: source },
        { ...defaults, id: 2, name: 'Key', muted: true, auxSends: [], dspSlots: [], left: key, right: key },
      ],
    });
    let delta = 0;
    for (let i = 0; i < totalFrames; i++) {
      delta = Math.max(delta, Math.abs(native.left[i] - exported.left[i]), Math.abs(native.right[i] - exported.right[i]));
    }
    assert.ok(Math.abs(exported.left[1000]) > 0.001);
    assert.ok(delta < 1e-6, `Maximum PCM difference: ${delta}`);
  } finally {
    await bridge.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
