/**
 * JMC SIGNAL LIVE — Persistent Global Realtime Audio, Vocal Monitor & Physical MIDI Service (ATLAS 3.5.1 · S03/S04/S10).
 *
 * Mounted once at App root — NEVER unmounts when closing HardwareModal or switching workspaces.
 *  1. Connects physical MIDI controllers via WebMIDI ({ sysex: false }) + hotplug onstatechange.
 *  2. Maintains persistent local binary WebSocket `/ws/signal-live-audio` streaming framed `JMCP` Float32 PCM
 *     from C++17 VSTi/VST3 workers directly into `live-vst-output-worklet.js` -> AudioContext.destination
 *     (respecting user's chosen audio output device via `setSinkId` when supported).
 *  3. Feeds continuous AudioWorklet `consumer_stats` watermark telemetry back over WS to prevent ring overflow/underrun.
 *  4. Streams live vocal/audio monitor capture frames (`JMCI`) to persistent VST3 FX chains and returns wet output
 *     through the single Master bus (Monitor ON/AUTO/OFF, working even with transport stopped, zero double-routing).
 */
import type { MasterSettings, MixBusConfig, TrackState } from '../types/studio';
import { faderToGain } from '../utils/audioMath';

function nativeRackPayload(target: MasterSettings | MixBusConfig) {
  const inserts = target.inserts ?? [
    ...(target.dspChain ?? []).map(dsp => ({ id: dsp.id, kind: 'dsp' as const, dsp })),
    ...(target.vstInserts ?? []).map(vst => ({ id: vst.instanceId, kind: 'vst3' as const, vst })),
  ];
  return inserts.flatMap<Record<string, unknown>>(item => {
    if (item.kind === 'dsp') {
      return [{ id: item.id, dspType: item.dsp.type, bypassed: !item.dsp.enabled,
        wet: (item.dsp.dryWet ?? 100) / 100, params: item.dsp.params }];
    }
    const slot = item.vst;
    if (slot.isInstrument || slot.missingOnSystem || !slot.pluginPath) return [];
    return [{
      id: slot.instanceId,
      path: slot.pluginPath,
      classIndex: Number(slot.pluginUid?.split('#').pop()) || 0,
      bypassed: !slot.enabled || Boolean(slot.bypassed),
      wet: (slot.dryWet ?? 100) / 100,
      stateBase64: slot.stateChunkBase64,
      params: slot.parameters,
    }];
  });
}

export interface LiveMidiPortSummary {
  id: string;
  name: string;
  direction: string;
  physical: boolean;
  connected: boolean;
  lastActivityAt: number;
}

export interface LiveServiceSnapshot {
  wsConnected: boolean;
  audioOutputActive: boolean;
  nativeDuplexActive: boolean;
  webMidiActive: boolean;
  ports: LiveMidiPortSummary[];
  lastEvent: string;
  lastError: string;
  pcmBlocksReceived: number;
  workletUnderruns: number;
  workletOverruns: number;
  workletSeqGaps: number;
  bufferedFrames: number;
  targetFrames: number;
  sampleRate: number;
  blockSize: number;
  baseLatencyMs: number | null;
  outputLatencyMs: number | null;
  queueLatencyMs: number;
}

const H = { 'x-jmc-studio': '1' };
const JMCI_MAGIC = 0x49434d4a; // "JMCI" LE

interface AudioContextWithSink extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

class MidiLiveService {
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private audioCtx: AudioContextWithSink | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private workletLoading: Promise<void> | null = null;
  private midiAccess: MIDIAccess | null = null;
  private listeners = new Set<(s: LiveServiceSnapshot) => void>();
  private started = false;
  private preferredSinkId = '';
  private activeMonitorKeys = new Map<number, string>(); // confirmed topology
  private activeMonitorControls = new Map<number, string>(); // confirmed control values
  private pendingMonitorTracks = new Map<number, { track: TrackState; armed: boolean }>();
  private monitorSyncInFlight = new Map<number, Promise<boolean>>();

  private nativeDuplexMuted = false;
  private audioSessionKey = '';
  private nativeFormat: { sampleRate: number; blockSize: number } | null = null;

