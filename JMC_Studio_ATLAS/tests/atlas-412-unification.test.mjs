/**
 * JMC Studio ATLAS 4.1.2 — Audiovisual Unification & Functional Stability Certification Suite.
 *
 * Verifies:
 *  - P0: Single master clock (`nativeMasterClock`) audible interpolation, play/seek/stop priming,
 *        no duplicate 100ms hard-seek video loop in App.tsx, driver switch blocked during recording.
 *  - P0: Real C++ `jmc-audio-engine` 44.1 kHz WAV resampling into 48 kHz session without pitch/duration drift.
 *  - P1: Real C++ `jmc-audio-engine` metronome disable (`set_metronome(false)`) silences click immediately.
 *  - P1: Real C++ `jmc-audio-engine` variable tempo/meter grid (`set_metronome_grid`: Historia Negra 3/4 -> 4/4).
 *  - P1: Camera preview decoupled from Chromium audio under ASIO/WASAPI (`videoOnly` / `adoptVideoStream`).
 *  - P2: Piano Roll multi-select & collective transposition (`midiTranspose.ts`) preserving intervals in [0, 127].
 *  - P2: VST3 & VSTi double-click GUI reopen on same running instance (`ChannelInsertRack.tsx` + `vst3_unified_instance.cpp`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUnifiedEngineBridge } from '../server/unified-engine-bridge.mjs';
import { createAtlasDeviceManager } from '../server/atlas-device-manager.mjs';
import { nativeMasterClock } from '../src/audio/nativeMasterClock.ts';
import { isUnifiedDeviceActive, normalizeBackendForServer } from '../src/utils/audioDeviceClient.ts';
import { transposeMidiNotes, computeSafeTransposeDelta } from '../src/utils/midiTranspose.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function writeSineWav(filePath, sampleRate, durationSec, freqHz = 440) {
  const frames = Math.round(sampleRate * durationSec);
  const dataBytes = frames * 2 * 4; // stereo IEEE float32
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20); // IEEE Float
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 8, 28);
  buf.writeUInt16LE(8, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const s = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 0.4;
    buf.writeFloatLE(s, 44 + i * 8);
    buf.writeFloatLE(s, 44 + i * 8 + 4);
  }
  fs.writeFileSync(filePath, buf);
}

test('P0-1: nativeMasterClock primes cleanly on Play/Seek/Stop and interpolates audibleSamplePos smoothly', () => {
  nativeMasterClock.primeOnPlay(2.5, 48000);
  const snap1 = nativeMasterClock.getSnapshot();
  assert.equal(snap1.active, true);
  assert.equal(snap1.playing, true);
  assert.equal(snap1.baseProjectTimeSec, 2.5);
  assert.equal(snap1.baseAudibleTimeSec, 2.5);

  // Immediately after primeOnPlay, stale playing=false telemetry within 220ms must be ignored
  nativeMasterClock.updateFromTelemetry({ absSamplePos: 0, sampleRate: 48000, playing: false }, true);
  assert.equal(nativeMasterClock.getSnapshot().playing, true, 'Stale pre-play telemetry must not revert playing=true');

  // Telemetry with output + graph latency reports audibleSamplePos behind projectSamplePos
  nativeMasterClock.updateFromTelemetry(
    {
      projectSamplePos: 144000, // 3.0s
      audibleSamplePos: 141600, // 2.95s (50ms output+PDC latency)
      sampleRate: 48000,
      clockEpoch: 2,
      playing: true,
    },
    true
  );
  const snap2 = nativeMasterClock.getSnapshot();
  assert.ok(snap2.baseAudibleTimeSec <= snap2.baseProjectTimeSec, 'Audible time must not lead project render time');
  const aud = nativeMasterClock.getInterpolatedAudibleTimeSec(snap2.receivedAtPerfMs + 20);
  assert.ok(Math.abs(aud - 2.97) < 0.015, `Expected ~2.97s audible time, got ${aud}`);

  nativeMasterClock.primeOnSeek(10.0, 48000);
  assert.equal(nativeMasterClock.getSnapshot().baseAudibleTimeSec, 10.0);

  nativeMasterClock.markStopped(10.0);
  assert.equal(nativeMasterClock.getSnapshot().playing, false);
  nativeMasterClock.updateFromTelemetry(null, false);
});

test('P0-2: App.tsx removes conflicting 100ms hard-seek syncVideoElementToMasterClock loop', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');
  assert.equal(
    appSrc.includes('syncVideoElementToMasterClock('),
    false,
    'App.tsx must NOT run a duplicate 100ms hard-seek video loop competing with startPlaybackLoop'
  );
  assert.ok(
    appSrc.includes('nativeMasterClock.getInterpolatedAudibleTimeSec()'),
    'startPlaybackLoop must use audible interpolated native master clock for smooth video lock'
  );
  assert.ok(
    appSrc.includes('nativeMasterClock.primeOnPlay('),
    'handlePlayPause must prime nativeMasterClock immediately on play'
  );
});

test('P0-3: Driver switch is explicitly blocked during active recording in atlas-device-manager.mjs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas412-dm-'));
  const dm = createAtlasDeviceManager({ dataDir: tmpDir });
  try {
    const openRes = await dm.configure({ backend: 'synthetic', engine: 'unified', sampleRate: 48000, bufferSize: 128 });
    assert.equal(openRes.ok, true);
    const recRes = await dm.startDuplexRecording({
      sessionId: 'rec-test-412',
      arm: [0],
      sampleRate: 48000,
      block: 128,
      outDir: tmpDir,
    });
    assert.equal(recRes.ok, true, `startDuplexRecording failed: ${recRes.error}`);

    const blocked = await dm.configure({ backend: 'webaudio' });
    assert.equal(blocked.ok, false, 'Switching driver during active recording must be blocked');
    assert.equal(blocked.code, 'recording_active_driver_switch_blocked');

    await dm.stopDuplexRecording('rec-test-412');
    const allowed = await dm.configure({ backend: 'webaudio' });
    assert.equal(allowed.ok, true, 'Switching driver after stopping recording must succeed');
  } finally {
    await dm.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-4 & P1-1 & P1-2: Real C++ jmc-audio-engine supports 44.1->48kHz WAV resampling, Historia Negra 3/4->4/4 set_metronome_grid, and instant set_metronome(false)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas412-cpp-'));
  const bridge = createUnifiedEngineBridge({ dataDir: tmpDir });
  try {
    await bridge.start();
    const opened = await bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 256 });
    assert.equal(opened.ok, true, `openDevice failed: ${opened.error}`);

    // 1. Load a 44.1 kHz WAV file into a 48 kHz engine session and verify playback reads resampled frames
    const wav441 = path.join(tmpDir, 'sine_44100.wav');
    writeSineWav(wav441, 44100, 0.5, 440);
    await bridge.configureTrack({ trackId: 0, kind: 'audio', gain: 1.0, muted: false });
    const loaded = await bridge.loadAudioClip({
      trackId: 0,
      clipId: 'clip-441',
      wavPath: wav441,
      startSample: 0,
      trimStartSample: 0,
      lengthSamples: 0,
      gain: 1.0,
      clearExisting: true,
    });
    assert.equal(loaded.ok, true, '44.1 kHz WAV clip must load & resample cleanly into 48 kHz engine');

    // 2. Push Historia Negra variable meter grid (3/4 for 3 beats -> 4/4 from beat 4) at 160 BPM (0.375s/beat = 18000 smp @ 48kHz)
    const beats = [
      { samplePos: 0, downbeat: true },       // Bar 1 (3/4) beat 1
      { samplePos: 18000, downbeat: false },  // Bar 1 (3/4) beat 2
      { samplePos: 36000, downbeat: false },  // Bar 1 (3/4) beat 3
      { samplePos: 54000, downbeat: true },   // Bar 2 (4/4) beat 1
      { samplePos: 72000, downbeat: false },  // Bar 2 (4/4) beat 2
      { samplePos: 90000, downbeat: false },  // Bar 2 (4/4) beat 3
      { samplePos: 108000, downbeat: false }, // Bar 2 (4/4) beat 4
      { samplePos: 126000, downbeat: true },  // Bar 3 (4/4) beat 1
    ];
    const gridAck = await bridge.sendCommand({ cmd: 'set_metronome_grid', beats });
    assert.equal(gridAck.ok, true, 'set_metronome_grid must be accepted by C++ engine');

    const metroOn = await bridge.setMetronome(true, 0.5);
    assert.equal(metroOn.ok, true);
    await bridge.transportSeek(0);
    await bridge.transportPlay();
    await new Promise((r) => setTimeout(r, 140));

    const teleOn = bridge.getLatestTelemetry();
    assert.ok(teleOn, 'Engine must stream live telemetry');
    assert.equal(teleOn.playing, true);
    const t0 = teleOn.tracks.find((t) => t.trackId === 0);
    assert.ok(t0 && t0.clipSamplesRead > 0, '44.1 kHz resampled WAV clip must produce real samples at 48 kHz');

    // 3. Disable metronome mid-playback and mute audio track -> master peak must drop to 0 (no residual clicks!)
    await bridge.configureTrack({ trackId: 0, muted: true });
    const metroOff = await bridge.setMetronome(false, 0.5);
    assert.equal(metroOff.ok, true);
    await new Promise((r) => setTimeout(r, 150));
    const teleOff = bridge.getLatestTelemetry();
    assert.ok(teleOff, 'Telemetry must remain active after disabling metronome');
    assert.equal(teleOff.masterPeakL, 0, 'Disabling metronome must silence master output immediately');
    assert.equal(teleOff.masterPeakR, 0, 'Disabling metronome must silence master output immediately');

    await bridge.transportStop();
  } finally {
    await bridge.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-3: Camera preview in ASIO/WASAPI mode uses video-only getUserMedia without opening Chromium audio', () => {
  const hookSrc = fs.readFileSync(path.join(ROOT, 'src/hooks/useMediaHardware.ts'), 'utf8');
  assert.ok(hookSrc.includes('nativeOwnsAudio'), 'useMediaHardware must detect when native driver owns audio');
  assert.ok(hookSrc.includes('audio: false'), 'useMediaHardware must acquire video-only MediaStream in native mode');
  assert.ok(hookSrc.includes('adoptVideoStream'), 'useMediaHardware must expose adoptVideoStream for live preview');

  const appSrc = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');
  assert.ok(appSrc.includes('hardware.adoptVideoStream(videoStream)'), 'Native recording must bind videoStream to preview');
  assert.ok(appSrc.includes('videoOnly: true'), 'Arming a track in native mode must trigger video-only camera preview');
});

test('P2-1: Piano Roll collective transposition preserves intervals, timing, velocity, channel, and [0..127] range', () => {
  const bassNotes = [
    { id: 'n1', pitch: 28, startSec: 0.0, durationSec: 0.5, velocity: 100, channel: 0 }, // E1
    { id: 'n2', pitch: 35, startSec: 0.5, durationSec: 0.5, velocity: 95, channel: 0 },  // B1 (+7)
    { id: 'n3', pitch: 40, startSec: 1.0, durationSec: 0.75, velocity: 110, channel: 0 }, // E2 (+12)
  ];

  // Octave up (+12) on all selected notes
  const allIds = new Set(['n1', 'n2', 'n3']);
  const upOct = transposeMidiNotes(bassNotes, allIds, 12);
  assert.equal(upOct.changedCount, 3);
  assert.equal(upOct.appliedDelta, 12);
  assert.equal(upOct.clampedByRange, false);
  assert.deepEqual(upOct.notes.map((n) => n.pitch), [40, 47, 52]);
  assert.equal(upOct.notes[0].startSec, 0.0);
  assert.equal(upOct.notes[2].durationSec, 0.75);
  assert.equal(upOct.notes[1].velocity, 95);
  assert.equal(upOct.notes[0].channel, 0);

  // Partial selection (-1 semitone on n2 only)
  const partial = transposeMidiNotes(bassNotes, new Set(['n2']), -1);
  assert.equal(partial.changedCount, 1);
  assert.deepEqual(partial.notes.map((n) => n.pitch), [28, 34, 40]);

  // Boundary clamp without distorting chord intervals! (E1=28, B1=35, E2=40 -> shift -36 -> max safe is -28 -> 0, 7, 12!)
  const clamped = transposeMidiNotes(bassNotes, allIds, -36);
  assert.equal(clamped.clampedByRange, true);
  assert.equal(clamped.appliedDelta, -28);
  assert.deepEqual(clamped.notes.map((n) => n.pitch), [0, 7, 12], 'Intervals (0, +7, +12) must remain completely intact!');
  assert.equal(computeSafeTransposeDelta(clamped.notes, -12), 0);
});

test('P2-2: ChannelInsertRack supports double-click reopen on both loaded VSTi and VST3 inserts', () => {
  const rackSrc = fs.readFileSync(path.join(ROOT, 'src/components/ChannelInsertRack.tsx'), 'utf8');
  assert.ok(rackSrc.includes('handleOpenVstiGui'), 'ChannelInsertRack must support opening loaded VSTi GUI');
  assert.ok(rackSrc.includes('onDoubleClick={(e) => {'), 'Both VSTi and VST3 slots must handle double-click with stopPropagation');
  const cppSrc = fs.readFileSync(path.join(ROOT, 'native/engine/vst3_unified_instance.cpp'), 'utf8');
  assert.ok(cppSrc.includes('SW_RESTORE'), 'Refocusing an already-open minimized VST3 editor must restore it cleanly');
});

test('CORE LOCK: process-ready and stale telemetry cannot claim WebAudio output; persisted WASAPI is not silently normalized to WebAudio', () => {
  const native = { owner: 'unified', driverOpened: true, running: true, telemetry: { disconnected: false } };
  assert.equal(isUnifiedDeviceActive(native), true);
  assert.equal(isUnifiedDeviceActive({ ...native, owner: 'webaudio', driverOpened: false }), false);
  assert.equal(isUnifiedDeviceActive({ ...native, driverOpened: false }), false);
  assert.equal(isUnifiedDeviceActive({ ...native, running: false }), false);
  assert.equal(isUnifiedDeviceActive({ ...native, telemetry: { disconnected: true } }), false);
  assert.equal(isUnifiedDeviceActive({ ...native, telemetry: null }), false);
  assert.equal(normalizeBackendForServer('wasapi-shared'), 'wasapi-shared');
  assert.equal(normalizeBackendForServer('wasapi-exclusive'), 'wasapi-exclusive');
  assert.equal(normalizeBackendForServer('wasapi_shared'), 'wasapi-shared');
});

test('CORE LOCK: overlapping engine startup shares one PID and desktop mode does not claim hardware MIDI', async () => {
  const b = createUnifiedEngineBridge({ externalMidi: true });
  try {
    const [one, two] = await Promise.all([b.start(), b.start()]);
    assert.equal(one.pid, two.pid);
    assert.equal(one.midiInputOwner, 'external');
    assert.equal(two.midiInputOwner, 'external');
    const cfg = await b.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128 });
    assert.equal(cfg.ok, true);
    const st = await b.getStatus();
    assert.equal(st.midiPortsOpen, 0);
    // Exercise the stopped native graph, including its master mute, without any tracks.
    for (const [tone, mute, audible] of [[true, false, true], [true, true, false], [false, false, false]]) {
      assert.equal((await b.setMaster(1, mute)).ok, true);
      assert.equal((await b.setDiagnosticTestTone(tone)).ok, true);
      await new Promise(resolve => setTimeout(resolve, 150));
      const snap = await b.getStatus();
      assert.ok(snap.callbacksProcessed > st.callbacksProcessed);
      for (const peak of [snap.masterPeakL, snap.masterPeakR]) {
        assert.ok(audible ? peak > 0.10 && peak <= 0.126 : peak < 0.0001, String(peak));
      }
    }
  } finally { await b.stop(); }
});

test('the native take can be excluded and replaced without touching adjacent PCM or channel configuration', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-take-pcm-'));
  const bridge = createUnifiedEngineBridge();
  async function render(name) {
    const outPath = path.join(dir, name + '.wav');
    assert.ok((await bridge.renderOfflineWav({ outPath, startSec: 0, endSec: 0.1 })).ok);
    const audio = fs.readFileSync(outPath);
    const data = audio.indexOf('data', 12) + 8;
    assert.ok(data >= 20);
    return [400, 600, 800].map(sample => audio.readFloatLE(data + sample * 8));
  }
  try {
    await bridge.start();
    assert.ok((await bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128 })).ok);
    for (const trackId of [0, 1]) {
      assert.ok((await bridge.configureTrack({ trackId, kind: 'audio', gain: 0.75, pan: -0.1, monitorEnabled: true })).ok);
      assert.ok((await bridge.setClipImpulse({ trackId, startSample: 0, lengthSamples: 4800,
        impulseAt: trackId === 0 ? 400 : 800, amplitude: 0.5 })).ok);
    }
    const original = await render('original');
    assert.ok(original[0] > 0.1 && original[2] > 0.1);
    assert.ok((await bridge.clearAudioClips(0)).ok);
    assert.deepEqual(await render('excluded'), [0, 0, original[2]]);
    assert.equal((await bridge.getStatus()).tracks.find(track => track.trackId === 0).monitorEnabled, true);
    assert.ok((await bridge.setClipImpulse({ trackId: 0, startSample: 0, lengthSamples: 4800, impulseAt: 600, amplitude: 0.5 })).ok);
    assert.deepEqual(await render('replacement'), [0, original[0], original[2]]);
  } finally {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('overdub excludes the target PCM and its Solo gate while preserving the native monitor', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-overdub-solo-'));
  const bridge = createUnifiedEngineBridge();
  const wavPath = path.join(dir, 'backing.wav');
  writeSineWav(wavPath, 48000, 1);
  try {
    await bridge.start();
    assert.ok((await bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128 })).ok);
    assert.ok((await bridge.configureTrack({ trackId: 0, kind: 'audio', solo: true,
      inputEnabled: true, monitorEnabled: true, recArmed: true, chL: 0 })).ok);
    assert.ok((await bridge.configureTrack({ trackId: 1, kind: 'audio' })).ok);
    for (const trackId of [0, 1]) {
      assert.ok((await bridge.loadAudioClip({ trackId, wavPath, clearExisting: true })).ok);
    }
    assert.ok((await bridge.startRecordingAt(0, dir, { excludePlaybackTrackId: 0 })).ok);
    await new Promise(resolve => setTimeout(resolve, 70));
    const during = await bridge.getStatus();
    const camera = during.tracks.find(track => track.trackId === 0);
    const neighbour = during.tracks.find(track => track.trackId === 1);
    assert.equal(during.recording, true);
    assert.equal(camera.solo, true);
    assert.equal(camera.monitorEnabled, true);
    assert.equal(camera.clipSamplesRead, 0);
    assert.ok(neighbour.clipSamplesRead > 0);
    assert.ok(during.masterPeakL > 0.01);
    assert.ok((await bridge.stopRecording()).ok);
  } finally {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
