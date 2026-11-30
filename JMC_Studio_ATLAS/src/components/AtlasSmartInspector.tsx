/**
 * JMC ATLAS PROJECT REVOLUTION — Right Zone: Contextual Smart Inspector (Section 12 & 32).
 * Adapts to the selected Track / MIDI Clip / VSTi Instrument / Camera Take and manipulates
 * the live session state directly without opening extra modals.
 */
import { ChevronLeft, ChevronRight, Headphones, Music2, Sliders, Volume2 } from 'lucide-react';
import type { ChannelMixSettings, MasterSettings, TrackState } from '../types/studio';
import { formatFaderDb, formatPanLabel } from '../utils/audioMath';

interface AtlasSmartInspectorProps {
  open: boolean;
  onToggleOpen: () => void;
  track: TrackState | undefined;
  master: MasterSettings;
  onUpdateTrackMix: (trackId: number, patch: Partial<ChannelMixSettings>) => void;
  onUpdateMaster: (patch: Partial<MasterSettings>) => void;
  onOpenPianoRoll: (trackId: number) => void;
  onOpenVstiGui: (trackId: number) => void;
  buildLabel: string;
}

export function AtlasSmartInspector({
  open,
  onToggleOpen,
  track,
  master,
  onUpdateTrackMix,
  onUpdateMaster,
  onOpenPianoRoll,
  onOpenVstiGui,
  buildLabel,
}: AtlasSmartInspectorProps) {
  if (!open) {
    return (
      <aside
        data-testid="atlas-smart-inspector"
        aria-label="Smart Inspector Contextual (plegado)"
        className="w-8 shrink-0 bg-[#0B0D12] border-l border-[#222733] flex flex-col items-center py-2 gap-2 select-none"
      >
        <button
          type="button"
          onClick={onToggleOpen}
          title="Expandir Smart Inspector"
          aria-label="Expandir Smart Inspector"
          className="p-1 rounded bg-[#161A24] hover:bg-jmc-accent hover:text-[#090A0C] text-zinc-300"
        >
          <ChevronLeft className="w-4 h-4" />
        </button>
        <span className="text-[9px] font-display uppercase tracking-widest text-zinc-500 [writing-mode:vertical-rl] mt-2">
          INSPECTOR
        </span>
      </aside>
    );
  }

  const monMode = track?.mix.monitorMode ?? (track?.mix.inputMonitorEnabled ? 'on' : 'off');
  const vsti = track?.mix.vstiInstrument;

  return (
    <aside
      data-testid="atlas-smart-inspector"
      aria-label="Smart Inspector Contextual"
      className="w-[260px] shrink-0 bg-[#0B0D12] border-l border-[#222733] flex flex-col min-h-0 select-none text-xs text-zinc-200"
    >
      {/* Header */}
      <div className="flex items-center justify-between px-2.5 py-2 border-b border-[#1E232E] bg-[#0F1219]">
        <div className="flex items-center gap-1.5 min-w-0">
          <Sliders className="w-3.5 h-3.5 text-jmc-accent shrink-0" />
          <span className="font-display text-[11px] font-bold uppercase tracking-wider truncate">
            Smart Inspector
          </span>
        </div>
        <button
          type="button"
          onClick={onToggleOpen}
          title="Plegar Smart Inspector"
          aria-label="Plegar Smart Inspector"
          className="p-1 rounded hover:bg-[#1E232E] text-zinc-400 hover:text-white"
        >
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {track ? (
          <>
            {/* Track Identity */}
            <div className="p-2.5 rounded-lg bg-[#121620] border border-[#232938]">
              <div className="flex items-center justify-between gap-1 mb-1">
                <span className="flex items-center gap-1.5 font-bold text-white truncate">
                  <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: track.accentColor }} />
                  {track.name}
                </span>
                <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-[#1E2433] text-jmc-accent uppercase">
                  {track.isInstrumentTrack ? 'VSTi / MIDI' : track.audioOnly ? 'Audio Ref' : 'Cámara'}
                </span>
              </div>
              <p className="text-[10px] text-zinc-400">
                {track.midiClip
                  ? `${track.midiClip.notes.length} notas · ${(track.midiClip.controls ?? []).length} CC · ${track.midiClip.activeLaneCount ?? 1} carril(es)`
                  : track.videoUrl
                  ? `Toma activa · ${track.durationSec.toFixed(1)} s`
                  : 'Canal disponible'}
              </p>
            </div>

            {/* Live Channel Mix Controls */}
            <div className="p-2.5 rounded-lg bg-[#121620] border border-[#232938] space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[10px] uppercase tracking-wider text-zinc-400 font-semibold">Nivel y Paneo</span>
                <span className="font-mono text-[11px] font-bold text-white">{formatFaderDb(track.mix.volume)}</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={track.mix.volume}
                aria-label={`Volumen inspector ${track.name}`}
                onChange={(e) => onUpdateTrackMix(track.id, { volume: Number(e.target.value) })}
                className="studio-slider w-full"
              />
              <div className="flex items-center justify-between text-[10px]">
                <span className="text-zinc-400">Paneo</span>
                <span className="font-mono text-zinc-200">{formatPanLabel(track.mix.pan)}</span>
              </div>
              <input
                type="range"
                min={-1}
                max={1}
                step={0.05}
                value={track.mix.pan}
                aria-label={`Paneo inspector ${track.name}`}
                onChange={(e) => onUpdateTrackMix(track.id, { pan: Number(e.target.value) })}
                className="studio-slider w-full"
              />
              <div className="grid grid-cols-3 gap-1 pt-1">
                <button
                  type="button"
                  onClick={() => onUpdateTrackMix(track.id, { muted: !track.mix.muted })}
                  className={`py-1 rounded text-[10px] font-bold border ${
                    track.mix.muted ? 'bg-red-600 text-white border-red-400' : 'bg-[#191E2A] text-zinc-300 border-[#2A3142]'
                  }`}
                >
                  MUTE
                </button>
                <button
                  type="button"
                  onClick={() => onUpdateTrackMix(track.id, { solo: !track.mix.solo })}
                  className={`py-1 rounded text-[10px] font-bold border ${
                    track.mix.solo ? 'bg-amber-500 text-zinc-950 border-amber-300' : 'bg-[#191E2A] text-zinc-300 border-[#2A3142]'
                  }`}
                >
                  SOLO
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const next = monMode === 'off' ? 'auto' : monMode === 'auto' ? 'on' : 'off';
                    onUpdateTrackMix(track.id, { monitorMode: next, inputMonitorEnabled: next !== 'off' });
                  }}
                  className={`py-1 rounded text-[10px] font-bold border flex items-center justify-center gap-0.5 ${
                    monMode === 'on'
                      ? 'bg-sky-600 text-white border-sky-400'
                      : monMode === 'auto'
                      ? 'bg-sky-950 text-sky-200 border-sky-600'
                      : 'bg-[#191E2A] text-zinc-400 border-[#2A3142]'
                  }`}
                >
                  <Headphones className="w-3 h-3" /> {monMode.toUpperCase()}
                </button>
              </div>
            </div>

            {/* VSTi / MIDI Section */}
            {(track.isInstrumentTrack || track.midiClip) && (
              <div className="p-2.5 rounded-lg bg-[#171226] border border-purple-500/35 space-y-2">
                <div className="flex items-center gap-1.5 text-purple-200 font-semibold text-[11px]">
                  <Music2 className="w-3.5 h-3.5 text-purple-400" />
                  <span>Instrumento VSTi y MIDI</span>
                </div>
                <p className="text-[11px] text-zinc-300 truncate">
                  {vsti ? `🎹 ${vsti.pluginName}` : 'Sin VSTi asignado (usa Mezcla o Browser)'}
                </p>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => onOpenPianoRoll(track.id)}
                    className="py-1 rounded bg-purple-600 hover:bg-purple-500 text-white text-[10px] font-bold"
                  >
                    🎹 Piano Roll
                  </button>
                  <button
                    type="button"
                    disabled={!vsti}
                    onClick={() => onOpenVstiGui(track.id)}
                    className="py-1 rounded bg-[#231B38] hover:bg-[#31264D] disabled:opacity-40 border border-purple-500/40 text-purple-200 text-[10px] font-bold"
                  >
                    Abrir GUI
                  </button>
                </div>
              </div>
            )}
          </>
        ) : (
          <p className="text-zinc-500 text-[11px]">Selecciona una pista para inspeccionar sus parámetros en vivo.</p>
        )}

        {/* Master Quick Control */}
        <div className="p-2.5 rounded-lg bg-[#121620] border border-[#232938] space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-zinc-400 font-semibold">
              <Volume2 className="w-3 h-3 text-jmc-accent" /> Master Bus
            </span>
            <span className="font-mono text-[11px] font-bold text-white">{formatFaderDb(master.volume)}</span>
          </div>
          <input
            type="range"
            min={0}
            max={100}
            value={master.volume}
            aria-label="Volumen Master en Inspector"
            onChange={(e) => onUpdateMaster({ volume: Number(e.target.value) })}
            className="studio-slider w-full"
          />
        </div>
      </div>

      {/* Build Traceability Footer (Section 05) */}
      <div className="px-2.5 py-1.5 border-t border-[#1E232E] bg-[#0F1219] text-[10px] font-mono text-zinc-500 truncate" data-testid="inspector-build-id">
        {buildLabel}
      </div>
    </aside>
  );
}
