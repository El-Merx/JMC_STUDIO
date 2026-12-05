import {readAudioPrecision,saveAudioPrecision,audioPrecisionDefaults,type AudioPrecision} from '../audio/audioPrecision';
import {saveHardware} from "../utils/desktopU1.mjs";
import { detectCameraSourceKind, resolveVideoDeviceLatencyMs } from '../utils/avAlign';
import { useState } from 'react';
import { NativeSignalDevicesPanel } from './NativeSignalDevicesPanel';
import { MidiLivePanel } from './MidiLivePanel';
import { StorageManagerPanel } from './StorageManagerPanel';
import { StudioGuideContent } from './StudioGuideModal';
import { SignalTracePanel } from './SignalTracePanel';
import {
  Activity,
  AlertTriangle,
  BookOpen,
  Camera,
  HardDrive,
  Headphones,
  Loader2,
  Mic,
  Music2,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  DeviceLists,
  HardwareSettings,
  InputChannelMode,
} from '../types/studio';
import type { PulseCalibrationResult } from '../utils/latencyCalibrator';
import { VuMeter } from './VuMeter';

interface HardwareModalProps {
  open: boolean;
  devices: DeviceLists;
  settings: HardwareSettings;
  supportsOutputRouting: boolean;
  permissionError: string | null;
  hasLiveStream: boolean;
  inputClipping: boolean;
  recordingActive?: boolean;
  onBeforeDriverSwitch?: () => void;
  onClose: () => void;
  onUpdateSettings: (patch: Partial<HardwareSettings>) => void;
  onRequestPermissions: () => void;
  onRefreshDevices: () => void;
  onInputClipChange: (clip: boolean) => void;
  onRunLatencyCalibration: () => Promise<PulseCalibrationResult | null>;
}

type HardwareTab = 'audio' | 'midi' | 'trace' | 'storage' | 'guide';

