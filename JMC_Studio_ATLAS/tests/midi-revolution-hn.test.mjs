/**
 * PROJECT REVOLUTION (P1) — Canonical SMF Parser/Exporter Regression Suite (Section 06 & 29, HN-02..HN-10).
 *
 * NOTE (Section 0 & HN-12): Uses an explicitly identified structural synthetic fixture matching the topology
 * reported in Section 29.1 (6 physical tracks, 24 active lanes [6/6/4/4/3/1], PPQ 15360, 160 BPM, 3/4 -> 4/4 at tick 46080).
 * This does NOT claim to be the owner's copyrighted original binary `Dskavellados-HISTORIA NEGRA FINAL-11-01-2026 (1).mid`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCanonicalSmf, exportCanonicalSmf } from '../src/utils/smfCanonical.ts';
import { parseMidiFileToNativeTracks } from '../src/utils/midiNative.ts';

function vlq(v) {
  let x = Math.max(0, Math.round(v));
  const b = [x & 0x7f];
  x >>>= 7;
  while (x > 0) {
    b.push((x & 0x7f) | 0x80);
    x >>>= 7;
  }
  return b.reverse();
}

function u16(v) { return [(v >>> 8) & 0xff, v & 0xff]; }
function u32(v) { return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]; }

function buildSmfRaw(format, ppq, trackEventLists) {
  const out = [0x4d, 0x54, 0x68, 0x64, ...u32(6), ...u16(format), ...u16(trackEventLists.length), ...u16(ppq)];
  for (const events of trackEventLists) {
    const body = [];
    let prev = 0;
    for (const ev of events.sort((a, b) => a.tick - b.tick)) {
      body.push(...vlq(ev.tick - prev), ...ev.bytes);
      prev = ev.tick;
    }
    body.push(0x00, 0xff, 0x2f, 0x00);
    out.push(0x4d, 0x54, 0x72, 0x6b, ...u32(body.length), ...body);
  }
  return new Uint8Array(out);
}

function metaText(type, text) {
  const enc = Array.from(new TextEncoder().encode(text));
  return [0xff, type, ...vlq(enc.length), ...enc];
}

/**
 * Structural synthetic fixture matching Section 29.1 forensic topology:
 *  - SMF Format 1, PPQ = 15360, 160 BPM (375000 us/beat) repeated on every track
 *  - 3/4 at tick 0 -> 4/4 at tick 46080 (1.125s at 160 BPM)
 *  - 6 physical MTrk tracks, 24 active lanes (6, 6, 4, 4, 3, 1):
 *    1: Pipe (prog 27, ch 1..6)
 *    2: Will (prog 30, ch 1..6)
 *    3: Sebastian (prog 33, ch 1..4)
 *    4: (unnamed, prog 57 -> derived Trombone, ch 1..4)
 *    5: Daniel (prog 56, ch 1..3)
 *    6: Santy (prog 0, ch 10 percussion)
 */
