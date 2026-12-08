/**
 * JMC Studio ATLAS 4.0 — Frontend Control-Plane Client for Unified C++ Audio Engine (`jmc-audio-engine`).
 *
 * Strictly control plane (JSON over HTTP -> stdin/stdout). ZERO PCM audio traverses JS/Node.
 */
const H = { 'x-jmc-studio': '1' };

export interface UnifiedVstDiag {
  blocksRequested: number;
  blocksSucceeded: number;
  blocksFailed: number;
  lastProcessResult: number;
  eventsSubmitted: number;
  eventsProcessed: number;
  audioProduced: boolean;
}

export interface UnifiedTrackTelemetry {
  trackId: number;
  outputBusId: string;
  preFxPeakL?: number;
  preFxPeakR?: number;
  postFxPeakL?: number;
  postFxPeakR?: number;
  prePeakL: number;
  prePeakR: number;
  peakL: number;
  peakR: number;
  rms: number;
  latencySamples: number;
  pdcDelaySamples: number;
  clipCount?: number;
  insertCount?: number;
  clipSamplesRead?: number;
  midiEventsDelivered?: number;
  frozenActive?: boolean;
  recArmed: boolean;
  monitorEnabled: boolean;
  muted: boolean;
  solo: boolean;
  invalidInput: boolean;
  vstDiag?: UnifiedVstDiag;
}

export interface UnifiedBusTelemetry {
  busId: string;
  name: string;
  outputBusId: string;
  peakL: number;
  peakR: number;
  rms: number;
  latencySamples: number;
  muted: boolean;
  solo: boolean;
}

export interface UnifiedEngineTelemetry {
  effectiveBackend: string;
  driverName: string;
  isPhysical: boolean;
  disconnected: boolean;
  inputChannels: number;
  outputChannels: number;
  midiPortsOpen: number;
  absSamplePos: number;
  deviceSamplePos: number;
  projectSamplePos: number;
  transportAnchorSample: number;
  audibleSamplePos: number;
  clockEpoch: number;
  sampleRate: number;
  blockSize: number;
  inputLatencySamples: number;
  outputLatencySamples: number;
  projectTimeSec: number;
  tempo: number;
  timeSigNum: number;
  timeSigDen: number;
  playing: boolean;
  recording: boolean;
  loopEnabled: boolean;
  loopStartSample: number;
  loopEndSample: number;
  recStartSamplePos: number;
  compensatedLatencySamples: number;
  maxGraphLatencySamples: number;
  masterPeakL: number;
  masterPeakR: number;
  callbacksProcessed: number;
  callbacksSkipped?: number;
  parallelBlocks?: number;
  clipReloadsAvoided?: number;
  parallelTracksEnabled?: boolean;
  truncatedFrames?: number;
  xruns: number;
  overruns: number;
  lastBlockMs: number;
  p99BlockMs: number;
  tracks: UnifiedTrackTelemetry[];
  buses: UnifiedBusTelemetry[];
}

async function postJson<T>(url: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = await res.json().catch(() => null) as (T & { ok?: boolean; error?: string; message?: string }) | null;
  if (!res.ok || payload?.ok === false) {
    throw new Error(payload?.error || payload?.message || `Comando del motor rechazado (${res.status}).`);
  }
  if (payload == null) throw new Error(`Respuesta vacia del motor (${res.status}).`);
  return payload;
}

/**
 * Encode an AudioBuffer to IEEE Float32 stereo/mono WAV in memory for zero-loss transfer
 * to the native C++ unified engine (`wav_clip_loader.h` supports format 3, 32-bit float).
 */
export function encodeAudioBufferToFloat32Wav(buffer: AudioBuffer): ArrayBuffer {
  const numCh = Math.min(2, Math.max(1, buffer.numberOfChannels));
  const length = buffer.length;
  const sampleRate = Math.round(buffer.sampleRate || 48000);
  const dataBytes = length * numCh * 4;
  const ab = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(ab);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 3, true); // IEEE Float
  view.setUint16(22, numCh, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numCh * 4, true);
  view.setUint16(32, numCh * 4, true);
  view.setUint16(34, 32, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  const out = new Float32Array(ab, 44, length * numCh);
  const ch0 = buffer.getChannelData(0);
  if (numCh === 1) {
    out.set(ch0);
  } else {
    const ch1 = buffer.getChannelData(1);
    for (let i = 0; i < length; i++) {
      out[i * 2] = ch0[i];
      out[i * 2 + 1] = ch1[i];
    }
  }
  return ab;
}

