/**
 * JMC VST3/VSTi GRAPH BRIDGE — Connects offlineMixRendererAsync and StudioAudioEngine
 * directly to the out-of-process jmc-vst3-host supervisor (/api/vst3/instances/*).
 * Handles:
 *  - Planar Float32 <-> IEEE Float32 Stereo WAV encoding/decoding
 *  - Automatic instance reconciliation when reopening a saved project
 *  - Ordered non-commutative VST3 FX chain processing with dry/wet and exact PDC
 *  - Real MIDI clip synthesis (including sustain CC64 extension and velocity normalization)
 */
import type { MidiTrackClip, VstPluginSlot } from '../types/studio';
import {activeVstiSlot,type OfflineTrackSource,type VstChainProcessResult} from './offlineMixRenderer';
import {
  createVst3Instance,
  deleteVst3Instance,
  getVst3Instance,
  VstHostRequestError,
  listVst3Instances,
  renderVst3Audio,
  renderVst3Midi,
  updateVst3Instance,
  type VstRenderMidiControl,
  type VstRenderTransport,
} from '../utils/vstHostClient';

export function encodeStereoFloat32Wav(left: Float32Array, right: Float32Array, sampleRate: number): Uint8Array {
  const frames = Math.min(left.length, right.length);
  const dataBytes = frames * 8;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const w = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  w(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 3, true); // IEEE float
  v.setUint16(22, 2, true); // stereo
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 8, true);
  v.setUint16(32, 8, true);
  v.setUint16(34, 32, true);
  w(36, 'data');
  v.setUint32(40, dataBytes, true);
  const f32 = new Float32Array(buf, 44, frames * 2);
  for (let i = 0; i < frames; i++) {
    f32[i * 2] = left[i];
    f32[i * 2 + 1] = right[i];
  }
  return new Uint8Array(buf);
}

export function decodeWavToStereoFloat32(wavBuffer: ArrayBuffer): {
  sampleRate: number;
  left: Float32Array;
  right: Float32Array;
} {
  const v = new DataView(wavBuffer);
  if (wavBuffer.byteLength < 44) throw new Error('WAV devuelto por SIGNAL HOST demasiado pequeño.');
  let offset = 12;
  let fmt = 1;
  let channels = 2;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let dataOffset = 44;
  let dataSize = 0;

  while (offset + 8 <= wavBuffer.byteLength) {
    const id = String.fromCharCode(
      v.getUint8(offset),
      v.getUint8(offset + 1),
      v.getUint8(offset + 2),
      v.getUint8(offset + 3)
    );
    const size = v.getUint32(offset + 4, true);
    if (id === 'fmt ') {
      fmt = v.getUint16(offset + 8, true);
      channels = v.getUint16(offset + 10, true);
      sampleRate = v.getUint32(offset + 12, true);
      bitsPerSample = v.getUint16(offset + 22, true);
    } else if (id === 'data') {
      dataOffset = offset + 8;
      dataSize = Math.min(size, wavBuffer.byteLength - dataOffset);
      break;
    }
    offset += 8 + size + (size % 2);
  }

  const bytesPerSample = Math.max(1, bitsPerSample >> 3);
  const frameBytes = bytesPerSample * Math.max(1, channels);
  const frames = Math.floor(dataSize / frameBytes);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);

  if (fmt === 3 && bitsPerSample === 32) {
    for (let i = 0; i < frames; i++) {
      const base = dataOffset + i * frameBytes;
      left[i] = v.getFloat32(base, true);
      right[i] = channels > 1 ? v.getFloat32(base + 4, true) : left[i];
    }
  } else if (fmt === 1 && bitsPerSample === 16) {
    for (let i = 0; i < frames; i++) {
      const base = dataOffset + i * frameBytes;
      left[i] = v.getInt16(base, true) / 32768;
      right[i] = channels > 1 ? v.getInt16(base + 2, true) / 32768 : left[i];
    }
  } else if (fmt === 1 && bitsPerSample === 24) {
    const read24 = (o: number) => {
      const b0 = v.getUint8(o);
      const b1 = v.getUint8(o + 1);
      const b2 = v.getUint8(o + 2);
      const raw = b0 | (b1 << 8) | (b2 << 16);
      return (raw & 0x800000 ? raw | ~0xffffff : raw) / 8388608;
    };
    for (let i = 0; i < frames; i++) {
      const base = dataOffset + i * frameBytes;
      left[i] = read24(base);
      right[i] = channels > 1 ? read24(base + 3) : left[i];
    }
  } else {
    throw new Error(`Formato WAV no soportado desde SIGNAL HOST (fmt=${fmt}, bits=${bitsPerSample}).`);
  }

  return { sampleRate, left, right };
}

