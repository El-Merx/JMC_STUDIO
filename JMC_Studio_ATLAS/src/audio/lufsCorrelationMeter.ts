/**
 * JMC SIGNAL DSP — 5 Real-Time / Offline Precision Meters:
 * 1. Sample Peak (dBFS L/R)
 * 2. RMS (dBFS L/R)
 * 3. ITU-R BS.1770-4 LUFS (K-weighting, Momentary 400ms, Short-Term 3s, Gated Integrated)
 * 4. True Peak (4x oversampling FIR sinc, dBTP)
 * 5. Stereo Phase Correlation [-1..+1] + Radix-2 FFT Spectrum (dB)
 */

export interface SignalMeterSnapshot {
  peakLeftDb: number;
  peakRightDb: number;
  rmsLeftDb: number;
  rmsRightDb: number;
  truePeakDb: number;
  lufsMomentary: number;
  lufsShortTerm: number;
  lufsIntegrated: number;
  correlation: number;
  clipping: boolean;
}

const MIN_DB = -120;
const EPS = 1e-12;

export function linearToDb(v: number): number {
  const a = Math.abs(v);
  if (!Number.isFinite(a) || a <= 1e-6) return MIN_DB;
  return Math.max(MIN_DB, 20 * Math.log10(a));
}

interface BiquadCoeffs {
  b0: number; b1: number; b2: number; a1: number; a2: number;
}

class BiquadState {
  x1 = 0; x2 = 0; y1 = 0; y2 = 0;
  process(x: number, c: BiquadCoeffs): number {
    const y = c.b0 * x + c.b1 * this.x1 + c.b2 * this.x2 - c.a1 * this.y1 - c.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x;
    this.y2 = this.y1; this.y1 = Number.isFinite(y) ? y : 0;
    return this.y1;
  }
  reset(): void { this.x1 = this.x2 = this.y1 = this.y2 = 0; }
}

/** Exact ITU-R BS.1770-4 K-weighting biquad coefficients for arbitrary sampleRate. */
function kWeightingCoeffs(fs: number): { pre: BiquadCoeffs; rlb: BiquadCoeffs } {
  // Stage 1: High-shelf (+4 dB above ~1681.97 Hz)
  const db = 3.999843853973347;
  const f0 = 1681.974450955533;
  const Q = 0.7071752369554196;
  const K = Math.tan((Math.PI * f0) / fs);
  const Vh = Math.pow(10, db / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0Pre = 1 + K / Q + K * K;
  const pre: BiquadCoeffs = {
    b0: (Vh + (Vb * K) / Q + K * K) / a0Pre,
    b1: (2 * (K * K - Vh)) / a0Pre,
    b2: (Vh - (Vb * K) / Q + K * K) / a0Pre,
    a1: (2 * (K * K - 1)) / a0Pre,
    a2: (1 - K / Q + K * K) / a0Pre,
  };
  // Stage 2: Revised Low-frequency B-curve (HPF ~38.135 Hz)
  const f1 = 38.13547087602444;
  const Q1 = 0.5003270373238773;
  const K1 = Math.tan((Math.PI * f1) / fs);
  const a0Rlb = 1 + K1 / Q1 + K1 * K1;
  const rlb: BiquadCoeffs = {
    b0: 1 / a0Rlb,
    b1: -2 / a0Rlb,
    b2: 1 / a0Rlb,
    a1: (2 * (K1 * K1 - 1)) / a0Rlb,
    a2: (1 - K1 / Q1 + K1 * K1) / a0Rlb,
  };
  return { pre, rlb };
}

/** 4x polyphase windowed-sinc kernels (length 8 taps per phase) for True Peak estimation. */
const TP_TAPS = 8;
const TP_PHASES: Float32Array[] = [0, 0.25, 0.5, 0.75].map((frac) => {
  const k = new Float32Array(TP_TAPS);
  let sum = 0;
  for (let i = 0; i < TP_TAPS; i++) {
    const x = i - (TP_TAPS / 2 - 1) - frac;
    const sinc = Math.abs(x) < 1e-8 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const win = 0.54 - 0.46 * Math.cos((2 * Math.PI * (i + 0.5)) / TP_TAPS);
    k[i] = sinc * win;
    sum += k[i];
  }
  for (let i = 0; i < TP_TAPS; i++) k[i] /= sum;
  return k;
});

/** Measure True Peak (4x oversampled linear amplitude) of a Float32Array buffer. */
export function measureTruePeakLinear(samples: Float32Array): number {
  const n = samples.length;
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
    if (i >= 3 && i + 4 < n) {
      for (let p = 1; p < 4; p++) {
        const k = TP_PHASES[p];
        let v = 0;
        for (let t = 0; t < TP_TAPS; t++) v += samples[i - 3 + t] * k[t];
        const av = Math.abs(v);
        if (av > peak) peak = av;
      }
    }
  }
  return peak;
}

