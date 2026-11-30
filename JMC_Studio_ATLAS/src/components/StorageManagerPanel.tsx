/**
 * JMC STORAGE MANAGER UI — Multi-Drive Storage Locations, Disk Free Space, SHA-256 Migration & Cache Cleanup (LIVE-05).
 * Mounted inside HardwareModal / Settings so the owner can move sessions, media, stems, models, and caches off C:.
 */
import { useEffect, useState } from 'react';

interface StorageCategoryInfo {
  key: string;
  label: string;
  essential: boolean;
  path: string;
  usedBytes: number;
  fileCount: number;
  driveTotalBytes: number;
  driveFreeBytes: number;
}

const H = { 'x-jmc-studio': '1' };

function fmtBytes(b: number): string {
  if (!b || b <= 0) return '0 MB';
  if (b >= 1e9) return `${(b / 1e9).toFixed(2)} GB`;
  return `${(b / 1e6).toFixed(1)} MB`;
}

export function StorageManagerPanel() {
  const [categories, setCategories] = useState<StorageCategoryInfo[]>([]);
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  async function refresh() {
    try {
      const r = await fetch('/api/storage/locations', { headers: H });
      if (r.ok) {
        const d = await r.json();
        setCategories(d.categories || []);
      }
    } catch { /* ignore */ }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function handleMigrate(key: string) {
    const targetDir = (targets[key] || '').trim();
    if (!targetDir) return;
    setBusy(true);
    setErr('');
    setMsg(`Migrando ${key} con verificación SHA-256 (conservando origen)…`);
    try {
      const r = await fetch('/api/storage/locations/migrate', {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({ category: key, targetDir }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.message || 'Error al migrar carpeta.');
      setMsg(`Migración verificada: ${d.filesVerified ?? 0} archivos SHA-256 OK en ${d.newPath}. El origen se conserva para recuperación.`);
      setTargets((prev) => ({ ...prev, [key]: '' }));
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Error migrando almacenamiento.');
      setMsg('');
    } finally {
      setBusy(false);
    }
  }

  async function handleCleanCache() {
    setBusy(true);
    setErr('');
    try {
      const r = await fetch('/api/storage/cache/clean', {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({ categories: ['cacheDir', 'tempDir'] }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.message || 'No se pudo limpiar caché.');
      setMsg(`Caché regenerable limpiada: ${fmtBytes(d.freedBytes)} liberados (${d.removedFiles} archivos). Tus proyectos y modelos están intactos.`);
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Error limpiando caché.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ marginTop: '12px', padding: '10px', border: '1px solid rgba(56,189,248,0.3)', borderRadius: '8px', fontSize: '12px', display: 'grid', gap: '8px' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
        <strong>Almacenamiento y Ubicaciones Multiunidad (Salida de C:)</strong>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleCleanCache()}
          style={{ padding: '4px 8px', borderRadius: '5px', border: '1px solid rgba(56,189,248,0.45)', cursor: 'pointer', fontSize: '11px' }}
        >
          Limpiar caché regenerable
        </button>
      </div>

      {msg && <p role="status" style={{ fontSize: '11px', color: '#84CC16', margin: 0 }}>{msg}</p>}
      {err && <p role="alert" style={{ fontSize: '11px', color: '#F87171', margin: 0 }}>{err}</p>}

      <div style={{ display: 'grid', gap: '6px', maxHeight: '220px', overflowY: 'auto' }}>
        {categories.map((c) => (
          <div key={c.key} style={{ padding: '6px', borderRadius: '6px', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)', display: 'grid', gap: '4px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px' }}>
              <span><strong>{c.label}</strong> ({c.essential ? 'Esencial' : 'Regenerable'})</span>
              <span>Usado: <b>{fmtBytes(c.usedBytes)}</b> · Libre en unidad: <b>{fmtBytes(c.driveFreeBytes)}</b></span>
            </div>
            <div style={{ fontSize: '10px', opacity: 0.75, wordBreak: 'break-all' }}>{c.path}</div>
            <div style={{ display: 'flex', gap: '4px' }}>
              <input
                type="text"
                aria-label={`Nueva ruta para ${c.label}`}
                placeholder={`Nueva carpeta (ej. D:\\JMCStudioData\\${c.key})`}
                value={targets[c.key] || ''}
                disabled={busy}
                onChange={(e) => setTargets((prev) => ({ ...prev, [c.key]: e.target.value }))}
                className="flex-1 px-2 py-1 rounded bg-[#0B0D11] border border-[#2B303B] text-[10px] text-white"
              />
              <button
                type="button"
                disabled={busy || !(targets[c.key] || '').trim()}
                onClick={() => void handleMigrate(c.key)}
                className="px-2 py-1 rounded bg-[#1E222B] hover:bg-jmc-accent hover:text-black text-[10px] font-bold"
              >
                Migrar (SHA-256)
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
