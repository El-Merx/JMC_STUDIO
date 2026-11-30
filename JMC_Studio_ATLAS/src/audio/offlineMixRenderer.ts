/**
 * JMC OFFLINE MIX RENDERER — Fast blockwise offline stereo & stem renderer.
 * Runs faster-than-realtime without playing through speakers, applies SIGNAL DSP (20 processors),
 * SIGNAL ROUTING (Buses/Groups/Pre-Post Aux/Sidechain), exact full-graph PDC alignment,
 * and measures BS.1770-4 LUFS / True Peak / Correlation.
 */
import type { MixBusConfig, SignalDspSlot } from '../types/studio';
import { SignalMeterSuite, type SignalMeterSnapshot } from './lufsCorrelationMeter';
import { SignalDspRack } from './signalDspRack';
import {
  buildRoutingPlan,
  equalPowerPanGains,
  StereoDelayLine,
  type RoutingValidationResult,
  type TrackRouteInput,
} from './signalRoutingGraph';

export interface OfflineTrackSource extends TrackRouteInput {
  /** Planar stereo source buffers (L, R) already aligned to project timeline [0..totalFrames]. */
  left: Float32Array;
  right: Float32Array;
}

export interface OfflineMixOptions {
  sampleRate: number;
  totalFrames: number;
  blockSize?: number;
  tracks: readonly OfflineTrackSource[];
  buses?: readonly MixBusConfig[];
  masterVolume?: number;
  masterDsp?: readonly SignalDspSlot[];
  compensateMasterLatency?: boolean;
  onProgress?: (fraction: number) => void;
}

export interface OfflineMixResult {
  sampleRate: number;
  left: Float32Array;
  right: Float32Array;
  meters: SignalMeterSnapshot;
  routing: RoutingValidationResult;
  elapsedMs: number;
}

/**
 * Render the complete mix offline in fixed blocks with exact PDC delay lines and master latency trim.
 */