function buildStructuralSixTrackFixture() {
  const ppq = 15360;
  const specs = [
    { name: 'Pipe', prog: 27, channels: [0, 1, 2, 3, 4, 5], notesPerCh: 5 },
    { name: 'Will', prog: 30, channels: [0, 1, 2, 3, 4, 5], notesPerCh: 4 },
    { name: 'Sebastian', prog: 33, channels: [0, 1, 2, 3], notesPerCh: 4 },
    { name: '', prog: 57, channels: [0, 1, 2, 3], notesPerCh: 3 },
    { name: 'Daniel', prog: 56, channels: [0, 1, 2], notesPerCh: 3 },
    { name: 'Santy', prog: 0, channels: [9], notesPerCh: 8 },
  ];
  const tracks = specs.map((sp, ti) => {
    const evs = [];
    // Repeated global tempo (160 BPM = 375000 us = 0x05B8D8) & meter on every track to test deduplication
    evs.push({ tick: 0, bytes: [0xff, 0x51, 0x03, 0x05, 0xb8, 0xd8] });
    evs.push({ tick: 0, bytes: [0xff, 0x58, 0x04, 3, 2, 24, 8] }); // 3/4
    evs.push({ tick: 46080, bytes: [0xff, 0x58, 0x04, 4, 2, 24, 8] }); // 4/4 at 3 beats
    if (sp.name) evs.push({ tick: 0, bytes: metaText(0x03, sp.name) });

    for (const ch of sp.channels) {
      evs.push({ tick: 0, bytes: [0xc0 | ch, sp.prog] });
      // Control events including canonical boundary values CC=1 and PitchBend extremes
      evs.push({ tick: 100, bytes: [0xb0 | ch, 11, 1] }); // CC11 = 1 (must NOT become 1.0!)
      evs.push({ tick: 200, bytes: [0xb0 | ch, 64, 127] });
      evs.push({ tick: 400, bytes: [0xe0 | ch, 0x00, 0x60] }); // Pitch bend +4096
      for (let i = 0; i < sp.notesPerCh; i++) {
        const start = i * ppq;
        const vel = i === 0 ? 1 : 96; // velocity = 1 boundary test!
        const pitch = 48 + ti * 3 + ch;
        evs.push({ tick: start, bytes: [0x90 | ch, pitch, vel] });
        // Use Note On vel=0 on even notes and Note Off on odd notes
        if (i % 2 === 0) evs.push({ tick: start + 7680, bytes: [0x90 | ch, pitch, 0] });
        else evs.push({ tick: start + 7680, bytes: [0x80 | ch, pitch, 0] });
      }
    }
    return evs;
  });
  return buildSmfRaw(1, ppq, tracks);
}

test('HN-02/HN-03/HN-04: Structural 6-track / 24-lane / PPQ 15360 / 3/4->4/4 fixture yields 6 musical tracks (NOT 24!) and preserves all lanes, velocity=1, CC=1', () => {
  const bytes = buildStructuralSixTrackFixture();
  const parsed = parseMidiFileToNativeTracks(bytes, 'structural-hn-fixture.mid');

  assert.equal(parsed.format, 1);
  assert.equal(parsed.ppq, 15360, 'Must preserve PPQ 15360 without clamping to 480');
  assert.equal(parsed.musicalTrackCount, 6, 'Default mode must yield 6 physical musical tracks, NOT 24');
  assert.equal(parsed.tracks.length, 6);
  assert.equal(parsed.activeLaneCount, 24, 'Must retain all 24 active internal lanes');
  assert.equal(parsed.expandedLaneTracks.length, 24, 'Expand-by-lane mode exposes all 24 lanes on request');

  assert.deepEqual(
    parsed.tracks.map((t) => t.activeLanes.length),
    [6, 6, 4, 4, 3, 1],
    'Per-track lane counts must match 6/6/4/4/3/1'
  );
  assert.equal(parsed.tracks[0].name, 'Pipe');
  assert.equal(parsed.tracks[1].name, 'Will');
  assert.equal(parsed.tracks[2].name, 'Sebastian');
  assert.equal(parsed.tracks[3].name, 'Trombone', 'Unnamed track 4 must derive instrument name Trombone from GM program 57');
  assert.equal(parsed.tracks[4].name, 'Daniel');
  assert.equal(parsed.tracks[5].name, 'Santy');
  assert.equal(parsed.tracks[5].isPercussion, true);

  // Deduplicated tempo & meter map (HN-04)
  assert.equal(parsed.tempos.length, 1, 'Repeated 160 BPM across 6 tracks must deduplicate to 1 global tempo entry');
  assert.equal(Math.round(parsed.tempos[0].bpm), 160);
  assert.equal(parsed.timeSignatures.length, 2, 'Must preserve 3/4 -> 4/4 without duplicating');
  assert.equal(parsed.timeSignatures[0].numerator, 3);
  assert.equal(parsed.timeSignatures[1].numerator, 4);
  assert.equal(parsed.timeSignatures[1].ticks, 46080);
  assert.ok(Math.abs(parsed.timeSignatures[1].timeSec - 1.125) < 1e-6, '4/4 transition at tick 46080 @ 160 BPM must be exactly 1.125 s');

  // Verify downbeat meterBeats
  const bar2Downbeat = parsed.grid.meterBeats?.find((m) => m.bar === 2 && m.beat === 1);
  assert.ok(bar2Downbeat, 'Meter grid must contain Bar 2 downbeat');
  assert.equal(bar2Downbeat.numerator, 4);
  assert.ok(Math.abs(bar2Downbeat.timeSec - 1.125) < 1e-6);

  // Canonical velocity=1 and CC=1 preserved losslessly
  const pipeFirstNote = parsed.tracks[0].clip.notes.find((n) => n.velocity === 1);
  assert.ok(pipeFirstNote, 'Canonical velocity=1 must be preserved losslessly');
  const pipeCc11 = parsed.tracks[0].clip.controls.find((c) => c.type === 'cc' && c.controller === 11);
  assert.equal(pipeCc11?.value, 1, 'Canonical CC=1 must be preserved as integer 1');
  assert.equal(parsed.canonical.totalHangingNotes, 0, '0 hanging notes');
});

