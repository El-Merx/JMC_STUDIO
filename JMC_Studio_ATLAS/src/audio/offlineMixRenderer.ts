import { resolveTrackInsertOrder } from './trackInsertOrder';
/**
 * JMC OFFLINE MIX RENDERER — Unified blockwise stereo & stem renderer.
 * Supports:
 *  - O(blockSize) blockwise source reading and output streaming (60-minute sessions without materializing full arrays)
 *  - SIGNAL DSP (20 stereo Float32 processors) + Legacy 3-band EQ preservation + Automation lanes
 *  - SIGNAL HOST (real out-of-process VST3 FX on tracks/buses/master + VSTi MIDI synthesis via renderMixOfflineAsync)
 *  - SIGNAL ROUTING (Buses/Groups/Pre-Post Aux/Sidechain/cycle check) with exact PDC ONLY for executed plugins
 *  - BS.1770-4 LUFS / 4x True Peak / Phase Correlation metering
 */
import type {
  AutomationLane,
  ChannelInsertItem,
  MidiTrackClip,
  MixBusConfig,
  SignalDspSlot,
  VstPluginSlot,
} from '../types/studio';
import { evaluateAutomationLane as evaluateAutomation } from '../utils/clipEditing';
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
  /** Planar stereo source buffers (L, R) aligned to project timeline [0..totalFrames]. Optional if readBlock is provided. */
  left?: Float32Array;
  right?: Float32Array;
  /** Blockwise source reader for O(blockSize) streaming on long sessions. */
  readBlock?: (startFrame: number, frameCount: number, outL: Float32Array, outR: Float32Array) => void;
  /** Optional timeline start offset in seconds (used for MIDI clip alignment). */
  startSec?: number;
  /** Optional explicit mixed DSP + VST3 insert order. */
  inserts?: readonly ChannelInsertItem[];
  /** Optional legacy 3-band EQ preserved when rendering through SIGNAL graph. */
  legacyEq?: { lowDb: number; midDb: number; highDb: number };
  /** Optional legacy native channel FX (reverb, compressor, delay) preserved in master export. */
  legacyNativeFx?: {
    reverbMix?: number;
    reverbRoom?: 'small_room' | 'hall' | 'plate';
    compressor?: { enabled: boolean; thresholdDb: number; ratio: number; attackMs: number; releaseMs: number; makeupGainDb: number };
    delay?: { enabled: boolean; timeMs: number; feedback: number; mix: number };
  };
  /** Optional automation lanes (volume/pan) evaluated per block. */
  automationLanes?: readonly AutomationLane[];
  /** Optional MIDI clip & VSTi slot for virtual instrument synthesis. */
  midiClip?: MidiTrackClip;
  midiOutputChannel?: number;
  midiDrumMap?: 'none'|'gm'|'ezdrummer'|'custom';
  vstiOutputBusMask?: number;
  vstiInstrument?: VstPluginSlot | null;
}

export interface OfflineMixOptions {
  sampleRate: number;
  totalFrames: number;
  blockSize?: number;
  timelineStartSec?: number;
  tracks: readonly OfflineTrackSource[];
  buses?: readonly MixBusConfig[];
  masterVolume?: number;
  masterDsp?: readonly SignalDspSlot[];
  masterVst?: readonly VstPluginSlot[];
  masterInserts?: readonly ChannelInsertItem[];
  compensateMasterLatency?: boolean;
  onProgress?: (fraction: number) => void;
  /** Optional streaming output sink for O(blockSize) long-session export. */
  onOutputBlock?: (left: Float32Array, right: Float32Array, frameOffset: number) => void;
  /** If true (with onOutputBlock), skips allocating full outL/outR arrays. */
  skipOutputBuffer?: boolean;
  signal?: AbortSignal;
}

export interface VstChainProcessResult {
  left: Float32Array;
  right: Float32Array;
  /** Actual latency in samples introduced by the executed chain (0 if host already trimmed latency). */
  appliedLatencySamples: number;
}

export interface AsyncOfflineMixOptions extends Omit<OfflineMixOptions, 'onOutputBlock'> {
  onOutputBlock?: (left: Float32Array, right: Float32Array, frameOffset: number) => void | Promise<void>;
  /** Execute active VST3 FX slots on a planar stereo buffer (tracks, buses, master). */
  processVstChain?: (
    scopeKey: string,
    slots: readonly VstPluginSlot[],
    left: Float32Array,
    right: Float32Array,
    sampleRate: number,
    signal?: AbortSignal
  ) => Promise<VstChainProcessResult>;
  /** Synthesize a MIDI track through its VSTi instrument. */
  renderVstiTrack?: (
    track: OfflineTrackSource,
    totalFrames: number,
    sampleRate: number,
    signal?: AbortSignal
  ) => Promise<{ left: Float32Array; right: Float32Array } | null>;
}

export interface OfflineMixResult {
  sampleRate: number;
  left: Float32Array;
  right: Float32Array;
  meters: SignalMeterSnapshot;
  routing: RoutingValidationResult;
  elapsedMs: number;
}

