/**
 * JMC STUDIO · ATLAS 3.5.0 — SIGNAL CONSOLE (Section 4 & 5).
 * Vertical aligned studio console with strict channel strip order:
 * Identificador -> Input -> Inserts (distinct VSTi + FX) -> Sends -> Pan ->
 * Arm/Monitor -> Mute/Solo -> Fader + Medidor -> Output -> Nombre.
 * Exact strip metrics: Standard 96px, Compact 76px, Master 116px anchored right.
 * Shared Contextual Right Dock (Plugins / Inspector) — never duplicates the console.
 */
import { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { ChannelInsertRack, resolveOrderedInserts, splitInsertsToLegacy } from './ChannelInsertRack';
import { ensureVstSlotInstance } from '../audio/vstGraphBridge';
import { SIGNAL_DSP_CATALOG, createDefaultDspSlot } from '../audio/signalDspRack';
import {
  createVst3Instance,
  deleteVst3Instance,
  getVst3Instance,
  openVst3NativeGui,
  updateVst3Instance,
  VstHostRequestError,
  type HostedVstInstance,
  type VstCatalogResponse,
} from '../utils/vstHostClient';
import { usePluginCatalog } from '../hooks/usePluginCatalog';
import { RotateCcw } from 'lucide-react';
import type {
  ChannelInsertItem,
  ChannelMixSettings,
  MasterSettings,
  MetronomeSettings,
  MixBusConfig,
  ReverbRoomType,
  SignalDspProcessorType,
  TrackState,
  VstPluginSlot,
} from '../types/studio';
import {
  computeEffectiveAudible,
  formatFaderDb,
  formatPanLabel,
} from '../utils/audioMath';
import { VuMeter } from './VuMeter';
import { JMC_PLUGIN_DRAG_MIME, type DragPluginPayload } from './AtlasBrowserDock';

interface MixerPanelProps {
  rackOnly?: boolean;
  rackOpenRequest?: number;
  docked?: boolean;
  inspectorOpen?: boolean;
  onCloseInspector?: () => void;
  targetScope: string;
  onSelectScope: (scope: string) => void;
  locked?: boolean;
  tracks: TrackState[];
  armedTrackId: number;
  master: MasterSettings;
  metronome: MetronomeSettings;
  onUpdateTrackMix: (trackId: number, patch: Partial<ChannelMixSettings>) => void;
  onResetTrackMix: (trackId: number) => void;
  onSelectArm: (trackId: number) => void;
  onUpdateMaster: (patch: Partial<MasterSettings>) => void;
  onUpdateMetronome: (patch: Partial<MetronomeSettings>) => void;
  onCreateInstrumentTrack?: () => void;
  onOpenPianoRoll?: (trackId: number) => void;
  onDeleteTrack?: (trackId: number) => void;
  onRenameTrack?: (trackId: number, name: string) => void;
  onRecolorTrack?: (trackId: number, color: string) => void;
  onDuplicateTrack?: (trackId: number) => void;
  onDropPluginOnTrack?: (trackId: number, payload: DragPluginPayload) => void;
  onDropVstiOnEmptyArea?: (payload: DragPluginPayload) => void;
  onToggleBrowser?: () => void;
  browserOpen?: boolean;
}

const ROOM_OPTIONS: { value: ReverbRoomType; label: string }[] = [
  { value: 'small_room', label: 'Small' },
  { value: 'hall', label: 'Hall' },
  { value: 'plate', label: 'Plate' },
];

type ConsoleDensity = 'standard' | 'compact';

/** Pure visual bipolar pan arc bound to real pan [-1, 1]; no state or timers. */
function PanKnobVisual({ pan }: { pan: number }) {
  const clamped = Math.max(-1, Math.min(1, pan || 0));
  const angle = clamped * 135;
  const r = 11;
  const cx = 16;
  const cy = 16;
  const rad = ((angle - 90) * Math.PI) / 180;
  const x1 = cx + r * Math.cos(rad);
  const y1 = cy + r * Math.sin(rad);
  const sweep = clamped >= 0 ? 1 : 0;
  const arc =
    Math.abs(clamped) < 0.02
      ? ''
      : `M ${cx} ${cy - r} A ${r} ${r} 0 0 ${sweep} ${x1.toFixed(1)} ${y1.toFixed(1)}`;
  return (
    <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true" className="shrink-0">
      <path
        d="M 8.2 23.8 A 11 11 0 1 1 23.8 23.8"
        fill="none"
        stroke="rgba(255,255,255,0.14)"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      {arc && (
        <path
          d={arc}
          fill="none"
          stroke="var(--accent, #2ee6c5)"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
      )}
      <circle cx="16" cy="16" r="7.5" fill="#161c2a" stroke="rgba(255,255,255,0.18)" strokeWidth="1" />
      <g transform={`rotate(${angle} 16 16)`}>
        <line x1="16" y1="9.5" x2="16" y2="13.5" stroke="var(--accent, #2ee6c5)" strokeWidth="2" strokeLinecap="round" />
      </g>
    </svg>
  );
}

/** Compact interactive rotary knob for per-channel EQ (Agudos/Medios/Graves) and Reverb. */
function CompactRotaryKnob({
  label,
  ariaLabel,
  value,
  min,
  max,
  step = 1,
  defaultValue = 0,
  bipolar = false,
  formatValue,
  disabled = false,
  onChange,
}: {
  label: string;
  ariaLabel: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue?: number;
  bipolar?: boolean;
  formatValue: (v: number) => string;
  disabled?: boolean;
  onChange: (next: number) => void;
}) {
  const clamped = Math.max(min, Math.min(max, Number.isFinite(value) ? value : defaultValue));
  const norm = max > min ? (clamped - min) / (max - min) : 0;
  const angle = -135 + norm * 270;
  const r = 10;
  const cx = 14;
  const cy = 14;
  const toXY = (deg: number) => {
    const rad = ((deg - 90) * Math.PI) / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  };
  const startDeg = bipolar ? 0 : -135;
  const startPt = toXY(startDeg);
  const endPt = toXY(angle);
  const deltaDeg = angle - startDeg;
  const showArc = Math.abs(deltaDeg) >= 2;
  const largeArc = Math.abs(deltaDeg) > 180 ? 1 : 0;
  const sweep = deltaDeg >= 0 ? 1 : 0;
  const arcPath = showArc
    ? `M ${startPt.x.toFixed(1)} ${startPt.y.toFixed(1)} A ${r} ${r} 0 ${largeArc} ${sweep} ${endPt.x.toFixed(1)} ${endPt.y.toFixed(1)}`
    : '';
  const isActive = Math.abs(clamped - defaultValue) > 0.01;

  const commit = (raw: number) => {
    const stepped = Math.round(raw / step) * step;
    const bounded = Math.max(min, Math.min(max, Number(stepped.toFixed(2))));
    if (bounded !== clamped) onChange(bounded);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const startVal = clamped;
    const range = max - min;
    const onMove = (ev: PointerEvent) => {
      const dy = startY - ev.clientY;
      commit(startVal + (dy / 90) * range);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  return (
    <div className="signal-knob-cell">
      <div
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={ariaLabel}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={clamped}
        aria-valuetext={formatValue(clamped)}
        title={`${label}: ${formatValue(clamped)} (doble clic para restablecer)`}
        onPointerDown={handlePointerDown}
        onDoubleClick={(e) => {
          e.stopPropagation();
          if (!disabled) onChange(defaultValue);
        }}
        onKeyDown={(e) => {
          if (disabled) return;
          if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
            e.preventDefault();
            commit(clamped + step);
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
            e.preventDefault();
            commit(clamped - step);
          } else if (e.key === 'Home') {
            e.preventDefault();
            onChange(defaultValue);
          }
        }}
        className={`signal-rotary-knob ${disabled ? 'opacity-40 cursor-not-allowed' : 'cursor-ns-resize'}`}
      >
        <svg width="24" height="24" viewBox="0 0 28 28" aria-hidden="true">
          <path
            d="M 6.9 21.1 A 10 10 0 1 1 21.1 21.1"
            fill="none"
            stroke="rgba(255,255,255,0.14)"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          {arcPath && (
            <path
              d={arcPath}
              fill="none"
              stroke={isActive ? 'var(--accent, #52D9C7)' : 'rgba(255,255,255,0.28)'}
              strokeWidth="2.2"
              strokeLinecap="round"
            />
          )}
          <circle cx="14" cy="14" r="6.8" fill="#161c2a" stroke="rgba(255,255,255,0.18)" strokeWidth="1" />
          <g transform={`rotate(${angle} 14 14)`}>
            <line
              x1="14"
              y1="8.2"
              x2="14"
              y2="11.8"
              stroke={isActive ? 'var(--accent, #52D9C7)' : '#A7B2C2'}
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </g>
        </svg>
      </div>
      <span className="signal-knob-label">{label}</span>
      <span className="signal-knob-val">{formatValue(clamped)}</span>
    </div>
  );
}

function SignalConsoleStrips({
  tracks,
  armedTrackId,
  master,
  metronome,
  locked,
  density,
  catalog,
  targetScope,
  selectedInsertId,
  onSelectScope,
  onSelectInsert,
  onFocusBrowser,
  onUpdateTrackMix,
  onResetTrackMix,
  onSelectArm,
  onUpdateMaster,
  onUpdateMetronome,
  onOpenPianoRoll,
  onDeleteTrack,
  onRenameTrack,
  onRecolorTrack,
  onDuplicateTrack,
  onDropPluginOnTrack,
  onDropVstiOnEmptyArea,
  onEditBus,
  onDeleteBus,
}: MixerPanelProps & {
  density: ConsoleDensity;
  catalog: VstCatalogResponse | null;
  targetScope: string;
  selectedInsertId: string | null;
  onSelectScope: (scopeKey: string) => void;
  onSelectInsert: (scopeKey: string, item: ChannelInsertItem) => void;
  onFocusBrowser: (scopeKey: string, slotLabel?: string) => void;
  onEditBus: (bus: MixBusConfig) => void;
  onDeleteBus: (bus: MixBusConfig) => void;
}) {
  const channelScroll = useRef<HTMLDivElement>(null);
  const menuPortalRef = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ left: 0, max: 0 });
  const [openMenu, setOpenMenu] = useState<{ trackId: number; left: number; top: number } | null>(null);
  const [expandedEqTracks, setExpandedEqTracks] = useState<Record<number, boolean>>({});
  const [dragOverTrackId, setDragOverTrackId] = useState<number | null>(null);
  const [dragOverEmpty, setDragOverEmpty] = useState(false);
  const stepWidth = density === 'compact' ? 76 : 96;
  const buses = master.buses ?? [];
  const TRACK_SWATCHES = ['#52D9C7', '#AB91E8', '#F2C166', '#70A5F5', '#E99B80', '#A8C779', '#F472B6', '#94A3B8'];

  const openTrackMenuAt = (trackId: number, anchorX: number, anchorY: number) => {
    const MENU_W = 196;
    const MENU_H = 260;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
    const left = Math.max(8, Math.min(vw - MENU_W - 8, Math.round(anchorX)));
    const top = anchorY + MENU_H > vh - 8
      ? Math.max(8, Math.round(anchorY - MENU_H))
      : Math.max(8, Math.round(anchorY));
    setOpenMenu({ trackId, left, top });
  };

  useEffect(() => {
    if (!openMenu) return;
    const close = () => setOpenMenu(null);
    const onPointerDown = (e: MouseEvent) => {
      if (menuPortalRef.current && menuPortalRef.current.contains(e.target as Node)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const items = menuPortalRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
        if (!items || items.length === 0) return;
        e.preventDefault();
        const curIdx = Array.from(items).indexOf(document.activeElement as HTMLButtonElement);
        const nextIdx = e.key === 'ArrowDown'
          ? (curIdx + 1) % items.length
          : (curIdx <= 0 ? items.length - 1 : curIdx - 1);
        items[nextIdx]?.focus();
      }
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [openMenu]);

  useEffect(() => {
    const el = channelScroll.current;
    if (!el) return;
    const read = () => setScroll({ left: el.scrollLeft, max: Math.max(0, el.scrollWidth - el.clientWidth) });
    const observer = new ResizeObserver(read);
    observer.observe(el);
    for (const c of el.children) observer.observe(c);
    el.addEventListener('scroll', read, { passive: true });
    read();
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', read);
    };
  }, [tracks.length, buses.length, density]);

  const scrollTo = (left: number) => {
    if (channelScroll.current) channelScroll.current.scrollLeft = left;
  };
  const scannedVst = catalog?.plugins ?? [];

  function updateBus(busId: string, patch: Partial<MixBusConfig>) {
    onUpdateMaster({
      buses: buses.map((b) => (b.id === busId ? { ...b, ...patch } : b)),
    });
  }

  function parseDragPayload(e: React.DragEvent): DragPluginPayload | null {
    const raw = e.dataTransfer.getData(JMC_PLUGIN_DRAG_MIME);
    if (!raw) return null;
    try { return JSON.parse(raw) as DragPluginPayload; } catch { return null; }
  }

  return (
    <section
      aria-label="Consola mezcladora multipista"
      className="studio-mixer-shell signal-console-shell w-full select-none"
    >
      <div className="p2-mixer-body signal-console-body">
        {/* Scrollable Vertical Channel Strips (Audio, Instrument VSTi, Backing REF, Buses) */}
        <div
          ref={channelScroll}
          className={`p2-channel-scroll signal-channel-scroll flex items-stretch ${dragOverEmpty ? 'ring-2 ring-inset ring-purple-400/70' : ''}`}
          onDragOver={(e) => {
            if (!locked && e.dataTransfer.types.includes(JMC_PLUGIN_DRAG_MIME)) {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              if (e.target === e.currentTarget) setDragOverEmpty(true);
            }
          }}
          onDragLeave={(e) => {
            if (e.target === e.currentTarget) setDragOverEmpty(false);
          }}
          onDrop={(e) => {
            setDragOverEmpty(false);
            if (locked || e.target !== e.currentTarget) return;
            const payload = parseDragPayload(e);
            if (payload?.kind === 'vsti') {
              e.preventDefault();
              onDropVstiOnEmptyArea?.(payload);
            }
          }}
          onWheel={(e) => {
            if (e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
              e.preventDefault();
              e.currentTarget.scrollLeft += e.deltaY;
            }
          }}
        >
          {tracks.map((track, idx) => {
            const scopeKey = `track:${track.id}`;
            const isSelected = targetScope === scopeKey;
            const isAudible = computeEffectiveAudible(idx, tracks);
            const hasTake = Boolean(track.videoUrl);
            const isArmed = track.id === armedTrackId;
            const monMode = track.mix.monitorMode ?? (track.mix.inputMonitorEnabled ? 'on' : 'off');
            const cycleMonitor = () => {
              const next = monMode === 'off' ? 'auto' : monMode === 'auto' ? 'on' : 'off';
              onUpdateTrackMix(track.id, { monitorMode: next, inputMonitorEnabled: next !== 'off' });
            };
            const typeBadge = track.isInstrumentTrack ? 'VSTi' : track.audioOnly ? 'REF' : String(idx + 1).padStart(2, '0');
            const isMenuOpen = openMenu?.trackId === track.id;

            return (
              <div
                key={track.id}
                data-testid={`mixer-strip-${idx}`}
                data-track-id={track.id}
                data-signal-kind={track.isInstrumentTrack ? 'midi' : track.audioOnly ? 'audio' : 'visual'}
                data-selected={isSelected}
                onClick={() => onSelectScope(scopeKey)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onSelectScope(scopeKey);
                  openTrackMenuAt(track.id, e.clientX, e.clientY);
                }}
                onDragOver={(e) => {
                  if (!locked && e.dataTransfer.types.includes(JMC_PLUGIN_DRAG_MIME)) {
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = 'copy';
                    setDragOverTrackId(track.id);
                  }
                }}
                onDragLeave={() => {
                  if (dragOverTrackId === track.id) setDragOverTrackId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setDragOverTrackId(null);
                  if (locked) return;
                  const payload = parseDragPayload(e);
                  if (payload) onDropPluginOnTrack?.(track.id, payload);
                }}
                className={`jmc-channel signal-strip relative ${dragOverTrackId === track.id ? 'ring-2 ring-[#52D9C7]' : ''}`}
              >
                {/* 1. IDENTIFICADOR */}
                <div
                  aria-hidden="true"
                  className="signal-strip-stripe"
                  style={{ backgroundColor: track.accentColor, opacity: isArmed || hasTake || track.isInstrumentTrack ? 1 : 0.45 }}
                />
                <div className="signal-strip-id">
                  <span
                    className="font-mono text-[10px] font-bold"
                    style={{ color: track.isInstrumentTrack ? '#AB91E8' : isArmed ? '#52D9C7' : '#A7B2C2' }}
                  >
                    {typeBadge}
                  </span>
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); onResetTrackMix(track.id); }}
                      aria-label={`Restablecer mezcla de ${track.name}`}
                      title="Restablecer canal"
                      className="text-[#788596] hover:text-[#52D9C7]"
                    >
                      <RotateCcw className="w-2.5 h-2.5" />
                    </button>
                    <button
                      type="button"
                      data-testid={`track-menu-btn-${track.id}`}
                      aria-label={`Opciones de pista ${track.name}`}
                      aria-expanded={isMenuOpen}
                      aria-haspopup="menu"
                      title="Opciones de pista (clic derecho o menú)"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (isMenuOpen) {
                          setOpenMenu(null);
                        } else {
                          const rect = e.currentTarget.getBoundingClientRect();
                          openTrackMenuAt(track.id, rect.left, rect.bottom + 4);
                        }
                      }}
                      className="px-1 rounded text-[#A7B2C2] hover:text-white hover:bg-white/10 text-[11px] leading-none font-bold"
                    >
                      ⋮
                    </button>
                  </div>
                </div>

                {/* U05/BUG-006: Floating Portal Track Context Menu (escapes .signal-strip overflow:hidden cleanly) */}
                {isMenuOpen && openMenu && typeof document !== 'undefined' && createPortal(
                  <div
                    ref={menuPortalRef}
                    role="menu"
                    aria-label={`Menú de pista ${track.name}`}
                    data-testid={`track-context-menu-${track.id}`}
                    data-portal-menu="true"
                    onClick={(e) => e.stopPropagation()}
                    style={{ position: 'fixed', left: `${openMenu.left}px`, top: `${openMenu.top}px`, zIndex: 9999 }}
                    className="w-48 rounded-lg bg-[#11151E] border border-[#2E3647] shadow-2xl p-1.5 text-[11px] text-zinc-200 space-y-1"
                  >
                    <div className="px-1.5 py-0.5 text-[10px] font-mono text-zinc-400 truncate border-b border-white/10">
                      {track.name}
                    </div>
                    {onRenameTrack && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={locked}
                        onClick={() => {
                          setOpenMenu(null);
                          const next = window.prompt('Nuevo nombre de la pista:', track.name);
                          if (next && next.trim()) onRenameTrack(track.id, next.trim());
                        }}
                        className="w-full text-left px-2 py-1 rounded hover:bg-white/10 focus:bg-white/15 focus:outline-none disabled:opacity-40"
                      >
                        ✏️ Renombrar pista
                      </button>
                    )}
                    {onRecolorTrack && (
                      <div className="px-2 py-1">
                        <div className="text-[9px] text-zinc-400 mb-1">Color de pista</div>
                        <div className="flex flex-wrap gap-1">
                          {TRACK_SWATCHES.map((c) => (
                            <button
                              key={c}
                              type="button"
                              aria-label={`Color ${c}`}
                              onClick={() => {
                                onRecolorTrack(track.id, c);
                                setOpenMenu(null);
                              }}
                              className="w-3.5 h-3.5 rounded-full border border-white/30"
                              style={{ backgroundColor: c }}
                            />
                          ))}
                        </div>
                      </div>
                    )}
                    {track.mix.vstiInstrument && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={locked}
                        data-testid={`track-remove-vsti-${track.id}`}
                        onClick={() => {
                          setOpenMenu(null);
                          onUpdateTrackMix(track.id, { vstiInstrument: null });
                        }}
                        className="w-full text-left px-2 py-1 rounded hover:bg-amber-500/20 focus:bg-amber-500/20 focus:outline-none text-amber-300 disabled:opacity-40"
                      >
                        🎹 Quitar instrumento VSTi
                      </button>
                    )}
                    {onDuplicateTrack && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={locked}
                        onClick={() => {
                          setOpenMenu(null);
                          onDuplicateTrack(track.id);
                        }}
                        className="w-full text-left px-2 py-1 rounded hover:bg-white/10 focus:bg-white/15 focus:outline-none disabled:opacity-40"
                      >
                        📄 Duplicar pista
                      </button>
                    )}
                    {onDeleteTrack && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={locked}
                        data-testid={`track-delete-${track.id}`}
                        onClick={() => {
                          setOpenMenu(null);
                          onDeleteTrack(track.id);
                        }}
                        className="w-full text-left px-2 py-1 rounded hover:bg-red-500/25 focus:bg-red-500/25 focus:outline-none text-red-300 font-semibold border-t border-white/10 mt-1 pt-1.5 disabled:opacity-40"
                      >
                        🗑️ Eliminar pista
                      </button>
                    )}
                  </div>,
                  document.body
                )}

                {/* 2. INPUT */}
                <div className="signal-strip-input">
                  {track.isInstrumentTrack || track.midiClip ? (
                    <button
                      type="button"
                      data-testid={`open-piano-roll-${track.id}`}
                      onClick={(e) => { e.stopPropagation(); onOpenPianoRoll?.(track.id); }}
                      title="Abrir editor MIDI Piano Roll"
                      className="w-full px-1 py-0.5 rounded bg-[#2A203E] hover:bg-[#362950] border border-[#AB91E8]/50 text-[#EDF1F7] text-[9px] font-mono truncate"
                    >
                      🎹 {track.midiClip?.notes.length ?? 0}n
                    </button>
                  ) : (
                    <button
                      type="button"
                      aria-pressed={track.mix.stereoInput === true}
                      title="Entrada Mono / Estéreo"
                      onClick={(e) => { e.stopPropagation(); onUpdateTrackMix(track.id, { stereoInput: !track.mix.stereoInput }); }}
                      className="w-full px-1 py-0.5 rounded bg-[#101319] hover:bg-[#242B35] border border-[#303742] text-[9px] font-mono text-[#A7B2C2]"
                    >
                      {track.mix.stereoInput ? 'IN: ST' : 'IN: MONO'}
                    </button>
                  )}
                </div>

                {/* 3. INSERTS (distinct VSTi slot + FX inserts) */}
                <div className="signal-strip-inserts" onClick={(e) => e.stopPropagation()}>
                  <ChannelInsertRack
                    scopeKey={scopeKey}
                    scopeLabel={track.name}
                    isInstrumentTrack={Boolean(track.isInstrumentTrack)}
                    mix={track.mix}
                    scannedVst={scannedVst}
                    locked={locked}
                    selectedInsertId={selectedInsertId}
                    onSelectInsert={onSelectInsert}
                    onFocusBrowser={onFocusBrowser}
                    onChange={(patch) => onUpdateTrackMix(track.id, patch)}
                  />
                </div>

                {/* 4. EQ / REVERB (collapsible compact rotary knobs per channel) */}
                {(() => {
                  const eqOpen = Boolean(expandedEqTracks[track.id]);
                  const hasActiveEqRev =
                    Math.abs(track.mix.eqHigh || 0) > 0.05 ||
                    Math.abs(track.mix.eqMid || 0) > 0.05 ||
                    Math.abs(track.mix.eqLow || 0) > 0.05 ||
                    (track.mix.reverbSend || 0) > 0;
                  return (
                    <div className="signal-strip-eqrev" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        aria-expanded={eqOpen}
                        aria-label={`EQ / Reverb ${track.name}`}
                        onClick={() =>
                          setExpandedEqTracks((prev) => ({ ...prev, [track.id]: !prev[track.id] }))
                        }
                        className={`signal-eqrev-toggle ${hasActiveEqRev ? 'is-active' : ''}`}
                      >
                        <span>EQ / Rev</span>
                        <span>{eqOpen ? '▾' : '▸'}</span>
                      </button>
                      {eqOpen && (
                        <div className="signal-eqrev-grid">
                          <CompactRotaryKnob
                            label="Agudos"
                            ariaLabel={`Agudos ${track.name}`}
                            value={track.mix.eqHigh}
                            min={-12}
                            max={12}
                            step={0.5}
                            defaultValue={0}
                            bipolar
                            disabled={locked}
                            formatValue={(v) => `${v > 0 ? '+' : ''}${v.toFixed(0)}`}
                            onChange={(v) => onUpdateTrackMix(track.id, { eqHigh: v })}
                          />
                          <CompactRotaryKnob
                            label="Medios"
                            ariaLabel={`Medios ${track.name}`}
                            value={track.mix.eqMid}
                            min={-12}
                            max={12}
                            step={0.5}
                            defaultValue={0}
                            bipolar
                            disabled={locked}
                            formatValue={(v) => `${v > 0 ? '+' : ''}${v.toFixed(0)}`}
                            onChange={(v) => onUpdateTrackMix(track.id, { eqMid: v })}
                          />
                          <CompactRotaryKnob
                            label="Graves"
                            ariaLabel={`Graves ${track.name}`}
                            value={track.mix.eqLow}
                            min={-12}
                            max={12}
                            step={0.5}
                            defaultValue={0}
                            bipolar
                            disabled={locked}
                            formatValue={(v) => `${v > 0 ? '+' : ''}${v.toFixed(0)}`}
                            onChange={(v) => onUpdateTrackMix(track.id, { eqLow: v })}
                          />
                          <CompactRotaryKnob
                            label="Reverb"
                            ariaLabel={`Reverb ${track.name}`}
                            value={track.mix.reverbSend}
                            min={0}
                            max={100}
                            step={1}
                            defaultValue={0}
                            disabled={locked}
                            formatValue={(v) => `${Math.round(v)}%`}
                            onChange={(v) => onUpdateTrackMix(track.id, { reverbSend: v })}
                          />
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* 5. PAN */}
                <div className="signal-strip-pan" onClick={(e) => e.stopPropagation()}>
                  <div className="flex items-center justify-between gap-1 text-[8px] font-mono text-[#788596]">
                    <PanKnobVisual pan={track.mix.pan} />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between">
                        <span>PAN</span>
                        <span className="text-[#EDF1F7]">{formatPanLabel(track.mix.pan)}</span>
                      </div>
                      <input
                        type="range"
                        min={-1}
                        max={1}
                        step={0.05}
                        value={track.mix.pan}
                        onDoubleClick={() => onUpdateTrackMix(track.id, { pan: 0 })}
                        aria-label={`Paneo ${track.name}`}
                        onChange={(e) => onUpdateTrackMix(track.id, { pan: Number(e.target.value) })}
                        className="studio-slider w-full"
                      />
                    </div>
                  </div>
                </div>

                {/* 6. ARM / MONITOR (independent) */}
                <div className="signal-strip-btnrow" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    disabled={Boolean(track.audioOnly)}
                    onClick={() => onSelectArm(track.id)}
                    aria-pressed={isArmed}
                    aria-label={`Armar grabación ${track.name}`}
                    title="Record Arm (independiente de Monitor)"
                    className={`signal-mini-btn ${isArmed ? 'is-rec' : ''}`}
                  >
                    R
                  </button>
                  <button
                    type="button"
                    onClick={cycleMonitor}
                    aria-pressed={monMode !== 'off'}
                    aria-label={`Monitor de entrada ${track.name}`}
                    title={`Monitor: ${monMode.toUpperCase()} (Off → Auto → On)`}
                    className={`signal-mini-btn ${monMode === 'on' ? 'is-mon' : monMode === 'auto' ? 'is-mon-auto' : ''}`}
                  >
                    {monMode === 'on' ? 'IN' : monMode === 'auto' ? 'AU' : 'I'}
                  </button>
                </div>

                {/* 7. MUTE / SOLO */}
                <div className="signal-strip-btnrow" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    onClick={() => onUpdateTrackMix(track.id, { muted: !track.mix.muted })}
                    aria-label={`Silenciar pista ${idx + 1} (${track.name})`}
                    aria-pressed={track.mix.muted}
                    title="Mute"
                    className={`signal-mini-btn ${track.mix.muted ? 'is-mute' : ''}`}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    onClick={() => onUpdateTrackMix(track.id, { solo: !track.mix.solo })}
                    aria-label={`Solo pista ${idx + 1} (${track.name})`}
                    aria-pressed={track.mix.solo}
                    title="Solo"
                    className={`signal-mini-btn ${track.mix.solo ? 'is-solo' : ''}`}
                  >
                    S
                  </button>
                </div>

                {/* 8 & 9. FADER + MEDIDOR */}
                <div className="signal-strip-fader-zone" onClick={(e) => e.stopPropagation()}>
                  <span className={`font-mono text-[9px] text-center ${isAudible ? 'text-[#EDF1F7]' : 'text-[#788596]'}`}>
                    {formatFaderDb(track.mix.volume)}
                  </span>
                  <div className="signal-fader-pair">
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={track.mix.volume}
                      onDoubleClick={() => onUpdateTrackMix(track.id, { volume: 80 })}
                      onChange={(e) => onUpdateTrackMix(track.id, { volume: Number(e.target.value) })}
                      aria-label={`Volumen de ${track.name}`}
                      className="studio-fader"
                    />
                    <VuMeter
                      mode="track"
                      trackId={track.id}
                      orientation="vertical"
                      width={8}
                      height={124}
                    />
                  </div>
                </div>

                {/* 10. OUTPUT */}
                <div className="signal-strip-output" onClick={(e) => e.stopPropagation()}>
                  <select
                    aria-label={`Salida de ${track.name}`}
                    value={track.mix.busId || 'master'}
                    disabled={locked}
                    onChange={(e) => onUpdateTrackMix(track.id, { busId: e.target.value })}
                    className="w-full px-1 py-0.5 rounded bg-[#101319] border border-[#303742] text-[8px] font-mono text-[#A7B2C2]"
                  >
                    <option value="master">OUT: MST</option>
                    {buses.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </div>

                {/* 11. NOMBRE */}
                <div className="signal-strip-name" title={track.name}>
                  {track.name}
                </div>
              </div>
            );
          })}

          {/* Group / FX Buses */}
          {buses.map((bus) => {
            const memberCount = tracks.filter((t) => t.mix.busId === bus.id).length;
            return (
            <div
              key={bus.id}
              data-testid={`mixer-bus-${bus.id}`}
              data-signal-kind="bus"
              className="jmc-channel signal-strip signal-strip-bus"
            >
              <div aria-hidden="true" className="signal-strip-stripe" style={{ backgroundColor: bus.color || '#70A5F5' }} />
              <div className="signal-strip-id">
                <span className="font-mono text-[10px] font-bold text-[#70A5F5]">BUS</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={locked}
                    data-testid={`bus-edit-members-${bus.id}`}
                    title="Asignar / editar pistas en este bus"
                    onClick={(e) => { e.stopPropagation(); onEditBus(bus); }}
                    className="px-1 rounded bg-[#182235] hover:bg-[#243452] text-[9px] font-mono text-[#70A5F5]"
                  >
                    {memberCount}p
                  </button>
                  <button
                    type="button"
                    disabled={locked}
                    data-testid={`bus-delete-${bus.id}`}
                    title="Eliminar bus (conserva pistas y plugins, reasigna a Master)"
                    onClick={(e) => { e.stopPropagation(); onDeleteBus(bus); }}
                    className="px-1 rounded text-red-400/80 hover:text-red-300 hover:bg-red-500/20 text-[10px] font-bold"
                  >
                    ×
                  </button>
                </div>
              </div>
              <div className="signal-strip-input">
                <button
                  type="button"
                  disabled={locked}
                  onClick={(e) => { e.stopPropagation(); onEditBus(bus); }}
                  className="block w-full px-1 py-0.5 rounded bg-[#101319] hover:bg-[#1B2230] border border-[#303742] text-[8px] font-mono text-[#70A5F5] text-center truncate"
                >
                  Miembros ({memberCount})
                </button>
              </div>
              <div className="signal-strip-pan">
                <div className="flex items-center justify-between text-[8px] font-mono text-[#788596]">
                  <span>PAN</span>
                  <span className="text-[#EDF1F7]">{formatPanLabel(bus.pan)}</span>
                </div>
                <input
                  type="range"
                  min={-1}
                  max={1}
                  step={0.05}
                  value={bus.pan}
                  aria-label={`Paneo ${bus.name}`}
                  onChange={(e) => updateBus(bus.id, { pan: Number(e.target.value) })}
                  className="studio-slider w-full"
                />
              </div>
              <div className="signal-strip-btnrow">
                <button
                  type="button"
                  aria-pressed={bus.muted}
                  onClick={() => updateBus(bus.id, { muted: !bus.muted })}
                  className={`signal-mini-btn ${bus.muted ? 'is-mute' : ''}`}
                >
                  M
                </button>
                <button
                  type="button"
                  aria-pressed={bus.solo}
                  onClick={() => updateBus(bus.id, { solo: !bus.solo })}
                  className={`signal-mini-btn ${bus.solo ? 'is-solo' : ''}`}
                >
                  S
                </button>
              </div>
              <div className="signal-strip-fader-zone">
                <span className="font-mono text-[9px] text-center text-[#EDF1F7]">{formatFaderDb(bus.volume)}</span>
                <div className="signal-fader-pair">
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={bus.volume}
                    aria-label={`Volumen ${bus.name}`}
                    onChange={(e) => updateBus(bus.id, { volume: Number(e.target.value) })}
                    className="studio-fader"
                  />
                </div>
              </div>
              <div className="signal-strip-output">
                <span className="block w-full px-1 py-0.5 rounded bg-[#101319] border border-[#303742] text-[8px] font-mono text-[#A7B2C2] text-center">
                  OUT: MST
                </span>
              </div>
              <div className="signal-strip-name" title={bus.name}>{bus.name}</div>
            </div>
            );
          })}
        </div>

        {/* MASTER STRIP — 116px Anchored Right */}
        <div
          data-testid="mixer-master-strip"
          data-selected={targetScope === 'master'}
          onClick={() => onSelectScope('master')}
          className="signal-master-strip"
        >
          <div aria-hidden="true" className="signal-strip-stripe" style={{ backgroundColor: '#52D9C7' }} />

          <div className="signal-strip-id">
            <span className="font-mono text-[10px] font-bold tracking-wider text-[#52D9C7]">MASTER</span>
            <span className="font-mono text-[8px] text-[#788596]">ST</span>
          </div>

          <div className="signal-strip-inserts" onClick={(e) => e.stopPropagation()}>
            <ChannelInsertRack
              scopeKey="master"
              scopeLabel="Master"
              mix={master}
              scannedVst={scannedVst}
              locked={locked}
              selectedInsertId={selectedInsertId}
              onSelectInsert={onSelectInsert}
              onFocusBrowser={onFocusBrowser}
              onChange={(patch) =>
                onUpdateMaster({
                  inserts: patch.inserts,
                  dspChain: patch.dspChain,
                  vstInserts: patch.vstInserts,
                })
              }
            />
          </div>

          {/* Reverb IR compact selector */}
          <div className="px-1" onClick={(e) => e.stopPropagation()}>
            <span className="block text-[8px] font-mono text-[#788596] mb-0.5">IR REVERB</span>
            <div role="group" aria-label="Tamaño de sala de reverb" className="grid grid-cols-3 gap-0.5">
              {ROOM_OPTIONS.map((room) => {
                const active = master.reverbRoom === room.value;
                return (
                  <button
                    key={room.value}
                    type="button"
                    onClick={() => onUpdateMaster({ reverbRoom: room.value })}
                    aria-pressed={active}
                    className={`py-0.5 text-[8px] font-semibold rounded border ${
                      active
                        ? 'bg-[#52D9C7] text-[#101319] border-[#52D9C7]'
                        : 'bg-[#101319] text-[#A7B2C2] border-[#303742]'
                    }`}
                  >
                    {room.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Soft Limiter + Click Vol */}
          <div className="px-1 space-y-1" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              role="switch"
              aria-checked={master.compressorEnabled}
              aria-label="Activar compresor suave en el canal Master"
              onClick={() => onUpdateMaster({ compressorEnabled: !master.compressorEnabled })}
              className={`w-full py-0.5 px-1 rounded text-[8px] font-mono font-bold border flex items-center justify-between ${
                master.compressorEnabled
                  ? 'bg-[#1A2F26] border-[#63C68C] text-[#63C68C]'
                  : 'bg-[#101319] border-[#303742] text-[#788596]'
              }`}
            >
              <span>LIMIT</span>
              <span>{master.compressorEnabled ? 'ON' : 'OFF'}</span>
            </button>
            <div>
              <div className="flex items-center justify-between text-[8px] font-mono text-[#788596]">
                <span>CLIC</span>
                <span className="text-[#EDF1F7]">{metronome.volume}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={metronome.volume}
                onChange={(e) => onUpdateMetronome({ volume: Number(e.target.value) })}
                aria-label="Volumen del clic del metrónomo en mezclador"
                className="studio-slider w-full"
              />
            </div>
          </div>

          {/* Master Fader + Stereo VU */}
          <div className="signal-strip-fader-zone" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => onUpdateMaster({ volume: 80 })}
              title="Doble clic o clic para restablecer a 0.0 dB"
              className="font-mono text-[9px] font-bold text-[#52D9C7] hover:underline"
            >
              {formatFaderDb(master.volume)}
            </button>
            <div className="signal-fader-pair">
              <input
                type="range"
                min={0}
                max={100}
                value={master.volume}
                onDoubleClick={() => onUpdateMaster({ volume: 80 })}
                onChange={(e) => onUpdateMaster({ volume: Number(e.target.value) })}
                aria-label="Volumen Master"
                className="studio-fader"
              />
              <VuMeter
                mode="master"
                orientation="vertical"
                stereo
                width={18}
                height={124}
              />
            </div>
          </div>

          <div className="signal-strip-name text-[#52D9C7]">MASTER</div>
        </div>
      </div>

      {/* Bottom Horizontal Console Scrollbar (Section 4) */}
      <div className="beta-mixer-nav signal-console-scrollbar">
        <button
          type="button"
          aria-label="Canales anteriores"
          disabled={scroll.left <= 0}
          onClick={() => scrollTo(scroll.left - stepWidth)}
        >
          ‹
        </button>
        <input
          aria-label="Desplazar canales horizontalmente"
          type="range"
          min={0}
          max={Math.max(1, scroll.max)}
          step="any"
          value={scroll.left}
          disabled={!scroll.max}
          onChange={(e) => scrollTo(+e.target.value)}
        />
        <button
          type="button"
          aria-label="Canales siguientes"
          disabled={scroll.left >= scroll.max - 1}
          onClick={() => scrollTo(scroll.left + stepWidth)}
        >
          ›
        </button>
        <small>Shift + rueda</small>
      </div>
    </section>
  );
}

export function MixerPanel(props: MixerPanelProps) {
  const [density, setDensity] = useState<ConsoleDensity>(() => {
    try {
      return localStorage.getItem('jmc.atlas.consoleDensity.v350') === 'compact' ? 'compact' : 'standard';
    } catch {
      return 'standard';
    }
  });
  const [rackOpen, setRackOpen] = useState<boolean>(false);
  // A timeline action requests the existing contextual rack, not a new workspace.
  useEffect(() => { if (props.rackOpenRequest) setRackOpen(true); }, [props.rackOpenRequest]);
  const rackOnly = Boolean(props.rackOnly || (props.docked && rackOpen));
  const { catalog, setCatalog } = usePluginCatalog();
  const [targetSlotLabel, setTargetSlotLabel] = useState<string>('Inserto');
  const [selectedInsert, setSelectedInsert] = useState<{ scopeKey: string; id: string } | null>(null);
  const [vstLiveInfo, setVstLiveInfo] = useState<HostedVstInstance | null>(null);
  const [midiPorts, setMidiPorts] = useState<{ id: string; name: string; connected: boolean }[]>([]);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    try { localStorage.setItem('jmc.atlas.consoleDensity.v350', density); } catch {}
  }, [density]);

  const requestedScope = props.targetScope;
  const targetScope = requestedScope === 'master' ||
    props.tracks.some(track => `track:${track.id}` === requestedScope) ||
    props.master.buses?.some(bus => `bus:${bus.id}` === requestedScope)
    ? requestedScope
    : `track:${props.armedTrackId}`;
  const targetTrackId = targetScope.startsWith('track:') ? Number(targetScope.slice(6)) : null;
  const channel =
    (targetTrackId != null ? props.tracks.find((t) => t.id === targetTrackId) : undefined) ??
    props.tracks.find((t) => t.id === props.armedTrackId) ??
    props.tracks[0];
  const isMasterTarget = targetScope === 'master';
  const targetBus = props.master.buses?.find(bus => targetScope === `bus:${bus.id}`);
  const isGroupRack = isMasterTarget || Boolean(targetBus);
  const targetLabel = isMasterTarget ? 'Master' : targetBus?.name ?? channel?.name ?? 'Pista';
  const selectScope = props.onSelectScope;

  useEffect(() => {
    void fetch('/api/live/midi/ports', { headers: { 'x-jmc-studio': '1' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.ports) setMidiPorts(d.ports);
      })
      .catch(() => {});
  }, []);

  const targetMix = isMasterTarget ? props.master : targetBus ?? channel?.mix;
  const targetInserts = targetMix ? resolveOrderedInserts(targetMix) : [];
  const activeInsert: ChannelInsertItem | null =
    (selectedInsert && selectedInsert.scopeKey === targetScope
      ? targetInserts.find((it) => it.id === selectedInsert.id)
      : null) ?? targetInserts[0] ?? null;

  async function readSavedEffect(slot: VstPluginSlot) {
    try {
      return await getVst3Instance(slot.instanceId);
    } catch (error) {
      if (!(error instanceof VstHostRequestError) || error.status !== 404) throw error;
      const instanceId = await ensureVstSlotInstance(slot, 48000, isGroupRack ? targetScope : null, false);
      return getVst3Instance(instanceId);
    }
  }

  useEffect(() => {
    let current = true;
    setVstLiveInfo(null);
    if ((props.rackOnly || props.inspectorOpen || rackOpen) && activeInsert?.kind === 'vst3') {
      void readSavedEffect(activeInsert.vst)
        .then(result => { if (current) setVstLiveInfo(result.instance); })
        .catch(error => { if (current) setErrorMsg(error instanceof Error ? error.message : String(error)); });
    }
    return () => { current = false; };
  }, [activeInsert?.id, activeInsert?.kind, targetScope, props.rackOnly, props.inspectorOpen, rackOpen]);

  function commitTargetInserts(scopeKey: string, next: ChannelInsertItem[]) {
    const split = splitInsertsToLegacy(next);
    if (scopeKey === 'master') {
      props.onUpdateMaster({ inserts: split.inserts, dspChain: split.dspChain, vstInserts: split.vstInserts });
    } else if (scopeKey.startsWith('track:')) {
      const tid = Number(scopeKey.slice(6));
      props.onUpdateTrackMix(tid, split);
    } else if (scopeKey.startsWith('bus:')) {
      const busId = scopeKey.slice(4);
      props.onUpdateMaster({ buses: (props.master.buses ?? []).map(bus => bus.id === busId ? { ...bus, ...split } : bus) });
    }
  }

  function handleBrowserInsertDsp(type: SignalDspProcessorType) {
    setErrorMsg('');
    const prev = targetMix ? resolveOrderedInserts(targetMix) : [];
    const slot = createDefaultDspSlot(type);
    const item: ChannelInsertItem = { id: slot.id, kind: 'dsp', dsp: slot };
    commitTargetInserts(targetScope, [...prev, item]);
    setSelectedInsert({ scopeKey: targetScope, id: item.id });
    // S11: Never auto-open Inspector when adding an insert; user toggles Inspector explicitly.
    setStatusMsg(`${SIGNAL_DSP_CATALOG[type]?.label || type} insertado en ${targetLabel}.`);
  }

  async function handleBrowserInsertVst(pluginPath: string, classIndex: number) {
    setErrorMsg('');
    try {
      const res = await createVst3Instance({ pluginPath, classIndex, trackId: targetScope });
      const i = res.instance;
      if (!targetScope.startsWith('track:') && i.instrument) {
        await deleteVst3Instance(i.instanceId).catch(() => {});
        setErrorMsg('Los instrumentos VSTi solo se insertan en pistas MIDI/Instrumento, no en el bus Master.');
        return;
      }
      const slot: VstPluginSlot = {
        instanceId: i.instanceId,
        pluginUid: `${i.pluginPath}#${i.classIndex}`,
        pluginPath: i.pluginPath,
        pluginName: i.name,
        vendor: i.vendor,
        isInstrument: i.instrument,
        enabled: true,
        bypassed: i.bypassed,
        dryWet: i.dryWet,
        latencySamples: i.latencySamples,
        parameters: i.params,
        stateChunkBase64: i.stateBase64 ?? undefined,
      };
      const prev = targetMix ? resolveOrderedInserts(targetMix) : [];
      const item: ChannelInsertItem = { id: slot.instanceId, kind: 'vst3', vst: slot };
      commitTargetInserts(targetScope, [...prev, item]);
      setSelectedInsert({ scopeKey: targetScope, id: item.id });
      setVstLiveInfo(i);
      // S11: Never auto-open Inspector when inserting a plugin; user opens Inspector explicitly if desired.
      // F04: Auto-open native VST3/VSTi GUI on explicit manual insertion when preference is enabled (default: true).
      let autoOpenGui = true;
      try {
        autoOpenGui = localStorage.getItem('jmc.atlas.autoOpenPluginGui') !== 'false';
      } catch {
        autoOpenGui = true;
      }
      if (autoOpenGui && !props.locked) {
        setStatusMsg(`${i.name} insertado en ${targetLabel} · Abriendo interfaz nativa…`);
        void openVst3NativeGui(slot.instanceId)
          .then((r) => {
            setStatusMsg(
              `${i.name} insertado en ${targetLabel} · Interfaz nativa ${r.focused ? 'enfocada' : 'abierta'}${r.hwnd ? ` (${r.hwnd})` : ''}.`
            );
          })
          .catch(() => {
            // Non-blocking: plugin may lack a native GUI or host may be headless; keep insert & audio untouched.
            setStatusMsg(`${i.name} insertado en ${targetLabel} (sin interfaz nativa disponible; usa el botón UI para reintentar).`);
          });
      } else {
        setStatusMsg(`${i.name} insertado en ${targetLabel}.`);
      }
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : 'Error insertando plugin VST3.');
    }
  }

  function handleSelectInsert(scopeKey: string, item: ChannelInsertItem) {
    selectScope(scopeKey);
    setSelectedInsert({ scopeKey, id: item.id });
    setRackOpen(true);
  }

  function handleFocusBrowser(scopeKey: string, slotLabel?: string) {
    selectScope(scopeKey);
    setTargetSlotLabel(slotLabel || 'Inserto');
    if (!props.browserOpen && typeof props.onToggleBrowser === 'function') {
      props.onToggleBrowser();
    }
  }

  function updateDspParam(slotId: string, paramKey: string, val: number) {
    const next = targetInserts.map((it) =>
      it.id === slotId && it.kind === 'dsp'
        ? { ...it, dsp: { ...it.dsp, params: { ...it.dsp.params, [paramKey]: val } } }
        : it
    );
    commitTargetInserts(targetScope, next);
  }

  async function updateVstParam(instanceId: string, paramId: string, val: number) {
    try {
      const res = await updateVst3Instance(instanceId, { params: { [paramId]: val } });
      setVstLiveInfo(res.instance);
      const next = targetInserts.map((it) =>
        it.id === instanceId && it.kind === 'vst3'
          ? {
              ...it,
              vst: {
                ...it.vst,
                parameters: res.instance.params,
                stateChunkBase64: res.instance.stateBase64 ?? it.vst.stateChunkBase64,
              },
            }
          : it
      );
      commitTargetInserts(targetScope, next);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : 'Error actualizando parámetro VST3.');
    }
  }

  async function openSelectedVstGui(vst: VstPluginSlot) {
    setErrorMsg('');
    setStatusMsg('');
    try {
      const {instance} = await readSavedEffect(vst);
      const r = await openVst3NativeGui(instance.instanceId);
      setStatusMsg(
        r.focused
          ? `Editor nativo enfocado (${vst.pluginName})`
          : `Editor nativo abierto (${vst.pluginName}${r.hwnd ? ` · ${r.hwnd}` : ''})`
      );
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : 'No se pudo abrir la interfaz original del plugin.');
    }
  }

  const [busModal, setBusModal] = useState<{
    mode: 'create' | 'edit';
    busId: string;
    name: string;
    color: string;
    memberIds: number[];
  } | null>(null);

  function openCreateBusModal() {
    const existing = props.master.buses ?? [];
    const idx = existing.length + 1;
    setBusModal({
      mode: 'create',
      busId: `bus-${Date.now()}-${idx}`,
      name: `Bus ${idx}`,
      color: '#70A5F5',
      memberIds: [],
    });
  }

  function openEditBusModal(bus: MixBusConfig) {
    const members = props.tracks.filter((t) => t.mix.busId === bus.id).map((t) => t.id);
    setBusModal({
      mode: 'edit',
      busId: bus.id,
      name: bus.name,
      color: bus.color || '#70A5F5',
      memberIds: members,
    });
  }

  function saveBusModal() {
    if (!busModal) return;
    const cleanName = busModal.name.trim() || 'Bus de Grupo';
    const existing = props.master.buses ?? [];
    if (busModal.mode === 'create') {
      const newBus: MixBusConfig = {
        id: busModal.busId,
        name: cleanName,
        kind: 'group',
        color: busModal.color,
        volume: 80,
        pan: 0,
        muted: false,
        solo: false,
        targetBusId: 'master',
        dspChain: [],
        vstInserts: [],
      };
      props.onUpdateMaster({ buses: [...existing, newBus] });
    } else {
      props.onUpdateMaster({
        buses: existing.map((b) =>
          b.id === busModal.busId ? { ...b, name: cleanName, color: busModal.color } : b
        ),
      });
    }
    const memberSet = new Set(busModal.memberIds);
    for (const t of props.tracks) {
      if (memberSet.has(t.id) && t.mix.busId !== busModal.busId) {
        props.onUpdateTrackMix(t.id, { busId: busModal.busId });
      } else if (!memberSet.has(t.id) && t.mix.busId === busModal.busId) {
        props.onUpdateTrackMix(t.id, { busId: 'master' });
      }
    }
    setStatusMsg(`Bus "${cleanName}" actualizado (${busModal.memberIds.length} pista(s) asignada(s), sin envío duplicado a Master).`);
    setBusModal(null);
  }

  function handleDeleteBus(bus: MixBusConfig) {
    const members = props.tracks.filter((t) => t.mix.busId === bus.id);
    const fxCount = (bus.vstInserts?.length ?? 0) + (bus.dspChain?.length ?? 0);
    const detail = [
      `¿Eliminar el bus "${bus.name}"?`,
      members.length > 0 ? `${members.length} pista(s) volverán a enrutarse a Master conservando todos sus clips y plugins.` : 'Ninguna pista está asignada a este bus.',
      fxCount > 0 ? `Los ${fxCount} efecto(s) propios de este bus se quitarán.` : '',
    ].filter(Boolean).join('\n');
    if (!window.confirm(detail)) return;
    for (const t of members) {
      props.onUpdateTrackMix(t.id, { busId: 'master' });
    }
    props.onUpdateMaster({
      buses: (props.master.buses ?? []).filter((b) => b.id !== bus.id),
    });
    setStatusMsg(`Bus "${bus.name}" eliminado; ${members.length} pista(s) reasignadas a Master.`);
  }

  const buses = props.master.buses ?? [];

  return (
    <div className={`jmc-pro-mixer signal-console-root ${rackOnly ? "canvas-rack-only" : ""}`} data-console-density={density} data-testid={rackOnly ? "canvas-rack" : "signal-console"}>
      {props.docked && rackOnly && <div className="canvas-context-dock-tabs" role="group" aria-label="Herramientas del dock">
        <button type="button" className="flagship-btn sm" data-testid="canvas-dock-back-mix" onClick={()=>setRackOpen(false)}>Mezclador</button>
        <button type="button" className="flagship-btn sm on" aria-pressed="true" onClick={()=>setRackOpen(false)}>Rack DSP</button>
      </div>}
      {!rackOnly && <nav className="jmc-fx-nav" aria-label="Herramientas de consola">
        <span className="font-mono text-[11px] text-[#A7B2C2]">
          <strong className="text-[#52D9C7]">SIGNAL CONSOLE</strong> · Destino: {targetLabel}
        </span>

        {props.onToggleBrowser && (
          <button
            type="button"
            data-testid="mixer-toggle-browser"
            aria-pressed={Boolean(props.browserOpen)}
            onClick={props.onToggleBrowser}
            title="Abrir o plegar JMC Browser Universal (arrastra VSTi / FX a los canales)"
          >
            {props.browserOpen ? '◀ Ocultar Browser' : '📂 JMC Browser'}
          </button>
        )}

        {props.onCreateInstrumentTrack && (
          <button
            type="button"
            disabled={props.locked}
            onClick={props.onCreateInstrumentTrack}
            data-testid="mixer-add-instrument"
            title="Añadir nueva pista de instrumento virtual VSTi / MIDI"
          >
            + Pista VSTi
          </button>
        )}
        <button
          type="button"
          data-testid="mixer-create-bus-btn"
          disabled={props.locked}
          onClick={openCreateBusModal}
          title="Crear bus de grupo y elegir qué canales le pertenecen"
        >
          + Bus ({buses.length})
        </button>

        {!isMasterTarget && channel && (channel.isInstrumentTrack || channel.midiClip) && (
          <div className="flex items-center gap-1.5 text-[10px] font-mono bg-[#141824] border border-[#2C3448] rounded px-2 py-0.5">
            <label className="flex items-center gap-1">
              <span className="text-[#A7B2C2]">Ch VSTi:</span>
              <select
                aria-label="Canal MIDI de salida hacia el VSTi"
                data-testid="mixer-midi-out-channel"
                value={channel.mix.midiOutputChannel ?? 0}
                onChange={(e) => props.onUpdateTrackMix(channel.id, { midiOutputChannel: Number(e.target.value) || 0 })}
                className="bg-[#0B0E14] border border-[#2E3648] rounded px-1 py-0.5 text-[10px] text-[#EDF1F7]"
              >
                <option value={0}>Orig (SMF)</option>
                {Array.from({ length: 16 }, (_, i) => i + 1).map((ch) => (
                  <option key={ch} value={ch}>Ch {ch}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1">
              <span className="text-[#A7B2C2]">Mapa:</span>
              <select
                aria-label="Mapa de batería no destructivo"
                data-testid="mixer-midi-drum-map"
                value={channel.mix.midiDrumMap ?? 'none'}
                onChange={(e) => props.onUpdateTrackMix(channel.id, { midiDrumMap: e.target.value as ChannelMixSettings['midiDrumMap'] })}
                className="bg-[#0B0E14] border border-[#2E3648] rounded px-1 py-0.5 text-[10px] text-[#EDF1F7]"
              >
                <option value="none">Original</option>
                <option value="gm">GM Drums</option>
                <option value="ezdrummer">EZdrummer</option>
              </select>
            </label>
          </div>
        )}

        <button
          type="button"
          data-testid="toggle-console-density"
          aria-pressed={density === 'compact'}
          onClick={() => setDensity((d) => (d === 'standard' ? 'compact' : 'standard'))}
          title="Alternar ancho de canales: Estándar (96 px) / Compacto (76 px)"
        >
          {density === 'compact' ? 'Ancho: 76px' : 'Ancho: 96px'}
        </button>

        <button
          type="button"
          data-testid="toggle-dsp-rack"
          aria-pressed={rackOpen}
          onClick={() => setRackOpen((v) => !v)}
          title="Mostrar u ocultar el Rack DSP horizontal de la pista seleccionada"
        >
          {rackOpen ? 'Ocultar Rack DSP' : `⚡ Rack DSP (${targetInserts.length})`}
        </button>

      </nav>}
      {(rackOpen || props.rackOnly) && <div className="canvas-rack-tools">
        <label>Destino <select value={targetScope} onChange={event => selectScope(event.target.value)}>
          {props.tracks.map(track => <option key={track.id} value={`track:${track.id}`}>{track.name}</option>)}
          {buses.map(bus => <option key={bus.id} value={`bus:${bus.id}`}>Bus · {bus.name}</option>)}
          <option value="master">Máster</option>
        </select></label>
        <label>Añadir DSP <select data-testid="canvas-add-dsp" disabled={props.locked} value="" onChange={event => {
          if (event.target.value) handleBrowserInsertDsp(event.target.value as SignalDspProcessorType);
        }}>
          <option value="">Selecciona un efecto</option>
          {Object.entries(SIGNAL_DSP_CATALOG).map(([id, effect]) => <option key={id} value={id}>{effect.label}</option>)}
        </select></label>
        <label>Añadir VST3 <select data-testid="canvas-add-vst3" disabled={props.locked} value="" onChange={event => {
          if (!event.target.value) return;
          const [pluginPath, index] = JSON.parse(event.target.value) as [string, number];
          void handleBrowserInsertVst(pluginPath, index);
        }}>
          <option value="">Selecciona un efecto</option>
          {catalog?.plugins.flatMap(plugin => (plugin.classes ?? []).filter(item => !item.instrument).map(item => {
            const value = JSON.stringify([plugin.path, item.index]);
            return <option key={value} value={value}>{item.name}</option>;
          }))}
        </select></label>
        {isGroupRack && <small>VST3 y JMC DSP en directo con motor nativo.</small>}
      </div>}

      {/* U08: Interactive Bus Creator & Member Multi-Selector Modal */}
      {busModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={busModal.mode === 'create' ? 'Crear Bus de Grupo' : `Editar Bus ${busModal.name}`}
          data-testid="bus-editor-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
        >
          <div className="w-full max-w-md rounded-xl bg-[#111622] border border-[#2C354A] shadow-2xl p-4 text-xs text-zinc-200 space-y-3">
            <div className="flex items-center justify-between border-b border-white/10 pb-2">
              <strong className="text-sm text-[#52D9C7]">
                {busModal.mode === 'create' ? 'Nuevo Bus de Grupo' : `Editar Bus: ${busModal.name}`}
              </strong>
              <button type="button" onClick={() => setBusModal(null)} className="text-zinc-400 hover:text-white px-1.5">✕</button>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <label className="col-span-2 flex flex-col gap-1">
                <span className="text-[10px] text-zinc-400">Nombre del bus</span>
                <input
                  type="text"
                  data-testid="bus-name-input"
                  value={busModal.name}
                  onChange={(e) => setBusModal({ ...busModal, name: e.target.value })}
                  placeholder="Ej: VIENTOS, BATERÍA, VOCES"
                  className="px-2 py-1.5 rounded bg-[#0A0D14] border border-[#2C354A] text-white"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[10px] text-zinc-400">Color</span>
                <input
                  type="color"
                  value={busModal.color}
                  onChange={(e) => setBusModal({ ...busModal, color: e.target.value })}
                  className="h-8 w-full rounded bg-[#0A0D14] border border-[#2C354A] cursor-pointer"
                />
              </label>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wider text-zinc-400 mb-1.5">
                Selecciona los canales asignados a este bus ({busModal.memberIds.length} seleccionados):
              </div>
              <div className="max-h-48 overflow-y-auto space-y-1 pr-1">
                {props.tracks.map((t) => {
                  const checked = busModal.memberIds.includes(t.id);
                  return (
                    <label
                      key={t.id}
                      className={`flex items-center justify-between px-2 py-1.5 rounded border cursor-pointer ${
                        checked ? 'bg-[#192438] border-[#52D9C7]/60 text-white' : 'bg-[#0C1018] border-white/10 text-zinc-300'
                      }`}
                    >
                      <span className="flex items-center gap-2 truncate">
                        <input
                          type="checkbox"
                          data-testid={`bus-member-checkbox-${t.id}`}
                          checked={checked}
                          onChange={(e) => {
                            const next = e.target.checked
                              ? [...busModal.memberIds, t.id]
                              : busModal.memberIds.filter((id) => id !== t.id);
                            setBusModal({ ...busModal, memberIds: next });
                          }}
                        />
                        <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: t.accentColor }} />
                        <span className="truncate">{t.name}</span>
                      </span>
                      <span className="text-[9px] font-mono text-zinc-400">
                        {t.mix.busId && t.mix.busId !== 'master' && t.mix.busId !== busModal.busId ? 'en otro bus' : 'Master'}
                      </span>
                    </label>
                  );
                })}
              </div>
              <p className="text-[10px] text-zinc-400 mt-1.5">
                Los canales seleccionados enviarán su señal principal únicamente a este bus (sin envío paralelo duplicado a Master).
              </p>
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-white/10">
              <button
                type="button"
                onClick={() => setBusModal(null)}
                className="px-3 py-1.5 rounded bg-white/10 hover:bg-white/15 text-zinc-200"
              >
                Cancelar
              </button>
              <button
                type="button"
                data-testid="bus-modal-save"
                onClick={saveBusModal}
                className="px-3 py-1.5 rounded bg-[#52D9C7] hover:bg-[#3cc5b3] text-[#090B0E] font-bold"
              >
                {busModal.mode === 'create' ? 'Crear Bus' : 'Guardar cambios'}
              </button>
            </div>
          </div>
        </div>
      )}

      {errorMsg && (
        <div role="alert" className="px-3 py-1 text-[11px] bg-[#2D1418] text-[#EF535F] border border-[#EF535F]/40 rounded">
          {errorMsg}
        </div>
      )}
      {!errorMsg && statusMsg && (
        <div role="status" className="px-3 py-1 text-[11px] bg-[#132629] text-[#52D9C7] border border-[#52D9C7]/35 rounded">
          {statusMsg}
        </div>
      )}

      {!rackOnly && <div className="jmc-console-view flex items-stretch">
        <div className="flex-1 min-w-0 flex flex-col">
          <SignalConsoleStrips
            {...props}
            density={density}
            catalog={catalog}
            targetScope={targetScope}
            selectedInsertId={activeInsert?.id ?? null}
            onSelectScope={selectScope}
            onSelectInsert={handleSelectInsert}
            onFocusBrowser={handleFocusBrowser}
            onEditBus={openEditBusModal}
            onDeleteBus={handleDeleteBus}
          />
        </div>

        {/* Shared Contextual Right Dock (Inspector) — Single JMC Browser lives in AtlasBrowserDock */}
        {props.inspectorOpen && (
          <div className="atlas-console-rightdock" data-testid="console-right-dock">
              <aside className="atlas-mix-inspector" aria-label="Inspector de mezcla">
                <header>
                  <strong>{targetLabel}</strong>
                  <button type="button" aria-label="Cerrar inspector de mezcla" onClick={props.onCloseInspector}>×</button>
                </header>

                <select
                  aria-label="Destino a inspeccionar"
                  value={targetScope}
                  onChange={(e) => {
                    selectScope(e.target.value);
                    setSelectedInsert(null);
                  }}
                >
                  {props.tracks.map((t) => (
                    <option key={t.id} value={`track:${t.id}`}>
                      {t.name}
                    </option>
                  ))}
                  <option value="master">MASTER</option>
                </select>

                {activeInsert && activeInsert.kind === 'dsp' && (
                  <section aria-label="Parámetros del inserto JMC DSP">
                    <h3>JMC DSP · {SIGNAL_DSP_CATALOG[activeInsert.dsp.type]?.label || activeInsert.dsp.type}</h3>
                    {Object.entries(activeInsert.dsp.params).map(([pk, pv]) => (
                      <label key={pk}>
                        <span>
                          {pk}
                          <output>{Number(pv).toFixed(2)}</output>
                        </span>
                        <input
                          type="range"
                          aria-label={`${pk} · ${activeInsert.dsp.type}`}
                          min={pk.toLowerCase().includes('freq') ? 20 : pk.toLowerCase().includes('gain') || pk.toLowerCase().includes('thresh') ? -36 : 0}
                          max={pk.toLowerCase().includes('freq') ? 20000 : pk.toLowerCase().includes('gain') ? 24 : pk.toLowerCase().includes('ratio') ? 20 : 100}
                          step={pk.toLowerCase().includes('freq') ? 10 : 0.5}
                          value={Number(pv)}
                          disabled={props.locked}
                          onChange={(e) => updateDspParam(activeInsert.id, pk, Number(e.target.value))}
                        />
                      </label>
                    ))}
                  </section>
                )}

                {activeInsert && activeInsert.kind === 'vst3' && (
                  <section aria-label="Editor y parámetros VST3">
                    <h3>VST3 · {activeInsert.vst.pluginName}</h3>
                    <div className="flex gap-1 mb-2">
                      <button
                        type="button"
                        disabled={props.locked}
                        onClick={() => void openSelectedVstGui(activeInsert.vst)}
                      >
                        Abrir interfaz original (UI)
                      </button>
                    </div>
                    <small style={{ display: 'block', opacity: 0.75, marginBottom: '6px' }}>
                      Latencia PDC: {activeInsert.vst.latencySamples || 0} muestras
                    </small>
                    {(vstLiveInfo?.parameters ?? []).slice(0, 12).map((p) => {
                      const val = activeInsert.vst.parameters?.[String(p.id)] ?? p.plain;
                      return (
                        <label key={p.id}>
                          <span>
                            {p.title}
                            <output>
                              {Number(val).toFixed(2)} {p.units}
                            </output>
                          </span>
                          <input
                            type="range"
                            aria-label={`${p.title} · ${activeInsert.vst.pluginName}`}
                            min={p.units === 'dB' ? -48 : p.units === 'Hz' ? 20 : 0}
                            max={p.units === 'dB' ? 24 : p.units === 'Hz' ? 20000 : p.units === '%' ? 100 : p.units === 'ms' ? 2000 : 1}
                            step={p.stepCount === 1 ? 1 : p.units === 'Hz' ? 10 : 0.1}
                            value={Number(val)}
                            disabled={props.locked}
                            onChange={(e) => void updateVstParam(activeInsert.vst.instanceId, String(p.id), Number(e.target.value))}
                          />
                        </label>
                      );
                    })}
                  </section>
                )}

                {!isMasterTarget && channel && (
                  <>
                    <div className="atlas-mix-identity" style={{ borderLeftColor: channel.accentColor }}>
                      <strong>{channel.name}</strong>
                      <small>
                        {channel.isInstrumentTrack
                          ? 'Pista Instrumento VSTi / MIDI'
                          : channel.audioOnly
                          ? 'Audio / acompañamiento'
                          : channel.videoUrl
                          ? 'Toma disponible'
                          : 'Canal de grabación'}
                      </small>
                    </div>

                    <section aria-label="Ruteo y MIDI del canal">
                      <h3>Ruteo, Bus y MIDI</h3>
                      <label>
                        <span>Entrada MIDI</span>
                        <select
                          aria-label={`Controlador MIDI · ${channel.name}`}
                          value={channel.mix.midiInputDeviceId || 'all'}
                          disabled={props.locked}
                          onChange={(e) => props.onUpdateTrackMix(channel.id, { midiInputDeviceId: e.target.value })}
                        >
                          <option value="none">Ninguna</option>
                          <option value="all">Todas las entradas activas</option>
                          {midiPorts.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name} {p.connected ? '' : '(desconectado)'}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label>
                        <span>Canal MIDI</span>
                        <select
                          aria-label={`Canal MIDI · ${channel.name}`}
                          value={channel.mix.midiInputChannel ?? 0}
                          disabled={props.locked}
                          onChange={(e) => props.onUpdateTrackMix(channel.id, { midiInputChannel: Number(e.target.value) })}
                        >
                          <option value={0}>Omni (1–16)</option>
                          {Array.from({ length: 16 }, (_, i) => i + 1).map((ch) => (
                            <option key={ch} value={ch}>
                              Canal {ch}
                            </option>
                          ))}
                        </select>
                      </label>
                    </section>

                    <section aria-label="Dinámica y EQ del canal">
                      <h3>EQ, Gate y Compresión</h3>
                      {(
                        [
                          { key: 'eqLow', label: 'Graves' },
                          { key: 'eqMid', label: 'Medios' },
                          { key: 'eqHigh', label: 'Agudos' },
                        ] as const
                      ).map(({ key, label }) => (
                        <label key={key}>
                          <span>
                            {label}
                            <output>{channel.mix[key]} dB</output>
                          </span>
                          <input
                            type="range"
                            aria-label={`${label} · ${channel.name}`}
                            min={-12}
                            max={12}
                            step={0.5}
                            value={channel.mix[key]}
                            disabled={props.locked}
                            onChange={(e) => props.onUpdateTrackMix(channel.id, { [key]: Number(e.target.value) })}
                          />
                        </label>
                      ))}
                      <label className="flex items-center justify-between gap-2">
                        <span>Noise Gate + HPF 85 Hz</span>
                        <input
                          type="checkbox"
                          aria-label={`Noise Gate · ${channel.name}`}
                          checked={Boolean(channel.mix.gateEnabled)}
                          disabled={props.locked}
                          onChange={(e) => props.onUpdateTrackMix(channel.id, { gateEnabled: e.target.checked })}
                        />
                      </label>
                      <label className="flex items-center justify-between gap-2">
                        <span>Compresor de canal</span>
                        <input
                          type="checkbox"
                          aria-label={`Compresor · ${channel.name}`}
                          checked={Boolean(channel.mix.compEnabled)}
                          disabled={props.locked}
                          onChange={(e) => props.onUpdateTrackMix(channel.id, { compEnabled: e.target.checked })}
                        />
                      </label>
                    </section>
                  </>
                )}
              </aside>
          </div>
        )}
      </div>}

      {/* SECTION 06: Collapsible Ableton-Style Horizontal DSP Rack (Real Inserts Only) */}
      {(rackOpen || props.rackOnly) && (
        <section
          className="flagship-dsp-rack canvas-context-rack"
          data-testid="signal-dsp-rack"
          aria-label={`Rack DSP horizontal de ${targetLabel}`}
        >
          <div className="flagship-dsp-summary">
            <span className="flagship-label-xs">Cadena DSP</span>
            {!props.rackOnly && <button type="button" className="flagship-btn sm" data-testid="canvas-close-rack" onClick={()=>setRackOpen(false)}>Cerrar rack</button>}
            <strong style={{ color: isMasterTarget ? '#2ee6c5' : channel?.accentColor || '#2ee6c5' }}>
              {targetLabel}
            </strong>
            <small className="mono">
              {targetInserts.length} {targetInserts.length === 1 ? 'dispositivo' : 'dispositivos'}
            </small>
            {!isMasterTarget && !targetBus && channel?.mix.vstiInstrument && (
              <button
                type="button"
                className="flagship-btn sm on mt-1"
                disabled={props.locked}
                onClick={() => channel.mix.vstiInstrument && void openSelectedVstGui(channel.mix.vstiInstrument)}
                title="Abrir interfaz original del instrumento VSTi"
              >
                🎹 {channel.mix.vstiInstrument.pluginName}
              </button>
            )}
          </div>

          {targetInserts.map((item, index) => {
            const isDsp = item.kind === 'dsp';
            const isActive = isDsp ? item.dsp.enabled : !item.vst.bypassed && item.vst.enabled;
            const title = isDsp
              ? SIGNAL_DSP_CATALOG[item.dsp.type]?.label || item.dsp.type
              : item.vst.pluginName;
            const badge = isDsp ? 'DSP' : item.vst.isInstrument ? 'VSTi' : 'VST3';

            const toggleBypass = () => {
              if (props.locked) return;
              const next = targetInserts.map((it) => {
                if (it.id !== item.id) return it;
                if (it.kind === 'dsp') return { ...it, dsp: { ...it.dsp, enabled: !it.dsp.enabled } };
                return { ...it, vst: { ...it.vst, bypassed: !it.vst.bypassed } };
              });
              commitTargetInserts(targetScope, next);
            };

            return (
              <article
                key={item.id}
                data-testid={`dsp-rack-card-${item.id}`}
                className={`flagship-dsp-device ${isActive ? '' : 'bypassed'} ${activeInsert?.id === item.id ? 'is-selected' : ''}`}
                onClick={() => handleSelectInsert(targetScope, item)}
              >
                <header className="flagship-dsp-device-h">
                  <button
                    type="button"
                    disabled={props.locked}
                    aria-pressed={isActive}
                    title={isActive ? 'Desactivar (Bypass)' : 'Activar dispositivo'}
                    className={`flagship-btn icon sm ${isActive ? 'on' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleBypass();
                    }}
                  >
                    ⏻
                  </button>
                  <strong title={title}>{title}</strong>
                  <span className="flagship-tag-pill mono">{badge}</span>
                </header>

                {(rackOpen || props.rackOnly) && <div className="canvas-insert-actions">
                  {[-1, 1].map(delta => <button key={delta} type="button" disabled={props.locked || !targetInserts[index + delta]}
                    aria-label={delta < 0 ? `Mover ${title} a la izquierda` : `Mover ${title} a la derecha`} onClick={event => {
                      event.stopPropagation();
                      const next = [...targetInserts];
                      [next[index], next[index + delta]] = [next[index + delta], next[index]];
                      commitTargetInserts(targetScope, next);
                    }}>{delta < 0 ? '←' : '→'}</button>)}
                  <button type="button" disabled={props.locked} onClick={event => {
                    event.stopPropagation();
                    commitTargetInserts(targetScope, targetInserts.filter(insert => insert.id !== item.id));
                    if (item.kind === 'vst3') void deleteVst3Instance(item.vst.instanceId).catch(error => setErrorMsg(String(error)));
                  }}>Quitar</button>
                </div>}
                {isDsp ? (
                  <div className="flagship-dsp-params">
                    {Object.entries(item.dsp.params).slice(0, 4).map(([pk, pv]) => (
                      <label key={pk} className="flagship-dsp-param" onClick={(e) => e.stopPropagation()}>
                        <span>
                          <em>{pk}</em>
                          <output className="mono">{Number(pv).toFixed(1)}</output>
                        </span>
                        <input
                          type="range"
                          className="flagship-slider"
                          aria-label={`${pk} · ${title}`}
                          min={pk.toLowerCase().includes('freq') ? 20 : pk.toLowerCase().includes('gain') || pk.toLowerCase().includes('thresh') ? -36 : 0}
                          max={pk.toLowerCase().includes('freq') ? 20000 : pk.toLowerCase().includes('gain') ? 24 : pk.toLowerCase().includes('ratio') ? 20 : 100}
                          step={pk.toLowerCase().includes('freq') ? 10 : 0.5}
                          value={Number(pv)}
                          disabled={props.locked}
                          onChange={(e) => updateDspParam(item.id, pk, Number(e.target.value))}
                        />
                      </label>
                    ))}
                  </div>
                ) : (
                  <div className="flagship-dsp-vst-body" onClick={(e) => e.stopPropagation()}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] mono text-[var(--muted)]">
                        PDC: {item.vst.latencySamples || 0} smpl
                      </span>
                      <button
                        type="button"
                        disabled={props.locked}
                        className="flagship-btn sm on"
                        onClick={() => void openSelectedVstGui(item.vst)}
                      >
                        Abrir GUI nativa
                      </button>
                    </div>
                    {activeInsert?.id === item.id && (vstLiveInfo?.parameters ?? []).length > 0 ? (
                      <div className="flagship-dsp-params">
                        {(vstLiveInfo?.parameters ?? []).slice(0, 3).map((p) => {
                          const val = item.vst.parameters?.[String(p.id)] ?? p.plain;
                          return (
                            <label key={p.id} className="flagship-dsp-param">
                              <span>
                                <em>{p.title}</em>
                                <output className="mono">{Number(val).toFixed(1)}{p.units}</output>
                              </span>
                              <input
                                type="range"
                                className="flagship-slider"
                                aria-label={`${p.title} · ${item.vst.pluginName}`}
                                min={p.units === 'dB' ? -48 : p.units === 'Hz' ? 20 : 0}
                                max={p.units === 'dB' ? 24 : p.units === 'Hz' ? 20000 : p.units === '%' ? 100 : p.units === 'ms' ? 2000 : 1}
                                step={p.stepCount === 1 ? 1 : p.units === 'Hz' ? 10 : 0.1}
                                value={Number(val)}
                                disabled={props.locked}
                                onChange={(e) => void updateVstParam(item.vst.instanceId, String(p.id), Number(e.target.value))}
                              />
                            </label>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-[10px] text-[var(--muted)] m-0">
                        Haz clic para cargar parámetros o abre la interfaz original VST3.
                      </p>
                    )}
                  </div>
                )}
              </article>
            );
          })}

          {!props.rackOnly && <button
            type="button"
            disabled={props.locked}
            className="flagship-dsp-add"
            data-testid="dsp-rack-add-btn"
            onClick={() => handleFocusBrowser(targetScope, 'Inserto')}
          >
            <span className="text-lg leading-none">+</span>
            <b>Añadir Efecto / VST</b>
          </button>}
        </section>
      )}
    </div>
  );
}
