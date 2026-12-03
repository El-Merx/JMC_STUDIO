import type {
  AspectRatio,
  ChannelMixSettings,
  DurationMode,
  ExportVisualSettings,
  GridTemplate,
  MasterSettings,
  MetronomeSettings,
} from '../types/studio';

const DB_NAME = 'cuadrastudio_db';
const DB_VERSION = 2;
const STORE_NAME = 'projects';
const META_STORE = 'projects_meta';

export interface SavedTrackRecord {
  visualFx?: import('./visualFx').VisualFx;
  clipRegions?: import('./clipEditing').ClipRegion[];
  pcm?: import('./recovery').PcmSnapshot;
  nativeVstiWav?: Blob;
  recordedAtMs?: number | null;
  referenceInfo?: import('../utils/reference').ReferenceInfo;
  automationLanes?: import('../types/studio').AutomationLane[];
  midiClip?: import('../types/studio').MidiTrackClip;
  pagedPcmSessionId?: string | null;
  proxyVideoUrl?: string | null;
  isFrozen?: boolean;
  linkedCameraSlot?: number | null;
  inputRoute?: { deviceId: string; leftChannel: number; rightChannel: number; mono: boolean } | null;
  audioOnly?: boolean;
  isInstrumentTrack?: boolean;
  startSec?: number;

  id: number;
  name: string;
  accentColor: string;
  mirrored: boolean;
  zoom: number;
  fitMode?: 'cover' | 'contain';
  blob: Blob | null;
  durationSec: number;
  trimStartSec: number;
  source: 'empty' | 'recorded' | 'uploaded';
  mix: ChannelMixSettings;
}

export const PROJECT_SCHEMA_VERSION = 1;
export function assertProjectSchema(record: { schemaVersion?: number }): void {
  if ((record.schemaVersion ?? 1) !== PROJECT_SCHEMA_VERSION) throw Error('Esquema de proyecto incompatible. El original se conserva.');
}

export interface SavedProjectRecord {
  schemaVersion?: number;
  id: string;
  name: string;
  updatedAt: number;
  template: GridTemplate;
  aspectRatio: AspectRatio;
  durationMode: DurationMode;
  fixedDurationSec: number;
  metronome: MetronomeSettings;
  master: MasterSettings;
  exportVisual: ExportVisualSettings;
  tracks: SavedTrackRecord[];
  loopRange?: import('../types/studio').LoopRange;
  markers?: {id:string;time:number;label:string}[];
  arrangementRegions?: import('../types/studio').ArrangementRegion[];
  folder?: string;
  tags?: string[];
  favorite?: boolean;
  archived?: boolean;
  notes?: string;
  thumbnailDataUrl?: string | null;
}

export interface SavedProjectSummary {
  id: string;
  name: string;
  updatedAt: number;
  template: GridTemplate;
  aspectRatio: AspectRatio;
  bpm: number;
  recordedCount: number;
  audioTrackCount?: number;
}

export function countProjectAudioTracks(r: SavedProjectRecord): number {
  return (r.tracks ?? []).filter(
    (t) => Boolean(t.audioOnly) && Boolean(t.blob || t.pagedPcmSessionId || t.midiClip)
  ).length;
}

export function summarizeProject(r: SavedProjectRecord): SavedProjectSummary {
  const tracks = r.tracks ?? [];
  const cameraCount = tracks.filter(
    (t) => Boolean(t.blob || t.pagedPcmSessionId) && !t.audioOnly
  ).length;
  const fallbackActiveCount = tracks.filter((t) =>
    Boolean(t.blob || t.pagedPcmSessionId || t.midiClip)
  ).length;
  return {
    id: r.id,
    name: r.name,
    updatedAt: r.updatedAt,
    template: r.template,
    aspectRatio: r.aspectRatio,
    bpm: r.metronome?.bpm ?? 110,
    recordedCount: cameraCount > 0 ? cameraCount : fallbackActiveCount,
  };
}
function openStudioDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB no está disponible.')); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    let blocked=false;
    req.onupgradeneeded = () => {
      const db=req.result;
      if(!db.objectStoreNames.contains(STORE_NAME))db.createObjectStore(STORE_NAME,{keyPath:'id'});
      if(!db.objectStoreNames.contains(META_STORE)){
        const meta=db.createObjectStore(META_STORE,{keyPath:'id'});
        // v1 records remain untouched. The one-time cursor migration and index creation are atomic.
        const cursor=req.transaction!.objectStore(STORE_NAME).openCursor();
        cursor.onsuccess=()=>{const row=cursor.result;if(row){meta.put(summarizeProject(row.value));row.continue();}};
      }
    };
    req.onblocked=()=>{blocked=true;reject(Error('Cierra las otras ventanas de ATLAS para actualizar el índice de proyectos.'));};
    req.onsuccess=()=>{const db=req.result;if(blocked){db.close();return;}db.onversionchange=()=>db.close();resolve(db);};
    req.onerror=()=>reject(req.error??Error('No se pudo abrir la base de sesiones.'));
  });
}
export interface SqliteSyncStatus {
  ok: boolean;
  error: string | null;
  updatedAt: number;
}

let lastSqliteStatus: SqliteSyncStatus = { ok: true, error: null, updatedAt: 0 };

export function getLastSqliteSyncStatus(): SqliteSyncStatus {
  return { ...lastSqliteStatus };
}

