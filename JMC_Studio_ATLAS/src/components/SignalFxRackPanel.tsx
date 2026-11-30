/**
 * JMC SIGNAL DSP & ROUTING — 20 Real Stereo DSP Processors + Buses/Groups/Aux/Sidechain + Master DSP + BS.1770 Metering.
 */
import { useMemo, useState } from 'react';
import { SIGNAL_DSP_CATALOG, createDefaultDspSlot } from '../audio/signalDspRack';
import { renderMixOffline } from '../audio/offlineMixRenderer';
import { buildRoutingPlan } from '../audio/signalRoutingGraph';
import type {
  AuxSendConfig,
  ChannelMixSettings,
  MasterSettings,
  MixBusConfig,
  SignalDspProcessorType,
  SignalDspSlot,
  TrackState,
} from '../types/studio';
import type { SignalMeterSnapshot } from '../audio/lufsCorrelationMeter';
import { faderToGain } from '../utils/audioMath';

interface SignalFxRackPanelProps {
  tracks: TrackState[];
  master?: MasterSettings;
  locked: boolean;
  onUpdateTrackMix: (trackId: number, patch: Partial<ChannelMixSettings>) => void;
  onUpdateMaster?: (patch: Partial<MasterSettings>) => void;
}

const PROCESSOR_LIST = Object.values(SIGNAL_DSP_CATALOG);

