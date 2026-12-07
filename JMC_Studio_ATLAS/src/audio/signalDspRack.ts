/**
 * JMC SIGNAL DSP — 20 Real Stereo Float32 DSP Processors.
 * Deterministic, sample-rate aware, stateful per slot, supporting bypass, dry/wet, A/B and PDC latency reporting.
 */
import type { SignalDspProcessorType, SignalDspSlot } from '../types/studio';

export interface DspParamSpec {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  unit?: string;
}

export interface DspProcessorMeta {
  type: SignalDspProcessorType;
  label: string;
  category: 'EQ & Filter' | 'Dynamics' | 'Time & Space' | 'Modulation' | 'Color' | 'Utility';
  latencySamples: number;
  params: DspParamSpec[];
}

export const SIGNAL_DSP_CATALOG: Record<SignalDspProcessorType, DspProcessorMeta> = {
  parametric_eq: {
    type: 'parametric_eq', label: 'Parametric EQ', category: 'EQ & Filter', latencySamples: 0,
    params: [
      { key: 'lowFreq', label: 'Low Hz', min: 40, max: 400, step: 5, defaultValue: 100, unit: 'Hz' },
      { key: 'lowGain', label: 'Low dB', min: -18, max: 18, step: 0.5, defaultValue: 0, unit: 'dB' },
      { key: 'midFreq', label: 'Mid Hz', min: 250, max: 6000, step: 25, defaultValue: 1200, unit: 'Hz' },
      { key: 'midGain', label: 'Mid dB', min: -18, max: 18, step: 0.5, defaultValue: 0, unit: 'dB' },
      { key: 'midQ', label: 'Mid Q', min: 0.4, max: 8, step: 0.1, defaultValue: 1.2 },
      { key: 'highFreq', label: 'High Hz', min: 2500, max: 16000, step: 100, defaultValue: 8000, unit: 'Hz' },
      { key: 'highGain', label: 'High dB', min: -18, max: 18, step: 0.5, defaultValue: 0, unit: 'dB' },
    ],
  },
  graphic_eq: {
    type: 'graphic_eq', label: 'Graphic EQ 7-Band', category: 'EQ & Filter', latencySamples: 0,
    params: [
      { key: 'b63', label: '63 Hz', min: -12, max: 12, step: 0.5, defaultValue: 0, unit: 'dB' },
      { key: 'b160', label: '160 Hz', min: -12, max: 12, step: 0.5, defaultValue: 0, unit: 'dB' },
      { key: 'b400', label: '400 Hz', min: -12, max: 12, step: 0.5, defaultValue: 0, unit: 'dB' },
      { key: 'b1k', label: '1 kHz', min: -12, max: 12, step: 0.5, defaultValue: 0, unit: 'dB' },
      { key: 'b2k5', label: '2.5 kHz', min: -12, max: 12, step: 0.5, defaultValue: 0, unit: 'dB' },
      { key: 'b6k3', label: '6.3 kHz', min: -12, max: 12, step: 0.5, defaultValue: 0, unit: 'dB' },
      { key: 'b12k', label: '12 kHz', min: -12, max: 12, step: 0.5, defaultValue: 0, unit: 'dB' },
    ],
  },
  hpf: {
    type: 'hpf', label: 'High-Pass Filter', category: 'EQ & Filter', latencySamples: 0,
    params: [
      { key: 'freq', label: 'Cutoff', min: 20, max: 2000, step: 5, defaultValue: 80, unit: 'Hz' },
      { key: 'q', label: 'Resonance', min: 0.5, max: 6, step: 0.1, defaultValue: 0.707 },
    ],
  },
  lpf: {
    type: 'lpf', label: 'Low-Pass Filter', category: 'EQ & Filter', latencySamples: 0,
    params: [
      { key: 'freq', label: 'Cutoff', min: 200, max: 20000, step: 50, defaultValue: 16000, unit: 'Hz' },
      { key: 'q', label: 'Resonance', min: 0.5, max: 6, step: 0.1, defaultValue: 0.707 },
    ],
  },
  compressor: {
    type: 'compressor', label: 'Compressor', category: 'Dynamics', latencySamples: 0,
    params: [
      { key: 'threshold', label: 'Threshold', min: -48, max: 0, step: 0.5, defaultValue: -18, unit: 'dB' },
      { key: 'ratio', label: 'Ratio', min: 1, max: 20, step: 0.5, defaultValue: 4 },
      { key: 'attackMs', label: 'Attack', min: 0.5, max: 100, step: 0.5, defaultValue: 10, unit: 'ms' },
      { key: 'releaseMs', label: 'Release', min: 20, max: 1000, step: 10, defaultValue: 150, unit: 'ms' },
      { key: 'makeupDb', label: 'Makeup', min: -6, max: 24, step: 0.5, defaultValue: 0, unit: 'dB' },
    ],
  },
  limiter: {
    type: 'limiter', label: 'Look-Ahead Limiter', category: 'Dynamics', latencySamples: 64,
    params: [
      { key: 'ceilingDb', label: 'Ceiling', min: -6, max: 0, step: 0.1, defaultValue: -1.0, unit: 'dBTP' },
      { key: 'driveDb', label: 'Drive', min: 0, max: 24, step: 0.5, defaultValue: 0, unit: 'dB' },
      { key: 'releaseMs', label: 'Release', min: 10, max: 500, step: 5, defaultValue: 60, unit: 'ms' },
    ],
  },
  noise_gate: {
    type: 'noise_gate', label: 'Noise Gate', category: 'Dynamics', latencySamples: 0,
    params: [
      { key: 'threshold', label: 'Threshold', min: -72, max: -6, step: 1, defaultValue: -42, unit: 'dB' },
      { key: 'rangeDb', label: 'Range', min: -80, max: 0, step: 1, defaultValue: -60, unit: 'dB' },
      { key: 'attackMs', label: 'Attack', min: 0.5, max: 50, step: 0.5, defaultValue: 2, unit: 'ms' },
      { key: 'releaseMs', label: 'Release', min: 15, max: 500, step: 5, defaultValue: 80, unit: 'ms' },
    ],
  },
  expander: {
    type: 'expander', label: 'Downward Expander', category: 'Dynamics', latencySamples: 0,
    params: [
      { key: 'threshold', label: 'Threshold', min: -60, max: 0, step: 1, defaultValue: -32, unit: 'dB' },
      { key: 'ratio', label: 'Ratio', min: 1, max: 8, step: 0.25, defaultValue: 2.5 },
      { key: 'releaseMs', label: 'Release', min: 20, max: 500, step: 5, defaultValue: 100, unit: 'ms' },
    ],
  },
  de_esser: {
    type: 'de_esser', label: 'De-Esser', category: 'Dynamics', latencySamples: 0,
    params: [
      { key: 'freq', label: 'Sibilance Hz', min: 3500, max: 11000, step: 100, defaultValue: 6500, unit: 'Hz' },
      { key: 'threshold', label: 'Threshold', min: -42, max: 0, step: 1, defaultValue: -20, unit: 'dB' },
      { key: 'amount', label: 'Max Cut', min: 0, max: 18, step: 0.5, defaultValue: 8, unit: 'dB' },
    ],
  },
  reverb: {
    type: 'reverb', label: 'Algorithmic Reverb', category: 'Time & Space', latencySamples: 0,
    params: [
      { key: 'roomSize', label: 'Size', min: 0.1, max: 0.98, step: 0.02, defaultValue: 0.6 },
      { key: 'damping', label: 'Damping', min: 0.05, max: 0.95, step: 0.05, defaultValue: 0.45 },
      { key: 'preDelayMs', label: 'Pre-Delay', min: 0, max: 120, step: 2, defaultValue: 12, unit: 'ms' },
    ],
  },
  delay: {
    type: 'delay', label: 'Stereo / Ping-Pong Delay', category: 'Time & Space', latencySamples: 0,
    params: [
      { key: 'timeMs', label: 'Time', min: 10, max: 1500, step: 5, defaultValue: 320, unit: 'ms' },
      { key: 'feedback', label: 'Feedback', min: 0, max: 0.9, step: 0.02, defaultValue: 0.35 },
      { key: 'pingPong', label: 'Ping-Pong', min: 0, max: 1, step: 1, defaultValue: 1 },
      { key: 'toneHz', label: 'LPF Hz', min: 800, max: 16000, step: 100, defaultValue: 6000, unit: 'Hz' },
    ],
  },
  chorus: {
    type: 'chorus', label: 'Stereo Chorus', category: 'Modulation', latencySamples: 0,
    params: [
      { key: 'rateHz', label: 'Rate', min: 0.1, max: 6, step: 0.1, defaultValue: 0.8, unit: 'Hz' },
      { key: 'depthMs', label: 'Depth', min: 0.5, max: 12, step: 0.5, defaultValue: 4, unit: 'ms' },
    ],
  },
  flanger: {
    type: 'flanger', label: 'Stereo Flanger', category: 'Modulation', latencySamples: 0,
    params: [
      { key: 'rateHz', label: 'Rate', min: 0.05, max: 5, step: 0.05, defaultValue: 0.35, unit: 'Hz' },
      { key: 'depthMs', label: 'Depth', min: 0.2, max: 6, step: 0.1, defaultValue: 2.2, unit: 'ms' },
      { key: 'feedback', label: 'Feedback', min: -0.85, max: 0.85, step: 0.05, defaultValue: 0.45 },
    ],
  },
  phaser: {
    type: 'phaser', label: '4-Stage Phaser', category: 'Modulation', latencySamples: 0,
    params: [
      { key: 'rateHz', label: 'Rate', min: 0.05, max: 5, step: 0.05, defaultValue: 0.5, unit: 'Hz' },
      { key: 'minHz', label: 'Min Hz', min: 150, max: 1200, step: 25, defaultValue: 300, unit: 'Hz' },
      { key: 'maxHz', label: 'Max Hz', min: 1200, max: 6000, step: 50, defaultValue: 2800, unit: 'Hz' },
      { key: 'feedback', label: 'Feedback', min: 0, max: 0.85, step: 0.05, defaultValue: 0.4 },
    ],
  },
  saturation: {
    type: 'saturation', label: 'Tube / Tape Saturation', category: 'Color', latencySamples: 0,
    params: [
      { key: 'drive', label: 'Drive', min: 0, max: 24, step: 0.5, defaultValue: 6, unit: 'dB' },
      { key: 'bias', label: 'Asymmetry', min: 0, max: 0.5, step: 0.02, defaultValue: 0.1 },
      { key: 'outputDb', label: 'Output', min: -18, max: 6, step: 0.5, defaultValue: 0, unit: 'dB' },
    ],
  },
  distortion: {
    type: 'distortion', label: 'Overdrive / Distortion', category: 'Color', latencySamples: 0,
    params: [
      { key: 'drive', label: 'Drive', min: 0, max: 36, step: 1, defaultValue: 14, unit: 'dB' },
      { key: 'toneHz', label: 'Tone', min: 800, max: 14000, step: 100, defaultValue: 4500, unit: 'Hz' },
      { key: 'outputDb', label: 'Output', min: -24, max: 6, step: 0.5, defaultValue: -3, unit: 'dB' },
    ],
  },
  transient_shaper: {
    type: 'transient_shaper', label: 'Transient Shaper', category: 'Dynamics', latencySamples: 0,
    params: [
      { key: 'attack', label: 'Attack', min: -100, max: 100, step: 2, defaultValue: 25, unit: '%' },
      { key: 'sustain', label: 'Sustain', min: -100, max: 100, step: 2, defaultValue: 0, unit: '%' },
    ],
  },
  stereo_width: {
    type: 'stereo_width', label: 'Stereo Imager (M/S)', category: 'Utility', latencySamples: 0,
    params: [
      { key: 'width', label: 'Width', min: 0, max: 200, step: 2, defaultValue: 100, unit: '%' },
      { key: 'monoBassHz', label: 'Mono Bass', min: 0, max: 300, step: 10, defaultValue: 0, unit: 'Hz' },
    ],
  },
  phase_control: {
    type: 'phase_control', label: 'Phase & Polarity', category: 'Utility', latencySamples: 0,
    params: [
      { key: 'invertL', label: 'Invert L', min: 0, max: 1, step: 1, defaultValue: 0 },
      { key: 'invertR', label: 'Invert R', min: 0, max: 1, step: 1, defaultValue: 0 },
      { key: 'swapLR', label: 'Swap L/R', min: 0, max: 1, step: 1, defaultValue: 0 },
    ],
  },
  gain: {
    type: 'gain', label: 'Utility Gain & Trim', category: 'Utility', latencySamples: 0,
    params: [
      { key: 'gainDb', label: 'Gain', min: -36, max: 24, step: 0.25, defaultValue: 0, unit: 'dB' },
      { key: 'balance', label: 'Balance', min: -1, max: 1, step: 0.02, defaultValue: 0 },
    ],
  },
};

