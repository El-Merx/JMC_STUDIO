/**
 * JMC SIGNAL LIVE — Persistent Global Realtime Audio & Physical MIDI Service (REV-01 / RT-01..RT-03).
 *
 * Mounted once at App root — NEVER unmounts when closing HardwareModal or switching workspaces.
 *  1. Connects physical MIDI controllers via WebMIDI ({ sysex: false }) + hotplug onstatechange.
 *  2. Maintains persistent local binary WebSocket `/ws/signal-live-audio` streaming Float32 PCM
 *     from C++17 VSTi/VST3 workers directly into `live-vst-output-worklet.js` -> AudioContext.destination.
 *  3. Delivers low-latency MIDI events over the same WebSocket so playing a keyboard with transport
 *     STOPPED produces immediate, real, audible VSTi sound!
 */
import type { MasterSettings, TrackState } from '../types/studio';
import { faderToGain } from '../utils/audioMath';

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
}

const H = { 'x-jmc-studio': '1' };

class MidiLiveService {
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private audioCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private workletLoading: Promise<void> | null = null;
  private midiAccess: MIDIAccess | null = null;
  private listeners = new Set<(s: LiveServiceSnapshot) => void>();
  private started = false;

  private state: LiveServiceSnapshot = {
    wsConnected: false,
    audioOutputActive: false,
    webMidiActive: false,
    ports: [],
    lastEvent: '',
    lastError: '',
    pcmBlocksReceived: 0,
    workletUnderruns: 0,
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

  public start() {
    if (this.started) return;
    this.started = true;
    this.connectWebSocket();
    void this.connectPhysicalMidi({ silent: true });
    // Resume WebAudio output automatically on first user gesture so live VSTi monitoring works immediately
    if (typeof window !== 'undefined') {
      const unlock = () => {
        void this.ensureAudioOutput();
      };
      window.addEventListener('pointerdown', unlock, { passive: true });
      window.addEventListener('keydown', unlock, { passive: true });
    }
  }

  public async ensureAudioOutput(): Promise<boolean> {
    if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return false;
    try {
      if (!this.audioCtx) {
        this.audioCtx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
      }
      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }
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
              node.port.onmessage = (ev) => {
                if (ev.data?.type === 'stats') {
                  this.state.workletUnderruns = Number(ev.data.underruns || 0);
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
      return Boolean(this.workletNode);
    } catch (e) {
      this.state.lastError = e instanceof Error ? e.message : 'No se pudo iniciar la salida de audio realtime.';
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
      this.ws = ws;

      ws.onopen = () => {
        this.state.wsConnected = true;
        this.state.lastError = '';
        this.emit();
      };

      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer && ev.data.byteLength > 0) {
          this.state.pcmBlocksReceived++;
          if (this.workletNode) {
            this.workletNode.port.postMessage(ev.data, [ev.data]);
          }
        }
      };

      ws.onclose = () => {
        this.state.wsConnected = false;
        this.ws = null;
        this.emit();
        if (this.started && !this.reconnectTimer) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connectWebSocket();
          }, 2000);
        }
      };

      ws.onerror = () => {
        // onclose will handle reconnect cleanly
      };
    } catch { /* ignore in non-browser tests */ }
  }

  public sendMidiEvent(payload: Record<string, unknown>) {
    // Ensure output AudioContext is running when user plays a key
    if (this.audioCtx?.state === 'suspended') void this.audioCtx.resume().catch(() => {});
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
      return;
    }
    void fetch('/api/live/midi/event', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {});
  }

  public async connectPhysicalMidi({ silent = false } = {}): Promise<{ ok: boolean; count: number; message: string }> {
    if (typeof navigator === 'undefined' || !('requestMIDIAccess' in navigator)) {
      const msg = 'WebMIDI no está disponible en este entorno.';
      if (!silent) {
        this.state.lastError = msg;
        this.emit();
      }
      return { ok: false, count: 0, message: msg };
    }
    try {
      const access = await (
        navigator as unknown as { requestMIDIAccess: (o: { sysex: boolean }) => Promise<MIDIAccess> }
      ).requestMIDIAccess({ sysex: false });
      this.midiAccess = access;

      const bindInputs = async () => {
        const registered: LiveMidiPortSummary[] = [];
        for (const input of access.inputs.values()) {
          const id = input.id || input.name || 'midi-in';
          const name = input.name || 'Controlador MIDI USB';
          registered.push({
            id,
            name,
            direction: 'input',
            physical: true,
            connected: input.state === 'connected',
            lastActivityAt: 0,
          });
          await fetch('/api/live/midi/ports', {
            method: 'POST',
            headers: { ...H, 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, name, direction: 'input', physical: true, connected: input.state === 'connected' }),
          }).catch(() => {});

          // Single handler per port (never duplicates on hotplug!)
          input.onmidimessage = (ev: MIDIMessageEvent) => {
            const data = ev.data;
            if (!data || data.length < 2) return;
            const cmd = data[0] & 0xf0;
            const channel = data[0] & 0x0f;
            let payload: Record<string, unknown> | null = null;
            if (cmd === 0x90 && data[2] > 0) {
              payload = { deviceId: id, type: 'noteOn', pitch: data[1], velocity: data[2], channel };
              this.state.lastEvent = `${name}: NoteOn #${data[1]} vel=${data[2]} ch=${channel + 1}`;
            } else if (cmd === 0x80 || (cmd === 0x90 && data[2] === 0)) {
              payload = { deviceId: id, type: 'noteOff', pitch: data[1], velocity: 0, channel };
              this.state.lastEvent = `${name}: NoteOff #${data[1]} ch=${channel + 1}`;
            } else if (cmd === 0xb0) {
              payload = { deviceId: id, type: 'cc', controller: data[1], value: data[2], channel };
              this.state.lastEvent = `${name}: CC${data[1]}=${data[2]} ch=${channel + 1}`;
            } else if (cmd === 0xe0) {
              const bend = ((data[2] << 7) | data[1]) - 8192;
              payload = { deviceId: id, type: 'pitch_bend', value: bend, channel };
              this.state.lastEvent = `${name}: PitchBend ${bend}`;
            }
            if (payload) {
              this.sendMidiEvent(payload);
              this.emit();
            }
          };
        }
        this.state.ports = registered;
        this.state.webMidiActive = true;
        this.state.lastError = '';
        this.emit();
        return registered.length;
      };

      const count = await bindInputs();
      access.onstatechange = () => {
        void bindInputs();
      };
      return { ok: true, count, message: `${count} controlador(es) MIDI físico(s) conectado(s) sin SysEx.` };
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'No se pudo abrir acceso MIDI físico.';
      if (!silent) {
        this.state.lastError = msg;
        this.emit();
      }
      return { ok: false, count: 0, message: msg };
    }
  }

  public async syncTrackToEngine(track: TrackState, isArmed: boolean) {
    const vsti = track.mix.vstiInstrument;
    if (!track.isInstrumentTrack && !track.midiClip && !vsti) return;
    await this.ensureAudioOutput();
    const classIndexMatch = vsti?.pluginUid?.match(/#(\d+)$/);
    const vstiClassIndex = classIndexMatch ? Number(classIndexMatch[1]) : 0;
    await fetch('/api/live/midi/route', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trackId: track.id,
        deviceId: track.mix.midiInputDeviceId ?? 'all',
        channel: track.mix.midiInputChannel ?? 0,
        vstiPluginPath: vsti?.pluginPath ?? null,
        vstiClassIndex,
        armed: isArmed || track.mix.monitorMode === 'on',
        monitorMode: track.mix.monitorMode ?? 'auto',
      }),
    }).catch(() => {});
    await fetch('/api/live/mix', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trackId: track.id,
        gain: faderToGain(track.mix.volume),
        pan: track.mix.pan,
        muted: track.mix.muted,
        solo: track.mix.solo,
        monitorMode: track.mix.monitorMode ?? 'auto',
        armed: isArmed || track.mix.monitorMode === 'on',
      }),
    }).catch(() => {});
  }

  public syncMasterToEngine(master: MasterSettings) {
    void fetch('/api/live/master', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ gain: faderToGain(master.volume), muted: false }),
    }).catch(() => {});
  }

  public async startRealtimeMidiPlayback(tracks: TrackState[], startSec: number) {
    const midiTracks = tracks.filter((t) => (t.midiClip?.notes?.length ?? 0) > 0 && t.mix.vstiInstrument);
    if (midiTracks.length === 0) return;
    await this.ensureAudioOutput();
    for (const tr of midiTracks) {
      await fetch('/api/live/midi/playback/set', {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackId: tr.id, clip: tr.midiClip, startSec, playing: true }),
      }).catch(() => {});
    }
  }

  public stopRealtimeMidiPlayback() {
    void fetch('/api/live/midi/playback/stop', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).catch(() => {});
    this.workletNode?.port.postMessage({ type: 'clear' });
  }

  public async triggerPanic() {
    const r = await fetch('/api/live/midi/panic', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    this.workletNode?.port.postMessage({ type: 'clear' });
    return r.json();
  }
}

export const midiLiveService = new MidiLiveService();
