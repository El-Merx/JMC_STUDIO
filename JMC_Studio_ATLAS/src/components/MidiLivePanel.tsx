/**
 * JMC MIDI LIVE — Multi-Device Physical MIDI Controller Manager (LIVE-04 / REV-01).
 * Subscribes to persistent global `midiLiveService` so physical MIDI keyboards remain
 * connected and audible even after closing HardwareModal or switching workspaces!
 */
import { useEffect, useState } from 'react';
import { midiLiveService, type LiveServiceSnapshot } from '../audio/midiLiveService';

export function MidiLivePanel() {
  const [snap, setSnap] = useState<LiveServiceSnapshot>(midiLiveService.getSnapshot());
  const [status, setStatus] = useState('');
  const [err, setErr] = useState('');

  useEffect(() => midiLiveService.subscribe(setSnap), []);

  async function connectPhysicalMidi() {
    setErr('');
    await midiLiveService.ensureAudioOutput();
    const res = await midiLiveService.connectPhysicalMidi({ silent: false });
    if (res.ok) setStatus(res.message);
    else setErr(res.message);
  }

  async function triggerPanic() {
    try {
      const d = await midiLiveService.triggerPanic();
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
            {snap.webMidiActive ? 'Reescanear MIDI físico' : 'Conectar teclados MIDI'}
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

      <div style={{ fontSize: '11px', color: snap.wsConnected && snap.audioOutputActive ? '#84CC16' : '#FBBF24' }}>
        Puente Audio Realtime: {snap.wsConnected ? 'WebSocket conectado' : 'Reconectando…'} ·{' '}
        {snap.audioOutputActive ? `AudioWorklet activo (${snap.pcmBlocksReceived} bloques)` : 'Haz clic para activar salida'}
      </div>

      {status && <p role="status" style={{ fontSize: '11px', color: '#38BDF8', margin: 0 }}>{status}</p>}
      {(err || snap.lastError) && <p role="alert" style={{ fontSize: '11px', color: '#F87171', margin: 0 }}>{err || snap.lastError}</p>}
      {snap.lastEvent && (
        <div style={{ fontSize: '11px', fontFamily: 'monospace', color: '#84CC16' }}>
          Actividad MIDI: {snap.lastEvent}
        </div>
      )}

      {snap.ports.length === 0 ? (
        <p style={{ fontSize: '11px', opacity: 0.75, margin: 0 }}>
          Ningún controlador MIDI conectado todavía. Conecta uno o más teclados USB (ej. M-Vave SMK25) y pulsa «Conectar teclados MIDI». El servicio permanece activo al cerrar esta ventana.
        </p>
      ) : (
        <div style={{ display: 'grid', gap: '3px' }}>
          {snap.ports.map((p) => (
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
