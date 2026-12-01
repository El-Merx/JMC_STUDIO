import test from 'node:test';
import assert from 'node:assert/strict';
import { createSignalLiveEngine } from '../server/signal-live-engine.mjs';
import { midiLiveService } from '../src/audio/midiLiveService.ts';
import { toNativeChannelIndices, startNativeRecording } from '../src/utils/signalCoreClient.ts';

test('Foundation: AUTO routes only to armed track, retains note-off after disarming, remaps controllers with notes', async () => {
  const packets = [];
  const openStream = async () => ({
    faulted: false,
    process: async (left, right, options) => {
      packets.push(options.events);
      return { L: left, R: right };
    },
    close: async () => {},
  });
  const engine = createSignalLiveEngine({ openStream });
  try {
    await engine.configureMidiRoute({ trackId: 8, deviceId: 'keyboard', armed: true, monitorMode: 'auto', outputChannel: 1, vstiPluginPath: 'mock' });
    await engine.configureMidiRoute({ trackId: 9, deviceId: 'keyboard', armed: false, monitorMode: 'auto', vstiPluginPath: 'mock' });
    const note = { type: 'noteOn', deviceId: 'keyboard', channel: 9, pitch: 36, velocity: 100 };
    assert.deepEqual(engine.ingestMidiEvent(note).matchedTracks, [8]);
    engine.ingestMidiEvent({ type: 'cc', deviceId: 'keyboard', channel: 9, controller: 11, value: 95 });
    engine.ingestMidiEvent({ type: 'pitch_bend', deviceId: 'keyboard', channel: 9, value: 1000 });
    await engine.renderMidiRouteBlock(8);
    assert.deepEqual(packets.at(-1).map(event => event.pitch), [36, 11, 129]);
    engine.updateTrackMix(8, { armed: false });
    assert.deepEqual(engine.ingestMidiEvent({ ...note, type: 'noteOff', velocity: 0 }).matchedTracks, [8]);
    assert.deepEqual(engine.ingestMidiEvent({ ...note, pitch: 38 }).matchedTracks, []);
    await engine.renderMidiRouteBlock(8);
    assert.equal(packets.at(-1).length, 1);
    assert.equal(packets.at(-1)[0].kind, 0);
    assert.equal(packets.at(-1)[0].pitch, 36);
  } finally {
    await engine.shutdown();
  }
});

test('Foundation: playback preserves MIDI arm and reports failed and skipped tracks', async (t) => {
  const sync = [];
  const posted = [];
  t.mock.method(midiLiveService, 'ensureAudioOutput', async () => true);
  t.mock.method(midiLiveService, 'syncTrackToEngine', async (track, armed) => {
    sync.push({ id: track.id, armed });
    return track.id !== 9;
  });
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    posted.push(...JSON.parse(request.body).entries);
    return { ok: true, json: async () => ({ started: [8], skipped: [{ trackId: 10, reason: 'no_vsti_stream' }] }) };
  });
  const tracks = [
    { id: 8, name: 'Piano', mix: { vstiInstrument: {} }, midiClip: { notes: [{}] } },
    { id: 9, name: 'Bajo', mix: { vstiInstrument: {} }, midiClip: { notes: [{}] } },
    { id: 10, name: 'Batería', mix: { vstiInstrument: {} }, midiClip: { notes: [{}] } },
    { id: 11, name: 'Sin instrumento', mix: {}, midiClip: { notes: [{}] } },
  ];
  const result = await midiLiveService.startRealtimeMidiPlayback(tracks, 0, 8);
  assert.deepEqual(sync, [{ id: 8, armed: true }, { id: 9, armed: false }, { id: 10, armed: false }]);
  assert.deepEqual(posted.map(entry => entry.trackId), [8, 10]);
  assert.deepEqual(result, { started: 1, missingVstiTracks: ['Sin instrumento'], failedVstiTracks: ['Bajo', 'Batería'] });
});

test('Foundation: physical channel labels map to zero-based native indices; requested block reaches API', async (t) => {
  assert.deepEqual(toNativeChannelIndices([1, 2, 18]), [0, 1, 17]);
  assert.deepEqual(toNativeChannelIndices([1, 1, 2]), [0, 1]);
  assert.throws(() => toNativeChannelIndices([0]));
  assert.throws(() => toNativeChannelIndices([33]));
  assert.throws(() => toNativeChannelIndices([]));
  let body;
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    body = JSON.parse(request.body);
    return { ok: true, json: async () => ({ ok: true, sessionId: 'qa', state: 'recording' }) };
  });
  await startNativeRecording({ backend: 'asio', arm: toNativeChannelIndices([1, 2]), sampleRate: 48000, block: 128, format: 'float32', realtime: true });
  assert.deepEqual(body.arm, [0, 1]);
  assert.equal(body.block, 128);
  assert.equal(body.backend, 'asio');
});
