import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, '..');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeStereoSineWav(hz, frames, amp = 0.5, sr = 48000) {
  const buf = Buffer.alloc(44 + frames * 8);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + frames * 8, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(3, 20); buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 8, 28); buf.writeUInt16LE(8, 32); buf.writeUInt16LE(32, 34);
  buf.write('data', 36); buf.writeUInt32LE(frames * 8, 40);
  for (let i = 0; i < frames; i++) {
    const s = amp * Math.sin((2 * Math.PI * hz * i) / sr);
    buf.writeFloatLE(s, 44 + i * 8);
    buf.writeFloatLE(s, 48 + i * 8);
  }
  return buf;
}

function measureWavFloat32Peak(buf) {
  const ch = buf.readUInt16LE(22);
  const dataBytes = buf.readUInt32LE(40);
  const frames = Math.floor(dataBytes / (4 * ch));
  let pk = 0;
  for (let i = Math.min(2000, frames); i < Math.max(0, frames - 500); i++) {
    const v = Math.abs(buf.readFloatLE(44 + i * 4 * ch));
    if (v > pk) pk = v;
  }
  return pk;
}

function zeroCrossHzFloat32Mono(buf) {
  const sr = buf.readUInt32LE(24);
  const frames = Math.floor(buf.readUInt32LE(40) / 4);
  let zc = 0;
  const from = Math.floor(sr * 0.05);
  const to = Math.max(from + 10, frames - Math.floor(sr * 0.05));
  for (let i = from + 1; i < to; i++) {
    const a = buf.readFloatLE(44 + (i - 1) * 4);
    const b = buf.readFloatLE(44 + i * 4);
    if (a < 0 && b >= 0) zc++;
  }
  return zc / ((to - from) / sr);
}