export function renderMixOffline(opts: OfflineMixOptions): OfflineMixResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const fs = opts.sampleRate || 48000;
  const blockSize = Math.max(64, Math.min(4096, opts.blockSize ?? 512));
  const totalFrames = Math.max(0, Math.floor(opts.totalFrames));
  const buses = opts.buses ?? [];
  const masterDsp = opts.masterDsp ?? [];
  const masterGain = opts.masterVolume ?? 1;
  const compensate = opts.compensateMasterLatency !== false;

  const plan = buildRoutingPlan(opts.tracks, buses, masterDsp, []);
  if (!plan.valid) {
    throw new Error(`Ciclo de ruteo detectado en buses: ${plan.cycleNodes.join(', ')}`);
  }

  const anySolo = opts.tracks.some((t) => t.solo);
  const activeTracks = opts.tracks.filter((t) => !t.muted && (!anySolo || t.solo));

  const masterLat = plan.totalMasterLatency;
  const renderFrames = totalFrames + (compensate ? masterLat : 0);

  const outL = new Float32Array(totalFrames);
  const outR = new Float32Array(totalFrames);
  const meters = new SignalMeterSuite(fs);

  // One DSP rack per track, per bus, and master
  const trackRacks = new Map<number, SignalDspRack>();
  for (const t of activeTracks) trackRacks.set(t.id, new SignalDspRack(fs));
  const busRacks = new Map<string, SignalDspRack>();
  for (const b of buses) busRacks.set(b.id, new SignalDspRack(fs));
  const masterRack = new SignalDspRack(fs);

  // Delay lines per edge
  const delays = new Map<string, StereoDelayLine>();
  const getDelay = (key: string) => {
    let d = delays.get(key);
    if (!d) {
      d = new StereoDelayLine(plan.pathDelayCompensation[key] ?? 0);
      delays.set(key, d);
    }
    return d;
  };

  const busMap = new Map<string, MixBusConfig>();
  for (const b of buses) busMap.set(b.id, b);

  // Reusable block scratch buffers
  const blkL = new Float32Array(blockSize);
  const blkR = new Float32Array(blockSize);
  const preL = new Float32Array(blockSize);
  const preR = new Float32Array(blockSize);
  const dlyL = new Float32Array(blockSize);
  const dlyR = new Float32Array(blockSize);
  const scMono = new Float32Array(blockSize);

  const busAccumL = new Map<string, Float32Array>();
  const busAccumR = new Map<string, Float32Array>();
  for (const n of plan.order) {
    busAccumL.set(n, new Float32Array(blockSize));
    busAccumR.set(n, new Float32Array(blockSize));
  }

  const trackSourceMap = new Map<number, OfflineTrackSource>();
  for (const t of opts.tracks) trackSourceMap.set(t.id, t);

  const skip = compensate ? masterLat : 0;

  for (let pos = 0; pos < renderFrames; pos += blockSize) {
    const n = Math.min(blockSize, renderFrames - pos);
    for (const key of plan.order) {
      busAccumL.get(key)!.fill(0, 0, n);
      busAccumR.get(key)!.fill(0, 0, n);
    }

    // 1. Process each active track -> destination bus / master + aux sends
    for (const t of activeTracks) {
      const srcLen = Math.min(t.left.length, t.right.length);
      for (let i = 0; i < n; i++) {
        const idx = pos + i;
        const l = idx < srcLen ? t.left[idx] : 0;
        const r = idx < srcLen ? t.right[idx] : 0;
        preL[i] = l;
        preR[i] = r;
        blkL[i] = l;
        blkR[i] = r;
      }

      // Optional sidechain mono detector
      let sc: Float32Array | undefined;
      if (t.sidechainSourceTrackId != null) {
        const scTrack = trackSourceMap.get(t.sidechainSourceTrackId);
        if (scTrack) {
          const scLen = Math.min(scTrack.left.length, scTrack.right.length);
          for (let i = 0; i < n; i++) {
            const idx = pos + i;
            scMono[i] = idx < scLen ? 0.5 * (scTrack.left[idx] + scTrack.right[idx]) : 0;
          }
          sc = scMono.subarray(0, n);
        }
      }

      if (t.dspSlots.length > 0) {
        trackRacks.get(t.id)!.processBlock(blkL.subarray(0, n), blkR.subarray(0, n), t.dspSlots, sc);
      }

      const [panL, panR] = equalPowerPanGains(t.pan);
      const gainL = t.volume * panL;
      const gainR = t.volume * panR;

      // Pre-fader and post-fader aux sends
      for (const send of t.auxSends ?? []) {
        if (!send.enabled || !busMap.has(send.busId) || send.level <= 0) continue;
        const srcL = send.preFader ? preL : blkL;
        const srcR = send.preFader ? preR : blkR;
        const edgeKey = `track:${t.id}:aux->${send.busId}`;
        getDelay(edgeKey).process(srcL.subarray(0, n), srcR.subarray(0, n), dlyL.subarray(0, n), dlyR.subarray(0, n));
        const accL = busAccumL.get(send.busId)!;
        const accR = busAccumR.get(send.busId)!;
        const lvl = send.level * (send.preFader ? 1 : t.volume);
        for (let i = 0; i < n; i++) {
          accL[i] += dlyL[i] * lvl;
          accR[i] += dlyR[i] * lvl;
        }
      }

      // Apply fader + pan to main output
      for (let i = 0; i < n; i++) {
        blkL[i] *= gainL;
        blkR[i] *= gainR;
      }

      const dest = t.outputBusId && busMap.has(t.outputBusId) ? t.outputBusId : 'master';
      const edgeKey = `track:${t.id}->${dest}`;
      getDelay(edgeKey).process(blkL.subarray(0, n), blkR.subarray(0, n), dlyL.subarray(0, n), dlyR.subarray(0, n));
      const accL = busAccumL.get(dest)!;
      const accR = busAccumR.get(dest)!;
      for (let i = 0; i < n; i++) {
        accL[i] += dlyL[i];
        accR[i] += dlyR[i];
      }
    }

    // 2. Evaluate buses in topological order -> parent bus / master
    for (const nodeId of plan.order) {
      if (nodeId === 'master') continue;
      const b = busMap.get(nodeId)!;
      if (b.muted) continue;
      const bL = busAccumL.get(nodeId)!.subarray(0, n);
      const bR = busAccumR.get(nodeId)!.subarray(0, n);
      if (b.dspChain?.length) {
        busRacks.get(nodeId)!.processBlock(bL, bR, b.dspChain);
      }
      const [pL, pR] = equalPowerPanGains(b.pan ?? 0);
      const busGain = b.volume > 2 ? b.volume / 80 : b.volume;
      const gL = (busGain ?? 1) * pL;
      const gR = (busGain ?? 1) * pR;
      for (let i = 0; i < n; i++) {
        bL[i] *= gL;
        bR[i] *= gR;
      }
      const dest = b.targetBusId && busMap.has(b.targetBusId) ? b.targetBusId : 'master';
      const edgeKey = `bus:${nodeId}->${dest}`;
      getDelay(edgeKey).process(bL, bR, dlyL.subarray(0, n), dlyR.subarray(0, n));
      const accL = busAccumL.get(dest)!;
      const accR = busAccumR.get(dest)!;
      for (let i = 0; i < n; i++) {
        accL[i] += dlyL[i];
        accR[i] += dlyR[i];
      }
    }

    // 3. Master DSP + gain + output copy with PDC latency trim
    const mL = busAccumL.get('master')!.subarray(0, n);
    const mR = busAccumR.get('master')!.subarray(0, n);
    if (masterDsp.length > 0) {
      masterRack.processBlock(mL, mR, masterDsp);
    }
    for (let i = 0; i < n; i++) {
      const l = mL[i] * masterGain;
      const r = mR[i] * masterGain;
      mL[i] = Number.isFinite(l) ? l : 0;
      mR[i] = Number.isFinite(r) ? r : 0;
      const outIdx = pos + i - skip;
      if (outIdx >= 0 && outIdx < totalFrames) {
        outL[outIdx] = mL[i];
        outR[outIdx] = mR[i];
      }
    }

    if (pos + n > skip) {
      const validStart = Math.max(0, skip - pos);
      const validEnd = Math.min(n, skip + totalFrames - pos);
      if (validEnd > validStart) {
        meters.analyzeBlock(mL.subarray(validStart, validEnd), mR.subarray(validStart, validEnd));
      }
    }

    if (opts.onProgress && renderFrames > 0) {
      opts.onProgress(Math.min(1, (pos + n) / renderFrames));
    }
  }

  const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  return {
    sampleRate: fs,
    left: outL,
    right: outR,
    meters: meters.snapshot,
    routing: plan,
    elapsedMs,
  };
}
