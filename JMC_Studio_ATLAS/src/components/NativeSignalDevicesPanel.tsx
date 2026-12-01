/**
 * JMC SIGNAL CORE — Native WASAPI / ASIO / Multichannel Capture Configuration Panel inside HardwareModal.
 * Configures the active backend, physical device, sample rate, buffer size, format, and armed input channels
 * directly consumed by the main REC / STOP transport in App.tsx.
 */
import { useEffect, useState } from 'react';
import type { HardwareSettings } from '../types/studio';
import { getSignalDevices, getNativeWorkspaceStatus, type NativeWorkspaceStatus, type NativeMonitorProfile, type SignalDevicesResponse } from '../utils/signalCoreClient';

export type NativeMonitorPhase='off'|'opening'|'active'|'closing'|'error';
export type NativeMonitorAction=(action:'start'|'stop',profile?:NativeMonitorProfile,channel?:number)=>Promise<void>;
interface NativeSignalDevicesPanelProps {
  settings: HardwareSettings;
  onUpdateSettings: (patch: Partial<HardwareSettings>) => void;
  nativeMonitorPhase?: NativeMonitorPhase;
  onNativeMonitoring?: NativeMonitorAction;
}

const DEFAULT_CHANNELS = [1, 2];

export function NativeSignalDevicesPanel({ settings, onUpdateSettings, nativeMonitorPhase='off', onNativeMonitoring }: NativeSignalDevicesPanelProps) {
  const [data, setData] = useState<SignalDevicesResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [runtime,setRuntime]=useState<NativeWorkspaceStatus|null>(null);
  const [monitorChannel,setMonitorChannel]=useState(1);

  const backend = settings.audioDriverBackend ?? 'webaudio';
  const sampleRate = settings.sampleRatePreferred ?? 48000;
  const bufferFrames = settings.bufferSizeSamples ?? 128;
  const format = settings.nativeFormat ?? 'float32';
  const armed = settings.nativeArmedChannels?.length ? settings.nativeArmedChannels : DEFAULT_CHANNELS;

  const isQaMode =
    typeof window !== 'undefined' &&
    (window.location.search.includes('qa=1') || Boolean((window as unknown as Record<string, unknown>).__JMC_QA_MODE__));

  async function probe() {
    setBusy(true);
    setError('');
    try {
      const res = await getSignalDevices();
      setData(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo consultar jmc-signal-engine.');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void probe();
    let mounted=true, pending=false;
    async function refresh(){
      if(pending)return;pending=true;
      try{const next=await getNativeWorkspaceStatus();if(mounted)setRuntime(next);}
      catch{if(mounted)setRuntime(null);}
      finally{pending=false;}
    }
    void refresh();const timer=setInterval(()=>void refresh(),1500);
    return()=>{mounted=false;clearInterval(timer);};
  }, []);

  function toggleChannel(ch: number) {
    const next = armed.includes(ch) ? armed.filter((c) => c !== ch) : [...armed, ch].sort((a, b) => a - b);
    if (next.length === 0) return;
    onUpdateSettings({ nativeArmedChannels: next });
  }

  const selectedDevice=(data?.devices??[]).find(d=>d.id===settings.nativeAudioDeviceId && d.physical);
  const knownChannels=selectedDevice?.inputChannels||selectedDevice?.mixChannels||0;
  // ASIO registry enumeration does not report channel count until the driver is opened.
  // Unknown is not eight channels: allow the supported selection range and validate on open.
  const maxCh=Math.min(32,runtime?.profile?.inputChannels||knownChannels||32);
  const deviceBusy=Boolean(runtime?.owner)||nativeMonitorPhase!=='off';
  const switching=nativeMonitorPhase==='opening'||nativeMonitorPhase==='closing';
  const canStart=Boolean(runtime?.enabled&&onNativeMonitoring&&!deviceBusy&&monitorChannel>=1&&monitorChannel<=maxCh&&(backend==='asio'&&settings.nativeAudioDeviceId||backend==='synthetic'&&isQaMode));
  async function changeMonitoring(action:'start'|'stop'){
    if(!onNativeMonitoring)return;
    setError('');
    try{
      await onNativeMonitoring(action,action==='start'?{backend:backend==='synthetic'?'synthetic':'asio',device:settings.nativeAudioDeviceId||undefined,sampleRate,blockFrames:bufferFrames,outputFirst:0,...(backend==='synthetic'?{inputChannels:knownChannels||2}:{})}:undefined,monitorChannel-1);
      setRuntime(await getNativeWorkspaceStatus());
    }catch(e){setError(e instanceof Error?e.message:String(e));}
  }

  return (
    <div style={{ marginTop: '12px', padding: '10px', border: '1px solid rgba(255,255,255,0.14)', borderRadius: '8px', fontSize: '12px', display: 'grid', gap: '8px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <strong>SIGNAL CORE Nativo (WASAPI / ASIO / Multicanal)</strong>
        <button
          type="button"
          disabled={busy}
          onClick={() => void probe()}
          style={{ padding: '4px 10px', borderRadius: '5px', border: '1px solid rgba(255,255,255,0.2)', cursor: 'pointer' }}
        >
          {busy ? 'Consultando…' : 'Detectar interfaces nativas'}
        </button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '8px' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
          <span>Motor solicitado de captura (REC)</span>
          <select
            disabled={deviceBusy}
            aria-label="Backend de captura nativa"
            value={backend}
            onChange={(e) =>
              onUpdateSettings({
                audioDriverBackend: e.target.value as HardwareSettings['audioDriverBackend'],
                nativeAudioDeviceId: '',
              })
            }
            className="h-8 px-2 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5]"
          >
            <option value="webaudio">WebAudio / MediaRecorder (Estándar)</option>
            <option value="wasapi_shared">WASAPI Shared (Windows)</option>
            <option value="wasapi_exclusive">WASAPI Exclusive (MMCSS Pro Audio)</option>
            <option value="asio">ASIO x64 (Multicanal Baja Latencia)</option>
            {(isQaMode || backend === 'synthetic') && (
              <option value="synthetic">QA Synthetic Fixture (Solo Pruebas)</option>
            )}
          </select>
        </label>

        {backend !== 'webaudio' && (
          <>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
              <span>Interfaz nativa</span>
              <select
                disabled={deviceBusy}
                aria-label="Interfaz nativa SIGNAL CORE"
                value={settings.nativeAudioDeviceId ?? ''}
                onChange={(e) => onUpdateSettings({ nativeAudioDeviceId: e.target.value })}
                className="h-8 px-2 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5]"
              >
                <option value="">Predeterminada del backend</option>
                {(data?.devices ?? [])
                  .filter((d) => {
                    if (backend === 'synthetic') return !d.physical && isQaMode;
                    if (!d.physical) return false;
                    if (backend === 'asio') return d.backend === 'asio';
                    return d.backend === 'wasapi' && d.flow === 'capture';
                  })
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
                disabled={deviceBusy}
                aria-label="Sample Rate nativo"
                value={sampleRate}
                onChange={(e) => onUpdateSettings({ sampleRatePreferred: Number(e.target.value) })}
                className="h-8 px-2 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5]"
              >
                <option value={44100}>44.1 kHz</option>
                <option value={48000}>48 kHz</option>
                <option value={96000}>96 kHz</option>
              </select>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
              <span>Buffer / Formato</span>
              <div style={{ display: 'flex', gap: '4px' }}>
                <select
                  disabled={deviceBusy}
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
                  disabled={deviceBusy}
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
          </>
        )}
      </div>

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
                  disabled={deviceBusy}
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
              Modo exclusivo ({backend.toUpperCase()}): no puede abrirse simultáneamente con otro cliente exclusivo en el mismo dispositivo. Sin fallback silencioso.
            </p>
          )}
        </div>
      )}

      <div role="status" className="rounded border border-[#2B303B] p-2 text-xs">
        <strong>Estado real del dispositivo</strong>
        {!runtime ? <div>Estado no disponible.</div> : runtime.profile && runtime.state==='active' ?
          <div>{runtime.profile.backend} · {runtime.profile.sampleRate} Hz · {runtime.profile.blockFrames} muestras · {runtime.profile.inputChannels} IN / {runtime.profile.outputChannels} OUT</div> :
          runtime.owner ? <div>Ocupado: {runtime.owner.kind==='capture'?'captura nativa':'sesión nativa'}.</div> :
          <div>Sin sesión nativa activa. Seleccionar un driver no significa que esté abierto.</div>}
        {runtime?.lastError && <div className="text-red-400">{runtime.lastError}</div>}
        {backend==='asio'&&!runtime?.enabled && <div>ASIO: captura nativa. Monitoreo bidireccional en validación técnica; aún no habilitado.</div>}
        {backend!=='webaudio'&&!knownChannels&&<div>El número real de entradas se confirma al abrir el driver.</div>}
      </div>
      {onNativeMonitoring&&(runtime?.enabled||nativeMonitorPhase!=='off')&&(
        <section className="rounded border border-[#2B303B] p-3 grid gap-2" aria-label="Validación de monitoreo ASIO">
          <strong>Monitoreo nativo · Validación técnica</strong>
          <span>Selecciona el driver ASIO y una entrada mono. Salida física 1/2. Usa la pista de audio armada con IN/AUTO; VSTi en sus pistas MIDI.</span>
          <label>Entrada de monitoreo <select aria-label="Entrada mono de monitoreo ASIO" disabled={deviceBusy} value={monitorChannel} onChange={e=>setMonitorChannel(Number(e.target.value))}>
            {Array.from({length:maxCh},(_,i)=><option key={i+1} value={i+1}>In {i+1}</option>)}
          </select></label>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="atlas-btn-primary" data-testid="native-monitor-start" disabled={!canStart||switching} onClick={()=>void changeMonitoring('start')}>Activar monitoreo nativo</button>
            <button type="button" data-testid="native-monitor-stop" disabled={switching||(nativeMonitorPhase==='off'&&runtime?.owner?.kind!=='native-workspace')} onClick={()=>void changeMonitoring('stop')}>Cerrar monitoreo nativo</button>
          </div>
          <span role="status">Estado de la transición: {nativeMonitorPhase}</span>
          {runtime?.profile&&<span>Latencia informada por driver: entrada {runtime.profile.inputLatencyFrames>=0?((runtime.profile.inputLatencyFrames/runtime.profile.sampleRate)*1000).toFixed(2)+' ms':'no informada'} · salida {runtime.profile.outputLatencyFrames>=0?((runtime.profile.outputLatencyFrames/runtime.profile.sampleRate)*1000).toFixed(2)+' ms':'no informada'}. No incluye procesamiento ni mide latencia física total.</span>}
          <span>Durante esta validación se liberan cámara/micrófono y se suspende el audio del navegador. Grabación, reproducción audiovisual y exportación se habilitan al cerrar.</span>
        </section>
      )}
      {error && <p role="alert" style={{ color: '#f87171', margin: '2px 0' }}>{error}</p>}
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
