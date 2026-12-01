/**
 * JMC STUDIO · ATLAS 3.5.0 — Precision Desktop Chrome (Section 3).
 * Two exact persistent bands:
 *   1. Title Bar (36px): official JMC Studio logo, session identity, quick actions, version badge.
 *   2. Global Transport (52px): single shared DAW transport, monospace LCD timecode, precision metronome & Tap Tempo.
 */
import type { MidiMeterBeat } from '../utils/tempoAnalysis';
import { useState, useRef } from 'react';
import { tapTempo } from '../utils/musicClient';
import {
  Circle,
  Download,
  FolderOpen,
  Keyboard,
  LayoutGrid,
  Pause,
  Play,
  Repeat,
  SkipBack,
  SlidersHorizontal,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  CountInMode,
  MetronomeSettings,
  TimeSignature,
  TransportStatus,
} from '../types/studio';
import { computeMetronomeTimings, formatTimecode } from '../utils/audioMath';

interface TopTransportBarProps {
  status: TransportStatus;
  currentTimeSec: number;
  totalDurationSec: number;
  loopEnabled: boolean;
  metronome: MetronomeSettings;
  metroBeat: number;
  autoMeter?: MidiMeterBeat;
  hasAnyTakes: boolean;
  armedTrackName: string;
  savedProjectsCount: number;
  toolbarOpen: boolean;
  mixerOpen: boolean;
  projectName?: string;
  versionLabel?: string;
  onRewindToStart: () => void;
  onPlayPause: () => void;
  onStop: () => void;
  onRecordToggle: () => void;
  onToggleLoop: () => void;
  onToggleToolbar: () => void;
  onToggleMixer: () => void;
  onUpdateMetronome: (patch: Partial<MetronomeSettings>, alignTap?: boolean) => void;
  onOpenProjects: () => void;
  onOpenHardware: () => void;
  onOpenExport: () => void;
}

const SHORTCUTS: { key: string; desc: string }[] = [
  { key: 'Espacio', desc: 'Reproducir / Pausar' },
  { key: 'Inicio / 0', desc: 'Volver al inicio (00:00.0)' },
  { key: 'R', desc: 'Grabar / Detener toma' },
  { key: 'S / Esc', desc: 'Detener todo (Stop)' },
  { key: 'L', desc: 'Activar / desactivar Loop' },
  { key: 'C', desc: 'Activar / desactivar Clic' },
  { key: '1 – 8', desc: 'Armar cuadro 1 al 8' },
  { key: 'M', desc: 'Silenciar pista armada' },
  { key: 'Shift + M', desc: 'Crear marcador en el editor (con foco)' },
  { key: 'Alt + 1–7', desc: 'Cambiar espacio de trabajo' },
  { key: 'Alt + F', desc: 'Modo enfoque' },
];