function parseClassIndex(slot: VstPluginSlot): number {
  const hashIdx = slot.pluginUid?.lastIndexOf('#') ?? -1;
  if (hashIdx >= 0) {
    const n = Number(slot.pluginUid.slice(hashIdx + 1));
    if (Number.isInteger(n) && n >= 0) return n;
  }
  return 0;
}

/**
 * Ensures a persisted VstPluginSlot exists as a live instance on the SIGNAL HOST server,
 * syncing parameters, bypass, dryWet, and stateChunkBase64 (critical for project reopen).
 */
export async function ensureVstSlotInstance(
  slot: VstPluginSlot,
  sampleRate: number,
  trackId?: number | string | null,
  refreshExisting = true
): Promise<string> {
  const existing = await listVst3Instances();
  const found = existing.instances.find((i) => i.instanceId === slot.instanceId);
  if (found) {
    if (!refreshExisting) return found.instanceId;
    await updateVst3Instance(slot.instanceId, {
      params: slot.parameters,
      bypassed: slot.bypassed,
      dryWet: slot.dryWet ?? 100,
      ...(slot.stateChunkBase64 ? { stateBase64: slot.stateChunkBase64 } : {}),
    });
    return found.instanceId;
  }
  const created = await createVst3Instance({
    instanceId: slot.instanceId,
    pluginPath: slot.pluginPath,
    classIndex: parseClassIndex(slot),
    sampleRate,
    trackId: trackId ?? null,
    params: slot.parameters,
    stateBase64: slot.stateChunkBase64 ?? null,
    bypassed: slot.bypassed,
    dryWet: slot.dryWet ?? 100,
  });
  return created.instance.instanceId;
}

async function withVstRenderInstance<T>(
  slot: VstPluginSlot,
  sampleRate: number,
  run: (instanceId: string) => Promise<T>
): Promise<T> {
  if (slot.instanceId) {
    // A failed render/state snapshot must not silently retry with a stale preset.
    // Only a failed lookup is allowed to fall back to a temporary isolated instance.
    const existing = await getVst3Instance(slot.instanceId).catch((error) => {
      if (error instanceof VstHostRequestError && error.status === 404) return null;
      throw error;
    });
    if (existing?.ok && existing.instance) return run(existing.instance.instanceId);
  }
  const created = await createVst3Instance({
    pluginPath: slot.pluginPath,
    classIndex: parseClassIndex(slot),
    sampleRate,
    params: slot.parameters,
    stateBase64: slot.stateChunkBase64 ?? null,
    bypassed: slot.bypassed,
    dryWet: slot.dryWet ?? 100,
  });
  try {
    return await run(created.instance.instanceId);
  } finally {
    await deleteVst3Instance(created.instance.instanceId).catch(() => {});
  }
}

/**
 * Expand MIDI clip notes applying per-channel Sustain Pedal (CC64 >= 64) extension and normalizing velocity to 0..1.
 */
export function expandMidiClipForVsti(
  clip: MidiTrackClip,
  rangeStartSec = 0,
  durationSec?: number
): { startSec: number; durationSec: number; pitch: number; velocity: number; channel: number }[] {
  const cc64 = (clip.controls ?? [])
    .filter((c) => c.type === 'cc' && c.controller === 64)
    .sort((a, b) => a.timeSec - b.timeSec);

  const findSustainRelease = (noteEndSec: number, channel: number): number => {
    let down = false;
    for (const ev of cc64) {
      const evCh = Math.max(0, Math.min(15, Math.round(ev.channel ?? 0)));
      if (evCh !== channel) continue;
      if (ev.timeSec <= noteEndSec) {
        down = ev.value >= 64;
      } else if (down && ev.value < 64) {
        return ev.timeSec;
      }
    }
    return noteEndSec;
  };

  const out: { startSec: number; durationSec: number; pitch: number; velocity: number; channel: number }[] = [];
  for (const n of clip.notes ?? []) {
    const rawEnd = n.startSec + Math.max(0.01, n.durationSec);
    const channel = Math.max(0, Math.min(15, Math.round(n.channel ?? 0)));
    const sustainedEnd = findSustainRelease(rawEnd, channel);
    const relStart = n.startSec - rangeStartSec;
    const relEnd = sustainedEnd - rangeStartSec;
    if (relEnd <= 0) continue;
    if (durationSec != null && relStart >= durationSec) continue;
    const clampedStart = Math.max(0, relStart);
    const clampedEnd = durationSec != null ? Math.min(durationSec, relEnd) : relEnd;
    const dur = clampedEnd - clampedStart;
    if (dur <= 0.001) continue;
    const vel = n.velocity > 1 ? Math.max(0.01, Math.min(1, n.velocity / 127)) : Math.max(0.01, Math.min(1, n.velocity));
    out.push({
      startSec: clampedStart,
      durationSec: dur,
      pitch: Math.max(0, Math.min(127, Math.round(n.pitch))),
      velocity: vel,
      channel,
    });
  }
  return out.sort((a, b) => a.startSec - b.startSec);
}