export function createDefaultDspSlot(type: SignalDspProcessorType, id = `dsp-${type}-${Math.random().toString(36).slice(2, 7)}`): SignalDspSlot {
  const meta = SIGNAL_DSP_CATALOG[type];
  const params: Record<string, number> = {};
  for (const p of meta.params) params[p.key] = p.defaultValue;
  return {
    id,
    type,
    enabled: true,
    dryWet: type === 'reverb' || type === 'delay' ? 30 : 100,
    params,
    activeSlotAB: 'A',
    latencySamples: meta.latencySamples,
  };
}

export interface ChannelSignalFxKnobSpec {
  id: string;
  type: SignalDspProcessorType;
  shortLabel: string;
  label: string;
  accent: string;
  /** Primary knob control target: either 'dryWet' or a param key from SIGNAL_DSP_CATALOG */
  knobTarget: 'dryWet' | string;
  min: number;
  max: number;
  step: number;
  resetValue: number;
  unit: string;
}

/**
 * JMC SIGNAL FX — 7 independent per-channel native DSP processors.
 * Available by default on every channel, initially disabled (enabled: false).
 */
export const DEFAULT_CHANNEL_SIGNAL_FX_SPECS: readonly ChannelSignalFxKnobSpec[] = [
  { id: 'jmc-ch-eq', type: 'parametric_eq', shortLabel: 'EQ', label: 'Ecualizador', accent: '#52D9C7', knobTarget: 'midGain', min: -12, max: 12, step: 0.5, resetValue: 0, unit: ' dB' },
  { id: 'jmc-ch-comp', type: 'compressor', shortLabel: 'COMP', label: 'Compresor', accent: '#70A5F5', knobTarget: 'threshold', min: -48, max: 0, step: 0.5, resetValue: -18, unit: ' dB' },
  { id: 'jmc-ch-reverb', type: 'reverb', shortLabel: 'REV', label: 'Reverb', accent: '#AB91E8', knobTarget: 'dryWet', min: 0, max: 100, step: 1, resetValue: 25, unit: '%' },
  { id: 'jmc-ch-delay', type: 'delay', shortLabel: 'DLY', label: 'Delay', accent: '#38BDF8', knobTarget: 'dryWet', min: 0, max: 100, step: 1, resetValue: 25, unit: '%' },
  { id: 'jmc-ch-gate', type: 'noise_gate', shortLabel: 'GATE', label: 'Gate', accent: '#F2C166', knobTarget: 'threshold', min: -72, max: -6, step: 1, resetValue: -42, unit: ' dB' },
  { id: 'jmc-ch-deesser', type: 'de_esser', shortLabel: 'DE-S', label: 'De-Esser', accent: '#E99B80', knobTarget: 'amount', min: 0, max: 18, step: 0.5, resetValue: 6, unit: ' dB' },
  { id: 'jmc-ch-limiter', type: 'limiter', shortLabel: 'LIM', label: 'Limitador', accent: '#F472B6', knobTarget: 'ceilingDb', min: -6, max: 0, step: 0.1, resetValue: -1.0, unit: ' dB' },
];

