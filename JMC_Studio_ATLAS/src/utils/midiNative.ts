/**
 * JMC MIDI STUDIO — Native Multitrack Editable SMF (Format 0 & 1) Parser & Exporter (MIDI-01..MIDI-07).
 *
 * Keeps MIDI as the editable source of truth (never forces WAV conversion, zero Python/FluidSynth required).
 * Preserves PPQ, variable tempo map, variable time signatures (e.g. 3/4 -> 4/4), per-track/channel separation,
 * percussion channel 10 detection, GM family hints, notes, velocity, CC1/2/7/10/11/64, PitchBend 14-bit,
 * and Program Change, and exports edited session MIDI tracks back to standard `.mid` SMF files.
 */
import { Midi } from '@tonejs/midi';
import type { MidiControlEvent, MidiNoteEvent, MidiTrackClip } from '../types/studio';
import type { ReferenceGrid } from './reference';

export interface ParsedTempoPoint {
  ticks: number;
  timeSec: number;
  bpm: number;
}

export interface ParsedTimeSigPoint {
  ticks: number;
  timeSec: number;
  numerator: number;
  denominator: number;
}

export interface ParsedMidiTrack {
  index: number;
  name: string;
  channel: number; // 0..15
  isPercussion: boolean;
  gmProgram: number;
  suggestedFamily: string;
  noteCount: number;
  controlCount: number;
  clip: MidiTrackClip;
}

export interface ParsedNativeMidiFile {
  fileName: string;
  ppq: number;
  durationSec: number;
  tempos: ParsedTempoPoint[];
  timeSignatures: ParsedTimeSigPoint[];
  grid: ReferenceGrid;
  tracks: ParsedMidiTrack[];
}

export function suggestInstrumentFamily(program: number, isPercussion: boolean): string {
  if (isPercussion) return 'Batería / Percusión';
  if (program >= 0 && program <= 7) return 'Piano';
  if (program >= 8 && program <= 15) return 'Percusión Cromática';
  if (program >= 16 && program <= 23) return 'Órgano';
  if (program >= 24 && program <= 31) return 'Guitarra';
  if (program >= 32 && program <= 39) return 'Bajo';
  if (program >= 40 && program <= 55) return 'Cuerdas / Orquesta';
  if (program >= 56 && program <= 63) return 'Metales (Trompeta / Trombón)';
  if (program >= 64 && program <= 71) return 'Maderas (Saxofón / Clarinete)';
  if (program >= 72 && program <= 79) return 'Flautas / Vientos';
  if (program >= 80 && program <= 95) return 'Sintetizador';
  return 'Instrumento VSTi';
}

/**
 * Parse a `.mid`/`.midi` binary directly into editable multitrack MIDI clips + tempo/meter map.
 * Never renders a WAV file.
 */