  private state: LiveServiceSnapshot = {
    wsConnected: false,
    audioOutputActive: false,
    nativeDuplexActive: false,
    webMidiActive: false,
    ports: [],
    lastEvent: '',
    lastError: '',
    pcmBlocksReceived: 0,
    workletUnderruns: 0,
    workletOverruns: 0,
    workletSeqGaps: 0,
    bufferedFrames: 0,
    targetFrames: 256,
    sampleRate: 48000,
    blockSize: 128,
    baseLatencyMs: null,
    outputLatencyMs: null,
    queueLatencyMs: 0,
  };

  public getSnapshot(): LiveServiceSnapshot {
    return { ...this.state };
  }

  public subscribe(fn: (s: LiveServiceSnapshot) => void): () => void {
    this.listeners.add(fn);
    fn(this.getSnapshot());
    return () => this.listeners.delete(fn);
  }

  private emit() {
    const snap = this.getSnapshot();
    for (const fn of this.listeners) fn(snap);
  }

  public setAudioSession(key: string, nativeFormat: { sampleRate: number; blockSize: number } | null, nativeOutput: boolean) {
    if (key !== this.audioSessionKey) {
      this.audioSessionKey = key;
      this.activeMonitorKeys.clear(); // a new owner/session must rehydrate effect chains
      this.activeMonitorControls.clear();
    }
    this.nativeFormat = nativeFormat;
    this.setNativeDuplexMuted(nativeOutput);
  }

  public setNativeDuplexMuted(muted: boolean) {
    const next = Boolean(muted);
    const changed = this.nativeDuplexMuted !== next;
    this.nativeDuplexMuted = next;
    this.state.nativeDuplexActive = next;
    if (changed) {
      this.workletNode?.port.postMessage({ type: 'mute', muted: this.nativeDuplexMuted });
      this.emit();
    }
  }