/**
 * Encode exact mono/stereo float WAV into immutable bounded chunks.
 * Avoid a second contiguous PCM allocation during native staging.
 * Yield between groups so the renderer can service UI/input.
 * Blob storage is browser-managed, not guaranteed disk-backed.
 */
export async function encodeAudioBufferToFloat32WavBlob(buffer:AudioBuffer):Promise<Blob>{
  const channels=Math.min(2,Math.max(1,buffer.numberOfChannels));
  const frames=buffer.length,rate=Math.round(buffer.sampleRate||48000),dataBytes=frames*channels*4;
  if(!Number.isSafeInteger(frames)||frames<1||!Number.isInteger(rate)||rate<8000||rate>384000||dataBytes+44>256*1024*1024)
    throw Error('El clip WAV supera el límite nativo de 256 MiB o su formato es inválido.');
  const h=new DataView(new ArrayBuffer(44));
  const str=(offset:number,value:string)=>{for(let i=0;i<value.length;i++)h.setUint8(offset+i,value.charCodeAt(i));};
  str(0,'RIFF');h.setUint32(4,36+dataBytes,true);str(8,'WAVE');str(12,'fmt ');
  h.setUint32(16,16,true);h.setUint16(20,3,true);h.setUint16(22,channels,true);
  h.setUint32(24,rate,true);h.setUint32(28,rate*channels*4,true);h.setUint16(32,channels*4,true);h.setUint16(34,32,true);
  str(36,'data');h.setUint32(40,dataBytes,true);
  const parts:BlobPart[]=[h.buffer],block=16384,l=buffer.getChannelData(0),r=channels===2?buffer.getChannelData(1):null;
  const bytes=new ArrayBuffer(block*channels*4),v=new DataView(bytes);
  for(let pos=0;pos<frames;pos+=block){
    const n=Math.min(block,frames-pos);
    for(let i=0;i<n;i++){
      const offset=i*channels*4;
      v.setFloat32(offset,l[pos+i],true);
      if(r)v.setFloat32(offset+4,r[pos+i],true);
    }
    parts.push(new Blob([new Uint8Array(bytes,0,n*channels*4)]));
    if((Math.floor(pos/block)&15)===15)await new Promise<void>(resolve=>setTimeout(resolve,0));
  }
  return new Blob(parts,{type:'audio/wav'});
}

const uploadedWavPathCache = new WeakMap<AudioBuffer, Promise<{ wavPath: string; uploadId?: string }>>();