export function parseMidiFileToNativeTracks(
  binary: Uint8Array,
  fileName: string,
  { splitFormat0ByChannel = true, maxNotesPerTrack = 50000 } = {}
): ParsedNativeMidiFile {
  if (binary.byteLength > 20 * 1024 * 1024) {
    throw new Error('Archivo MIDI demasiado grande (>20 MB).');
  }
  const midi = new Midi(binary);
  const ppq = midi.header.ppq || 480;

  if (!midi.header.tempos.some((t) => t.ticks === 0)) {
    midi.header.tempos.unshift({ ticks: 0, bpm: 120 });
    midi.header.update();
  }
  if (midi.header.tempos.some((t) => !Number.isFinite(t.bpm) || t.bpm < 20 || t.bpm > 400)) {
    throw new Error('Tempo MIDI fuera del rango permitido (20–400 BPM).');
  }

  const tempos: ParsedTempoPoint[] = midi.header.tempos.map((t) => ({
    ticks: t.ticks,
    timeSec: midi.header.ticksToSeconds(t.ticks),
    bpm: Number(t.bpm),
  }));

  const timeSignatures: ParsedTimeSigPoint[] =
    midi.header.timeSignatures.length > 0
      ? midi.header.timeSignatures.map((ts) => ({
          ticks: ts.ticks,
          timeSec: midi.header.ticksToSeconds(ts.ticks),
          numerator: ts.timeSignature[0] || 4,
          denominator: ts.timeSignature[1] || 4,
        }))
      : [{ ticks: 0, timeSec: 0, numerator: 4, denominator: 4 }];

  const beatTimesSec: number[] = [];
  const maxTick = Math.max(midi.durationTicks, ppq * 4);
  for (let tick = 0; tick <= maxTick + ppq; tick += ppq) {
    beatTimesSec.push(midi.header.ticksToSeconds(tick));
  }
  const initialBpm = tempos.filter((t) => t.ticks === 0).at(-1)?.bpm ?? 120;
  const grid: ReferenceGrid = {
    bpm: initialBpm,
    confidence: 1,
    beatIntervalSec: 60 / initialBpm,
    phaseOffsetSec: 0,
    beatTimesSec,
  };

  const parsedTracks: ParsedMidiTrack[] = [];
  let seqIdx = 0;

  // Detect SMF Format 0 (single track containing multiple channels) and split cleanly if requested
  const nonEmptyTracks = midi.tracks.filter((t) => t.notes.length > 0);
  const shouldSplitChannels =
    splitFormat0ByChannel && nonEmptyTracks.length === 1 && midi.tracks.length <= 2;

  for (const t of nonEmptyTracks) {
    const channelsPresent = new Set<number>();
    if (shouldSplitChannels) {
      channelsPresent.add(t.channel ?? 0);
    } else {
      channelsPresent.add(t.channel ?? 0);
    }

    for (const ch of channelsPresent) {
      const isPerc = ch === 9 || Boolean(t.instrument?.percussion);
      const gmProgram = Number(t.instrument?.number ?? 0);
      const family = suggestInstrumentFamily(gmProgram, isPerc);
      const baseName =
        (t.name && t.name.trim()) ||
        (t.instrument?.name && t.instrument.name.trim()) ||
        `${family} (Ch ${ch + 1})`;

      const notes: MidiNoteEvent[] = t.notes.slice(0, maxNotesPerTrack).map((n, ni) => ({
        id: `smf-${seqIdx}-n${ni}`,
        pitch: Math.max(0, Math.min(127, Math.round(n.midi))),
        startSec: Math.max(0, n.time),
        durationSec: Math.max(0.015, n.duration),
        velocity: Math.max(1, Math.min(127, Math.round((n.velocity ?? 0.8) * 127))),
        channel: ch,
      }));

      const controls: MidiControlEvent[] = [];
      let ci = 0;
      for (const [ccKey, events] of Object.entries(t.controlChanges || {})) {
        const ccNum = Number(ccKey);
        if (!Number.isInteger(ccNum) || ccNum < 0 || ccNum > 127) continue;
        for (const ev of events) {
          controls.push({
            id: `smf-${seqIdx}-cc${ci++}`,
            type: 'cc',
            timeSec: Math.max(0, ev.time),
            controller: ccNum,
            value: Math.max(0, Math.min(127, Math.round((ev.value ?? 0) * 127))),
            channel: ch,
          });
        }
      }
      for (const pb of t.pitchBends || []) {
        controls.push({
          id: `smf-${seqIdx}-pb${ci++}`,
          type: 'pitch_bend',
          timeSec: Math.max(0, pb.time),
          value: Math.max(-8192, Math.min(8191, Math.round((pb.value ?? 0) * 8191))),
          channel: ch,
        });
      }
      controls.sort((a, b) => a.timeSec - b.timeSec);

      parsedTracks.push({
        index: seqIdx,
        name: baseName,
        channel: ch,
        isPercussion: isPerc,
        gmProgram,
        suggestedFamily: family,
        noteCount: notes.length,
        controlCount: controls.length,
        clip: {
          name: baseName,
          ppq,
          notes,
          controls,
          isPercussion: isPerc,
        },
      });
      seqIdx++;
    }
  }

  if (parsedTracks.length === 0) {
    throw new Error('El archivo MIDI no contiene notas reproducibles.');
  }

  return {
    fileName,
    ppq,
    durationSec: Math.max(0.5, midi.duration),
    tempos,
    timeSignatures,
    grid,
    tracks: parsedTracks,
  };
}

/**
 * Export editable session MIDI tracks back to a standard SMF Type 1 `.mid` binary (MIDI-07).
 */
export function exportClipsToSmf(
  tracks: { name: string; channel?: number; clip: MidiTrackClip }[],
  {
    bpm = 120,
    tempos,
    timeSignatures,
  }: {
    bpm?: number;
    tempos?: { ticks: number; bpm: number }[];
    timeSignatures?: { ticks: number; numerator: number; denominator: number }[];
  } = {}
): Uint8Array {
  const midi = new Midi();
  if (tempos && tempos.length > 0) {
    for (const t of tempos) {
      midi.header.tempos.push({ ticks: t.ticks, bpm: t.bpm });
    }
  } else {
    midi.header.setTempo(bpm);
  }
  if (timeSignatures && timeSignatures.length > 0) {
    for (const ts of timeSignatures) {
      midi.header.timeSignatures.push({
        ticks: ts.ticks,
        timeSignature: [ts.numerator, ts.denominator],
      });
    }
  }
  midi.header.update();

  for (const tr of tracks) {
    const outTrack = midi.addTrack();
    outTrack.name = tr.name || tr.clip.name || 'MIDI Track';
    outTrack.channel = tr.clip.isPercussion ? 9 : Math.max(0, Math.min(15, tr.channel ?? 0));
    for (const n of tr.clip.notes ?? []) {
      outTrack.addNote({
        midi: Math.max(0, Math.min(127, Math.round(n.pitch))),
        time: Math.max(0, n.startSec),
        duration: Math.max(0.015, n.durationSec),
        velocity: Math.max(0.01, Math.min(1, n.velocity > 1 ? n.velocity / 127 : n.velocity)),
      });
    }
    for (const c of tr.clip.controls ?? []) {
      if (c.type === 'cc' && c.controller != null) {
        outTrack.addCC({
          number: Math.max(0, Math.min(127, Math.round(c.controller))),
          time: Math.max(0, c.timeSec),
          value: Math.max(0, Math.min(1, c.value > 1 ? c.value / 127 : c.value)),
        });
      } else if (c.type === 'pitch_bend') {
        outTrack.addPitchBend({
          time: Math.max(0, c.timeSec),
          value: Math.max(-1, Math.min(1, c.value / 8192)),
        });
      }
    }
  }

  return midi.toArray();
}