function readTrackSource(
  t: OfflineTrackSource,
  pos: number,
  n: number,
  outL: Float32Array,
  outR: Float32Array
): void {
  if (t.readBlock) {
    t.readBlock(pos, n, outL, outR);
    return;
  }
  const srcL = t.left;
  const srcR = t.right ?? t.left;
  const srcLen = srcL ? Math.min(srcL.length, srcR!.length) : 0;
  for (let i = 0; i < n; i++) {
    const idx = pos + i;
    outL[i] = idx < srcLen ? srcL![idx] : 0;
    outR[i] = idx < srcLen ? srcR![idx] : 0;
  }
}

function buildEffectiveTrackDsp(t: OfflineTrackSource): SignalDspSlot[] {
  const slots: SignalDspSlot[] = [];
  if (t.legacyEq && (t.legacyEq.lowDb !== 0 || t.legacyEq.midDb !== 0 || t.legacyEq.highDb !== 0)) {
    slots.push({
      id: `__legacy_eq_${t.id}`,
      type: 'parametric_eq',
      enabled: true,
      dryWet: 100,
      params: {
        lowGain: t.legacyEq.lowDb,
        midGain: t.legacyEq.midDb,
        highGain: t.legacyEq.highDb,
        midQ: 1.1,
        lowFreq: 160,
        midFreq: 1000,
        highFreq: 4200,
      },
    });
  }
  const fx = t.legacyNativeFx;
  if (fx?.compressor?.enabled) {
    slots.push({
      id: `__legacy_comp_${t.id}`,
      type: 'compressor',
      enabled: true,
      dryWet: 100,
      params: {
        threshold: fx.compressor.thresholdDb,
        ratio: fx.compressor.ratio,
        attackMs: fx.compressor.attackMs,
        releaseMs: fx.compressor.releaseMs,
        makeupDb: fx.compressor.makeupGainDb,
      },
    });
  }
  if (fx?.delay?.enabled && (fx.delay.mix ?? 0) > 0) {
    slots.push({
      id: `__legacy_delay_${t.id}`,
      type: 'delay',
      enabled: true,
      dryWet: Math.max(0, Math.min(100, fx.delay.mix)),
      params: {
        timeMs: fx.delay.timeMs,
        feedback: Math.max(0, Math.min(0.95, fx.delay.feedback / 100)),
      },
    });
  }
  for (const s of t.dspSlots) slots.push(s);
  if (fx?.reverbMix && fx.reverbMix > 0) {
    const roomSize = fx.reverbRoom === 'hall' ? 0.84 : fx.reverbRoom === 'plate' ? 0.72 : 0.45;
    const damping = fx.reverbRoom === 'hall' ? 0.35 : fx.reverbRoom === 'plate' ? 0.25 : 0.55;
    slots.push({
      id: `__legacy_rev_${t.id}`,
      type: 'reverb',
      enabled: true,
      dryWet: Math.max(0, Math.min(100, fx.reverbMix)),
      params: {
        roomSize,
        damping,
        preDelayMs: fx.reverbRoom === 'hall' ? 22 : fx.reverbRoom === 'plate' ? 10 : 6,
      },
    });
  }
  return slots;
}

function trackFaderAt(t: OfflineTrackSource, blockTimeSec: number): { trackVol: number; trackPan: number } {
  let trackVol = t.volume;
  let trackPan = t.pan;
  if (t.automationLanes?.length) {
    for (const lane of t.automationLanes) {
      if (!lane.enabled || !lane.points.length) continue;
      if (lane.target === 'volume') {
        const v = evaluateAutomation(lane, blockTimeSec);
        if (v !== null) trackVol = v > 2 ? v / 80 : v;
      } else if (lane.target === 'pan') {
        const v = evaluateAutomation(lane, blockTimeSec);
        if (v !== null) trackPan = Math.max(-1, Math.min(1, v));
      }
    }
  }
  return { trackVol, trackPan };
}

export function activeVstiSlot(track:Pick<OfflineTrackSource,'vstiInstrument'|'vstSlots'>):VstPluginSlot|null {
  const main=track.vstiInstrument;
  if(main?.enabled&&!main.bypassed)return main;
  return track.vstSlots.find(v=>v.isInstrument&&v.enabled&&!v.bypassed)??null;
}

function activeFxVstSlots(slots: readonly VstPluginSlot[] | undefined): VstPluginSlot[] {
  return (slots ?? []).filter((v) => v.enabled && !v.bypassed && !v.isInstrument && (v.dryWet ?? 100) > 0);
}

