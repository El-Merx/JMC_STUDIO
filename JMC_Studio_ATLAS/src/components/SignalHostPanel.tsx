/**
 * JMC SIGNAL HOST — Production VST3 / VSTi Rack Panel inside MixerPanel.
 * Inserts real out-of-process VST3 FX onto Tracks, Buses, or Master, and VSTi instruments onto MIDI tracks.
 * All inserted instances execute directly inside StudioAudioEngine Play & Export via renderMixOfflineAsync.
 */
import { useEffect, useState } from 'react';
import type { ChannelMixSettings, MasterSettings, TrackState, VstPluginSlot } from '../types/studio';
import { expandMidiClipForVsti } from '../audio/vstGraphBridge';
import {
  createVst3Instance,
  deleteVst3Instance,
  listVst3Instances,
  openVst3NativeGui,
  renderVst3Audio,
  renderVst3Midi,
  scanVst3Plugins,
  updateVst3Instance,
  type HostedVstInstance,
  type ScannedVstPlugin,
} from '../utils/vstHostClient';
import { floatMasterWav } from '../utils/nativeVideo';

interface SignalHostPanelProps {
  tracks: TrackState[];
  master?: MasterSettings;
  locked: boolean;
  onUpdateTrackMix: (trackId: number, patch: Partial<ChannelMixSettings>) => void;
  onUpdateMaster?: (patch: Partial<MasterSettings>) => void;
}

function toVstSlot(i: HostedVstInstance): VstPluginSlot {
  return {
    instanceId: i.instanceId,
    pluginUid: `${i.pluginPath}#${i.classIndex}`,
    pluginPath: i.pluginPath,
    pluginName: i.name,
    vendor: i.vendor,
    isInstrument: i.instrument,
    enabled: true,
    bypassed: i.bypassed,
    dryWet: i.dryWet,
    latencySamples: i.latencySamples,
    parameters: i.params,
    stateChunkBase64: i.stateBase64 ?? undefined,
  };
}

