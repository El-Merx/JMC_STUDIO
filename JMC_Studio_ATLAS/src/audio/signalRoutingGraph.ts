/**
 * JMC SIGNAL ROUTING — DAG Audio Routing Graph with Buses, Groups, Pre/Post Aux Sends, Sidechain and Full-Graph PDC.
 */
import type { AuxSendConfig, MixBusConfig, SignalDspSlot, VstPluginSlot } from '../types/studio';
import { SignalDspRack } from './signalDspRack';

export interface TrackRouteInput {
  id: number;
  name: string;
  muted: boolean;
  solo: boolean;
  volume: number; // linear 0..2
  pan: number;    // -1..+1
  outputBusId: string; // 'master' or bus id
  auxSends: AuxSendConfig[];
  dspSlots: SignalDspSlot[];
  vstSlots: VstPluginSlot[];
  sidechainSourceTrackId?: number | null;
}

export interface RoutingValidationResult {
  valid: boolean;
  cycleNodes: string[];
  order: string[]; // topological bus evaluation order (excluding 'master', ending at 'master')
  nodeLatency: Record<string, number>;
  pathDelayCompensation: Record<string, number>; // extra delay samples inserted on each track/bus input to align at master
  totalMasterLatency: number;
  warnings: string[];
}

function slotLatency(
  dsp: readonly SignalDspSlot[] = [],
  vst: readonly VstPluginSlot[] = [],
  includeVstLatency = true
): number {
  let lat = SignalDspRack.totalLatencySamples(dsp);
  if (includeVstLatency) {
    for (const v of vst) {
      if (v.enabled && !v.bypassed && !v.missingOnSystem && (v.dryWet ?? 100) > 0 &&
          typeof v.latencySamples === 'number' && v.latencySamples > 0) {
        lat += Math.round(v.latencySamples);
      }
    }
  }
  return lat;
}

/**
 * Validate the routing DAG (tracks -> buses -> master, including aux sends) using Kahn's algorithm
 * and compute exact Plugin Delay Compensation (PDC) delays so every parallel path reaches master sample-aligned.
 */
