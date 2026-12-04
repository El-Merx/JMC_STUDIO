/**
 * JMC SIGNAL MIXER — Collapsible Right Plugin Browser & Multi-Folder VST3 Catalog Manager (LIVE-01 + LIVE-02).
 * Shows JMC DSP (20 FX), VST3 Effects, VSTi Instruments, Favorites, and Rejected/VST2 Diagnostics
 * with persistent custom folders (e.g. D:\VST), incremental/full rescan, per-plugin retry, and JSON audit report.
 */
import { useState } from 'react';
import { SIGNAL_DSP_CATALOG } from '../audio/signalDspRack';
import type { SignalDspProcessorType } from '../types/studio';
import {
  addVst3Root,
  cancelVst3Scan,
  getVst3CatalogReport,
  removeVst3Root,
  setVst3RootEnabled,
  retryVst3Module,
  scanVst3Plugins,
  toggleVst3Favorite,
  type VstCatalogResponse,
} from '../utils/vstHostClient';

interface PluginBrowserDrawerProps {
  open: boolean;
  catalog: VstCatalogResponse | null;
  targetLabel: string;
  targetSlotLabel?: string;
  embedded?: boolean;
  locked?: boolean;
  onCatalogUpdated: (cat: VstCatalogResponse) => void;
  onInsertDsp: (type: SignalDspProcessorType) => void;
  onInsertVst: (pluginPath: string, classIndex: number) => void;
  onClose: () => void;
}

const DSP_LIST = Object.values(SIGNAL_DSP_CATALOG);
const RECENTS_KEY = 'jmc.atlas.pluginRecents.v350';

