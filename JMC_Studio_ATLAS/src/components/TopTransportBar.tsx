/**
 * JMC STUDIO · ATLAS 3.5.2 — FLAGSHIP GLASS UNIFIED TOPBAR (Section 02).
 * Structural realization of Concept06:
 *   - Unified 56px topbar (brand + segmented 7-workspace pill nav + OLED floating transport + right actions).
 *   - No permanent left sidebar: 100% horizontal viewport dedicated to the active studio workspace.
 *   - Compact secondary utility row only when contextual workspace panels or metronome extras need room,
 *     guaranteeing Play / Stop / REC and all 7 real workspaces stay visible at 1366x768, 1920x1080, and 800x540.
 */
import type { MidiMeterBeat } from '../utils/tempoAnalysis';
import { useState, useRef } from 'react';
import versionInfo from '../../version.json';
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
  RotateCcw,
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
import type { WorkspaceId } from '../utils/workspaceLayout';
import { computeMetronomeTimings, formatTimecode } from '../utils/audioMath';

interface TopTransportBarProps {
  workspace: WorkspaceId;
  smartBusy?: boolean;
  onSwitchWorkspace: (ws: WorkspaceId) => void;
  activePanels?: { browser: boolean; dock: boolean; inspector: boolean };
  panelPolicy?: { allowBrowser: boolean; allowDock: boolean; allowInspector: boolean };
  onTogglePanel?: (panel: 'browser' | 'dock' | 'inspector') => void;
  onResetLayout?: () => void;
  onCycleFlagshipTheme?: () => void;
  activeThemeName?: string;
  hardwareLabel?: string;
  status: TransportStatus;
  currentTimeSec: number;
  totalDurationSec: number;
  loopEnabled: boolean;
  metronome: MetronomeSettings;
  rehearsalMode: CountInMode;
  rehearsalBeat: number | null;
  onRehearsalModeChange: (mode: CountInMode) => void;
  metroBeat: number;
  autoMeter?: MidiMeterBeat;
  autoSourceLabel?: string | null;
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

const WORKSPACE_NAV: { id: WorkspaceId; label: string; shortLabel: string; lockedDuringRec: boolean }[] = [
  { id: 'home', label: 'Inicio', shortLabel: 'Inicio', lockedDuringRec: true },
  { id: 'record', label: 'Grabación', shortLabel: 'Grabar', lockedDuringRec: false },
  { id: 'mix', label: 'Mezcla', shortLabel: 'Mezcla', lockedDuringRec: false },
  { id: 'edit', label: 'Edición', shortLabel: 'Estudio', lockedDuringRec: false },
  { id: 'smart', label: 'Smart Session', shortLabel: 'Smart', lockedDuringRec: true },
  { id: 'export', label: 'Exportación', shortLabel: 'Exportar', lockedDuringRec: true },
  { id: 'system', label: 'Sistema', shortLabel: 'Sistema', lockedDuringRec: true },
];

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
  workspace,
  smartBusy = false,
  onSwitchWorkspace,
  activePanels = { browser: false, dock: false, inspector: false },
  panelPolicy = { allowBrowser: false, allowDock: false, allowInspector: false },
  onTogglePanel,
  onResetLayout,
  onCycleFlagshipTheme,
  activeThemeName = 'Obsidian Mint',
  hardwareLabel,
  status,
  currentTimeSec,
  totalDurationSec,
  loopEnabled,
  metronome,
  rehearsalMode,
  rehearsalBeat,
  onRehearsalModeChange,
  metroBeat,
  autoMeter,
  autoSourceLabel = null,
  hasAnyTakes,
  armedTrackName,
  savedProjectsCount,
  toolbarOpen,
  projectName = 'Nueva sesión',
  versionLabel = versionInfo.version,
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
  const [metroExtraOpen, setMetroExtraOpen] = useState(false);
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
  const meterDisplay = autoMeter ? `${autoMeter.numerator}/${autoMeter.denominator}` : metronome.timeSignature;
  const hasContextPanels = panelPolicy.allowBrowser || panelPolicy.allowDock || panelPolicy.allowInspector;