export const unifiedEngineClient = {
  async listDevices() {
    const res = await fetch('/api/audio/unified/devices', { headers: H });
    return res.json();
  },
  async getTelemetry(): Promise<{ ok: boolean; running: boolean; telemetry: UnifiedEngineTelemetry | null }> {
    const res = await fetch('/api/audio/unified/telemetry', { headers: H });
    return res.json();
  },
  sendCommand(cmd: string, payload: Record<string, unknown> = {}) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd, ...payload });
  },
  setFrozenClip(trackId:number,wavPath:string,startSample:number,trimStartSample:number){
    return postJson<Record<string,unknown>>('/api/audio/unified/command',{cmd:'set_frozen_clip',trackId,wavPath,startSample,trimStartSample});
  },
  clearFrozenClip(trackId:number){
    return postJson<Record<string,unknown>>('/api/audio/unified/command',{cmd:'clear_frozen_clip',trackId});
  },
  setParallelTracks(enabled: boolean) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'set_parallel_tracks', enabled });
  },
  configureTrack(cfg: Record<string, unknown>) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'configure_track', ...cfg });
  },
  configureTrackDspRack(trackId: number, inserts: Array<Record<string, unknown>>) {
    return postJson<{ ok?: boolean; error?: string }>('/api/audio/unified/command', {
      cmd: 'configure_track_dsp_rack',
      trackId,
      inserts,
    });
  },
  configureBus(cfg: Record<string, unknown>) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'configure_bus', ...cfg });
  },
  removeBus(busId: string) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'remove_bus', busId });
  },
  loadPlugin(opts: { trackId: number; isInstrument: boolean; slot?: number; path: string; classIndex?: number }) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'load_plugin', ...opts });
  },
  unloadPlugin(opts: { trackId: number; isInstrument: boolean; slot?: number }) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'unload_plugin', ...opts });
  },
  setInsertBypass(opts: { trackId: number; slot?: number; bypassed: boolean }) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'set_insert_bypass', ...opts });
  },
  openEditor(opts: { trackId: number; isInstrument: boolean; slot?: number; title?: string }) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'open_editor', ...opts });
  },
  closeEditor(opts: { trackId: number; isInstrument: boolean; slot?: number }) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'close_editor', ...opts });
  },
  sendMidi(opts: { trackId: number; kind: 'noteOn' | 'noteOff' | 'cc' | 'pitchBend' | 'aftertouch'; channel?: number; data1: number; value: number }) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'send_midi', ...opts });
  },
  loadAudioClip(opts: {
    trackId: number;
    clipId: string;
    wavPath: string;
    startSample: number;
    trimStartSample?: number;
    lengthSamples?: number;
    gain?: number;
    clearExisting?: boolean;
  }) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'load_audio_clip', ...opts });
  },
  clearAudioClips(trackId: number) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'clear_audio_clips', trackId });
  },
  setClipMidi(opts: {
    trackId: number;
    notes: Array<{ startSample: number; endSample: number; channel: number; pitch: number; velocity: number }>;
    controls?: Array<{ samplePos: number; kind: string; channel: number; data1: number; value: number }>;
  }) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'set_clip_midi', ...opts });
  },
  async ensureAudioBufferStaged(clipKey: string, audioBuffer: AudioBuffer): Promise<string> {
    const cached = uploadedWavPathCache.get(audioBuffer);
    if (cached) return (await cached).wavPath;
    const uploadPromise = (async () => {
      const wavAb = await encodeAudioBufferToFloat32WavBlob(audioBuffer);
      const res = await fetch(`/api/audio/unified/clip-upload?clipKey=${encodeURIComponent(clipKey)}`, {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'audio/wav' },
        body: wavAb,
      });
      const data = (await res.json()) as { ok?: boolean; wavPath?: string; uploadId?: string; error?: string };
      if (!res.ok || !data?.ok || !data.wavPath) {
        throw new Error(data?.error || 'No se pudo transferir clip WAV al motor nativo.');
      }
      return { wavPath: data.wavPath, uploadId: data.uploadId };
    })().catch(error => {
      if (uploadedWavPathCache.get(audioBuffer) === uploadPromise) uploadedWavPathCache.delete(audioBuffer);
      throw error;
    });
    uploadedWavPathCache.set(audioBuffer, uploadPromise);
    return (await uploadPromise).wavPath;
  },
  async releaseStagedAudioBuffer(audioBuffer: AudioBuffer | null | undefined) {
    if (!audioBuffer) return;
    const pending = uploadedWavPathCache.get(audioBuffer);
    uploadedWavPathCache.delete(audioBuffer);
    const upload = await pending;
    if (upload?.uploadId) {
      await postJson('/api/audio/unified/clip-release', { uploadId: upload.uploadId });
    }
  },
  transportPlay() {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'transport_play' });
  },
  transportStop() {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'transport_stop' });
  },
  transportSeek(samplePos: number) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'transport_seek', samplePos });
  },
  setLoop(enabled: boolean, startSample: number, endSample: number) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'set_loop', enabled, startSample, endSample });
  },
  setTempo(tempo: number, sigNum = 4, sigDen = 4) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'set_tempo', tempo, sigNum, sigDen });
  },
  setMetronome(enabled: boolean, gain = 0.35) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'set_metronome', enabled, gain });
  },
  setMetronomeGrid(beats: Array<{ samplePos: number; downbeat: boolean }>) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'set_metronome_grid', beats });
  },
  setMaster(gain: number, muted = false) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'set_master', gain, muted });
  },
};
