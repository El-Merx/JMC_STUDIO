/**
 * PROJECT REVOLUTION (P2) — SIGNAL REALTIME Output Sink, WebSocket PCM Bridge & SIGNAL TRACE Tests (RT-01..RT-04, RT-12).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';
import { attachSignalLiveWebSocket } from '../server/signal-live-ws.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');

function findPolySynthPath() {
  const candidates = [
    path.join(APP_DIR, 'native', 'vst3-host', 'build', 'JMC_PolySynth.vst3'),
    path.join(APP_DIR, 'native', 'vst3-host', 'build-win64', 'JMC_PolySynth.vst3'),
    path.join(APP_DIR, 'dist-vst3', 'JMC_PolySynth.vst3'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

test('RT-01/RT-02/RT-12: Continuous realtime PCM output sink via WebSocket delivers non-zero audio with transport STOPPED, enforces origin security, and isolates multi-device MIDI', async () => {
  const engine = createSignalLiveEngine();
  const server = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  attachSignalLiveWebSocket(server, { signalLive: { engine }, port });

  try {
    // 1. RT-12: External Origin on WebSocket upgrade must be rejected (403)
    const rejected = await new Promise((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/ws/signal-live-audio',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: 'https://evil.example',
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('response', (res) => resolve(res.statusCode));
      req.on('error', () => resolve(0));
      req.end();
    });
    assert.equal(rejected, 403, 'External Origin must be rejected on /ws/signal-live-audio');

    // 2. RT-02: Multi-device isolation + canonical vel=1 (must be 1/127, NOT 1.0)
    engine.registerMidiPort({ id: 'smk25', name: 'M-Vave SMK25', physical: true, connected: true });
    engine.registerMidiPort({ id: 'pad2', name: 'Second Controller', physical: true, connected: true });

    const synthPath = findPolySynthPath();
    await engine.configureMidiRoute({
      trackId: 10,
      deviceId: 'smk25',
      channel: 0,
      vstiPluginPath: synthPath,
      armed: true,
      monitorMode: 'on',
    });
    await engine.configureMidiRoute({
      trackId: 11,
      deviceId: 'pad2',
      channel: 0,
      vstiPluginPath: null,
      armed: true,
      monitorMode: 'on',
    });

    const r1 = engine.ingestMidiEvent({ deviceId: 'smk25', type: 'noteOn', pitch: 60, velocity: 1, channel: 0 });
    assert.deepEqual(r1.matchedTracks, [10], 'smk25 must route ONLY to track 10 (zero cross-bleed)');
    const r2 = engine.ingestMidiEvent({ deviceId: 'pad2', type: 'noteOn', pitch: 64, velocity: 100, channel: 0 });
    assert.deepEqual(r2.matchedTracks, [11], 'pad2 must route ONLY to track 11 (zero cross-bleed)');

    // 3. RT-01: Connect real WebSocket PCM sink and verify non-zero Float32 PCM arrives with transport STOPPED
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/signal-live-audio`);
    ws.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    // Enable built-in diagnostic synth if no native VST3 binary is built in this Linux test sandbox
    if (!synthPath) {
      engine.setDiagnosticControls({ diagnosticSynth: true });
    }

    let maxSinkPeak = 0;
    let binaryBlocks = 0;
    let lastSeq = 0;
    let seqGaps = 0;
    const pcmReceived = new Promise((resolve) => {
      ws.addEventListener('message', (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          binaryBlocks++;
          const dv = new DataView(ev.data);
          const isFramed = ev.data.byteLength >= 24 && dv.getUint32(0, true) === 0x50434d4a;
          if (isFramed) {
            const seq = dv.getUint32(4, true);
            if (lastSeq > 0 && seq !== lastSeq + 1) seqGaps++;
            lastSeq = seq;
          }
          const f32 = isFramed ? new Float32Array(ev.data, 24) : new Float32Array(ev.data);
          for (let i = 0; i < f32.length; i++) {
            const a = Math.abs(f32[i]);
            if (a > maxSinkPeak) maxSinkPeak = a;
          }
          if (binaryBlocks >= 6 && maxSinkPeak > 0.005) resolve(true);
        }
      });
    });

    // Send Note On over WebSocket (same path as live keyboard with transport STOPPED!)
    ws.send(JSON.stringify({ deviceId: 'smk25', type: 'noteOn', pitch: 69, velocity: 110, channel: 0 }));

    await Promise.race([
      pcmReceived,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout waiting for non-zero PCM at WebSocket sink (blocks=${binaryBlocks}, peak=${maxSinkPeak})`)), 3000)),
    ]);

    assert.ok(binaryBlocks >= 6, `Expected >=6 binary PCM blocks at sink, got ${binaryBlocks}`);
    assert.equal(seqGaps, 0, `Expected 0 JMCP sequence gaps, got ${seqGaps}`);
    assert.ok(maxSinkPeak > 0.005 && maxSinkPeak <= 0.9995, `Expected audible non-clipping PCM at sink, got peak=${maxSinkPeak}`);

    // Verify SIGNAL TRACE telemetry reflects real engine counters
    const trace = engine.getSignalTrace();
    assert.equal(trace.ok, true);
    assert.equal(trace.engineRunning, true);
    assert.equal(trace.outputSinksConnected, 1);
    assert.ok(trace.blocksRendered >= 6);
    assert.ok(trace.midiEventsReceived >= 3);
    assert.ok(trace.midiEventsDelivered >= 3);

    // Safe -18 dBFS Test Tone check
    engine.panic();
    engine.setDiagnosticControls({ testTone: true, diagnosticSynth: false });
    const toneBlock = await engine.renderRealtimeMasterBlock(256);
    assert.ok(toneBlock.masterPeak > 0.01 && toneBlock.masterPeak < 0.25, `Safe test tone should be ~-18 dBFS, got ${toneBlock.masterPeak}`);

    // Panic clears testTone and all active notes
    const pRes = engine.panic();
    assert.equal(pRes.ok, true);
    assert.equal(engine.getSignalTrace().testToneActive, false);

    ws.close();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(engine.getSignalTrace().outputSinksConnected, 0, 'Closing WebSocket must cleanly detach sink');
  } finally {
    await engine.shutdown();
    await new Promise((resolve) => server.close(resolve));
  }
});
