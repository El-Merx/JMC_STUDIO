// Ejecutar desde la raíz del repositorio después de compilar el motor Linux.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createUnifiedEngineBridge } from '../../JMC_Studio_ATLAS/server/unified-engine-bridge.mjs';

const bundles = new URL('../../JMC_Studio_ATLAS/native/vst3/bundles/', import.meta.url).pathname;
const check = async (request) => {
  const result = await request;
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
};

async function impulseScenario() {
  const bridge = createUnifiedEngineBridge();
  const dir = await mkdtemp(join(tmpdir(), 'atlas-audit-pcm-'));
  try {
    await bridge.start();
    await check(bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128 }));
    for (const [trackId, sample, amplitude] of [[1, 400, 0.6], [2, 800, 0.4]]) {
      await check(bridge.configureTrack({ trackId, kind: 'audio', gain: 1, pan: 0 }));
      await check(bridge.setClipImpulse({ trackId, startSample: 0, lengthSamples: 4800, impulseAt: sample, amplitude }));
    }
    async function samples(name) {
      const outPath = join(dir, name + '.wav');
      await check(bridge.renderOfflineWav({ outPath, startSec: 0, endSec: 0.1 }));
      const data = await readFile(outPath);
      assert.equal(data.toString('ascii', 0, 4), 'RIFF');
      assert.equal(data.readUInt16LE(20), 3);
      assert.equal(data.readUInt16LE(22), 2);
      const offset = data.indexOf('data', 12) + 8;
      assert.ok(offset >= 20);
      return [400, 800].map((sample) => data.readFloatLE(offset + sample * 8));
    }
    const staged = await samples('staged');
    // Reconfigurar solamente la pista de acompañamiento deja intacto el clip objetivo.
    await check(bridge.configureTrack({ trackId: 2, kind: 'audio', gain: 1, pan: 0 }));
    const omitted = await samples('omitted');
    await check(bridge.clearAudioClips(1));
    const cleared = await samples('cleared');
    assert.ok(staged[0] > 0.1 && staged[1] > 0.1);
    assert.deepEqual(omitted, staged);
    assert.deepEqual(cleared, [0, staged[1]]);
    assert.ok((await bridge.getStatus()).tracks.some((track) => track.trackId === 1));
    return { staged, omitted, cleared, samples: [400, 800], sampleRate: 48000 };
  } finally {
    await bridge.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

async function measure(blockSize, instruments) {
  const bridge = createUnifiedEngineBridge();
  try {
    await bridge.start();
    await check(bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize }));
    for (let trackId = 1; trackId <= instruments; trackId++) {
      await check(bridge.configureTrack({ trackId, kind: 'instrument', gain: 0.1 }));
      await check(bridge.loadPlugin({ trackId, isInstrument: true, path: join(bundles, 'JMC_Reference_PolySynth.vst3'), classIndex: 0 }));
      const notes = Array.from({ length: 8 }, (_, voice) => ({
        startSample: 256, endSample: 192000, channel: 0, pitch: 44 + voice * 2, velocity: 0.7,
      }));
      await check(bridge.setClipMidi({ trackId, notes }));
    }
    if (instruments) {
      await check(bridge.configureTrack({ trackId: 100, kind: 'audio', inputEnabled: true, monitorEnabled: true, gain: 0.2, chL: 0, chR: 0 }));
      await check(bridge.setSyntheticSignal({ channel: 0, freqHz: 440, amplitude: 0.1 }));
      await check(bridge.loadPlugin({ trackId: 100, isInstrument: false, slot: 0, path: join(bundles, 'JMC_Reference_ChannelFX.vst3'), classIndex: 0 }));
    }
    await check(bridge.transportPlay());
    await delay(200);
    const before = await bridge.getStatus();
    await delay(1400);
    const after = await bridge.getStatus();
    assert.ok(after.callbacksProcessed > before.callbacksProcessed);
    if (instruments) {
      assert.ok(after.tracks.filter((track) => track.trackId <= instruments).every((track) => track.vstDiag.audioProduced));
      assert.ok(after.tracks.find((track) => track.trackId === 100).preFxPeakL > 0);
    }
    return { blockSize, effectiveBlockSize: after.blockSize, instruments, inserts: Number(instruments > 0),
      periodMs: blockSize / 48, p99BlockMs: after.p99BlockMs,
      callbacks: after.callbacksProcessed - before.callbacksProcessed, xruns: after.xruns - before.xruns,
      overruns: after.overruns - before.overruns, pdcSamples: after.maxGraphLatencySamples };
  } finally {
    await bridge.stop();
  }
}

const result = { pcm: await impulseScenario(), load: [] };
for (const blockSize of [64, 128, 256, 512]) {
  for (const instruments of [0, 3, 12]) result.load.push(await measure(blockSize, instruments));
}
console.log(JSON.stringify(result, null, 2));
