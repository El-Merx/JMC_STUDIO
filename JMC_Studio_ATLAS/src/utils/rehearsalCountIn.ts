import type { CountInMode } from '../types/studio';
import type { MeterBeatGrid } from './tempoAnalysis';

export interface RehearsalTick {
  beforeStartSec: number;
  beat: number;
  accent: boolean;
}

export function planRehearsalCountIn(
  mode: CountInMode,
  cursor: number,
  bpm: number,
  signature: string,
  grid?: MeterBeatGrid | null,
): RehearsalTick[] {
  if (mode === 'off') return [];
  const [numerator, denominator] = signature.split('/').map(Number);
  const fallbackStep = 60 / Math.max(1, bpm) * (4 / (denominator || 4));
  const fallbackBeats = numerator || 4;
  const meters = grid?.meterBeats;
  let index = grid?.findIndex(time => time >= cursor - 1e-6) ?? -1;
  if (index === -1) index = grid?.length ?? 0;
  let syntheticBeat = meters?.[index]?.beat ?? ((index % fallbackBeats) || 0);
  let remaining = mode === 'countdown_321' ? 3 : (mode === '2_bars' ? 2 : 1) *
    (meters?.[Math.max(0, Math.min(index, meters.length - 1))]?.numerator ?? fallbackBeats);
  const first = meters?.[0];
  const firstStep = first && first.quarterBpm > 0
    ? 60 / first.quarterBpm * 4 / first.denominator
    : fallbackStep;
  const result: RehearsalTick[] = [];
  // Work backwards from the cursor so tempo and meter boundaries retain their project positions.
  while (remaining-- > 0) {
    index--;
    const meter = meters?.[index];
    const beatsPerBar = meter?.numerator ?? first?.numerator ?? fallbackBeats;
    syntheticBeat = meter?.beat ?? (syntheticBeat + beatsPerBar - 1) % beatsPerBar;
    const time = grid?.[index] ?? ((grid?.[0] ?? cursor) + index * firstStep);
    result.unshift({ beforeStartSec: Math.max(0, cursor - time), beat: syntheticBeat + 1, accent: syntheticBeat === 0 });
    // When traversing a meter change for two bars, use the preceding bar's actual numerator.
    if (mode === '2_bars' && meter?.beat === 0 && result.length === meter.numerator) {
      remaining = meters?.[index - 1]?.numerator ?? beatsPerBar;
    }
  }
  if (mode === 'countdown_321') {
    return result.map((tick, index) => ({ ...tick, beat: 3 - index, accent: index === 2 }));
  }
  return result;
}