export function createDefaultChannelSignalFx(): SignalDspSlot[] {
  return DEFAULT_CHANNEL_SIGNAL_FX_SPECS.map((spec) => {
    const slot = createDefaultDspSlot(spec.type, spec.id);
    slot.enabled = false;
    if (spec.knobTarget === 'dryWet') {
      slot.dryWet = spec.resetValue;
    } else if (typeof slot.params[spec.knobTarget] === 'number') {
      slot.params[spec.knobTarget] = spec.resetValue;
    }
    return slot;
  });
}

export function ensureDefaultChannelSignalFx(existing?: readonly SignalDspSlot[]): SignalDspSlot[] {
  const list = existing ? existing.map((s) => ({ ...s, params: { ...s.params } })) : [];
  const defaults = createDefaultChannelSignalFx();
  for (const def of defaults) {
    const hasMatch = list.some((s) => s.id === def.id || s.type === def.type);
    if (!hasMatch) {
      list.push(def);
    }
  }
  return list;
}

function dbToLin(db: number): number { return Math.pow(10, db / 20); }
function numParam(slot: SignalDspSlot, key: string, def: number): number {
  const raw = slot.params?.[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : def;
}

class Biquad {
  b0 = 1; b1 = 0; b2 = 0; a1 = 0; a2 = 0;
  x1 = 0; x2 = 0; y1 = 0; y2 = 0;

  setPeaking(fs: number, f0: number, q: number, db: number) {
    const A = Math.pow(10, db / 40);
    const w0 = (2 * Math.PI * Math.min(fs * 0.48, Math.max(10, f0))) / fs;
    const alpha = Math.sin(w0) / (2 * Math.max(0.1, q));
    const cosw = Math.cos(w0);
    const a0 = 1 + alpha / A;
    this.b0 = (1 + alpha * A) / a0;
    this.b1 = (-2 * cosw) / a0;
    this.b2 = (1 - alpha * A) / a0;
    this.a1 = (-2 * cosw) / a0;
    this.a2 = (1 - alpha / A) / a0;
  }
  setLowShelf(fs: number, f0: number, db: number) {
    const A = Math.pow(10, db / 40);
    const w0 = (2 * Math.PI * Math.min(fs * 0.45, Math.max(10, f0))) / fs;
    const cosw = Math.cos(w0);
    const sq = 2 * Math.sqrt(A) * (Math.sin(w0) / Math.SQRT2);
    const a0 = (A + 1) + (A - 1) * cosw + sq;
    this.b0 = (A * ((A + 1) - (A - 1) * cosw + sq)) / a0;
    this.b1 = (2 * A * ((A - 1) - (A + 1) * cosw)) / a0;
    this.b2 = (A * ((A + 1) - (A - 1) * cosw - sq)) / a0;
    this.a1 = (-2 * ((A - 1) + (A + 1) * cosw)) / a0;
    this.a2 = ((A + 1) + (A - 1) * cosw - sq) / a0;
  }
  setHighShelf(fs: number, f0: number, db: number) {
    const A = Math.pow(10, db / 40);
    const w0 = (2 * Math.PI * Math.min(fs * 0.45, Math.max(10, f0))) / fs;
    const cosw = Math.cos(w0);
    const sq = 2 * Math.sqrt(A) * (Math.sin(w0) / Math.SQRT2);
    const a0 = (A + 1) - (A - 1) * cosw + sq;
    this.b0 = (A * ((A + 1) + (A - 1) * cosw + sq)) / a0;
    this.b1 = (-2 * A * ((A - 1) + (A + 1) * cosw)) / a0;
    this.b2 = (A * ((A + 1) + (A - 1) * cosw - sq)) / a0;
    this.a1 = (2 * ((A - 1) - (A + 1) * cosw)) / a0;
    this.a2 = ((A + 1) - (A - 1) * cosw - sq) / a0;
  }
  setHighPass(fs: number, f0: number, q: number) {
    const w0 = (2 * Math.PI * Math.min(fs * 0.48, Math.max(10, f0))) / fs;
    const cosw = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.max(0.2, q));
    const a0 = 1 + alpha;
    this.b0 = ((1 + cosw) / 2) / a0;
    this.b1 = (-(1 + cosw)) / a0;
    this.b2 = ((1 + cosw) / 2) / a0;
    this.a1 = (-2 * cosw) / a0;
    this.a2 = (1 - alpha) / a0;
  }
  setLowPass(fs: number, f0: number, q: number) {
    const w0 = (2 * Math.PI * Math.min(fs * 0.48, Math.max(10, f0))) / fs;
    const cosw = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.max(0.2, q));
    const a0 = 1 + alpha;
    this.b0 = ((1 - cosw) / 2) / a0;
    this.b1 = (1 - cosw) / a0;
    this.b2 = ((1 - cosw) / 2) / a0;
    this.a1 = (-2 * cosw) / a0;
    this.a2 = (1 - alpha) / a0;
  }
  setBandPass(fs: number, f0: number, q: number) {
    const w0 = (2 * Math.PI * Math.min(fs * 0.48, Math.max(20, f0))) / fs;
    const cosw = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.max(0.2, q));
    const a0 = 1 + alpha;
    this.b0 = alpha / a0;
    this.b1 = 0;
    this.b2 = -alpha / a0;
    this.a1 = (-2 * cosw) / a0;
    this.a2 = (1 - alpha) / a0;
  }
  tick(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x;
    this.y2 = this.y1; this.y1 = Number.isFinite(y) ? y : 0;
    return this.y1;
  }
}

