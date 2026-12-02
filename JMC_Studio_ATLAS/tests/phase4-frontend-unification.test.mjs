/**
 * Fase 4 — Frontend Unification (Studio One Logic) Gate Verification Suite.
 *
 * Verifies:
 *  1. CanonicalChannelState reducer invariants:
 *     - SELECT_TRACK / SELECT_CAMERA NEVER modifies monitorEnabled, recArmed, or inputRoute.
 *     - SET_MONITOR is ONLY accepted with source === 'mixer' (read-only elsewhere).
 *     - SET_INSTRUMENT / SET_INSERT / SET_EDITOR_OPEN NEVER modifies monitorEnabled or recArmed.
 *  2. Single plugin catalog (`usePluginCatalog.ts`) fed exclusively by `/api/vst3/catalog`,
 *     with zero duplicate local catalog fetches in AtlasBrowserDock, MixerPanel, SystemWorkspace, ReferencePanel.
 *  3. NativeMasterClock interpolation & 40 ms video drift correction (`syncVideoElementToMasterClock`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalStudioReducer } from '../src/types/canonicalStudio.ts';
import { nativeMasterClock, syncVideoElementToMasterClock, VIDEO_DRIFT_THRESHOLD_SEC } from '../src/audio/nativeMasterClock.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

test('Fase 4: Studio One invariants — SELECT_TRACK/CAMERA & plugin load/editor NEVER mutate MON or REC', () => {
  let state = {
    selectedTrackId: 1,
    selectedCameraId: 1,
    channels: {
      1: {
        trackId: 1,
        name: 'Voz 1',
        kind: 'audio',
        recArmed: false,
        monitorEnabled: false,
        muted: false,
        solo: false,
        gain: 1,
        pan: 0,
        inputRoute: { deviceId: 'umc1820', mode: 'mono', channelL: 0, channelR: 0 },
        outputBusId: 'master',
        instrument: null,
        inserts: [],
      },
      2: {
        trackId: 2,
        name: 'Bateria',
        kind: 'instrument',
        recArmed: false,
        monitorEnabled: false,
        muted: false,
        solo: false,
        gain: 1,
        pan: 0,
        inputRoute: { deviceId: 'umc1820', mode: 'stereo', channelL: 0, channelR: 1 },
        outputBusId: 'master',
        instrument: null,
        inserts: [],
      },
    },
  };

  // Selecting track/camera must NEVER change monitorEnabled or recArmed
  state = canonicalStudioReducer(state, { type: 'SELECT_TRACK', trackId: 2 });
  state = canonicalStudioReducer(state, { type: 'SELECT_CAMERA', cameraId: 2 });
  assert.equal(state.channels[1].monitorEnabled, false);
  assert.equal(state.channels[2].monitorEnabled, false);
  assert.equal(state.channels[2].recArmed, false);

  // Toggling MON from a read-only panel must be ignored
  state = canonicalStudioReducer(state, { type: 'SET_MONITOR', trackId: 1, enabled: true, source: 'readonly_panel' });
  assert.equal(state.channels[1].monitorEnabled, false);

  // Toggling MON from Mixer succeeds
  state = canonicalStudioReducer(state, { type: 'SET_MONITOR', trackId: 1, enabled: true, source: 'mixer' });
  assert.equal(state.channels[1].monitorEnabled, true);

  // Loading an instrument & opening/closing its editor must NEVER mutate monitorEnabled
  state = canonicalStudioReducer(state, {
    type: 'SET_INSTRUMENT',
    trackId: 2,
    instrument: {
      slotId: 'inst-1',
      path: 'EZdrummer3.vst3',
      name: 'EZdrummer 3',
      vendor: 'Toontrack',
      classIndex: 0,
      isInstrument: true,
      bypassed: false,
      editorOpen: false,
    },
  });
  assert.equal(state.channels[2].monitorEnabled, false);
  state = canonicalStudioReducer(state, { type: 'SET_EDITOR_OPEN', trackId: 2, isInstrument: true, slotIndex: 0, open: true });
  assert.equal(state.channels[2].instrument.editorOpen, true);
  assert.equal(state.channels[2].monitorEnabled, false);
});

test('Fase 4: Single plugin catalog — AtlasBrowserDock, MixerPanel, SystemWorkspace, ReferencePanel all use usePluginCatalog', () => {
  const files = [
    'src/components/AtlasBrowserDock.tsx',
    'src/components/MixerPanel.tsx',
    'src/components/SystemWorkspace.tsx',
    'src/components/ReferencePanel.tsx',
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(src, /usePluginCatalog/, `${rel} must consume usePluginCatalog`);
    assert.equal(src.includes('getVst3Catalog('), false, `${rel} must not call getVst3Catalog directly`);
    assert.equal(src.includes("'/api/vst/catalog'"), false, `${rel} must not fetch legacy /api/vst/catalog`);
  }
});

test('Fase 4: NativeMasterClock interpolates C++ absSamplePos and syncVideoElementToMasterClock enforces 40ms threshold', () => {
  assert.equal(VIDEO_DRIFT_THRESHOLD_SEC, 0.04);
  nativeMasterClock.updateFromTelemetry({ absSamplePos: 48000, sampleRate: 48000, playing: true }, true);
  const snap = nativeMasterClock.getSnapshot();
  const interp = nativeMasterClock.getInterpolatedProjectTimeSec(snap.receivedAtPerfMs + 50);
  assert.ok(Math.abs(interp - 1.05) < 0.001, `Expected 1.05s interpolated, got ${interp}`);

  const fakeVideo = { currentTime: 1.02, duration: 60 };
  // Drift = 0.03s <= 0.04s -> should NOT seek
  const correctedSmall = syncVideoElementToMasterClock(fakeVideo, 1.05);
  assert.equal(correctedSmall, false);
  assert.equal(fakeVideo.currentTime, 1.02);

  // Drift = 0.08s > 0.04s -> MUST seek to target
  const correctedLarge = syncVideoElementToMasterClock(fakeVideo, 1.10);
  assert.equal(correctedLarge, true);
  assert.equal(fakeVideo.currentTime, 1.10);

  nativeMasterClock.updateFromTelemetry(null, false);
});