  return (
    <header className="studio-topbar-shell flagship-topbar-shell relative w-full shrink-0">
      {/* UNIFIED FLAGSHIP TOPBAR (56px primary band) */}
      <div className="flagship-topbar atlas-title-bar" data-testid="atlas-title-bar">
        {/* 1. Brand (Official JMC Studio Logo + ATLAS) */}
        <button
          type="button"
          className="flagship-brand"
          aria-label="JMC Studio ATLAS — Ir a Inicio"
          title={`${projectName} · ATLAS ${versionLabel}`}
          onClick={() => onSwitchWorkspace('home')}
        >
          <span className="flagship-brand-mark">
            <img src="/jmc-icon.png" alt="" width="20" height="20" className="rounded-[4px] shrink-0" />
          </span>
          <span className="flagship-brand-text">
            <strong className="atlas-title-name">ATLAS</strong>
            <span className="atlas-version-chip">{versionLabel}</span>
          </span>
        </button>

        {/* 2. Segmented Pill Navigation (All 7 Real Workspaces) */}
        <nav
          className="flagship-pill-group jmc-workspace-tabs"
          data-testid="atlas-top-nav"
          aria-label="Espacios de trabajo"
        >
          {WORKSPACE_NAV.map(({ id, label, shortLabel, lockedDuringRec }) => {
            const disabled =
              isExporting ||
              smartBusy ||
              (lockedDuringRec && isRecordingOrCounting);
            const active = workspace === id;
            return (
              <button
                key={id}
                type="button"
                data-testid={`nav-ws-${id}`}
                aria-pressed={active}
                disabled={disabled}
                title={label}
                onClick={() => onSwitchWorkspace(id)}
                className={active ? 'on accent-pill' : ''}
              >
                <span className="hidden 2xl:inline">{label}</span>
                <span className="2xl:hidden">{shortLabel}</span>
              </button>
            );
          })}
        </nav>

        {/* 3. Floating OLED Transport (Always accessible) */}
        <div
          className="flagship-transport-oled jmc-transport"
          data-testid="atlas-transport-bar"
          role="group"
          aria-label="Controles de transporte"
        >
          <button
            type="button"
            onClick={onRewindToStart}
            disabled={isExporting || isRecordingOrCounting || !hasAnyTakes}
            aria-label="Volver al inicio (00:00.0)"
            title="Volver al inicio (Inicio / 0)"
            className="flagship-btn icon sm"
          >
            <SkipBack className="w-3.5 h-3.5 fill-current" />
          </button>

          <button
            type="button"
            onClick={onStop}
            disabled={isExporting}
            aria-label="Detener reproducción o grabación"
            title="Detener (S / Esc)"
            className="flagship-btn icon sm"
          >
            <Square className="w-3 h-3 fill-current" />
          </button>

          <button
            type="button"
            onClick={onPlayPause}
            disabled={isExporting || isRecordingOrCounting || !hasAnyTakes}
            aria-label={isPlaying ? 'Pausar mezcla' : 'Reproducir mezcla'}
            title={isPlaying ? 'Pausar (Espacio)' : 'Reproducir mezcla (Espacio)'}
            className={`flagship-btn icon sm ${isPlaying ? 'cta' : 'on'}`}
          >
            {isPlaying ? (
              <Pause className="w-3.5 h-3.5 fill-current" />
            ) : (
              <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
            )}
          </button>

          <select
            aria-label="Preconteo de ensayo"
            title="Preconteo de ensayo al pulsar Play"
            value={rehearsalMode}
            disabled={isPlaying || isExporting || isRecordingOrCounting || rehearsalBeat !== null}
            onChange={event => onRehearsalModeChange(event.target.value as CountInMode)}
            className="flagship-select"
          >
            <option value="off">Ensayo sin conteo</option>
            <option value="countdown_321">Ensayo 3-2-1</option>
            <option value="1_bar">Ensayo 1 compás</option>
            <option value="2_bars">Ensayo 2 compases</option>
          </select>
          {rehearsalBeat !== null && <output aria-label="Pulso del preconteo de ensayo">{rehearsalBeat}</output>}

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
            className={`flagship-btn icon sm rec-btn ${isRecordingOrCounting ? 'on' : ''}`}
          >
            <Circle className="w-2.5 h-2.5 fill-current" />
          </button>

          {/* OLED Clock Readout */}
          <div className="flagship-t-clock mono" aria-label="Tiempo de reproducción">
            <strong>{formatTimecode(currentTimeSec)}</strong>
            <small>
              {formatTimecode(totalDurationSec)} · {meterDisplay}
              {metroBeat > 0 ? ` · ${metroBeat}/${beatsPerBar}` : ''}
            </small>
          </div>

          {/* BPM Pill + TAP */}
          <div className="flagship-bpm-pill mono">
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
            />
            <span className="flagship-bpm-unit">BPM</span>
            <button
              type="button"
              className="flagship-tap-btn jmc-tap-tempo"
              disabled={tapLocked}
              onClick={handleTap}
              aria-label="Tap Tempo"
              title="Marca el pulso 4 veces. Disponible durante reproducción, pausa o detención."
            >
              TAP{tapCount > 0 && tapCount < 4 ? ` ${tapCount}` : ''}
            </button>
          </div>

          {/* Always-visible AUTO / MANUAL Smart Metronome toggle (F02) */}
          <button
            type="button"
            data-testid="metronome-auto-toggle"
            onClick={() => onUpdateMetronome({ followReferenceTempo: !metronome.followReferenceTempo })}
            aria-label={
              metronome.followReferenceTempo
                ? 'Metrónomo en modo AUTO (siguiendo mapa de guía). Clic para cambiar a MANUAL'
                : 'Metrónomo en modo MANUAL. Clic para activar modo AUTO (seguir mapa de guía)'
            }
            aria-pressed={metronome.followReferenceTempo}
            title={
              metronome.followReferenceTempo
                ? autoSourceLabel
                  ? `AUTO activo · Siguiendo: ${autoSourceLabel}`
                  : 'AUTO activo · Esperando mapa de guía MIDI o Smart Session'
                : autoSourceLabel
                ? `MANUAL · Mapa disponible (${autoSourceLabel}). Clic para volver a AUTO`
                : 'MANUAL · Importa un MIDI o analiza una guía en Smart Session para usar AUTO'
            }
            className={`flagship-btn sm mono ${metronome.followReferenceTempo ? 'on' : ''}`}
          >
            {metronome.followReferenceTempo ? 'AUTO' : 'MANUAL'}
          </button>

          {/* Click / Loop / Metronome Popover */}
          <button
            type="button"
            onClick={() => onUpdateMetronome({ enabled: !metronome.enabled })}
            aria-label="Activar o desactivar metrónomo"
            aria-pressed={metronome.enabled}
            title="Metrónomo durante grabación y reproducción (C)"
            className={`flagship-btn sm ${metronome.enabled ? 'on' : ''}`}
          >
            Clic
          </button>

          <button
            type="button"
            onClick={onToggleLoop}
            disabled={isExporting}
            aria-label="Activar o desactivar bucle"
            aria-pressed={loopEnabled}
            title="Reproducción en bucle (L)"
            className={`flagship-btn icon sm ${loopEnabled ? 'on' : ''}`}
          >
            <Repeat className="w-3.5 h-3.5" />
          </button>

          {/* Compact Metronome Extras Popover (Meter, Count-in, Phase, Active Source) */}
          <div className="relative">
            <button
              type="button"
              data-testid="metronome-meter-btn"
              onClick={() => setMetroExtraOpen((v) => !v)}
              aria-expanded={metroExtraOpen}
              aria-label="Ajustes de compás y pre-conteo"
              title={
                autoMeter
                  ? `Compás activo del mapa: ${autoMeter.numerator}/${autoMeter.denominator} (Compás ${autoMeter.bar}) · Clic para pre-conteo y fase`
                  : `Compás ${meterDisplay} · Clic para cambiar compás, pre-conteo y fase del clic`
              }
              className={`flagship-btn sm mono ${metroExtraOpen || autoMeter ? 'on' : ''}`}
            >
              {meterDisplay}
            </button>
            {metroExtraOpen && (
              <div
                role="region"
                aria-label="Controles de metrónomo y pre-conteo"
                className="flagship-popover right-0 top-9 w-64"
              >
                <div className="flagship-popover-h">
                  <span>Metrónomo y Pre-conteo</span>
                  <button type="button" onClick={() => setMetroExtraOpen(false)}>Cerrar</button>
                </div>
                <div className="p-2.5 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--muted)]">Seguimiento tempo</span>
                    <button
                      type="button"
                      onClick={() => onUpdateMetronome({ followReferenceTempo: !metronome.followReferenceTempo })}
                      aria-label={metronome.followReferenceTempo ? 'Desactivar seguimiento del tempo de la guía' : 'Seguir el tempo de la guía'}
                      aria-pressed={metronome.followReferenceTempo}
                      className={`flagship-btn sm ${metronome.followReferenceTempo ? 'on' : ''}`}
                    >
                      {metronome.followReferenceTempo ? 'AUTO' : 'MANUAL'}
                    </button>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--muted)]">Compás</span>
                    {autoMeter ? (
                      <span className="mono text-[var(--accent)]">{autoMeter.numerator}/{autoMeter.denominator} · MIDI</span>
                    ) : (
                      <select
                        aria-label="Compás del metrónomo"
                        value={metronome.timeSignature}
                        onChange={(e) => onUpdateMetronome({ timeSignature: e.target.value as TimeSignature })}
                        className="flagship-select"
                      >
                        <option value="4/4">4/4</option>
                        <option value="3/4">3/4</option>
                        <option value="6/8">6/8</option>
                      </select>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--muted)]">Pre-conteo</span>
                    <div className="flex items-center gap-1">
                      <select
                        aria-label="Modo de pre-conteo antes de grabar"
                        value={metronome.countInMode}
                        onChange={(e) => {
                          const mode = e.target.value as CountInMode;
                          onUpdateMetronome({
                            countInMode: mode,
                            countInBars: mode === '2_bars' ? 2 : 1,
                          });
                        }}
                        className="flagship-select"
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
                        className={`flagship-btn icon sm ${metronome.countInSound ? 'on' : ''}`}
                      >
                        {metronome.countInSound ? <Volume2 className="w-3 h-3" /> : <VolumeX className="w-3 h-3" />}
                      </button>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--muted)]">Fase clic (ms)</span>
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
                      className="flagship-select w-20 text-right mono"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 4. Right Actions: Context Panels, Hardware, Sessions, Theme, Export CTA */}
        <div className="flagship-topbar-right">
          {hasContextPanels && onTogglePanel && (
            <div className="flagship-context-panels" aria-label="Paneles del espacio de trabajo">
              {panelPolicy.allowBrowser && (
                <button
                  type="button"
                  data-testid="toggle-atlas-browser"
                  aria-pressed={activePanels.browser}
                  onClick={() => onTogglePanel('browser')}
                  title="Mostrar/ocultar JMC Browser"
                  className={`flagship-btn icon sm ${activePanels.browser ? 'on' : ''}`}
                >
                  ◧
                </button>
              )}
              {panelPolicy.allowDock && (
                <button
                  type="button"
                  data-testid="toggle-atlas-dock"
                  aria-pressed={activePanels.dock}
                  onClick={() => onTogglePanel('dock')}
                  title="Mostrar/ocultar Dock SIGNAL TRACE / MIDI"
                  className={`flagship-btn icon sm ${activePanels.dock ? 'on' : ''}`}
                >
                  ◫
                </button>
              )}
              {panelPolicy.allowInspector && (
                <button
                  type="button"
                  data-testid="toggle-atlas-inspector"
                  aria-pressed={activePanels.inspector}
                  onClick={() => onTogglePanel('inspector')}
                  title="Mostrar/ocultar Smart Inspector derecho"
                  className={`flagship-btn icon sm ${activePanels.inspector ? 'on' : ''}`}
                >
                  ◨
                </button>
              )}
              {onResetLayout && (
                <button
                  type="button"
                  data-testid="reset-atlas-layout"
                  onClick={onResetLayout}
                  title="Restaurar distribución del espacio actual"
                  className="flagship-btn icon sm"
                >
                  <RotateCcw className="w-3 h-3" />
                </button>
              )}
            </div>
          )}

          {workspace === 'record' && (
            <button
              type="button"
              onClick={onToggleToolbar}
              aria-expanded={toolbarOpen}
              aria-label={toolbarOpen ? 'Ocultar barra de cuadrícula y herramientas' : 'Mostrar barra de cuadrícula y herramientas'}
              title="Mostrar/ocultar barra de cuadrícula en Grabación"
              className={`flagship-btn icon sm ${toolbarOpen ? 'on' : ''}`}
            >
              <LayoutGrid className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}

          <button
            type="button"
            onClick={onOpenHardware}
            title={hardwareLabel ? `Dispositivos · ${hardwareLabel}` : 'Cámara, interfaz de audio, MIDI y calibración'}
            className="flagship-hw-pill"
          >
            <span className="flagship-dot" aria-hidden="true" />
            <SlidersHorizontal className="w-3 h-3 shrink-0 hidden xl:block" aria-hidden="true" />
            <span className="hw-txt">Dispositivos</span>
          </button>

          <button
            type="button"
            onClick={onOpenProjects}
            title={`Sesiones guardadas (${savedProjectsCount})`}
            className="flagship-btn sm"
          >
            <FolderOpen className="w-3.5 h-3.5 text-[var(--accent)]" aria-hidden="true" />
            <span className="hidden xl:inline">Sesiones</span>
            {savedProjectsCount > 0 && (
              <span className="mono text-[10px] text-[var(--accent)]">({savedProjectsCount})</span>
            )}
          </button>

          {onCycleFlagshipTheme && (
            <button
              type="button"
              data-testid="cycle-flagship-theme"
              onClick={onCycleFlagshipTheme}
              title={`Cambiar acento Flagship Glass (actual: ${activeThemeName})`}
              aria-label={`Cambiar tema de color (${activeThemeName})`}
              className="flagship-btn icon sm"
            >
              ◐
            </button>
          )}

          {/* Keyboard Shortcuts Popover */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setShortcutsOpen((v) => !v)}
              aria-expanded={shortcutsOpen}
              aria-label="Ver atajos de teclado"
              title="Atajos de teclado de estudio"
              className={`flagship-btn icon sm ${shortcutsOpen ? 'on' : ''}`}
            >
              <Keyboard className="w-3.5 h-3.5" />
            </button>
            {shortcutsOpen && (
              <div
                role="region"
                aria-label="Lista de atajos de teclado"
                className="flagship-popover right-0 top-9 w-64"
              >
                <div className="flagship-popover-h">
                  <span>Atajos de estudio</span>
                  <button type="button" onClick={() => setShortcutsOpen(false)}>Cerrar</button>
                </div>
                <ul className="p-2.5 space-y-1.5 text-xs">
                  {SHORTCUTS.map((s) => (
                    <li key={s.key} className="flex items-center justify-between gap-2">
                      <span className="text-[var(--text)] text-xs">{s.desc}</span>
                      <kbd className="px-1.5 py-0.5 rounded bg-[#080a0f] border border-white/10 mono text-[10px] font-bold text-[var(--accent)] whitespace-nowrap">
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
            className="flagship-btn cta sm"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden lg:inline">Exportar</span>
          </button>
        </div>
      </div>
    </header>
  );
}
