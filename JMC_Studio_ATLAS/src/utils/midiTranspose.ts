/**
 * JMC Studio ATLAS 4.1.2 — Pure MIDI Note Transposition Utilities.
 *
 * Preserves note timing (startSec, durationSec), velocity, channel, id, and all musical intervals
 * strictly within MIDI pitch range [0, 127] without silently collapsing chords at range boundaries.
 */
import type { MidiNoteEvent } from '../types/studio';

export interface TransposeResult {
  notes: MidiNoteEvent[];
  changedCount: number;
  appliedDelta: number;
  requestedDelta: number;
  clampedByRange: boolean;
}

/**
 * Computes the maximum safe transposition delta in semitones for a group of notes
 * so that EVERY note in the group stays within [0, 127] and ALL intervals between
 * notes are preserved intact (no silent interval distortion!).
 */
export function computeSafeTransposeDelta(
  targetNotes: readonly MidiNoteEvent[],
  requestedSemitones: number
): number {
  const delta = Math.trunc(requestedSemitones);
  if (delta === 0 || targetNotes.length === 0) return 0;

  let minPitch = 127;
  let maxPitch = 0;
  for (const n of targetNotes) {
    if (n.pitch < minPitch) minPitch = n.pitch;
    if (n.pitch > maxPitch) maxPitch = n.pitch;
  }

  if (delta > 0) {
    const maxAllowedUp = Math.max(0, 127 - maxPitch);
    return Math.min(delta, maxAllowedUp);
  }
  const maxAllowedDown = Math.max(0, minPitch);
  const down = Math.min(-delta, maxAllowedDown);
  return down === 0 ? 0 : -down;
}

/**
 * Transposes the selected notes (by id) in a clip by `requestedSemitones`.
 * Preserves startSec, durationSec, velocity, channel, and all other note attributes.
 * Never mutates the input array or note objects.
 */
export function transposeMidiNotes(
  notes: readonly MidiNoteEvent[],
  selectedIds: ReadonlySet<string>,
  requestedSemitones: number
): TransposeResult {
  const req = Math.trunc(requestedSemitones);
  if (req === 0 || selectedIds.size === 0 || notes.length === 0) {
    return {
      notes: notes.slice(),
      changedCount: 0,
      appliedDelta: 0,
      requestedDelta: req,
      clampedByRange: false,
    };
  }

  const targets = notes.filter((n) => selectedIds.has(n.id));
  if (targets.length === 0) {
    return {
      notes: notes.slice(),
      changedCount: 0,
      appliedDelta: 0,
      requestedDelta: req,
      clampedByRange: false,
    };
  }

  const appliedDelta = computeSafeTransposeDelta(targets, req);
  if (appliedDelta === 0) {
    return {
      notes: notes.slice(),
      changedCount: 0,
      appliedDelta: 0,
      requestedDelta: req,
      clampedByRange: true,
    };
  }

  let changedCount = 0;
  const nextNotes = notes.map((n) => {
    if (!selectedIds.has(n.id)) return n;
    changedCount++;
    return {
      ...n,
      pitch: n.pitch + appliedDelta,
    };
  });

  return {
    notes: nextNotes,
    changedCount,
    appliedDelta,
    requestedDelta: req,
    clampedByRange: appliedDelta !== req,
  };
}
