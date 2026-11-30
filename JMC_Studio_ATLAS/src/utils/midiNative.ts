/**
 * JMC MIDI STUDIO — Native Multitrack Editable SMF Adapter (Section 06 & 29, HN-01..HN-12).
 *
 * Uses the canonical binary SMF parser (`smfCanonical.ts`) directly on raw MTrk chunks
 * so physical track identity is NEVER split into 24 spurious channels by @tonejs/midi.
 * Supports 3 non-destructive import modes:
 *  - 'preserve_physical' (default recommended): 1 musical track per physical MTrk with notes, retaining all internal lanes.
 *  - 'expand_lanes': 1 track per active (port, channel, program) lane when the user explicitly requests lane expansion.
 *  - 'manual': user selects/renames individual tracks or lanes before importing.
 */
import type { MidiTrackClip } from '../types/studio';
import type { ReferenceGrid } from './reference';
import {
  exportCanonicalSmf,
  parseCanonicalSmf,
  suggestInstrumentFamily,
  type CanonicalSmfAnalysis,
  type CanonicalTempoPoint,
  type CanonicalTimeSigPoint,
  type MidiEventLane,
} from './smfCanonical.ts';

export type MidiImportMode = 'preserve_physical' | 'expand_lanes' | 'manual';

export interface ParsedTempoPoint {
  ticks: number;
  timeSec: number;
  bpm: number;
  microsecondsPerBeat?: number;
}

export interface ParsedTimeSigPoint {
  ticks: number;
  timeSec: number;
  numerator: number;
  denominator: number;
}

export interface ParsedMidiTrack {
  index: number;
  physicalTrackId: number;
  name: string;
  instrumentName: string;
  channel: number; // primary 0..15
  channelsUsed: number[]; // human 1..16
  isPercussion: boolean;
  gmProgram: number;
  suggestedFamily: string;
  noteCount: number;
  controlCount: number;
  pitchBendCount: number;
  activeLanes: MidiEventLane[];
  clip: MidiTrackClip;
}

export interface ParsedNativeMidiFile {
  fileName: string;
  format: 0 | 1 | 2;
  ppq: number;
  durationSec: number;
  lastTick: number;
  physicalTrackCount: number;
  musicalTrackCount: number;
  activeLaneCount: number;
  controlOnlyLaneCount: number;
  totalNoteOn: number;
  totalControlChanges: number;
  totalPitchBends: number;
  tempos: ParsedTempoPoint[];
  timeSignatures: ParsedTimeSigPoint[];
  grid: ReferenceGrid;
  tracks: ParsedMidiTrack[];
  expandedLaneTracks: ParsedMidiTrack[];
  warnings: string[];
  canonical: CanonicalSmfAnalysis;
}

export { suggestInstrumentFamily };

/**
 * Parse a `.mid`/`.midi` binary natively via canonical MTrk binary parsing (zero WAV, zero FluidSynth).
 */
