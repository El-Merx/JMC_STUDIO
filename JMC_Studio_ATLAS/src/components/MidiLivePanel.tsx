/**
 * JMC MIDI LIVE — Multi-Device Physical MIDI Controller Manager & Live Activity Monitor (LIVE-04).
 * Connects physical USB/Bluetooth MIDI keyboards (e.g. M-Vave SMK25 + second controller simultaneously)
 * via WebMIDI (without SysEx permission) and WinMM into /api/live/midi/* without cross-bleed.
 */
import { useEffect, useState } from 'react';

interface MidiPortItem {
  id: string;
  name: string;
  direction: string;
  physical: boolean;
  connected: boolean;
  lastActivityAt: number;
}

const H = { 'x-jmc-studio': '1' };

export function MidiLivePanel() {
  const [ports, setPorts] = useState<MidiPortItem[]>([]);
  const [lastEvent, setLastEvent] = useState<string>('');
  const [webMidiActive, setWebMidiActive] = useState(false);
  const [status, setStatus] = useState('');
  const [err, setErr] = useState('');

  async function refreshPorts() {
    try {
      const r = await fetch('/api/live/midi/ports', { headers: H });
      if (r.ok) {
        const d = await r.json();
        setPorts(d.ports || []);
      }
    } catch { /* server may be starting */ }
  }

  useEffect(() => {
    void refreshPorts();
  }, []);

  async function connectPhysicalMidi() {
    setErr('');
    if (typeof navigator === 'undefined' || !('requestMIDIAccess' in navigator)) {
      setErr('WebMIDI no está disponible en este entorno; usa el motor nativo WinMM en Windows.');
      return;
    }
    try {
      // Explicitly request sysex: false (never require SysEx for normal notes/CC!)
      const access = await (navigator as unknown as { requestMIDIAccess: (o: { sysex: boolean }) => Promise<MIDIAccess> }).requestMIDIAccess({ sysex: false });
      const registered: MidiPortItem[] = [];
      for (const input of access.inputs.values()) {
        const id = input.id || input.name || 'midi-in';
        const name = input.name || 'Controlador MIDI USB';
        await fetch('/api/live/midi/ports', {
          method: 'POST',
          headers: { ...H, 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, name, direction: 'input', physical: true, connected: input.state === 'connected' }),
        });
        registered.push({ id, name, direction: 'input', physical: true, connected: true, lastActivityAt: 0 });
        input.onmidimessage = (ev: MIDIMessageEvent) => {
          const data = ev.data;
          if (!data || data.length < 2) return;
          const cmd = data[0] & 0xf0;
          const channel = data[0] & 0x0f;
          let payload: Record<string, unknown> | null = null;
          if (cmd === 0x90 && data[2] > 0) {
            payload = { deviceId: id, type: 'noteOn', pitch: data[1], velocity: data[2], channel };
            setLastEvent(`${name}: NoteOn #${data[1]} vel=${data[2]} ch=${channel + 1}`);
          } else if (cmd === 0x80 || (cmd === 0x90 && data[2] === 0)) {
            payload = { deviceId: id, type: 'noteOff', pitch: data[1], velocity: 0, channel };
            setLastEvent(`${name}: NoteOff #${data[1]} ch=${channel + 1}`);
          } else if (cmd === 0xb0) {
            payload = { deviceId: id, type: 'cc', controller: data[1], value: data[2], channel };
            setLastEvent(`${name}: CC${data[1]}=${data[2]} ch=${channel + 1}`);
          } else if (cmd === 0xe0) {
            const bend = ((data[2] << 7) | data[1]) - 8192;
            payload = { deviceId: id, type: 'pitch_bend', value: bend, channel };
            setLastEvent(`${name}: PitchBend ${bend}`);
          }
          if (payload) {
            void fetch('/api/live/midi/event', {
              method: 'POST',
              headers: { ...H, 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            }).catch(() => {});
          }
        };
      }
      setWebMidiActive(true);
      await refreshPorts();
      setStatus(`${registered.length} controlador(es) MIDI físico(s) conectados sin SysEx.`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'No se pudo abrir acceso MIDI físico.');
    }
  }

  async function triggerPanic() {
    try {
      const r = await fetch('/api/live/midi/panic', {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const d = await r.json();
      setStatus(`All Notes Off / Panic enviado (${d.clearedNotes ?? 0} notas liberadas).`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Error enviando Panic.');
    }
  }

  return (
    <div style={{ marginTop: '12px', padding: '10px', border: '1px solid rgba(167,139,250,0.3)', borderRadius: '8px', fontSize: '12px', display: 'grid', gap: '6px' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
        <strong>MIDI LIVE · Múltiples Controladores Físicos (USB / BLE)</strong>
        <div style={{ display: 'flex', gap: '6px' }}>
          <button
            type="button"
            onClick={() => void connectPhysicalMidi()}
            style={{ padding: '4px 10px', borderRadius: '5px', border: '1px solid rgba(167,139,250,0.5)', cursor: 'pointer' }}
          >
            {webMidiActive ? 'Reescanear MIDI físico' : 'Conectar teclados MIDI'}
          </button>
          <button
            type="button"
            onClick={() => void triggerPanic()}
            title="Detener todas las notas activas (All Notes Off + CC64=0)"
            style={{ padding: '4px 8px', borderRadius: '5px', border: '1px solid rgba(248,113,113,0.5)', color: '#FCA5A5', cursor: 'pointer' }}
          >
            Panic
          </button>
        </div>
      </div>

      {status && <p role="status" style={{ fontSize: '11px', color: '#38BDF8', margin: 0 }}>{status}</p>}
      {err && <p role="alert" style={{ fontSize: '11px', color: '#F87171', margin: 0 }}>{err}</p>}
      {lastEvent && (
        <div style={{ fontSize: '11px', fontFamily: 'monospace', color: '#84CC16' }}>
          Actividad MIDI: {lastEvent}
        </div>
      )}

      {ports.length === 0 ? (
        <p style={{ fontSize: '11px', opacity: 0.75, margin: 0 }}>
          Ningún controlador MIDI conectado todavía. Conecta uno o más teclados USB (ej. M-Vave SMK25) y pulsa «Conectar teclados MIDI».
        </p>
      ) : (
        <div style={{ display: 'grid', gap: '3px' }}>
          {ports.map((p) => (
            <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', padding: '3px 6px', borderRadius: '4px', background: 'rgba(255,255,255,0.04)' }}>
              <span>{p.connected ? '🟢' : '🔴'} <strong>{p.name}</strong> ({p.physical ? 'Físico' : 'QA'})</span>
              <span style={{ opacity: 0.75 }}>{p.direction.toUpperCase()}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
