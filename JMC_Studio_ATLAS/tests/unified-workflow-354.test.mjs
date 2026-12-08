/**
 * JMC STUDIO · ATLAS 3.5.4 — UNIFIED WORKFLOW & AUDIO INTEGRITY Verification Suite (U01, U04, U05, U08, U10).
 *
 * Exercises real production modules & real C++17 VST3 host (JMC_Reference_PolySynth.vst3):
 *  - U01: 4-track simultaneous multitrack MIDI+VSTi (Piano Ch1, Bass Ch2, Trumpet Ch3, Drums Ch10),
 *         concurrent configureMidiRoute lock safety, atomic startAllMidiClipPlayback,
 *         explicit midiOutputChannel remap, non-destructive EZdrummer drumMap, overlapping-note release.
 *  - U04: Isolated per-track digital PCM audio tap without Windows loopback or metronome click.
 *  - U05: Clean deleteMidiRoute releasing persistent VSTi stream without harming sibling tracks.
 *  - U08: Real Group Bus ("VIENTOS") routing with zero accidental parallel Master double-summing,
 *         bus mute/solo isolation, real bus metering, and safe bus deletion preserving tracks.
 *  - U10: Version coherence (3.5.4) across version.json, package.json, startup.html, and Setup.exe Go source.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(rootDir, '..');

function findPolySynthBundle() {
  const candidates = [
    path.join(rootDir, 'native', 'vst3', 'bundles', 'JMC_Reference_PolySynth.vst3'),
    path.join(rootDir, 'native', 'build', 'JMC_Reference_PolySynth.vst3'),
    path.join(rootDir, 'native', 'bin', 'JMC_Reference_PolySynth.vst3'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

test('U01, U04, U05, U08: 4-track MIDI+VSTi atomic playback, non-destructive drumMap, isolated digital tap, VIENTOS group bus (no double-gain), and safe track/bus deletion', async (t) => {
  const polyPath = findPolySynthBundle();
  if (!polyPath) {
    t.skip('JMC_Reference_PolySynth.vst3 not built in this environment');
    return;
  }

  const engine = createSignalLiveEngine();
  try {
    // 1. U01: Open 4 independent VSTi instances concurrently (plus duplicate concurrent call on track 201 to test per-track lock)
    const configs = [
      { trackId: 201, outputChannel: 0, drumMap: 'none', busId: 'master' },        // Piano Ch1 -> Master
      { trackId: 201, outputChannel: 0, drumMap: 'none', busId: 'master' },        // Concurrent race test on 201
      { trackId: 202, outputChannel: 1, drumMap: 'none', busId: 'master' },        // Bass Ch2 remapped -> Ch1
      { trackId: 203, outputChannel: 1, drumMap: 'none', busId: 'bus-vientos' },   // Trumpet Ch3 -> VIENTOS bus
      { trackId: 204, outputChannel: 1, drumMap: 'ezdrummer', busId: 'bus-vientos' }, // Drums/Brass Ch10 -> VIENTOS bus + EZdrummer map
    ];
    const results = await Promise.all(
      configs.map((c) =>
        engine.configureMidiRoute({
          ...c,
          vstiPluginPath: polyPath,
          vstiClassIndex: 0,
          sampleRate: 48000,
          blockSize: 256,
          armed: false,
          monitorMode: 'off',
        })
      )
    );
    for (const r of results) {
      assert.equal(r.ok, true);
      assert.equal(r.hasVstiStream, true);
    }

    // 2. U08: Register Group Bus "VIENTOS"
    const busRes = engine.setBuses([
      { id: 'bus-vientos', name: 'VIENTOS', gain: 1.0, pan: 0, muted: false, solo: false },
    ]);
    assert.equal(busRes.busCount, 1);

    // 3. U04: Register isolated digital PCM tap on track 201
    let tapBlocks = 0;
    let tapMaxPeak = 0;
    const untap = engine.registerTrackAudioTap(201, ({ preL, preR }) => {
      tapBlocks++;
      for (let i = 0; i < preL.length; i++) {
        const a = Math.max(Math.abs(preL[i]), Math.abs(preR[i]));
        if (a > tapMaxPeak) tapMaxPeak = a;
      }
    });

    // 4. U01: Atomic startAllMidiClipPlayback across all 4 tracks with distinct channels & overlapping note
    const drumsClip = {
      notes: [{ id: 'd1', pitch: 35, startSec: 0, durationSec: 0.15, velocity: 115, channel: 9 }],
      controls: [],
    };
    const startRes = await engine.startAllMidiClipPlayback([
      {
        trackId: 201,
        startSec: 0,
        clip: {
          notes: [
            { id: 'p1', pitch: 60, startSec: 0, durationSec: 0.18, velocity: 110, channel: 0 },
            { id: 'p2', pitch: 60, startSec: 0.05, durationSec: 0.12, velocity: 105, channel: 0 }, // overlapping same-pitch
          ],
          controls: [],
        },
      },
      {
        trackId: 202,
        startSec: 0,
        clip: { notes: [{ id: 'b1', pitch: 40, startSec: 0, durationSec: 0.18, velocity: 110, channel: 1 }], controls: [] },
      },
      {
        trackId: 203,
        startSec: 0,
        clip: { notes: [{ id: 't1', pitch: 67, startSec: 0, durationSec: 0.18, velocity: 110, channel: 2 }], controls: [] },
      },
      {
        trackId: 204,
        startSec: 0,
        clip: drumsClip,
      },
    ]);
    assert.deepEqual(startRes.started.sort(), [201, 202, 203, 204]);
    assert.equal(startRes.skipped.length, 0);

    // Render 10 realtime master blocks (~53 ms)
    for (let i = 0; i < 10; i++) {
      await engine.renderRealtimeMasterBlock(256);
    }

    const trace = engine.getSignalTrace();
    for (const id of [201, 202, 203, 204]) {
      const r = trace.routes.find((x) => x.trackId === id);
      assert.ok(r, `Route ${id} must exist in trace`);
      assert.ok(r.eventsSentToVsti > 0, `Track ${id} must have sent MIDI events to VSTi`);
      assert.ok(r.lastPeak > 0.005, `Track ${id} must produce independent audible signal (got ${r.lastPeak})`);
    }
    // Non-destructive drumMap verification: original clip note pitch MUST remain 35
    assert.equal(drumsClip.notes[0].pitch, 35, 'Original MIDI clip pitch must NEVER be mutated by drumMap');

    // U04: Digital tap must have captured real non-zero PCM for track 201
    assert.ok(tapBlocks >= 10, `Expected >=10 tapped blocks, got ${tapBlocks}`);
    assert.ok(tapMaxPeak > 0.005, `Expected non-zero tapped VSTi peak, got ${tapMaxPeak}`);
    untap();

    // U08: Verify VIENTOS bus metering is active
    const vientosBus = trace.buses.find((b) => b.id === 'bus-vientos');
    assert.ok(vientosBus && vientosBus.lastPeak > 0.005, 'VIENTOS group bus must meter summed signal');

    // U08: Mute Piano & Bass on Master, and MUTE VIENTOS bus -> Master peak MUST drop to ~0 (proving ZERO parallel Master leak!)
    engine.updateTrackMix(201, { muted: true });
    engine.updateTrackMix(202, { muted: true });
    engine.setBuses([{ id: 'bus-vientos', name: 'VIENTOS', gain: 1.0, pan: 0, muted: true, solo: false }]);
    await engine.renderRealtimeMasterBlock(256);
    const mutedTrace = engine.getSignalTrace();
    assert.ok(mutedTrace.masterPeak < 1e-5, `Muted VIENTOS bus must NOT leak to Master (got masterPeak=${mutedTrace.masterPeak})`);

    // U08: Solo VIENTOS bus (and unmute it) -> Master peak MUST return even though 201/202 are muted
    engine.setBuses([{ id: 'bus-vientos', name: 'VIENTOS', gain: 1.0, pan: 0, muted: false, solo: true }]);
    await engine.renderRealtimeMasterBlock(256);
    const soloBusTrace = engine.getSignalTrace();
    assert.ok(soloBusTrace.masterPeak > 0.005, `Soloed VIENTOS bus must drive Master (got ${soloBusTrace.masterPeak})`);

    // U08: Delete VIENTOS bus -> member tracks 203 & 204 MUST survive and be reassigned to 'master'
    engine.setBuses([]);
    const afterBusDel = engine.getSignalTrace();
    assert.equal(afterBusDel.buses.length, 0);
    assert.equal(afterBusDel.routes.find((r) => r.trackId === 203)?.busId, 'master');
    assert.equal(afterBusDel.routes.find((r) => r.trackId === 204)?.busId, 'master');

    // U05: Delete track 204 cleanly -> sibling tracks 201/202/203 remain intact
    const delRes = await engine.deleteMidiRoute(204);
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deleted, true);
    const afterTrackDel = engine.getSignalTrace();
    assert.equal(afterTrackDel.routes.find((r) => r.trackId === 204), undefined);
    assert.equal(afterTrackDel.routes.length, 3);
  } finally {
    await engine.shutdown();
  }
});

test('U10: Version 4.1.8 single source of truth & multi-theme splash coherence (no 3.1.0 stale text)', () => {
  const verJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'version.json'), 'utf8'));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const startupHtml = fs.readFileSync(path.join(rootDir, 'desktop', 'startup.html'), 'utf8');
  const setupGo = fs.readFileSync(path.join(repoRoot, 'constructor_setup', 'main.go'), 'utf8');

  assert.equal(verJson.version, '4.1.8');
  assert.equal(pkgJson.version, '4.1.8');
  assert.ok(setupGo.includes('const installerVersion = "4.1.8"'), 'Setup.exe Go installerVersion must be 4.1.8');
  assert.ok(startupHtml.includes('4.1.8'), 'startup.html must display 4.1.8');
  assert.ok(!startupHtml.includes('3.1.0'), 'startup.html must NOT contain obsolete 3.1.0');
  assert.ok(startupHtml.includes('Obsidian Mint') && startupHtml.includes('AI Violet') && startupHtml.includes('Studio Gold'),
    'startup.html must support all 3 Flagship Glass themes from frame 1');
});