test('E2E Full Integration against live studio.mjs: VST3/VSTi lifecycle + allowlist, SIGNAL CORE multichannel recording, SQLite 3.0.1 migration & .jmcp', { timeout: 60000 }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'jmc-e2e-full-'));
  const listener = net.createServer();
  await new Promise((r) => listener.listen(0, '127.0.0.1', r));
  const port = listener.address().port;
  await new Promise((r) => listener.close(r));

  const child = spawn(process.execPath, [path.join(rootDir, 'server', 'studio.mjs')], {
    cwd: rootDir,
    env: {
      ...process.env,
      JMC_ATLAS_PORT: String(port),
      JMC_DESKTOP_TOKEN: 'e2e-secret-token',
      JMC_STEMS_DIR: path.join(tmp, 'stems'),
      JMC_LIBRARY_DIR: path.join(tmp, 'library'),
      JMC_MODELS_DIR: path.join(tmp, 'models'),
      JMC_ALLOW_FAULT_PLUGIN: '0',
    },
    stdio: 'ignore',
  });

  const base = `http://127.0.0.1:${port}`;
  const H = { 'x-jmc-studio': '1' };

  try {
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`${base}/api/desktop/status`);
        if (r.ok) { ready = true; break; }
      } catch { /* wait */ }
      await wait(100);
    }
    assert.equal(ready, true, 'studio.mjs started');

    // === 1. E2E I3: SIGNAL HOST VST3 / VSTi ===
    const scanRes = await (await fetch(`${base}/api/vst3/scan`, { headers: H })).json();
    assert.equal(scanRes.ok, true);
    const allNames = scanRes.plugins.flatMap((p) => (p.classes || []).map((c) => ({ path: p.path, ...c })));
    const fxEntry = allNames.find((c) => c.name.includes('ChannelFX'));
    const synthEntry = allNames.find((c) => c.name.includes('PolySynth'));
    assert.ok(fxEntry, 'ChannelFX discovered');
    assert.ok(synthEntry, 'PolySynth discovered');
    // QA fault plugin must NOT appear in normal user scan
    assert.equal(allNames.some((c) => c.name.includes('Fault')), false, 'Fault plugin hidden from user scan');

    // Security: arbitrary path outside allowed roots must be rejected with 403
    const evilRes = await fetch(`${base}/api/vst3/instances`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginPath: '/tmp/untrusted.vst3', classIndex: 0 }),
    });
    assert.equal(evilRes.status, 403);

    // Create ChannelFX instance, set -6.02 dB gain, process real WAV, verify halved amplitude + PDC
    const instRes = await (await fetch(`${base}/api/vst3/instances`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginPath: fxEntry.path, classIndex: fxEntry.index, trackId: 1 }),
    })).json();
    assert.equal(instRes.ok, true);
    const fxId = instRes.instance.instanceId;
    assert.equal(instRes.instance.latencySamples, 64);

    await fetch(`${base}/api/vst3/instances/${fxId}/params`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { 0: -6.0206 } }),
    });

    const sineWav = makeStereoSineWav(440, 24000, 0.5, 48000);
    const procResp = await fetch(`${base}/api/vst3/instances/${fxId}/render?sr=48000&compensate=1`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'audio/wav' },
      body: sineWav,
    });
    assert.equal(procResp.status, 200);
    assert.equal(procResp.headers.get('X-JMC-VST3-Latency'), '64');
    const procBuf = Buffer.from(await procResp.arrayBuffer());
    const procPeak = measureWavFloat32Peak(procBuf);
    assert.ok(Math.abs(procPeak - 0.25) < 0.015, `expected -6 dB peak ~0.25, got ${procPeak}`);

    // Bypass restores original amplitude
    await fetch(`${base}/api/vst3/instances/${fxId}/params`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bypassed: true }),
    });
    const byResp = await fetch(`${base}/api/vst3/instances/${fxId}/render?sr=48000`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'audio/wav' },
      body: sineWav,
    });
    assert.equal(byResp.headers.get('X-JMC-VST3-Bypassed'), '1');
    const byPeak = measureWavFloat32Peak(Buffer.from(await byResp.arrayBuffer()));
    assert.ok(Math.abs(byPeak - 0.5) < 0.01, `bypass peak ~0.5, got ${byPeak}`);

    // Create PolySynth VSTi instance and render MIDI chord
    const synInst = await (await fetch(`${base}/api/vst3/instances`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginPath: synthEntry.path, classIndex: synthEntry.index, trackId: 2, params: { 1: 0, 2: 1 } }),
    })).json();
    assert.equal(synInst.instance.instrument, true);
    const synRender = await fetch(`${base}/api/vst3/instances/${synInst.instance.instanceId}/render`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        durationSec: 0.6,
        sampleRate: 48000,
        midiNotes: [
          { startSec: 0.05, durationSec: 0.4, pitch: 60, velocity: 0.9 },
          { startSec: 0.05, durationSec: 0.4, pitch: 64, velocity: 0.9 },
          { startSec: 0.05, durationSec: 0.4, pitch: 67, velocity: 0.9 },
        ],
      }),
    });
    assert.equal(synRender.status, 200);
    const synPeak = Number(synRender.headers.get('X-JMC-VST3-Peak'));
    assert.ok(synPeak > 0.05, `VSTi rendered audible triad (peak ${synPeak})`);

    // === 2. E2E I1: SIGNAL CORE Multichannel Recording ===
    const devRes = await (await fetch(`${base}/api/signal/devices`, { headers: H })).json();
    assert.equal(devRes.ok, true);

    const startRes = await (await fetch(`${base}/api/signal/record/start`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ backend: 'synthetic', arm: [0, 3], sampleRate: 48000, format: 'float32', realtime: true }),
    })).json();
    assert.equal(startRes.ok, true);
    const recId = startRes.sessionId;

    // Conflicting second recording must be rejected with 409
    const conflict = await fetch(`${base}/api/signal/record/start`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ backend: 'synthetic', arm: [0] }),
    });
    assert.equal(conflict.status, 409);

    await wait(500);
    const stopRes = await (await fetch(`${base}/api/signal/record/${recId}/stop`, { method: 'POST', headers: H })).json();
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.result.overrunFrames, 0);
    assert.equal(stopRes.result.files.length, 2);

    const ch0Buf = Buffer.from(await (await fetch(`${base}/api/signal/record/${recId}/channel/0`, { headers: H })).arrayBuffer());
    const ch3Buf = Buffer.from(await (await fetch(`${base}/api/signal/record/${recId}/channel/3`, { headers: H })).arrayBuffer());
    const hz0 = zeroCrossHzFloat32Mono(ch0Buf);
    const hz3 = zeroCrossHzFloat32Mono(ch3Buf);
    assert.ok(Math.abs(hz0 - 110) < 10, `ch0=${hz0} Hz`);
    assert.ok(Math.abs(hz3 - 440) < 15, `ch3=${hz3} Hz`);
    await fetch(`${base}/api/signal/record/${recId}`, { method: 'DELETE', headers: H });

    // === 3. E2E I4: SQLite 3.0.1/3.1.0 Migration & Portable .jmcp Round-Trip ===
    const legacyRecord = {
      schemaVersion: 1,
      id: 'legacy-301-proj',
      name: 'Canción Beta 3.0.1',
      updatedAt: Date.now() - 86400000,
      template: 4,
      aspectRatio: '16:9',
      metronome: { bpm: 108, beatsPerBar: 4 },
      tracks: [{ id: 1, name: 'Voz Principal', durationSec: 12.5 }],
    };
    const migRes = await (await fetch(`${base}/api/storage/migrate-idb`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        record: legacyRecord,
        mediaEntries: [{ trackId: 1, originalName: 'voz.wav', mimeType: 'audio/wav', base64: sineWav.toString('base64') }],
      }),
    })).json();
    assert.ok(migRes.project || migRes.projectId, 'legacy 3.0.1 project migrated to SQLite');

    const bundleResp = await fetch(`${base}/api/storage/projects/legacy-301-proj/bundle`, { headers: H });
    assert.equal(bundleResp.status, 200);
    const jmcpBytes = Buffer.from(await bundleResp.arrayBuffer());
    assert.equal(jmcpBytes.subarray(0, 2).toString('ascii'), 'PK');

    const impRes = await (await fetch(`${base}/api/storage/bundle/import?conflict=copy`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/octet-stream' },
      body: jmcpBytes,
    })).json();
    assert.ok(impRes.project, '.jmcp imported cleanly');

    // Clean authenticated shutdown
    const shut = await fetch(`${base}/api/desktop/shutdown`, {
      method: 'POST',
      headers: { 'x-jmc-desktop-token': 'e2e-secret-token' },
    });
    assert.equal(shut.status, 200);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});
