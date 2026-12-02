/**
 * JMC ATLAS PROJECT REVOLUTION — Left Zone: Universal JMC Browser Dock (Section 12 & 32).
 * Persistent collapsible resource browser across all workspaces: Tracks, VSTi Instruments,
 * VST3/DSP Effects, Grid Templates, and Quick Sessions with live search & favorites.
 */
import { useMemo, useState } from 'react';
import {
  ChevronLeft,
  FolderOpen,
  Grid,
  Layers,
  Music2,
  Plus,
  Search,
  Sliders,
  Sparkles,
  Star,
} from 'lucide-react';
import type { AspectRatio, GridTemplate, TrackState } from '../types/studio';
import { SIGNAL_DSP_CATALOG } from '../audio/signalDspRack';
import { usePluginCatalog } from '../hooks/usePluginCatalog';

export const JMC_PLUGIN_DRAG_MIME = 'application/x-jmc-plugin';

export interface DragPluginPayload {
  kind: 'vsti' | 'vst3' | 'dsp';
  path?: string;
  index?: number;
  name: string;
  vendor?: string;
  dspType?: string;
}

type BrowserCategory = 'tracks' | 'instruments' | 'fx' | 'templates';

interface AtlasBrowserDockProps {
  open: boolean;
  onToggleOpen: () => void;
  tracks: TrackState[];
  selectedTrackId: number;
  onSelectTrack: (trackId: number) => void;
  template: GridTemplate;
  aspectRatio: AspectRatio;
  onChangeTemplate: (t: GridTemplate) => void;
  onChangeAspectRatio: (a: AspectRatio) => void;
  onCreateInstrumentTrack: () => void;
  onOpenSmartSession: () => void;
  onOpenProjects: () => void;
  onOpenPianoRoll: (trackId: number) => void;
  onAssignVstToSelected?: (pluginPath: string, classIndex: number, name: string, isInstrument: boolean) => void;
  onAssignDspToSelected?: (dspType: string) => void;
}

const DSP_ITEMS = Object.values(SIGNAL_DSP_CATALOG);

