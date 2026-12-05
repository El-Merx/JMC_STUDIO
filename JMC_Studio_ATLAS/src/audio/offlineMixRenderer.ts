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
import { faderToGain } from '../utils/audioMath';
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
  /** The same canonical insert order used by the mixer and native control plane. */
  inserts?: readonly ChannelInsertItem[];
  /** Planar stereo source buffers (L, R) aligned to project timeline [0..totalFrames]. Optional if readBlock is provided. */
  left?: Float32Array;
  right?: Float32Array;
  /** Blockwise source reader for O(blockSize) streaming on long sessions. */
  readBlock?: (startFrame: number, frameCount: number, outL: Float32Array, outR: Float32Array) => void;
  /** Optional legacy 3-band EQ preserved when rendering through SIGNAL graph. */
  legacyEq?: { lowDb: number; midDb: number; highDb: number };
  /** Optional automation lanes (volume/pan) evaluated per block. */
  automationLanes?: readonly AutomationLane[];
  /** Optional MIDI clip & VSTi slot for virtual instrument synthesis. */
  midiClip?: MidiTrackClip;
  midiStartSec?: number;
  midiOutputChannel?: number;
  vstiInstrument?: VstPluginSlot | null;
}

export interface OfflineMixOptions {
  sampleRate: number;
  totalFrames: number;
  rangeStartSec?: number;
  blockSize?: number;
  nativeOutput?: boolean;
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

/** Copy only the intersection of a rendered PCM block and an output window. */
export function copyPcmWindow(
  left: Float32Array, right: Float32Array, blockOffset: number,
  windowStart: number, outL: Float32Array, outR: Float32Array,
): { offset: number; count: number } {
  const from = Math.max(blockOffset, windowStart);
  const end = Math.min(blockOffset + Math.min(left.length, right.length), windowStart + Math.min(outL.length, outR.length));
  const count = Math.max(0, end - from);
  const offset = from - windowStart;
  if (count > 0) {
    const src = from - blockOffset;
    outL.set(left.subarray(src, src + count), offset);
    outR.set(right.subarray(src, src + count), offset);
  }
  return { offset, count };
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

function renderBlockSize(opts: OfflineMixOptions | AsyncOfflineMixOptions) {
  const [min, max] = opts.nativeOutput ? [32, 8192] : [64, 4096];
  return Math.max(min, Math.min(max, opts.blockSize ?? 512));
}

function renderPanGains(pan: number, nativeOutput = false): [number, number] {
  const [left, right] = equalPowerPanGains(pan);
  return nativeOutput ? [left / Math.SQRT2, right / Math.SQRT2] : [left, right];
}

function renderMasterSample(sample: number, nativeOutput = false): number {
  if (!Number.isFinite(sample)) return 0;
  const magnitude = Math.abs(sample);
  return nativeOutput && magnitude > 0.98
    ? Math.sign(sample) * (0.98 + 0.019 * Math.tanh((magnitude - 0.98) / 0.019))
    : sample;
}

function automatedTrackMix(track: OfflineTrackSource, timeSec: number) {
  let volume = track.volume;
  let pan = track.pan;
  for (const lane of track.automationLanes ?? []) {
    const value = evaluateAutomation(lane, timeSec);
    if (value === null) continue;
    if (lane.target === 'volume') volume = lane.max > 2 || value > 2 ? faderToGain(value) : value;
    if (lane.target === 'pan') pan = Math.max(-1, Math.min(1, value));
  }
  return { volume, pan };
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
        lowFreq: 160,
        midFreq: 1000,
        highFreq: 4200,
      },
    });
  }
  for (const s of t.dspSlots) slots.push(s);
  return slots;
}

function activeFxVstSlots(slots: readonly VstPluginSlot[] | undefined): VstPluginSlot[] {
  return (slots ?? []).filter((v) => v.enabled && !v.bypassed && !v.missingOnSystem && !v.isInstrument && (v.dryWet ?? 100) > 0);
}

/**
 * Synchronous blockwise offline mix renderer (SIGNAL DSP + Routing + Buses + Aux + Sidechain + Master DSP).
 * NOTE: Does NOT execute out-of-process VST3 plugins; accordingly, VST3 latency is NOT added to PDC here
 * so phantom latency compensation can never occur. Use `renderMixOfflineAsync` when VST3/VSTi are active.
 */