function loadRecents(): string[] {
  try {
    const raw = localStorage.getItem(RECENTS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function PluginBrowserDrawer({
  open,
  catalog,
  targetLabel,
  targetSlotLabel,
  embedded = false,
  locked,
  onCatalogUpdated,
  onInsertDsp,
  onInsertVst,
  onClose,
}: PluginBrowserDrawerProps) {
  const [tab, setTab] = useState<'all' | 'fx' | 'vsti' | 'dsp' | 'fav' | 'recent' | 'diag'>('all');
  const [vendorFilter, setVendorFilter] = useState<string>('all');
  const [recents, setRecents] = useState<string[]>(loadRecents);
  const [search, setSearch] = useState('');
  const [newFolder, setNewFolder] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  if (!open) return null;

  const pushRecent = (key: string) => {
    setRecents((prev) => {
      const next = [key, ...prev.filter((k) => k !== key)].slice(0, 16);
      try { localStorage.setItem(RECENTS_KEY, JSON.stringify(next)); } catch {}
      return next;
    });
  };

  const favorites = new Set(catalog?.favorites ?? []);
  const entries = catalog?.catalog ?? [];
  const summary = catalog?.summary;

  async function handleScan(full = false) {
    setBusy(true);
    setErr('');
    setMsg(full ? 'Reescaneo completo aislado módulo por módulo…' : 'Escaneando plugins VST3 / VSTi (caché incremental)…');
    try {
      const res = await scanVst3Plugins(undefined, full);
      onCatalogUpdated(res);
      setMsg(
        `Catálogo actualizado: ${res.summary?.usableClasses ?? 0} clases utilizables (${res.summary?.usableModules ?? 0} módulos OK, ${res.summary?.rejectedModules ?? 0} rechazados, ${res.summary?.unsupportedModules ?? 0} VST2/DLL).`
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Error escaneando plugins.');
    } finally {
      setBusy(false);
    }
  }

  async function handleAddFolder(folder = newFolder) {
    if (!folder.trim()) return;
    setBusy(true);
    setErr('');
    try {
      await addVst3Root(folder.trim());
      setNewFolder('');
      await handleScan(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Carpeta VST3 inválida.');
      setBusy(false);
    }
  }

  const chooseFolder = (window as Window & { atlasDesktop?: { chooseVstFolder: () => Promise<string | null> } }).atlasDesktop?.chooseVstFolder;
  async function handleChooseFolder() {
    if (!chooseFolder) return;
    try {
      const folder = await chooseFolder();
      if (folder) await handleAddFolder(folder);
    } catch (error) {
      setErr(error instanceof Error ? error.message : 'No se pudo abrir el selector de carpetas.');
    }
  }

  async function handleEnableFolder(folder: string, enabled: boolean) {
    setBusy(true);
    setErr('');
    try {
      const next = await setVst3RootEnabled(folder, enabled);
      onCatalogUpdated(next);
      if (enabled) await handleScan(false);
    } catch (error) {
      setErr(error instanceof Error ? error.message : 'No se pudo actualizar la ruta.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveFolder(folder: string) {
    setBusy(true);
    setErr('');
    try {
      await removeVst3Root(folder);
      await handleScan(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'No se pudo quitar la carpeta.');
      setBusy(false);
    }
  }

  async function handleExportReport() {
    try {
      const rep = await getVst3CatalogReport();
      const blob = new Blob([JSON.stringify(rep, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'jmc-vst3-catalog-report.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      setMsg('Informe de diagnóstico VST3 exportado en JSON.');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Error exportando informe.');
    }
  }

  const q = search.trim().toLowerCase();
  const usableClasses = (catalog?.plugins ?? []).flatMap((p) =>
    (p.classes ?? []).map((c) => ({
      ...c,
      path: p.path,
      uid: `${c.cid || c.name}::x64`,
    }))
  );
  const vendors = Array.from(new Set(usableClasses.map((c) => (c.vendor || 'Sin fabricante').trim()))).sort();
  const filteredVst = usableClasses.filter((c) => {
    if (tab === 'fx' && c.instrument) return false;
    if (tab === 'vsti' && !c.instrument) return false;
    if (tab === 'dsp' || tab === 'diag') return false;
    if (tab === 'fav' && !favorites.has(c.uid)) return false;
    if (tab === 'recent' && !recents.includes(c.uid)) return false;
    if (vendorFilter !== 'all' && (c.vendor || 'Sin fabricante').trim() !== vendorFilter) return false;
    return !q || c.name.toLowerCase().includes(q) || (c.vendor || '').toLowerCase().includes(q);
  });
  const filteredDsp =
    tab === 'all' || tab === 'dsp' || tab === 'fx' || tab === 'recent'
      ? DSP_LIST.filter((d) => {
          if (tab === 'recent' && !recents.includes(`dsp:${d.type}`)) return false;
          if (vendorFilter !== 'all' && vendorFilter !== 'JMC DSP') return false;
          return !q || d.label.toLowerCase().includes(q) || d.category.toLowerCase().includes(q);
        })
      : [];
  const diagEntries = entries.filter((e) => e.status !== 'usable');

  return (
    <aside
      aria-label="Navegador de plugins y catálogo VST3"
      className={
        embedded
          ? 'w-full bg-[#161A21] p-3 flex flex-col gap-2.5 text-[11px] text-[#EDF1F7]'
          : 'atlas-plugin-browser flex-1 min-h-0 bg-[#161A21] p-2.5 flex flex-col gap-2 text-[11px] text-[#EDF1F7] overflow-y-auto'
      }
    >
      <header className="flex items-center justify-between border-b border-[#303742] pb-1.5">
        <div className="min-w-0">
          <strong className="font-display text-xs uppercase tracking-wider text-[#EDF1F7]">Navegador de Plugins</strong>
          <div className="text-[10px] text-[#52D9C7] font-mono truncate">
            Destino: {targetLabel}{targetSlotLabel ? ` · ${targetSlotLabel}` : ''}
          </div>
        </div>
        {!embedded && (
          <button type="button" onClick={onClose} aria-label="Cerrar navegador de plugins" className="px-1.5 py-0.5 rounded bg-[#242B35] hover:bg-[#2B3440] text-[#A7B2C2] hover:text-white">×</button>
        )}
      </header>

      {/* Folder & Scan controls */}
      <div className="space-y-1.5 p-2 rounded bg-[#101319] border border-[#303742]">
        <div className="flex gap-1">
          <input
            type="text"
            aria-label="Añadir carpeta VST3 personalizada"
            placeholder="Añadir carpeta (ej. D:\VST)"
            value={newFolder}
            disabled={busy}
            onChange={(e) => setNewFolder(e.target.value)}
            className="flex-1 min-w-0 px-1.5 py-1 rounded bg-[#1C212A] border border-[#303742] text-[10px] text-[#EDF1F7]"
          />
          <button type="button" disabled={busy || !newFolder.trim()} onClick={() => void handleAddFolder()} className="px-2 py-1 rounded bg-[#242B35] hover:bg-[#52D9C7] hover:text-[#101319] font-bold">
            + Ruta
          </button>
        </div>
        <div className="flex flex-wrap gap-1">
          <button type="button" disabled={busy} onClick={() => void handleScan(false)} className="px-2 py-0.5 rounded bg-[#52D9C7] text-[#101319] font-bold">
            {busy ? 'Escaneando…' : 'Escanear'}
          </button>
          <button type="button" disabled={busy} onClick={() => void handleScan(true)} className="px-2 py-0.5 rounded bg-[#242B35] border border-[#303742]">
            Completo
          </button>
          {busy && (
            <button type="button" onClick={() => void cancelVst3Scan()} className="px-2 py-0.5 rounded bg-[#3B181C] text-[#EF535F]">
              Cancelar
            </button>
          )}
          <button type="button" onClick={() => void handleExportReport()} className="px-2 py-0.5 rounded bg-[#242B35] border border-[#303742]">
            Informe JSON
          </button>
        </div>
        <button type="button" disabled={busy || !chooseFolder} onClick={() => void handleChooseFolder()}
          title={chooseFolder ? 'Añadir ruta para el escáner' : 'Selector disponible en ATLAS para Windows. Escribe la ruta en el campo anterior.'}>
          Elegir carpeta…
        </button>
        {(catalog?.customRoots ?? []).length > 0 && (
          <div className="space-y-0.5 pt-1 border-t border-[#303742]">
            {(catalog?.customRoots ?? []).map((r) => (
              <div key={r} className="flex items-center justify-between gap-1 text-[9px] text-[#A7B2C2]">
                <span className="truncate font-mono" title={r}>{r}</span>
                <label title="Incluir subcarpetas en el escaneo">
                  <input type="checkbox" disabled={busy} aria-label={`Escanear ${r}`}
                    checked={!catalog?.disabledRoots?.includes(r)}
                    onChange={event => void handleEnableFolder(r, event.target.checked)} /> Activa
                </label>
                <button type="button" disabled={busy} onClick={() => void handleRemoveFolder(r)} className="text-[#EF535F]">Quitar</button>
              </div>
            ))}
          </div>
        )}
        {summary && (
          <div className="text-[9px] font-mono text-[#A7B2C2] flex flex-wrap gap-2 pt-0.5">
            <span>Módulos: <b>{summary.foundModules}</b></span>
            <span className="text-[#63C68C]">OK: <b>{summary.usableModules}</b> ({summary.usableClasses} clases)</span>
            {summary.rejectedModules > 0 && <span className="text-[#EF535F]">Rech: <b>{summary.rejectedModules}</b></span>}
            {summary.unsupportedModules > 0 && <span className="text-[#E9B75B]">VST2/DLL: <b>{summary.unsupportedModules}</b></span>}
          </div>
        )}
      </div>

      {msg && <p role="status" className="text-[10px] text-[#52D9C7]">{msg}</p>}
      {err && <p role="alert" className="text-[10px] text-[#EF535F]">{err}</p>}

      {/* Search + Vendor Filter */}
      <div className="flex gap-1">
        <input
          type="text"
          aria-label="Filtrar catálogo de plugins"
          placeholder="Buscar por nombre o fabricante…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="flex-1 min-w-0 px-2 py-1 rounded bg-[#101319] border border-[#303742] text-[11px] text-[#EDF1F7]"
        />
        <select
          aria-label="Filtrar por fabricante"
          value={vendorFilter}
          onChange={(e) => setVendorFilter(e.target.value)}
          className="w-24 px-1 py-1 rounded bg-[#101319] border border-[#303742] text-[10px] text-[#A7B2C2]"
        >
          <option value="all">Fabricante</option>
          <option value="JMC DSP">JMC DSP</option>
          {vendors.map((v) => (
            <option key={v} value={v}>{v}</option>
          ))}
        </select>
      </div>

      <div className="flex flex-wrap gap-1">
        {([
          ['all', 'Todos'],
          ['fx', 'Efectos'],
          ['vsti', 'VSTi'],
          ['dsp', 'JMC DSP'],
          ['fav', '★'],
          ['recent', 'Recientes'],
          ['diag', `Diagnóstico (${diagEntries.length})`],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={tab === id}
            onClick={() => setTab(id)}
            className={`px-1.5 py-0.5 rounded text-[10px] border ${
              tab === id ? 'bg-[#52D9C7] text-[#101319] font-bold border-[#52D9C7]' : 'bg-[#1C212A] border-[#303742] text-[#A7B2C2]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Results list */}
      <div className="space-y-1 flex-1 overflow-y-auto">
        {tab === 'diag' ? (
          diagEntries.length === 0 ? (
            <p className="text-[10px] text-[#A7B2C2]">Sin módulos rechazados ni formatos incompatibles.</p>
          ) : (
            diagEntries.map((m) => (
              <div key={m.path} className="p-1.5 rounded bg-[#14161D] border border-[#2E2528] space-y-0.5">
                <div className="flex items-center justify-between gap-1">
                  <strong className="truncate text-[10px]">{m.path.split(/[\\/]/).pop()}</strong>
                  <span className="text-[9px] uppercase px-1 rounded bg-[#2B1518] text-[#FCA5A5]">{m.status}</span>
                </div>
                <p className="text-[9px] text-[#9CA3AF]">{m.reason}</p>
                {m.format === 'VST3' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void retryVst3Module(m.path).then((r) => onCatalogUpdated(r.catalog)).catch((e) => setErr(String(e)))}
                    className="text-[9px] text-jmc-accent hover:underline"
                  >
                    Reintentar carga
                  </button>
                )}
              </div>
            ))
          )
        ) : (
          <>
            {filteredVst.map((v) => (
              <div key={`${v.path}:${v.index}`} className="flex items-center justify-between gap-1 px-1.5 py-1 rounded bg-[#161322] border border-[#3B2E58]">
                <div className="min-w-0">
                  <div className="font-semibold truncate text-[#EDE9FE]">{v.instrument ? '🎹 ' : '🔌 '}{v.name}</div>
                  <div className="text-[9px] text-[#9CA3AF] truncate">{v.vendor} · VST3</div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    title="Favorito"
                    onClick={() =>
                      void toggleVst3Favorite(v.uid).then((r) => {
                        if (catalog) onCatalogUpdated({ ...catalog, favorites: r.favorites });
                      })
                    }
                    className={favorites.has(v.uid) ? 'text-[#FBBF24]' : 'text-[#525A68]'}
                  >
                    ★
                  </button>
                  {!embedded && (
                    <button
                      type="button"
                      data-testid={`plugin-insert-vst-${v.name}`}
                      disabled={locked}
                      onClick={() => {
                        pushRecent(v.uid);
                        onInsertVst(v.path, v.index);
                      }}
                      className="px-1.5 py-0.5 rounded bg-[#AB91E8] hover:bg-[#C0A8F5] text-[#101319] text-[10px] font-bold"
                    >
                      +
                    </button>
                  )}
                </div>
              </div>
            ))}
            {filteredDsp.map((d) => (
              <div key={d.type} className="flex items-center justify-between gap-1 px-1.5 py-1 rounded bg-[#161A21] border border-[#303742]">
                <div className="min-w-0">
                  <div className="font-semibold truncate text-[#EDF1F7]">{d.label}</div>
                  <div className="text-[9px] text-[#A7B2C2]">{d.category} · JMC DSP</div>
                </div>
                {!embedded && (
                  <button
                    type="button"
                    data-testid={`plugin-insert-dsp-${d.type}`}
                    disabled={locked}
                    onClick={() => {
                      pushRecent(`dsp:${d.type}`);
                      onInsertDsp(d.type);
                    }}
                    className="px-1.5 py-0.5 rounded bg-[#52D9C7] hover:bg-[#74E6D6] text-[#101319] text-[10px] font-bold"
                  >
                    +
                  </button>
                )}
              </div>
            ))}
          </>
        )}
      </div>
    </aside>
  );
}