/** Seed the selected range with the last controller value on each MIDI channel. */
function renderMidiControls(clip: MidiTrackClip, rangeStartSec: number, durationSec: number): VstRenderMidiControl[] {
  const prior = new Map<string, VstRenderMidiControl>();
  const within: VstRenderMidiControl[] = [];
  const controls = [...(clip.controls ?? [])].sort((a, b) => a.timeSec - b.timeSec);
  for (const event of controls) {
    const timeSec = event.timeSec - rangeStartSec;
    if (!Number.isFinite(timeSec) || timeSec >= durationSec || !Number.isFinite(event.value)) continue;
    let controller: number;
    let value = event.value / 127;
    if (event.type === 'pitch_bend') {
      controller = 129;
      value = (event.value + 8192) / 16383;
    } else if (event.type === 'channel_pressure') {
      controller = 128;
    } else if (event.type === 'cc' && Number.isInteger(event.controller) && event.controller !== 64) {
      controller = event.controller!;
    } else {
      continue;
    }
    const channel = Math.max(0, Math.min(15, Math.round(event.channel ?? 0)));
    const control = { timeSec: Math.max(0, timeSec), channel, controller, value: Math.max(0, Math.min(1, value)) };
    if (timeSec < 0) prior.set(`${channel}:${controller}`, control);
    else within.push(control);
  }
  return [...prior.values(), ...within];
}

/**
 * Process an ordered chain of VST3 FX slots through the real out-of-process jmc-vst3-host.
 * Uses `compensate = false` so the caller's routing DAG handles full-graph parallel PDC cleanly.
 */
export async function processVstChainViaHost(
  scopeKey: string,
  slots: readonly VstPluginSlot[],
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  signal?: AbortSignal,
  isolate = true,
  transport?:VstRenderTransport
): Promise<VstChainProcessResult> {
  let curL = left;
  let curR = right;
  let totalLatency = 0;

  for (const slot of slots) {
    signal?.throwIfAborted();
    if (!slot.enabled || slot.bypassed || slot.isInstrument) continue;
    if (slot.missingOnSystem) {
      if (isolate) throw new Error(`Efecto VST3 no disponible para exportar: ${slot.pluginName}.`);
      continue;
    }
    const dryL = curL;
    const dryR = curR;
    const wavBytes = encodeStereoFloat32Wav(curL, curR, sampleRate);
    // compensate = false: preserve exact plugin delay so offlineMixRenderer aligns parallel paths once
    const rendered = isolate
      ? await withVstRenderInstance(slot, sampleRate, (id) => renderVst3Audio(id, wavBytes, sampleRate, false, signal, true,transport))
      : await renderVst3Audio(await ensureVstSlotInstance(slot, sampleRate, scopeKey), wavBytes, sampleRate, false, signal,false,transport);
    if (rendered.bypassed) continue;

    const decoded = decodeWavToStereoFloat32(rendered.wav);
    const lat = Math.max(0, Math.round(rendered.latencySamples || 0));
    totalLatency += lat;

    const wetPct = Math.max(0, Math.min(100, slot.dryWet ?? 100)) / 100;
    if (wetPct >= 0.999) {
      curL = decoded.left;
      curR = decoded.right;
    } else {
      const dryPct = 1 - wetPct;
      const len = decoded.left.length;
      const mixL = new Float32Array(len);
      const mixR = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        // Align dry with wet's latency offset when blending parallel dry/wet
        const dryIdx = i - lat;
        const dL = dryIdx >= 0 && dryIdx < dryL.length ? dryL[dryIdx] : 0;
        const dR = dryIdx >= 0 && dryIdx < dryR.length ? dryR[dryIdx] : 0;
        mixL[i] = dL * dryPct + decoded.left[i] * wetPct;
        mixR[i] = dR * dryPct + decoded.right[i] * wetPct;
      }
      curL = mixL;
      curR = mixR;
    }
  }

  return { left: curL, right: curR, appliedLatencySamples: totalLatency };
}