export function HardwareModal({
  open,
  devices,
  settings,
  supportsOutputRouting,
  permissionError,
  hasLiveStream,
  inputClipping,
  recordingActive = false,
  onBeforeDriverSwitch,
  onClose,
  onUpdateSettings,
  onRequestPermissions,
  onRefreshDevices,
  onInputClipChange,
  onRunLatencyCalibration,
}: HardwareModalProps) {
  const [activeTab, setActiveTab] = useState<HardwareTab>('audio');
  const [precision,setPrecision]=useState<AudioPrecision>(readAudioPrecision);
  const [precisionMessage,setPrecisionMessage]=useState('');
  const [calibrating, setCalibrating] = useState(false);
  const [calibrationFeedback, setCalibrationFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  if (!open) return null;

  const toggleMusicMode = (enabled: boolean) => {
    if (enabled) {
      onUpdateSettings({
        musicMode: true,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      });
    } else {
      onUpdateSettings({
        musicMode: false,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      });
    }
  };

  const handleCalibratePulse = async () => {
    setCalibrating(true);
    setCalibrationFeedback(null);
    try {
      const result = await onRunLatencyCalibration();
      if (result) {
        onUpdateSettings({ recordingLatencyCompMs: result.latencyMs });
        setCalibrationFeedback({
          ok: true,
          text: `Calibrado automáticamente a ${result.latencyMs} ms (señal ${Math.round(
            result.confidence * 100
          )}%).`,
        });
      } else {
        setCalibrationFeedback({
          ok: false,
          text: 'No se detectó el pulso de retorno. Acerca los audífonos o parlantes al micrófono, sube un poco el volumen y vuelve a probar.',
        });
      }
    } catch {
      setCalibrationFeedback({
        ok: false,
        text: 'Activa tu micrófono primero para ejecutar el test de pulso.',
      });
    } finally {
      setCalibrating(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="hardware-modal-title"
      data-testid="hardware-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-[2px] p-4"
    >
      <div className="w-full max-w-2xl bg-[#121419] border border-[#303540] rounded-lg shadow-[0_24px_64px_rgba(0,0,0,0.85)] overflow-hidden flex flex-col max-h-[88vh]">
        <div className="jmc-divider h-[5px] w-full shrink-0" aria-hidden="true" />

        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-[#252932] studio-header-bar shrink-0">
          <div>
            <h2
              id="hardware-modal-title"
              className="font-display text-sm font-bold uppercase tracking-wider text-white"
            >
              Centro de Configuración · Dispositivos y Estudio
            </h2>
            <p className="text-xs text-[#9CA3AF] mt-0.5">
              Audio profesional, cámaras, controladores MIDI LIVE, almacenamiento multiunidad y guía
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar configuración de dispositivos"
            className="p-1.5 rounded text-[#9CA3AF] hover:text-white hover:bg-[#1E222B]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tab Bar */}
        <div role="tablist" aria-label="Secciones de configuración" className="flex items-center gap-1 px-4 py-2 bg-[#0D0F14] border-b border-[#252932] shrink-0 overflow-x-auto">
          {[
            { id: 'audio' as HardwareTab, label: 'Audio y Cámaras', icon: Mic },
            { id: 'midi' as HardwareTab, label: 'MIDI LIVE', icon: Music2 },
            { id: 'trace' as HardwareTab, label: 'SIGNAL TRACE', icon: Activity },
            { id: 'storage' as HardwareTab, label: 'Almacenamiento', icon: HardDrive },
            { id: 'guide' as HardwareTab, label: 'Guía / Ayuda', icon: BookOpen },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`hardware-tab-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                className={`px-3 py-1.5 rounded text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                  active
                    ? 'bg-jmc-accent text-[#090A0C]'
                    : 'bg-[#161922] text-[#A1A1AA] hover:text-white border border-[#262B36]'
                }`}
              >
                <Icon className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 overflow-y-auto flex-1">
          {activeTab === 'audio' && <>
          {/* Permission Status / Error Banner */}
          {permissionError && (
            <div className="p-3 rounded bg-[#2B1214] border border-[#EF4444]/55 text-xs text-[#FECACA] flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-[#EF4444] shrink-0 mt-0.5" />
              <div className="flex-1">
                <p className="font-semibold text-white mb-1">
                  Acceso a cámara o micrófono requerido
                </p>
                <p className="leading-relaxed">{permissionError}</p>
                <button
                  type="button"
                  onClick={onRequestPermissions}
                  className="mt-2 px-3 py-1.5 rounded-sm bg-[#EF4444] hover:bg-[#DC2626] text-white font-bold transition-colors"
                >
                  Autorizar cámara y micrófono
                </button>
              </div>
            </div>
          )}

          {!hasLiveStream && !permissionError && (
            <div className="p-3 rounded bg-[#161922] border border-[#2F3542] flex items-center justify-between gap-3">
              <p className="text-xs text-[#D4D4D8]">
                Conecta tu cámara y micrófono para previsualizar el encuadre y calibrar la latencia real.
              </p>
              <button
                type="button"
                onClick={onRequestPermissions}
                className="px-3 py-1.5 rounded-sm text-xs font-bold bg-jmc-accent hover:bg-jmc-accent-hover text-[#090A0C] whitespace-nowrap shrink-0"
              >
                Activar dispositivos
              </button>
            </div>
          )}

          {/* Device Selectors */}
          <div className="space-y-3">
            <div>
              <label
                htmlFor="camera-device-select"
                className="flex items-center gap-1.5 text-xs font-medium text-[#D4D4D8] mb-1.5"
              >
                <Camera className="w-3.5 h-3.5 text-jmc-accent" aria-hidden="true" />
                <span>Cámara (Webcam / Capturadora)</span>
              </label>
              <select
                id="camera-device-select"
                value={settings.videoDeviceId}
                onChange={(e) =>
                  onUpdateSettings({ videoDeviceId: e.target.value })
                }
                className="w-full h-9 px-3 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5] focus:outline-none focus:border-jmc-accent"
              >
                <option value="">Cámara predeterminada del sistema</option>
                {devices.cameras.map((cam, idx) => (
                  <option key={cam.deviceId || idx} value={cam.deviceId}>
                    {cam.label || `Cámara ${idx + 1}`}
                  </option>
                ))}
              </select>
              {(() => {
                const selectedCam = devices.cameras.find((c) => c.deviceId === settings.videoDeviceId) ?? devices.cameras[0];
                const camKey = settings.videoDeviceId?.trim() || '__default__';
                const camLabel = selectedCam?.label || '';
                const kind = detectCameraSourceKind(camLabel);
                const kindLabel = kind === 'scrcpy' ? 'SCRCPY / Móvil' : kind === 'obs_virtual' ? 'OBS Virtual Camera' : 'Cámara física';
                const currentMs = resolveVideoDeviceLatencyMs(settings.videoDeviceId, camLabel, settings.videoLatencyByDeviceMs);
                const setCamLatency = (ms: number) => {
                  const clamped = Math.max(-500, Math.min(1000, Math.round(ms)));
                  onUpdateSettings({
                    videoLatencyByDeviceMs: {
                      ...(settings.videoLatencyByDeviceMs ?? {}),
                      [camKey]: clamped,
                    },
                  });
                };
                return (
                  <div className="mt-2 p-2.5 rounded bg-[#0B0D11] border border-[#252B37] space-y-1.5" data-testid="camera-latency-comp">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[#D4D4D8] font-medium">
                        Compensación de retraso de imagen · <span className="text-jmc-accent">{kindLabel}</span>
                      </span>
                      <output className="font-mono text-xs text-white">{currentMs >= 0 ? `+${currentMs}` : currentMs} ms</output>
                    </div>
                    <input
                      type="range"
                      aria-label="Compensación de retraso de imagen por cámara (ms)"
                      min={0}
                      max={400}
                      step={5}
                      value={Math.max(0, Math.min(400, currentMs))}
                      onChange={(e) => setCamLatency(Number(e.target.value))}
                      className="w-full accent-jmc-accent"
                    />
                    <div className="flex flex-wrap items-center gap-1 text-[10px]">
                      <button type="button" onClick={() => setCamLatency(0)} className="px-1.5 py-0.5 rounded bg-[#161B24] border border-[#2D3545] text-[#CBD5E1] hover:text-white">0 ms</button>
                      <button type="button" onClick={() => setCamLatency(45)} className="px-1.5 py-0.5 rounded bg-[#161B24] border border-[#2D3545] text-[#CBD5E1] hover:text-white">Física (45 ms)</button>
                      <button type="button" onClick={() => setCamLatency(100)} className="px-1.5 py-0.5 rounded bg-[#161B24] border border-[#2D3545] text-[#CBD5E1] hover:text-white">OBS Virtual (100 ms)</button>
                      <button type="button" onClick={() => setCamLatency(140)} className="px-1.5 py-0.5 rounded bg-[#161B24] border border-[#2D3545] text-[#CBD5E1] hover:text-white">SCRCPY (140 ms)</button>
                      <span className="text-[#8C95A6] ml-auto">Solo adelanta imagen; no altera el audio.</span>
                    </div>
                  </div>
                );
              })()}
            </div>

            <div>
              <label
                htmlFor="audio-input-select"
                className="flex items-center gap-1.5 text-xs font-medium text-[#D4D4D8] mb-1.5"
              >
                <Mic className="w-3.5 h-3.5 text-jmc-accent" aria-hidden="true" />
                <span>Entrada de Audio (Interfaz / Micrófono USB)</span>
              </label>
              <select
                id="audio-input-select"
                value={settings.audioInputDeviceId}
                onChange={(e) =>
                  onUpdateSettings({ audioInputDeviceId: e.target.value })
                }
                className="w-full h-9 px-3 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5] focus:outline-none focus:border-jmc-accent"
              >
                <option value="">Micrófono predeterminado del sistema</option>
                {devices.audioInputs.map((mic, idx) => (
                  <option key={mic.deviceId || idx} value={mic.deviceId}>
                    {mic.label || `Entrada de audio ${idx + 1}`}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label
                  htmlFor="audio-output-select"
                  className="flex items-center gap-1.5 text-xs font-medium text-[#D4D4D8]"
                >
                  <Headphones className="w-3.5 h-3.5 text-jmc-accent" aria-hidden="true" />
                  <span>Salida de Audio / Audífonos</span>
                </label>
                {!supportsOutputRouting && (
                  <span className="text-[11px] text-[#8C95A6]">
                    Controlado por el sistema operativo en este navegador
                  </span>
                )}
              </div>
              <select
                id="audio-output-select"
                disabled={!supportsOutputRouting}
                value={settings.audioOutputDeviceId}
                onChange={(e) =>
                  onUpdateSettings({ audioOutputDeviceId: e.target.value })
                }
                className="w-full h-9 px-3 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5] disabled:opacity-50 focus:outline-none focus:border-jmc-accent"
              >
                <option value="">Salida predeterminada del sistema</option>
                {devices.audioOutputs.map((out, idx) => (
                  <option key={out.deviceId || idx} value={out.deviceId}>
                    {out.label || `Salida de audio ${idx + 1}`}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="channel-mode-select"
                className="block text-xs font-medium text-[#D4D4D8] mb-1.5"
              >
                Modo de canal de entrada (Interfaces multicanal)
              </label>
              <select
                id="channel-mode-select"
                value={settings.channelMode}
                onChange={(e) =>
                  onUpdateSettings({
                    channelMode: e.target.value as InputChannelMode,
                  })
                }
                className="w-full h-9 px-3 rounded bg-[#0B0D11] border border-[#2B303B] text-xs text-[#F4F4F5] focus:outline-none focus:border-jmc-accent"
              >
                <option value="stereo">Estéreo (Canales 1 + 2 independientes)</option>
                <option value="mono_left">Mono — Canal 1 / Izquierdo (centrado)</option>
                <option value="mono_right">Mono — Canal 2 / Derecho (centrado)</option>
                <option value="mono_sum">Mono — Suma L+R (centrado)</option>
              </select>
            </div>
          </div>

          {/* Live Input VU Meter */}
          <div className="p-3.5 rounded bg-[#0B0D11] border border-[#252932]">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-medium text-[#D4D4D8]">
                Nivel de entrada en tiempo real (VU Meter)
              </span>
              <span
                className={`text-xs font-mono-tabular font-bold ${
                  inputClipping
                    ? 'text-[#EF4444]'
                    : hasLiveStream
                    ? 'text-[#84CC16]'
                    : 'text-[#6B7280]'
                }`}
              >
                {inputClipping
                  ? 'SATURACIÓN (CLIP)'
                  : hasLiveStream
                  ? 'Señal nominal'
                  : 'Sin señal activa'}
              </span>
            </div>
            <VuMeter
              mode="input"
              orientation="horizontal"
              stereo
              width={480}
              height={18}
              className="w-full h-4.5"
              onClipChange={onInputClipChange}
            />
            <div className="flex items-center justify-between text-[10px] font-mono-tabular text-[#71717A] mt-1.5">
              <span>-54 dB</span>
              <span>-24 dB</span>
              <span>-12 dB</span>
              <span>-6 dB</span>
              <span className="text-[#EF4444]">0 dB</span>
            </div>
          </div>

          <div className="p-3.5 rounded bg-[#0B0D11] border border-[#252932] space-y-2.5 text-xs">
            <strong>SIGNAL · Precisión de audio</strong>
            <p className="text-[#9CA3AF]">Preferencias locales. Guarda, cierra el estudio y ábrelo otra vez para aplicarlas. Recalibra la latencia antes de grabar. No cambian tus proyectos.</p>
            <div className="grid grid-cols-2 gap-2">
              <label>Perfil de latencia<select className="w-full bg-[#181B23] p-2" value={precision.profile} onChange={e=>setPrecision(p=>({...p,profile:e.target.value as AudioPrecision['profile']}))}><option value="interactive">Baja latencia (P2.1)</option><option value="balanced">Equilibrado (40 ms solicitados)</option><option value="stable">Estable (playback)</option></select></label>
              <label>Frecuencia solicitada<select className="w-full bg-[#181B23] p-2" value={precision.rate} onChange={e=>setPrecision(p=>({...p,rate:Number(e.target.value) as AudioPrecision['rate']}))}><option value={0}>Automática</option><option value={44100}>44,1 kHz</option><option value={48000}>48 kHz</option><option value={96000}>96 kHz</option></select></label>
              <label>Canales de entrada<select className="w-full bg-[#181B23] p-2" value={precision.channels} onChange={e=>setPrecision(p=>({...p,channels:Number(e.target.value) as AudioPrecision['channels']}))}><option value={18}>Multicanal (hasta 18)</option><option value={2}>Estéreo (solo 1/2)</option></select></label>
              <label>Margen antes del máster<select className="w-full bg-[#181B23] p-2" value={precision.headroom} onChange={e=>setPrecision(p=>({...p,headroom:Number(e.target.value) as AudioPrecision['headroom']}))}><option value={0}>Original (0 dB)</option><option value={-6}>−6 dB</option><option value={-12}>−12 dB</option></select></label>
            </div>
            <p className="text-[#9CA3AF]">Si usas entradas superiores a 2, conserva Multicanal. El margen modifica el nivel y la respuesta del compresor. Comprueba la frecuencia y latencia reales en Diagnóstico.</p>
            <div className="flex gap-2"><button type="button" className="px-3 py-2 bg-jmc-accent/15 border border-jmc-accent/55 rounded" onClick={()=>setPrecisionMessage(saveAudioPrecision(precision)?'Guardado. Reinicia ATLAS y calibra.':'No se pudieron guardar las preferencias.')}>Guardar preferencias</button><button type="button" className="px-3 py-2 border border-[#414A55] rounded" onClick={()=>{setPrecision({...audioPrecisionDefaults,profile:'interactive'});setPrecisionMessage('Configuración de hardware similar a P2.1. Guarda para aplicarla.');}}>Hardware original</button></div>
            {precisionMessage&&<p role="status">{precisionMessage}</p>}
          </div>
          {/* Overdub Latency Auto-Compensation + Automatic Pulse Loopback Calibration */}
          <div className="p-3.5 rounded bg-[#0B0D11] border border-[#252932] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <span className="block text-xs font-semibold text-white">
                  Compensación y calibración de latencia (Overdub)
                </span>
                <span className="block text-[11px] text-[#9CA3AF] mt-0.5">
                  Emite un pulso breve para medir el retardo real de tu tarjeta de sonido y micrófono.
                </span>
              </div>
              <span className="font-mono-tabular text-xs font-bold text-jmc-accent shrink-0">
                {settings.recordingLatencyCompMs} ms
              </span>
            </div>
            <div className="flex items-center gap-2.5">
              <input
                type="range"
                min={0}
                max={300}
                step={5}
                value={settings.recordingLatencyCompMs}
                onChange={(e) =>
                  onUpdateSettings({
                    recordingLatencyCompMs: Number(e.target.value),
                  })
                }
                aria-label="Compensación de latencia al grabar en milisegundos"
                className="studio-slider flex-1"
              />
              <button
                type="button"
                onClick={() => onUpdateSettings({ recordingLatencyCompMs: 65 })}
                className="px-2 py-1 rounded-sm text-[11px] font-medium bg-[#181B23] hover:bg-[#232834] text-[#D4D4D8] border border-[#2D3340] whitespace-nowrap"
              >
                Base (65 ms)
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                disabled={calibrating || !hasLiveStream}
                onClick={() => void handleCalibratePulse()}
                className="h-8 px-3 flex items-center gap-1.5 rounded-sm text-xs font-bold bg-jmc-accent/15 hover:bg-jmc-accent/25 text-jmc-accent border border-jmc-accent/55 disabled:opacity-40 transition-colors"
              >
                {calibrating ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Activity className="w-3.5 h-3.5" />
                )}
                <span>
                  {calibrating
                    ? 'Midiendo pulso de retorno...'
                    : 'Calibrar latencia (Test de pulso)'}
                </span>
              </button>
              {!hasLiveStream && (
                <span className="text-[11px] text-[#8C95A6]">
                  Activa el micrófono arriba para calibrar
                </span>
              )}
            </div>

            {calibrationFeedback && (
              <p
                className={`text-[11px] rounded-sm px-2.5 py-1.5 border ${
                  calibrationFeedback.ok
                    ? 'bg-[#121D0E] border-[#84CC16]/45 text-[#BEF264]'
                    : 'bg-[#261415] border-[#EF4444]/45 text-[#FCA5A5]'
                }`}
              >
                {calibrationFeedback.text}
              </p>
            )}
          </div>

          {/* Pure Music Audio Mode */}
          <div className="p-3.5 rounded bg-[#0B0D11] border border-[#252932] space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <ShieldCheck
                  className="w-4 h-4 text-[#84CC16] shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <div>
                  <span className="block text-xs font-semibold text-white">
                    Modo Música / Audio Puro (Recomendado)
                  </span>
                  <span className="block text-[11px] text-[#9CA3AF] mt-0.5 leading-relaxed">
                    Desactiva cancelación de eco, supresión de ruido y ganancia automática para capturar instrumentos y voces sin artefactos.
                  </span>
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.musicMode}
                aria-label="Activar Modo Música Audio Puro"
                onClick={() => toggleMusicMode(!settings.musicMode)}
                className={`relative w-10 h-5.5 rounded-sm transition-colors shrink-0 border ${
                  settings.musicMode
                    ? 'bg-[#84CC16] border-[#A3E635]'
                    : 'bg-[#232730] border-[#343A47]'
                }`}
              >
                <span
                  className={`block w-4 h-4 rounded-sm bg-[#090A0C] transition-transform ${
                    settings.musicMode ? 'translate-x-5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>

            {!settings.musicMode && (
              <div className="pt-2 border-t border-[#222630] grid grid-cols-1 sm:grid-cols-3 gap-2">
                <label className="flex items-center gap-2 text-xs text-[#D4D4D8] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.echoCancellation}
                    onChange={(e) =>
                      onUpdateSettings({ echoCancellation: e.target.checked })
                    }
                    className="rounded-sm border-[#384152] bg-[#14171C] accent-jmc-accent"
                  />
                  <span>Cancelación de eco</span>
                </label>
                <label className="flex items-center gap-2 text-xs text-[#D4D4D8] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.noiseSuppression}
                    onChange={(e) =>
                      onUpdateSettings({ noiseSuppression: e.target.checked })
                    }
                    className="rounded-sm border-[#384152] bg-[#14171C] accent-jmc-accent"
                  />
                  <span>Supresión de ruido</span>
                </label>
                <label className="flex items-center gap-2 text-xs text-[#D4D4D8] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.autoGainControl}
                    onChange={(e) =>
                      onUpdateSettings({ autoGainControl: e.target.checked })
                    }
                    className="rounded-sm border-[#384152] bg-[#14171C] accent-jmc-accent"
                  />
                  <span>Ganancia automática</span>
                </label>
              </div>
            )}
          </div>
          <NativeSignalDevicesPanel
            settings={settings}
            recordingActive={recordingActive}
            onBeforeDriverSwitch={onBeforeDriverSwitch}
            onUpdateSettings={onUpdateSettings}
          />
          </>}
          {activeTab === 'midi' && <MidiLivePanel />}
          {activeTab === 'trace' && <SignalTracePanel />}
          {activeTab === 'storage' && <StorageManagerPanel />}
          {activeTab === 'guide' && <StudioGuideContent compact />}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-5 py-3 border-t border-[#252932] bg-[#0E1015] shrink-0">
          <button
            type="button"
            onClick={onRefreshDevices}
            className="flex items-center gap-1.5 text-xs text-[#A1A1AA] hover:text-white transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Actualizar lista</span>
          </button>
          <button
            type="button"
            onClick={()=>{if(saveHardware(settings)){onClose();}else window.alert("No se pudo guardar el perfil de dispositivos.");}}
            className="px-4 py-2 rounded font-display text-xs font-bold uppercase tracking-wider bg-jmc-accent hover:bg-jmc-accent-hover text-[#090A0C] transition-colors"
          >
            Guardar dispositivos
          </button>
        </div>
      </div>
    </div>
  );
}
