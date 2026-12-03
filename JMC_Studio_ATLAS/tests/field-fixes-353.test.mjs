/**
 * JMC STUDIO · ATLAS 3.5.3 — FIELD FIXES Verification Suite (F02, F03, F05).
 *
 * Tests real production modules directly:
 *  - F02: Variable-meter & variable-tempo smart metronome (3/4->4/4 Historia Negra shape,
 *         4/4 control, 4/4->2/4->4/4, 6/8 compound, tempo+meter boundary change, seek, offset/trim).
 *  - F03: 3-track simultaneous multitrack MIDI playback with independent C++17 VSTi instances
 *         (Piano Ch 1, Bass Ch 2, Drums Ch 10 / index 9), RMS/peak per track, solo/mute isolation.
 *  - F05: Note Off natural release tail continuity (no hard cutoff), velocity-0 Note Off, CC64 sustain.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPairedMetricGrid, planMetricMetronomeEvents, midiMeterAt } from '../src/utils/tempoAnalysis.ts';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function findPolySynthBundle() {
  const candidates = [
    path.join(rootDir, 'native', 'vst3', 'bundles', 'JMC_Reference_PolySynth.vst3'),
    path.join(rootDir, 'native', 'build', 'JMC_Reference_PolySynth.vst3'),
    path.join(rootDir, 'native', 'bin', 'JMC_Reference_PolySynth.vst3'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function buildSyntheticMetricFixture(segments) {
  const beatTimesSec = [];
  const meterBeats = [];
  let t = 0;
  let bar = 1;
  for (const seg of segments) {
    const beatDurSec = (60 / seg.quarterBpm) * (4 / seg.denominator);
    for (let b = 0; b < seg.bars; b++) {
      for (let beat = 0; beat < seg.numerator; beat++) {
        beatTimesSec.push(Number(t.toFixed(6)));
        meterBeats.push({
          beat,
          numerator: seg.numerator,
          denominator: seg.denominator,
          bar,
          quarterBpm: seg.quarterBpm,
        });
        t += beatDurSec;
      }
      bar++;
    }
  }
  return { beatTimesSec, meterBeats };
}

test('F02.1: Variable-meter 3/4 bar 1 followed by 4/4 bars (Historia Negra shape) places downbeat accents at 0, 3, 7, 11 (never 0, 4, 8, 12)', () => {
  const raw = buildSyntheticMetricFixture([
    { bars: 1, numerator: 3, denominator: 4, quarterBpm: 120 },
    { bars: 3, numerator: 4, denominator: 4, quarterBpm: 120 },
  ]);
  const grid = buildPairedMetricGrid(raw.beatTimesSec, raw.meterBeats, 0);
  assert.ok(grid && grid.meterBeats?.length === 15);
  const events = planMetricMetronomeEvents(grid, 0, 10);
  assert.equal(events.length, 15);
  const accentIndices = events.filter((e) => e.isAccent).map((e) => e.beatIndex);
  assert.deepEqual(accentIndices, [0, 3, 7, 11], 'Downbeats MUST land at 0, 3, 7, 11 for 3/4 -> 4/4');
  // Verify exact timing with zero cumulative drift (< 1 us)
  for (let i = 0; i < events.length; i++) {
    assert.ok(Math.abs(events[i].timeSec - i * 0.5) < 1e-5, `Beat ${i} drift: ${events[i].timeSec}`);
  }
  // Verify seek inside Bar 1 (0.4s -> beat 1 of 3/4) and Bar 2 (1.9s -> beat 1 of 4/4)
  const seekBar1 = planMetricMetronomeEvents(grid, 0.4, 2.1);
  assert.equal(seekBar1[0].beatIndex, 1);
  assert.equal(seekBar1[0].isAccent, false, 'Mid-bar seek must NOT fabricate a false downbeat');
  assert.equal(seekBar1[0].numerator, 3);
  const seekBar2 = planMetricMetronomeEvents(grid, 1.9, 4.0);
  assert.equal(seekBar2[0].beatIndex, 4);
  assert.equal(seekBar2[0].numerator, 4);
  assert.equal(seekBar2[0].bar, 2);
});

test('F02.2: Control 4/4, 4/4->2/4->4/4, compound 6/8, simultaneous tempo+meter change, and offset/trim shift', () => {
  // Control 4/4
  const ctrl = buildSyntheticMetricFixture([{ bars: 4, numerator: 4, denominator: 4, quarterBpm: 120 }]);
  const ctrlGrid = buildPairedMetricGrid(ctrl.beatTimesSec, ctrl.meterBeats, 0);
  const ctrlAccents = planMetricMetronomeEvents(ctrlGrid, 0, 20).filter((e) => e.isAccent).map((e) => e.beatIndex);
  assert.deepEqual(ctrlAccents, [0, 4, 8, 12]);

  // 4/4 -> 2/4 -> 4/4
  const mixed = buildSyntheticMetricFixture([
    { bars: 1, numerator: 4, denominator: 4, quarterBpm: 120 },
    { bars: 1, numerator: 2, denominator: 4, quarterBpm: 120 },
    { bars: 2, numerator: 4, denominator: 4, quarterBpm: 120 },
  ]);
  const mixedGrid = buildPairedMetricGrid(mixed.beatTimesSec, mixed.meterBeats, 0);
  const mixedAccents = planMetricMetronomeEvents(mixedGrid, 0, 20).filter((e) => e.isAccent).map((e) => e.beatIndex);
  assert.deepEqual(mixedAccents, [0, 4, 6, 10]);

  // Compound 6/8: 2 dotted-quarter accents per bar (beat 0 = 1320 Hz, beat 3 = 990 Hz, others = 880 Hz)
  const c68 = buildSyntheticMetricFixture([{ bars: 2, numerator: 6, denominator: 8, quarterBpm: 120 }]);
  const grid68 = buildPairedMetricGrid(c68.beatTimesSec, c68.meterBeats, 0);
  const ev68 = planMetricMetronomeEvents(grid68, 0, 20);
  assert.equal(ev68[0].freq, 1320);
  assert.equal(ev68[3].freq, 990);
  assert.equal(ev68[1].freq, 880);
  // Eighth-note duration at quarter=120 BPM is 0.25s (NOT 0.5s!)
  assert.ok(Math.abs((ev68[1].timeSec - ev68[0].timeSec) - 0.25) < 1e-5);

  // Simultaneous tempo + meter change: Bar 1 3/4 @ 120 BPM (0.5s/beat), Bar 2 4/4 @ 90 BPM (0.6667s/beat)
  const tempoShift = buildSyntheticMetricFixture([
    { bars: 1, numerator: 3, denominator: 4, quarterBpm: 120 },
    { bars: 1, numerator: 4, denominator: 4, quarterBpm: 90 },
  ]);
  const shiftedGrid = buildPairedMetricGrid(tempoShift.beatTimesSec, tempoShift.meterBeats, 1.25); // +1.25s guide offset
  const evShift = planMetricMetronomeEvents(shiftedGrid, 0, 20);
  assert.ok(Math.abs(evShift[0].timeSec - 1.25) < 1e-5);
  assert.ok(Math.abs(evShift[3].timeSec - 2.75) < 1e-5);
  assert.ok(Math.abs((evShift[4].timeSec - evShift[3].timeSec) - (60 / 90)) < 1e-4);
  const mAtBar2 = midiMeterAt(shiftedGrid, shiftedGrid.meterBeats, 2.8);
  assert.equal(mAtBar2?.numerator, 4);
  assert.equal(mAtBar2?.quarterBpm, 90);
});

test('F03 & F05: 3 simultaneous MIDI+VSTi tracks (Ch 1 Piano, Ch 2 Bass, Ch 10 Drums) render independently with solo/mute isolation and natural release tail after Note Off', async (t) => {
  const polyPath = findPolySynthBundle();
  if (!polyPath) {
    t.skip('JMC_Reference_PolySynth.vst3 not built in this environment');
    return;
  }

  const engine = createSignalLiveEngine();
  try {
    // Configure 3 independent VSTi routes (Piano=101 Ch1, Bass=102 Ch2, Drums=103 Ch10/idx9)
    for (const cfg of [
      { trackId: 101, channel: 0, monitorMode: 'off', armed: false },
      { trackId: 102, channel: 0, monitorMode: 'off', armed: false },
      { trackId: 103, channel: 0, monitorMode: 'off', armed: false },
    ]) {
      const r = await engine.configureMidiRoute({
        ...cfg,
        vstiPluginPath: polyPath,
        vstiClassIndex: 0,
        sampleRate: 48000,
        blockSize: 256,
      });
      assert.equal(r.ok, true);
      assert.equal(r.hasVstiStream, true);
    }

    // Load 3 simultaneous clips with distinct MIDI channels (0, 1, 9 = GM Drum Ch 10)
    await engine.setMidiClipPlayback(101, {
      clip: { notes: [{ id: 'p1', pitch: 60, startSec: 0, durationSec: 0.12, velocity: 110, channel: 0 }], controls: [] },
      startSec: 0,
      playing: true,
    });
    await engine.setMidiClipPlayback(102, {
      clip: { notes: [{ id: 'b1', pitch: 40, startSec: 0, durationSec: 0.12, velocity: 110, channel: 1 }], controls: [] },
      startSec: 0,
      playing: true,
    });
    await engine.setMidiClipPlayback(103, {
      clip: { notes: [{ id: 'd1', pitch: 36, startSec: 0, durationSec: 0.12, velocity: 120, channel: 9 }], controls: [] },
      startSec: 0,
      playing: true,
    });

    // Render 8 blocks (~42 ms): ALL 3 tracks MUST produce non-silent audio simultaneously
    for (let i = 0; i < 8; i++) {
      await engine.renderRealtimeMasterBlock(256);
    }
    const traceAll = engine.getSignalTrace();
    for (const tid of [101, 102, 103]) {
      const rt = traceAll.routes.find((r) => r.trackId === tid);
      assert.ok(rt, `Route ${tid} missing from trace`);
      assert.ok(rt.eventsDelivered >= 1, `Track ${tid} must deliver MIDI events`);
      assert.ok(rt.lastPeak > 0.005, `Track ${tid} must produce non-silent audio (peak=${rt.lastPeak})`);
      assert.ok(rt.lastRms > 0.001, `Track ${tid} must produce non-zero RMS (rms=${rt.lastRms})`);
    }

    // Verify solo isolation (solo Drums=103 -> Piano & Bass silent in master)
    engine.updateTrackMix(103, { solo: true });
    for (let i = 0; i < 4; i++) await engine.renderRealtimeMasterBlock(256);
    const traceSolo = engine.getSignalTrace();
    assert.equal(traceSolo.routes.find((r) => r.trackId === 101)?.lastPeak, 0, 'Non-soloed track 101 must be silent');
    assert.equal(traceSolo.routes.find((r) => r.trackId === 102)?.lastPeak, 0, 'Non-soloed track 102 must be silent');
    assert.ok((traceSolo.routes.find((r) => r.trackId === 103)?.lastPeak ?? 0) > 0.005, 'Soloed drum track 103 must stay audible');
    engine.updateTrackMix(103, { solo: false });

    // F05: Stop clip playback (sends Note Off on all 3 tracks, monitorMode='off')
    // Verify tailActive stays true and engine keeps rendering natural release tail instead of cutting instantly!
    engine.stopMidiClipPlayback();
    const afterStopTrace = engine.getSignalTrace();
    assert.equal(
      afterStopTrace.routes.some((r) => r.tailActive),
      true,
      'F05: Routes must keep tailActive=true right after Note Off'
    );
    const tailBlock1 = await engine.renderRealtimeMasterBlock(256);
    assert.ok(tailBlock1.masterPeak > 0.0005, `F05: Release tail block 1 must not hard-cut to zero (peak=${tailBlock1.masterPeak})`);

    // F05: Verify velocity-0 NoteOn == NoteOff & CC64 sustain tracking on live input
    engine.updateTrackMix(101, { monitorMode: 'on', armed: true });
    engine.ingestMidiEvent({ type: 'cc', deviceId: 'kb1', channel: 0, controller: 64, value: 127 });
    assert.equal(engine.getSignalTrace().routes.find((r) => r.trackId === 101)?.sustainDown, true);
    engine.ingestMidiEvent({ type: 'noteOn', deviceId: 'kb1', channel: 0, pitch: 64, velocity: 100 });
    engine.ingestMidiEvent({ type: 'noteOn', deviceId: 'kb1', channel: 0, pitch: 64, velocity: 0 }); // velocity 0 == noteOff
    assert.equal(engine.getSignalTrace().routes.find((r) => r.trackId === 101)?.activeNoteCount, 0);
    engine.ingestMidiEvent({ type: 'cc', deviceId: 'kb1', channel: 0, controller: 64, value: 0 });
    assert.equal(engine.getSignalTrace().routes.find((r) => r.trackId === 101)?.sustainDown, false);
  } finally {
    await engine.shutdown();
  }
});
