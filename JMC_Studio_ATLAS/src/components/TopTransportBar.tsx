import type {MidiMeterBeat} from '../utils/tempoAnalysis';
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
  Sliders,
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
  { key: 'Alt + 1–5', desc: 'Cambiar espacio de trabajo' },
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
  mixerOpen,
  onRewindToStart,
  onPlayPause,
  onStop,
  onRecordToggle,
  onToggleLoop,
  onToggleToolbar,
  onToggleMixer,
  onUpdateMetronome,
  onOpenProjects,
  onOpenHardware,
  onOpenExport,
}: TopTransportBarProps) {
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const taps = useRef<number[]>([]);
  const [tapCount,setTapCount] = useState(0);
  const [bpmDraft,setBpmDraft] = useState<string|null>(null);
  const displayedBpm=autoMeter?.quarterBpm?Math.round(autoMeter.quarterBpm*10)/10:metronome.bpm;
  const commitBpm=(raw:string)=>{setBpmDraft(null);if(tapLocked||!raw.trim())return;const value=Number(raw.replace(',','.'));if(Number.isFinite(value))onUpdateMetronome({bpm:Math.max(40,Math.min(240,value)),followReferenceTempo:false});};
  const tapLocked = status === 'recording' || status === 'counting_in' || status === 'exporting';
  const handleTap = () => { if(tapLocked)return; const result=tapTempo(taps.current,performance.now());taps.current=result.taps;setTapCount(result.taps.length);if(result.bpm!==null)onUpdateMetronome({bpm:result.bpm,followReferenceTempo:false},true); };

  const isPlaying = status === 'playing';
  const isRecordingOrCounting = status === 'recording' || status === 'counting_in';
  const isExporting = status === 'exporting';
  const beatsPerBar = autoMeter?.numerator ?? computeMetronomeTimings(
    metronome.bpm,
    metronome.timeSignature,
    metronome.countInBars
  ).beatsPerBar;

  return (
    <header className="studio-topbar-shell relative w-full shrink-0">
      <div className="w-full studio-header-bar jmc-header-layout">
        <div className="jmc-brand" aria-label="JMC Studio">
          <div className="jmc-logo"><img src="/jmc-icon.png" alt="" width="44" height="44" /></div>
          <div><strong>JMC<span> Studio</span></strong><small>Audio · Video</small></div>
        </div>

        {/* Zone 2: Industrial DAW Transport + LCD Timecode + High-Precision Metronome & Pre-Count */}
        <div className="jmc-transport flex flex-wrap items-center gap-2 min-w-0">
          {/* Transport Buttons */}
          <div
            role="group"
            aria-label="Controles de transporte"
            className="flex items-center gap-0.5 studio-lcd p-0.5 rounded border border-[#2B303A] shrink-0"
          >
            <button
              type="button"
              onClick={onRewindToStart}
              disabled={isExporting || isRecordingOrCounting || !hasAnyTakes}
              aria-label="Volver al inicio (00:00.0)"
              title="Volver al inicio (Inicio / 0)"
              className="h-9 w-9 flex items-center justify-center rounded-sm text-[#D4D4D8] hover:bg-[#232732] hover:text-jmc-accent disabled:opacity-35 transition-colors"
            >
              <SkipBack className="w-3.5 h-3.5 fill-current" />
            </button>

            <button
              type="button"
              onClick={onStop}
              disabled={isExporting}
              aria-label="Detener reproducción o grabación"
              title="Detener (S / Esc)"
              className="h-9 w-9 flex items-center justify-center rounded-sm text-[#D4D4D8] hover:bg-[#232732] hover:text-white disabled:opacity-40 transition-colors"
            >
              <Square className="w-3 h-3 fill-current" />
            </button>

            <button
              type="button"
              onClick={onPlayPause}
              disabled={isExporting || isRecordingOrCounting || !hasAnyTakes}
              aria-label={isPlaying ? 'Pausar mezcla' : 'Reproducir mezcla'}
              title={isPlaying ? 'Pausar (Espacio)' : 'Reproducir mezcla (Espacio)'}
              className={`h-9 w-9 flex items-center justify-center rounded-sm transition-colors disabled:opacity-35 ${
                isPlaying
                  ? 'bg-[#84CC16] text-[#090A0C] shadow-[0_0_12px_rgba(132,204,22,0.45)]'
                  : 'text-[#F4F4F5] hover:bg-[#232732]'
              }`}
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
              className={`h-9 px-3 flex items-center gap-1.5 rounded-md font-display text-xs font-bold tracking-normal transition-colors whitespace-nowrap disabled:opacity-40 ${
                isRecordingOrCounting
                  ? 'bg-[#EF4444] text-white shadow-[0_0_16px_rgba(239,68,68,0.55)]'
                  : 'bg-[#2B1214] hover:bg-[#43181B] text-[#FCA5A5] border border-[#EF4444]/55'
              }`}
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
              className={`h-9 w-9 flex items-center justify-center rounded-sm transition-colors ${
                loopEnabled
                  ? 'bg-jmc-accent/15 text-jmc-accent border border-jmc-accent/50'
                  : 'text-[#8C95A6] hover:bg-[#232732] hover:text-white'
              }`}
            >
              <Repeat className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Recessed LCD Timecode Display */}
          <div
            aria-label="Tiempo de reproducción"
            className="h-10 px-3 flex items-center gap-1 rounded studio-lcd border border-[#2B303A] font-mono-tabular text-xs shrink-0"
          >
            <span className="text-jmc-accent font-bold tracking-tight">
              {formatTimecode(currentTimeSec)}
            </span>
            <span className="text-[#525A68]">/</span>
            <span className="text-[#9CA3AF]">{formatTimecode(totalDurationSec)}</span>
          </div>

          {/* Precision Metronome & Pre-Count LCD Strip */}
          <div
            role="group"
            aria-label="Controles de metrónomo y pre-conteo"
            className="flex items-center gap-1 studio-lcd px-1.5 py-0.5 rounded border border-[#2B303A] h-8 shrink-0"
          >
            <button
              type="button"
              onClick={() => onUpdateMetronome({ enabled: !metronome.enabled })}
              aria-label="Activar o desactivar metrónomo"
              aria-pressed={metronome.enabled}
              title="Metrónomo durante grabación y reproducción (C)"
              className={`h-6 px-1.5 rounded-sm text-xs font-semibold transition-colors whitespace-nowrap flex items-center gap-1 ${
                metronome.enabled
                  ? 'bg-jmc-accent/15 text-jmc-accent border border-jmc-accent/50'
                  : 'text-[#8C95A6] hover:text-white hover:bg-[#1E222B] border border-transparent'
              }`}
            >
              <span>Clic</span>
              <span className="font-mono-tabular text-[10px]">
                {metronome.enabled ? 'ON' : 'OFF'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => onUpdateMetronome({ followReferenceTempo: !metronome.followReferenceTempo })}
              aria-label={metronome.followReferenceTempo ? 'Desactivar seguimiento del tempo de la guía' : 'Seguir el tempo de la guía'}
              aria-pressed={metronome.followReferenceTempo}
              title={
                metronome.followReferenceTempo
                  ? 'El clic seguirá el pulso de la referencia o de la primera toma'
                  : 'El clic usará el BPM manual'
              }
              className={`h-6 px-1.5 rounded-sm text-[10px] font-bold tracking-wide transition-colors whitespace-nowrap border ${
                metronome.followReferenceTempo
                  ? 'bg-[#84CC16]/15 text-[#A3E635] border-[#84CC16]/50'
                  : 'bg-[#14171E] text-[#8C95A6] border-[#2F3542] hover:text-white'
              }`}
            >
              {metronome.followReferenceTempo ? 'AUTO' : 'MANUAL'}
            </button>

            {/* Interactive Beat Step LEDs */}
            <div className="hidden 2xl:flex items-center gap-1" aria-hidden="true">
              {Array.from({ length: beatsPerBar }, (_, idx) => {
                const beatNum = idx + 1;
                const isLit = metroBeat === beatNum;
                const isAccent = beatNum === 1;
                return (
                  <span
                    key={beatNum}
                    className={`w-1.5 h-3 rounded-[1px] transition-colors duration-75 ${
                      isLit
                        ? isAccent
                          ? 'bg-[#EF4444] shadow-[0_0_8px_rgba(239,68,68,0.85)]'
                          : 'bg-jmc-accent shadow-[0_0_8px_rgba(250,204,21,0.8)]'
                        : 'bg-[#20242D]'
                    }`}
                  />
                );
              })}
            </div>

            <label className="flex items-center gap-1 text-xs text-[#9CA3AF] shrink-0">
              <span className="sr-only">Tempo en BPM</span>
              <input
                type="text"
                inputMode="decimal"
                value={bpmDraft??String(displayedBpm)}
                disabled={tapLocked}
                onFocus={()=>setBpmDraft(String(displayedBpm))}
                onBlur={e=>{if(bpmDraft!==null&&e.target.value!==String(displayedBpm))commitBpm(e.target.value);else setBpmDraft(null);}}
                onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();e.currentTarget.blur();}else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setBpmDraft(null);e.currentTarget.value=String(displayedBpm);e.currentTarget.blur();}}}
                onChange={e=>setBpmDraft(e.target.value)}
                aria-label="BPM del metrónomo"
                className="w-16 bg-[#14171E] text-white font-mono-tabular text-xs font-bold px-1 py-0.5 rounded-sm border border-[#2F3542] text-center focus:outline-none focus:border-jmc-accent [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
              />
              <span className="font-mono-tabular text-[9px] text-[#8C95A6]">BPM</span>
            </label>

            <button type="button" className="jmc-tap-tempo" disabled={tapLocked} onClick={handleTap} aria-label="Tap Tempo" title="Marca el pulso al menos cuatro veces. Cambia a MANUAL sin borrar el mapa AUTO. Disponible durante reproducción, pausa o detención.">TAP{tapCount>0&&tapCount<4?` ${tapCount}/4`:''}</button>
            <label className="jmc-click-phase" title="Desfase exclusivo del clic. Positivo lo retrasa; negativo lo adelanta. No mueve las pistas.">Clic ms <input type="number" aria-label="Fase del clic (ms)" min={-500} max={500} step={5} value={metronome.clickOffsetMs??0} disabled={tapLocked} onChange={e=>onUpdateMetronome({clickOffsetMs:Math.max(-500,Math.min(500,Number(e.target.value)||0))})}/></label>
            {autoMeter ? <span title="Compás leído del MIDI; cambia automáticamente" aria-label="Compás MIDI automático" className="jmc-click-phase">{autoMeter.numerator}/{autoMeter.denominator} · MIDI</span> : <select
              aria-label="Compás del metrónomo"
              value={metronome.timeSignature}
              onChange={(e) =>
                onUpdateMetronome({ timeSignature: e.target.value as TimeSignature })
              }
              className="bg-[#14171E] text-[#F4F4F5] font-mono-tabular text-xs px-1 py-0.5 rounded-sm border border-[#2F3542] focus:outline-none focus:border-jmc-accent shrink-0"
            >
              <option value="4/4">4/4</option>
              <option value="3/4">3/4</option>
              <option value="6/8">6/8</option>
            </select>}

            <div className="h-4 w-px bg-[#2B303A] shrink-0" aria-hidden="true" />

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
              className="bg-[#14171E] text-[#D4D4D8] text-xs px-1.5 py-0.5 rounded-sm border border-[#2F3542] focus:outline-none focus:border-jmc-accent shrink-0"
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
              title={
                metronome.countInSound
                  ? 'Sonido en pre-conteo activado (clic para solo visual)'
                  : 'Pre-conteo solo visual (clic para activar sonido)'
              }
              className={`h-6 w-6 flex items-center justify-center rounded-sm border transition-colors shrink-0 ${
                metronome.countInSound
                  ? 'bg-jmc-accent/15 border-jmc-accent/50 text-jmc-accent'
                  : 'bg-[#14171E] border-[#2F3542] text-[#71717A] hover:text-white'
              }`}
            >
              {metronome.countInSound ? (
                <Volume2 className="w-3 h-3" />
              ) : (
                <VolumeX className="w-3 h-3" />
              )}
            </button>
          </div>
        </div>

        {/* Zone 3: Collapsible Panels, Sessions, Hardware & Primary Export CTA */}
        <div className="jmc-header-actions flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onToggleToolbar}
            aria-expanded={toolbarOpen}
            aria-label={toolbarOpen ? 'Ocultar barra de cuadrícula y herramientas' : 'Mostrar barra de cuadrícula y herramientas'}
            title={toolbarOpen ? 'Ocultar barra de cuadrícula' : 'Mostrar barra de cuadrícula'}
            className={`h-9 px-2 flex items-center gap-1 rounded text-xs font-semibold border transition-colors whitespace-nowrap shrink-0 ${
              toolbarOpen
                ? 'bg-[#1D212B] text-[#F4F4F5] border-[#384050]'
                : 'bg-[#14171E] text-[#9CA3AF] hover:text-white border-[#2A303B]'
            }`}
          >
            <LayoutGrid className="w-3.5 h-3.5 text-jmc-accent" aria-hidden="true" />
            <span className="inline">Cuadrícula</span>
          </button>

          <button
            type="button"
            onClick={onToggleMixer}
            aria-expanded={mixerOpen}
            aria-label={mixerOpen ? 'Ocultar mezclador' : 'Abrir mezclador'}
            title={mixerOpen ? 'Colapsar mezclador' : 'Abrir mezclador multipista'}
            className={`h-9 px-2 flex items-center gap-1 rounded text-xs font-semibold border transition-colors whitespace-nowrap shrink-0 ${
              mixerOpen
                ? 'bg-jmc-accent/15 text-jmc-accent border-jmc-accent/60'
                : 'bg-[#181B22] hover:bg-[#232833] text-[#F4F4F5] border-[#303642]'
            }`}
          >
            <Sliders className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Mezclador</span>
          </button>

          <button
            type="button"
            onClick={onOpenHardware}
            title="Cámara, interfaz de audio y calibración"
            className="h-9 px-2 flex items-center gap-1 rounded text-xs font-medium bg-[#181B22] hover:bg-[#232833] text-[#F4F4F5] border border-[#303642] transition-colors whitespace-nowrap shrink-0"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-[#A1A1AA]" aria-hidden="true" />
            <span>Dispositivos</span>
          </button>

          <button
            type="button"
            onClick={onOpenProjects}
            title="Sesiones guardadas en este PC"
            className="h-9 px-2 flex items-center gap-1 rounded text-xs font-medium bg-[#181B22] hover:bg-[#232833] text-[#F4F4F5] border border-[#303642] transition-colors whitespace-nowrap shrink-0"
          >
            <FolderOpen className="w-3.5 h-3.5 text-jmc-accent" aria-hidden="true" />
            <span className="inline">Sesiones</span>
            {savedProjectsCount > 0 && (
              <span className="font-mono-tabular text-[10px] text-jmc-accent">
                ({savedProjectsCount})
              </span>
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
              className={`h-9 w-7.5 flex items-center justify-center rounded border transition-colors shrink-0 ${
                shortcutsOpen
                  ? 'bg-jmc-accent/15 border-jmc-accent/60 text-jmc-accent'
                  : 'bg-[#181B22] hover:bg-[#232833] border-[#303642] text-[#A1A1AA] hover:text-white'
              }`}
            >
              <Keyboard className="w-3.5 h-3.5" />
            </button>

            {shortcutsOpen && (
              <div
                role="region"
                aria-label="Lista de atajos de teclado"
                className="absolute right-0 top-9 z-50 w-64 rounded bg-[#111318] border border-[#343A47] shadow-[0_16px_40px_rgba(0,0,0,0.85)] overflow-hidden"
              >
                <div className="jmc-divider h-1 w-full" aria-hidden="true" />
                <div className="px-3 py-2 border-b border-[#252A34] flex items-center justify-between">
                  <span className="font-display text-xs font-bold tracking-wider text-jmc-accent">
                    Atajos de estudio
                  </span>
                  <button
                    type="button"
                    onClick={() => setShortcutsOpen(false)}
                    className="text-[10px] text-[#9CA3AF] hover:text-white"
                  >
                    Cerrar
                  </button>
                </div>
                <ul className="p-2 space-y-1.5 text-xs">
                  {SHORTCUTS.map((s) => (
                    <li key={s.key} className="flex items-center justify-between gap-2">
                      <span className="text-[#D4D4D8] text-xs">{s.desc}</span>
                      <kbd className="px-1.5 py-0.5 rounded-sm bg-[#090A0C] border border-[#323846] font-mono-tabular text-[10px] font-bold text-jmc-accent whitespace-nowrap">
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
            className="h-9 px-3 flex items-center gap-1.5 rounded font-display text-xs font-bold tracking-normal bg-jmc-accent hover:bg-jmc-accent-hover text-[#090A0C] shadow-[0_0_16px_rgba(250,204,21,0.28)] transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Exportar Video</span>
          </button>
        </div>
      </div>

      {/* Signature 2-Tone Ska 3px Checkered Accent Rail */}
      <div className="jmc-divider h-[3px] w-full opacity-90" aria-hidden="true" />
    </header>
  );
}