/**
 * Synthesize a MIDI track through its assigned VSTi instrument via jmc-vst3-host.
 */
export async function renderVstiTrackViaHost(
  track: OfflineTrackSource,
  totalFrames: number,
  sampleRate: number,
  signal?: AbortSignal,
  rangeStartSec = 0,
  isolate = true,
  transport?:VstRenderTransport
): Promise<{ left: Float32Array; right: Float32Array } | null> {
  if (!track.midiClip?.notes?.length) return null;
  const vsti = activeVstiSlot(track);
  if (!vsti || !vsti.enabled || vsti.bypassed) return null;
  if (vsti.missingOnSystem) {
    if (!isolate) return null;
    throw new Error(`Instrumento VST3 no disponible para exportar: ${vsti.pluginName}.`);
  }

  const durationSec = Math.max(0.05, totalFrames / sampleRate);
  const localStartSec = rangeStartSec - (track.startSec ?? 0);
  const {notes,controls}=prepareVstiRenderEvents(track,localStartSec,durationSec);
  if (notes.length === 0) {
    return { left: new Float32Array(totalFrames), right: new Float32Array(totalFrames) };
  }

  const rendered = isolate
    ? await withVstRenderInstance(vsti, sampleRate, (id) =>
        renderVst3Midi(id, notes, durationSec, sampleRate, signal, true, controls, track.vstiOutputBusMask ?? 1,transport)
      )
    : await renderVst3Midi(await ensureVstSlotInstance(vsti, sampleRate, track.id), notes, durationSec, sampleRate, signal, false, controls, track.vstiOutputBusMask ?? 1,transport);
  const decoded = decodeWavToStereoFloat32(rendered.wav);
  if(decoded.sampleRate!==sampleRate||decoded.left.length<totalFrames||decoded.right.length<totalFrames)
    throw Error('PCM VSTi incompleto o frecuencia incorrecta en '+track.name+' ('+vsti.pluginName+').');
  let peak=0;
  for(let i=0;i<totalFrames;i++){
    const l=decoded.left[i],r=decoded.right[i];
    if(!Number.isFinite(l)||!Number.isFinite(r))throw Error('PCM VSTi no finito en '+track.name+'.');
    peak=Math.max(peak,Math.abs(l),Math.abs(r));
  }
  if(isolate&&peak<=1e-8&&notes.some(n=>n.velocity>0))
    throw Error('El instrumento '+vsti.pluginName+' de '+track.name+' no produjo señal dentro del rango exportado. Revisa su canal MIDI, salidas y preset.');
  const outL = new Float32Array(totalFrames);
  const outR = new Float32Array(totalFrames);
  const copyLen = Math.min(totalFrames, decoded.left.length);
  outL.set(decoded.left.subarray(0, copyLen));
  outR.set(decoded.right.subarray(0, copyLen));
  return { left: outL, right: outR };
}

/** Match the non-destructive playback routing in SIGNAL LIVE. 0 preserves the imported channel. */
export function prepareVstiRenderEvents(track:Pick<OfflineTrackSource,'midiClip'|'midiOutputChannel'|'midiDrumMap'>,localStartSec:number,durationSec:number){
 const clip=track.midiClip;
 if(!clip)return {notes:[],controls:[]};
 const output=Math.max(0,Math.min(16,Math.round(Number(track.midiOutputChannel)||0)));
 const channel=(c:number)=>output>0?output-1:c;
 const pitch=(p:number)=>track.midiDrumMap==='ezdrummer'?(p===35?36:p===40?38:p):p;
 const notes=expandMidiClipForVsti(clip,localStartSec,durationSec).map(n=>({...n,channel:channel(n.channel),pitch:pitch(n.pitch)}));
 const routed={...clip,controls:(clip.controls??[]).map(c=>({...c,channel:channel(c.channel)}))};
 return {notes,controls:renderMidiControls(routed,localStartSec,durationSec)};
}
