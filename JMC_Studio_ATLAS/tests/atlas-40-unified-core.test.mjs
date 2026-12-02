/**
 * ATLAS 4.0.0 Unified Core Verification Suite [Tier: CI_INTEGRATION].
 *
 * Verifies:
 *  - Separated formal clocks (deviceSamplePos strictly monotonic while projectSamplePos seeks/loops)
 *  - Persistent Group Buses (cycle detection, mute/gain, zero double-summing into Master)
 *  - Real WAV clip loading (`load_audio_clip`) and offline WAV bounce fidelity
 *  - Strict physical input validation (`invalidInput: true` for out-of-range channel, no fallback)
 *  - Honest physical backend rejection on non-Windows OS (zero silent fallback to synthetic)
 *  - Clean `/api/desktop/shutdown` in studio.mjs (no premature 300ms exit) & Diagnostico_ATLAS.cmd
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUnifiedEngineBridge } from '../server/unified-engine-bridge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, '..');

function writeTestWav16(filePath, sampleRate, samples) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

function readWavFloat32Peak(filePath) {
  const buf = fs.readFileSync(filePath);
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const sz = buf.readUInt32LE(offset + 4);
    if (id === 'data') {
      const start = offset + 8;
      let peak = 0;
      for (let i = 0; i + 4 <= sz && start + i + 4 <= buf.length; i += 4) {
        const s = Math.abs(buf.readFloatLE(start + i));
        if (s > peak) peak = s;
      }
      return peak;
    }
    offset += 8 + sz + (sz & 1);
  }
  return 0;
}

test('[CI_INTEGRATION] ATLAS 4.0: Separated clocks, Group Buses (cycle check + zero double-sum), WAV clip, invalid input, and honest physical backend error', async () => {
  const bridge = createUnifiedEngineBridge();
  assert.equal(bridge.isAvailable(), true, 'jmc-audio-engine binary must exist');

  await bridge.start();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas40-'));
  try {
    // 1. On Linux, physical ASIO/WASAPI MUST fail explicitly with zero silent fallback to synthetic
    if (process.platform !== 'win32') {
      const asioRes = await bridge.openDevice({ backend: 'asio', sampleRate: 48000, blockSize: 128 });
      assert.equal(asioRes.ok, false, 'ASIO on Linux must return ok:false without synthetic fallback');
      assert.ok(asioRes.error && asioRes.error.length > 5, 'ASIO failure must return a real error message');
    }

    // 2. Open synthetic CI harness explicitly
    const openRes = await bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128, inputChannels: 4 });
    assert.equal(openRes.ok, true);
    assert.equal(openRes.isPhysical, false, 'Synthetic backend must honestly report isPhysical === false');

    // 3. Separated clocks: deviceSamplePos advances monotonically while projectSamplePos stays at seeked value when stopped
    await bridge.transportStop();
    await bridge.transportSeek(12000);
    const st1 = await bridge.getStatus();
    await new Promise((r) => setTimeout(r, 80));
    const st2 = await bridge.getStatus();
    assert.ok(st2.deviceSamplePos > st1.deviceSamplePos, 'deviceSamplePos must advance monotonically even when stopped');
    assert.equal(st2.projectSamplePos, 12000, 'projectSamplePos must remain at 12000 when stopped');
    assert.ok(st2.clockEpoch >= 1, 'clockEpoch must be >= 1');

    // 4. Group Buses: cycle detection & zero double-summing
    assert.equal((await bridge.configureBus({ busId: 'bus-drums', name: 'Drums', outputBusId: '', gain: 1.0 })).ok, true);
    assert.equal((await bridge.configureBus({ busId: 'bus-sub', name: 'Sub', outputBusId: 'bus-drums', gain: 1.0 })).ok, true);
    const cycleRes = await bridge.configureBus({ busId: 'bus-drums', name: 'Drums', outputBusId: 'bus-sub', gain: 1.0 });
    assert.equal(cycleRes.ok, false, 'Bus routing cycle must be rejected');

    // Load real WAV clip (0.5 amplitude sine) into Track 1 routed EXCLUSIVELY to bus-drums
    const clipWav = path.join(tmpDir, 'sine.wav');
    const sine = new Float32Array(4800);
    for (let i = 0; i < sine.length; i++) sine[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48000);
    writeTestWav16(clipWav, 48000, sine);

    await bridge.configureTrack({ trackId: 1, kind: 'audio', outputBusId: 'bus-drums', gain: 1.0, muted: false });
    const loadRes = await bridge.loadAudioClip({ trackId: 1, clipId: 'c1', wavPath: clipWav, startSample: 0, gain: 1.0, clearExisting: true });
    assert.equal(loadRes.ok, true, `load_audio_clip failed: ${loadRes.error}`);

    // Mute bus-drums -> Master offline bounce MUST be completely silent (proving ZERO double-summing!)
    await bridge.configureBus({ busId: 'bus-drums', name: 'Drums', outputBusId: '', muted: true, gain: 1.0 });
    const mutedWav = path.join(tmpDir, 'muted-bus.wav');
    assert.equal((await bridge.renderOfflineWav({ outPath: mutedWav, startSec: 0, endSec: 0.1 })).ok, true);
    assert.equal(readWavFloat32Peak(mutedWav), 0, 'Muted group bus must produce 0.0 peak (zero double-summing into Master)');

    // Unmute bus-drums -> Master offline bounce MUST contain the WAV signal
    await bridge.configureBus({ busId: 'bus-drums', name: 'Drums', outputBusId: '', muted: false, gain: 1.0 });
    const activeWav = path.join(tmpDir, 'active-bus.wav');
    assert.equal((await bridge.renderOfflineWav({ outPath: activeWav, startSec: 0, endSec: 0.1 })).ok, true);
    const peak = readWavFloat32Peak(activeWav);
    assert.ok(peak > 0.20 && peak < 0.55, `Expected WAV clip through bus peak ~0.25 (track+bus pan law), got ${peak}`);

    // 5. Strict physical input validation: requesting channel 99 on 4-channel device sets invalidInput === true
    await bridge.configureTrack({ trackId: 2, kind: 'audio', inputEnabled: true, stereo: false, chL: 99, monitorEnabled: true });
    await new Promise((r) => setTimeout(r, 60));
    const stInvalid = await bridge.getStatus();
    const tr2 = stInvalid.tracks.find((t) => t.trackId === 2);
    assert.equal(tr2?.invalidInput, true, 'Out-of-range physical input channel must flag invalidInput === true');
  } finally {
    await bridge.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[CI_INTEGRATION] ATLAS 4.0: Clean shutdown in studio.mjs (no premature 300ms exit) and Diagnostico_ATLAS.cmd exists', () => {
  const studioMjs = fs.readFileSync(path.join(APP_ROOT, 'server', 'studio.mjs'), 'utf8');
  assert.ok(!studioMjs.includes('setTimeout(()=>process.exit(0),300)'), 'Premature 300ms exit must be removed from /api/desktop/shutdown');
  assert.ok(studioMjs.includes('Promise.allSettled(tasks.map'), '/api/desktop/shutdown must await all subsystems cleanly');
  assert.equal(fs.existsSync(path.join(APP_ROOT, 'Diagnostico_ATLAS.cmd')), true, 'Diagnostico_ATLAS.cmd must exist');
});
