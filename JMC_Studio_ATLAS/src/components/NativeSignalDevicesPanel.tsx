/**
 * JMC SIGNAL CORE — Native WASAPI / ASIO / Multichannel Capture Configuration Panel inside HardwareModal.
 * Configures the active backend, physical device, sample rate, buffer size, format, and armed input channels
 * directly consumed by the main REC / STOP transport in App.tsx.
 */
import { useEffect, useState } from 'react';
import type { HardwareSettings } from '../types/studio';
import { getSignalDevices, type SignalDevicesResponse } from '../utils/signalCoreClient';

interface NativeSignalDevicesPanelProps {
  settings: HardwareSettings;
  onUpdateSettings: (patch: Partial<HardwareSettings>) => void;
}

const DEFAULT_CHANNELS = [1, 2];

export function NativeSignalDevicesPanel({ settings, onUpdateSettings }: NativeSignalDevicesPanelProps) {
  const [data, setData] = useState<SignalDevicesResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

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
      ...(data?.devices ?? []).map((d) => d.inputChannels || d.mixChannels || 0)
    )
  );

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
          <span>Motor de captura (REC)</span>
          <select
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
                  aria-label="Buffer nativo"
                  value={bufferFrames}
                  onChange={(e) => onUpdateSettings({ bufferSizeSamples: Number(e.target.value) })}
                  className="h-8 px-2 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5] flex-1"
                >
                  <option value={64}>64 smp</option>
                  <option value={128}>128 smp</option>
                  <option value={256}>256 smp</option>
                  <option value={512}>512 smp</option>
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