/** Measure stereo phase correlation in [-1, +1]. */
export function measurePhaseCorrelation(left: Float32Array, right: Float32Array): number {
  const n = Math.min(left.length, right.length);
  let sumLR = 0;
  let sumLL = 0;
  let sumRR = 0;
  for (let i = 0; i < n; i++) {
    const l = left[i];
    const r = right[i];
    sumLR += l * r;
    sumLL += l * l;
    sumRR += r * r;
  }
  const denom = Math.sqrt(sumLL * sumRR);
  if (denom < EPS) return 1;
  return Math.max(-1, Math.min(1, sumLR / denom));
}

/** Stateful ITU-R BS.1770-4 + True Peak + Correlation + Peak/RMS meter. */
export class SignalMeterSuite {
  readonly sampleRate: number;
  private readonly coeffs: { pre: BiquadCoeffs; rlb: BiquadCoeffs };
  private readonly preL = new BiquadState();
  private readonly preR = new BiquadState();
  private readonly rlbL = new BiquadState();
  private readonly rlbR = new BiquadState();
  private readonly block100msFrames: number;
  private blockEnergyAcc = 0;
  private blockSampleCount = 0;
  private readonly blocks100ms: number[] = []; // mean-square per 100ms block
  private readonly gating400msBlocks: number[] = []; // overlapping 400ms block energies for integrated LUFS
  private maxTruePeak = 0;
  private lastSnap: SignalMeterSnapshot = {
    peakLeftDb: MIN_DB,
    peakRightDb: MIN_DB,
    rmsLeftDb: MIN_DB,
    rmsRightDb: MIN_DB,
    truePeakDb: MIN_DB,
    lufsMomentary: MIN_DB,
    lufsShortTerm: MIN_DB,
    lufsIntegrated: MIN_DB,
    correlation: 1,
    clipping: false,
  };

  constructor(sampleRate = 48000) {
    this.sampleRate = sampleRate;
    this.coeffs = kWeightingCoeffs(sampleRate);
    this.block100msFrames = Math.max(1, Math.round(sampleRate * 0.1));
  }

  reset(): void {
    this.preL.reset(); this.preR.reset();
    this.rlbL.reset(); this.rlbR.reset();
    this.blockEnergyAcc = 0;
    this.blockSampleCount = 0;
    this.blocks100ms.length = 0;
    this.gating400msBlocks.length = 0;
    this.maxTruePeak = 0;
  }

