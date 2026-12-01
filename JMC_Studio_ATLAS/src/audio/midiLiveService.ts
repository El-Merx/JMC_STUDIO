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
import type { MasterSettings, TrackState } from '../types/studio';
import { faderToGain } from '../utils/audioMath';
import { setNativeWorkspace, type NativeMonitorProfile, type NativeWorkspaceStatus } from '../utils/signalCoreClient';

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
  private workspaceRoutes = new Map<number, 'midi' | 'monitor'>();
  private workspaceGeneration = -1;
  private workspaceRevision = 0;
  private nativeSwitching=false;
  private nativeProfile:NativeWorkspaceStatus['profile']=null;
  private compatProfile:{sampleRate:number;blockSize:number}|null=null;
  private nativeMonitorChannel=0;
  private nativeLocked=false;
  private workspaceSync: Promise<void> = Promise.resolve();
  private activeMonitorKeys = new Map<number, string>(); // trackId -> signature

  private state: LiveServiceSnapshot = {
    wsConnected: false,
    audioOutputActive: false,
    webMidiActive: false,
    ports: [],
    lastEvent: '',
    lastError: '',
    pcmBlocksReceived: 0,
    workletUnderruns: 0,
    workletOverruns: 0,
    workletSeqGaps: 0,
    bufferedFrames: 0,
    targetFrames: 512,
    sampleRate: 48000,
    blockSize: 256,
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
    if(this.nativeLocked)return;
    if (typeof sinkId === 'string') {
      this.preferredSinkId = sinkId;
      await this.applyOutputSink(sinkId);
    }
    if (Number.isFinite(Number(blockSize)) && [64, 128, 256, 512, 1024].includes(Number(blockSize))) {
      this.state.blockSize = Number(blockSize);
      this.state.targetFrames = Math.max(512, Math.min(3072, this.state.blockSize * 3));
      this.workletNode?.port.postMessage({ type: 'configure', targetFrames: this.state.targetFrames });
    }
    if (Number.isFinite(Number(sampleRate)) && [44100, 48000, 96000].includes(Number(sampleRate))) {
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
    if(this.nativeLocked)return false;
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
    if(this.nativeLocked)return Boolean(this.nativeProfile);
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
      if(this.nativeLocked)return Boolean(this.nativeProfile);
      this.updateAudioContextLatencies();
      if (!this.workletNode && this.audioCtx.audioWorklet) {
        if (!this.workletLoading) {
          this.workletLoading = this.audioCtx.audioWorklet
            .addModule(new URL('./live-vst-output-worklet.js', import.meta.url))
            .then(() => {
              if (!this.audioCtx || this.nativeLocked) return;
              const node = new AudioWorkletNode(this.audioCtx, 'jmc-live-vst-output', {
                numberOfInputs: 0,
                numberOfOutputs: 1,
                outputChannelCount: [2],
              });
              node.connect(this.audioCtx.destination);
              node.port.postMessage({ type: 'configure', targetFrames: this.state.targetFrames });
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
          if(this.nativeLocked)return;
          this.state.pcmBlocksReceived++;
          if (this.workletNode) {
            this.workletNode.port.postMessage(ev.data, [ev.data]);
          }
        } else if (typeof ev.data === 'string') {
          try {
            const msg = JSON.parse(ev.data);
            if (msg?.type === 'ready' && !this.nativeLocked) {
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
    if(this.nativeSwitching)return;
    if (!this.nativeLocked && this.audioCtx?.state === 'suspended') void this.audioCtx.resume().catch(() => {});
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(ev));
      return;
    }
    void fetch('/api/live/midi/event', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify(ev),
    }).catch(() => {});
  }

  /**
   * S10: Stream a live stereo Float32 audio input block (microphone / UMC1820) over `/ws/signal-live-audio`
   * using the compact `JMCI` binary frame for real VST3 vocal monitoring.
   */
  public sendMonitorAudioBlock(trackId: number, left: Float32Array, right: Float32Array): boolean {
    if(this.nativeLocked)return false;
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

  public async syncTrackToEngine(track: TrackState, isArmed: boolean): Promise<boolean> {
    const candidate = track.mix.vstiInstrument ?? track.mix.vstInserts?.find(v => v.isInstrument && v.enabled && !v.bypassed);
    const vsti = candidate?.enabled && !candidate.bypassed ? candidate : undefined;
    const classIdx = vsti?.pluginUid?.includes('#') ? Number(vsti.pluginUid.split('#').pop()) || 0 : 0;
    const monMode = track.mix.monitorMode ?? (track.mix.inputMonitorEnabled ? 'on' : 'auto');
    const effSr = this.audioCtx?.sampleRate || this.state.sampleRate || 48000;
    const effBlock = this.state.blockSize || 256;
    try {
      const r1 = await fetch('/api/live/midi/route', {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trackId: track.id,
          deviceId: track.mix.midiInputDeviceId || 'all',
          channel: Number(track.mix.midiInputChannel ?? 0),
          outputChannel: Number(track.mix.midiOutputChannel ?? 0),
          drumMap: track.mix.midiDrumMap || 'none',
          outputBusMask: Number(track.mix.vstiOutputBusMask ?? 1),
          busId: track.mix.busId || 'master',
          vstiPluginPath: vsti?.pluginPath || null,
          vstiClassIndex: classIdx,
          instanceId: vsti?.instanceId ?? null,
          params: vsti?.parameters || {},
          ...(vsti?.stateChunkBase64 ? { stateBase64: vsti.stateChunkBase64 } : {}),
          sampleRate: effSr,
          blockSize: effBlock,
          armed: isArmed,
          monitorMode: monMode,
        }),
      });
      if (!r1.ok) {
        const d = await r1.json().catch(() => null);
        this.state.lastError = d?.message || `Error configurando VSTi en ${track.name} (${r1.status})`;
        this.emit();
        return false;
      }
      const configured = await r1.json();
      if (!configured.ok || (vsti && !configured.hasVstiStream)) {
        this.state.lastError = configured.message || `VSTi no activo en ${track.name}`; this.emit(); return false;
      }
      const r2 = await fetch('/api/live/mix', {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trackId: track.id,
          gain: faderToGain(track.mix.volume),
          pan: Math.max(-1, Math.min(1, Number(track.mix.pan) || 0)),
          muted: track.mix.muted,
          solo: track.mix.solo,
          monitorMode: monMode,
          armed: isArmed,
          busId: track.mix.busId || 'master',
          outputChannel: Number(track.mix.midiOutputChannel ?? 0),
          drumMap: track.mix.midiDrumMap || 'none',
          outputBusMask: Number(track.mix.vstiOutputBusMask ?? 1),
        }),
      });
      if (!r2.ok) {
        const d = await r2.json().catch(() => null);
        this.state.lastError = d?.message || `Error sincronizando mezcla de ${track.name} (${r2.status})`;
        this.emit();
        return false;
      }
      const mixed = await r2.json();
      if (!mixed.ok) { this.state.lastError = mixed.message || `Mezcla no sincronizada en ${track.name}`; this.emit(); return false; }
      return true;
    } catch (e) {
      this.state.lastError = e instanceof Error ? e.message : `Error sincronizando ruta MIDI de ${track.name}`;
      this.emit();
      return false;
    }
  }

  /** Serialize project route changes, including IDs reused by a different project. */
  public reconcileWorkspaceTracks(tracks: TrackState[], cameraArm: number, midiArm: number | null, generation: number): Promise<void> {
    if(this.nativeSwitching||(this.nativeLocked&&!this.nativeProfile))return this.workspaceSync;
    const revision = ++this.workspaceRevision;
    const next = new Map(tracks.map(t=>[t.id, (t.isInstrumentTrack || t.midiClip || t.mix.vstiInstrument ? 'midi' : 'monitor') as 'midi' | 'monitor']));
    this.workspaceSync = this.workspaceSync.catch(()=>{}).then(async()=>{
      if (revision !== this.workspaceRevision) return;
      const changedProject = this.workspaceGeneration !== generation;
      for (const [id,kind] of this.workspaceRoutes) {
        if (changedProject || next.get(id) !== kind) {
          await this.removeWorkspaceRoute(id);
          this.workspaceRoutes.delete(id);
        }
      }
      this.workspaceGeneration = generation;
      if (revision !== this.workspaceRevision) return;
      for(const [id,kind] of next) this.workspaceRoutes.set(id,kind);
      await Promise.all(tracks.map(t=>next.get(t.id)==='midi'
        ? this.syncTrackToEngine(t,t.id===(t.id>=8?midiArm:cameraArm))
        : this.syncAudioMonitorTrack(t,t.id===cameraArm)));
    }).catch(e=>{
      this.state.lastError=e instanceof Error?e.message:'No se pudo reconciliar las rutas de sesión.';
      this.emit();
    });
    return this.workspaceSync;
  }

  // Serialize backend transition against route sync, and do not resume compatibility on ambiguous failure.
  public async openNativeMonitoring(profile:NativeMonitorProfile,channel:number):Promise<NativeWorkspaceStatus>{
    if(this.nativeSwitching||this.nativeLocked)throw new Error('Cierra primero la sesión de monitoreo actual.');
    if(!Number.isInteger(channel)||channel<0)throw new Error('Entrada física inválida.');
    this.compatProfile={sampleRate:this.state.sampleRate,blockSize:this.state.blockSize};
    this.nativeSwitching=true;this.nativeLocked=true;this.workspaceRevision++;
    try{
      await this.workspaceSync;
      await this.workletLoading;
      this.workletNode?.disconnect();this.workletNode=null;this.workletLoading=null;
      if(this.audioCtx){await this.audioCtx.close();this.audioCtx=null;}
      this.state.audioOutputActive=false;
      for(const id of this.workspaceRoutes.keys())await this.removeWorkspaceRoute(id);
      this.workspaceRoutes.clear();this.activeMonitorKeys.clear();this.workspaceGeneration=-1;
      const result=await setNativeWorkspace('start',profile);
      if(result.state!=='active'||!result.profile)throw new Error('El motor no confirmó el dispositivo.');
      if(channel<0||channel>=result.profile.inputChannels)throw new Error('La entrada física solicitada no existe.');
      this.nativeProfile=result.profile;this.nativeMonitorChannel=channel;
      this.state.lastError='';
      this.state.sampleRate=result.profile.sampleRate;this.state.blockSize=result.profile.blockFrames;
      this.state.audioOutputActive=true;
      this.state.baseLatencyMs=null;this.state.outputLatencyMs=null;this.state.queueLatencyMs=0;
      this.emit();return result;
    }finally{this.nativeSwitching=false;}
  }

  public async closeNativeMonitoring():Promise<void>{
    if(this.nativeSwitching)throw new Error('Hay un cambio de motor en curso.');
    this.nativeSwitching=true;this.workspaceRevision++;
    try{
      await this.workspaceSync;
      const result=await setNativeWorkspace('stop');
      if(result.state!=='closed')throw new Error('El motor no confirmó el cierre.');
      this.nativeProfile=null;
      for(const id of this.workspaceRoutes.keys())await this.removeWorkspaceRoute(id);
      this.workspaceRoutes.clear();this.activeMonitorKeys.clear();this.workspaceGeneration=-1;
      if(this.compatProfile){this.state.sampleRate=this.compatProfile.sampleRate;this.state.blockSize=this.compatProfile.blockSize;this.compatProfile=null;}
      this.nativeLocked=false;this.state.audioOutputActive=false;this.state.lastError='';this.emit();
      // Native release deliberately leaves the compatibility clock stopped. Reopen it
      // explicitly only after the driver has confirmed shutdown and native routes are gone.
      await this.configureOutputProfile({sampleRate:this.state.sampleRate,blockSize:this.state.blockSize});
    }finally{this.nativeSwitching=false;}
  }

  public markNativeMonitoringLost(message:string):void{
    if(!this.nativeLocked||this.nativeSwitching)return;
    this.nativeProfile=null;this.workspaceRevision++;
    this.state.audioOutputActive=false;this.state.lastError=message;this.emit();
  }

  private async removeWorkspaceRoute(trackId:number): Promise<void> {
    for(const endpoint of ['/api/live/midi/route/delete','/api/live/monitor/stop']) {
      const res=await fetch(endpoint,{method:'POST',headers:{...H,'Content-Type':'application/json'},body:JSON.stringify({trackId})});
      const data=await res.json();
      if(!res.ok || !data.ok) throw new Error(data.message || 'No se pudo liberar la ruta '+trackId);
    }
    this.activeMonitorKeys.delete(trackId);
  }

  /**
   * U05: Cleanly delete a track's MIDI route and release its persistent VSTi worker.
   */
  public async deleteTrackRoute(trackId: number): Promise<void> {
    this.activeMonitorKeys.delete(trackId);
    await fetch('/api/live/midi/route/delete', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackId }),
    }).catch(() => {});
    await fetch('/api/live/monitor/stop', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackId }),
    }).catch(() => {});
  }

  /**
   * U08: Synchronize real Group Buses to the realtime VSTi engine (zero parallel Master double-summing).
   */
  public syncBusesToEngine(buses: MasterSettings['buses'] = []) {
    const payload = (buses ?? []).map((b) => ({
      id: b.id,
      name: b.name,
      gain: faderToGain(b.volume),
      pan: Math.max(-1, Math.min(1, Number(b.pan) || 0)),
      muted: Boolean(b.muted),
      solo: Boolean(b.solo),
    }));
    void fetch('/api/live/buses', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ buses: payload }),
    }).catch(() => {});
  }

  /**
   * U04: Create a direct digital MediaStream capture branch from the live VSTi AudioWorklet output
   * (zero Windows loopback, zero speaker recapture, excludes WebAudio metronome click!).
   */
  public async getInternalVstiCaptureStream(): Promise<MediaStream | null> {
    if(this.nativeLocked)return null;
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
   * S10/U03: Synchronize an audio/vocal track's persistent VST3 FX monitor session so microphone input
   * routes through real VST3 inserts -> Master -> headphones (even when transport is stopped!).
   */
  public async syncAudioMonitorTrack(track: TrackState, isArmed: boolean): Promise<boolean> {
    const monMode = track.mix.monitorMode ?? (track.mix.inputMonitorEnabled ? 'on' : 'off');
    const fx = track.mix.vstInserts?.find((v) => !v.isInstrument && v.enabled && !v.bypassed && v.pluginPath);
    const native = this.nativeProfile;
    const shouldMonitorViaHost =
      !track.isInstrumentTrack &&
      (native ? (!track.audioOnly && isArmed) : Boolean(fx)) &&
      (monMode === 'on' || (monMode === 'auto' && isArmed));

    const prevSig = this.activeMonitorKeys.get(track.id);
    if(native&&shouldMonitorViaHost&&((track.mix.vstInserts?.filter(v=>!v.isInstrument&&v.enabled&&!v.bypassed&&v.pluginPath).length||0)>1||track.mix.dspChain?.some(v=>v.enabled))){
      if(prevSig){await this.removeWorkspaceRoute(track.id);}
      this.state.lastError='Monitoreo nativo: '+track.name+' tiene una cadena de efectos todavía no admitida en esta validación. Usa un solo VST3 o entrada sin insertos.';this.emit();return false;
    }
    if (!shouldMonitorViaHost) {
      if (prevSig) {
        this.activeMonitorKeys.delete(track.id);
        await fetch('/api/live/monitor/stop', {
          method: 'POST',
          headers: { ...H, 'Content-Type': 'application/json' },
          body: JSON.stringify({ trackId: track.id }),
        }).catch(() => {});
      }
      return true;
    }

    const classIdx = fx?.pluginUid?.includes('#') ? Number(fx.pluginUid.split('#').pop()) || 0 : 0;
    const effSr = this.audioCtx?.sampleRate || this.state.sampleRate || 48000;
    const effBlock = this.state.blockSize || 256;
    const effPan = Math.max(-1, Math.min(1, Number(track.mix.pan) || 0));
    // The explicit QA input selection wins; do not alter the saved project route.
    const input=native?{left:this.nativeMonitorChannel}:null;
    const sig = `${fx?.instanceId||'dry'}:${fx?.pluginPath||''}#${classIdx}@${effSr}/${effBlock}:${JSON.stringify(input)}`;
    try {
      if (prevSig !== sig) {
        const r = await fetch('/api/live/monitor/start', {
          method: 'POST',
          headers: { ...H, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            trackId: track.id,
            pluginPath: fx?.pluginPath,
            instanceId: fx?.instanceId,
            stateBase64: fx?.stateChunkBase64,
            nativeInput:input,
            busId:track.mix.busId||'master',
            classIndex: classIdx,
            sampleRate: effSr,
            blockSize: effBlock,
            params: fx?.parameters || {},
            dryRecord: false,
            monitorMode: monMode,
            armed: isArmed,
            gain: faderToGain(track.mix.volume),
            pan: effPan,
            muted: track.mix.muted,
            solo: track.mix.solo,
          }),
        });
        if (!r.ok) {
          const d = await r.json().catch(() => null);
          this.state.lastError = d?.message || `Error iniciando monitor VST3 en ${track.name} (${r.status})`;
          this.emit();
          return false;
        }
        this.activeMonitorKeys.set(track.id, sig);
      } else {
        await fetch('/api/live/monitor/params', {
          method: 'POST',
          headers: { ...H, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            trackId: track.id,
            params: fx?.parameters || {},
            bypassed: Boolean(fx?.bypassed),
            busId:track.mix.busId||'master',
            monitorMode: monMode,
            armed: isArmed,
            gain: faderToGain(track.mix.volume),
            pan: effPan,
            muted: track.mix.muted,
            solo: track.mix.solo,
          }),
        });
      }
      return true;
    } catch (e) {
      this.state.lastError = e instanceof Error ? e.message : `Error sincronizando monitor vocal en ${track.name}`;
      this.emit();
      return false;
    }
  }

  public syncMasterToEngine(master: MasterSettings) {
    void fetch('/api/live/master', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gain: faderToGain(master.volume),
        muted: false,
      }),
    }).catch(() => {});
    this.syncBusesToEngine(master.buses ?? []);
  }

  public syncTransportToEngine({ playing, tempo, sigNum, sigDen }: { playing: boolean; tempo: number; sigNum: number; sigDen: number }) {
    void fetch('/api/live/transport', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ playing, tempo, sigNum, sigDen }),
    }).catch(() => {});
  }

  public async startRealtimeMidiPlayback(tracks: TrackState[], startSec: number, armedMidiTrackId: number | null = null): Promise<{ started: number; missingVstiTracks: string[]; failedVstiTracks: string[] }> {
    await this.workspaceSync;
    await this.ensureAudioOutput();
    const playable: TrackState[] = [];
    const missingVstiTracks: string[] = [];
    const failedVstiTracks: string[] = [];
    for (const t of tracks) {
      if (!t.midiClip?.notes?.length) continue;
      const hasVsti = Boolean(t.mix.vstiInstrument || t.mix.vstInserts?.some((v) => v.isInstrument && v.enabled && !v.bypassed));
      if (!hasVsti) {
        missingVstiTracks.push(t.name);
        continue;
      }
      playable.push(t);
    }
    if (playable.length === 0) return { started: 0, missingVstiTracks, failedVstiTracks };

    // U01: Sync all multitrack VSTi routes CONCURRENTLY so heavy instruments initialize in parallel
    const sync = await Promise.allSettled(playable.map(t => this.syncTrackToEngine(t, t.id === armedMidiTrackId)));
    const ready = playable.filter((t, i) => {
      const result = sync[i];
      if (result.status === 'fulfilled' && result.value) return true;
      failedVstiTracks.push(t.name);
      return false;
    });
    if (!ready.length) return { started: 0, missingVstiTracks, failedVstiTracks };

    // U01: Atomically start all MIDI clips on the exact same sample cursor (zero HTTP stagger)
    try {
      const r = await fetch('/api/live/midi/playback/start-all', {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entries: ready.map((t) => ({
            trackId: t.id,
            clip: t.midiClip,
            startSec: Math.max(0, startSec - (t.startSec ?? 0)),
          })),
        }),
      });
      if (r.ok) {
        const d = await r.json().catch(() => ({ started: [] }));
        const startedIds = new Set<string>(Array.isArray(d.started) ? d.started.map(String) : []);
        for (const t of ready) if (!startedIds.has(String(t.id))) failedVstiTracks.push(t.name);
        return { started: ready.filter(t => startedIds.has(String(t.id))).length, missingVstiTracks, failedVstiTracks };
      }
      const d = await r.json().catch(() => null);
      this.state.lastError = d?.message || 'Error iniciando reproducción MIDI multipista.';
      this.emit();
    } catch (e) {
      this.state.lastError = e instanceof Error ? e.message : 'Error iniciando reproducción MIDI multipista.';
      this.emit();
    }
    failedVstiTracks.push(...ready.map(t => t.name));
    return { started: 0, missingVstiTracks, failedVstiTracks };
  }

  public stopRealtimeMidiPlayback() {
    void fetch('/api/live/midi/playback/stop', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).catch(() => {});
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
