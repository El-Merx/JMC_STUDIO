/**
 * JMC ATLAS PROJECT REVOLUTION — Bottom Zone: Modular Persistent Dock (Section 12 & 32).
 * Collapsible bottom studio dock hosting live SIGNAL TRACE, quick Piano Roll access,
 * and quick Mixer strips without unmounting engines or leaving the active workspace.
 */
import { Activity, ChevronDown, Music2, SlidersHorizontal } from 'lucide-react';
import type { TrackState } from '../types/studio';
import { SignalTracePanel } from './SignalTracePanel';

export type BottomDockTab = 'trace' | 'midi' | 'mixer_quick';

interface AtlasBottomDockProps {
  open: boolean;
  allowQuickMixer: boolean;
  activeTab: BottomDockTab;
  onToggleOpen: () => void;
  onSelectTab: (tab: BottomDockTab) => void;
  tracks: TrackState[];
  selectedTrack: TrackState | undefined;
  onOpenPianoRoll: (trackId: number) => void;
  onOpenFullMixer: () => void;
  onCreateInstrumentTrack: () => void;
}

export function AtlasBottomDock({
  open,
  allowQuickMixer,
  activeTab,
  onToggleOpen,
  onSelectTab,
  tracks,
  selectedTrack,
  onOpenPianoRoll,
  onOpenFullMixer,
  onCreateInstrumentTrack,
}: AtlasBottomDockProps) {
  if (!open) return null;

  const midiTracks = tracks.filter((t) => t.isInstrumentTrack || t.midiClip);

  return (
    <section
      data-testid="atlas-bottom-dock"
      aria-label="Dock Modular Inferior ATLAS"
      className="atlas-dock-panel shrink-0 bg-[#0B0D12] border-t border-[#242A38] flex flex-col select-none"
    >
      {/* Dock Tab Bar */}
      <div className="flex items-center justify-between px-3 h-8 bg-[#0F1219] border-b border-[#1D222E] text-[11px] shrink-0">
        <div className="flex items-center gap-1">
          {[
            { id: 'trace' as BottomDockTab, label: 'SIGNAL TRACE', icon: Activity },
            { id: 'midi' as BottomDockTab, label: `MIDI / VSTi (${midiTracks.length})`, icon: Music2 },
            { id: 'mixer_quick' as BottomDockTab, label: 'Mezcla Rápida', icon: SlidersHorizontal },
          ].filter(tab => allowQuickMixer || tab.id !== 'mixer_quick').map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                data-testid={`dock-tab-${t.id}`}
                onClick={() => {
                  if (activeTab === t.id) onToggleOpen();
                  else onSelectTab(t.id);
                }}
                className={`px-2.5 py-1 rounded text-[11px] font-semibold flex items-center gap-1.5 transition-colors ${
                  active
                    ? 'bg-jmc-accent text-[#090A0C]'
                    : 'text-zinc-400 hover:text-white hover:bg-[#191E2A]'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={onToggleOpen}
          aria-label="Cerrar Dock Inferior"
          title="Cerrar Dock Inferior"
          className="p-1 rounded text-zinc-400 hover:text-white hover:bg-[#191E2A]"
        >
          <ChevronDown className="w-4 h-4" />
        </button>
      </div>

      {/* Dock Content */}
      <div className="overflow-y-auto p-2.5 bg-[#0A0C10] min-h-[150px] max-h-[clamp(160px,28vh,260px)]">
        {activeTab === 'trace' && <SignalTracePanel />}

          {activeTab === 'midi' && (
            <div className="space-y-2 text-xs text-zinc-200">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <strong>Pistas MIDI e Instrumentos Virtuales ({midiTracks.length})</strong>
                <button
                  type="button"
                  onClick={onCreateInstrumentTrack}
                  className="px-2.5 py-1 rounded bg-purple-600 hover:bg-purple-500 text-white text-xs font-semibold"
                >
                  + Nueva Pista VSTi / MIDI
                </button>
              </div>
              {midiTracks.length === 0 ? (
                <p className="text-zinc-400 text-xs">
                  No hay pistas MIDI en esta sesión. Crea una pista VSTi o importa un archivo .mid en Smart Session.
                </p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {midiTracks.map((mt) => (
                    <div
                      key={mt.id}
                      className={`p-2 rounded border flex items-center justify-between gap-2 ${
                        selectedTrack?.id === mt.id
                          ? 'bg-[#1F1533] border-purple-400'
                          : 'bg-[#12141E] border-[#252A38]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="font-semibold truncate">{mt.name}</div>
                        <div className="text-[10px] text-zinc-400 truncate">
                          {mt.midiClip?.notes.length ?? 0} notas · {mt.mix.vstiInstrument?.pluginName || 'Sin VSTi'}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenPianoRoll(mt.id)}
                        className="px-2 py-1 rounded bg-purple-600/30 hover:bg-purple-600/50 border border-purple-500/40 text-purple-100 text-[11px] font-semibold shrink-0"
                      >
                        🎹 Editar
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'mixer_quick' && (
            <div className="flex items-center justify-between gap-3 h-full">
              <div className="flex items-center gap-2 overflow-x-auto pb-1 flex-1">
                {tracks.map((t) => (
                  <div
                    key={t.id}
                    className="w-28 shrink-0 p-2 rounded bg-[#121620] border border-[#222836] text-[11px] space-y-1"
                  >
                    <div className="flex items-center gap-1 truncate font-semibold">
                      <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: t.accentColor }} />
                      <span className="truncate">{t.name}</span>
                    </div>
                    <div className="font-mono text-[10px] text-zinc-400">
                      Vol: {t.mix.volume}% · {t.mix.muted ? 'MUTE' : 'ON'}
                    </div>
                  </div>
                ))}
              </div>
              <button
                type="button"
                onClick={onOpenFullMixer}
                className="px-3 py-2 rounded bg-jmc-accent hover:bg-jmc-accent-hover text-[#090A0C] text-xs font-bold shrink-0"
              >
                Abrir Consola Completa
              </button>
            </div>
          )}
      </div>
    </section>
  );
}
