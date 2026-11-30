/**
 * JMC SIGNAL CORE — Native WASAPI / ASIO / WinMM / Media Foundation device inspector inside HardwareModal.
 */
import { useState } from 'react';
import { getSignalDevices, type SignalDevicesResponse } from '../utils/signalCoreClient';

export function NativeSignalDevicesPanel() {
  const [data, setData] = useState<SignalDevicesResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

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

  return (
    <div style={{ marginTop: '12px', padding: '10px', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '8px', fontSize: '12px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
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
      {error && <p style={{ color: '#f87171', margin: '4px 0' }}>{error}</p>}
      {data && (
        <div style={{ display: 'grid', gap: '4px', maxHeight: '140px', overflowY: 'auto' }}>
          <div>Plataforma: <strong>{data.platform}</strong> · Dispositivos: <strong>{data.devices.length}</strong></div>
          {data.devices.map((d, i) => (
            <div key={i} style={{ opacity: 0.9 }}>
              [{d.backend.toUpperCase()}] {d.name} {d.physical ? '(Físico)' : '(Simulado QA)'}
              {d.mixChannels ? ` · ${d.mixChannels}ch @ ${d.mixSampleRate} Hz` : d.inputChannels ? ` · ${d.inputChannels}ch` : ''}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
