/**
 * JMC STUDIO · ATLAS 3.5.0 — Unified System Center Workspace (Section 11).
 * Unifies all 10 desktop studio administration areas without floating navigation modals:
 * Audio & Hardware, MIDI, Cameras & Video, Plugins, Storage, Performance, Diagnostics,
 * Appearance, Updates/Backup, and Version Info. Never fabricates CPU/GPU/DSP/RAM metrics.
 */
import { useEffect, useState } from 'react';
import {
  Activity,
  Camera,
  Cpu,
  Download,
  HardDrive,
  Info,
  Mic,
  Music2,
  Palette,
  Plug,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import type {
  DeviceLists,
  HardwareSettings,
  MetronomeSettings,
  TrackState,
  TransportStatus,
} from '../types/studio';
import type { StudioAudioEngine } from '../audio/StudioAudioEngine';
import { midiLiveService } from '../audio/midiLiveService';
import { NativeSignalDevicesPanel } from './NativeSignalDevicesPanel';
import { MidiLivePanel } from './MidiLivePanel';
import { StorageManagerPanel } from './StorageManagerPanel';
import { SignalTracePanel } from './SignalTracePanel';
import { SignalDiagnostics } from './SignalDiagnostics';
import { OriginPanel } from './OriginPanel';
import { SystemCenter } from './SystemCenter';
import { PluginBrowserDrawer } from './PluginBrowserDrawer';
import { getVst3Catalog, type VstCatalogResponse } from '../utils/vstHostClient';
import { getAudioDeviceStatus, type AtlasAudioDeviceStatus } from '../utils/audioDeviceClient';
import { StudioGuideContent } from './StudioGuideModal';

export type SystemSectionId =
  | 'audio'
  | 'midi'
  | 'video'
  | 'plugins'
  | 'storage'
  | 'performance'
  | 'diagnostics'
  | 'appearance'
  | 'updates'
  | 'version';

interface SystemWorkspaceProps {
  initialSection?: SystemSectionId;
  devices: DeviceLists;
  settings: HardwareSettings;
  supportsOutputRouting: boolean;
  permissionError: string | null;
  onUpdateSettings: (patch: Partial<HardwareSettings>) => void;
  onRequestPermissions: () => void;
  onRefreshDevices: () => void;
  theme: string;
  onChangeTheme: (theme: string) => void;
  startWorkspace: 'home' | 'record';
  onChangeStartWorkspace: (ws: 'home' | 'record') => void;
  sidebarExpanded: boolean;
  onChangeSidebarExpanded: (v: boolean) => void;
  onResetAllLayouts: () => void;
  engine: StudioAudioEngine;
  tracks: TrackState[];
  status: TransportStatus;
  metronome: MetronomeSettings;
  liveStream: MediaStream | null;
  onOpenHardwareModal?: () => void;
  onBackupNow?: () => void;
}

const SECTIONS: { id: SystemSectionId; label: string; icon: typeof Mic }[] = [
  { id: 'audio', label: 'Audio y hardware', icon: Mic },
  { id: 'midi', label: 'Dispositivos MIDI', icon: Music2 },
  { id: 'video', label: 'Cámaras y video', icon: Camera },
  { id: 'plugins', label: 'Plugins VST3 / VSTi', icon: Plug },
  { id: 'storage', label: 'Almacenamiento', icon: HardDrive },
  { id: 'performance', label: 'Rendimiento', icon: Cpu },
  { id: 'diagnostics', label: 'Diagnóstico', icon: Activity },
  { id: 'appearance', label: 'Apariencia', icon: Palette },
  { id: 'updates', label: 'Actualizaciones', icon: ShieldCheck },
  { id: 'version', label: 'Información de versión', icon: Info },
];

export function SystemWorkspace({
  initialSection = 'audio',
  devices,
  settings,
  supportsOutputRouting,
  permissionError,
  onUpdateSettings,
  onRequestPermissions,
  onRefreshDevices,
  theme,
  onChangeTheme,
  startWorkspace,
  onChangeStartWorkspace,
  sidebarExpanded,
  onChangeSidebarExpanded,
  onResetAllLayouts,
  engine,
  tracks,
  status,
  metronome,
  liveStream,
  onOpenHardwareModal,
  onBackupNow,
}: SystemWorkspaceProps) {
  const [section, setSection] = useState<SystemSectionId>(initialSection);
  const [catalog, setCatalog] = useState<VstCatalogResponse | null>(null);
  const [backendStatus, setBackendStatus] = useState<{ version?: string; commit?: string; pid?: number } | null>(null);
  const [deviceStatus, setDeviceStatus] = useState<AtlasAudioDeviceStatus | null>(null);
  const [rtBlockSize, setRtBlockSize] = useState<number>(() => midiLiveService.getSnapshot().blockSize || 128);
  const [diagExportStatus, setDiagExportStatus] = useState<string>('');
  const [autoOpenPluginGui, setAutoOpenPluginGui] = useState<boolean>(() => {
    try {
      return localStorage.getItem('jmc.atlas.autoOpenPluginGui') !== 'false';
    } catch {
      return true;
    }
  });

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    void getVst3Catalog().then(setCatalog).catch(() => {});
    void getAudioDeviceStatus().then((st) => { if (st) setDeviceStatus(st); }).catch(() => {});
    fetch('/api/desktop/status', { headers: { 'x-jmc-studio': '1' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d) setBackendStatus(d); })
      .catch(() => {});
  }, []);

  const sanitizeLabel = (s: unknown) =>
    String(s ?? '')
      .replace(/[A-Za-z]:\\Users\\[^\\]+/gi, '<USER_DIR>')
      .replace(/\/home\/[^/]+/gi, '<USER_DIR>');

  const exportDiagnosticReport = async (format: 'json' | 'txt') => {
    try {
      const liveTrace = await fetch('/api/live/trace', { headers: { 'x-jmc-studio': '1' } })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      const audioDiag = engine.readDiagnostics();
      const liveSnap = midiLiveService.getSnapshot();
      const report = {
        app: 'JMC Studio ATLAS Native Engine',
        version: backendStatus?.version || '3.5.4',
        commit: backendStatus?.commit || import.meta.env.VITE_JMC_COMMIT || 'local',
        generatedAt: new Date().toISOString(),
        audio: {
          contextState: audioDiag.state,
          effectiveSampleRateHz: audioDiag.sampleRate,
          rtSampleRateHz: liveTrace?.sampleRate ?? liveSnap.sampleRate,
          rtBlockSizeFrames: liveTrace?.blockSize ?? rtBlockSize,
          latencyBreakdownMs: {
            audioContextBaseMs: audioDiag.baseLatencyMs,
            audioContextOutputMs: audioDiag.outputLatencyMs,
            rtRingQueueMs: liveTrace?.metrics?.queueLatencyMs ?? liveSnap.queueLatencyMs,
            manualRecordingCompMs: settings.recordingLatencyCompMs,
            note: 'Valores reportados por WebAudio y cola RT; no equivale a calibración loopback física.',
          },
          pcmCaptureEngine: audioDiag.pcm,
          gateDsp: audioDiag.gateDSP,
          musicMode: settings.musicMode,
        },
        realtimeMetrics: liveTrace?.metrics ?? {
          workletUnderruns: liveSnap.workletUnderruns,
          workletOverruns: liveSnap.workletOverruns,
          workletSeqGaps: liveSnap.workletSeqGaps,
          bufferedFrames: liveSnap.bufferedFrames,
          targetFrames: liveSnap.targetFrames,
        },
        midi: {
          webMidiActive: liveSnap.webMidiActive,
          portsConnected: liveSnap.ports.filter((p) => p.connected).map((p) => sanitizeLabel(p.name)),
          eventsReceived: liveTrace?.midiEventsReceived ?? 0,
          eventsDelivered: liveTrace?.midiEventsDelivered ?? 0,
          routes: (liveTrace?.routes ?? []).map((r: Record<string, unknown>) => ({
            trackId: r.trackId,
            monitorMode: r.monitorMode,
            hasVstiStream: r.hasVstiStream,
            vstiPluginName: sanitizeLabel(r.vstiPluginName || ''),
            latencySamples: r.latencySamples ?? 0,
            diagnosis: r.diagnosis,
          })),
        },
        vocalMonitorRoutes: (liveTrace?.audioMonitorRoutes ?? []).map((m: Record<string, unknown>) => ({
          trackId: m.trackId,
          pluginName: sanitizeLabel(m.pluginName || ''),
          monitorMode: m.monitorMode,
          faulted: m.faulted,
          faultReason: sanitizeLabel(m.faultReason || ''),
          latencySamples: m.latencySamples ?? 0,
          blocksProcessed: m.blocksProcessed ?? 0,
        })),
        vstCatalogSummary: {
          totalPlugins: catalog?.plugins?.length ?? 0,
          instruments: (catalog?.plugins ?? []).flatMap((p) => p.classes ?? []).filter((c) => c.instrument).length,
          effects: (catalog?.plugins ?? []).flatMap((p) => p.classes ?? []).filter((c) => !c.instrument).length,
        },
        lastEngineError: sanitizeLabel(liveTrace?.lastEngineError || liveSnap.lastError || ''),
      };

      const content =
        format === 'json'
          ? JSON.stringify(report, null, 2)
          : [
              `JMC STUDIO · ATLAS ${report.version} — INFORME TÉCNICO DE DIAGNÓSTICO`,
              `Fecha: ${report.generatedAt} | Commit: ${report.commit}`,
              '--------------------------------------------------------------------',
              `AudioContext: ${report.audio.contextState} @ ${report.audio.effectiveSampleRateHz ?? 'N/D'} Hz`,
              `Motor RT: ${report.audio.rtSampleRateHz} Hz · Bloque ${report.audio.rtBlockSizeFrames} frames`,
              `Latencia desglosada: Base=${report.audio.latencyBreakdownMs.audioContextBaseMs ?? 'N/D'} ms | Salida=${report.audio.latencyBreakdownMs.audioContextOutputMs ?? 'N/D'} ms | Cola RT=${report.audio.latencyBreakdownMs.rtRingQueueMs} ms | Comp. manual=${report.audio.latencyBreakdownMs.manualRecordingCompMs} ms`,
              `Métricas RT: p50=${report.realtimeMetrics.p50Ms ?? 'N/D'} ms | p95=${report.realtimeMetrics.p95Ms ?? 'N/D'} ms | p99=${report.realtimeMetrics.p99Ms ?? 'N/D'} ms | xruns=${report.realtimeMetrics.xruns ?? 0} | underruns=${report.realtimeMetrics.underruns ?? 0} | overruns=${report.realtimeMetrics.overruns ?? 0} | wsDrops=${report.realtimeMetrics.wsDroppedFrames ?? 0} | seqGaps=${report.realtimeMetrics.consumerSeqGaps ?? 0} | clippedBeforeLimit=${report.realtimeMetrics.clippedSamplesBeforeLimit ?? 0}`,
              `MIDI conectado: ${report.midi.portsConnected.join(', ') || 'Ninguno'} (recibidos=${report.midi.eventsReceived}, entregados=${report.midi.eventsDelivered})`,
              `Plugins VST3 escaneados: ${report.vstCatalogSummary.totalPlugins} (${report.vstCatalogSummary.instruments} VSTi, ${report.vstCatalogSummary.effects} FX)`,
              `Último error de motor: ${report.lastEngineError || 'Ninguno'}`,
            ].join('\n');

      const blob = new Blob([content], { type: format === 'json' ? 'application/json' : 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `jmc-atlas-${report.version}-diagnostico.${format}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDiagExportStatus(`Informe de diagnóstico .${format.toUpperCase()} exportado (sin secretos ni rutas privadas).`);
    } catch (e) {
      setDiagExportStatus(e instanceof Error ? e.message : 'No se pudo exportar el diagnóstico.');
    }
  };

  const isIdle = status === 'stopped' || status === 'paused';

  return (
    <section
      data-testid="atlas-system-workspace"
      aria-label="Centro de Sistema ATLAS"
      className="atlas-system-workspace"
    >
      <nav className="atlas-system-nav" aria-label="Secciones de Sistema">
        <div className="atlas-system-nav-title">SYSTEM CENTER</div>
        {SECTIONS.map((s) => {
          const Icon = s.icon;
          const active = section === s.id;
          return (
            <button
              key={s.id}
              type="button"
              data-testid={`system-nav-${s.id}`}
              aria-pressed={active}
              onClick={() => setSection(s.id)}
              className="atlas-system-nav-btn"
            >
              <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{s.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="atlas-system-content">
        {section === 'audio' && (
          <div className="atlas-sys-stack">
            <header className="atlas-sys-header">
              <div>
                <h2>Audio y Hardware</h2>
                <p>Configura interfaces WASAPI/ASIO, canales físicos multicanal y compensación de latencia real.</p>
              </div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={onRefreshDevices} className="atlas-btn-secondary">
                  <RefreshCw className="w-3.5 h-3.5" /> Actualizar
                </button>
                {onOpenHardwareModal && (
                  <button type="button" onClick={onOpenHardwareModal} className="atlas-btn-primary">
                    Calibración y VU rápido
                  </button>
                )}
              </div>
            </header>

            {permissionError && (
              <div role="alert" className="atlas-sys-alert">
                {permissionError}
              </div>
            )}

            <div className="atlas-sys-card">
              <h3>Interfaz de captura y salida WebAudio</h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <label className="atlas-field">
                  <span>Entrada de audio (micrófono / interfaz)</span>
                  <select
                    aria-label="Sistema: entrada de audio"
                    value={settings.audioInputDeviceId}
                    onChange={(e) => onUpdateSettings({ audioInputDeviceId: e.target.value })}
                  >
                    <option value="">Predeterminado del sistema</option>
                    {devices.audioInputs.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label || `Entrada ${d.deviceId.slice(0, 6)}`}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="atlas-field">
                  <span>Salida de audio (audífonos / monitores)</span>
                  <select
                    aria-label="Sistema: salida de audio"
                    value={settings.audioOutputDeviceId}
                    disabled={!supportsOutputRouting}
                    onChange={(e) => onUpdateSettings({ audioOutputDeviceId: e.target.value })}
                  >
                    <option value="">Predeterminado del sistema</option>
                    {devices.audioOutputs.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label || `Salida ${d.deviceId.slice(0, 6)}`}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="atlas-field">
                  <span>Modo de entrada (U03 Mono centrado / Estéreo)</span>
                  <select
                    aria-label="Sistema: modo de canal de entrada"
                    data-testid="system-input-channel-mode"
                    value={settings.channelMode}
                    onChange={(e) => onUpdateSettings({ channelMode: e.target.value as HardwareSettings['channelMode'] })}
                  >
                    <option value="mono_left">Mono · Entrada 1 (Voz centrada L+R)</option>
                    <option value="mono_right">Mono · Entrada 2 (Centrada L+R)</option>
                    <option value="mono_sum">Mono · Suma 1+2 (Centrada L+R)</option>
                    <option value="stereo">Estéreo · Par 1/2 (L/R independientes)</option>
                  </select>
                </label>

                <label className="atlas-field">
                  <span>Perfil de buffer en tiempo real (SIGNAL RT)</span>
                  <select
                    aria-label="Sistema: tamaño de buffer en tiempo real"
                    data-testid="system-rt-buffer-select"
                    value={rtBlockSize}
                    onChange={(e) => {
                      const next = Number(e.target.value) || 256;
                      setRtBlockSize(next);
                      void midiLiveService.configureOutputProfile({ blockSize: next });
                    }}
                  >
                    <option value={64}>64 frames (~1.33 ms/buffer · solo ASIO/alta CPU)</option>
                    <option value={128}>128 frames (~2.67 ms/buffer · baja latencia)</option>
                    <option value={256}>256 frames (~5.33 ms/buffer · equilibrado recomendado)</option>
                    <option value={512}>512 frames (~10.67 ms/buffer · alta estabilidad)</option>
                    <option value={1024}>1024 frames (~21.33 ms/buffer · sesiones pesadas)</option>
                  </select>
                </label>

                <label className="atlas-field">
                  <span>Compensación de latencia de grabación (ms)</span>
                  <input
                    type="number"
                    min={-500}
                    max={500}
                    step={1}
                    value={settings.recordingLatencyCompMs}
                    onChange={(e) => onUpdateSettings({ recordingLatencyCompMs: Number(e.target.value) || 0 })}
                  />
                </label>

                <label className="atlas-field flex items-center justify-between pt-4">
                  <span>Modo Musical (desactiva AEC / AGC / supresión de ruido)</span>
                  <input
                    type="checkbox"
                    checked={settings.musicMode}
                    onChange={(e) =>
                      onUpdateSettings({
                        musicMode: e.target.checked,
                        echoCancellation: !e.target.checked,
                        noiseSuppression: !e.target.checked,
                        autoGainControl: !e.target.checked,
                      })
                    }
                  />
                </label>

                <label className="atlas-field flex items-center justify-between pt-2">
                  <span>Modo Baja Latencia (bypass reversible de FX pesados en monitoreo)</span>
                  <input
                    type="checkbox"
                    data-testid="system-low-latency-toggle"
                    checked={Boolean(settings.lowLatencyMode)}
                    onChange={(e) => {
                      const next = e.target.checked;
                      onUpdateSettings({ lowLatencyMode: next });
                      void fetch('/api/live/monitor/global', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'x-jmc-studio': '1' },
                        body: JSON.stringify({ lowLatency: next }),
                      }).catch(() => {});
                    }}
                  />
                </label>

                <label className="atlas-field flex items-center justify-between pt-2">
                  <span>Monitoreo directo por hardware (ej. perilla Mix en UMC1820)</span>
                  <input
                    type="checkbox"
                    data-testid="system-hw-direct-monitor-toggle"
                    checked={Boolean(settings.hardwareDirectMonitor)}
                    onChange={(e) => onUpdateSettings({ hardwareDirectMonitor: e.target.checked })}
                  />
                </label>
              </div>

              {settings.hardwareDirectMonitor && (
                <div role="status" className="mt-3 p-2.5 rounded border border-amber-500/40 bg-amber-500/10 text-xs text-amber-200">
                  <strong>Aviso de doble monitoreo:</strong> Si el monitoreo directo de tu interfaz hardware está activo, coloca las pistas vocales en <code>MON OFF</code> dentro de ATLAS para evitar eco o efecto peine. ATLAS no controla la perilla física de mezcla de tu interfaz.
                </div>
              )}

              {settings.lowLatencyMode && (
                <div role="status" className="mt-2 p-2.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-xs text-emerald-200">
                  <strong>Modo Baja Latencia activo:</strong> Los efectos con retardo/lookahead alto se omiten temporalmente solo en monitoreo; nunca se eliminan ni alteran la exportación final.
                </div>
              )}

              {(() => {
                const diag = engine.readDiagnostics();
                const live = midiLiveService.getSnapshot();
                const effSr = deviceStatus?.nativeActive
                  ? deviceStatus.active.effectiveSampleRate
                  : (diag.sampleRate || live.sampleRate || 48000);
                const effBuf = deviceStatus?.nativeActive
                  ? deviceStatus.active.effectiveBuffer
                  : rtBlockSize;
                const activeDriverLabel = deviceStatus?.nativeActive
                  ? `${deviceStatus.active.backend.toUpperCase()} · ${deviceStatus.active.openedDevice}`
                  : deviceStatus?.state === 'error'
                  ? `ERROR (${deviceStatus.requested.backend.toUpperCase()} no abierto)`
                  : 'WEBAUDIO (sin ASIO/WASAPI nativo abierto)';
                const calcRtMs = ((effBuf * 2 * 1000) / Math.max(8000, effSr)).toFixed(2);
                return (
                  <div
                    data-testid="system-audio-latency-summary"
                    className="mt-3 p-2.5 rounded border border-white/10 bg-black/30 text-[11px] font-mono grid grid-cols-2 md:grid-cols-4 gap-2"
                  >
                    <div className="col-span-2"><span className="opacity-60">Driver real activo:</span> <strong>{activeDriverLabel}</strong></div>
                    <div><span className="opacity-60">Efectivo:</span> <strong>{effSr} Hz · {effBuf} smp</strong></div>
                    <div><span className="opacity-60">Calculada (2 buf):</span> <strong>{calcRtMs} ms</strong></div>
                    <div><span className="opacity-60">Driver / Loopback:</span> <strong>{deviceStatus?.latency.driverReportedRoundtripMs ?? 'N/D'} / {deviceStatus?.latency.loopbackMeasuredMs ?? 'Sin medir'} ms</strong></div>
                    <div><span className="opacity-60">WebAudio Base/Out/Cola:</span> <strong>{diag.baseLatencyMs ?? 'N/D'} / {diag.outputLatencyMs ?? 'N/D'} / {live.queueLatencyMs} ms</strong></div>
                    <div><span className="opacity-60">XRuns / Under / Over:</span> <strong>{deviceStatus?.active.xruns ?? 0} / {live.workletUnderruns} / {live.workletOverruns}</strong></div>
                    <div className="opacity-60">La latencia física real requiere prueba loopback con tu interfaz.</div>
                  </div>
                );
              })()}
            </div>

            <div className="atlas-sys-card">
              <NativeSignalDevicesPanel
                settings={settings}
                onUpdateSettings={onUpdateSettings}
                onDeviceStatusChange={setDeviceStatus}
              />
            </div>
          </div>
        )}

        {section === 'midi' && (
          <div className="atlas-sys-stack">
            <header className="atlas-sys-header">
              <div>
                <h2>Dispositivos MIDI</h2>
                <p>Controladores físicos WebMIDI / WinMM, monitoreo continuo y trazado de eventos en vivo.</p>
              </div>
            </header>
            <div className="atlas-sys-card">
              <MidiLivePanel />
            </div>
          </div>
        )}

        {section === 'video' && (
          <div className="atlas-sys-stack">
            <header className="atlas-sys-header">
              <div>
                <h2>Cámaras y Video</h2>
                <p>Dispositivos de captura de video detectados por el sistema y permisos de acceso.</p>
              </div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={onRequestPermissions} className="atlas-btn-primary">
                  Solicitar permisos
                </button>
                <button type="button" onClick={onRefreshDevices} className="atlas-btn-secondary">
                  <RefreshCw className="w-3.5 h-3.5" /> Re-escanear
                </button>
              </div>
            </header>
            <div className="atlas-sys-card">
              <label className="atlas-field max-w-md mb-3">
                <span>Cámara predeterminada</span>
                <select
                  aria-label="Sistema: cámara predeterminada"
                  value={settings.videoDeviceId}
                  onChange={(e) => onUpdateSettings({ videoDeviceId: e.target.value })}
                >
                  <option value="">Predeterminada del sistema</option>
                  {devices.cameras.map((d) => (
                    <option key={d.deviceId} value={d.deviceId}>
                      {d.label || `Cámara ${d.deviceId.slice(0, 6)}`}
                    </option>
                  ))}
                </select>
              </label>
              <div className="text-xs text-[#A7B2C2]">
                Cámaras detectadas: <strong className="font-mono text-[#EDF1F7]">{devices.cameras.length}</strong>
                {devices.cameras.length === 0 && (
                  <span className="ml-2 text-[#788596]">(N/D hasta otorgar permisos o conectar cámara)</span>
                )}
              </div>
            </div>
          </div>
        )}

        {section === 'plugins' && (
          <div className="atlas-sys-stack">
            <header className="atlas-sys-header">
              <div>
                <h2>Administrador de Plugins VST3 / VSTi</h2>
                <p>Rutas de escaneo multiunidad, caché incremental, reescaneo completo aislado y diagnóstico de módulos.</p>
              </div>
            </header>
            <div className="atlas-sys-card flex items-center justify-between gap-3">
              <div>
                <strong className="text-xs text-[#EDF1F7]">Abrir interfaz del plugin al insertarlo</strong>
                <p className="text-[11px] text-[#94a3b8] m-0">
                  Abre automáticamente la ventana nativa VST3/VSTi al insertar manualmente un plugin en consola (no se abre al escanear ni al cargar proyectos).
                </p>
              </div>
              <input
                type="checkbox"
                data-testid="pref-auto-open-plugin-gui"
                aria-label="Abrir interfaz del plugin al insertarlo"
                checked={autoOpenPluginGui}
                onChange={(e) => {
                  const next = e.target.checked;
                  setAutoOpenPluginGui(next);
                  try {
                    localStorage.setItem('jmc.atlas.autoOpenPluginGui', next ? 'true' : 'false');
                  } catch {
                    /* ignore */
                  }
                }}
              />
            </div>
            <div className="atlas-sys-card atlas-sys-plugins-host">
              <PluginBrowserDrawer
                open={true}
                catalog={catalog}
                targetLabel="Catálogo Global del Sistema"
                embedded={true}
                onCatalogUpdated={setCatalog}
                onInsertDsp={() => {}}
                onInsertVst={() => {}}
                onClose={() => {}}
              />
            </div>
          </div>
        )}

        {section === 'storage' && (
          <div className="atlas-sys-stack">
            <header className="atlas-sys-header">
              <div>
                <h2>Almacenamiento y Ubicaciones</h2>
                <p>Rutas de biblioteca, caché, stems, grabaciones y base de datos local SQLite WAL.</p>
              </div>
            </header>
            <div className="atlas-sys-card">
              <StorageManagerPanel />
            </div>
          </div>
        )}

        {section === 'performance' && (
          <div className="atlas-sys-stack">
            <header className="atlas-sys-header">
              <div>
                <h2>Rendimiento y Hardware Real</h2>
                <p>Lectura directa del backend nativo. Cuando un dato no está disponible se muestra N/D sin estimaciones ficticias.</p>
              </div>
            </header>
            <div className="atlas-sys-card space-y-3">
              <div className="flex flex-wrap gap-3">
                <SystemCenter idle={isIdle} />
                <OriginPanel />
              </div>
              <dl className="atlas-kv-grid">
                <div>
                  <dt>Hilos lógicos (navegador)</dt>
                  <dd>{typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 'N/D'}</dd>
                </div>
                <div>
                  <dt>Memoria aproximada (deviceMemory)</dt>
                  <dd>
                    {typeof navigator !== 'undefined' && 'deviceMemory' in navigator
                      ? `${(navigator as Navigator & { deviceMemory?: number }).deviceMemory} GiB`
                      : 'N/D (consultar System Center)'}
                  </dd>
                </div>
                <div>
                  <dt>Frecuencia de muestreo AudioContext</dt>
                  <dd>{engine.readDiagnostics().sampleRate ? `${engine.readDiagnostics().sampleRate} Hz` : 'N/D'}</dd>
                </div>
                <div>
                  <dt>Carga CPU / DSP en vivo</dt>
                  <dd>N/D (no instrumentada en tiempo real)</dd>
                </div>
              </dl>
            </div>
          </div>
        )}

        {section === 'diagnostics' && (
          <div className="atlas-sys-stack">
            <header className="atlas-sys-header">
              <div>
                <h2>Diagnóstico de Cadena de Señal</h2>
                <p>Trazado en vivo de 5 etapas (SIGNAL TRACE), prueba segura -18 dBFS, latencia desglosada y exportación técnica sanitizada.</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="export-diagnostics-txt"
                  onClick={() => void exportDiagnosticReport('txt')}
                  className="atlas-btn-secondary"
                >
                  <Download className="w-3.5 h-3.5" /> Exportar TXT
                </button>
                <button
                  type="button"
                  data-testid="export-diagnostics-json"
                  onClick={() => void exportDiagnosticReport('json')}
                  className="atlas-btn-primary"
                >
                  <Download className="w-3.5 h-3.5" /> Exportar JSON
                </button>
              </div>
            </header>
            {diagExportStatus && (
              <div role="status" className="px-3 py-1.5 text-xs bg-[#132629] text-[#52D9C7] border border-[#52D9C7]/35 rounded">
                {diagExportStatus}
              </div>
            )}
            <div className="atlas-sys-card">
              <SignalTracePanel />
            </div>
            <div className="atlas-sys-card">
              <SignalDiagnostics
                engine={engine}
                tracks={tracks}
                status={status}
                metronome={metronome}
                compensation={settings.recordingLatencyCompMs}
                stream={liveStream}
              />
            </div>
            <div className="atlas-sys-card">
              <StudioGuideContent />
            </div>
          </div>
        )}

        {section === 'appearance' && (
          <div className="atlas-sys-stack">
            <header className="atlas-sys-header">
              <div>
                <h2>Apariencia y Distribución de Escritorio</h2>
                <p>Todos los temas aplican tokens centralizados sin alterar la estructura del workspace.</p>
              </div>
            </header>
            <div className="atlas-sys-card space-y-3">
              <span className="text-xs font-semibold text-[var(--muted)]">Variantes Flagship Glass</span>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {[
                  { id: 'atlas', name: 'Obsidian Mint', accent: '#2ee6c5', desc: 'Acento menta profesional (predeterminado)' },
                  { id: 'flagship-violet', name: 'AI Violet', accent: '#9b7bff', desc: 'Acento violeta de estudio' },
                  { id: 'flagship-gold', name: 'Studio Gold', accent: '#f5b951', desc: 'Acento dorado cálido de consola' },
                ].map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    aria-pressed={theme === v.id}
                    onClick={() => onChangeTheme(v.id)}
                    className={`flagship-theme-card ${theme === v.id ? 'on' : ''}`}
                  >
                    <span className="flagship-theme-swatch" style={{ background: v.accent }} aria-hidden="true" />
                    <div>
                      <strong>{v.name}</strong>
                      <small>{v.desc}</small>
                    </div>
                  </button>
                ))}
              </div>
            </div>
            <div className="atlas-sys-card grid grid-cols-1 md:grid-cols-2 gap-4">
              <label className="atlas-field">
                <span>Tema visual (Design System)</span>
                <select aria-label="Tema visual en Sistema" value={theme} onChange={(e) => onChangeTheme(e.target.value)}>
                  <option value="atlas">Flagship Glass · Obsidian Mint (Predeterminado)</option>
                  <option value="flagship-violet">Flagship Glass · AI Violet</option>
                  <option value="flagship-gold">Flagship Glass · Studio Gold</option>
                  <option value="graphite">Origin Graphite</option>
                  <option value="warm">Amber</option>
                  <option value="violet">Violet</option>
                  <option value="ocean">Ocean</option>
                  <option value="forest">Forest</option>
                  <option value="rose">Rose</option>
                  <option value="obsidian">Obsidian</option>
                  <option value="midnight">Midnight</option>
                  <option value="copper">Copper</option>
                  <option value="aurora">Aurora</option>
                  <option value="slate">Slate</option>
                  <option value="sand">Sandstone</option>
                </select>
              </label>

              <label className="atlas-field">
                <span>Espacio al iniciar la aplicación</span>
                <select
                  aria-label="Espacio inicial en Sistema"
                  value={startWorkspace}
                  onChange={(e) => onChangeStartWorkspace(e.target.value === 'home' ? 'home' : 'record')}
                >
                  <option value="home">Inicio</option>
                  <option value="record">Grabación</option>
                </select>
              </label>

              <label className="atlas-field flex items-center justify-between">
                <span>Barra lateral expandida por defecto (184 px)</span>
                <input
                  type="checkbox"
                  checked={sidebarExpanded}
                  onChange={(e) => onChangeSidebarExpanded(e.target.checked)}
                />
              </label>

              <div className="flex items-end">
                <button type="button" onClick={onResetAllLayouts} className="atlas-btn-secondary">
                  Restablecer distribución de todos los espacios
                </button>
              </div>
            </div>
          </div>
        )}

        {section === 'updates' && (
          <div className="atlas-sys-stack">
            <header className="atlas-sys-header">
              <div>
                <h2>Actualizaciones y Respaldos</h2>
                <p>Las actualizaciones se distribuyen mediante instalador convencional Setup.exe con respaldo SHA-256 automático.</p>
              </div>
            </header>
            <div className="atlas-sys-card space-y-3">
              <p className="text-xs text-[#A7B2C2]">
                ATLAS conserva tus proyectos, grabaciones, configuración de almacenamiento y rutas de plugins entre versiones sin instalar perfiles aislados.
              </p>
              <div className="flex flex-wrap gap-2">
                {onBackupNow && (
                  <button type="button" onClick={onBackupNow} className="atlas-btn-primary">
                    Crear respaldo de proyectos ahora
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {section === 'version' && (
          <div className="atlas-sys-stack">
            <header className="atlas-sys-header">
              <div>
                <h2>Información de Versión</h2>
                <p>Trazabilidad exacta de compilación y arquitectura activa.</p>
              </div>
            </header>
            <div className="atlas-sys-card">
              <dl className="atlas-kv-grid">
                <div>
                  <dt>Aplicación</dt>
                  <dd>JMC Studio · ATLAS Native Engine</dd>
                </div>
                <div>
                  <dt>Versión</dt>
                  <dd>{backendStatus?.version || '3.5.4'}</dd>
                </div>
                <div>
                  <dt>Edición UI</dt>
                  <dd>ATLAS Precision Workspace &amp; SIGNAL Console</dd>
                </div>
                <div>
                  <dt>Commit compilado</dt>
                  <dd>{backendStatus?.commit || import.meta.env.VITE_JMC_COMMIT || 'local'}</dd>
                </div>
                <div>
                  <dt>PID del servidor local</dt>
                  <dd>{backendStatus?.pid ?? 'N/D'}</dd>
                </div>
                <div>
                  <dt>Aislamiento Electron</dt>
                  <dd>contextIsolation: true · sandbox: true · nodeIntegration: false</dd>
                </div>
              </dl>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
