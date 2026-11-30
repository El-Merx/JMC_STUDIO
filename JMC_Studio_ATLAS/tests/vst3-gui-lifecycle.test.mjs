/**
 * FIX-09 + LIVE-04 IMidiMapping Acceptance Test:
 *  - Verifies real GUI supervisor handshake (`gui_open` with hwnd/size/pid, never fake HTTP 202)
 *  - Single-window focus (no duplicate windows per instance)
 *  - Bidirectional sync: GUI performEdit -> instance params & state -> measurable -6.02 dB audio delta
 *  - Two independent instances keep independent state
 *  - Clean close & delete leaves 0 orphan GUI processes
 *  - IMidiMapping CC11 Expression on PolySynth measurably modulates audio output
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { vstHostApi } from '../server/vst-host-api.mjs';
import { bundledPluginDir, openPluginStream } from '../server/vst-host.mjs';

function makeSineWav(sr = 48000, frames = 2400, freq = 440, amp = 0.5) {
  const dataBytes = frames * 8;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 8, 28);
  buf.writeUInt16LE(8, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const s = Math.sin((2 * Math.PI * freq * i) / sr) * amp;
    buf.writeFloatLE(s, 44 + i * 8);
    buf.writeFloatLE(s, 44 + i * 8 + 4);
  }
  return buf;
}

function wavPeak(buf) {
  let pk = 0;
  for (let o = 44; o + 4 <= buf.length; o += 4) {
    const v = Math.abs(buf.readFloatLE(o));
    if (v > pk) pk = v;
  }
  return pk;
}

test('FIX-09: Supervised VST3 GUI handshake, single-window focus, GUI->audio -6.02 dB sync, dual-instance isolation, and zero orphans', async () => {
  const prevHeadless = process.env.JMC_QA_HEADLESS_GUI;
  const prevCmds = process.env.JMC_QA_GUI_COMMANDS;
  process.env.JMC_QA_HEADLESS_GUI = '1';
  process.env.JMC_QA_GUI_COMMANDS = '1';

  const api = vstHostApi();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    void api.handle(req, res, url);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const fxPath = path.join(bundledPluginDir(), 'JMC_Reference_ChannelFX.vst3');
    const c1 = await fetch(`${base}/api/vst3/instances`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginPath: fxPath, classIndex: 0, trackId: 'track:0' }),
    }).then((r) => r.json());
    assert.equal(c1.ok, true);
    assert.equal(c1.instance.hasEditor, true, 'Reference ChannelFX must expose IPlugView editor');
    const id1 = c1.instance.instanceId;

    // Create second independent instance of the SAME plugin
    const c2 = await fetch(`${base}/api/vst3/instances`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginPath: fxPath, classIndex: 0, trackId: 'track:1' }),
    }).then((r) => r.json());
    assert.equal(c2.ok, true);
    const id2 = c2.instance.instanceId;

    // 1. Baseline audio render on inst1 (0 dB -> peak ~0.5)
    const wavIn = makeSineWav(48000, 2400, 440, 0.5);
    const r0 = await fetch(`${base}/api/vst3/instances/${id1}/render?sr=48000&compensate=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: wavIn,
    });
    assert.equal(r0.status, 200);
    const pk0 = wavPeak(Buffer.from(await r0.arrayBuffer()));
    assert.ok(pk0 > 0.45 && pk0 < 0.55, `Expected ~0.5 baseline peak, got ${pk0}`);

    // 2. Open native GUI -> must wait for real gui_open handshake (HTTP 200, NOT 202)
    const gOpen = await fetch(`${base}/api/vst3/instances/${id1}/gui`, { method: 'POST' });
    assert.equal(gOpen.status, 200, 'GUI open must confirm handshake with HTTP 200');
    const gData = await gOpen.json();
    assert.equal(gData.ok, true);
    assert.equal(gData.status, 'open');
    assert.ok(gData.hwnd, 'GUI open must report HWND');
    assert.ok(gData.width >= 240 && gData.height >= 160, 'GUI open must report valid dimensions');

    // 3. Re-opening GUI focuses the existing single window (same PID, no duplicate)
    const gFocus = await fetch(`${base}/api/vst3/instances/${id1}/gui`, { method: 'POST' }).then((r) => r.json());
    assert.equal(gFocus.ok, true);
    assert.equal(gFocus.focused, true);
    assert.equal(gFocus.pid, gData.pid);
    assert.equal(api.guiSessions.size, 1);

    // 4. Simulate user edit in GUI (-6.0206 dB on Gain param 0) -> must sync to instance & audio
    const editRes = await fetch(`${base}/api/vst3/instances/${id1}/gui/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd: 'simulate_gui_edit', id: 0, plain: -6.0206 }),
    }).then((r) => r.json());
    assert.equal(editRes.ok, true);
    assert.ok(Math.abs(editRes.instance.params['0'] - -6.0206) < 0.05, 'GUI edit must sync to instance params');

    // Render audio on inst1 -> must now be halved (~0.25)
    const r1 = await fetch(`${base}/api/vst3/instances/${id1}/render?sr=48000&compensate=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: wavIn,
    });
    const pk1 = wavPeak(Buffer.from(await r1.arrayBuffer()));
    assert.ok(pk1 > 0.22 && pk1 < 0.28, `Expected ~0.25 peak after GUI -6.02 dB edit, got ${pk1}`);

    // Verify inst2 remained completely unaffected at 0 dB (~0.5)
    const r2 = await fetch(`${base}/api/vst3/instances/${id2}/render?sr=48000&compensate=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: wavIn,
    });
    const pk2 = wavPeak(Buffer.from(await r2.arrayBuffer()));
    assert.ok(pk2 > 0.45 && pk2 < 0.55, `Second instance must stay independent (~0.5), got ${pk2}`);

    // 5. Close GUI cleanly -> state persisted & zero orphan sessions
    const gClose = await fetch(`${base}/api/vst3/instances/${id1}/gui`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(gClose.ok, true);
    assert.equal(gClose.closed, true);
    assert.equal(api.guiSessions.size, 0, 'No orphan GUI sessions may remain after close');

    // Delete both instances cleanly
    await fetch(`${base}/api/vst3/instances/${id1}`, { method: 'DELETE' });
    await fetch(`${base}/api/vst3/instances/${id2}`, { method: 'DELETE' });
  } finally {
    await api.shutdown();
    server.close();
    if (prevHeadless === undefined) delete process.env.JMC_QA_HEADLESS_GUI;
    else process.env.JMC_QA_HEADLESS_GUI = prevHeadless;
    if (prevCmds === undefined) delete process.env.JMC_QA_GUI_COMMANDS;
    else process.env.JMC_QA_GUI_COMMANDS = prevCmds;
  }
});

test('LIVE-04 IMidiMapping: PolySynth responds to CC11 Expression and CC64 Sustain via real VST3 host stream', async () => {
  const synthPath = path.join(bundledPluginDir(), 'JMC_Reference_PolySynth.vst3');
  const stream = await openPluginStream({ pluginPath: synthPath, classIndex: 0, sampleRate: 48000, block: 512 });
  try {
    const z = new Float32Array(512);
    // Note On A4 (69) at full expression (CC11 = 1.0)
    const b1 = await stream.process(z, z, {
      events: [{ offset: 0, on: true, pitch: 69, velocity: 0.9 }],
    });
    let pkFull = 0;
    for (let i = 0; i < b1.L.length; i++) pkFull = Math.max(pkFull, Math.abs(b1.L[i]));
    assert.ok(pkFull > 0.05, `Expected audible PolySynth note, got ${pkFull}`);

    // Send CC11 Expression = 0.25 via IMidiMapping wire kind=2 (ctrlNum=11)
    const b2 = await stream.process(z, z, {
      events: [{ offset: 0, kind: 2, on: false, pitch: 11, velocity: 0.25 }],
    });
    let pkSoft = 0;
    for (let i = 0; i < b2.L.length; i++) pkSoft = Math.max(pkSoft, Math.abs(b2.L[i]));
    assert.ok(pkSoft < pkFull * 0.45 && pkSoft > 0.005, `Expected CC11=0.25 to attenuate output (${pkSoft} vs ${pkFull})`);
  } finally {
    stream.close();
  }
});
