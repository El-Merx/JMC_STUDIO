import { useEffect, useState } from 'react';
import { Download, FolderOpen, HardDrive, Loader2, Plus, Save, Trash2, Upload, X } from 'lucide-react';
import { getLastSqliteSyncStatus, type SavedProjectSummary } from '../utils/projectStorage';
import { exportJmcpBundle, importJmcpBundle } from '../utils/storageClient';

interface ProjectsModalProps {
  open: boolean;
  currentProjectId: string | null;
  currentProjectName: string;
  projects: SavedProjectSummary[];
  isBusy: boolean;
  statusMessage: string | null;
  onClose: () => void;
  onSaveProject: (name: string, asNew: boolean) => void;
  onLoadProject: (id: string) => void;
  onDeleteProject: (id: string) => void;
  onNewEmptyProject: () => void;
}

function formatSavedDate(ts: number): string {
  try {
    return new Intl.DateTimeFormat('es-ES', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ts));
  } catch {
    return '';
  }
}

export function ProjectsModal({
  open,
  currentProjectId,
  currentProjectName,
  projects,
  isBusy,
  statusMessage,
  onClose,
  onSaveProject,
  onLoadProject,
  onDeleteProject,
  onNewEmptyProject,
}: ProjectsModalProps) {
  const [nameInput, setNameInput] = useState(currentProjectName);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<'recent' | 'name'>('recent');
  const [layout, setLayout] = useState<'list' | 'grid'>('list');
  const [bundleMsg, setBundleMsg] = useState<string | null>(null);
  const [bundleErr, setBundleErr] = useState<string | null>(null);
  const sqliteStatus = getLastSqliteSyncStatus();

  const visibleProjects = projects
    .filter((p) => p.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
    .sort((a, b) => (sort === 'name' ? a.name.localeCompare(b.name, 'es') : b.updatedAt - a.updatedAt));

  useEffect(() => {
    setNameInput(currentProjectName);
  }, [currentProjectName, open]);

  if (!open) return null;

  const trimmedName = nameInput.trim() || 'Sesión sin título';

  async function handleExportJmcp(proj: SavedProjectSummary) {
    setBundleErr(null);
    setBundleMsg(`Exportando paquete portátil ${proj.name}.jmcp…`);
    try {
      const blob = await exportJmcpBundle(proj.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${proj.name.replace(/[^a-zA-Z0-9_-]/g, '_')}.jmcp`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      setBundleMsg(`Paquete ${proj.name}.jmcp exportado desde SQLite WAL.`);
    } catch (e) {
      setBundleErr(e instanceof Error ? e.message : 'Error exportando .jmcp');
      setBundleMsg(null);
    }
  }

  async function handleImportJmcp(file: File) {
    setBundleErr(null);
    setBundleMsg(`Importando ${file.name}…`);
    try {
      const res = await importJmcpBundle(await file.arrayBuffer());
      setBundleMsg(`Paquete "${res.project.name}" importado en SQLite WAL. Pulsa Abrir para cargarlo.`);
      onLoadProject(res.project.id);
    } catch (e) {
      setBundleErr(e instanceof Error ? e.message : 'Error importando paquete .jmcp');
      setBundleMsg(null);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="projects-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-[2px] p-4"
    >
      <div className="atlas-library w-full max-w-5xl bg-[#121419] border border-[#303540] rounded-lg shadow-[0_24px_64px_rgba(0,0,0,0.85)] overflow-hidden">
        <div className="jmc-divider h-[5px] w-full" aria-hidden="true" />

        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#252932] studio-header-bar">
          <div className="flex items-center gap-2">
            <HardDrive className="w-4 h-4 text-jmc-accent" aria-hidden="true" />
            <div>
              <h2
                id="projects-modal-title"
                className="font-display text-sm font-bold uppercase tracking-wider text-white"
              >
                Biblioteca de proyectos (SQLite WAL + IndexedDB)
              </h2>
              <p className="text-[11px] text-[#9CA3AF]">
                Guarda todas tus tomas, BPM, mezcla, VST3/VSTi y diseño directo en tu PC · Exportación portátil .jmcp
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar gestor de sesiones"
            className="p-1.5 rounded text-[#9CA3AF] hover:text-white hover:bg-[#1E222B]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 max-h-[76vh] overflow-y-auto">
          {!sqliteStatus.ok && sqliteStatus.error && (
            <div role="alert" className="p-2.5 rounded bg-[#2B1214] border border-[#EF4444]/55 text-xs text-[#FECACA]">
              <strong>Aviso biblioteca SQLite WAL:</strong> {sqliteStatus.error}. Los proyectos se conservan en copia local IndexedDB.
            </div>
          )}

          {/* Save Current Session Card */}
          <div className="p-3.5 rounded bg-[#0B0D11] border border-[#272B35] space-y-2.5">
            <label
              htmlFor="session-name-input"
              className="block text-[11px] font-semibold uppercase tracking-wider text-[#D4D4D8]"
            >
              Nombre de la sesión actual
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="session-name-input"
                type="text"
                maxLength={48}
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                placeholder="Ej. Sesión en vivo 120 BPM"
                className="flex-1 min-w-[200px] h-9 px-3 rounded bg-[#14171E] border border-[#2F3542] text-xs text-white placeholder-[#6B7280] focus:outline-none focus:border-jmc-accent"
              />
              <button
                type="button"
                disabled={isBusy}
                onClick={() => onSaveProject(trimmedName, false)}
                className="h-9 px-3.5 flex items-center gap-1.5 rounded text-xs font-bold bg-jmc-accent hover:bg-jmc-accent-hover text-[#090A0C] disabled:opacity-40 transition-colors whitespace-nowrap"
              >
                {isBusy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Save className="w-3.5 h-3.5" />
                )}
                <span>{currentProjectId ? 'Guardar cambios' : 'Guardar sesión'}</span>
              </button>
              {currentProjectId && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => onSaveProject(trimmedName, true)}
                  className="h-9 px-3 rounded text-xs font-semibold bg-[#1C2029] hover:bg-[#272D39] text-[#E4E4E7] border border-[#323846] disabled:opacity-40 transition-colors whitespace-nowrap"
                >
                  Guardar copia
                </button>
              )}
              <label className="h-9 px-3 flex items-center gap-1.5 rounded text-xs font-semibold bg-[#1C2029] hover:bg-[#272D39] text-[#E4E4E7] border border-[#323846] cursor-pointer whitespace-nowrap">
                <Upload className="w-3.5 h-3.5 text-jmc-accent" />
                <span>Importar .jmcp</span>
                <input
                  type="file"
                  accept=".jmcp,.zip"
                  className="sr-only"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void handleImportJmcp(f);
                  }}
                />
              </label>
            </div>

            {statusMessage && (
              <p className="text-xs text-[#84CC16] font-medium">{statusMessage}</p>
            )}
            {bundleMsg && <p role="status" className="text-xs text-[#38BDF8] font-medium">{bundleMsg}</p>}
            {bundleErr && <p role="alert" className="text-xs text-[#F87171] font-medium">{bundleErr}</p>}
          </div>

          {/* Saved Sessions List */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="font-display text-xs font-bold uppercase tracking-wider text-[#E4E4E7]">
                Sesiones guardadas ({projects.length})
              </h3>
              <button
                type="button"
                disabled={isBusy}
                onClick={onNewEmptyProject}
                className="flex items-center gap-1 text-xs font-medium text-jmc-accent hover:underline disabled:opacity-40"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Nueva sesión vacía</span>
              </button>
            </div>

            <div className="atlas-library-tools">
              <input aria-label="Buscar sesiones" placeholder="Buscar por nombre…" value={search} onChange={(e) => setSearch(e.target.value)} />
              <select aria-label="Orden de sesiones" value={sort} onChange={(e) => setSort(e.target.value === 'name' ? 'name' : 'recent')}>
                <option value="recent">Más recientes</option>
                <option value="name">Nombre</option>
              </select>
              <button aria-pressed={layout === 'list'} onClick={() => setLayout('list')}>Lista</button>
              <button aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')}>Cuadrícula</button>
            </div>
            {visibleProjects.length === 0 ? (
              <div className="p-6 rounded border border-dashed border-[#2C313D] bg-[#0B0D11] text-center">
                <p className="text-xs text-[#9CA3AF]">
                  {projects.length ? 'No hay resultados para esta búsqueda.' : 'Todavía no tienes sesiones guardadas en esta biblioteca.'}
                </p>
              </div>
            ) : (
              <ul className="atlas-project-list divide-y divide-[#20242E] border border-[#272B35] rounded bg-[#0B0D11]" data-layout={layout}>
                {visibleProjects.map((proj) => {
                  const isCurrent = proj.id === currentProjectId;
                  return (
                    <li
                      key={proj.id}
                      className={`flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs ${
                        isCurrent ? 'bg-jmc-accent/[0.06]' : ''
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-white truncate max-w-[230px]">
                            {proj.name}
                          </span>
                          {isCurrent && (
                            <span className="text-[10px] font-mono-tabular font-bold uppercase text-jmc-accent">
                              Activa
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] font-mono-tabular text-[#8C95A6] mt-0.5">
                          {proj.recordedCount}/{proj.template} pistas · {proj.aspectRatio} · {proj.bpm} BPM · {formatSavedDate(proj.updatedAt)}
                        </p>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onLoadProject(proj.id)}
                          className="h-7 px-2.5 flex items-center gap-1 rounded bg-[#1B202A] hover:bg-[#262D3B] text-white border border-[#323A4A] font-medium transition-colors"
                        >
                          <FolderOpen className="w-3 h-3 text-jmc-accent" />
                          <span>Abrir</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleExportJmcp(proj)}
                          aria-label={`Exportar ${proj.name} a .jmcp`}
                          title="Exportar paquete portátil .jmcp"
                          className="h-7 px-2 flex items-center gap-1 rounded bg-[#1B202A] hover:bg-[#262D3B] text-[#E4E4E7] border border-[#323A4A] font-medium transition-colors"
                        >
                          <Download className="w-3 h-3 text-[#38BDF8]" />
                          <span>.jmcp</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onDeleteProject(proj.id)}
                          aria-label={`Eliminar sesión ${proj.name}`}
                          title="Eliminar sesión"
                          className="h-7 w-7 flex items-center justify-center rounded bg-[#1A1517] hover:bg-[#3A161A] text-[#F87171] border border-[#3D2024] transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
