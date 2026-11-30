/**
 * JMC SIGNAL HOST — Functional VST3 / VSTi Rack Panel inside MixerPanel.
 * Connects directly to /api/vst3/scan and /api/vst3/instances/* (jmc-vst3-host C++17).
 */
import { useEffect, useState } from 'react';
import type { ChannelMixSettings, TrackState, VstPluginSlot } from '../types/studio';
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
  locked: boolean;
  onUpdateTrackMix: (trackId: number, patch: Partial<ChannelMixSettings>) => void;
}

export function SignalHostPanel({ tracks, locked, onUpdateTrackMix }: SignalHostPanelProps) {
  const [folder, setFolder] = useState('');
  const [scanned, setScanned] = useState<ScannedVstPlugin[]>([]);
  const [instances, setInstances] = useState<HostedVstInstance[]>([]);
  const [targetTrackId, setTargetTrackId] = useState<number>(() => tracks[0]?.id ?? 1);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    void refreshInstances();
  }, []);

  async function refreshInstances() {
    try {
      const res = await listVst3Instances();
      if (res.ok) setInstances(res.instances);
    } catch { /* server may be starting */ }
  }

  function syncTrackInserts(trackId: number, nextInstances: HostedVstInstance[]) {
    const slots: VstPluginSlot[] = nextInstances
      .filter((i) => i.trackId === trackId)
      .map((i) => ({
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
      }));
    onUpdateTrackMix(trackId, { vstInserts: slots });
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
      const res = await createVst3Instance({ pluginPath, classIndex, trackId: targetTrackId });
      const next = [...instances, res.instance];
      setInstances(next);
      syncTrackInserts(targetTrackId, next);
      setStatus(`Insertado ${res.instance.name} (PDC ${res.instance.latencySamples} muestras) en pista ${targetTrackId}.`);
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
        if (typeof inst.trackId === 'number') syncTrackInserts(inst.trackId, updated);
        return updated;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error actualizando parámetro.');
    }
  }

  async function handleBypass(inst: HostedVstInstance) {
    try {
      const res = await updateVst3Instance(inst.instanceId, { bypassed: !inst.bypassed });
      setInstances((prev) => {
        const updated = prev.map((x) => (x.instanceId === inst.instanceId ? res.instance : x));
        if (typeof inst.trackId === 'number') syncTrackInserts(inst.trackId, updated);
        return updated;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error en bypass.');
    }
  }

  async function handleRemove(inst: HostedVstInstance) {
    try {
      await deleteVst3Instance(inst.instanceId);
      const next = instances.filter((x) => x.instanceId !== inst.instanceId);
      setInstances(next);
      if (typeof inst.trackId === 'number') syncTrackInserts(inst.trackId, next);
      setStatus(`Instancia ${inst.name} eliminada.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error eliminando instancia.');
    }
  }

  async function handleAudition(inst: HostedVstInstance) {
    setBusy(true);
    setError('');
    try {
      let wavBuf: ArrayBuffer;
      if (inst.instrument) {
        const r = await renderVst3Midi(
          inst.instanceId,
          [
            { startSec: 0.05, durationSec: 0.45, pitch: 60, velocity: 0.85 },
            { startSec: 0.05, durationSec: 0.45, pitch: 64, velocity: 0.85 },
            { startSec: 0.05, durationSec: 0.45, pitch: 67, velocity: 0.85 },
          ],
          1.0,
          48000
        );
        wavBuf = r.wav;
        setStatus(`VSTi ${inst.name} renderizado (acorde C mayor, pico ${r.peak.toFixed(3)}).`);
      } else {
        const track = tracks.find((t) => t.id === inst.trackId);
        if (!track?.audioBuffer) {
          throw new Error('La pista asignada no tiene audio cargado para procesar con este efecto VST3.');
        }
        const rawWav = floatMasterWav(track.audioBuffer);
        const r = await renderVst3Audio(inst.instanceId, await rawWav.arrayBuffer(), track.audioBuffer.sampleRate, true);
        wavBuf = r.wav;
        setStatus(`Procesado real por ${inst.name} (PDC ${r.latencySamples} muestras, pico ${r.peak.toFixed(3)}).`);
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
        <strong>SIGNAL HOST · VST3 / VSTi (Fuera de proceso · PDC)</strong>
        <label style={{ display: 'inline-flex', gap: '6px', alignItems: 'center', fontSize: '12px' }}>
          Pista destino
          <select
            aria-label="Pista destino VST3"
            value={targetTrackId}
            disabled={locked}
            onChange={(e) => setTargetTrackId(Number(e.target.value))}
          >
            {tracks.map((t) => (
              <option key={t.id} value={t.id}>{t.name}</option>
            ))}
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
                    Insertar en pista {targetTrackId}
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
            No hay instancias VST3/VSTi insertadas. Pulsa «Escanear VST3 / VSTi» para cargar plugins instalados o los de referencia MIT.
          </p>
        )}
        <div style={{ display: 'grid', gap: '10px' }}>
          {instances.map((inst) => (
            <article
              key={inst.instanceId}
              style={{ padding: '10px', border: '1px solid var(--jmc-border)', borderRadius: '8px', background: 'var(--jmc-panel)' }}
            >
              <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '8px' }}>
                <div>
                  <strong>{inst.name}</strong>{' '}
                  <small>
                    ({inst.instrument ? 'VSTi' : 'FX'} · Pista {String(inst.trackId ?? 'Master')} · PDC {inst.latencySamples} muestras)
                  </small>
                </div>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button type="button" disabled={locked} aria-pressed={inst.bypassed} onClick={() => void handleBypass(inst)}>
                    {inst.bypassed ? 'Bypass ON' : 'Activo'}
                  </button>
                  <button type="button" disabled={locked || busy} onClick={() => void handleAudition(inst)}>
                    {inst.instrument ? 'Audicionar VSTi' : 'Procesar y escuchar'}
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
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: '8px' }}>
                {inst.parameters.slice(0, 12).map((pr) => {
                  const cur = inst.params[String(pr.id)] ?? pr.plain;
                  return (
                    <label key={pr.id} style={{ display: 'flex', flexDirection: 'column', gap: '2px', fontSize: '11px' }}>
                      <span>
                        {pr.title}: <strong>{Number(cur).toFixed(2)} {pr.units}</strong>
                      </span>
                      <input
                        type="range"
                        min={pr.title === 'Gain' || pr.title === 'Volume' ? -24 : pr.stepCount === 1 ? 0 : 0}
                        max={pr.title === 'Gain' ? 24 : pr.title === 'Cutoff' ? 20000 : pr.stepCount === 1 ? 1 : 100}
                        step={pr.stepCount === 1 ? 1 : 0.5}
                        value={cur}
                        disabled={locked}
                        onChange={(e) => void handleParamChange(inst, pr.id, Number(e.target.value))}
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
