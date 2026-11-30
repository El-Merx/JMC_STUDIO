/**
 * JMC SIGNAL DSP & ROUTING — 20 Real Stereo DSP Processors + BS.1770 LUFS/TruePeak/Correlation Metering + Offline Render.
 */
import { useMemo, useState } from 'react';
import {
  SIGNAL_DSP_CATALOG,
  createDefaultDspSlot,
} from '../audio/signalDspRack';
import { renderMixOffline } from '../audio/offlineMixRenderer';
import type { SignalDspProcessorType, SignalDspSlot, ChannelMixSettings, TrackState } from '../types/studio';
import type { SignalMeterSnapshot } from '../audio/lufsCorrelationMeter';

interface SignalFxRackPanelProps {
  tracks: TrackState[];
  locked: boolean;
  onUpdateTrackMix: (trackId: number, patch: Partial<ChannelMixSettings>) => void;
}

const PROCESSOR_LIST = Object.values(SIGNAL_DSP_CATALOG);

export function SignalFxRackPanel({ tracks, locked, onUpdateTrackMix }: SignalFxRackPanelProps) {
  const [selectedTrackId, setSelectedTrackId] = useState<number>(() => tracks[0]?.id ?? 1);
  const [newType, setNewType] = useState<SignalDspProcessorType>('parametric_eq');
  const [meterSnap, setMeterSnap] = useState<SignalMeterSnapshot | null>(null);
  const [status, setStatus] = useState('');

  const track = useMemo(() => tracks.find((t) => t.id === selectedTrackId) ?? tracks[0], [tracks, selectedTrackId]);
  const slots: SignalDspSlot[] = track?.mix.dspChain ?? [];

  function saveSlots(next: SignalDspSlot[]) {
    if (!track) return;
    onUpdateTrackMix(track.id, { dspChain: next });
  }

  function addSlot() {
    if (!track) return;
    saveSlots([...slots, createDefaultDspSlot(newType)]);
    setStatus(`Añadido ${SIGNAL_DSP_CATALOG[newType].label} a ${track.name}.`);
  }

  function toggleSlot(id: string) {
    saveSlots(slots.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s)));
  }

  function removeSlot(id: string) {
    saveSlots(slots.filter((s) => s.id !== id));
  }

  function updateParam(id: string, key: string, value: number) {
    saveSlots(slots.map((s) => (s.id === id ? { ...s, params: { ...s.params, [key]: value } } : s)));
  }

  function updateDryWet(id: string, dryWet: number) {
    saveSlots(slots.map((s) => (s.id === id ? { ...s, dryWet } : s)));
  }

  function measureMixWithDsp() {
    const playable = tracks.filter((t) => t.audioBuffer && t.audioBuffer.length > 0);
    if (!playable.length) {
      setStatus('Graba o importa al menos una pista con audio para medir LUFS, True Peak y Correlación con DSP.');
      return;
    }
    const sr = playable[0].audioBuffer!.sampleRate;
    const totalFrames = Math.min(sr * 30, Math.max(...playable.map((t) => t.audioBuffer!.length)));
    const mix = renderMixOffline({
      sampleRate: sr,
      totalFrames,
      tracks: playable.map((t) => ({
        id: t.id,
        name: t.name,
        muted: t.mix.muted,
        solo: t.mix.solo,
        volume: t.mix.volume / 80,
        pan: t.mix.pan,
        outputBusId: t.mix.busId || 'master',
        auxSends: t.mix.auxSends ?? [],
        dspSlots: t.mix.dspChain ?? [],
        vstSlots: t.mix.vstInserts ?? [],
        left: t.audioBuffer!.getChannelData(0),
        right: t.audioBuffer!.numberOfChannels > 1 ? t.audioBuffer!.getChannelData(1) : t.audioBuffer!.getChannelData(0),
      })),
    });
    setMeterSnap(mix.meters);
    setStatus(
      `Mezcla offline evaluada en ${mix.elapsedMs.toFixed(0)} ms · PDC total: ${mix.routing.totalMasterLatency} muestras.`
    );
  }

  return (
    <section className="jmc-signal-dsp-panel" aria-label="SIGNAL DSP Rack y Medición BS.1770">
      <header style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', marginBottom: '10px' }}>
        <strong>SIGNAL DSP · 20 Procesadores + BS.1770 LUFS / True Peak / PDC</strong>
        <select
          aria-label="Pista SIGNAL DSP"
          value={track?.id ?? 1}
          onChange={(e) => setSelectedTrackId(Number(e.target.value))}
        >
          {tracks.map((t) => (
            <option key={t.id} value={t.id}>{t.name}</option>
          ))}
        </select>
        <select
          aria-label="Procesador DSP a insertar"
          value={newType}
          disabled={locked}
          onChange={(e) => setNewType(e.target.value as SignalDspProcessorType)}
        >
          {PROCESSOR_LIST.map((p) => (
            <option key={p.type} value={p.type}>
              [{p.category}] {p.label}
            </option>
          ))}
        </select>
        <button type="button" disabled={locked} onClick={addSlot}>Insertar DSP</button>
        <button type="button" disabled={locked} onClick={measureMixWithDsp}>Medir Mezcla (LUFS / True Peak / PDC)</button>
      </header>

      {status && <p role="status" style={{ fontSize: '12px', margin: '4px 0' }}>{status}</p>}

      {meterSnap && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', padding: '8px', marginBottom: '10px', border: '1px solid var(--jmc-border)', borderRadius: '6px', fontSize: '12px' }}>
          <span>LUFS Integrado: <strong>{meterSnap.lufsIntegrated.toFixed(1)} LUFS</strong></span>
          <span>Short-Term: <strong>{meterSnap.lufsShortTerm.toFixed(1)} LUFS</strong></span>
          <span>True Peak (4x): <strong>{meterSnap.truePeakDb.toFixed(2)} dBTP</strong></span>
          <span>Correlación: <strong>{meterSnap.correlation.toFixed(2)}</strong></span>
          <span>Clip: <strong>{meterSnap.clipping ? 'SÍ' : 'No'}</strong></span>
        </div>
      )}

      {slots.length === 0 ? (
        <p style={{ fontSize: '12px', opacity: 0.75 }}>
          Esta pista no tiene procesadores SIGNAL DSP insertados. Selecciona uno de los 20 procesadores y pulsa «Insertar DSP».
        </p>
      ) : (
        <div style={{ display: 'grid', gap: '8px' }}>
          {slots.map((slot) => {
            const meta = SIGNAL_DSP_CATALOG[slot.type];
            return (
              <article key={slot.id} style={{ padding: '8px 10px', border: '1px solid var(--jmc-border)', borderRadius: '8px', background: 'var(--jmc-panel)' }}>
                <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                  <strong>{meta.label} <small>({meta.category}{meta.latencySamples ? ` · PDC ${meta.latencySamples} smp` : ''})</small></strong>
                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                    <label style={{ fontSize: '11px' }}>
                      Mix {slot.dryWet}%
                      <input type="range" min={0} max={100} value={slot.dryWet} disabled={locked} onChange={(e) => updateDryWet(slot.id, Number(e.target.value))} />
                    </label>
                    <button type="button" disabled={locked} aria-pressed={slot.enabled} onClick={() => toggleSlot(slot.id)}>
                      {slot.enabled ? 'ON' : 'Bypass'}
                    </button>
                    <button type="button" disabled={locked} onClick={() => removeSlot(slot.id)}>Quitar</button>
                  </div>
                </header>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: '6px' }}>
                  {meta.params.map((pm) => {
                    const val = typeof slot.params[pm.key] === 'number' ? (slot.params[pm.key] as number) : pm.defaultValue;
                    return (
                      <label key={pm.key} style={{ display: 'flex', flexDirection: 'column', fontSize: '11px' }}>
                        <span>{pm.label}: <strong>{val}{pm.unit ? ` ${pm.unit}` : ''}</strong></span>
                        <input
                          type="range"
                          min={pm.min}
                          max={pm.max}
                          step={pm.step}
                          value={val}
                          disabled={locked}
                          onChange={(e) => updateParam(slot.id, pm.key, Number(e.target.value))}
                        />
                      </label>
                    );
                  })}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