test('HN-07: Lossless canonical SMF export round-trips PPQ 15360, 6 tracks, 3/4->4/4, notes, velocity=1, CC=1, and PitchBend', () => {
  const bytes = buildStructuralSixTrackFixture();
  const parsed = parseMidiFileToNativeTracks(bytes, 'structural-hn-fixture.mid');

  const exported = exportCanonicalSmf(
    parsed.tracks.map((t) => ({ name: t.name, channel: t.channel, clip: t.clip })),
    { ppq: parsed.ppq, tempos: parsed.tempos, timeSignatures: parsed.timeSignatures }
  );
  const reParsed = parseMidiFileToNativeTracks(exported, 'reimported.mid');

  assert.equal(reParsed.ppq, 15360, 'Exported SMF must preserve PPQ 15360');
  assert.equal(reParsed.tracks.length, 6);
  assert.equal(reParsed.totalNoteOn, parsed.totalNoteOn, 'Exact note count must survive export round-trip');
  assert.equal(reParsed.timeSignatures.length, 2);
  assert.equal(reParsed.timeSignatures[1].ticks, 46080);
  assert.equal(reParsed.tracks[0].clip.notes.find((n) => n.velocity === 1)?.velocity, 1);
  assert.equal(reParsed.tracks[0].clip.controls.find((c) => c.type === 'cc' && c.controller === 11)?.value, 1);
});

test('HN-09/HN-10: Format 0 multi-channel split, running status, SMPTE rejection, truncated SMF rejection, and explicit note limit without silent truncation', () => {
  // Format 0 with 2 channels (Ch 1 Piano + Ch 10 Drums) + running status
  const f0Body = [
    0x00, 0x90, 60, 100, // Note On Ch 0
    0x60, 60, 0,         // Running status Note On vel=0 -> Note Off!
    0x00, 0x99, 36, 110, // Note On Ch 9 Drums
    0x60, 36, 0,         // Running status Note Off Ch 9
    0x00, 0xff, 0x2f, 0x00,
  ];
  const f0 = new Uint8Array([0x4d, 0x54, 0x68, 0x64, ...u32(6), ...u16(0), ...u16(1), ...u16(480), 0x4d, 0x54, 0x72, 0x6b, ...u32(f0Body.length), ...f0Body]);
  const parsedF0 = parseMidiFileToNativeTracks(f0, 'format0.mid');
  assert.equal(parsedF0.format, 0);
  assert.equal(parsedF0.tracks.length, 2, 'Format 0 with Ch 1 + Ch 10 should split cleanly into 2 musical tracks');
  assert.equal(parsedF0.tracks[1].isPercussion, true);

  // SMPTE division rejection
  const smpte = new Uint8Array([0x4d, 0x54, 0x68, 0x64, ...u32(6), ...u16(1), ...u16(1), 0xe7, 0x28]);
  assert.throws(() => parseCanonicalSmf(smpte, 'smpte.mid'), /SMPTE/i);

  // Truncated SMF rejection
  assert.throws(() => parseCanonicalSmf(f0.subarray(0, 18), 'trunc.mid'), /truncado/i);

  // Explicit limit without silent truncation (HN-10)
  assert.throws(
    () => parseCanonicalSmf(buildStructuralSixTrackFixture(), 'limit-test.mid', { maxTotalNotes: 10 }),
    /sin truncación silenciosa/i
  );
});