export function parseMidiFileToNativeTracks(
  binary: Uint8Array,
  fileName: string,
  { maxBytes = 64 * 1024 * 1024, maxTotalNotes = 250_000 } = {}
): ParsedNativeMidiFile {
  const analysis = parseCanonicalSmf(binary, fileName, { maxBytes, maxTotalNotes });
  const musicalTracks = analysis.tracks.filter((t) => t.noteCount > 0);

  // For SMF Format 0 (single physical MTrk containing multiple channels), propose 1 track per active channel if >1 channel
  let topLevelTracks: ParsedMidiTrack[] = [];
  if (analysis.format === 0 && musicalTracks.length === 1 && musicalTracks[0].activeLanes.length > 1) {
    const src = musicalTracks[0];
    const byChannel = new Map<number, MidiEventLane[]>();
    for (const lane of src.activeLanes) {
      const list = byChannel.get(lane.channel) ?? [];
      list.push(lane);
      byChannel.set(lane.channel, list);
    }
    let idx = 0;
    for (const [ch, chLanes] of [...byChannel.entries()].sort((a, b) => a[0] - b[0])) {
      const chNotes = src.clip.notes.filter((n) => n.channel === ch);
      const chControls = src.clip.controls.filter((c) => c.channel === ch);
      const isPerc = ch === 9;
      const prog = chLanes[0]?.program ?? 0;
      const family = suggestInstrumentFamily(prog, isPerc);
      const name = isPerc ? 'Batería (Ch 10)' : `${family} (Ch ${ch + 1})`;
      topLevelTracks.push({
        index: idx++,
        physicalTrackId: src.physicalTrackId,
        name,
        instrumentName: src.instrumentName,
        channel: ch,
        channelsUsed: [ch + 1],
        isPercussion: isPerc,
        gmProgram: prog,
        suggestedFamily: family,
        noteCount: chNotes.length,
        controlCount: chControls.filter((c) => c.type === 'cc').length,
        pitchBendCount: chControls.filter((c) => c.type === 'pitch_bend').length,
        activeLanes: chLanes,
        clip: {
          ...src.clip,
          name,
          notes: chNotes,
          controls: chControls,
          isPercussion: isPerc,
          soundfontProgram: prog,
          activeLaneCount: chLanes.length,
        },
      });
    }
  } else {
    // SMF Format 1 & 2: preserve exact physical MTrk musical tracks (e.g. 6 physical tracks for Historia Negra!)
    topLevelTracks = musicalTracks.map((pt, idx) => {
      const channelsUsed = [...new Set(pt.activeLanes.map((l) => l.channel + 1))].sort((a, b) => a - b);
      return {
        index: idx,
        physicalTrackId: pt.physicalTrackId,
        name: pt.displayName,
        instrumentName: pt.instrumentName,
        channel: pt.primaryChannel,
        channelsUsed,
        isPercussion: pt.isPercussion,
        gmProgram: pt.primaryProgram,
        suggestedFamily: pt.suggestedFamily,
        noteCount: pt.noteCount,
        controlCount: pt.controlCount,
        pitchBendCount: pt.pitchBendCount,
        activeLanes: pt.activeLanes,
        clip: pt.clip,
      };
    });
  }

  // Also precompute expanded per-lane tracks for optional 'expand_lanes' mode (e.g. 24 lanes)
  const expandedLaneTracks: ParsedMidiTrack[] = [];
  let expIdx = 0;
  for (const pt of musicalTracks) {
    for (const lane of pt.activeLanes) {
      const laneNotes = pt.clip.notes.filter(
        (n) => n.channel === lane.channel && (n.port ?? 0) === lane.port && (n.program ?? lane.program) === lane.program
      );
      const laneControls = pt.clip.controls.filter(
        (c) => c.channel === lane.channel && (c.port ?? 0) === lane.port
      );
      const label = `${pt.displayName} · Ch ${lane.channel + 1}`;
      expandedLaneTracks.push({
        index: expIdx++,
        physicalTrackId: pt.physicalTrackId,
        name: label,
        instrumentName: pt.instrumentName,
        channel: lane.channel,
        channelsUsed: [lane.channel + 1],
        isPercussion: lane.isPercussion,
        gmProgram: lane.program,
        suggestedFamily: suggestInstrumentFamily(lane.program, lane.isPercussion),
        noteCount: laneNotes.length,
        controlCount: lane.controlCount,
        pitchBendCount: lane.pitchBendCount,
        activeLanes: [lane],
        clip: {
          ...pt.clip,
          name: label,
          notes: laneNotes,
          controls: laneControls,
          isPercussion: lane.isPercussion,
          soundfontProgram: lane.program,
          activeLaneCount: 1,
        },
      });
    }
  }

  return {
    fileName,
    format: analysis.format,
    ppq: analysis.ppq,
    durationSec: analysis.durationSec,
    lastTick: analysis.lastTick,
    physicalTrackCount: analysis.physicalTrackCount,
    musicalTrackCount: analysis.musicalTrackCount,
    activeLaneCount: analysis.activeLaneCount,
    controlOnlyLaneCount: analysis.controlOnlyLaneCount,
    totalNoteOn: analysis.totalNoteOn,
    totalControlChanges: analysis.totalControlChanges,
    totalPitchBends: analysis.totalPitchBends,
    tempos: analysis.tempos.map((t: CanonicalTempoPoint) => ({
      ticks: t.ticks,
      timeSec: t.timeSec,
      bpm: t.bpm,
      microsecondsPerBeat: t.microsecondsPerBeat,
    })),
    timeSignatures: analysis.timeSignatures.map((ts: CanonicalTimeSigPoint) => ({
      ticks: ts.ticks,
      timeSec: ts.timeSec,
      numerator: ts.numerator,
      denominator: ts.denominator,
    })),
    grid: analysis.grid,
    tracks: topLevelTracks,
    expandedLaneTracks,
    warnings: analysis.warnings,
    canonical: analysis,
  };
}

/**
 * Lossless SMF Type 1 exporter preserving exact PPQ, tempo/meter maps, ticks, canonical velocity (1..127), CC, and PitchBend.
 */
export function exportClipsToSmf(
  tracks: { name: string; channel?: number; clip: MidiTrackClip }[],
  {
    ppq,
    bpm = 120,
    tempos,
    timeSignatures,
  }: {
    ppq?: number;
    bpm?: number;
    tempos?: { ticks: number; bpm?: number; microsecondsPerBeat?: number }[];
    timeSignatures?: { ticks: number; numerator: number; denominator: number }[];
  } = {}
): Uint8Array {
  return exportCanonicalSmf(tracks, {
    ppq: ppq ?? tracks[0]?.clip?.ppq ?? 480,
    bpm,
    tempos,
    timeSignatures,
  });
}
