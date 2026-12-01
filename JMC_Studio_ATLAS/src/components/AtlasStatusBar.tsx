/**
 * JMC STUDIO · ATLAS 3.5.0 — Bottom Desktop Status Bar (28px, Section 3 & 11).
 * Displays real backend/engine telemetry (never invented CPU/GPU/RAM numbers),
 * real/estimated latency with explicit provenance, autosave status, and quick TRACE toggle.
 */
import { useEffect, useState } from 'react';
import { Activity, HardDrive, ShieldCheck } from 'lucide-react';
import type { TransportStatus } from '../types/studio';

interface AtlasStatusBarProps {
  projectName: string;
  recordedTakes: number;
  totalCameraSlots: number;
  guideCount: number;
  transportStatus: TransportStatus;
  latencyCompMs: number;
  audioLatencyMs: number | null;
  audioBaseLatencyMs?: number | null;
  audioOutputLatencyMs?: number | null;
  audioLatencySource: string;
  sampleRateHz: number | null;
  dockOpen: boolean;
  canToggleDock: boolean;
  onToggleDock: () => void;
  onOpenStorage: () => void;
  onBackupNow?: () => void;
  recoveryText?: string;
}

interface LiveTraceSnapshot {
  engineRunning?: boolean;
  outputSinksConnected?: number;
  sampleRate?: number;
  blockSize?: number;
  metrics?: {
    queueLatencyMs?: number;
    underruns?: number;
    xruns?: number;
    p95Ms?: number;
  };
}

export function AtlasStatusBar({
  projectName,
  recordedTakes,
  totalCameraSlots,
  guideCount,
  transportStatus,
  latencyCompMs,
  audioLatencyMs,
  audioBaseLatencyMs = null,
  audioOutputLatencyMs = null,
  audioLatencySource,
  sampleRateHz,
  dockOpen,
  canToggleDock,
  onToggleDock,
  onOpenStorage,
  onBackupNow,
  recoveryText,
}: AtlasStatusBarProps) {
  const [trace, setTrace] = useState<LiveTraceSnapshot | null>(null);

  useEffect(() => {
    let alive = true;
    const poll = () => {
      fetch('/api/live/trace', { headers: { 'x-jmc-studio': '1' } })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (alive && d) setTrace(d);
        })
        .catch(() => {});
    };
    poll();
    const id = window.setInterval(poll, 3500);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);

  const effectiveSr = trace?.sampleRate || sampleRateHz;
  const srText = effectiveSr ? `${(effectiveSr / 1000).toFixed(1)} kHz` : 'N/D';
  const blockText = trace?.blockSize ? `${trace.blockSize} fr` : 'N/D';
  const queueMs = trace?.metrics?.queueLatencyMs ?? null;
  const latencyText =
    audioLatencyMs !== null && Number.isFinite(audioLatencyMs)
      ? `${audioLatencyMs.toFixed(1)} ms (${audioLatencySource}${queueMs !== null && queueMs > 0 ? ` · cola ${queueMs.toFixed(1)} ms` : ''})`
      : latencyCompMs
      ? `${latencyCompMs} ms (comp. manual)`
      : 'N/D';
  const latencyTooltip = [
    `Base AudioContext: ${audioBaseLatencyMs !== null ? `${audioBaseLatencyMs.toFixed(1)} ms` : 'N/D'}`,
    `Salida AudioContext: ${audioOutputLatencyMs !== null ? `${audioOutputLatencyMs.toFixed(1)} ms` : 'N/D'}`,
    `Cola anillo RT: ${queueMs !== null ? `${queueMs.toFixed(1)} ms` : 'N/D'}`,
    `Compensación manual: ${latencyCompMs} ms`,
    'Nota: valores reportados por WebAudio/cola RT (no roundtrip físico calibrado con loopback).',
  ].join(' | ');

  const statusLabel: Record<TransportStatus, string> = {
    stopped: 'DETENIDO',
    playing: 'REPRODUCIENDO',
    paused: 'PAUSA',
    counting_in: 'CONTEO',
    recording: 'GRABANDO',
    exporting: 'EXPORTANDO',
  };

  return (
    <footer
      data-testid="atlas-status-bar"
      aria-label="Barra de estado de JMC Studio ATLAS"
      className="atlas-status-bar"
    >
      <div className="atlas-status-group">
        <span className="atlas-status-pill" data-active={Boolean(trace?.engineRunning)}>
          <span className="atlas-status-dot" aria-hidden="true" />
          <span>{trace?.engineRunning ? 'SIGNAL RT' : 'MOTOR LISTO'}</span>
        </span>
        <span className="atlas-status-mono" title="Frecuencia de muestreo y tamaño de bloque reportados">
          {srText} · {blockText}
        </span>
        <span className="atlas-status-sep" aria-hidden="true">|</span>
        <span className="atlas-status-mono" title={latencyTooltip}>
          Latencia: {latencyText}
        </span>
        <span className="atlas-status-sep hidden lg:inline" aria-hidden="true">|</span>
        <span className="hidden lg:inline atlas-status-muted">
          {projectName} · {recordedTakes}/{totalCameraSlots} tomas · {guideCount} guías
        </span>
      </div>

      <div className="atlas-status-group">
        <span className="atlas-status-mono atlas-status-state" data-transport={transportStatus}>
          {statusLabel[transportStatus]}
        </span>
        {recoveryText && (
          <span className="hidden xl:inline-flex items-center gap-1 atlas-status-muted">
            <ShieldCheck className="w-3 h-3 text-[#63C68C]" aria-hidden="true" />
            {recoveryText}
          </span>
        )}
        {onBackupNow && (
          <button
            type="button"
            onClick={onBackupNow}
            className="atlas-status-btn"
            title="Crear respaldo inmediato de la sesión"
          >
            Respaldar
          </button>
        )}
        {canToggleDock && (
          <button
            type="button"
            data-testid="status-toggle-trace"
            aria-pressed={dockOpen}
            onClick={onToggleDock}
            className="atlas-status-btn"
            title="Mostrar/ocultar dock inferior SIGNAL TRACE / MIDI"
          >
            <Activity className="w-3 h-3" aria-hidden="true" />
            <span>TRACE</span>
          </button>
        )}
        <button
          type="button"
          onClick={onOpenStorage}
          className="atlas-status-btn"
          title="Abrir Almacenamiento y Ubicaciones en Sistema"
        >
          <HardDrive className="w-3 h-3" aria-hidden="true" />
          <span>Almacenamiento</span>
        </button>
      </div>
    </footer>
  );
}