export function buildRoutingPlan(
  tracks: readonly TrackRouteInput[],
  buses: readonly MixBusConfig[],
  masterDsp: readonly SignalDspSlot[] = [],
  masterVst: readonly VstPluginSlot[] = [],
  opts?: { includeVstLatency?: boolean }
): RoutingValidationResult {
  const includeVst = opts?.includeVstLatency !== false;
  const warnings: string[] = [];
  const busMap = new Map<string, MixBusConfig>();
  for (const b of buses) busMap.set(b.id, b);

  // Build adjacency for buses + master
  const nodes = [...buses.map((b) => b.id), 'master'];
  const edges = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const n of nodes) {
    edges.set(n, new Set());
    inDegree.set(n, 0);
  }

  for (const b of buses) {
    if (b.targetBusId && b.targetBusId !== 'master' && !busMap.has(b.targetBusId)) {
      warnings.push(`Bus "${b.name}" apunta a bus inexistente "${b.targetBusId}".`);
    }
    const dest = b.targetBusId && busMap.has(b.targetBusId) ? b.targetBusId : 'master';
    if (dest !== b.id) {
      edges.get(b.id)!.add(dest);
      inDegree.set(dest, (inDegree.get(dest) ?? 0) + 1);
    } else {
      return {
        valid: false,
        cycleNodes: [b.id],
        order: [],
        nodeLatency: {},
        pathDelayCompensation: {},
        totalMasterLatency: 0,
        warnings,
      };
    }
  }

  // Topological sort (Kahn)
  const queue: string[] = [];
  for (const [n, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(n);
  }
  const order: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const nxt of edges.get(cur) ?? []) {
      const d = (inDegree.get(nxt) ?? 1) - 1;
      inDegree.set(nxt, d);
      if (d === 0) queue.push(nxt);
    }
  }

  if (order.length !== nodes.length) {
    const inOrder = new Set(order);
    const cycleNodes = nodes.filter((n) => !inOrder.has(n));
    return {
      valid: false,
      cycleNodes,
      order: [],
      nodeLatency: {},
      pathDelayCompensation: {},
      totalMasterLatency: 0,
      warnings,
    };
  }

  // Own latency per node (only includes VST latency if VSTs are actually executed)
  const nodeLatency: Record<string, number> = {
    master: slotLatency(masterDsp, masterVst, includeVst),
  };
  for (const b of buses) {
    nodeLatency[b.id] = slotLatency(b.dspChain, b.vstInserts, includeVst);
  }
  for (const t of tracks) {
    nodeLatency[`track:${t.id}`] = slotLatency(t.dspSlots, t.vstSlots, includeVst);
  }

  // Compute maximum cumulative latency arriving at each bus and master
  const maxArrival: Record<string, number> = {};
  for (const n of nodes) maxArrival[n] = 0;

  const trackOwnExit: Record<number, number> = {};
  for (const t of tracks) {
    const tLat = nodeLatency[`track:${t.id}`] ?? 0;
    trackOwnExit[t.id] = tLat;
    if (t.outputBusId && t.outputBusId !== 'master' && !busMap.has(t.outputBusId)) {
      warnings.push(`Pista "${t.name}" apunta a bus inexistente "${t.outputBusId}".`);
    }
    const dest = t.outputBusId && busMap.has(t.outputBusId) ? t.outputBusId : 'master';
    if (tLat > maxArrival[dest]) maxArrival[dest] = tLat;
    for (const send of t.auxSends ?? []) {
      if (!send.enabled) continue;
      if (!busMap.has(send.busId)) {
        warnings.push(`Envío aux de pista "${t.name}" apunta a bus inexistente "${send.busId}".`);
        continue;
      }
      const sendLat = send.preFader ? 0 : tLat;
      if (sendLat > maxArrival[send.busId]) maxArrival[send.busId] = sendLat;
    }
  }

  for (const bId of order) {
    if (bId === 'master') continue;
    const b = busMap.get(bId)!;
    const busOutLat = (maxArrival[bId] ?? 0) + (nodeLatency[bId] ?? 0);
    const dest = b.targetBusId && busMap.has(b.targetBusId) ? b.targetBusId : 'master';
    if (busOutLat > maxArrival[dest]) maxArrival[dest] = busOutLat;
  }

  // Compute exact delay compensation needed on every feed into its destination
  const pathDelayCompensation: Record<string, number> = {};
  for (const t of tracks) {
    const dest = t.outputBusId && busMap.has(t.outputBusId) ? t.outputBusId : 'master';
    pathDelayCompensation[`track:${t.id}->${dest}`] = Math.max(0, (maxArrival[dest] ?? 0) - trackOwnExit[t.id]);
    for (const send of t.auxSends ?? []) {
      if (!send.enabled || !busMap.has(send.busId)) continue;
      const sendLat = send.preFader ? 0 : trackOwnExit[t.id];
      pathDelayCompensation[`track:${t.id}:aux->${send.busId}`] = Math.max(0, (maxArrival[send.busId] ?? 0) - sendLat);
    }
  }
  for (const b of buses) {
    const dest = b.targetBusId && busMap.has(b.targetBusId) ? b.targetBusId : 'master';
    const busOutLat = (maxArrival[b.id] ?? 0) + (nodeLatency[b.id] ?? 0);
    pathDelayCompensation[`bus:${b.id}->${dest}`] = Math.max(0, (maxArrival[dest] ?? 0) - busOutLat);
  }

  const totalMasterLatency = (maxArrival.master ?? 0) + (nodeLatency.master ?? 0);
  return {
    valid: true,
    cycleNodes: [],
    order,
    nodeLatency,
    pathDelayCompensation,
    totalMasterLatency,
    warnings,
  };
}

/** Stereo integer-sample delay line for sample-accurate PDC alignment. */
export class StereoDelayLine {
  private readonly bufL: Float32Array;
  private readonly bufR: Float32Array;
  private idx = 0;
  readonly delaySamples: number;

  constructor(delaySamples: number) {
    this.delaySamples = Math.max(0, Math.round(delaySamples));
    const len = Math.max(1, this.delaySamples);
    this.bufL = new Float32Array(len);
    this.bufR = new Float32Array(len);
  }

  process(inL: Float32Array, inR: Float32Array, outL: Float32Array, outR: Float32Array): void {
    const n = Math.min(inL.length, inR.length, outL.length, outR.length);
    if (this.delaySamples === 0) {
      outL.set(inL.subarray(0, n));
      outR.set(inR.subarray(0, n));
      return;
    }
    const len = this.delaySamples;
    for (let i = 0; i < n; i++) {
      const yL = this.bufL[this.idx];
      const yR = this.bufR[this.idx];
      this.bufL[this.idx] = inL[i];
      this.bufR[this.idx] = inR[i];
      outL[i] = yL;
      outR[i] = yR;
      this.idx = (this.idx + 1) % len;
    }
  }
}

/** Equal-power stereo pan law (constant power at center -3 dB or 0 dB unity-normalized). */
export function equalPowerPanGains(pan: number): [number, number] {
  const p = Math.max(-1, Math.min(1, Number.isFinite(pan) ? pan : 0));
  const angle = ((p + 1) * Math.PI) / 4;
  return [Math.cos(angle) * Math.SQRT2, Math.sin(angle) * Math.SQRT2];
}
