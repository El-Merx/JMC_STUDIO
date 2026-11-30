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
  retryVst3Module,
  scanVst3Plugins,
  toggleVst3Favorite,
  type VstCatalogResponse,
} from '../utils/vstHostClient';

interface PluginBrowserDrawerProps {
  open: boolean;
  catalog: VstCatalogResponse | null;
  targetLabel: string;
  locked?: boolean;
  onCatalogUpdated: (cat: VstCatalogResponse) => void;
  onInsertDsp: (type: SignalDspProcessorType) => void;
  onInsertVst: (pluginPath: string, classIndex: number) => void;
  onClose: () => void;
}

const DSP_LIST = Object.values(SIGNAL_DSP_CATALOG);

export function PluginBrowserDrawer({
  open,
  catalog,
  targetLabel,
  locked,
  onCatalogUpdated,
  onInsertDsp,
  onInsertVst,
  onClose,
}: PluginBrowserDrawerProps) {
  const [tab, setTab] = useState<'all' | 'fx' | 'vsti' | 'dsp' | 'fav' | 'diag'>('all');
  const [search, setSearch] = useState('');
  const [newFolder, setNewFolder] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  if (!open) return null;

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

  async function handleAddFolder() {
    if (!newFolder.trim()) return;
    setBusy(true);
    setErr('');
    try {
      await addVst3Root(newFolder.trim());
      setNewFolder('');
      await handleScan(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Carpeta VST3 inválida.');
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
  const filteredVst = usableClasses.filter((c) => {
    if (tab === 'fx' && c.instrument) return false;
    if (tab === 'vsti' && !c.instrument) return false;
    if (tab === 'dsp' || tab === 'diag') return false;
    if (tab === 'fav' && !favorites.has(c.uid)) return false;
    return !q || c.name.toLowerCase().includes(q) || (c.vendor || '').toLowerCase().includes(q);
  });
  const filteredDsp =
    tab === 'all' || tab === 'dsp' || tab === 'fx'
      ? DSP_LIST.filter((d) => !q || d.label.toLowerCase().includes(q) || d.category.toLowerCase().includes(q))
      : [];
  const diagEntries = entries.filter((e) => e.status !== 'usable');

  return (
    <aside
      aria-label="Navegador de plugins y catálogo VST3"
      className="w-[310px] shrink-0 border-l border-[#2A2F3A] bg-[#0F1117] p-2.5 flex flex-col gap-2 text-[11px] text-[#E4E4E7] overflow-y-auto max-h-[560px]"
    >
      <header className="flex items-center justify-between border-b border-[#222630] pb-1.5">
        <div>
          <strong className="font-display text-xs uppercase text-white">Navegador de Plugins</strong>
          <div className="text-[10px] text-[#9CA3AF]">Destino: {targetLabel}</div>
        </div>
        <button type="button" onClick={onClose} aria-label="Cerrar navegador de plugins" className="px-1.5 py-0.5 rounded bg-[#1B1F29] hover:text-white">×</button>
      </header>

      {/* Folder & Scan controls */}
      <div className="space-y-1.5 p-1.5 rounded bg-[#0A0C10] border border-[#222630]">
        <div className="flex gap-1">
          <input
            type="text"
            aria-label="Añadir carpeta VST3 personalizada"
            placeholder="Añadir carpeta (ej. D:\VST)"
            value={newFolder}
            disabled={busy}
            onChange={(e) => setNewFolder(e.target.value)}
            className="flex-1 min-w-0 px-1.5 py-1 rounded bg-[#14171F] border border-[#2E3442] text-[10px] text-white"
          />
          <button type="button" disabled={busy || !newFolder.trim()} onClick={() => void handleAddFolder()} className="px-2 py-1 rounded bg-[#1E222B] hover:bg-jmc-accent hover:text-black font-bold">
            + Ruta
          </button>
        </div>
        <div className="flex flex-wrap gap-1">
          <button type="button" disabled={busy} onClick={() => void handleScan(false)} className="px-2 py-0.5 rounded bg-jmc-accent text-black font-bold">
            {busy ? 'Escaneando…' : 'Escanear'}
          </button>
          <button type="button" disabled={busy} onClick={() => void handleScan(true)} className="px-2 py-0.5 rounded bg-[#1E222B] border border-[#303540]">
            Completo
          </button>
          {busy && (
            <button type="button" onClick={() => void cancelVst3Scan()} className="px-2 py-0.5 rounded bg-[#3B181C] text-[#FCA5A5]">
              Cancelar
            </button>
          )}
          <button type="button" onClick={() => void handleExportReport()} className="px-2 py-0.5 rounded bg-[#1E222B] border border-[#303540]">
            Informe JSON
          </button>
        </div>
        {(catalog?.customRoots ?? []).length > 0 && (
          <div className="space-y-0.5 pt-1 border-t border-[#222630]">
            {(catalog?.customRoots ?? []).map((r) => (
              <div key={r} className="flex items-center justify-between gap-1 text-[9px] text-[#9CA3AF]">
                <span className="truncate" title={r}>{r}</span>
                <button type="button" disabled={busy} onClick={() => void handleRemoveFolder(r)} className="text-[#F87171]">Quitar</button>
              </div>
            ))}
          </div>
        )}
        {summary && (
          <div className="text-[9px] text-[#9CA3AF] flex flex-wrap gap-2 pt-0.5">
            <span>Módulos: <b>{summary.foundModules}</b></span>
            <span className="text-[#84CC16]">OK: <b>{summary.usableModules}</b> ({summary.usableClasses} clases)</span>
            {summary.rejectedModules > 0 && <span className="text-[#F87171]">Rech: <b>{summary.rejectedModules}</b></span>}
            {summary.unsupportedModules > 0 && <span className="text-[#FBBF24]">VST2/DLL: <b>{summary.unsupportedModules}</b></span>}
          </div>
        )}
      </div>

      {msg && <p role="status" className="text-[10px] text-[#38BDF8]">{msg}</p>}
      {err && <p role="alert" className="text-[10px] text-[#F87171]">{err}</p>}

      {/* Category tabs + search */}
      <input
        type="text"
        aria-label="Filtrar catálogo de plugins"
        placeholder="Buscar por nombre o fabricante…"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        className="w-full px-2 py-1 rounded bg-[#0A0C10] border border-[#2B303B] text-[11px] text-white"
      />
      <div className="flex flex-wrap gap-1">
        {([
          ['all', 'Todos'],
          ['fx', 'Efectos'],
          ['vsti', 'VSTi'],
          ['dsp', 'JMC DSP'],
          ['fav', '★'],
          ['diag', `Diagnóstico (${diagEntries.length})`],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={tab === id}
            onClick={() => setTab(id)}
            className={`px-1.5 py-0.5 rounded text-[10px] border ${
              tab === id ? 'bg-jmc-accent text-black font-bold border-jmc-accent' : 'bg-[#161922] border-[#2B303B]'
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
            <p className="text-[10px] text-[#9CA3AF]">Sin módulos rechazados ni formatos incompatibles.</p>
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
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() => onInsertVst(v.path, v.index)}
                    className="px-1.5 py-0.5 rounded bg-[#7C3AED] hover:bg-[#8B5CF6] text-white text-[10px] font-bold"
                  >
                    +
                  </button>
                </div>
              </div>
            ))}
            {filteredDsp.map((d) => (
              <div key={d.type} className="flex items-center justify-between gap-1 px-1.5 py-1 rounded bg-[#101A22] border border-[#1E3A4C]">
                <div className="min-w-0">
                  <div className="font-semibold truncate text-[#E0F2FE]">{d.label}</div>
                  <div className="text-[9px] text-[#9CA3AF]">{d.category} · JMC DSP</div>
                </div>
                <button
                  type="button"
                  disabled={locked}
                  onClick={() => onInsertDsp(d.type)}
                  className="px-1.5 py-0.5 rounded bg-[#0284C7] hover:bg-[#0EA5E9] text-white text-[10px] font-bold"
                >
                  +
                </button>
              </div>
            ))}
          </>
        )}
      </div>
    </aside>
  );
}