  public async setSelectedTrack(trackId: number | null): Promise<void> {
    try {
      await fetch('/api/live/select-track', {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackId }),
      });
    } catch { /* non-fatal */ }
  }

  private updateAudioContextLatencies() {
    if (!this.audioCtx) return;
    const base = Number.isFinite(this.audioCtx.baseLatency) ? Math.round(this.audioCtx.baseLatency * 10000) / 10 : null;
    const rawOut = (this.audioCtx as AudioContext & { outputLatency?: number }).outputLatency;
    const out = typeof rawOut === 'number' && Number.isFinite(rawOut) ? Math.round(rawOut * 10000) / 10 : null;
    this.state.baseLatencyMs = base;
    this.state.outputLatencyMs = out;
    this.state.sampleRate = this.audioCtx.sampleRate || this.state.sampleRate;
    this.state.queueLatencyMs = Math.round((this.state.bufferedFrames / Math.max(1, this.state.sampleRate)) * 10000) / 10;
  }

  public start() {
    if (this.started) return;
    this.started = true;
    this.connectWebSocket();
    void this.connectPhysicalMidi({ silent: true });
    if (typeof window !== 'undefined') {
      const unlock = () => {
        void this.ensureAudioOutput();
      };
      window.addEventListener('pointerdown', unlock, { passive: true });
      window.addEventListener('keydown', unlock, { passive: true });
    }
  }

  public async configureOutputProfile({
    sampleRate,
    blockSize,
    sinkId,
  }: {
    sampleRate?: number;
    blockSize?: number;
    sinkId?: string;
  }): Promise<void> {
    if (typeof sinkId === 'string') {
      this.preferredSinkId = sinkId;
      await this.applyOutputSink(sinkId);
    }
    if (Number.isFinite(Number(blockSize)) && [64, 128, 256, 512, 1024].includes(Number(blockSize))) {
      this.state.blockSize = Number(blockSize);
      // BUG-002: Eliminate artificial 512-frame / 3x queue bloat; keep watermark tight at 1x..2x block size
      this.state.targetFrames = this.state.blockSize <= 128
        ? Math.max(128, this.state.blockSize)
        : Math.min(1024, this.state.blockSize * 2);
      this.workletNode?.port.postMessage({ type: 'configure', targetFrames: this.state.targetFrames });
    }
    if (Number.isFinite(Number(sampleRate)) && [44100, 48000, 88200, 96000].includes(Number(sampleRate))) {
      this.state.sampleRate = Number(sampleRate);
    }
    try {
      const r = await fetch('/api/live/output', {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sampleRate: this.audioCtx?.sampleRate || this.state.sampleRate,
          blockSize: this.state.blockSize,
        }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => null);
        this.state.lastError = d?.message || `Error configurando salida RT (${r.status})`;
      }
    } catch (e) {
      this.state.lastError = e instanceof Error ? e.message : 'Error de red configurando salida RT.';
    }
    this.updateAudioContextLatencies();
    this.emit();
  }

  public async applyOutputSink(deviceId: string): Promise<boolean> {
    this.preferredSinkId = deviceId;
    if (!this.audioCtx || typeof this.audioCtx.setSinkId !== 'function') return !deviceId;
    try {
      await this.audioCtx.setSinkId(deviceId);
      return true;
    } catch (e) {
      this.state.lastError = e instanceof Error ? `Salida RT: ${e.message}` : 'No se pudo aplicar dispositivo de salida RT.';
      this.emit();
      return false;
    }
  }

  public async ensureAudioOutput(): Promise<boolean> {
    if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return false;
    try {
      if (!this.audioCtx) {
        this.audioCtx = new AudioContext({
          latencyHint: 'interactive',
          sampleRate: this.state.sampleRate || 48000,
        }) as AudioContextWithSink;
        if (this.preferredSinkId && typeof this.audioCtx.setSinkId === 'function') {
          await this.audioCtx.setSinkId(this.preferredSinkId).catch(() => {});
        }
      }
      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }
      this.updateAudioContextLatencies();
      if (!this.workletNode && this.audioCtx.audioWorklet) {
        if (!this.workletLoading) {
          this.workletLoading = this.audioCtx.audioWorklet
            .addModule(new URL('./live-vst-output-worklet.js', import.meta.url))
            .then(() => {
              if (!this.audioCtx) return;
              const node = new AudioWorkletNode(this.audioCtx, 'jmc-live-vst-output', {
                numberOfInputs: 0,
                numberOfOutputs: 1,
                outputChannelCount: [2],
              });
              node.connect(this.audioCtx.destination);
              node.port.postMessage({ type: 'configure', targetFrames: this.state.targetFrames });
              node.port.postMessage({ type: 'mute', muted: this.nativeDuplexMuted });
              node.port.onmessage = (ev) => {
                if (ev.data?.type === 'stats') {
                  this.state.workletUnderruns = Number(ev.data.underruns || 0);
                  this.state.workletOverruns = Number(ev.data.overruns || 0);
                  this.state.workletSeqGaps = Number(ev.data.seqGaps || 0);
                  this.state.bufferedFrames = Number(ev.data.bufferedFrames ?? ev.data.available ?? 0);
                  this.state.targetFrames = Number(ev.data.targetFrames || this.state.targetFrames);
                  this.updateAudioContextLatencies();
                  if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                    try {
                      this.ws.send(
                        JSON.stringify({
                          type: 'consumer_stats',
                          bufferedFrames: this.state.bufferedFrames,
                          targetFrames: this.state.targetFrames,
                          underruns: this.state.workletUnderruns,
                          overruns: this.state.workletOverruns,
                          seqGaps: this.state.workletSeqGaps,
                        })
                      );
                    } catch {
                      /* ignore ws send race */
                    }
                  }
                }
              };
              this.workletNode = node;
              this.state.audioOutputActive = true;
              this.emit();
            })
            .catch((e) => {
              this.workletLoading = null;
              this.state.lastError = e instanceof Error ? e.message : 'Error cargando AudioWorklet de salida.';
              this.emit();
            });
        }
        await this.workletLoading;
      }
      return Boolean(this.workletNode && this.audioCtx?.state === 'running');
    } catch (e) {
      this.state.lastError = e instanceof Error ? e.message : 'No se pudo inicializar salida AudioContext.';
      this.emit();
      return false;
    }
  }

  private connectWebSocket() {
    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    try {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}/ws/signal-live-audio`;
      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';

      ws.onopen = () => {
        this.state.wsConnected = true;
        this.state.lastError = '';
        this.emit();
        void this.ensureAudioOutput();
        void this.configureOutputProfile({
          sampleRate: this.audioCtx?.sampleRate || this.state.sampleRate,
          blockSize: this.state.blockSize,
        });
      };

      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          this.state.pcmBlocksReceived++;
          if (this.workletNode) {
            this.workletNode.port.postMessage(ev.data, [ev.data]);
          }
        } else if (typeof ev.data === 'string') {
          try {
            const msg = JSON.parse(ev.data);
            if (msg?.type === 'ready') {
              if (Number.isFinite(msg.sampleRate)) this.state.sampleRate = Number(msg.sampleRate);
              if (Number.isFinite(msg.blockSize)) this.state.blockSize = Number(msg.blockSize);
              this.emit();
            }
          } catch {
            /* ignore */
          }
        }
      };

      ws.onclose = () => {
        this.state.wsConnected = false;
        this.ws = null;
        this.emit();
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => this.connectWebSocket(), 1500);
      };

      ws.onerror = () => {
        this.state.wsConnected = false;
        this.emit();
      };

      this.ws = ws;
    } catch {
      this.state.wsConnected = false;
    }
  }

  public async connectPhysicalMidi({ silent = false } = {}): Promise<{ ok: boolean; message: string }> {
    if (typeof navigator === 'undefined' || typeof (navigator as Navigator & { requestMIDIAccess?: unknown }).requestMIDIAccess !== 'function') {
      const msg = 'WebMIDI no está disponible en este entorno.';
      if (!silent) {
        this.state.lastError = msg;
        this.emit();
      }
      return { ok: false, message: msg };
    }
    try {
      const access = await (navigator as Navigator & {
        requestMIDIAccess: (opts?: { sysex?: boolean }) => Promise<MIDIAccess>;
      }).requestMIDIAccess({ sysex: false });
      this.midiAccess = access;
      this.state.webMidiActive = true;
      this.state.lastError = '';

      const bindInputs = () => {
        const list: LiveMidiPortSummary[] = [];
        for (const input of access.inputs.values()) {
          const portId = input.id;
          const portName = input.name || `Controlador MIDI ${portId.slice(0, 6)}`;
          list.push({
            id: portId,
            name: portName,
            direction: 'input',
            physical: true,
            connected: input.state === 'connected',
            lastActivityAt: Date.now(),
          });
          void fetch('/api/live/midi/ports', {
            method: 'POST',
            headers: { ...H, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: portId,
              name: portName,
              direction: 'input',
              physical: true,
              connected: input.state === 'connected',
            }),
          }).catch(() => {});

          input.onmidimessage = (ev: MIDIMessageEvent) => {
            const d = ev.data;
            if (!d || d.length < 2) return;
            void this.ensureAudioOutput();
            const status = d[0] & 0xf0;
            const channel = d[0] & 0x0f;
            let payload: Record<string, unknown> | null = null;
            if (status === 0x90 && d[2] > 0) {
              payload = { type: 'noteOn', deviceId: portId, channel, pitch: d[1], velocity: d[2] };
              this.state.lastEvent = `${portName} · Ch ${channel + 1} · Nota ${d[1]} (vel ${d[2]})`;
            } else if (status === 0x80 || (status === 0x90 && d[2] === 0)) {
              payload = { type: 'noteOff', deviceId: portId, channel, pitch: d[1], velocity: 0 };
            } else if (status === 0xb0) {
              payload = { type: 'cc', deviceId: portId, channel, controller: d[1], value: d[2] };
              this.state.lastEvent = `${portName} · Ch ${channel + 1} · CC${d[1]}=${d[2]}`;
            } else if (status === 0xe0 && d.length >= 3) {
              const bend = ((d[2] << 7) | d[1]) - 8192;
              payload = { type: 'pitch_bend', deviceId: portId, channel, value: bend };
            } else if (status === 0xd0) {
              payload = { type: 'channel_pressure', deviceId: portId, channel, value: d[1] };
            }
            if (payload) {
              this.sendMidiEvent(payload);
              this.emit();
            }
          };
        }
        this.state.ports = list;
        this.emit();
      };

      bindInputs();
      access.onstatechange = () => bindInputs();
      const n = this.state.ports.length;
      return {
        ok: true,
        message: n > 0 ? `${n} controlador(es) MIDI conectado(s).` : 'WebMIDI activo; conecta un teclado o controlador USB/BLE.',
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'No se pudo acceder a los controladores MIDI.';
      if (!silent) {
        this.state.lastError = msg;
        this.emit();
      }
      return { ok: false, message: msg };
    }
  }

  public async triggerPanic(trackId: number | null = null): Promise<{ ok: boolean; clearedNotes: number }> {
    const r = await fetch('/api/live/midi/panic', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackId }),
    });
    const d = await r.json().catch(() => ({ ok: false, clearedNotes: 0 }));
    if (!r.ok) throw new Error(d?.message || 'Error enviando Panic MIDI.');
    return { ok: Boolean(d.ok), clearedNotes: Number(d.clearedNotes || 0) };
  }

  public sendMidiEvent(ev: Record<string, unknown>) {
    if (this.audioCtx?.state === 'suspended') void this.audioCtx.resume().catch(() => {});
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify(ev)); return; } catch { /* use the acknowledged HTTP route */ }
    }
    void fetch('/api/live/midi/event', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify(ev),
    }).then((res) => {
      if (!res.ok) throw new Error(`Evento MIDI rechazado (${res.status})`);
    }).catch((err) => {
      this.state.lastError = err instanceof Error ? err.message : String(err);
      this.emit();
    });
  }

  /**
   * S10: Stream a live stereo Float32 audio input block (microphone / UMC1820) over `/ws/signal-live-audio`
   * using the compact `JMCI` binary frame for real VST3 vocal monitoring.
   */
  public sendMonitorAudioBlock(trackId: number, left: Float32Array, right: Float32Array): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const frames = Math.min(left.length, right.length);
    if (frames <= 0 || frames > 8192) return false;
    const buf = new ArrayBuffer(12 + frames * 8);
    const dv = new DataView(buf);
    dv.setUint32(0, JMCI_MAGIC, true);
    dv.setUint32(4, trackId >>> 0, true);
    dv.setUint32(8, frames >>> 0, true);
    const f32 = new Float32Array(buf, 12, frames * 2);
    for (let i = 0; i < frames; i++) {
      f32[i * 2] = left[i];
      f32[i * 2 + 1] = right[i];
    }
    try {
      this.ws.send(buf);
      return true;
    } catch {
      return false;
    }
  }

  public async syncTrackToEngine(track: TrackState, isArmed?: boolean): Promise<boolean> {
    const vsti = track.mix.vstiInstrument ?? track.mix.vstInserts?.find((v) => v.isInstrument && v.enabled && !v.bypassed);
    const classIdx = vsti?.pluginUid?.includes('#') ? Number(vsti.pluginUid.split('#').pop()) || 0 : 0;
    const monMode = track.mix.monitorMode ?? (track.mix.inputMonitorEnabled ? 'on' : 'auto');
    const effSr = this.nativeFormat?.sampleRate || this.audioCtx?.sampleRate || this.state.sampleRate || 48000;
    const effBlock = this.nativeFormat?.blockSize || this.state.blockSize || 256;
    const bodyRoute: Record<string, unknown> = {
      trackId: track.id,
      deviceId: track.mix.midiInputDeviceId || 'all',
      channel: Number(track.mix.midiInputChannel ?? 0),
      outputChannel: Number(track.mix.midiOutputChannel ?? 0),
      drumMap: track.mix.midiDrumMap || 'none',
      outputBusMask: Number(track.mix.vstiOutputBusMask ?? 1),
      busId: track.mix.busId || 'master',
      vstiInstanceId: vsti?.instanceId || null,
      vstiPluginPath: vsti?.pluginPath || null,
      vstiClassIndex: classIdx,
      params: vsti?.parameters || undefined,
      stateBase64: vsti?.stateChunkBase64 || undefined,
      sampleRate: effSr,
      blockSize: effBlock,
      monitorMode: monMode,
    };
    if (typeof isArmed === 'boolean') bodyRoute.armed = isArmed;

    try {
      const r1 = await fetch('/api/live/midi/route', {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyRoute),
      });
      if (!r1.ok) {
        const d = await r1.json().catch(() => null);
        this.state.lastError = d?.message || `Error configurando VSTi en ${track.name} (${r1.status})`;
        this.emit();
        return false;
      }
      const bodyMix: Record<string, unknown> = {
        trackId: track.id,
        gain: faderToGain(track.mix.volume),
        pan: Math.max(-1, Math.min(1, Number(track.mix.pan) || 0)),
        muted: track.mix.muted,
        solo: track.mix.solo,
        monitorMode: monMode,
        busId: track.mix.busId || 'master',
        outputChannel: Number(track.mix.midiOutputChannel ?? 0),
        drumMap: track.mix.midiDrumMap || 'none',
        outputBusMask: Number(track.mix.vstiOutputBusMask ?? 1),
      };
      if (typeof isArmed === 'boolean') bodyMix.armed = isArmed;
      const r2 = await fetch('/api/live/mix', {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyMix),
      });
      if (!r2.ok) {
        const d = await r2.json().catch(() => null);
        this.state.lastError = d?.message || `Error sincronizando mezcla de ${track.name} (${r2.status})`;
        this.emit();
        return false;
      }
      return true;
    } catch (e) {
      this.state.lastError = e instanceof Error ? e.message : `Error sincronizando ruta MIDI de ${track.name}`;
      this.emit();
      return false;
    }
  }

  /**
   * U05: Cleanly delete a track's MIDI route and release its persistent VSTi worker.
   */
  public async deleteTrackRoute(trackId: number, strict = false): Promise<void> {
    this.pendingMonitorTracks.delete(trackId);
    await this.monitorSyncInFlight.get(trackId)?.catch(() => {});
    this.activeMonitorKeys.delete(trackId);
    this.activeMonitorControls.delete(trackId);
    for(const endpoint of ['/api/live/midi/route/delete','/api/live/monitor/stop']){
      try{
        const r=await fetch(endpoint,{method:'POST',headers:{...H,'Content-Type':'application/json'},body:JSON.stringify({trackId})});
        const ack=await r.json().catch(()=>null);
        if(!r.ok||!ack?.ok)throw Error(ack?.message||'No se pudo liberar ruta '+trackId);
      }catch(e){if(strict)throw e;}
    }
  }

  /**
   * U04: Create a direct digital MediaStream capture branch from the live VSTi AudioWorklet output
   * (zero Windows loopback, zero speaker recapture, excludes WebAudio metronome click!).
   */
  public async getInternalVstiCaptureStream(): Promise<MediaStream | null> {
    const ready = await this.ensureAudioOutput();
    if (!ready || !this.audioCtx || !this.workletNode) return null;
    try {
      const dest = this.audioCtx.createMediaStreamDestination();
      this.workletNode.connect(dest);
      return dest.stream;
    } catch {
      return null;
    }
  }

  /**
   * S10/U03/BUG-012: Synchronize an audio/vocal track's FULL ordered persistent VST3 FX insert chain
   * so physical ASIO (JMCI) or WebAudio mic input routes through ALL enabled inserts -> Master -> headphones.
   */
  // One in-flight chain reconciliation per track; collapse UI bursts to latest state.
  public syncAudioMonitorTrack(track: TrackState, isArmed: boolean): Promise<boolean> {
    const id = track.id;
    this.pendingMonitorTracks.set(id, { track, armed: isArmed });
    const current = this.monitorSyncInFlight.get(id);
    if (current) return current;
    const run = Promise.resolve().then(async () => {
      let ok = true;
      try {
        for (;;) {
          const next = this.pendingMonitorTracks.get(id);
          if (!next) return ok;
          this.pendingMonitorTracks.delete(id);
          ok = await this.syncAudioMonitorTrackNow(next.track, next.armed);
        }
      } finally {
        this.monitorSyncInFlight.delete(id);
      }
    });
    this.monitorSyncInFlight.set(id, run);
    return run;
  }

  private async syncAudioMonitorTrackNow(track: TrackState, isArmed: boolean): Promise<boolean> {
    const sessionKey = this.audioSessionKey;
    const monMode = track.mix.monitorMode ?? (track.mix.inputMonitorEnabled ? 'on' : 'off');
    const activeInserts = (track.mix.vstInserts ?? []).filter(
      (v) => !v.isInstrument && v.enabled && v.pluginPath
    );
    const hasAudibleFx = activeInserts.some((v) => !v.bypassed);
    const shouldMonitorViaHost =
      !track.isInstrumentTrack &&
      activeInserts.length > 0 &&
      (Boolean(this.nativeFormat) || (hasAudibleFx &&
      (monMode === 'on' || (monMode === 'auto' && isArmed))));

    const prevSig = this.activeMonitorKeys.get(track.id);
    if (!shouldMonitorViaHost) {
      if (prevSig) {
        const response = await fetch('/api/live/monitor/stop', {
          method: 'POST',
          headers: { ...H, 'Content-Type': 'application/json' },
          body: JSON.stringify({ trackId: track.id }),
        }).catch(() => null);
        if (!response?.ok || !(await response.json().catch(() => null))?.ok) return false;
        if (sessionKey === this.audioSessionKey) {
          this.activeMonitorKeys.delete(track.id);
          this.activeMonitorControls.delete(track.id);
        }
      }
      return true;
    }

    const effSr = this.nativeFormat?.sampleRate || this.audioCtx?.sampleRate || this.state.sampleRate || 48000;
    const effBlock = this.nativeFormat?.blockSize || this.state.blockSize || 256;
    const effPan = Math.max(-1, Math.min(1, Number(track.mix.pan) || 0));
    const insertsPayload = activeInserts.map((fx) => ({
      instanceId: fx.instanceId || null,
      pluginPath: fx.pluginPath!,
      classIndex: fx.pluginUid?.includes('#') ? Number(fx.pluginUid.split('#').pop()) || 0 : 0,
      params: fx.parameters || {},
      bypassed: Boolean(fx.bypassed),
      dryWet: Number.isFinite(Number(fx.dryWet)) ? Number(fx.dryWet) : 100,
    }));
    const sig =
      insertsPayload.map((it) => `${it.instanceId || ''}:${it.pluginPath}#${it.classIndex}`).join('|') +
      `@${effSr}/${effBlock}`;
    const mixControls = {monitorMode:monMode, armed:isArmed, gain:faderToGain(track.mix.volume),
      pan:effPan, muted:track.mix.muted, solo:track.mix.solo};
    const controlSig = JSON.stringify([mixControls, insertsPayload.map(it =>
      [it.instanceId, it.bypassed, it.dryWet, Object.entries(it.params).sort(([a],[b])=>a.localeCompare(b))])]);
    try {
      if (prevSig === sig && this.activeMonitorControls.get(track.id) === controlSig) return true;
      if (prevSig !== sig) {
        const first = insertsPayload[0];
        const r = await fetch('/api/live/monitor/start', {
          method: 'POST',
          headers: { ...H, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            trackId: track.id,
            instanceId: first.instanceId,
            pluginPath: first.pluginPath,
            classIndex: first.classIndex,
            inserts: insertsPayload,
            sampleRate: effSr,
            blockSize: effBlock,
            params: first.params,
            dryRecord: false,
            monitorMode: monMode,
            armed: isArmed,
            gain: faderToGain(track.mix.volume),
            pan: effPan,
            muted: track.mix.muted,
            solo: track.mix.solo,
          }),
        });
        const d = await r.json().catch(() => null);
        if (!r.ok || !d?.ok) {
          this.state.lastError = d?.message || `Error iniciando monitor VST3 en ${track.name} (${r.status})`;
          this.emit();
          return false;
        }
        if (sessionKey === this.audioSessionKey) this.activeMonitorKeys.set(track.id, sig);
      } else {
        // Update mix + per-insert params/bypass/dryWet live without restarting the stream chain
        for (const it of insertsPayload) {
          const r = await fetch('/api/live/monitor/params', {
            method: 'POST',
            headers: { ...H, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              trackId: track.id,
              instanceId: it.instanceId,
              params: it.params,
              bypassed: it.bypassed,
              dryWet: it.dryWet,
              monitorMode: monMode,
              armed: isArmed,
              gain: faderToGain(track.mix.volume),
              pan: effPan,
              muted: track.mix.muted,
              solo: track.mix.solo,
            }),
          });
          const ack = await r.json().catch(() => null);
          if (!r.ok || !ack?.ok) throw new Error(ack?.message || `Error actualizando VST3 en ${track.name}`);
        }
      }
      if (sessionKey === this.audioSessionKey) this.activeMonitorControls.set(track.id, controlSig);
      return true;
    } catch (e) {
      // A rejected chain must rehydrate instead of caching a successful-looking state.
      if (sessionKey === this.audioSessionKey) this.activeMonitorControls.delete(track.id);
      this.state.lastError = e instanceof Error ? e.message : `Error sincronizando monitor vocal en ${track.name}`;
      this.emit();
      return false;
    }
  }

  public async syncMasterToEngine(master: MasterSettings) {
    const buses = (master.buses ?? []).map(bus => ({
      id: bus.id,
      name: bus.name,
      targetBusId: bus.targetBusId,
      rack: nativeRackPayload(bus),
      gain: faderToGain(bus.volume),
      pan: Math.max(-1, Math.min(1, Number(bus.pan) || 0)),
      muted: Boolean(bus.muted),
      solo: Boolean(bus.solo),
    }));
    const response = await fetch('/api/live/master', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gain: faderToGain(master.volume),
        muted: master.volume <= 0,
        rack: nativeRackPayload(master),
        buses,
      }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.message || 'No se pudo sincronizar el Rack de mezcla.');
  }

  public syncTransportToEngine({ playing, tempo, sigNum, sigDen }: { playing: boolean; tempo: number; sigNum: number; sigDen: number }) {
    void fetch('/api/live/transport', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ playing, tempo, sigNum, sigDen }),
    }).catch(() => {});
  }

  public async startRealtimeMidiPlayback(
    tracks: TrackState[],
    startSec: number
  ): Promise<{ started: number; missingVstiTracks: string[]; failedTracks: string[] }> {
    await this.midiStopPending;
    await this.ensureAudioOutput();
    const playable: TrackState[] = [];
    const missingVstiTracks: string[] = [];
    const failedTracks: string[] = [];
    for (const t of tracks) {
      if (!t.midiClip?.notes?.length) continue;
      const hasVsti = Boolean(t.mix.vstiInstrument || t.mix.vstInserts?.some((v) => v.isInstrument && v.enabled && !v.bypassed));
      if (!hasVsti) {
        missingVstiTracks.push(t.name);
        continue;
      }
      playable.push(t);
    }
    if (playable.length === 0) return { started: 0, missingVstiTracks, failedTracks };

    // U01/BUG-010/011: Sync all multitrack VSTi routes CONCURRENTLY without clobbering armed state,
    // and explicitly track any route that failed to open/hydrate!
    const syncResults = await Promise.allSettled(playable.map((t) => this.syncTrackToEngine(t)));
    const readyTracks: TrackState[] = [];
    for (let i = 0; i < playable.length; i++) {
      const r = syncResults[i];
      if (r.status === 'fulfilled' && r.value) {
        readyTracks.push(playable[i]);
      } else {
        failedTracks.push(playable[i].name);
      }
    }
    if (readyTracks.length === 0) {
      return { started: 0, missingVstiTracks, failedTracks };
    }

    // U01: Atomically start all ready MIDI clips on the exact same sample cursor (zero HTTP stagger)
    try {
      const r = await fetch('/api/live/midi/playback/start-all', {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entries: readyTracks.map((t) => ({
            trackId: t.id,
            clip: t.midiClip,
            startSec: Math.max(0, startSec - (t.startSec ?? 0)),
          })),
        }),
      });
      if (r.ok) {
        const d = await r.json().catch(() => ({ started: [], skipped: [] }));
        if (Array.isArray(d.skipped) && d.skipped.length > 0) {
          for (const sk of d.skipped) {
            const tr = readyTracks.find((x) => String(x.id) === String(sk.trackId));
            failedTracks.push(tr ? `${tr.name} (${sk.reason})` : `Pista ${sk.trackId} (${sk.reason})`);
          }
        }
        return {
          started: Array.isArray(d.started) ? d.started.length : readyTracks.length,
          missingVstiTracks,
          failedTracks,
        };
      }
      const d = await r.json().catch(() => null);
      this.state.lastError = d?.message || 'Error iniciando reproducción MIDI multipista.';
      this.emit();
    } catch (e) {
      this.state.lastError = e instanceof Error ? e.message : 'Error iniciando reproducción MIDI multipista.';
      this.emit();
    }
    return { started: 0, missingVstiTracks, failedTracks };
  }

  private midiStopPending:Promise<void>|null=null;
  public stopRealtimeMidiPlayback():Promise<void> {
    if(this.midiStopPending)return this.midiStopPending;
    const stop=fetch('/api/live/midi/playback/stop', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).then(()=>{}).catch(()=>{});
    this.midiStopPending=stop;
    void stop.finally(()=>{if(this.midiStopPending===stop)this.midiStopPending=null;});
    return stop;
  }

  public triggerTestNote(pitch = 60, velocity = 100) {
    void this.ensureAudioOutput();
    this.sendMidiEvent({ type: 'noteOn', deviceId: 'virtual-test', channel: 0, pitch, velocity });
    setTimeout(() => {
      this.sendMidiEvent({ type: 'noteOff', deviceId: 'virtual-test', channel: 0, pitch, velocity: 0 });
    }, 320);
  }
}

export const midiLiveService = new MidiLiveService();