export function AtlasBrowserDock({
  open,
  onToggleOpen,
  tracks,
  selectedTrackId,
  onSelectTrack,
  template,
  aspectRatio,
  onChangeTemplate,
  onChangeAspectRatio,
  onCreateInstrumentTrack,
  onOpenSmartSession,
  onOpenProjects,
  onOpenPianoRoll,
  onAssignVstToSelected,
  onAssignDspToSelected,
}: AtlasBrowserDockProps) {
  const [category, setCategory] = useState<BrowserCategory>('tracks');
  const [query, setQuery] = useState('');
  const { plugins: catalogPlugins, scanning, rescan } = usePluginCatalog();
  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('jmc.atlas.browser.favorites');
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });

  const toggleFav = (key: string) => {
    setFavorites((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      try { localStorage.setItem('jmc.atlas.browser.favorites', JSON.stringify(next)); } catch {}
      return next;
    });
  };

  const q = query.trim().toLowerCase();
  const flatVst = useMemo(
    () =>
      catalogPlugins.map((p) => ({
        path: p.path,
        index: p.classIndex,
        name: p.name,
        vendor: p.vendor,
        instrument: p.isInstrument,
      })),
    [catalogPlugins]
  );

  const instruments = useMemo(
    () =>
      flatVst
        .filter((p) => p.instrument)
        .filter((p) => !q || p.name.toLowerCase().includes(q) || p.vendor.toLowerCase().includes(q)),
    [flatVst, q]
  );
  const vstFx = useMemo(
    () =>
      flatVst
        .filter((p) => !p.instrument)
        .filter((p) => !q || p.name.toLowerCase().includes(q) || p.vendor.toLowerCase().includes(q)),
    [flatVst, q]
  );
  const dspFx = useMemo(
    () => DSP_ITEMS.filter((d) => !q || d.label.toLowerCase().includes(q) || d.type.toLowerCase().includes(q)),
    [q]
  );

  if (!open) return null;

  return (
    <aside
      data-testid="atlas-browser-dock"
      aria-label="JMC Browser Universal"
      className="w-[236px] shrink-0 bg-[#0B0D12] border-r border-[#222733] flex flex-col min-h-0 select-none text-xs text-zinc-200"
    >
      {/* Header */}
      <div className="flex items-center justify-between px-2.5 py-2 border-b border-[#1E232E] bg-[#0F1219]">
        <div className="flex items-center gap-1.5">
          <Layers className="w-3.5 h-3.5 text-jmc-accent" />
          <span className="font-display text-[11px] font-bold uppercase tracking-wider text-zinc-100">
            JMC Browser
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="browser-rescan-vst3"
            disabled={scanning}
            onClick={() => void rescan(false)}
            title="Escanear catálogo VST3/VSTi"
            className="px-1.5 py-0.5 rounded bg-[#1A2030] hover:bg-[#252E42] border border-[#2C354A] text-[10px] font-semibold text-zinc-200 disabled:opacity-50"
          >
            {scanning ? '…' : 'Escanear'}
          </button>
          <button
            type="button"
            onClick={onToggleOpen}
            title="Plegar JMC Browser"
            aria-label="Plegar JMC Browser"
            className="p-1 rounded hover:bg-[#1E232E] text-zinc-400 hover:text-white"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Search */}
      <div className="p-2 border-b border-[#1A1F29]">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            aria-label="Buscar en JMC Browser"
            placeholder="Buscar pistas, VSTi, FX…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full pl-7 pr-2 py-1 rounded bg-[#141821] border border-[#262C3A] text-[11px] text-zinc-100 focus:outline-none focus:border-jmc-accent"
          />
        </div>
      </div>

      {/* Category Tabs */}
      <div className="grid grid-cols-4 gap-1 px-2 py-1.5 border-b border-[#1A1F29] bg-[#0D1017]">
        {[
          { id: 'tracks' as BrowserCategory, label: 'Pistas', icon: Layers },
          { id: 'instruments' as BrowserCategory, label: 'VSTi', icon: Music2 },
          { id: 'fx' as BrowserCategory, label: 'FX', icon: Sliders },
          { id: 'templates' as BrowserCategory, label: 'Grid', icon: Grid },
        ].map((cat) => {
          const Icon = cat.icon;
          const active = category === cat.id;
          return (
            <button
              key={cat.id}
              type="button"
              onClick={() => setCategory(cat.id)}
              className={`flex flex-col items-center py-1 rounded text-[10px] font-semibold transition-colors ${
                active
                  ? 'bg-jmc-accent text-[#090A0C]'
                  : 'bg-[#141821] text-zinc-400 hover:text-white'
              }`}
            >
              <Icon className="w-3 h-3 mb-0.5" />
              <span>{cat.label}</span>
            </button>
          );
        })}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
        {category === 'tracks' && (
          <>
            <div className="flex items-center justify-between gap-1 mb-1">
              <span className="text-[10px] uppercase tracking-wider text-zinc-500 font-semibold">
                Canales ({tracks.length})
              </span>
              <button
                type="button"
                onClick={onCreateInstrumentTrack}
                className="px-1.5 py-0.5 rounded bg-purple-600/25 hover:bg-purple-600/40 border border-purple-500/40 text-purple-200 text-[10px] font-semibold flex items-center gap-0.5"
              >
                <Plus className="w-3 h-3" /> VSTi
              </button>
            </div>
            {tracks
              .filter((t) => !q || t.name.toLowerCase().includes(q))
              .map((t) => {
                const selected = t.id === selectedTrackId;
                const kind = t.isInstrumentTrack
                  ? 'VSTi'
                  : t.audioOnly
                  ? 'REF'
                  : 'CAM';
                return (
                  <div
                    key={t.id}
                    onClick={() => onSelectTrack(t.id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') onSelectTrack(t.id); }}
                    className={`flex items-center justify-between gap-1.5 px-2 py-1.5 rounded border cursor-pointer transition-colors ${
                      selected
                        ? 'bg-[#1A2030] border-jmc-accent text-white'
                        : 'bg-[#11151E] border-[#1F2430] hover:border-[#343C4F] text-zinc-300'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: t.accentColor }}
                      />
                      <span className="truncate font-medium text-[11px]">{t.name}</span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {(t.isInstrumentTrack || t.midiClip) && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenPianoRoll(t.id);
                          }}
                          title="Abrir Piano Roll"
                          className="px-1 py-0.5 rounded bg-purple-500/20 text-purple-300 text-[9px] hover:bg-purple-500/35"
                        >
                          🎹
                        </button>
                      )}
                      <span className="text-[9px] font-mono px-1 rounded bg-[#1A1F2B] text-zinc-400">
                        {kind}
                      </span>
                    </div>
                  </div>
                );
              })}
            <div className="pt-2 border-t border-[#1D222D] grid grid-cols-2 gap-1">
              <button
                type="button"
                onClick={onOpenSmartSession}
                className="px-2 py-1.5 rounded bg-[#141821] hover:bg-[#1E2433] border border-[#262C3A] text-[10px] font-semibold flex items-center justify-center gap-1"
              >
                <Sparkles className="w-3 h-3 text-jmc-accent" /> Importar MIDI
              </button>
              <button
                type="button"
                onClick={onOpenProjects}
                className="px-2 py-1.5 rounded bg-[#141821] hover:bg-[#1E2433] border border-[#262C3A] text-[10px] font-semibold flex items-center justify-center gap-1"
              >
                <FolderOpen className="w-3 h-3 text-cyan-400" /> Sesiones
              </button>
            </div>
          </>
        )}

        {category === 'instruments' && (
          <div className="space-y-1">
            <div className="text-[10px] uppercase tracking-wider text-purple-300 font-semibold flex items-center justify-between">
              <span>Instrumentos VSTi ({instruments.length})</span>
              <span className="text-[9px] text-zinc-500 normal-case">Arrastra o +</span>
            </div>
            {instruments.length === 0 ? (
              <p className="text-[11px] text-zinc-500">
                Escanea tus plugins VST3 en Sistema → Plugins VST3 para listar tus instrumentos virtuales.
              </p>
            ) : (
              [...instruments]
                .sort((a, b) => Number(favorites.includes(`vsti:${b.path}#${b.index}`)) - Number(favorites.includes(`vsti:${a.path}#${a.index}`)))
                .map((p) => {
                  const key = `vsti:${p.path}#${p.index}`;
                  const fav = favorites.includes(key);
                  const payload: DragPluginPayload = {
                    kind: 'vsti',
                    path: p.path,
                    index: p.index,
                    name: p.name,
                    vendor: p.vendor,
                  };
                  return (
                    <div
                      key={key}
                      draggable
                      data-testid={`browser-vsti-${p.name}`}
                      onDragStart={(e) => {
                        e.dataTransfer.setData(JMC_PLUGIN_DRAG_MIME, JSON.stringify(payload));
                        e.dataTransfer.effectAllowed = 'copy';
                      }}
                      title={`Arrastra "${p.name}" a una pista MIDI o al área vacía para crear pista`}
                      className="flex items-center justify-between gap-1 px-2 py-1 rounded bg-[#141221] border border-purple-500/30 hover:border-purple-400/70 cursor-grab active:cursor-grabbing"
                    >
                      <button
                        type="button"
                        onClick={() => toggleFav(key)}
                        aria-label={`Favorito ${p.name}`}
                        className={fav ? 'text-amber-400' : 'text-zinc-600 hover:text-zinc-300'}
                      >
                        <Star className="w-3 h-3" />
                      </button>
                      <span className="truncate flex-1 text-[11px] text-purple-100" title={p.name}>
                        🎹 {p.name}
                      </span>
                      {onAssignVstToSelected && (
                        <button
                          type="button"
                          onClick={() => onAssignVstToSelected(p.path, p.index, p.name, true)}
                          title="Asignar VSTi a la pista seleccionada"
                          className="px-1.5 py-0.5 rounded bg-purple-600 hover:bg-purple-500 text-white text-[10px] font-bold"
                        >
                          +
                        </button>
                      )}
                    </div>
                  );
                })
            )}
          </div>
        )}

        {category === 'fx' && (
          <div className="space-y-1.5">
            <div className="text-[10px] uppercase tracking-wider text-cyan-300 font-semibold flex items-center justify-between">
              <span>JMC SIGNAL DSP ({dspFx.length})</span>
              <span className="text-[9px] text-zinc-500 normal-case">Arrastra a canal</span>
            </div>
            {dspFx.map((d) => {
              const payload: DragPluginPayload = {
                kind: 'dsp',
                dspType: d.type,
                name: d.label,
              };
              return (
                <div
                  key={d.type}
                  draggable
                  data-testid={`browser-dsp-${d.type}`}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(JMC_PLUGIN_DRAG_MIME, JSON.stringify(payload));
                    e.dataTransfer.effectAllowed = 'copy';
                  }}
                  title={`Arrastra "${d.label}" a un canal de mezcla`}
                  className="flex items-center justify-between gap-1 px-2 py-1 rounded bg-[#0F1820] border border-cyan-500/25 hover:border-cyan-400/60 text-[11px] cursor-grab active:cursor-grabbing"
                >
                  <span className="truncate flex-1">{d.label}</span>
                  <span className="text-[9px] text-cyan-400 font-mono">DSP</span>
                  {onAssignDspToSelected && (
                    <button
                      type="button"
                      onClick={() => onAssignDspToSelected(d.type)}
                      title={`Insertar ${d.label} en pista seleccionada`}
                      className="px-1.5 py-0.5 rounded bg-cyan-700 hover:bg-cyan-600 text-white text-[10px] font-bold"
                    >
                      +
                    </button>
                  )}
                </div>
              );
            })}
            {vstFx.length > 0 && (
              <>
                <div className="text-[10px] uppercase tracking-wider text-purple-300 font-semibold pt-1">
                  Efectos VST3 ({vstFx.length})
                </div>
                {[...vstFx]
                  .sort((a, b) => Number(favorites.includes(`vst3:${b.path}#${b.index}`)) - Number(favorites.includes(`vst3:${a.path}#${a.index}`)))
                  .map((p) => {
                    const key = `vst3:${p.path}#${p.index}`;
                    const fav = favorites.includes(key);
                    const payload: DragPluginPayload = {
                      kind: 'vst3',
                      path: p.path,
                      index: p.index,
                      name: p.name,
                      vendor: p.vendor,
                    };
                    return (
                      <div
                        key={key}
                        draggable
                        data-testid={`browser-vst3-${p.name}`}
                        onDragStart={(e) => {
                          e.dataTransfer.setData(JMC_PLUGIN_DRAG_MIME, JSON.stringify(payload));
                          e.dataTransfer.effectAllowed = 'copy';
                        }}
                        title={`Arrastra "${p.name}" a un canal de mezcla o bus`}
                        className="flex items-center justify-between gap-1 px-2 py-1 rounded bg-[#161321] border border-purple-500/25 hover:border-purple-400/60 text-[11px] cursor-grab active:cursor-grabbing"
                      >
                        <button
                          type="button"
                          onClick={() => toggleFav(key)}
                          aria-label={`Favorito ${p.name}`}
                          className={fav ? 'text-amber-400' : 'text-zinc-600 hover:text-zinc-300'}
                        >
                          <Star className="w-3 h-3" />
                        </button>
                        <span className="truncate flex-1">🔌 {p.name}</span>
                        {onAssignVstToSelected && (
                          <button
                            type="button"
                            onClick={() => onAssignVstToSelected(p.path, p.index, p.name, false)}
                            className="px-1.5 py-0.5 rounded bg-purple-600 hover:bg-purple-500 text-white text-[10px] font-bold"
                          >
                            +
                          </button>
                        )}
                      </div>
                    );
                  })}
              </>
            )}
          </div>
        )}

        {category === 'templates' && (
          <div className="space-y-2.5">
            <div>
              <div className="text-[10px] uppercase tracking-wider text-zinc-400 font-semibold mb-1">
                Cuadrícula de Cámaras
              </div>
              <div className="grid grid-cols-4 gap-1">
                {([1, 2, 3, 4, 5, 6, 8] as GridTemplate[]).map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => onChangeTemplate(n)}
                    className={`py-1 rounded font-mono text-xs font-bold border ${
                      template === n
                        ? 'bg-jmc-accent text-[#090A0C] border-jmc-accent'
                        : 'bg-[#141821] text-zinc-300 border-[#262C3A] hover:border-zinc-500'
                    }`}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wider text-zinc-400 font-semibold mb-1">
                Relación de Aspecto
              </div>
              <div className="grid grid-cols-2 gap-1">
                {(['16:9', '9:16'] as AspectRatio[]).map((ar) => (
                  <button
                    key={ar}
                    type="button"
                    onClick={() => onChangeAspectRatio(ar)}
                    className={`py-1 rounded font-mono text-xs font-bold border ${
                      aspectRatio === ar
                        ? 'bg-jmc-accent text-[#090A0C] border-jmc-accent'
                        : 'bg-[#141821] text-zinc-300 border-[#262C3A]'
                    }`}
                  >
                    {ar}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