export function TopTransportBar({
  status,
  currentTimeSec,
  totalDurationSec,
  loopEnabled,
  metronome,
  metroBeat,
  autoMeter,
  hasAnyTakes,
  armedTrackName,
  savedProjectsCount,
  toolbarOpen,
  projectName = 'Nueva sesión',
  versionLabel = '3.5.0',
  onRewindToStart,
  onPlayPause,
  onStop,
  onRecordToggle,
  onToggleLoop,
  onToggleToolbar,
  onUpdateMetronome,
  onOpenProjects,
  onOpenHardware,
  onOpenExport,
}: TopTransportBarProps) {
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const taps = useRef<number[]>([]);
  const [tapCount, setTapCount] = useState(0);
  const [bpmDraft, setBpmDraft] = useState<string | null>(null);
  const displayedBpm = autoMeter?.quarterBpm ? Math.round(autoMeter.quarterBpm * 10) / 10 : metronome.bpm;
  const tapLocked = status === 'recording' || status === 'counting_in' || status === 'exporting';
  const commitBpm = (raw: string) => {
    setBpmDraft(null);
    if (tapLocked || !raw.trim()) return;
    const value = Number(raw.replace(',', '.'));
    if (Number.isFinite(value)) {
      onUpdateMetronome({ bpm: Math.max(40, Math.min(240, value)), followReferenceTempo: false });
    }
  };
  const handleTap = () => {
    if (tapLocked) return;
    const result = tapTempo(taps.current, performance.now());
    taps.current = result.taps;
    setTapCount(result.taps.length);
    if (result.bpm !== null) onUpdateMetronome({ bpm: result.bpm, followReferenceTempo: false }, true);
  };

  const isPlaying = status === 'playing';
  const isRecordingOrCounting = status === 'recording' || status === 'counting_in';
  const isExporting = status === 'exporting';
  const beatsPerBar =
    autoMeter?.numerator ??
    computeMetronomeTimings(metronome.bpm, metronome.timeSignature, metronome.countInBars).beatsPerBar;

  return (
    <header className="studio-topbar-shell atlas-precision-chrome relative w-full shrink-0">
      {/* BAND 1: Title Bar (36px) */}
      <div className="atlas-title-bar" data-testid="atlas-title-bar">
        <div className="atlas-title-brand" aria-label="JMC Studio">
          <img src="/jmc-icon.png" alt="" width="22" height="22" className="rounded-[4px] shrink-0" />
          <strong className="atlas-title-name">JMC Studio</strong>
          <span className="atlas-title-edition">ATLAS</span>
          <span className="atlas-title-sep" aria-hidden="true">/</span>
          <span className="atlas-title-session" title={projectName}>{projectName}</span>
        </div>

        <div className="atlas-title-actions">
          <button
            type="button"
            onClick={onToggleToolbar}
            aria-expanded={toolbarOpen}
            aria-label={toolbarOpen ? 'Ocultar barra de cuadrícula y herramientas' : 'Mostrar barra de cuadrícula y herramientas'}
            title="Mostrar/ocultar barra de cuadrícula en Grabación"
            className={`atlas-chrome-btn ${toolbarOpen ? 'is-active' : ''}`}
          >
            <LayoutGrid className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Cuadrícula</span>
          </button>

          <button
            type="button"
            onClick={onOpenHardware}
            title="Cámara, interfaz de audio, MIDI y calibración"
            className="atlas-chrome-btn"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Dispositivos</span>
          </button>

          <button
            type="button"
            onClick={onOpenProjects}
            title="Sesiones guardadas en este PC"
            className="atlas-chrome-btn"
          >
            <FolderOpen className="w-3.5 h-3.5 text-[#52D9C7]" aria-hidden="true" />
            <span>Sesiones</span>
            {savedProjectsCount > 0 && (
              <span className="font-mono text-[10px] text-[#52D9C7]">({savedProjectsCount})</span>
            )}
          </button>

          {/* Compact Keyboard Shortcuts Popover */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setShortcutsOpen((v) => !v)}
              aria-expanded={shortcutsOpen}
              aria-label="Ver atajos de teclado"
              title="Atajos de teclado de estudio"
              className={`atlas-chrome-btn atlas-chrome-icon-btn ${shortcutsOpen ? 'is-active' : ''}`}
            >
              <Keyboard className="w-3.5 h-3.5" />
            </button>

            {shortcutsOpen && (
              <div
                role="region"
                aria-label="Lista de atajos de teclado"
                className="absolute right-0 top-8 z-50 w-64 rounded-[8px] bg-[#161A21] border border-[#303742] shadow-[0_16px_40px_rgba(0,0,0,0.85)] overflow-hidden"
              >
                <div className="px-3 py-2 border-b border-[#303742] flex items-center justify-between">
                  <span className="font-display text-xs font-bold tracking-wider text-[#52D9C7]">
                    Atajos de estudio
                  </span>
                  <button
                    type="button"
                    onClick={() => setShortcutsOpen(false)}
                    className="text-[10px] text-[#A7B2C2] hover:text-white"
                  >
                    Cerrar
                  </button>
                </div>
                <ul className="p-2 space-y-1.5 text-xs">
                  {SHORTCUTS.map((s) => (
                    <li key={s.key} className="flex items-center justify-between gap-2">
                      <span className="text-[#EDF1F7] text-xs">{s.desc}</span>
                      <kbd className="px-1.5 py-0.5 rounded bg-[#101319] border border-[#303742] font-mono text-[10px] font-bold text-[#52D9C7] whitespace-nowrap">
                        {s.key}
                      </kbd>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={onOpenExport}
            className="atlas-chrome-cta"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Exportar Video</span>
          </button>

          <span className="atlas-version-chip" title="Versión compilada ATLAS">{versionLabel}</span>
        </div>
      </div>

      {/* BAND 2: Global Transport Bar (52px) */}
      <div className="atlas-transport-bar jmc-transport" data-testid="atlas-transport-bar">
        {/* Transport Buttons */}
        <div
          role="group"
          aria-label="Controles de transporte"
          className="atlas-transport-group"
        >
          <button
            type="button"
            onClick={onRewindToStart}
            disabled={isExporting || isRecordingOrCounting || !hasAnyTakes}
            aria-label="Volver al inicio (00:00.0)"
            title="Volver al inicio (Inicio / 0)"
            className="atlas-tr-btn"
          >
            <SkipBack className="w-3.5 h-3.5 fill-current" />
          </button>

          <button
            type="button"
            onClick={onStop}
            disabled={isExporting}
            aria-label="Detener reproducción o grabación"
            title="Detener (S / Esc)"
            className="atlas-tr-btn"
          >
            <Square className="w-3 h-3 fill-current" />
          </button>

          <button
            type="button"
            onClick={onPlayPause}
            disabled={isExporting || isRecordingOrCounting || !hasAnyTakes}
            aria-label={isPlaying ? 'Pausar mezcla' : 'Reproducir mezcla'}
            title={isPlaying ? 'Pausar (Espacio)' : 'Reproducir mezcla (Espacio)'}
            className={`atlas-tr-btn ${isPlaying ? 'is-playing' : ''}`}
          >
            {isPlaying ? (
              <Pause className="w-3.5 h-3.5 fill-current" />
            ) : (
              <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
            )}
          </button>

          <button
            type="button"
            onClick={onRecordToggle}
            disabled={isExporting}
            aria-label={
              isRecordingOrCounting
                ? 'Detener grabación'
                : `Grabar en pista armada (${armedTrackName})`
            }
            title={
              isRecordingOrCounting
                ? 'Detener grabación (R)'
                : `Grabar en ${armedTrackName} (R)`
            }
            className={`atlas-tr-rec ${isRecordingOrCounting ? 'is-recording' : ''}`}
          >
            <Circle className="w-2.5 h-2.5 fill-current" />
            <span>{isRecordingOrCounting ? 'Detener' : 'Grabar'}</span>
          </button>

          <button
            type="button"
            onClick={onToggleLoop}
            disabled={isExporting}
            aria-label="Activar o desactivar bucle"
            aria-pressed={loopEnabled}
            title="Reproducción en bucle (L)"
            className={`atlas-tr-btn ${loopEnabled ? 'is-accent' : ''}`}
          >
            <Repeat className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Monospace LCD Timecode */}
        <div
          aria-label="Tiempo de reproducción"
          className="atlas-lcd-time studio-lcd"
        >
          <span className="text-[#52D9C7] font-bold">{formatTimecode(currentTimeSec)}</span>
          <span className="text-[#788596]">/</span>
          <span className="text-[#A7B2C2]">{formatTimecode(totalDurationSec)}</span>
        </div>

        {/* Precision Metronome & Pre-Count */}
        <div
          role="group"
          aria-label="Controles de metrónomo y pre-conteo"
          className="atlas-metro-strip studio-lcd"
        >
          <button
            type="button"
            onClick={() => onUpdateMetronome({ enabled: !metronome.enabled })}
            aria-label="Activar o desactivar metrónomo"
            aria-pressed={metronome.enabled}
            title="Metrónomo durante grabación y reproducción (C)"
            className={`atlas-metro-pill ${metronome.enabled ? 'is-accent' : ''}`}
          >
            <span>Clic</span>
            <span className="font-mono text-[10px]">{metronome.enabled ? 'ON' : 'OFF'}</span>
          </button>

          <button
            type="button"
            onClick={() => onUpdateMetronome({ followReferenceTempo: !metronome.followReferenceTempo })}
            aria-label={metronome.followReferenceTempo ? 'Desactivar seguimiento del tempo de la guía' : 'Seguir el tempo de la guía'}
            aria-pressed={metronome.followReferenceTempo}
            className={`atlas-metro-pill ${metronome.followReferenceTempo ? 'is-success' : ''}`}
          >
            {metronome.followReferenceTempo ? 'AUTO' : 'MANUAL'}
          </button>

          {/* Beat Step LEDs */}
          <div className="hidden xl:flex items-center gap-1" aria-hidden="true">
            {Array.from({ length: beatsPerBar }, (_, idx) => {
              const beatNum = idx + 1;
              const isLit = metroBeat === beatNum;
              const isAccent = beatNum === 1;
              return (
                <span
                  key={beatNum}
                  className={`w-1.5 h-3 rounded-[2px] ${
                    isLit ? (isAccent ? 'bg-[#EF535F]' : 'bg-[#52D9C7]') : 'bg-[#242B35]'
                  }`}
                />
              );
            })}
          </div>

          <label className="flex items-center gap-1 text-xs text-[#A7B2C2] shrink-0">
            <span className="sr-only">Tempo en BPM</span>
            <input
              type="text"
              inputMode="decimal"
              value={bpmDraft ?? String(displayedBpm)}
              disabled={tapLocked}
              onFocus={() => setBpmDraft(String(displayedBpm))}
              onBlur={(e) => {
                if (bpmDraft !== null && e.target.value !== String(displayedBpm)) commitBpm(e.target.value);
                else setBpmDraft(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.currentTarget.blur();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setBpmDraft(null);
                  e.currentTarget.value = String(displayedBpm);
                  e.currentTarget.blur();
                }
              }}
              onChange={(e) => setBpmDraft(e.target.value)}
              aria-label="BPM del metrónomo"
              className="atlas-metro-input"
            />
            <span className="font-mono text-[9px] text-[#788596]">BPM</span>
          </label>

          <button
            type="button"
            className="jmc-tap-tempo"
            disabled={tapLocked}
            onClick={handleTap}
            aria-label="Tap Tempo"
            title="Marca el pulso 4 veces. Disponible durante reproducción, pausa o detención."
          >
            TAP{tapCount > 0 && tapCount < 4 ? ` ${tapCount}/4` : ''}
          </button>

          <label className="jmc-click-phase hidden lg:flex" title="Desfase exclusivo del clic (ms). No mueve pistas.">
            Clic ms
            <input
              type="number"
              aria-label="Fase del clic (ms)"
              min={-500}
              max={500}
              step={5}
              value={metronome.clickOffsetMs ?? 0}
              disabled={tapLocked}
              onChange={(e) =>
                onUpdateMetronome({ clickOffsetMs: Math.max(-500, Math.min(500, Number(e.target.value) || 0)) })
              }
            />
          </label>

          {autoMeter ? (
            <span title="Compás leído del MIDI" aria-label="Compás MIDI automático" className="jmc-click-phase">
              {autoMeter.numerator}/{autoMeter.denominator} · MIDI
            </span>
          ) : (
            <select
              aria-label="Compás del metrónomo"
              value={metronome.timeSignature}
              onChange={(e) => onUpdateMetronome({ timeSignature: e.target.value as TimeSignature })}
              className="atlas-metro-select"
            >
              <option value="4/4">4/4</option>
              <option value="3/4">3/4</option>
              <option value="6/8">6/8</option>
            </select>
          )}

          <div className="h-4 w-px bg-[#303742] shrink-0" aria-hidden="true" />

          <select
            aria-label="Modo de pre-conteo antes de grabar"
            title="Pre-conteo visual/sonoro antes de grabar"
            value={metronome.countInMode}
            onChange={(e) => {
              const mode = e.target.value as CountInMode;
              onUpdateMetronome({
                countInMode: mode,
                countInBars: mode === '2_bars' ? 2 : 1,
              });
            }}
            className="atlas-metro-select"
          >
            <option value="countdown_321">3-2-1</option>
            <option value="1_bar">1 compás</option>
            <option value="2_bars">2 comp.</option>
            <option value="off">Sin conteo</option>
          </select>

          <button
            type="button"
            onClick={() => onUpdateMetronome({ countInSound: !metronome.countInSound })}
            aria-label="Sonido del pre-conteo"
            aria-pressed={metronome.countInSound}
            title={metronome.countInSound ? 'Sonido en pre-conteo activado' : 'Pre-conteo solo visual'}
            className={`atlas-metro-icon ${metronome.countInSound ? 'is-accent' : ''}`}
          >
            {metronome.countInSound ? <Volume2 className="w-3 h-3" /> : <VolumeX className="w-3 h-3" />}
          </button>
        </div>
      </div>
    </header>
  );
}