export async function listSavedProjects(): Promise<SavedProjectSummary[]> {
  const db = await openStudioDb();
  let idbRows: SavedProjectSummary[] = [];
  try {
    idbRows = await new Promise((resolve, reject) => {
      const tx = db.transaction(META_STORE, 'readonly');
      const req = tx.objectStore(META_STORE).getAll();
      let rows: SavedProjectSummary[] = [];
      req.onsuccess = () => {
        rows = req.result;
      };
      tx.oncomplete = () => resolve(rows);
      tx.onabort = () => reject(tx.error ?? Error('Lectura cancelada.'));
      req.onerror = () => reject(tx.error ?? Error('No se pudo leer el índice.'));
    });
  } finally {
    db.close();
  }

  // Reconcile with SQLite WAL library (imported .jmcp, migrated 3.0.1/3.1.0, templates)
  if (typeof fetch === 'function') {
    try {
      const { listSqliteProjects } = await import('./storageClient');
      const remote = await listSqliteProjects();
      lastSqliteStatus = { ok: true, error: null, updatedAt: Date.now() };
      const byId = new Map<string, SavedProjectSummary>();
      for (const r of idbRows) byId.set(r.id, r);
      for (const sp of remote.projects ?? []) {
        const existing = byId.get(sp.id);
        if (!existing || sp.updatedAt > existing.updatedAt) {
          byId.set(sp.id, {
            id: sp.id,
            name: sp.name,
            updatedAt: sp.updatedAt,
            template: (sp.template as GridTemplate) || 4,
            aspectRatio: (sp.aspectRatio as AspectRatio) || '16:9',
            bpm: sp.bpm || 110,
            recordedCount: sp.recordedCount || 0,
          });
        }
      }
      return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    } catch (e) {
      lastSqliteStatus = {
        ok: false,
        error: e instanceof Error ? e.message : 'SQLite no disponible',
        updatedAt: Date.now(),
      };
    }
  }
  return idbRows.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveProjectToDb(record: SavedProjectRecord): Promise<void> {
  assertProjectSchema(record);
  const db = await openStudioDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_NAME, META_STORE], 'readwrite', { durability: 'strict' });
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? Error('Guardado cancelado.'));
      try {
        tx.objectStore(STORE_NAME).put({ ...record, schemaVersion: PROJECT_SCHEMA_VERSION });
        tx.objectStore(META_STORE).put(summarizeProject(record));
      } catch (e) {
        tx.abort();
        reject(e);
      }
    });
  } finally {
    db.close();
  }

  // Awaited SQLite WAL persistence (never fire-and-forget; records honest status on failure)
  if (typeof fetch === 'function') {
    const mirror = {
      ...record,
      tracks: (record.tracks ?? []).map(({ blob: _b, pcm: _p, nativeVstiWav: _vstiWav, ...rest }) => rest),
    };
    try {
      const { saveSqliteProject } = await import('./storageClient');
      await saveSqliteProject(mirror);
      lastSqliteStatus = { ok: true, error: null, updatedAt: Date.now() };
    } catch (e) {
      lastSqliteStatus = {
        ok: false,
        error: e instanceof Error ? e.message : 'Error guardando en biblioteca SQLite WAL.',
        updatedAt: Date.now(),
      };
    }
  }
}

export async function loadProjectFromDb(id: string): Promise<SavedProjectRecord | null> {
  const db = await openStudioDb();
  let idbRecord: SavedProjectRecord | null = null;
  try {
    idbRecord = await new Promise<SavedProjectRecord | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      let record: SavedProjectRecord | null = null;
      req.onsuccess = () => {
        record = req.result ?? null;
      };
      tx.oncomplete = () => {
        try {
          if (record) assertProjectSchema(record);
          resolve(record);
        } catch (e) {
          reject(e);
        }
      };
      tx.onabort = () => reject(tx.error ?? Error('Lectura cancelada.'));
      req.onerror = () => reject(req.error ?? Error('No se pudo cargar la sesión.'));
    });
  } finally {
    db.close();
  }
  if (idbRecord) return idbRecord;

  // Fallback to SQLite WAL library (e.g. .jmcp imported or migrated project)
  if (typeof fetch === 'function') {
    try {
      const { getSqliteProject } = await import('./storageClient');
      const res = await getSqliteProject(id);
      if (res?.project) {
        lastSqliteStatus = { ok: true, error: null, updatedAt: Date.now() };
        return res.project as unknown as SavedProjectRecord;
      }
    } catch (e) {
      lastSqliteStatus = {
        ok: false,
        error: e instanceof Error ? e.message : 'Error leyendo desde SQLite WAL.',
        updatedAt: Date.now(),
      };
    }
  }
  return null;
}

export async function deleteProjectFromDb(id: string): Promise<void> {
  const db = await openStudioDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_NAME, META_STORE], 'readwrite', { durability: 'strict' });
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? Error('Borrado cancelado.'));
      try {
        tx.objectStore(STORE_NAME).delete(id);
        tx.objectStore(META_STORE).delete(id);
      } catch (e) {
        tx.abort();
        reject(e);
      }
    });
  } finally {
    db.close();
  }
  if (typeof fetch === 'function') {
    try {
      const { deleteSqliteProject } = await import('./storageClient');
      await deleteSqliteProject(id);
    } catch (e) {
      lastSqliteStatus = {
        ok: false,
        error: e instanceof Error ? e.message : 'No se pudo borrar copia en SQLite WAL.',
        updatedAt: Date.now(),
      };
    }
  }
}