interface SlotRuntime {
  type: SignalDspProcessorType;
  biquadsL: Biquad[];
  biquadsR: Biquad[];
  env: number;
  envFast: number;
  envSlow: number;
  gainSmooth: number;
  lfoPhase: number;
  delayL?: Float32Array;
  delayR?: Float32Array;
  delayIdx: number;
  combsL?: { buf: Float32Array; idx: number; lp: number }[];
  combsR?: { buf: Float32Array; idx: number; lp: number }[];
  apsL?: { buf: Float32Array; idx: number }[];
  apsR?: { buf: Float32Array; idx: number }[];
  apStateL: Float32Array;
  apStateR: Float32Array;
  lastFbL: number;
  lastFbR: number;
  lookL?: Float32Array;
  lookR?: Float32Array;
  dryLookL?: Float32Array;
  dryLookR?: Float32Array;
  lookIdx: number;
}

const COMB_TUNINGS = [1116, 1188, 1277, 1356];
const AP_TUNINGS = [556, 441];
const GRAPHIC_BANDS = [
  ['b63', 63], ['b160', 160], ['b400', 400], ['b1k', 1000], ['b2k5', 2500], ['b6k3', 6300], ['b12k', 12000],
] as const;

export class SignalDspRack {
  readonly sampleRate: number;
  private readonly states = new Map<string, SlotRuntime>();
  private dryL = new Float32Array(0);
  private dryR = new Float32Array(0);