export function SignalFxRackPanel({
  tracks,
  master,
  locked,
  onUpdateTrackMix,
  onUpdateMaster,
}: SignalFxRackPanelProps) {
  const [targetScope, setTargetScope] = useState<string>(() => `track:${tracks[0]?.id ?? 1}`);
  const [newType, setNewType] = useState<SignalDspProcessorType>('parametric_eq');
  const [newBusName, setNewBusName] = useState('');
  const [newBusKind, setNewBusKind] = useState<'group' | 'aux_return'>('group');
  const [meterSnap, setMeterSnap] = useState<SignalMeterSnapshot | null>(null);
  const [status, setStatus] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);

  const buses = master?.buses ?? [];
  const selectedTrack = useMemo(
    () => (targetScope.startsWith('track:') ? tracks.find((t) => t.id === Number(targetScope.slice(6))) : undefined),
    [tracks, targetScope]
  );
  const selectedBus = useMemo(
    () => (targetScope.startsWith('bus:') ? buses.find((b) => b.id === targetScope.slice(4)) : undefined),
    [buses, targetScope]
  );

  const slots: SignalDspSlot[] =
    targetScope === 'master'
      ? master?.dspChain ?? []
      : selectedBus
      ? selectedBus.dspChain ?? []
      : selectedTrack?.mix.dspChain ?? [];

  function saveSlots(next: SignalDspSlot[]) {
    if (targetScope === 'master') {
      onUpdateMaster?.({ dspChain: next });
    } else if (selectedBus) {
      onUpdateMaster?.({
        buses: buses.map((b) => (b.id === selectedBus.id ? { ...b, dspChain: next } : b)),
      });
    } else if (selectedTrack) {
      onUpdateTrackMix(selectedTrack.id, { dspChain: next });
    }
  }

  function addSlot() {
    saveSlots([...slots, createDefaultDspSlot(newType)]);
    setStatus(`Añadido ${SIGNAL_DSP_CATALOG[newType].label} a ${targetScope}.`);
  }

  function toggleSlot(id: string) {
    saveSlots(slots.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s)));
  }

  function removeSlot(id: string) {
    saveSlots(slots.filter((s) => s.id !== id));
  }

  function moveSlot(idx: number, delta: -1 | 1) {
    const target = idx + delta;
    if (target < 0 || target >= slots.length) return;
    const next = [...slots];
    const [m] = next.splice(idx, 1);
    next.splice(target, 0, m);
    saveSlots(next);
  }

  function updateParam(id: string, key: string, value: number) {
    saveSlots(slots.map((s) => (s.id === id ? { ...s, params: { ...s.params, [key]: value } } : s)));
  }

  function updateDryWet(id: string, dryWet: number) {
    saveSlots(slots.map((s) => (s.id === id ? { ...s, dryWet } : s)));
  }

  function handleCreateBus() {
    const id = `bus-${Date.now().toString(36)}`;
    const name = newBusName.trim() || (newBusKind === 'aux_return' ? `Aux ${buses.length + 1}` : `Grupo ${buses.length + 1}`);
    const bus: MixBusConfig = {
      id,
      name,
      kind: newBusKind,
      color: newBusKind === 'aux_return' ? '#38bdf8' : '#a78bfa',
      volume: 80,
      pan: 0,
      muted: false,
      solo: false,
      targetBusId: 'master',
      dspChain: [],
      vstInserts: [],
    };
    onUpdateMaster?.({ buses: [...buses, bus] });
    setNewBusName('');
    setTargetScope(`bus:${id}`);
    setStatus(`Bus "${name}" creado y conectado a Master.`);
  }

  function handleToggleAuxSend(busId: string, enabled: boolean, level = 50, preFader = false) {
    if (!selectedTrack) return;
    const prev = selectedTrack.mix.auxSends ?? [];
    const exists = prev.find((a) => a.busId === busId);
    const next: AuxSendConfig[] = exists
      ? prev.map((a) => (a.busId === busId ? { ...a, enabled, level, preFader } : a))
      : [...prev, { busId, enabled, level, preFader }];
    onUpdateTrackMix(selectedTrack.id, { auxSends: next });
  }

  function measureMixWithDsp() {
    const playable = tracks.filter((t) => t.audioBuffer && t.audioBuffer.length > 0);
    if (!playable.length) {
      setStatus('Graba o importa al menos una pista con audio para medir LUFS, True Peak y Correlación con DSP.');
      return;
    }
    const sr = playable[0].audioBuffer!.sampleRate;
    const totalFrames = Math.min(sr * 30, Math.max(...playable.map((t) => t.audioBuffer!.length)));
    const routeInputs = playable.map((t) => ({
      id: t.id,
      name: t.name,
      muted: t.mix.muted,
      solo: t.mix.solo,
      volume: faderToGain(t.mix.volume),
      pan: t.mix.pan,
      outputBusId: t.mix.busId || 'master',
      auxSends: t.mix.auxSends ?? [],
      dspSlots: t.mix.dspChain ?? [],
      vstSlots: t.mix.vstInserts ?? [],
      sidechainSourceTrackId: t.mix.sidechainSourceTrackId ?? null,
      legacyEq:
        t.mix.eqLow || t.mix.eqMid || t.mix.eqHigh
          ? { lowDb: t.mix.eqLow, midDb: t.mix.eqMid, highDb: t.mix.eqHigh }
          : undefined,
      left: t.audioBuffer!.getChannelData(0),
      right: t.audioBuffer!.numberOfChannels > 1 ? t.audioBuffer!.getChannelData(1) : t.audioBuffer!.getChannelData(0),
    }));

    const check = buildRoutingPlan(routeInputs, buses, master?.dspChain ?? [], [], { includeVstLatency: false });
    if (!check.valid) {
      setWarnings([`Ciclo de ruteo detectado: ${check.cycleNodes.join(', ')}`]);
      return;
    }
    const mix = renderMixOffline({
      sampleRate: sr,
      totalFrames,
      tracks: routeInputs,
      buses,
      masterDsp: master?.dspChain ?? [],
      masterVolume: master ? faderToGain(master.volume) : 1,
    });
    setMeterSnap(mix.meters);
    setWarnings(mix.routing.warnings);
    setStatus(
      `Mezcla offline evaluada (${buses.length} buses + Master) en ${mix.elapsedMs.toFixed(0)} ms · PDC total: ${mix.routing.totalMasterLatency} muestras.`
    );
  }

  return (
    <section className="jmc-signal-dsp-panel" aria-label="SIGNAL DSP Rack, Buses y Medición BS.1770">
      <header style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', marginBottom: '10px' }}>
        <strong>SIGNAL DSP · 20 Procesadores, Buses/Aux, Master & BS.1770</strong>
        <select
          aria-label="Destino SIGNAL DSP"
          value={targetScope}
          onChange={(e) => setTargetScope(e.target.value)}
        >
          {tracks.map((t) => (
            <option key={`track:${t.id}`} value={`track:${t.id}`}>Pista: {t.name}</option>
          ))}
          {buses.map((b) => (
            <option key={`bus:${b.id}`} value={`bus:${b.id}`}>Bus: {b.name} ({b.kind})</option>
          ))}
          <option value="master">Master Bus</option>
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

      {/* Bus / Routing controls */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', padding: '6px 8px', marginBottom: '8px', border: '1px solid var(--jmc-border)', borderRadius: '6px', fontSize: '12px' }}>
        <input
          type="text"
          placeholder="Nombre de Bus / Aux"
          value={newBusName}
          disabled={locked}
          onChange={(e) => setNewBusName(e.target.value)}
          style={{ width: '140px' }}
        />
        <select aria-label="Tipo de bus" value={newBusKind} disabled={locked} onChange={(e) => setNewBusKind(e.target.value as 'group' | 'aux_return')}>
          <option value="group">Grupo / Subgrupo</option>
          <option value="aux_return">Retorno Aux</option>
        </select>
        <button type="button" disabled={locked} onClick={handleCreateBus}>+ Crear Bus</button>

        {selectedTrack && (
          <>
            <label style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
              Salida:
              <select
                aria-label="Bus de salida de pista"
                value={selectedTrack.mix.busId || 'master'}
                disabled={locked}
                onChange={(e) => onUpdateTrackMix(selectedTrack.id, { busId: e.target.value })}
              >
                <option value="master">Master</option>
                {buses.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </label>
            <label style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
              Sidechain:
              <select
                aria-label="Fuente sidechain"
                value={selectedTrack.mix.sidechainSourceTrackId ?? ''}
                disabled={locked}
                onChange={(e) =>
                  onUpdateTrackMix(selectedTrack.id, {
                    sidechainSourceTrackId: e.target.value ? Number(e.target.value) : null,
                  })
                }
              >
                <option value="">Ninguno</option>
                {tracks
                  .filter((t) => t.id !== selectedTrack.id)
                  .map((t) => (
                    <option key={t.id} value={t.id}>{t.name}</option>
                  ))}
              </select>
            </label>
            {buses.map((b) => {
              const send = (selectedTrack.mix.auxSends ?? []).find((a) => a.busId === b.id);
              return (
                <label key={b.id} style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(send?.enabled)}
                    disabled={locked}
                    onChange={(e) => handleToggleAuxSend(b.id, e.target.checked, send?.level ?? 50, send?.preFader ?? false)}
                  />
                  Aux {b.name}
                </label>
              );
            })}
          </>
        )}
      </div>

      {status && <p role="status" style={{ fontSize: '12px', margin: '4px 0' }}>{status}</p>}
      {warnings.map((w, i) => (
        <p key={i} role="alert" style={{ fontSize: '12px', color: '#fbbf24', margin: '4px 0' }}>{w}</p>
      ))}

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
          {targetScope} no tiene procesadores SIGNAL DSP insertados. Selecciona uno de los 20 procesadores y pulsa «Insertar DSP».
        </p>
      ) : (
        <div style={{ display: 'grid', gap: '8px' }}>
          {slots.map((slot, idx) => {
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
                    <button type="button" disabled={locked || idx === 0} onClick={() => moveSlot(idx, -1)}>▲</button>
                    <button type="button" disabled={locked || idx === slots.length - 1} onClick={() => moveSlot(idx, 1)}>▼</button>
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
