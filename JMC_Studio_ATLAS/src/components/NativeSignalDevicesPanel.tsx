/**
 * ATLAS UNIFIED CORE — Authoritative Native Audio Device Manager Panel (BUG-001, BUG-002, BUG-003).
 *
 * Connects directly to `/api/audio/device/*` so selecting ASIO / WASAPI Exclusive / WASAPI Shared
 * actually opens the full-duplex native C++17 engine, verifies requested vs opened device/SR/buffer,
 * exposes Main Output pair selection, runs real loopback latency calibration, and exports the
 * Section 24 technical diagnostic report — NEVER falsely claiming ASIO while running WebAudio.
 */
import { useEffect, useState } from 'react';
import type { HardwareSettings } from '../types/studio';
import { getSignalDevices, type SignalDevicesResponse } from '../utils/signalCoreClient';
import {
  configureAudioDevice,
  downloadAudioDiagnosticReport,
  getAudioDeviceStatus,
  runAudioLoopbackCalibration,
  type AtlasAudioDeviceStatus,
} from '../utils/audioDeviceClient';
import { midiLiveService } from '../audio/midiLiveService';
import { nativeMasterClock } from '../audio/nativeMasterClock';
import { studioAudioEngine } from '../audio/StudioAudioEngine';
import { unifiedEngineClient, type UnifiedEngineTelemetry } from '../audio/unifiedEngineClient';
import {deadlineLoad} from '../utils/audioPriorityGovernor';

interface NativeSignalDevicesPanelProps {
  settings: HardwareSettings;
  recordingActive?: boolean;
  onBeforeDriverSwitch?: () => void;
  onUpdateSettings: (patch: Partial<HardwareSettings>) => void;
  onDeviceStatusChange?: (status: AtlasAudioDeviceStatus | null) => void;
}

const DEFAULT_CHANNELS = [1, 2];

