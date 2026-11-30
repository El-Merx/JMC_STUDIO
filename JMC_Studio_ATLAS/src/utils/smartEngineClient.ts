/**
 * Frontend HTTP client for JMC SMART ENGINE (Key/Chords/Structure, Audio-to-MIDI, Denoising, Model Manager).
 */
import type { MidiNoteEvent } from '../types/studio';

const H = { 'x-jmc-studio': '1' };

export interface SmartAnalysisResult {
  ok: boolean;
  sampleRate: number;
  durationSec: number;
  key: { tonic: string; mode: string; label: string; confidence: number };
  chords: { startSec: number; endSec: number; chord: string; confidence: number }[];
  structure: { name: string; startSec: number; endSec: number }[];
}

export interface SmartModelEntry {
  id: string;
  name: string;
  category: string;
  license: string;
  minVramMb: number;
  estimatedSizeMb: number;
  builtin: boolean;
  installed: boolean;
  verified: boolean;
  description: string;
}

export async function analyzeAudioWithSmartEngine(wavBytes: ArrayBuffer): Promise<SmartAnalysisResult> {
  const res = await fetch('/api/smart/analyze', {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'audio/wav' },
    body: wavBytes,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
  return data as SmartAnalysisResult;
}

export async function extractMidiFromAudio(
  wavBytes: ArrayBuffer,
  mode: 'mono' | 'poly' | 'drums' = 'mono',
  bpm = 120
): Promise<{ ok: boolean; mode: string; noteCount: number; notes: MidiNoteEvent[] }> {
  const res = await fetch(`/api/smart/audio-to-midi?mode=${mode}&bpm=${bpm}`, {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'audio/wav' },
    body: wavBytes,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
  const raw = data as { ok: boolean; mode: string; noteCount: number; notes: Omit<MidiNoteEvent, 'id'>[] };
  return {
    ...raw,
    notes: raw.notes.map((n, i) => ({ ...n, id: `smart-n-${i}-${n.pitch}` })),
  };
}

export async function denoiseWavWithSmartEngine(wavBytes: ArrayBuffer, strength = 0.85): Promise<ArrayBuffer> {
  const res = await fetch(`/api/smart/denoise?strength=${strength}`, {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'audio/wav' },
    body: wavBytes,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
    throw new Error(err.message || `HTTP ${res.status}`);
  }
  return res.arrayBuffer();
}

export async function listSmartModels(): Promise<{ modelsDir: string; models: SmartModelEntry[] }> {
  const res = await fetch('/api/models', { headers: H });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
  return data;
}
