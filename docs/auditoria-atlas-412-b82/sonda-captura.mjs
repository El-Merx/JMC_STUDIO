// Escenario sintético de auditoría. Ejecutar con el motor Linux y FFmpeg disponibles.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createUnifiedEngineBridge } from '../../JMC_Studio_ATLAS/server/unified-engine-bridge.mjs';

const bundles = fileURLToPath(new URL('../../JMC_Studio_ATLAS/native/vst3/bundles/', import.meta.url));
const durationSec = 4;
const midiNotesPerTrack = Number(process.env.JMC_AUDIT_MIDI_NOTES || 0);
const requestedBlock = Number(process.env.JMC_AUDIT_BLOCK || 0);
const repetitions = Number(process.env.JMC_AUDIT_REPETITIONS || 1);
const ffmpeg = process.env.JMC_FFMPEG || 'ffmpeg';
const ffprobe = process.env.JMC_FFPROBE || 'ffprobe';

async function expectOk(operation) {
  const result = await operation;
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

function run(command, args, signal) {
  const child = spawn(command, args, { signal, stdio: ['ignore', 'pipe', 'pipe'] });
  let error = '';
  let output = '';
  child.stderr.on('data', chunk => { error += chunk; });
  child.stdout.on('data', chunk => { output += chunk; });
  return once(child, 'close').then(([code]) => {
    assert.equal(code, 0, error);
    return output;
  });
}

function linuxCpu(text) {
  // Comm may include spaces or parentheses. Fields following it begin at field 3.
  const fields = text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/);
  return Number(fields[11]) + Number(fields[12]);
}

async function resources(pid) {
  const [stat, status] = await Promise.all([
    readFile(`/proc/${pid}/stat`, 'utf8'),
    readFile(`/proc/${pid}/status`, 'utf8'),
  ]);
  return { cpuTicks: linuxCpu(stat), rssKiB: Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]) };
}

async function capture(blockSize, video) {
  const directory = await mkdtemp(join(tmpdir(), 'atlas-audit-av-'));
  const bridge = createUnifiedEngineBridge({ binaryPath: process.env.JMC_AUDIT_ENGINE });
  const controller = new AbortController();
  let encoding;
  try {
    await bridge.start();
    await expectOk(bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize }));
    for (const trackId of [1, 2, 3]) {
      await expectOk(bridge.configureTrack({ trackId, kind: 'instrument', gain: 0.15, monitorEnabled: true }));
      await expectOk(bridge.loadPlugin({ trackId, isInstrument: true, path: join(bundles, 'JMC_Reference_PolySynth.vst3'), classIndex: 0 }));
      if (midiNotesPerTrack > 0) {
        const notes = Array.from({ length: midiNotesPerTrack }, (_, i) => ({
          startSample: 480000 + i * 2400,
          endSample: 481800 + i * 2400,
          channel: 0, pitch: 48 + i % 24, velocity: 0.3,
        }));
        await expectOk(bridge.setClipMidi({ trackId, notes }));
      }
      for (let note = 0; note < 8; note++) {
        await expectOk(bridge.sendMidi({ trackId, kind: 'noteOn', data1: 42 + note * 2, value: 0.7 }));
      }
    }
    await expectOk(bridge.configureTrack({ trackId: 4, kind: 'audio', inputEnabled: true, chL: 0, chR: 0, monitorEnabled: true, recArmed: true }));
    await expectOk(bridge.loadPlugin({ trackId: 4, isInstrument: false, path: join(bundles, 'JMC_Reference_ChannelFX.vst3'), classIndex: 0 }));
    await expectOk(bridge.setSyntheticSignal({ channel: 0, freqHz: 440, amplitude: 0.3 }));
    const videoPath = join(directory, 'synthetic-video.mp4');
    await expectOk(bridge.startRecordingAt(0, directory));
    const pre = await bridge.getStatus();
    const start = await resources(bridge.getPid());
    if (video) {
      encoding = run(ffmpeg, ['-v','error','-threads','2','-re','-f','lavfi','-i',
        'testsrc2=size=1280x720:rate=30','-t',String(durationSec),'-c:v','libx264',
        '-preset','veryfast','-threads','2',videoPath], controller.signal);
    }
    await Promise.all([delay(durationSec * 1000), encoding]);
    const stop = await resources(bridge.getPid());
    const post = await bridge.getStatus();
    const take = await expectOk(bridge.stopRecording());
    assert.equal(post.blockSize, blockSize);
    assert.equal(post.sampleRate, 48000);
    assert.equal(post.maxGraphLatencySamples, 64);
    assert.equal(post.tracks.filter(track => track.trackId <= 3 && track.vstDiag.audioProduced).length, 3);
    assert.ok(post.tracks.find(track => track.trackId === 4).preFxPeakL > 0);
    assert.equal(take.files.length, 1);
    const file = take.files[0];
    const wav = await readFile(file.filePath);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt16LE(20), 3);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt32LE(24), 48000);
    assert.equal(wav.readUInt32LE(40), wav.length - 44);
    assert.equal(wav.length, 44 + file.framesWritten * 4);
    assert.ok(file.framesWritten > 48000 * durationSec * 0.8);
    const peak = Array.from({ length: 480 }, (_, sample) => Math.abs(wav.readFloatLE(44 + sample * 4))).reduce((a, b) => Math.max(a, b));
    assert.ok(peak > 0.25 && peak < 0.31, `Unexpected peak: ${peak}`);
    let videoFrames = 0;
    if (video) {
      videoFrames = Number((await run(ffprobe, ['-v','error','-select_streams','v:0','-show_entries',
        'stream=nb_frames','-of','csv=p=0',videoPath], controller.signal)).trim());
      assert.equal(videoFrames, durationSec * 30);
    }
    return { blockSize, videoEncoding: video, videoFrames, framesWritten: file.framesWritten,
      periodMs: blockSize / 48, p99BlockMs: post.p99BlockMs,
      xruns: post.xruns - pre.xruns, overruns: file.overruns,
      callbacks: post.callbacksProcessed - pre.callbacksProcessed,
      skipped: post.callbacksSkipped === undefined ? null : post.callbacksSkipped - pre.callbacksSkipped,
      pdcSamples: post.maxGraphLatencySamples,
      engineCpuTicks: stop.cpuTicks - start.cpuTicks, engineRssKiB: stop.rssKiB };
  } finally {
    controller.abort();
    if (encoding) await encoding.catch(() => {});
    await bridge.stop();
    await rm(directory, { recursive: true, force: true });
  }
}

const results = [];
for (let repeat = 0; repeat < repetitions; repeat++) {
  for (const blockSize of requestedBlock ? [requestedBlock] : [64, 128, 256, 512]) {
    for (const video of [false, true]) results.push(await capture(blockSize, video));
  }
}
console.log(JSON.stringify({ durationSec, sampleRate: 48000, instruments: 3, effects: 1, midiNotesPerTrack, results }, null, 2));
