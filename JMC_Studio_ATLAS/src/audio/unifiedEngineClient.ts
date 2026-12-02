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
  prePeakL: number;
  prePeakR: number;
  peakL: number;
  peakR: number;
  rms: number;
  latencySamples: number;
  pdcDelaySamples: number;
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
  return (await res.json()) as T;
}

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
  configureTrack(cfg: Record<string, unknown>) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'configure_track', ...cfg });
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
  openEditor(opts: { trackId: number; isInstrument: boolean; slot?: number; title?: string }) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'open_editor', ...opts });
  },
  closeEditor(opts: { trackId: number; isInstrument: boolean; slot?: number }) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'close_editor', ...opts });
  },
  sendMidi(opts: { trackId: number; kind: 'noteOn' | 'noteOff' | 'cc' | 'pitchBend'; channel?: number; data1: number; value: number }) {
    return postJson<Record<string, unknown>>('/api/audio/unified/command', { cmd: 'send_midi', ...opts });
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
};