/**
 * Synchronous blockwise offline mix renderer (SIGNAL DSP + Routing + Buses + Aux + Sidechain + Master DSP).
 * NOTE: Does NOT execute out-of-process VST3 plugins; accordingly, VST3 latency is NOT added to PDC here
 * so phantom latency compensation can never occur. Use `renderMixOfflineAsync` when VST3/VSTi are active.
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

  // Never include VST latency when VSTs are not executed in synchronous mode
  const plan = buildRoutingPlan(opts.tracks, buses, masterDsp, [], { includeVstLatency: false });
  if (!plan.valid) {
    throw new Error(`Ciclo de ruteo detectado en buses: ${plan.cycleNodes.join(', ')}`);
  }

  const anySolo = opts.tracks.some((t) => t.solo);
  const activeTracks = opts.tracks.filter((t) => !t.muted && (!anySolo || t.solo));

  const masterLat = plan.totalMasterLatency;
  const renderFrames = totalFrames + (compensate ? masterLat : 0);

  const allocateOut = !(opts.skipOutputBuffer && opts.onOutputBlock);
  const outL = allocateOut ? new Float32Array(totalFrames) : new Float32Array(0);
  const outR = allocateOut ? new Float32Array(totalFrames) : new Float32Array(0);
  const meters = new SignalMeterSuite(fs);

  const trackRacks = new Map<number, SignalDspRack>();
  const trackEffectiveDsp = new Map<number, SignalDspSlot[]>();
  for (const t of activeTracks) {
    trackRacks.set(t.id, new SignalDspRack(fs));
    trackEffectiveDsp.set(t.id, buildEffectiveTrackDsp(t));
  }
  const busRacks = new Map<string, SignalDspRack>();
  for (const b of buses) busRacks.set(b.id, new SignalDspRack(fs));
  const masterRack = new SignalDspRack(fs);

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

  const blkL = new Float32Array(blockSize);
  const blkR = new Float32Array(blockSize);
  const preL = new Float32Array(blockSize);
  const preR = new Float32Array(blockSize);
  const dlyL = new Float32Array(blockSize);
  const dlyR = new Float32Array(blockSize);
  const scL = new Float32Array(blockSize);
  const scR = new Float32Array(blockSize);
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
    opts.signal?.throwIfAborted();
    const n = Math.min(blockSize, renderFrames - pos);
    for (const key of plan.order) {
      busAccumL.get(key)!.fill(0, 0, n);
      busAccumR.get(key)!.fill(0, 0, n);
    }

    const blockTimeSec = (opts.timelineStartSec ?? 0) + pos / fs;

    // 1. Process each active track -> destination bus / master + aux sends
    for (const t of activeTracks) {
      readTrackSource(t, pos, n, blkL, blkR);
      preL.set(blkL.subarray(0, n));
      preR.set(blkR.subarray(0, n));

      let sc: Float32Array | undefined;
      if (t.sidechainSourceTrackId != null) {
        const scTrack = trackSourceMap.get(t.sidechainSourceTrackId);
        if (scTrack) {
          readTrackSource(scTrack, pos, n, scL, scR);
          for (let i = 0; i < n; i++) scMono[i] = 0.5 * (scL[i] + scR[i]);
          sc = scMono.subarray(0, n);
        }
      }

      const effDsp = trackEffectiveDsp.get(t.id)!;
      if (effDsp.length > 0) {
        trackRacks.get(t.id)!.processBlock(blkL.subarray(0, n), blkR.subarray(0, n), effDsp, sc);
      }

      let trackVol = t.volume;
      let trackPan = t.pan;
      if (t.automationLanes?.length) {
        for (const lane of t.automationLanes) {
          if (!lane.enabled || !lane.points.length) continue;
          if (lane.target === 'volume') {
            const v = evaluateAutomation(lane, blockTimeSec);
            if (v !== null) trackVol = v > 2 ? v / 80 : v;
          } else if (lane.target === 'pan') {
            const v = evaluateAutomation(lane, blockTimeSec);
            if (v !== null) trackPan = Math.max(-1, Math.min(1, v));
          }
        }
      }

      const [panL, panR] = equalPowerPanGains(trackPan);
      const gainL = trackVol * panL;
      const gainR = trackVol * panR;

      // Pre-fader and post-fader aux sends
      for (const send of t.auxSends ?? []) {
        if (!send.enabled || !busMap.has(send.busId) || send.level <= 0) continue;
        const srcL = send.preFader ? preL : blkL;
        const srcR = send.preFader ? preR : blkR;
        const edgeKey = `track:${t.id}:aux->${send.busId}`;
        getDelay(edgeKey).process(srcL.subarray(0, n), srcR.subarray(0, n), dlyL.subarray(0, n), dlyR.subarray(0, n));
        const accL = busAccumL.get(send.busId)!;
        const accR = busAccumR.get(send.busId)!;
        const sendNorm = send.level > 1 ? send.level / 100 : send.level;
        const lvl = sendNorm * (send.preFader ? 1 : trackVol);
        for (let i = 0; i < n; i++) {
          accL[i] += dlyL[i] * lvl;
          accR[i] += dlyR[i] * lvl;
        }
      }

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

    // 3. Master DSP + gain + output copy/stream with PDC latency trim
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
    }

    if (pos + n > skip) {
      const validStart = Math.max(0, skip - pos);
      const validEnd = Math.min(n, skip + totalFrames - pos);
      const validCount = validEnd - validStart;
      if (validCount > 0) {
        const outOffset = pos + validStart - skip;
        const sliceL = mL.subarray(validStart, validEnd);
        const sliceR = mR.subarray(validStart, validEnd);
        if (allocateOut) {
          outL.set(sliceL, outOffset);
          outR.set(sliceR, outOffset);
        }
        opts.onOutputBlock?.(sliceL, sliceR, outOffset);
        meters.analyzeBlock(sliceL, sliceR);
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

/**
 * Asynchronous unified mix renderer that executes real VSTi MIDI synthesis and real VST3 FX chains
 * on tracks, buses, and master with exact full-graph PDC (zero double-compensation, zero phantom PDC).
 */