  constructor(sampleRate = 48000) {
    this.sampleRate = sampleRate;
  }

  reset(): void {
    this.states.clear();
  }

  static totalLatencySamples(slots: readonly SignalDspSlot[]): number {
    let total = 0;
    for (const s of slots) {
      if (!s.enabled || (s.dryWet ?? 100) <= 0) continue;
      total += s.latencySamples ?? SIGNAL_DSP_CATALOG[s.type]?.latencySamples ?? 0;
    }
    return total;
  }

  private getState(slot: SignalDspSlot): SlotRuntime {
    let st = this.states.get(slot.id);
    if (st && st.type === slot.type) return st;
    const srScale = this.sampleRate / 44100;
    st = {
      type: slot.type,
      biquadsL: Array.from({ length: 7 }, () => new Biquad()),
      biquadsR: Array.from({ length: 7 }, () => new Biquad()),
      env: 0,
      envFast: 0,
      envSlow: 0,
      gainSmooth: 1,
      lfoPhase: 0,
      delayIdx: 0,
      apStateL: new Float32Array(4),
      apStateR: new Float32Array(4),
      lastFbL: 0,
      lastFbR: 0,
      lookIdx: 0,
    };
    if (slot.type === 'delay' || slot.type === 'chorus' || slot.type === 'flanger') {
      const maxLen = Math.ceil(this.sampleRate * 2.0) + 16;
      st.delayL = new Float32Array(maxLen);
      st.delayR = new Float32Array(maxLen);
    }
    if (slot.type === 'reverb') {
      st.delayL = new Float32Array(Math.ceil(this.sampleRate * .12) + 2);
      st.combsL = COMB_TUNINGS.map((t) => ({ buf: new Float32Array(Math.max(32, Math.round(t * srScale))), idx: 0, lp: 0 }));
      st.combsR = COMB_TUNINGS.map((t) => ({ buf: new Float32Array(Math.max(32, Math.round((t + 23) * srScale))), idx: 0, lp: 0 }));
      st.apsL = AP_TUNINGS.map((t) => ({ buf: new Float32Array(Math.max(16, Math.round(t * srScale))), idx: 0 }));
      st.apsR = AP_TUNINGS.map((t) => ({ buf: new Float32Array(Math.max(16, Math.round((t + 23) * srScale))), idx: 0 }));
    }
    if (slot.type === 'limiter') {
      const lat = SIGNAL_DSP_CATALOG.limiter.latencySamples;
      st.lookL = new Float32Array(lat);
      st.lookR = new Float32Array(lat);
      st.dryLookL = new Float32Array(lat);
      st.dryLookR = new Float32Array(lat);
    }
    this.states.set(slot.id, st);
    return st;
  }

  /** Process stereo block in-place through all enabled slots (optional sidechain detector signal). */
  processBlock(
    left: Float32Array,
    right: Float32Array,
    slots: readonly SignalDspSlot[],
    sidechain?: Float32Array
  ): void {
    const n = Math.min(left.length, right.length);
    if (n === 0 || !slots.length) return;
    if (this.dryL.length < n) {
      this.dryL = new Float32Array(n);
      this.dryR = new Float32Array(n);
    }
    const dryL = this.dryL;
    const dryR = this.dryR;

    for (const slot of slots) {
      if (!slot.enabled) continue;
      const wet = Math.max(0, Math.min(1, (slot.dryWet ?? 100) / 100));
      if (wet <= 0) continue;
      if (slot.type === 'limiter') {
        const state = this.getState(slot);
        const delayL = state.dryLookL!;
        const delayR = state.dryLookR!;
        let index = state.lookIdx;
        for (let i = 0; i < n; i++) {
          dryL[i] = delayL[index];
          dryR[i] = delayR[index];
          delayL[index] = left[i];
          delayR[index] = right[i];
          index = (index + 1) % delayL.length;
        }
      } else if (wet < 0.9999) {
        dryL.set(left.subarray(0, n));
        dryR.set(right.subarray(0, n));
      }
      this.processSlot(slot, left, right, n, sidechain);
      if (wet < 0.9999) {
        const dry = 1 - wet;
        for (let i = 0; i < n; i++) {
          left[i] = dryL[i] * dry + left[i] * wet;
          right[i] = dryR[i] * dry + right[i] * wet;
        }
      }
    }
  }