export function NativeSignalDevicesPanel({
  settings,
  recordingActive = false,
  onBeforeDriverSwitch,
  onUpdateSettings,
  onDeviceStatusChange,
}: NativeSignalDevicesPanelProps) {
  const [data, setData] = useState<SignalDevicesResponse | null>(null);
  const [devStatus, setDevStatus] = useState<AtlasAudioDeviceStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [applying, setApplying] = useState(false);
  const [loopbackBusy, setLoopbackBusy] = useState(false);
  const [loopbackMsg, setLoopbackMsg] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [parallel, setParallel] = useState<UnifiedEngineTelemetry | null>(null);
  const [parallelBusy,setParallelBusy] = useState(false);
  const nativeOpen=Boolean(devStatus?.nativeActive&&devStatus.owner==='unified'&&devStatus.driverOpened);
  useEffect(()=>{
    if(!nativeOpen){setParallel(null);return;}
    let cancelled=false, pending=false;
    const refresh=async()=>{
      if(pending)return;
      pending=true;
      try{const r=await unifiedEngineClient.getTelemetry();if(!cancelled)setParallel(r.running?r.telemetry:null);}
      catch{if(!cancelled)setParallel(null);}
      finally{pending=false;}
    };
    void refresh();
    const timer=window.setInterval(refresh,1000);
    return()=>{cancelled=true;window.clearInterval(timer);};
  },[nativeOpen]);
  async function toggleParallel(){
    if(recordingActive||parallelBusy||!parallel||parallel.recording)return;
    setParallelBusy(true);setError('');
    try{
      await unifiedEngineClient.setParallelTracks(!parallel.parallelTracksEnabled);
      const r=await unifiedEngineClient.getTelemetry();
      setParallel(r.telemetry);
    }catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{setParallelBusy(false);}
  }

  const backend = settings.audioDriverBackend ?? 'webaudio';
  const sampleRate = settings.sampleRatePreferred ?? 48000;
  const bufferFrames = settings.bufferSizeSamples ?? 128;
  const format = settings.nativeFormat ?? 'float32';
  const armed = settings.nativeArmedChannels?.length ? settings.nativeArmedChannels : DEFAULT_CHANNELS;
  const outPairL = settings.mainOutputPairLeft ?? 0;
  const outPairR = settings.mainOutputPairRight ?? 1;

  const isQaMode =
    typeof window !== 'undefined' &&
    (window.location.search.includes('qa=1') || Boolean((window as unknown as Record<string, unknown>).__JMC_QA_MODE__));

  const updateDevStatus = (st: AtlasAudioDeviceStatus | null) => {
    setDevStatus(st);
    const unifiedActive = Boolean(st?.nativeActive && st.owner === 'unified' && st.driverOpened);
    studioAudioEngine.setNativeUnifiedEngineActive(unifiedActive);
    midiLiveService.setNativeDuplexMuted(unifiedActive || Boolean(st?.nativeActive && st?.pcmBridgeConnected));
    onDeviceStatusChange?.(st);
  };

  async function probe() {
    setBusy(true);
    setError('');
    try {
      const [res, st] = await Promise.all([getSignalDevices(), getAudioDeviceStatus()]);
      setData(res);
      updateDevStatus(st);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo consultar jmc-signal-engine.');
    } finally {
      setBusy(false);
    }
  }

  async function applyDeviceConfig(override?: Partial<HardwareSettings>) {
    if (recordingActive) {
      setError('No se puede cambiar el controlador mientras hay una grabación activa. Detén la grabación primero.');
      return;
    }
    const merged = { ...settings, ...override };
    const nextBackend = merged.audioDriverBackend ?? 'webaudio';
    const nextSr = merged.sampleRatePreferred ?? 48000;
    const nextBuf = merged.bufferSizeSamples ?? 128;
    const nextOutL = merged.mainOutputPairLeft ?? 0;
    const nextOutR = merged.mainOutputPairRight ?? 1;

    setApplying(true);
    setError('');
    setNotice('');
    try {
      onBeforeDriverSwitch?.();
      nativeMasterClock.markStopped(0);

      const res = await configureAudioDevice({
        backend: nextBackend,
        deviceId: merged.nativeAudioDeviceId || '',
        outputDeviceId: merged.nativeOutputDeviceId || '',
        sampleRate: nextSr,
        bufferSize: nextBuf,
        mainOutputPairLeft: nextOutL,
        mainOutputPairRight: nextOutR,
        format: merged.nativeFormat ?? 'float32',
      });
      if (res.status) updateDevStatus(res.status);
      if (!res.ok) {
        setError(res.error || 'No se pudo abrir el dispositivo de audio solicitado.');
      } else {
        const effSr = res.status?.active.effectiveSampleRate || nextSr;
        const effBuf = res.status?.active.effectiveBuffer || nextBuf;
        if (!res.status?.nativeActive) {
          nativeMasterClock.updateFromTelemetry(null, false);
        } else {
          nativeMasterClock.primeOnSeek(0, effSr);
        }
        const opened = res.status?.active.openedDevice || nextBackend.toUpperCase();
        setNotice(
          res.status?.nativeActive
            ? `Dispositivo nativo abierto: ${opened} (${effSr} Hz · ${effBuf} smp).`
            : `Modo WebAudio activo (${effSr} Hz · ${effBuf} smp). Sin motor ASIO/WASAPI nativo abierto.`
        );
      }
      // Keep live service output profile aligned with effective buffer/SR
      void midiLiveService.configureOutputProfile({
        sampleRate: res.status?.active.effectiveSampleRate || nextSr,
        blockSize: res.status?.active.effectiveBuffer || nextBuf,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error aplicando configuración de dispositivo de audio.');
    } finally {
      setApplying(false);
    }
  }

  async function handleLoopbackTest() {
    setLoopbackBusy(true);
    setLoopbackMsg('');
    setError('');
    try {
      const res = await runAudioLoopbackCalibration(0);
      setLoopbackMsg(res.message || res.error || '');
      const st = await getAudioDeviceStatus();
      if (st) updateDevStatus(st);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error ejecutando calibración loopback.');
    } finally {
      setLoopbackBusy(false);
    }
  }

  useEffect(() => {
    void probe();
    const t = setInterval(() => {
      void getAudioDeviceStatus().then((st) => {
        if (st) updateDevStatus(st);
      });
    }, 2000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function toggleChannel(ch: number) {
    const next = armed.includes(ch) ? armed.filter((c) => c !== ch) : [...armed, ch].sort((a, b) => a - b);
    if (next.length === 0) return;
    onUpdateSettings({ nativeArmedChannels: next });
  }

  const maxCh = Math.min(
    18,
    Math.max(
      8,
      devStatus?.active.inputChannels || 0,
      ...(data?.devices ?? []).map((d) => d.inputChannels || d.mixChannels || 0)
    )
  );
  const maxOutCh = Math.max(2, devStatus?.active.outputChannels || 2);
  const outPairs: Array<{ l: number; r: number; label: string }> = [];
  for (let i = 0; i + 1 < maxOutCh && i < 20; i += 2) {
    outPairs.push({ l: i, r: i + 1, label: `Out ${i + 1}/${i + 2}` });
  }

  const stateBadge =
    devStatus?.state === 'recording'
      ? { label: 'GRABANDO NATIVO', color: '#f87171', bg: 'rgba(239,68,68,0.22)' }
      : devStatus?.state === 'active'
      ? { label: 'ACTIVO NATIVO', color: '#34d399', bg: 'rgba(16,185,129,0.16)' }
      : devStatus?.state === 'resetting'
      ? { label: 'RECONFIGURANDO', color: '#fbbf24', bg: 'rgba(245,158,11,0.18)' }
      : devStatus?.state === 'webaudio_active'
      ? { label: 'WEBAUDIO', color: '#93c5fd', bg: 'rgba(59,130,246,0.16)' }
      : devStatus?.state === 'driver_error' || devStatus?.state === 'storage_error' || devStatus?.state === 'error' || devStatus?.state === 'disconnected'
      ? {
          label:
            devStatus.state === 'disconnected'
              ? 'DESCONECTADO'
              : devStatus.state === 'storage_error'
              ? 'ERROR DISCO'
              : 'ERROR DRIVER',
          color: '#f87171',
          bg: 'rgba(239,68,68,0.18)',
        }
      : { label: 'CERRADO / INACTIVO', color: '#fbbf24', bg: 'rgba(245,158,11,0.16)' };

  return (
    <div
      data-testid="atlas-device-manager-panel"
      style={{ marginTop: '12px', padding: '12px', border: '1px solid rgba(255,255,255,0.14)', borderRadius: '8px', fontSize: '12px', display: 'grid', gap: '10px' }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <strong>ATLAS Audio Device Manager (Full-Duplex ASIO / WASAPI)</strong>
          <span
            data-testid="device-manager-state-badge"
            style={{
              padding: '2px 7px',
              borderRadius: '4px',
              fontSize: '10px',
              fontWeight: 700,
              color: stateBadge.color,
              background: stateBadge.bg,
              border: `1px solid ${stateBadge.color}55`,
            }}
          >
            {stateBadge.label}
          </span>
        </div>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <button
            type="button"
            disabled={busy}
            onClick={() => void probe()}
            style={{ padding: '4px 10px', borderRadius: '5px', border: '1px solid rgba(255,255,255,0.2)', cursor: 'pointer' }}
          >
            {busy ? 'Consultando…' : 'Detectar interfaces'}
          </button>
          <button
            type="button"
            data-testid="device-manager-apply-btn"
            disabled={applying}
            onClick={() => void applyDeviceConfig()}
            style={{
              padding: '4px 12px',
              borderRadius: '5px',
              border: '1px solid #52D9C7',
              background: 'rgba(82,217,199,0.18)',
              color: '#EDF1F7',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {applying ? 'Abriendo…' : 'Aplicar y abrir dispositivo'}
          </button>
          <button
            type="button"
            data-testid="device-manager-export-diag-btn"
            onClick={() => void downloadAudioDiagnosticReport()}
            style={{ padding: '4px 10px', borderRadius: '5px', border: '1px solid rgba(255,255,255,0.2)', cursor: 'pointer' }}
          >
            Exportar informe técnico
          </button>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '8px' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
          <span>Controlador de audio</span>
          <select
            aria-label="Backend de captura nativa"
            value={backend}
            onChange={(e) => {
              const next = e.target.value as HardwareSettings['audioDriverBackend'];
              onUpdateSettings({ audioDriverBackend: next });
            }}
            className="h-8 px-2 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5]"
          >
            <option value="webaudio">WebAudio (Navegador / Sin ASIO)</option>
            <option value="wasapi_shared">WASAPI Shared (Full-Duplex Windows)</option>
            <option value="wasapi_exclusive">WASAPI Exclusive (MMCSS Pro Audio)</option>
            <option value="asio">ASIO x64 (Full-Duplex Baja Latencia)</option>
            {(isQaMode || backend === 'synthetic') && (
              <option value="synthetic">QA Synthetic Full-Duplex (Solo Pruebas)</option>
            )}
          </select>
        </label>

        {backend !== 'webaudio' && (
          <>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
              <span>Interfaz / Driver nativo</span>
              <select
                aria-label="Interfaz nativa SIGNAL CORE"
                value={settings.nativeAudioDeviceId ?? ''}
                onChange={(e) => onUpdateSettings({ nativeAudioDeviceId: e.target.value })}
                className="h-8 px-2 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5]"
              >
                <option value="">Predeterminada del controlador</option>
                {(data?.devices ?? [])
                  .filter((d) => d.physical || isQaMode || backend === 'synthetic')
                  .map((d, i) => (
                    <option key={d.id || i} value={d.id}>
                      [{d.backend.toUpperCase()}] {d.name}
                    </option>
                  ))}
              </select>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
              <span>Sample Rate</span>
              <select
                aria-label="Sample Rate nativo"
                value={sampleRate}
                onChange={(e) => onUpdateSettings({ sampleRatePreferred: Number(e.target.value) })}
                className="h-8 px-2 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5]"
              >
                <option value={44100}>44.1 kHz</option>
                <option value={48000}>48 kHz</option>
                <option value={88200}>88.2 kHz</option>
                <option value={96000}>96 kHz</option>
              </select>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
              <span>Buffer / Formato</span>
              <div style={{ display: 'flex', gap: '4px' }}>
                <select
                  aria-label="Buffer nativo"
                  value={bufferFrames}
                  onChange={(e) => onUpdateSettings({ bufferSizeSamples: Number(e.target.value) })}
                  className="h-8 px-2 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5] flex-1"
                >
                  <option value={64}>64 smp</option>
                  <option value={128}>128 smp</option>
                  <option value={256}>256 smp</option>
                  <option value={512}>512 smp</option>
                  <option value={1024}>1024 smp</option>
                </select>
                <select
                  aria-label="Formato WAV nativo"
                  value={format}
                  onChange={(e) => onUpdateSettings({ nativeFormat: e.target.value as 'float32' | 'pcm24' })}
                  className="h-8 px-2 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5]"
                >
                  <option value="float32">32f</option>
                  <option value="pcm24">24b</option>
                </select>
              </div>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
              <span>Salida Principal (Main Out)</span>
              <select
                aria-label="Par de salida principal"
                value={`${outPairL},${outPairR}`}
                onChange={(e) => {
                  const [l, r] = e.target.value.split(',').map(Number);
                  onUpdateSettings({ mainOutputPairLeft: l, mainOutputPairRight: r });
                }}
                className="h-8 px-2 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5]"
              >
                {outPairs.map((p) => (
                  <option key={p.label} value={`${p.l},${p.r}`}>{p.label}</option>
                ))}
              </select>
            </label>
          </>
        )}
      </div>

      {/* Authoritative Requested vs Actually Opened Device Telemetry (BUG-001/002/013/015) */}
      {devStatus && (
        <div
          data-testid="device-manager-authoritative-telemetry"
          className="p-2.5 rounded border border-white/10 bg-black/35 font-mono text-[11px] grid grid-cols-1 md:grid-cols-3 gap-2"
        >
          <div>
            <span className="opacity-60">Solicitado:</span>{' '}
            <strong>{devStatus.requested.backend.toUpperCase()}</strong> ({devStatus.requested.sampleRate} Hz · {devStatus.requested.bufferSize} smp)
          </div>
          <div>
            <span className="opacity-60">Abierto realmente:</span>{' '}
            <strong className={devStatus.nativeActive ? 'text-emerald-300' : 'text-amber-300'}>
              {devStatus.active.openedDevice || 'Ninguno'}
            </strong>
          </div>
          <div>
            <span className="opacity-60">Efectivo / I-O:</span>{' '}
            <strong>
              {devStatus.active.effectiveSampleRate} Hz · {devStatus.active.effectiveBuffer} smp · {devStatus.active.inputChannels}in/{devStatus.active.outputChannels}out
            </strong>
          </div>
          <div>
            <span className="opacity-60">Bloque / Roundtrip (2 buf):</span>{' '}
            <strong>{devStatus.latency.blockDurationMs ?? (devStatus.latency.calculatedRoundtripMs / 2).toFixed(2)} ms / {devStatus.latency.calculatedRoundtripMs} ms</strong>
          </div>
          <div>
            <span className="opacity-60">Reportada por driver:</span>{' '}
            <strong>
              {devStatus.latency.driverReportedRoundtripMs != null
                ? `${devStatus.latency.driverReportedRoundtripMs} ms (${devStatus.active.inputLatencyFrames}+${devStatus.active.outputLatencyFrames} smp)`
                : 'N/D'}
            </strong>
          </div>
          <div>
            <span className="opacity-60">Medida por loopback:</span>{' '}
            <strong className={devStatus.latency.loopbackMeasuredMs != null ? 'text-cyan-300' : 'opacity-60'}>
              {devStatus.latency.loopbackMeasuredMs != null
                ? `${devStatus.latency.loopbackMeasuredMs} ms (${devStatus.latency.loopbackMeasuredSamples} smp)`
                : 'Sin medir'}
            </strong>
          </div>
          <div>
            <span className="opacity-60">Carga DSP / Callback:</span>{' '}
            <strong>{Number(devStatus.active.dspLoadPct || 0).toFixed(1)}% ({devStatus.active.lastCallbackUs} µs)</strong>
          </div>
          <div>
            <span className="opacity-60">XRuns / Bridge Under / Over:</span>{' '}
            <strong>
              {devStatus.active.xruns} / {devStatus.active.extUnderruns ?? devStatus.active.underruns} / {devStatus.active.extOverruns ?? devStatus.active.overruns}
              {devStatus.latency.extQueueMs != null ? ` (${devStatus.latency.extQueueMs} ms)` : ''}
            </strong>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
            <span>
              <span className="opacity-60">Puente VSTi→ASIO:</span>{' '}
              <strong className={devStatus.pcmBridgeConnected ? 'text-emerald-300' : 'text-amber-300'}>
                {devStatus.pcmBridgeConnected ? `CONECTADO (${devStatus.clockTicksReceived ?? 0} clk)` : 'INACTIVO'}
              </strong>
            </span>
            {devStatus.nativeActive && (
              <button
                type="button"
                data-testid="device-manager-loopback-btn"
                disabled={loopbackBusy}
                onClick={() => void handleLoopbackTest()}
                className="px-2 py-0.5 rounded border border-cyan-400/50 bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/25 text-[10px]"
              >
                {loopbackBusy ? 'Midiendo…' : 'Medir loopback'}
              </button>
            )}
          </div>
          {nativeOpen && parallel && (
            <div className="md:col-span-3 flex flex-wrap gap-2 items-center">
              <button type="button" data-testid="parallel-track-processing"
                aria-pressed={Boolean(parallel.parallelTracksEnabled)}
                disabled={parallelBusy||recordingActive||parallel.recording}
                onClick={()=>void toggleParallel()}
                className="px-2 py-1 rounded border border-cyan-400/40">
                Multinúcleo experimental: {parallel.parallelTracksEnabled?'ON':'OFF'}
              </button>
              <span>Bloques paralelos: {parallel.parallelBlocks??0} · p99: {Number(parallel.p99BlockMs||0).toFixed(2)} ms · Presión del callback: {deadlineLoad(parallel)===null?'N/D':Math.round(deadlineLoad(parallel)!*100)+'%'} · Recargas WAV evitadas: {parallel.clipReloadsAvoided??0}</span>
              <span className="basis-full opacity-60">Optativo; usa dos hilos para pistas independientes. Grabación y perfiles diagnósticos siguen en serie. Desactívalo si un plugin presenta problemas.</span>
            </div>
          )}
          {(devStatus.active.resetRequested || devStatus.active.bufferSizeChanged) && (
            <div className="md:col-span-3 text-cyan-300">
              ℹ️ Evento ASIO del driver: {devStatus.active.resetRequested ? 'kResetRequest ' : ''}{devStatus.active.bufferSizeChanged ? 'kBufferSizeChange' : ''} (selector {devStatus.active.lastAsioSelector})
            </div>
          )}
          {devStatus.active.discrepancyReason && (
            <div className="md:col-span-3 text-amber-300">
              ⚠️ Discrepancia de hardware: {devStatus.active.discrepancyReason}
            </div>
          )}
        </div>
      )}

      {backend !== 'webaudio' && (
        <div>
          <div style={{ marginBottom: '4px', opacity: 0.9 }}>
            Canales físicos armados para REC multicanal ({armed.length} seleccionados):
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
            {Array.from({ length: maxCh }, (_, idx) => idx + 1).map((ch) => {
              const active = armed.includes(ch);
              return (
                <button
                  key={ch}
                  type="button"
                  aria-pressed={active}
                  aria-label={`Armar canal físico ${ch}`}
                  onClick={() => toggleChannel(ch)}
                  style={{
                    padding: '2px 7px',
                    borderRadius: '4px',
                    border: active ? '1px solid #ef4444' : '1px solid rgba(255,255,255,0.2)',
                    background: active ? 'rgba(239,68,68,0.25)' : 'transparent',
                    color: '#f4f4f5',
                    cursor: 'pointer',
                    fontSize: '11px',
                  }}
                >
                  In {ch}
                </button>
              );
            })}
          </div>
          {(backend === 'wasapi_exclusive' || backend === 'asio') && (
            <p style={{ fontSize: '11px', color: '#fbbf24', marginTop: '4px' }}>
              Modo exclusivo ({backend.toUpperCase()}): apertura real full-duplex sin fallback silencioso a WebAudio. Si falla, ATLAS informa el motivo exacto.
            </p>
          )}
        </div>
      )}

      {notice && <p role="status" style={{ color: '#34d399', margin: '2px 0' }}>{notice}</p>}
      {loopbackMsg && <p role="status" style={{ color: '#67e8f9', margin: '2px 0' }}>{loopbackMsg}</p>}
      {(error || devStatus?.lastError) && (
        <p role="alert" style={{ color: '#f87171', margin: '2px 0' }}>
          {error || devStatus?.lastError}
        </p>
      )}
      {data && (
        <div style={{ display: 'grid', gap: '3px', maxHeight: '110px', overflowY: 'auto', opacity: 0.88 }}>
          <div>Plataforma: <strong>{data.platform}</strong> · Dispositivos detectados: <strong>{data.devices.length}</strong></div>
          {data.devices.map((d, i) => (
            <div key={i}>
              [{d.backend.toUpperCase()}] {d.name} {d.physical ? '(Físico)' : '(Fixture QA)'}
              {d.mixChannels ? ` · ${d.mixChannels}ch @ ${d.mixSampleRate} Hz` : d.inputChannels ? ` · ${d.inputChannels}ch` : ''}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