export async function renderMixOfflineAsync(opts: AsyncOfflineMixOptions): Promise<OfflineMixResult> {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const fs = opts.sampleRate || 48000;
  const totalFrames = Math.max(0, Math.floor(opts.totalFrames));
  const buses = (opts.buses ?? []).map(bus => bus.inserts ? {
    ...bus,
    dspChain: bus.inserts.flatMap(insert => insert.kind === 'dsp' ? [insert.dsp] : []),
    vstInserts: bus.inserts.flatMap(insert => insert.kind === 'vst3' ? [insert.vst] : []),
  } : bus);
  const masterDsp = opts.masterInserts?.flatMap(insert => insert.kind === 'dsp' ? [insert.dsp] : []) ?? opts.masterDsp ?? [];
  const masterVst = opts.masterInserts?.flatMap(insert => insert.kind === 'vst3' ? [insert.vst] : []) ?? opts.masterVst ?? [];
  const masterGain = opts.masterVolume ?? 1;
  const compensate = opts.compensateMasterLatency !== false;
  const anySolo = opts.tracks.some((t) => t.solo);

  const hasBusVst = buses.some((b) => !b.muted && activeFxVstSlots(b.vstInserts).length > 0);
  const hasMasterVst = activeFxVstSlots(masterVst).length > 0;
  const hasTrackVst = opts.tracks.some(
    (t) => !t.muted && (!anySolo || t.solo) && activeFxVstSlots(t.vstSlots).length > 0
  );
  const hasVsti = opts.tracks.some(
    (t) =>
      !t.muted &&
      (!anySolo || t.solo) &&
      Boolean(t.midiClip?.notes?.length) &&
      Boolean(activeVstiSlot(t))
  );

  // Only use the synchronous fast path if no asynchronous sink needs backpressure.
  if (!hasTrackVst && !hasBusVst && !hasMasterVst && !hasVsti && !opts.onOutputBlock) {
    return renderMixOffline({ ...opts, buses, masterDsp, masterVst: [], onOutputBlock: undefined });
  }

  if ((hasTrackVst || hasBusVst || hasMasterVst) && !opts.processVstChain) {
    throw new Error('Hay plugins VST3 activos en el grafo pero no se proporcionó procesador SIGNAL HOST.');
  }
  if (hasVsti && !opts.renderVstiTrack) {
    throw new Error('Hay pistas MIDI con VSTi activas pero no se proporcionó sintetizador SIGNAL HOST.');
  }

  // Stage 1: Synthesize VSTi tracks & process per-track VST3 FX chains (recording actual applied latency)
  const preparedTracks: OfflineTrackSource[] = [];
  for (const t of opts.tracks) {
    opts.signal?.throwIfAborted();
    const isActive = !t.muted && (!anySolo || t.solo);
    if (!isActive) {
      preparedTracks.push(t);
      continue;
    }

    let workL: Float32Array | null = t.left ? new Float32Array(t.left) : null;
    let workR: Float32Array | null = t.right ? new Float32Array(t.right) : workL ? new Float32Array(workL) : null;

    // 1a. Synthesize VSTi if track has MIDI notes and a VSTi instrument
    const trackHasVsti =
      Boolean(t.midiClip?.notes?.length) &&
      Boolean(activeVstiSlot(t));
    if (trackHasVsti && opts.renderVstiTrack) {
      const synth = await opts.renderVstiTrack(t, totalFrames, fs, opts.signal);
      if (!synth) throw new Error('No se generó PCM del instrumento VSTi de '+t.name+'.');
      if (synth) {
        if (synth.left.length !== totalFrames || synth.right.length !== totalFrames)
          throw new Error('PCM VSTi incompleto en '+t.name+'.');
        if (!workL && !workR && t.readBlock) {
          workL = new Float32Array(totalFrames);
          workR = new Float32Array(totalFrames);
          readTrackSource(t, 0, totalFrames, workL, workR);
        }
        if (!workL || !workR) {
          workL = synth.left;
          workR = synth.right;
        } else {
          const len = Math.max(workL.length, synth.left.length);
          const mixL = new Float32Array(len);
          const mixR = new Float32Array(len);
          mixL.set(workL);
          mixR.set(workR);
          for (let i = 0; i < synth.left.length; i++) {
            mixL[i] += synth.left[i];
            mixR[i] += synth.right[i];
          }
          workL = mixL;
          workR = mixR;
        }
      }
    }

    // 1b. Execute per-track VST3 FX chain (or mixed DSP+VST3 insert order) in strict order
    const fxSlots = activeFxVstSlots(t.vstSlots);
    let updatedVstSlots = t.vstSlots;
    const orderedTrack = resolveTrackInsertOrder(t.dspSlots, t.vstSlots, t.inserts);
    if (fxSlots.length > 0 && opts.processVstChain) {
      if (!workL || !workR) {
        workL = new Float32Array(totalFrames);
        workR = new Float32Array(totalFrames);
        if (t.readBlock) t.readBlock(0, totalFrames, workL, workR);
      }
      let chainLatency = 0;
      {
        const rack = new SignalDspRack(fs);
        const sidechain = opts.tracks.find((source) => source.id === t.sidechainSourceTrackId);
        const effectiveDsp = buildEffectiveTrackDsp(t);
        const legacyBefore = effectiveDsp.filter((slot) => !t.dspSlots.includes(slot) && slot.id !== `__legacy_rev_${t.id}`);
        const legacyAfter = effectiveDsp.filter((slot) => slot.id === `__legacy_rev_${t.id}`);
        const nativeSlots = [...legacyBefore, ...t.dspSlots, ...legacyAfter];
        const nativeLatency = SignalDspRack.totalLatencySamples(nativeSlots);
        if (nativeLatency) {
          const paddedL = new Float32Array(workL.length + nativeLatency);
          const paddedR = new Float32Array(workR.length + nativeLatency);
          paddedL.set(workL);
          paddedR.set(workR);
          workL = paddedL;
          workR = paddedR;
        }
        const runDsp = (slotsToRun: SignalDspSlot[]) => {
          const scL = sidechain ? new Float32Array(blockSize) : null;
          const scR = sidechain ? new Float32Array(blockSize) : null;
          const scMono = sidechain ? new Float32Array(blockSize) : null;
          for (let pos = 0; pos < workL!.length; pos += blockSize) {
            const n = Math.min(blockSize, workL!.length - pos);
            let sc: Float32Array | undefined;
            if (sidechain && scL && scR && scMono) {
              readTrackSource(sidechain, pos, n, scL, scR);
              for (let i = 0; i < n; i++) scMono[i] = 0.5 * (scL[i] + scR[i]);
              sc = scMono.subarray(0, n);
            }
            rack.processBlock(workL!.subarray(pos, pos + n), workR!.subarray(pos, pos + n), slotsToRun, sc);
          }
        };
        const vstById = new Map(fxSlots.map((slot) => [slot.instanceId, slot]));
        if (legacyBefore.length) runDsp(legacyBefore);
        for (const insert of orderedTrack) {
          if (insert.kind === 'dsp') {
            if (insert.dsp.enabled) runDsp([insert.dsp]);
          } else {
            const slot = vstById.get(insert.vst.instanceId);
            if (!slot) continue;
            const processed = await opts.processVstChain(`track:${t.id}`, [slot], workL, workR, fs, opts.signal);
            workL = processed.left;
            workR = processed.right;
            chainLatency += processed.appliedLatencySamples;
          }
        }
        if (legacyAfter.length) runDsp(legacyAfter);
        chainLatency += nativeLatency;
      }
      // Record exact applied latency (0 if host already compensated, >0 if uncompensated for DAG PDC)
      updatedVstSlots = fxSlots.map((slot, idx) => ({
        ...slot,
        latencySamples: idx === 0 ? chainLatency : 0,
      }));
    }

    preparedTracks.push({
      ...t,
      left: workL ?? t.left,
      right: workR ?? t.right,
      readBlock: workL ? undefined : t.readBlock,
      vstSlots: updatedVstSlots,
      ...(fxSlots.length > 0 ? { dspSlots: [], legacyEq: undefined, legacyNativeFx: undefined } : {}),
    });
  }

  // Stage 2: Build routing plan with exact executed VST latencies
  const plan = buildRoutingPlan(preparedTracks, buses, masterDsp, masterVst, {
    includeVstLatency: true,
  });
  if (!plan.valid) {
    throw new Error(`Ciclo de ruteo detectado en buses: ${plan.cycleNodes.join(', ')}`);
  }

  // If no bus/master VST3 is active, we can evaluate the entire DAG with exact PDC in one pass!
  // Otherwise, evaluate buses in topological order with bus VST3 chains, then master DSP + master VST3.
  const busMap = new Map<string, MixBusConfig>();
  for (const b of buses) busMap.set(b.id, b);

  const activeTracks = preparedTracks.filter((t) => !t.muted && (!anySolo || t.solo));
  const masterLat = plan.totalMasterLatency;
  const renderFrames = totalFrames + (compensate ? masterLat : 0);
  const skip = compensate ? masterLat : 0;

  // Allocate per-node planar accumulators when buses or master have VST3, else use standard blockwise pass
  if (!hasBusVst && !hasMasterVst) {
    // Evaluate tracks -> buses -> master with exact PDC including track VST latencies
    const allocateOut = !(opts.skipOutputBuffer && opts.onOutputBlock);
    const outL = new Float32Array(allocateOut ? totalFrames : 0);
    const outR = new Float32Array(allocateOut ? totalFrames : 0);
    const meters = new SignalMeterSuite(fs);
    const blockSize = Math.max(64, Math.min(4096, opts.blockSize ?? 512));

    const trackRacks = new Map<number, SignalDspRack>();
    const trackEffectiveDsp = new Map<number, SignalDspSlot[]>();
    for (const t of activeTracks) {
      trackRacks.set(t.id, new SignalDspRack(fs));
      trackEffectiveDsp.set(t.id, buildEffectiveTrackDsp(t));
    }
    const busRacks = new Map<string, SignalDspRack>();
    for (const b of buses) busRacks.set(b.id, new SignalDspRack(fs));
    const masterRack = new SignalDspRack(fs);

    const delays = new Map<string, StereoDelayLine>();
    const getDelay = (key: string) => {
      let d = delays.get(key);
      if (!d) {
        d = new StereoDelayLine(plan.pathDelayCompensation[key] ?? 0);
        delays.set(key, d);
      }
      return d;
    };

    const blkL = new Float32Array(blockSize);
    const blkR = new Float32Array(blockSize);
    const preL = new Float32Array(blockSize);
    const preR = new Float32Array(blockSize);
    const dlyL = new Float32Array(blockSize);
    const dlyR = new Float32Array(blockSize);
    const scL = new Float32Array(blockSize);
    const scR = new Float32Array(blockSize);
    const scMono = new Float32Array(blockSize);
    const busAccumL = new Map<string, Float32Array>();
    const busAccumR = new Map<string, Float32Array>();
    for (const nodeId of plan.order) {
      busAccumL.set(nodeId, new Float32Array(blockSize));
      busAccumR.set(nodeId, new Float32Array(blockSize));
    }
    const trackSourceMap = new Map<number, OfflineTrackSource>();
    for (const t of preparedTracks) trackSourceMap.set(t.id, t);

    for (let pos = 0; pos < renderFrames; pos += blockSize) {
      opts.signal?.throwIfAborted();
      const n = Math.min(blockSize, renderFrames - pos);
      for (const key of plan.order) {
        busAccumL.get(key)!.fill(0, 0, n);
        busAccumR.get(key)!.fill(0, 0, n);
      }
      const blockTimeSec = (opts.timelineStartSec ?? 0) + pos / fs;

      for (const t of activeTracks) {
        readTrackSource(t, pos, n, blkL, blkR);
        preL.set(blkL.subarray(0, n));
        preR.set(blkR.subarray(0, n));
        let sc: Float32Array | undefined;
        if (t.sidechainSourceTrackId != null) {
          const scTrack = trackSourceMap.get(t.sidechainSourceTrackId);
          if (scTrack) {
            readTrackSource(scTrack, pos, n, scL, scR);
            for (let i = 0; i < n; i++) scMono[i] = 0.5 * (scL[i] + scR[i]);
            sc = scMono.subarray(0, n);
          }
        }
        const effDsp = trackEffectiveDsp.get(t.id)!;
        if (effDsp.length > 0) {
          trackRacks.get(t.id)!.processBlock(blkL.subarray(0, n), blkR.subarray(0, n), effDsp, sc);
        }
        const { trackVol, trackPan } = trackFaderAt(t, blockTimeSec);
        const [panL, panR] = equalPowerPanGains(trackPan);
        const gainL = trackVol * panL;
        const gainR = trackVol * panR;

        for (const send of t.auxSends ?? []) {
          if (!send.enabled || !busMap.has(send.busId) || send.level <= 0) continue;
          const srcL = send.preFader ? preL : blkL;
          const srcR = send.preFader ? preR : blkR;
          const edgeKey = `track:${t.id}:aux->${send.busId}`;
          getDelay(edgeKey).process(srcL.subarray(0, n), srcR.subarray(0, n), dlyL.subarray(0, n), dlyR.subarray(0, n));
          const accL = busAccumL.get(send.busId)!;
          const accR = busAccumR.get(send.busId)!;
          const sendNorm = send.level > 1 ? send.level / 100 : send.level;
          const lvl = sendNorm * (send.preFader ? 1 : trackVol);
          for (let i = 0; i < n; i++) {
            accL[i] += dlyL[i] * lvl;
            accR[i] += dlyR[i] * lvl;
          }
        }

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

      for (const nodeId of plan.order) {
        if (nodeId === 'master') continue;
        const b = busMap.get(nodeId)!;
        if (b.muted) continue;
        const bL = busAccumL.get(nodeId)!.subarray(0, n);
        const bR = busAccumR.get(nodeId)!.subarray(0, n);
        if (b.dspChain?.length) busRacks.get(nodeId)!.processBlock(bL, bR, b.dspChain);
        const [pL, pR] = equalPowerPanGains(b.pan ?? 0);
        const busGain = b.volume > 2 ? b.volume / 80 : b.volume;
        const gL = (busGain ?? 1) * pL;
        const gR = (busGain ?? 1) * pR;
        for (let i = 0; i < n; i++) { bL[i] *= gL; bR[i] *= gR; }
        const dest = b.targetBusId && busMap.has(b.targetBusId) ? b.targetBusId : 'master';
        const edgeKey = `bus:${nodeId}->${dest}`;
        getDelay(edgeKey).process(bL, bR, dlyL.subarray(0, n), dlyR.subarray(0, n));
        const accL = busAccumL.get(dest)!;
        const accR = busAccumR.get(dest)!;
        for (let i = 0; i < n; i++) { accL[i] += dlyL[i]; accR[i] += dlyR[i]; }
      }

      const mL = busAccumL.get('master')!.subarray(0, n);
      const mR = busAccumR.get('master')!.subarray(0, n);
      if (masterDsp.length > 0) masterRack.processBlock(mL, mR, masterDsp);
      for (let i = 0; i < n; i++) {
        const l = mL[i] * masterGain;
        const r = mR[i] * masterGain;
        mL[i] = Number.isFinite(l) ? l : 0;
        mR[i] = Number.isFinite(r) ? r : 0;
      }

      if (pos + n > skip) {
        const validStart = Math.max(0, skip - pos);
        const validEnd = Math.min(n, skip + totalFrames - pos);
        const validCount = validEnd - validStart;
        if (validCount > 0) {
          const outOffset = pos + validStart - skip;
          const sliceL = mL.subarray(validStart, validEnd);
          const sliceR = mR.subarray(validStart, validEnd);
          if (allocateOut) {
            outL.set(sliceL, outOffset);
            outR.set(sliceR, outOffset);
          }
          if (opts.onOutputBlock) await opts.onOutputBlock(sliceL, sliceR, outOffset);
          meters.analyzeBlock(sliceL, sliceR);
        }
      }
      opts.onProgress?.(Math.min(1, (pos + n) / Math.max(1, renderFrames)));
    }

    return {
      sampleRate: fs,
      left: outL,
      right: outR,
      meters: meters.snapshot,
      routing: plan,
      elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
    };
  }

  // Full bus/master VST3 path: render node-by-node in topological order with bus & master VST3 chains
  const nodeBufL = new Map<string, Float32Array>();
  const nodeBufR = new Map<string, Float32Array>();
  for (const nodeId of plan.order) {
    nodeBufL.set(nodeId, new Float32Array(renderFrames));
    nodeBufR.set(nodeId, new Float32Array(renderFrames));
  }

  const blockSize = Math.max(64, Math.min(4096, opts.blockSize ?? 512));
  const trackSourceMap = new Map<number, OfflineTrackSource>();
  for (const t of preparedTracks) trackSourceMap.set(t.id, t);

  // Accumulate all tracks into their destination bus / master / aux buffers
  for (const t of activeTracks) {
    opts.signal?.throwIfAborted();
    const rack = new SignalDspRack(fs);
    const effDsp = buildEffectiveTrackDsp(t);
    const mainDest = t.outputBusId && busMap.has(t.outputBusId) ? t.outputBusId : 'master';
    const mainDelay = new StereoDelayLine(plan.pathDelayCompensation[`track:${t.id}->${mainDest}`] ?? 0);
    const auxDelays = (t.auxSends ?? []).map(
      (s) => new StereoDelayLine(plan.pathDelayCompensation[`track:${t.id}:aux->${s.busId}`] ?? 0)
    );
    const blkL = new Float32Array(blockSize);
    const blkR = new Float32Array(blockSize);
    const preL = new Float32Array(blockSize);
    const preR = new Float32Array(blockSize);
    const dlyL = new Float32Array(blockSize);
    const dlyR = new Float32Array(blockSize);
    const scL = new Float32Array(blockSize);
    const scR = new Float32Array(blockSize);
    const scMono = new Float32Array(blockSize);

    for (let pos = 0; pos < renderFrames; pos += blockSize) {
      const n = Math.min(blockSize, renderFrames - pos);
      readTrackSource(t, pos, n, blkL, blkR);
      preL.set(blkL.subarray(0, n));
      preR.set(blkR.subarray(0, n));
      let sc: Float32Array | undefined;
      if (t.sidechainSourceTrackId != null) {
        const scTrack = trackSourceMap.get(t.sidechainSourceTrackId);
        if (scTrack) {
          readTrackSource(scTrack, pos, n, scL, scR);
          for (let i = 0; i < n; i++) scMono[i] = 0.5 * (scL[i] + scR[i]);
          sc = scMono.subarray(0, n);
        }
      }
      if (effDsp.length > 0) rack.processBlock(blkL.subarray(0, n), blkR.subarray(0, n), effDsp, sc);
      const { trackVol, trackPan } = trackFaderAt(t, (opts.timelineStartSec ?? 0) + pos / fs);
      const [panL, panR] = equalPowerPanGains(trackPan);
      const gainL = trackVol * panL;
      const gainR = trackVol * panR;

      (t.auxSends ?? []).forEach((send, idx) => {
        if (!send.enabled || !busMap.has(send.busId) || send.level <= 0) return;
        const srcL = send.preFader ? preL : blkL;
        const srcR = send.preFader ? preR : blkR;
        auxDelays[idx].process(srcL.subarray(0, n), srcR.subarray(0, n), dlyL.subarray(0, n), dlyR.subarray(0, n));
        const accL = nodeBufL.get(send.busId)!;
        const accR = nodeBufR.get(send.busId)!;
        const sendNorm = send.level > 1 ? send.level / 100 : send.level;
        const lvl = sendNorm * (send.preFader ? 1 : trackVol);
        for (let i = 0; i < n; i++) { accL[pos + i] += dlyL[i] * lvl; accR[pos + i] += dlyR[i] * lvl; }
      });

      for (let i = 0; i < n; i++) { blkL[i] *= gainL; blkR[i] *= gainR; }
      mainDelay.process(blkL.subarray(0, n), blkR.subarray(0, n), dlyL.subarray(0, n), dlyR.subarray(0, n));
      const accL = nodeBufL.get(mainDest)!;
      const accR = nodeBufR.get(mainDest)!;
      for (let i = 0; i < n; i++) { accL[pos + i] += dlyL[i]; accR[pos + i] += dlyR[i]; }
    }
  }

  const processRack = async (
    scope: string, left: Float32Array, right: Float32Array,
    ordered: readonly ChannelInsertItem[] | undefined,
    dsp: readonly SignalDspSlot[] = [], vst: readonly VstPluginSlot[] = [],
  ) => {
    const inserts = ordered ?? [
      ...dsp.map(slot => ({ id: slot.id, kind: 'dsp' as const, dsp: slot })),
      ...vst.map(slot => ({ id: slot.instanceId, kind: 'vst3' as const, vst: slot })),
    ];
    const rack = new SignalDspRack(fs);
    for (const insert of inserts) {
      opts.signal?.throwIfAborted();
      if (insert.kind === 'dsp' && insert.dsp.enabled) {
        for (let pos = 0; pos < renderFrames; pos += blockSize) {
          const end = Math.min(pos + blockSize, renderFrames);
          rack.processBlock(left.subarray(pos, end), right.subarray(pos, end), [insert.dsp]);
        }
      } else if (insert.kind === 'vst3' && opts.processVstChain && activeFxVstSlots([insert.vst]).length) {
        const result = await opts.processVstChain(scope, [insert.vst], left, right, fs, opts.signal);
        left = result.left;
        right = result.right;
      }
    }
    return { left, right };
  };

  // Evaluate each bus in topological order (ordered rack, gain/pan, PDC, parent).
  for (const nodeId of plan.order) {
    if (nodeId === 'master') continue;
    opts.signal?.throwIfAborted();
    const b = busMap.get(nodeId)!;
    if (b.muted) continue;
    const { left: bL, right: bR } = await processRack(
      `bus:${nodeId}`, nodeBufL.get(nodeId)!, nodeBufR.get(nodeId)!, b.inserts, b.dspChain, b.vstInserts,
    );
    const [pL, pR] = equalPowerPanGains(b.pan ?? 0);
    const busGain = b.volume > 2 ? b.volume / 80 : b.volume;
    const gL = (busGain ?? 1) * pL;
    const gR = (busGain ?? 1) * pR;
    for (let i = 0; i < renderFrames; i++) { bL[i] *= gL; bR[i] *= gR; }
    const dest = b.targetBusId && busMap.has(b.targetBusId) ? b.targetBusId : 'master';
    const dly = new StereoDelayLine(plan.pathDelayCompensation[`bus:${nodeId}->${dest}`] ?? 0);
    const outTmpL = new Float32Array(renderFrames);
    const outTmpR = new Float32Array(renderFrames);
    dly.process(bL, bR, outTmpL, outTmpR);
    const accL = nodeBufL.get(dest)!;
    const accR = nodeBufR.get(dest)!;
    for (let i = 0; i < renderFrames; i++) { accL[i] += outTmpL[i]; accR[i] += outTmpR[i]; }
  }

  const { left: mL, right: mR } = await processRack(
    'master', nodeBufL.get('master')!, nodeBufR.get('master')!, opts.masterInserts, masterDsp, masterVst,
  );

  const allocateOut = !(opts.skipOutputBuffer && opts.onOutputBlock);
  const outL = new Float32Array(allocateOut ? totalFrames : 0);
  const outR = new Float32Array(allocateOut ? totalFrames : 0);
  const scratchL=new Float32Array(blockSize),scratchR=new Float32Array(blockSize);
  const meters = new SignalMeterSuite(fs);
  for (let pos = 0; pos < totalFrames; pos += blockSize) {
    opts.signal?.throwIfAborted();
    const n = Math.min(blockSize, totalFrames - pos);
    const sL=scratchL.subarray(0,n),sR=scratchR.subarray(0,n);
    for(let i=0;i<n;i++){
      const srcIdx=pos+i+skip;
      const l=srcIdx<mL.length?mL[srcIdx]*masterGain:0;
      const r=srcIdx<mR.length?mR[srcIdx]*masterGain:0;
      sL[i]=Number.isFinite(l)?l:0;sR[i]=Number.isFinite(r)?r:0;
    }
    if(allocateOut){outL.set(sL,pos);outR.set(sR,pos);}
    if (opts.onOutputBlock) await opts.onOutputBlock(sL, sR, pos);
    meters.analyzeBlock(sL, sR);
  }
  opts.onProgress?.(1);

  return {
    sampleRate: fs,
    left: outL,
    right: outR,
    meters: meters.snapshot,
    routing: plan,
    elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
  };
}