  private processSlot(slot: SignalDspSlot, L: Float32Array, R: Float32Array, n: number, sidechain?: Float32Array): void {
    const st = this.getState(slot);
    const fs = this.sampleRate;

    switch (slot.type) {
      case 'parametric_eq': {
        const lf = numParam(slot, 'lowFreq', 100), lg = numParam(slot, 'lowGain', 0);
        const mf = numParam(slot, 'midFreq', 1200), mg = numParam(slot, 'midGain', 0), mq = numParam(slot, 'midQ', 1.2);
        const hf = numParam(slot, 'highFreq', 8000), hg = numParam(slot, 'highGain', 0);
        st.biquadsL[0].setLowShelf(fs, lf, lg); st.biquadsR[0].setLowShelf(fs, lf, lg);
        st.biquadsL[1].setPeaking(fs, mf, mq, mg); st.biquadsR[1].setPeaking(fs, mf, mq, mg);
        st.biquadsL[2].setHighShelf(fs, hf, hg); st.biquadsR[2].setHighShelf(fs, hf, hg);
        for (let i = 0; i < n; i++) {
          L[i] = st.biquadsL[2].tick(st.biquadsL[1].tick(st.biquadsL[0].tick(L[i])));
          R[i] = st.biquadsR[2].tick(st.biquadsR[1].tick(st.biquadsR[0].tick(R[i])));
        }
        break;
      }
      case 'graphic_eq': {
        for (let b = 0; b < GRAPHIC_BANDS.length; b++) {
          const [key, freq] = GRAPHIC_BANDS[b];
          const g = numParam(slot, key, 0);
          st.biquadsL[b].setPeaking(fs, freq, 1.4, g);
          st.biquadsR[b].setPeaking(fs, freq, 1.4, g);
        }
        for (let i = 0; i < n; i++) {
          let xl = L[i], xr = R[i];
          for (let b = 0; b < GRAPHIC_BANDS.length; b++) {
            xl = st.biquadsL[b].tick(xl);
            xr = st.biquadsR[b].tick(xr);
          }
          L[i] = xl; R[i] = xr;
        }
        break;
      }
      case 'hpf': {
        const f = numParam(slot, 'freq', 80), q = numParam(slot, 'q', 0.707);
        st.biquadsL[0].setHighPass(fs, f, q); st.biquadsR[0].setHighPass(fs, f, q);
        for (let i = 0; i < n; i++) { L[i] = st.biquadsL[0].tick(L[i]); R[i] = st.biquadsR[0].tick(R[i]); }
        break;
      }
      case 'lpf': {
        const f = numParam(slot, 'freq', 16000), q = numParam(slot, 'q', 0.707);
        st.biquadsL[0].setLowPass(fs, f, q); st.biquadsR[0].setLowPass(fs, f, q);
        for (let i = 0; i < n; i++) { L[i] = st.biquadsL[0].tick(L[i]); R[i] = st.biquadsR[0].tick(R[i]); }
        break;
      }
      case 'compressor': {
        const thr = numParam(slot, 'threshold', -18);
        const ratio = Math.max(1, numParam(slot, 'ratio', 4));
        const atk = Math.exp(-1 / (Math.max(0.0005, numParam(slot, 'attackMs', 10) / 1000) * fs));
        const rel = Math.exp(-1 / (Math.max(0.005, numParam(slot, 'releaseMs', 150) / 1000) * fs));
        const makeup = dbToLin(numParam(slot, 'makeupDb', 0));
        for (let i = 0; i < n; i++) {
          const det = sidechain ? Math.abs(sidechain[i]) : Math.max(Math.abs(L[i]), Math.abs(R[i]));
          st.env = det > st.env ? atk * st.env + (1 - atk) * det : rel * st.env + (1 - rel) * det;
          const db = 20 * Math.log10(Math.max(1e-6, st.env));
          const over = db - thr;
          const grDb = over > 0 ? -(over * (1 - 1 / ratio)) : 0;
          const g = dbToLin(grDb) * makeup;
          L[i] *= g; R[i] *= g;
        }
        break;
      }
      case 'limiter': {
        const ceil = dbToLin(numParam(slot, 'ceilingDb', -1.0));
        const drive = dbToLin(numParam(slot, 'driveDb', 0));
        const rel = Math.exp(-1 / (Math.max(0.005, numParam(slot, 'releaseMs', 60) / 1000) * fs));
        const lookL = st.lookL!, lookR = st.lookR!;
        const lat = lookL.length;
        for (let i = 0; i < n; i++) {
          const inL = L[i] * drive;
          const inR = R[i] * drive;
          const pk = Math.max(Math.abs(inL), Math.abs(inR));
          const targetG = pk > ceil ? ceil / pk : 1;
          st.gainSmooth = targetG < st.gainSmooth ? targetG : rel * st.gainSmooth + (1 - rel) * targetG;
          const outL = lookL[st.lookIdx] * st.gainSmooth;
          const outR = lookR[st.lookIdx] * st.gainSmooth;
          lookL[st.lookIdx] = inL;
          lookR[st.lookIdx] = inR;
          st.lookIdx = (st.lookIdx + 1) % lat;
          L[i] = Math.max(-ceil, Math.min(ceil, outL));
          R[i] = Math.max(-ceil, Math.min(ceil, outR));
        }
        break;
      }
      case 'noise_gate': {
        const thr = numParam(slot, 'threshold', -42);
        const floor = dbToLin(numParam(slot, 'rangeDb', -60));
        const atk = Math.exp(-1 / (Math.max(0.0005, numParam(slot, 'attackMs', 2) / 1000) * fs));
        const rel = Math.exp(-1 / (Math.max(0.005, numParam(slot, 'releaseMs', 80) / 1000) * fs));
        for (let i = 0; i < n; i++) {
          const det = Math.max(Math.abs(L[i]), Math.abs(R[i]));
          st.env = det > st.env ? 0.5 * st.env + 0.5 * det : rel * st.env + (1 - rel) * det;
          const db = 20 * Math.log10(Math.max(1e-6, st.env));
          const target = db >= thr ? 1 : floor;
          st.gainSmooth = target > st.gainSmooth ? atk * st.gainSmooth + (1 - atk) * target : rel * st.gainSmooth + (1 - rel) * target;
          L[i] *= st.gainSmooth; R[i] *= st.gainSmooth;
        }
        break;
      }
      case 'expander': {
        const thr = numParam(slot, 'threshold', -32);
        const ratio = Math.max(1, numParam(slot, 'ratio', 2.5));
        const rel = Math.exp(-1 / (Math.max(0.005, numParam(slot, 'releaseMs', 100) / 1000) * fs));
        for (let i = 0; i < n; i++) {
          const det = Math.max(Math.abs(L[i]), Math.abs(R[i]));
          st.env = det > st.env ? 0.6 * st.env + 0.4 * det : rel * st.env + (1 - rel) * det;
          const db = 20 * Math.log10(Math.max(1e-6, st.env));
          const below = thr - db;
          const grDb = below > 0 ? -Math.min(60, below * (ratio - 1)) : 0;
          const g = dbToLin(grDb);
          L[i] *= g; R[i] *= g;
        }
        break;
      }
      case 'de_esser': {
        const freq = numParam(slot, 'freq', 6500);
        const thr = numParam(slot, 'threshold', -20);
        const maxCut = numParam(slot, 'amount', 8);
        st.biquadsL[0].setBandPass(fs, freq, 2.0);
        st.biquadsR[0].setBandPass(fs, freq, 2.0);
        const rel = Math.exp(-1 / (0.04 * fs));
        for (let i = 0; i < n; i++) {
          const sibL = st.biquadsL[0].tick(L[i]);
          const sibR = st.biquadsR[0].tick(R[i]);
          const det = Math.max(Math.abs(sibL), Math.abs(sibR));
          st.env = det > st.env ? 0.3 * st.env + 0.7 * det : rel * st.env + (1 - rel) * det;
          const db = 20 * Math.log10(Math.max(1e-6, st.env));
          const over = Math.max(0, db - thr);
          const cutDb = Math.min(maxCut, over * 0.75);
          const atten = 1 - dbToLin(-cutDb);
          L[i] -= sibL * atten;
          R[i] -= sibR * atten;
        }
        break;
      }
      case 'reverb': {
        const fb = Math.min(0.96, 0.5 + numParam(slot, 'roomSize', 0.6) * 0.45);
        const damp = numParam(slot, 'damping', 0.45);
        const combsL = st.combsL!, combsR = st.combsR!, apsL = st.apsL!, apsR = st.apsR!;
        const predelay = st.delayL!;
        const delay = Math.max(0, Math.min(predelay.length - 2, Math.round(numParam(slot, 'preDelayMs', 12) * fs / 1000)));
        let write = st.delayIdx;
        for (let i = 0; i < n; i++) {
          let inp = (L[i] + R[i]) * 0.15;
          const read = (write + predelay.length - delay) % predelay.length;
          predelay[write] = inp;
          inp = predelay[read];
          write = (write + 1) % predelay.length;
          let outL = 0, outR = 0;
          for (let c = 0; c < combsL.length; c++) {
            const cl = combsL[c];
            const yl = cl.buf[cl.idx];
            cl.lp = yl * (1 - damp) + cl.lp * damp;
            cl.buf[cl.idx] = inp + cl.lp * fb;
            cl.idx = (cl.idx + 1) % cl.buf.length;
            outL += yl;
            const cr = combsR[c];
            const yr = cr.buf[cr.idx];
            cr.lp = yr * (1 - damp) + cr.lp * damp;
            cr.buf[cr.idx] = inp + cr.lp * fb;
            cr.idx = (cr.idx + 1) % cr.buf.length;
            outR += yr;
          }
          for (let a = 0; a < apsL.length; a++) {
            const al = apsL[a];
            const bl = al.buf[al.idx];
            al.buf[al.idx] = outL + bl * 0.5;
            outL = bl - outL * 0.5;
            al.idx = (al.idx + 1) % al.buf.length;
            const ar = apsR[a];
            const br = ar.buf[ar.idx];
            ar.buf[ar.idx] = outR + br * 0.5;
            outR = br - outR * 0.5;
            ar.idx = (ar.idx + 1) % ar.buf.length;
          }
          L[i] = outL; R[i] = outR;
        }
        st.delayIdx = write;
        break;
      }
      case 'delay': {
        const dL = st.delayL!, dR = st.delayR!;
        const len = dL.length;
        const dSamples = Math.max(1, Math.min(len - 2, Math.round((numParam(slot, 'timeMs', 320) / 1000) * fs)));
        const fb = Math.max(0, Math.min(0.92, numParam(slot, 'feedback', 0.35)));
        const pp = numParam(slot, 'pingPong', 1) >= 0.5;
        st.biquadsL[0].setLowPass(fs, numParam(slot, 'toneHz', 6000), 0.707);
        st.biquadsR[0].setLowPass(fs, numParam(slot, 'toneHz', 6000), 0.707);
        for (let i = 0; i < n; i++) {
          const rd = (st.delayIdx - dSamples + len) % len;
          const tapL = st.biquadsL[0].tick(dL[rd]);
          const tapR = st.biquadsR[0].tick(dR[rd]);
          dL[st.delayIdx] = L[i] + (pp ? tapR : tapL) * fb;
          dR[st.delayIdx] = R[i] + (pp ? tapL : tapR) * fb;
          st.delayIdx = (st.delayIdx + 1) % len;
          L[i] = tapL; R[i] = tapR;
        }
        break;
      }
      case 'chorus':
      case 'flanger': {
        const dL = st.delayL!, dR = st.delayR!;
        const len = dL.length;
        const rate = numParam(slot, 'rateHz', slot.type === 'chorus' ? 0.8 : 0.35);
        const depth = (numParam(slot, 'depthMs', slot.type === 'chorus' ? 4 : 2.2) / 1000) * fs;
        const base = slot.type === 'chorus' ? 0.015 * fs : 0.001 * fs;
        const fb = slot.type === 'flanger' ? numParam(slot, 'feedback', 0.45) : 0;
        const inc = (2 * Math.PI * rate) / fs;
        for (let i = 0; i < n; i++) {
          const modL = base + depth * (0.5 + 0.5 * Math.sin(st.lfoPhase));
          const modR = base + depth * (0.5 + 0.5 * Math.cos(st.lfoPhase));
          st.lfoPhase += inc;
          if (st.lfoPhase > Math.PI * 2) st.lfoPhase -= Math.PI * 2;
          const readInterp = (buf: Float32Array, d: number) => {
            const p = (st.delayIdx - d + len) % len;
            const i0 = Math.floor(p);
            const frac = p - i0;
            return buf[i0] * (1 - frac) + buf[(i0 + 1) % len] * frac;
          };
          const yL = readInterp(dL, modL);
          const yR = readInterp(dR, modR);
          dL[st.delayIdx] = L[i] + yL * fb;
          dR[st.delayIdx] = R[i] + yR * fb;
          st.delayIdx = (st.delayIdx + 1) % len;
          L[i] = 0.5 * (L[i] + yL);
          R[i] = 0.5 * (R[i] + yR);
        }
        break;
      }
      case 'phaser': {
        const rate = numParam(slot, 'rateHz', 0.5);
        const minHz = numParam(slot, 'minHz', 300);
        const maxHz = numParam(slot, 'maxHz', 2800);
        const fb = numParam(slot, 'feedback', 0.4);
        const inc = (2 * Math.PI * rate) / fs;
        for (let i = 0; i < n; i++) {
          const f = minHz + (maxHz - minHz) * (0.5 + 0.5 * Math.sin(st.lfoPhase));
          st.lfoPhase += inc;
          if (st.lfoPhase > Math.PI * 2) st.lfoPhase -= Math.PI * 2;
          const t = Math.tan((Math.PI * Math.min(fs * 0.4, f)) / fs);
          const a = (1 - t) / (1 + t);
          let xl = L[i] + st.lastFbL * fb;
          let xr = R[i] + st.lastFbR * fb;
          for (let s = 0; s < 4; s++) {
            const yl = a * xl + st.apStateL[s];
            st.apStateL[s] = xl - a * yl;
            xl = yl;
            const yr = a * xr + st.apStateR[s];
            st.apStateR[s] = xr - a * yr;
            xr = yr;
          }
          st.lastFbL = xl; st.lastFbR = xr;
          L[i] = 0.5 * (L[i] + xl);
          R[i] = 0.5 * (R[i] + xr);
        }
        break;
      }
      case 'saturation': {
        const drive = dbToLin(numParam(slot, 'drive', 6));
        const bias = numParam(slot, 'bias', 0.1);
        const out = dbToLin(numParam(slot, 'outputDb', 0));
        const dc = Math.tanh(bias);
        for (let i = 0; i < n; i++) {
          L[i] = (Math.tanh(L[i] * drive + bias) - dc) * out;
          R[i] = (Math.tanh(R[i] * drive + bias) - dc) * out;
        }
        break;
      }
      case 'distortion': {
        const drive = dbToLin(numParam(slot, 'drive', 14));
        const out = dbToLin(numParam(slot, 'outputDb', -3));
        st.biquadsL[0].setLowPass(fs, numParam(slot, 'toneHz', 4500), 0.707);
        st.biquadsR[0].setLowPass(fs, numParam(slot, 'toneHz', 4500), 0.707);
        for (let i = 0; i < n; i++) {
          const cl = Math.max(-1, Math.min(1, L[i] * drive));
          const cr = Math.max(-1, Math.min(1, R[i] * drive));
          L[i] = st.biquadsL[0].tick((1.5 * cl - 0.5 * cl * cl * cl) * out);
          R[i] = st.biquadsR[0].tick((1.5 * cr - 0.5 * cr * cr * cr) * out);
        }
        break;
      }
      case 'transient_shaper': {
        const atkAmt = numParam(slot, 'attack', 25) / 100;
        const susAmt = numParam(slot, 'sustain', 0) / 100;
        const fastA = Math.exp(-1 / (0.002 * fs));
        const slowA = Math.exp(-1 / (0.05 * fs));
        for (let i = 0; i < n; i++) {
          const det = Math.max(Math.abs(L[i]), Math.abs(R[i]));
          st.envFast = fastA * st.envFast + (1 - fastA) * det;
          st.envSlow = slowA * st.envSlow + (1 - slowA) * det;
          const diff = st.envFast - st.envSlow;
          const g = Math.max(0.1, Math.min(4, 1 + (diff > 0 ? diff * atkAmt * 6 : diff * susAmt * 6)));
          L[i] *= g; R[i] *= g;
        }
        break;
      }
      case 'stereo_width': {
        const w = numParam(slot, 'width', 100) / 100;
        const monoHz = numParam(slot, 'monoBassHz', 0);
        if (monoHz > 0) {
          st.biquadsL[0].setLowPass(fs, monoHz, 0.707);
          st.biquadsR[0].setHighPass(fs, monoHz, 0.707);
        }
        for (let i = 0; i < n; i++) {
          const mid = 0.5 * (L[i] + R[i]);
          let side = 0.5 * (L[i] - R[i]) * w;
          if (monoHz > 0) side = st.biquadsR[0].tick(side);
          L[i] = mid + side;
          R[i] = mid - side;
        }
        break;
      }
      case 'phase_control': {
        const invL = numParam(slot, 'invertL', 0) >= 0.5 ? -1 : 1;
        const invR = numParam(slot, 'invertR', 0) >= 0.5 ? -1 : 1;
        const swap = numParam(slot, 'swapLR', 0) >= 0.5;
        for (let i = 0; i < n; i++) {
          const l = L[i] * invL;
          const r = R[i] * invR;
          L[i] = swap ? r : l;
          R[i] = swap ? l : r;
        }
        break;
      }
      case 'gain': {
        const g = dbToLin(numParam(slot, 'gainDb', 0));
        const bal = numParam(slot, 'balance', 0);
        const gL = g * Math.min(1, 1 - bal);
        const gR = g * Math.min(1, 1 + bal);
        for (let i = 0; i < n; i++) { L[i] *= gL; R[i] *= gR; }
        break;
      }
    }
  }
}
