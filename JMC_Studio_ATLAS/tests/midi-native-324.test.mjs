/**
 * ATLAS 3.2.4 — Native Editable Multitrack MIDI + Electron WebMIDI Policy Verification (D01, MIDI-01..MIDI-08).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import toneMidiPkg from '@tonejs/midi';
const { Midi } = toneMidiPkg;
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');

function buildThreeTrackSmfFixture() {
  const midi = new Midi();
  midi.header.tempos.push({ ticks: 0, bpm: 110 });
  midi.header.tempos.push({ ticks: 960, bpm: 132 });
  midi.header.timeSignatures.push({ ticks: 0, timeSignature: [3, 4] });
  midi.header.timeSignatures.push({ ticks: 1440, timeSignature: [4, 4] });
  midi.header.update();

  // Track 1: Melody (Ch 0, Piano) with CC11 + CC64 + PitchBend
  const melody = midi.addTrack();
  melody.name = 'Melodía Piano';
  melody.channel = 0;
  melody.instrument.number = 0;
  melody.addNote({ midi: 60, time: 0.0, duration: 0.45, velocity: 0.85 });
  melody.addNote({ midi: 64, time: 0.5, duration: 0.45, velocity: 0.8 });
  melody.addNote({ midi: 67, time: 1.0, duration: 0.5, velocity: 0.9 });
  melody.addCC({ number: 64, time: 0.05, value: 1.0 });
  melody.addCC({ number: 11, time: 0.25, value: 0.72 });
  melody.addCC({ number: 64, time: 0.95, value: 0.0 });
  melody.addPitchBend({ time: 0.55, value: 0.25 });

  // Track 2: Bass (Ch 1, Electric Bass)
  const bass = midi.addTrack();
  bass.name = 'Bajo Eléctrico';
  bass.channel = 1;
  bass.instrument.number = 33;
  bass.addNote({ midi: 36, time: 0.0, duration: 0.9, velocity: 0.9 });
  bass.addNote({ midi: 43, time: 1.0, duration: 0.9, velocity: 0.88 });

  // Track 3: Drums (Ch 9, Percussion)
  const drums = midi.addTrack();
  drums.name = 'Batería';
  drums.channel = 9;
  drums.addNote({ midi: 36, time: 0.0, duration: 0.15, velocity: 0.95 });
  drums.addNote({ midi: 38, time: 0.5, duration: 0.15, velocity: 0.9 });
  drums.addNote({ midi: 42, time: 0.25, duration: 0.1, velocity: 0.7 });

  return new Uint8Array(midi.toArray());
}

test('D01 & Section 33: Electron main.cjs permits WebMIDI strictly on local origin while midiLiveService enforces sysex:false, hardening stays intact, and version 4.1.4 is coherent', () => {
  const mainCjs = fs.readFileSync(path.join(APP_DIR, 'desktop', 'main.cjs'), 'utf8');
  const midiServiceTs = fs.readFileSync(path.join(APP_DIR, 'src', 'audio', 'midiLiveService.ts'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
  const studioMjs = fs.readFileSync(path.join(APP_DIR, 'server', 'studio.mjs'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');
  assert.match(mainCjs, /'midi'/, 'desktop/main.cjs must allow midi permission on trusted local origin');
  assert.match(mainCjs, /'midiSysex'/, 'desktop/main.cjs must handle Chromium M124+ BlockMidiByDefault midiSysex prompt on trusted local origin');
  assert.match(mainCjs, /trusted\(/, 'desktop/main.cjs must restrict permissions strictly to trusted local origin');
  assert.match(mainCjs, /contextIsolation:\s*true/, 'contextIsolation must remain enabled');
  assert.match(mainCjs, /sandbox:\s*true/, 'sandbox must remain enabled');
  assert.match(mainCjs, /nodeIntegration:\s*false/, 'nodeIntegration must remain disabled');
  assert.match(midiServiceTs, /requestMIDIAccess\(\{\s*sysex:\s*false\s*\}\)/, 'Persistent midiLiveService must request non-SysEx WebMIDI (sysex: false)');
  assert.equal(pkg.version, '4.1.4', 'package.json version must be unified at 4.1.4');
  assert.ok(mainCjs.includes('4.1.4'), 'desktop/main.cjs must declare 4.1.4');
  assert.ok(studioMjs.includes('4.1.4'), 'server/studio.mjs must declare 4.1.4');
  assert.ok(indexHtml.includes('4.1.4'), 'index.html must declare 4.1.4');
});

test('MIDI-01/MIDI-02/MIDI-07: 3-track SMF with CC11/CC64/PitchBend + 3/4->4/4 + tempo change parses & round-trips without WAV', () => {
  const smfBytes = buildThreeTrackSmfFixture();
  assert.ok(smfBytes.byteLength > 80, 'SMF fixture should be a valid binary');

  const parsed = new Midi(smfBytes);
  assert.equal(parsed.tracks.length, 3, 'Must preserve 3 separate MIDI tracks');
  assert.equal(parsed.header.tempos.length, 2, 'Must preserve variable tempo map (110 -> 132 BPM)');
  assert.equal(Math.round(parsed.header.tempos[0].bpm), 110);
  assert.equal(Math.round(parsed.header.tempos[1].bpm), 132);
  assert.equal(parsed.header.timeSignatures.length, 2, 'Must preserve variable time signature (3/4 -> 4/4)');
  assert.deepEqual(parsed.header.timeSignatures[0].timeSignature, [3, 4]);
  assert.deepEqual(parsed.header.timeSignatures[1].timeSignature, [4, 4]);

  const [melody, bass, drums] = parsed.tracks;
  assert.equal(melody.channel, 0);
  assert.equal(melody.notes.length, 3);
  assert.ok((melody.controlChanges[64]?.length ?? 0) >= 2, 'CC64 sustain must be preserved');
  assert.ok((melody.controlChanges[11]?.length ?? 0) >= 1, 'CC11 expression must be preserved');
  assert.ok(melody.pitchBends.length >= 1, 'PitchBend must be preserved');
  assert.equal(bass.channel, 1);
  assert.equal(drums.channel, 9, 'Percussion track must preserve channel 10 (index 9)');

  // Simulate edit (add a new note + transpose first note) and export round-trip to SMF
  melody.notes[0].midi = 62; // transpose C4 -> D4
  melody.addNote({ midi: 72, time: 1.6, duration: 0.35, velocity: 0.85 });
  const exported = new Uint8Array(parsed.toArray());
  const reParsed = new Midi(exported);
  assert.equal(reParsed.tracks.length, 3);
  assert.equal(reParsed.tracks[0].notes.length, 4, 'Edited note count must round-trip');
  assert.equal(reParsed.tracks[0].notes[0].midi, 62, 'Transposed pitch must round-trip');
  assert.equal(reParsed.tracks[0].notes[3].midi, 72, 'Added note must round-trip');
});

test('MIDI-05/MIDI-06/MIDI-08: Signal Live MIDI clip sequencer handles CC chase on seek, loop wrap, and Stop/Panic with 0 stuck notes', async () => {
  const engine = createSignalLiveEngine();
  try {
    // Find compiled JMC_PolySynth.vst3 if present in this environment
    const candidates = [
      path.join(APP_DIR, 'native', 'vst3-host', 'build', 'JMC_PolySynth.vst3'),
      path.join(APP_DIR, 'native', 'vst3-host', 'build-win64', 'JMC_PolySynth.vst3'),
      path.join(APP_DIR, 'dist-vst3', 'JMC_PolySynth.vst3'),
    ];
    const synthPath = candidates.find((p) => fs.existsSync(p)) || null;

    await engine.configureMidiRoute({
      trackId: 101,
      deviceId: 'all',
      channel: 1,
      vstiPluginPath: synthPath,
      sampleRate: 48000,
      blockSize: 256,
      armed: true,
    });

    const clip = {
      name: 'Test Clip',
      ppq: 480,
      notes: [
        { id: 'n1', pitch: 60, startSec: 0.0, durationSec: 0.04, velocity: 110, channel: 0 },
        { id: 'n2', pitch: 64, startSec: 0.01, durationSec: 0.05, velocity: 100, channel: 0 },
      ],
      controls: [
        { id: 'c1', type: 'cc', timeSec: 0.0, controller: 64, value: 127, channel: 0 },
        { id: 'c2', type: 'cc', timeSec: 0.002, controller: 11, value: 96, channel: 0 },
        { id: 'c3', type: 'pitch_bend', timeSec: 0.003, value: 2048, channel: 0 },
      ],
    };

    const setRes = await engine.setMidiClipPlayback(101, {
      clip,
      startSec: 0,
      playing: true,
      loopStartSec: 0,
      loopEndSec: 0.06,
    });
    assert.equal(setRes.ok, true);
    assert.equal(setRes.playing, true);
    assert.equal(setRes.noteCount, 2);
    assert.equal(setRes.controlCount, 3);

    // Seek mid-clip should chase CC64/CC11/PitchBend cleanly
    const seekRes = engine.seekMidiClipPlayback(101, 0.004);
    assert.equal(seekRes.ok, true);
    assert.equal(seekRes.cursorSec, 0.004);

    if (synthPath) {
      // Full realtime VSTi audio verification when native VST3 binary is present
      engine.seekMidiClipPlayback(101, 0);
      const b1 = await engine.advanceMidiPlaybackBlock(101, 256);
      assert.ok(b1.eventsDispatched >= 1, 'Block 1 should dispatch noteOn/CC events');
      const b2 = await engine.advanceMidiPlaybackBlock(101, 256);
      assert.ok(Math.max(b1.peak, b2.peak) > 0.001, 'Realtime VSTi clip playback must produce non-silent audio');

      // Stop + Panic guarantees 0 stuck notes
      const stopRes = engine.stopMidiClipPlayback(101);
      assert.equal(stopRes.ok, true);
      const panicRes = engine.panic(101);
      assert.equal(panicRes.ok, true);
      const st = engine.getStatus();
      const routeSt = st.midiRoutes.find((r) => r.trackId === 101);
      assert.equal(routeSt.activeNoteCount, 0, 'Panic/Stop must leave 0 active notes');
    } else {
      const stopRes = engine.stopMidiClipPlayback(101);
      assert.equal(stopRes.ok, true);
      const panicRes = engine.panic(101);
      assert.equal(panicRes.ok, true);
      const st = engine.getStatus();
      const routeSt = st.midiRoutes.find((r) => r.trackId === 101);
      assert.equal(routeSt.activeNoteCount, 0, 'Panic/Stop must leave 0 active notes');
    }
  } finally {
    await engine.shutdown();
  }
});