export function SignalHostPanel({
  tracks,
  master,
  locked,
  onUpdateTrackMix,
  onUpdateMaster,
}: SignalHostPanelProps) {
  const [folder, setFolder] = useState('');
  const [scanned, setScanned] = useState<ScannedVstPlugin[]>([]);
  const [instances, setInstances] = useState<HostedVstInstance[]>([]);
  const [targetScope, setTargetScope] = useState<string>(() => `track:${tracks[0]?.id ?? 1}`);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  const buses = master?.buses ?? [];

  useEffect(() => {
    void refreshInstances();
  }, []);

  async function refreshInstances() {
    try {
      const res = await listVst3Instances();
      if (res.ok) setInstances(res.instances);
    } catch { /* server may be starting */ }
  }

  function syncScopeSlots(scope: string | number | null, nextInstances: HostedVstInstance[]) {
    if (scope == null) return;
    const key = typeof scope === 'number' ? `track:${scope}` : String(scope);
    const matching = nextInstances.filter((i) => {
      const ik = typeof i.trackId === 'number' ? `track:${i.trackId}` : String(i.trackId ?? '');
      return ik === key;
    });
    const slots = matching.map(toVstSlot);

    if (key === 'master') {
      onUpdateMaster?.({ vstInserts: slots });
      return;
    }
    if (key.startsWith('bus:')) {
      const busId = key.slice(4);
      onUpdateMaster?.({
        buses: buses.map((b) => (b.id === busId ? { ...b, vstInserts: slots } : b)),
      });
      return;
    }
    if (key.startsWith('track:')) {
      const tid = Number(key.slice(6));
      const vsti = slots.find((s) => s.isInstrument) ?? null;
      onUpdateTrackMix(tid, vsti
        ? { vstInserts: slots, vstiInstrument: vsti, monitorMode: 'on', inputMonitorEnabled: true }
        : { vstInserts: slots, vstiInstrument: null });
    }
  }

  async function handleScan() {
    setBusy(true);
    setError('');
    setStatus('Escaneando módulos VST3 / VSTi fuera de proceso…');
    try {
      const res = await scanVst3Plugins(folder.trim() || undefined);
      setScanned(res.plugins || []);
      const count = (res.plugins || []).reduce((acc, p) => acc + (p.classes?.length || 0), 0);
      setStatus(`${count} plugin(s) VST3/VSTi encontrados en ${res.roots.length} ruta(s).`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error al escanear VST3.');
    } finally {
      setBusy(false);
    }
  }

  async function handleInsert(pluginPath: string, classIndex: number) {
    setBusy(true);
    setError('');
    try {
      const res = await createVst3Instance({
        pluginPath,
        classIndex,
        trackId: targetScope,
      });
      const next = [...instances, res.instance];
      setInstances(next);
      syncScopeSlots(targetScope, next);
      setStatus(
        `Insertado ${res.instance.name} (PDC ${res.instance.latencySamples} muestras) en ${targetScope}. Activo en reproducción y exportación.`
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo instanciar el plugin.');
    } finally {
      setBusy(false);
    }
  }

  async function handleParamChange(inst: HostedVstInstance, paramId: number, plainValue: number) {
    const nextParams = { ...inst.params, [String(paramId)]: plainValue };
    setInstances((prev) => prev.map((x) => (x.instanceId === inst.instanceId ? { ...x, params: nextParams } : x)));
    try {
      const res = await updateVst3Instance(inst.instanceId, { params: { [String(paramId)]: plainValue } });
      setInstances((prev) => {
        const updated = prev.map((x) => (x.instanceId === inst.instanceId ? res.instance : x));
        syncScopeSlots(inst.trackId, updated);
        return updated;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error actualizando parámetro.');
    }
  }

  async function handleDryWetChange(inst: HostedVstInstance, dryWet: number) {
    try {
      const res = await updateVst3Instance(inst.instanceId, { dryWet });
      setInstances((prev) => {
        const updated = prev.map((x) => (x.instanceId === inst.instanceId ? res.instance : x));
        syncScopeSlots(inst.trackId, updated);
        return updated;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error actualizando Dry/Wet.');
    }
  }

  async function handleBypass(inst: HostedVstInstance) {
    try {
      const res = await updateVst3Instance(inst.instanceId, { bypassed: !inst.bypassed });
      setInstances((prev) => {
        const updated = prev.map((x) => (x.instanceId === inst.instanceId ? res.instance : x));
        syncScopeSlots(inst.trackId, updated);
        return updated;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error en bypass.');
    }
  }

  function handleMove(inst: HostedVstInstance, delta: -1 | 1) {
    const idx = instances.findIndex((x) => x.instanceId === inst.instanceId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= instances.length) return;
    const next = [...instances];
    const [moved] = next.splice(idx, 1);
    next.splice(targetIdx, 0, moved);
    setInstances(next);
    syncScopeSlots(inst.trackId, next);
  }

  async function handleRemove(inst: HostedVstInstance) {
    try {
      await deleteVst3Instance(inst.instanceId);
      const next = instances.filter((x) => x.instanceId !== inst.instanceId);
      setInstances(next);
      syncScopeSlots(inst.trackId, next);
      setStatus(`Instancia ${inst.name} eliminada.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error eliminando instancia.');
    }
  }

  async function handlePreviewTrack(inst: HostedVstInstance) {
    setBusy(true);
    setError('');
    try {
      const key = typeof inst.trackId === 'number' ? `track:${inst.trackId}` : String(inst.trackId ?? '');
      const tid = key.startsWith('track:') ? Number(key.slice(6)) : null;
      const track = tid != null ? tracks.find((t) => t.id === tid) : undefined;
      let wavBuf: ArrayBuffer;
      if (inst.instrument) {
        if (!track?.midiClip?.notes?.length) {
          throw new Error('La pista VSTi no tiene notas MIDI cargadas. Añade notas en Piano Roll o SMART ENGINE.');
        }
        const notes = expandMidiClipForVsti(track.midiClip);
        const dur = Math.max(0.5, ...notes.map((n) => n.startSec + n.durationSec + 0.4));
        const r = await renderVst3Midi(inst.instanceId, notes, dur, 48000);
        wavBuf = r.wav;
        setStatus(`VSTi ${inst.name} renderizado con ${notes.length} notas MIDI reales (pico ${r.peak.toFixed(3)}).`);
      } else {
        if (!track?.audioBuffer) {
          throw new Error('La pista asignada no tiene audio cargado. Usa Play o Exportar para escuchar en el grafo completo.');
        }
        const rawWav = floatMasterWav(track.audioBuffer);
        const r = await renderVst3Audio(inst.instanceId, await rawWav.arrayBuffer(), track.audioBuffer.sampleRate, true);
        wavBuf = r.wav;
        setStatus(`Preescucha ${inst.name} (PDC ${r.latencySamples} smp, pico ${r.peak.toFixed(3)}).`);
      }
      const url = URL.createObjectURL(new Blob([wavBuf], { type: 'audio/wav' }));
      const audio = new Audio(url);
      audio.onended = () => URL.revokeObjectURL(url);
      await audio.play().catch(() => URL.revokeObjectURL(url));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error procesando con VST3.');
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenGui(inst: HostedVstInstance) {
    setError('');
    try {
      await openVst3NativeGui(inst.instanceId);
      setStatus(`Ventana Win32 IPlugView solicitada para ${inst.name}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'GUI nativa no disponible en esta plataforma.');
    }
  }

  return (
    <section className="jmc-signal-host-panel" aria-label="SIGNAL HOST VST3 y VSTi">
      <header style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', marginBottom: '10px' }}>
        <strong>SIGNAL HOST · VST3 / VSTi (Grafo Play + Export · PDC)</strong>
        <label style={{ display: 'inline-flex', gap: '6px', alignItems: 'center', fontSize: '12px' }}>
          Destino
          <select
            aria-label="Destino VST3"
            value={targetScope}
            disabled={locked}
            onChange={(e) => setTargetScope(e.target.value)}
          >
            {tracks.map((t) => (
              <option key={`track:${t.id}`} value={`track:${t.id}`}>Pista: {t.name}</option>
            ))}
            {buses.map((b) => (
              <option key={`bus:${b.id}`} value={`bus:${b.id}`}>Bus: {b.name}</option>
            ))}
            <option value="master">Master Bus</option>
          </select>
        </label>
        <input
          type="text"
          placeholder="Carpeta VST3 adicional (opcional)"
          value={folder}
          disabled={locked || busy}
          onChange={(e) => setFolder(e.target.value)}
          style={{ minWidth: '220px' }}
        />
        <button type="button" disabled={locked || busy} onClick={() => void handleScan()}>
          {busy ? 'Procesando…' : 'Escanear VST3 / VSTi'}
        </button>
      </header>

      {status && <p role="status" style={{ fontSize: '12px', margin: '4px 0' }}>{status}</p>}
      {error && <p role="alert" style={{ fontSize: '12px', color: '#f87171', margin: '4px 0' }}>{error}</p>}

      {scanned.length > 0 && (
        <div style={{ marginBottom: '12px' }}>
          <h4 style={{ fontSize: '12px', marginBottom: '6px' }}>Plugins detectados</h4>
          <div style={{ display: 'grid', gap: '6px' }}>
            {scanned.flatMap((p) =>
              (p.classes || []).map((c) => (
                <div
                  key={`${p.path}:${c.index}`}
                  style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 8px', border: '1px solid var(--jmc-border)', borderRadius: '6px', fontSize: '12px' }}
                >
                  <div>
                    <strong>{c.name}</strong> · <span>{c.vendor}</span> · <span>{c.instrument ? 'VSTi Instrumento' : 'VST3 Efecto'}</span>
                  </div>
                  <button type="button" disabled={locked || busy} onClick={() => void handleInsert(p.path, c.index)}>
                    Insertar en {targetScope}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      <div>
        <h4 style={{ fontSize: '12px', marginBottom: '6px' }}>Rack de instancias activas ({instances.length})</h4>
        {instances.length === 0 && (
          <p style={{ fontSize: '12px', opacity: 0.75 }}>
            No hay instancias VST3/VSTi insertadas. Pulsa «Escanear VST3 / VSTi» para insertar plugins en pistas, buses o Master.
          </p>
        )}
        <div style={{ display: 'grid', gap: '8px' }}>
          {instances.map((inst, idx) => (
            <article key={inst.instanceId} style={{ padding: '8px 10px', border: '1px solid var(--jmc-border)', borderRadius: '8px', background: 'var(--jmc-panel)' }}>
              <header style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '6px', marginBottom: '6px' }}>
                <div>
                  <strong>{inst.name}</strong> <small>({inst.instrument ? 'VSTi' : 'VST3'} · {String(inst.trackId ?? 'master')} · PDC {inst.latencySamples} smp)</small>
                </div>
                <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                  {!inst.instrument && (
                    <label style={{ fontSize: '11px' }}>
                      Mix {inst.dryWet}%
                      <input
                        type="range"
                        aria-label={`Dry/Wet ${inst.name}`}
                        min={0}
                        max={100}
                        value={inst.dryWet}
                        disabled={locked}
                        onChange={(e) => void handleDryWetChange(inst, Number(e.target.value))}
                      />
                    </label>
                  )}
                  <button type="button" disabled={locked || idx === 0} onClick={() => handleMove(inst, -1)} title="Subir orden">▲</button>
                  <button type="button" disabled={locked || idx === instances.length - 1} onClick={() => handleMove(inst, 1)} title="Bajar orden">▼</button>
                  <button type="button" disabled={locked} aria-pressed={inst.bypassed} onClick={() => void handleBypass(inst)}>
                    {inst.bypassed ? 'Bypassed' : 'Activo'}
                  </button>
                  <button type="button" disabled={locked || busy} onClick={() => void handlePreviewTrack(inst)}>
                    Preescucha
                  </button>
                  {inst.hasEditor && (
                    <button type="button" disabled={locked} onClick={() => void handleOpenGui(inst)}>
                      GUI Win32
                    </button>
                  )}
                  <button type="button" disabled={locked} onClick={() => void handleRemove(inst)}>
                    Quitar
                  </button>
                </div>
              </header>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: '6px' }}>
                {(inst.parameters || []).map((pm) => {
                  const val = typeof inst.params?.[String(pm.id)] === 'number' ? inst.params[String(pm.id)] : pm.plain;
                  return (
                    <label key={pm.id} style={{ display: 'flex', flexDirection: 'column', fontSize: '11px' }}>
                      <span>{pm.title}: <strong>{val.toFixed(2)}{pm.units ? ` ${pm.units}` : ''}</strong></span>
                      <input
                        type="range"
                        aria-label={`${pm.title} · ${inst.name}`}
                        min={pm.title.toLowerCase().includes('gain') ? -24 : 0}
                        max={pm.title.toLowerCase().includes('gain') ? 24 : 1}
                        step={pm.title.toLowerCase().includes('gain') ? 0.02 : 0.01}
                        value={val}
                        disabled={locked}
                        onChange={(e) => void handleParamChange(inst, pm.id, Number(e.target.value))}
                      />
                    </label>
                  );
                })}
              </div>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