  analyzeBlock(left: Float32Array, right: Float32Array = left): SignalMeterSnapshot {
    const n = Math.min(left.length, right.length);
    let peakL = 0, peakR = 0, sumSqL = 0, sumSqR = 0;
    for (let i = 0; i < n; i++) {
      const l = left[i];
      const r = right[i];
      const al = Math.abs(l);
      const ar = Math.abs(r);
      if (al > peakL) peakL = al;
      if (ar > peakR) peakR = ar;
      sumSqL += l * l;
      sumSqR += r * r;

      const kl = this.rlbL.process(this.preL.process(l, this.coeffs.pre), this.coeffs.rlb);
      const kr = this.rlbR.process(this.preR.process(r, this.coeffs.pre), this.coeffs.rlb);
      this.blockEnergyAcc += kl * kl + kr * kr;
      this.blockSampleCount++;

      if (this.blockSampleCount >= this.block100msFrames) {
        const meanSq = this.blockEnergyAcc / this.blockSampleCount;
        this.blocks100ms.push(meanSq);
        if (this.blocks100ms.length >= 4) {
          let e400 = 0;
          for (let k = this.blocks100ms.length - 4; k < this.blocks100ms.length; k++) e400 += this.blocks100ms[k];
          e400 /= 4;
          this.gating400msBlocks.push(e400);
        }
        // Keep last 30 blocks (3 seconds) in sliding window for M/S
        if (this.blocks100ms.length > 30) this.blocks100ms.shift();
        this.blockEnergyAcc = 0;
        this.blockSampleCount = 0;
      }
    }

    const tp = Math.max(measureTruePeakLinear(left), measureTruePeakLinear(right));
    if (tp > this.maxTruePeak) this.maxTruePeak = tp;

    const lufsFromEnergy = (e: number) => (e <= EPS ? MIN_DB : Math.max(MIN_DB, -0.691 + 10 * Math.log10(e)));

    // Momentary (400 ms = last 4 x 100ms blocks)
    let momE = 0;
    if (this.blocks100ms.length > 0) {
      const cnt = Math.min(4, this.blocks100ms.length);
      for (let i = this.blocks100ms.length - cnt; i < this.blocks100ms.length; i++) momE += this.blocks100ms[i];
      momE /= cnt;
    } else if (this.blockSampleCount > 0) {
      momE = this.blockEnergyAcc / this.blockSampleCount;
    }

    // Short-term (3 s = last 30 x 100ms blocks)
    let stE = 0;
    if (this.blocks100ms.length > 0) {
      for (let i = 0; i < this.blocks100ms.length; i++) stE += this.blocks100ms[i];
      stE /= this.blocks100ms.length;
    } else {
      stE = momE;
    }

    // Integrated LUFS with BS.1770-4 absolute (-70 LUFS) and relative (-10 LU) gating
    let intLufs = MIN_DB;
    if (this.gating400msBlocks.length > 0) {
      const absGateE = Math.pow(10, (-70 + 0.691) / 10);
      const aboveAbs = this.gating400msBlocks.filter((e) => e > absGateE);
      if (aboveAbs.length > 0) {
        const meanAbs = aboveAbs.reduce((a, b) => a + b, 0) / aboveAbs.length;
        const relGateE = meanAbs * Math.pow(10, -10 / 10);
        const aboveRel = aboveAbs.filter((e) => e > relGateE);
        if (aboveRel.length > 0) {
          const meanRel = aboveRel.reduce((a, b) => a + b, 0) / aboveRel.length;
          intLufs = lufsFromEnergy(meanRel);
        }
      }
    }

    this.lastSnap = {
      peakLeftDb: linearToDb(peakL),
      peakRightDb: linearToDb(peakR),
      rmsLeftDb: linearToDb(n > 0 ? Math.sqrt(sumSqL / n) : 0),
      rmsRightDb: linearToDb(n > 0 ? Math.sqrt(sumSqR / n) : 0),
      truePeakDb: linearToDb(this.maxTruePeak),
      lufsMomentary: lufsFromEnergy(momE),
      lufsShortTerm: lufsFromEnergy(stE),
      lufsIntegrated: intLufs,
      correlation: measurePhaseCorrelation(left, right),
      clipping: peakL >= 0.9999 || peakR >= 0.9999 || this.maxTruePeak > 1.0,
    };
    return this.lastSnap;
  }

  get snapshot(): SignalMeterSnapshot {
    return this.lastSnap;
  }
}

/** Radix-2 Cooley-Tukey FFT spectrum analyzer (Hann-windowed, returns magnitudes in dB for bins 0..N/2). */
export function computeSpectrumDb(samples: Float32Array, fftSize = 1024): Float32Array {
  const N = 1 << Math.round(Math.log2(Math.max(64, Math.min(8192, fftSize))));
  const re = new Float32Array(N);
  const im = new Float32Array(N);
  const copyN = Math.min(N, samples.length);
  for (let i = 0; i < copyN; i++) {
    const win = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
    re[i] = samples[i] * win;
  }
  // Bit-reversal permutation
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < N; i += len) {
      let curRe = 1, curIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j], uIm = im[i + j];
        const vRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
        const vIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
  const bins = new Float32Array(N / 2 + 1);
  const scale = 2 / (N * 0.5); // compensate Hann coherent gain
  for (let k = 0; k <= N / 2; k++) {
    const mag = Math.hypot(re[k], im[k]) * scale;
    bins[k] = linearToDb(mag);
  }
  return bins;
}
