/**
 * JMC MIDI STUDIO — Piano Roll helpers (quantize, transpose, velocity), .mid export via @tonejs/midi, and WebMIDI helper.
 */
import toneMidi from '@tonejs/midi';
import type { MidiNoteEvent } from '../types/studio';
const { Midi } = toneMidi as typeof import('@tonejs/midi');

export const NOTE_NAMES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

export function midiPitchToLabel(pitch: number): string {
  const p = Math.max(0, Math.min(127, Math.round(pitch)));
  const octave = Math.floor(p / 12) - 1;
  return `${NOTE_NAMES_SHARP[p % 12]}${octave}`;
}

export function quantizeMidiNotes(
  notes: readonly MidiNoteEvent[],
  bpm: number,
  gridBeats = 0.25,
  strength = 1.0
): MidiNoteEvent[] {
  const stepSec = (60 / Math.max(20, Math.min(300, bpm || 120))) * Math.max(0.0625, gridBeats);
  const s = Math.max(0, Math.min(1, strength));
  return notes.map((n) => {
    const snapped = Math.round(n.startSec / stepSec) * stepSec;
    const nextStart = Math.max(0, n.startSec + (snapped - n.startSec) * s);
    return { ...n, startSec: Math.round(nextStart * 10000) / 10000 };
  });
}

export function transposeMidiNotes(notes: readonly MidiNoteEvent[], semitones: number): MidiNoteEvent[] {
  const d = Math.round(semitones);
  return notes.map((n) => ({ ...n, pitch: Math.max(0, Math.min(127, n.pitch + d)) }));
}

export function exportNotesToMidiBytes(notes: readonly MidiNoteEvent[], bpm = 120, trackName = 'JMC ATLAS Track'): Uint8Array {
  const midi = new Midi();
  midi.header.setTempo(Math.max(20, Math.min(300, bpm || 120)));
  const track = midi.addTrack();
  track.name = trackName;
  for (const n of notes) {
    track.addNote({
      midi: Math.max(0, Math.min(127, Math.round(n.pitch))),
      time: Math.max(0, n.startSec),
      duration: Math.max(0.02, n.durationSec),
      velocity: Math.max(0.01, Math.min(1, (n.velocity ?? 96) / 127)),
    });
  }
  return midi.toArray();
}

export interface WebMidiPortInfo {
  id: string;
  name: string;
  manufacturer: string;
  type: 'input' | 'output';
}

export async function requestWebMidiPorts(): Promise<{ supported: boolean; inputs: WebMidiPortInfo[]; outputs: WebMidiPortInfo[]; error?: string }> {
  if (typeof navigator === 'undefined' || typeof (navigator as Navigator & { requestMIDIAccess?: unknown }).requestMIDIAccess !== 'function') {
    return { supported: false, inputs: [], outputs: [], error: 'WebMIDI no está disponible en este entorno.' };
  }
  try {
    const access = await (navigator as Navigator & { requestMIDIAccess: () => Promise<MIDIAccess> }).requestMIDIAccess();
    const inputs: WebMidiPortInfo[] = [];
    const outputs: WebMidiPortInfo[] = [];
    access.inputs.forEach((p) => inputs.push({ id: p.id, name: p.name || 'MIDI In', manufacturer: p.manufacturer || '', type: 'input' }));
    access.outputs.forEach((p) => outputs.push({ id: p.id, name: p.name || 'MIDI Out', manufacturer: p.manufacturer || '', type: 'output' }));
    return { supported: true, inputs, outputs };
  } catch (e) {
    return { supported: false, inputs: [], outputs: [], error: String((e as Error)?.message || e) };
  }
}