export function renderMixOffline(opts: OfflineMixOptions): OfflineMixResult {
  const iterator = renderMixBlocks(opts);
  for (;;) {
    const next = iterator.next();
    if (next.done) return next.value;
    opts.onOutputBlock?.(...next.value);
  }
}

// The same DSP-only algorithm serves synchronous consumers and asynchronous
// sinks. Yield before reusing scratch buffers, so a slow writer cannot
// observe overwritten PCM or accumulate an unbounded queue of writes.
function* renderMixBlocks(opts: OfflineMixOptions): Generator<[Float32Array, Float32Array, number], OfflineMixResult, void> {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const fs = opts.sampleRate || 48000;
  const blockSize = renderBlockSize(opts);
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

    const blockTimeSec = (opts.rangeStartSec ?? 0) + pos / fs;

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

      const { volume: trackVol, pan } = automatedTrackMix(t, blockTimeSec);
      const [panL, panR] = renderPanGains(pan, opts.nativeOutput);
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
        const sendNorm = Math.max(0, Math.min(100, send.level)) / 100;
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
      const [pL, pR] = renderPanGains(b.pan ?? 0, opts.nativeOutput);
      const busGain = faderToGain(b.volume);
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
      mL[i] = renderMasterSample(l, opts.nativeOutput);
      mR[i] = renderMasterSample(r, opts.nativeOutput);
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
        meters.analyzeBlock(sliceL, sliceR);
        if (opts.onOutputBlock) yield [sliceL, sliceR, outOffset];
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
  const buses = (opts.buses ?? []).map(bus => bus.inserts?.length ? {
    ...bus,
    dspChain: bus.inserts.flatMap(insert => insert.kind === 'dsp' ? [insert.dsp] : []),
    vstInserts: bus.inserts.flatMap(insert => insert.kind === 'vst3' ? [insert.vst] : []),
  } : bus);
  const masterDsp = opts.masterInserts?.flatMap(insert => insert.kind === 'dsp' ? [insert.dsp] : []) ?? opts.masterDsp ?? [];
  const masterVst = opts.masterInserts?.flatMap(insert => insert.kind === 'vst3' ? [insert.vst] : []) ?? opts.masterVst ?? [];
  const masterGain = opts.masterVolume ?? 1;
  const compensate = opts.compensateMasterLatency !== false;
  const tracks = opts.tracks.map(t => t.inserts ? {
    ...t,
    dspSlots: t.inserts.flatMap(item => item.kind === 'dsp' ? [item.dsp] : []),
    vstSlots: t.inserts.flatMap(item => item.kind === 'vst3' ? [item.vst] : []),
  } : t);
  const anySolo = tracks.some((t) => t.solo);

  const requireAvailableFx = (target: string, slots: readonly VstPluginSlot[] = []) => {
    const missing = slots.find(v => v.enabled && !v.bypassed && !v.isInstrument && (v.dryWet ?? 100) > 0 && v.missingOnSystem);
    if (missing) throw new Error(`No se puede renderizar "${target}": falta el efecto "${missing.pluginName}".`);
  };
  requireAvailableFx('Máster', masterVst);
  for (const bus of buses) if (!bus.muted) requireAvailableFx(bus.name, bus.vstInserts);
  for (const track of tracks) if (!track.muted && (!anySolo || track.solo)) requireAvailableFx(track.name, track.vstSlots);

  const hasBusVst = buses.some((b) => !b.muted && activeFxVstSlots(b.vstInserts).length > 0);
  const hasMasterVst = activeFxVstSlots(masterVst).length > 0;
  const hasTrackVst = tracks.some(
    (t) => !t.muted && (!anySolo || t.solo) && activeFxVstSlots(t.vstSlots).length > 0
  );
  const hasVsti = tracks.some(
    (t) =>
      !t.muted &&
      (!anySolo || t.solo) &&
      Boolean(t.midiClip?.notes?.length) &&
      Boolean(t.vstiInstrument || t.vstSlots.some((v) => v.isInstrument && v.enabled && !v.bypassed))
  );

  // DSP-only export uses the same block generator as the synchronous API.
  // Await each asynchronous write before the next block can reuse its memory.
  if (!hasTrackVst && !hasBusVst && !hasMasterVst && !hasVsti) {
    const iterator = renderMixBlocks({
      ...opts, tracks, buses, masterDsp, masterVst: [],
      onOutputBlock: opts.onOutputBlock ? () => {} : undefined,
    });
    for (;;) {
      const next = iterator.next();
      if (next.done) return next.value;
      await opts.onOutputBlock!(...next.value);
      opts.signal?.throwIfAborted();
    }
  }

  if ((hasTrackVst || hasBusVst || hasMasterVst) && !opts.processVstChain) {
    throw new Error('Hay plugins VST3 activos en el grafo pero no se proporcionó procesador SIGNAL HOST.');
  }
  if (hasVsti && !opts.renderVstiTrack) {
    throw new Error('Hay pistas MIDI con VSTi activas pero no se proporcionó sintetizador SIGNAL HOST.');
  }

  // Stage 1: Materialize source signals before any inserts. Keeping the source
  // tap separate prevents VST latency or DSP order from contaminating pre-FX sends.
  const sourceTracks: OfflineTrackSource[] = [];
  for (const t of tracks) {
    opts.signal?.throwIfAborted();
    const isActive = !t.muted && (!anySolo || t.solo);
    if (!isActive) {
      sourceTracks.push(t);
      continue;
    }

    let workL: Float32Array | null = t.left ? new Float32Array(t.left) : null;
    let workR: Float32Array | null = t.right ? new Float32Array(t.right) : workL ? new Float32Array(workL) : null;

    // 1a. Synthesize VSTi if track has MIDI notes and a VSTi instrument
    const trackHasVsti =
      Boolean(t.midiClip?.notes?.length) &&
      Boolean(t.vstiInstrument || t.vstSlots.some((v) => v.isInstrument && v.enabled && !v.bypassed));
    if (trackHasVsti && opts.renderVstiTrack) {
      const synth = await opts.renderVstiTrack(t, totalFrames, fs, opts.signal);
      if (synth) {
        if (t.readBlock) {
          workL = new Float32Array(totalFrames);
          workR = new Float32Array(totalFrames);
          t.readBlock(0, totalFrames, workL, workR);
          for (let i = 0; i < totalFrames; i++) {
            workL[i] += synth.left[i] ?? 0;
            workR[i] += synth.right[i] ?? 0;
          }
        } else if (!workL || !workR) {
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

    sourceTracks.push({
      ...t,
      left: workL ?? t.left,
      right: workR ?? t.right,
      readBlock: workL ? undefined : t.readBlock,
    });
  }

  const preRackSources = new Map(sourceTracks.map(t => [t.id, t]));
  const rackRenderedTracks = new Set<number>();
  const preparedTracks: OfflineTrackSource[] = [];
  const rackBlockSize = renderBlockSize(opts);

  // 1b. VST processing already needs planar session PCM. Render the entire
  // canonical mixed rack here, keeping DSP-only tracks on the streaming path.
  // Keep declared DSP latency and record actual VST latency for the routing DAG.
  for (const t of sourceTracks) {
    opts.signal?.throwIfAborted();
    if (t.muted || (anySolo && !t.solo) || !activeFxVstSlots(t.vstSlots).length || !opts.processVstChain) {
      preparedTracks.push(t);
      continue;
    }
    const frames = Math.max(totalFrames, t.left?.length ?? 0, t.right?.length ?? 0);
    let workL = new Float32Array(frames);
    let workR = new Float32Array(frames);
    readTrackSource(t, 0, frames, workL, workR);
    const rack = new SignalDspRack(fs);
    const legacy = buildEffectiveTrackDsp({ ...t, dspSlots: [] });
    const ordered: readonly ChannelInsertItem[] = [
      ...legacy.map(dsp => ({ id: dsp.id, kind: 'dsp' as const, dsp })),
      ...(t.inserts ?? [
        ...t.dspSlots.map(dsp => ({ id: dsp.id, kind: 'dsp' as const, dsp })),
        ...t.vstSlots.map(vst => ({ id: vst.instanceId, kind: 'vst3' as const, vst })),
      ]),
    ];
    const executedVst: VstPluginSlot[] = [];
    const sidechain = t.sidechainSourceTrackId != null ? preRackSources.get(t.sidechainSourceTrackId) : undefined;
    const scL = new Float32Array(rackBlockSize);
    const scR = new Float32Array(rackBlockSize);
    const scMono = new Float32Array(rackBlockSize);

    for (const item of ordered) {
      opts.signal?.throwIfAborted();
      if (item.kind === 'dsp') {
        const slot = item.dsp;
        if (!slot.enabled || (slot.dryWet ?? 100) <= 0) continue;
        const delay = SignalDspRack.totalLatencySamples([slot]);
        if (delay > 0) {
          const paddedL = new Float32Array(workL.length + delay);
          const paddedR = new Float32Array(workR.length + delay);
          paddedL.set(workL); paddedR.set(workR);
          workL = paddedL; workR = paddedR;
        }
        for (let pos = 0; pos < workL.length; pos += rackBlockSize) {
          opts.signal?.throwIfAborted();
          const n = Math.min(rackBlockSize, workL.length - pos);
          let sc: Float32Array | undefined;
          if (sidechain) {
            readTrackSource(sidechain, pos, n, scL, scR);
            for (let i = 0; i < n; i++) scMono[i] = .5 * (scL[i] + scR[i]);
            sc = scMono.subarray(0, n);
          }
          rack.processBlock(workL.subarray(pos,pos+n),workR.subarray(pos,pos+n),[slot],sc);
        }
      } else if (activeFxVstSlots([item.vst]).length) {
        const result = await opts.processVstChain(
          `track:${t.id}`, [item.vst], workL, workR, fs, opts.signal
        );
        workL = new Float32Array(result.left);
        workR = new Float32Array(result.right);
        executedVst.push({ ...item.vst, latencySamples: result.appliedLatencySamples });
      }
    }
    rackRenderedTracks.add(t.id);
    preparedTracks.push({ ...t, left: workL, right: workR, readBlock: undefined, vstSlots: executedVst });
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
    const blockSize = renderBlockSize(opts);

    const trackRacks = new Map<number, SignalDspRack>();
    const trackEffectiveDsp = new Map<number, SignalDspSlot[]>();
    for (const t of activeTracks) {
      trackRacks.set(t.id, new SignalDspRack(fs));
      trackEffectiveDsp.set(t.id, rackRenderedTracks.has(t.id) ? [] : buildEffectiveTrackDsp(t));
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
    const trackSourceMap = preRackSources;

    for (let pos = 0; pos < renderFrames; pos += blockSize) {
      opts.signal?.throwIfAborted();
      const n = Math.min(blockSize, renderFrames - pos);
      for (const key of plan.order) {
        busAccumL.get(key)!.fill(0, 0, n);
        busAccumR.get(key)!.fill(0, 0, n);
      }
      const blockTimeSec = (opts.rangeStartSec ?? 0) + pos / fs;

      for (const t of activeTracks) {
        readTrackSource(t, pos, n, blkL, blkR);
        readTrackSource(preRackSources.get(t.id) ?? t, pos, n, preL, preR);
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
        const { volume: trackVol, pan } = automatedTrackMix(t, blockTimeSec);
        const [panL, panR] = renderPanGains(pan, opts.nativeOutput);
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
          const sendNorm = Math.max(0, Math.min(100, send.level)) / 100;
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
        const [pL, pR] = renderPanGains(b.pan ?? 0, opts.nativeOutput);
        const busGain = faderToGain(b.volume);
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
        mL[i] = renderMasterSample(l, opts.nativeOutput);
        mR[i] = renderMasterSample(r, opts.nativeOutput);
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
          meters.analyzeBlock(sliceL, sliceR);
          if (opts.onOutputBlock) await opts.onOutputBlock(sliceL, sliceR, outOffset);
          opts.signal?.throwIfAborted();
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

  const blockSize = renderBlockSize(opts);
  const trackSourceMap = preRackSources;

  // Accumulate all tracks into their destination bus / master / aux buffers
  for (const t of activeTracks) {
    opts.signal?.throwIfAborted();
    const rack = new SignalDspRack(fs);
    const effDsp = rackRenderedTracks.has(t.id) ? [] : buildEffectiveTrackDsp(t);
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
      readTrackSource(preRackSources.get(t.id) ?? t, pos, n, preL, preR);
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
      const blockTimeSec = (opts.rangeStartSec ?? 0) + pos / fs;
      const { volume: trackVol, pan } = automatedTrackMix(t, blockTimeSec);
      const [panL, panR] = renderPanGains(pan, opts.nativeOutput);
      const gainL = trackVol * panL;
      const gainR = trackVol * panR;

      (t.auxSends ?? []).forEach((send, idx) => {
        if (!send.enabled || !busMap.has(send.busId) || send.level <= 0) return;
        const srcL = send.preFader ? preL : blkL;
        const srcR = send.preFader ? preR : blkR;
        auxDelays[idx].process(srcL.subarray(0, n), srcR.subarray(0, n), dlyL.subarray(0, n), dlyR.subarray(0, n));
        const accL = nodeBufL.get(send.busId)!;
        const accR = nodeBufR.get(send.busId)!;
        const sendNorm = Math.max(0, Math.min(100, send.level)) / 100;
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
  // Keep the delay line alive across blocks; no session-sized routing scratch buffers.
  const busScratchL = new Float32Array(blockSize);
  const busScratchR = new Float32Array(blockSize);
  for (const nodeId of plan.order) {
    if (nodeId === 'master') continue;
    opts.signal?.throwIfAborted();
    const b = busMap.get(nodeId)!;
    if (!b.muted) {
      const { left: bL, right: bR } = await processRack(
        `bus:${nodeId}`, nodeBufL.get(nodeId)!, nodeBufR.get(nodeId)!, b.inserts, b.dspChain, b.vstInserts,
      );
      const [pL, pR] = renderPanGains(b.pan ?? 0, opts.nativeOutput);
      const busGain = faderToGain(b.volume);
      const gL = (busGain ?? 1) * pL;
      const gR = (busGain ?? 1) * pR;
      const dest = b.targetBusId && busMap.has(b.targetBusId) ? b.targetBusId : 'master';
      const dly = new StereoDelayLine(plan.pathDelayCompensation[`bus:${nodeId}->${dest}`] ?? 0);
      const accL = nodeBufL.get(dest)!;
      const accR = nodeBufR.get(dest)!;
      for (let pos = 0; pos < renderFrames; pos += blockSize) {
        opts.signal?.throwIfAborted();
        const n = Math.min(blockSize, renderFrames - pos);
        const l = bL.subarray(pos, pos + n);
        const r = bR.subarray(pos, pos + n);
        busScratchL.fill(0, 0, n);
        busScratchR.fill(0, 0, n);
        for (let i = 0; i < n; i++) { l[i] *= gL; r[i] *= gR; }
        dly.process(l, r, busScratchL.subarray(0, n), busScratchR.subarray(0, n));
        for (let i = 0; i < n; i++) {
          accL[pos + i] += busScratchL[i];
          accR[pos + i] += busScratchR[i];
        }
      }
    }
    // Topological order guarantees that no later node writes to this bus.
    nodeBufL.delete(nodeId);
    nodeBufR.delete(nodeId);
  }

  const { left: mL, right: mR } = await processRack(
    'master', nodeBufL.get('master')!, nodeBufR.get('master')!, opts.masterInserts, masterDsp, masterVst,
  );

  const allocateOut = !(opts.skipOutputBuffer && opts.onOutputBlock);
  const outL = new Float32Array(allocateOut ? totalFrames : 0);
  const outR = new Float32Array(allocateOut ? totalFrames : 0);
  const meters = new SignalMeterSuite(fs);
  const scratchL = new Float32Array(blockSize);
  const scratchR = new Float32Array(blockSize);
  for (let pos = 0; pos < totalFrames; pos += blockSize) {
    opts.signal?.throwIfAborted();
    const n = Math.min(blockSize, totalFrames - pos);
    const sL = scratchL.subarray(0, n);
    const sR = scratchR.subarray(0, n);
    for (let i = 0; i < n; i++) {
      const srcIdx = pos + i + skip;
      const l = srcIdx < mL.length ? mL[srcIdx] * masterGain : 0;
      const r = srcIdx < mR.length ? mR[srcIdx] * masterGain : 0;
      sL[i] = renderMasterSample(l, opts.nativeOutput);
      sR[i] = renderMasterSample(r, opts.nativeOutput);
    }
    if (allocateOut) { outL.set(sL, pos); outR.set(sR, pos); }
    meters.analyzeBlock(sL, sR);
    if (opts.onOutputBlock) await opts.onOutputBlock(sL, sR, pos);
    opts.signal?.throwIfAborted();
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

