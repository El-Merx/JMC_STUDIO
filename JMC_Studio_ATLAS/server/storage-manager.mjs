/**
 * JMC STORAGE MANAGER — Multi-Drive Configurable Locations, Disk Telemetry & Safe SHA-256 Migration (LIVE-05).
 *
 * Solves low-space C: drive scenarios (~10 GB free):
 *  - Reports total/free space per drive (via Node 22 fs.statfsSync) and measured size per category.
 *  - Distinguishes essential user data (library, media, models, backups) from regenerable caches (proxies, temp).
 *  - Allows moving any category to another local drive (e.g. D:\JMCStudioData\...) with strict safety guards:
 *    rejects drive roots, Windows/Program Files, app install dir, non-empty foreign dirs, and insufficient space.
 *  - Performs SHA-256 verified copy-to-staging -> manifest check -> atomic pointer commit, preserving source for rollback.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readJson(req, maxBytes = 256 * 1024) {
  let total = 0;
  const chunks = [];
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw Object.assign(new Error('Payload demasiado grande.'), { statusCode: 413 });
    chunks.push(c);
  }
  return total ? JSON.parse(Buffer.concat(chunks, total).toString('utf8')) : {};
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(65536);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function measureDirBytes(dir, maxEntries = 20000) {
  let total = 0;
  let files = 0;
  function walk(d) {
    if (files >= maxEntries || !fs.existsSync(d)) return;
    let list;
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of list) {
      const full = path.join(d, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        try { total += fs.statSync(full).size; files++; } catch { /* ignore */ }
      }
    }
  }
  walk(dir);
  return { bytes: total, files };
}

function diskStatsFor(dirPath) {
  try {
    let probe = path.resolve(dirPath);
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const st = fs.statfsSync(probe);
    const totalBytes = Number(st.blocks) * Number(st.bsize);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    return { totalBytes, freeBytes };
  } catch {
    return { totalBytes: 0, freeBytes: 0 };
  }
}

export function validateStorageDestination(destPath, { appRoot } = {}) {
  if (typeof destPath !== 'string' || !destPath.trim()) {
    throw new Error('La ruta de destino no puede estar vacía.');
  }
  const resolved = path.resolve(destPath.trim());
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    throw new Error('No se permite usar la raíz de un disco como carpeta de datos. Elige una subcarpeta (ej. D:\\JMCStudioData).');
  }
  const low = resolved.toLowerCase();
  const forbidden = [
    'c:\\windows',
    'c:\\program files',
    'c:\\program files (x86)',
    '/bin',
    '/usr',
    '/etc',
    '/sbin',
    '/system',
  ];
  if (forbidden.some((f) => low === f || low.startsWith(f + path.sep))) {
    throw new Error('No se permite usar carpetas del sistema operativo para almacenar sesiones.');
  }
  if (appRoot) {
    const canonApp = path.resolve(appRoot).toLowerCase();
    if (low === canonApp || low.startsWith(canonApp + path.sep)) {
      throw new Error('No se permite almacenar datos dentro de la carpeta del programa instalado.');
    }
  }
  if (fs.existsSync(resolved)) {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new Error('No se permiten enlaces simbólicos ni junctions como destino de almacenamiento.');
    }
    const existing = fs.readdirSync(resolved);
    const hasMarker = existing.includes('.jmc-storage-root');
    if (existing.length > 0 && !hasMarker) {
      throw new Error('La carpeta elegida no está vacía y contiene archivos ajenos. Elige una carpeta nueva o vacía.');
    }
  }
  return resolved;
}

const CATEGORY_META = [
  { key: 'libraryDir', label: 'Biblioteca SQLite y sesiones (.jmcp)', essential: true },
  { key: 'mediaDir', label: 'Medios de audio y video', essential: true },
  { key: 'stemsDir', label: 'Stems separados', essential: true },
  { key: 'modelsDir', label: 'Modelos locales de IA', essential: true },
  { key: 'backupsDir', label: 'Respaldos pre-actualización', essential: true },
  { key: 'cacheDir', label: 'Caché de proxies y miniaturas', essential: false },
  { key: 'tempDir', label: 'Temporales de grabación y render', essential: false },
];

export function createStorageManager({ baseDir, appRoot, isBusy = () => false } = {}) {
  const rootBase =
    baseDir ||
    process.env.JMC_USER_DATA_DIR ||
    (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'JMCStudioAtlas') : path.join(os.tmpdir(), 'JMCStudioAtlas'));
  fs.mkdirSync(rootBase, { recursive: true });
  const configFile = path.join(rootBase, 'storage-locations.json');

  const defaults = {
    libraryDir: process.env.JMC_LIBRARY_DIR || path.join(rootBase, 'library'),
    mediaDir: path.join(rootBase, 'media'),
    stemsDir: process.env.JMC_STEMS_DIR || path.join(rootBase, 'stems'),
    modelsDir: process.env.JMC_MODELS_DIR || path.join(rootBase, 'models'),
    backupsDir: path.join(rootBase, 'backups'),
    cacheDir: path.join(rootBase, 'cache'),
    tempDir: path.join(rootBase, 'temp'),
  };

  let locations = { ...defaults };

  function loadConfig() {
    try {
      if (fs.existsSync(configFile)) {
        const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          for (const { key } of CATEGORY_META) {
            if (typeof parsed[key] === 'string' && parsed[key].trim()) {
              locations[key] = parsed[key];
            }
          }
        }
      }
    } catch { /* keep defaults */ }
  }

  function saveConfig() {
    const tmp = `${configFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), ...locations }, null, 2), 'utf8');
    fs.renameSync(tmp, configFile);
  }

  loadConfig();

  function getStatus() {
    const categories = CATEGORY_META.map((m) => {
      const dir = locations[m.key];
      const usage = measureDirBytes(dir);
      const disk = diskStatsFor(dir);
      return {
        ...m,
        path: dir,
        usedBytes: usage.bytes,
        fileCount: usage.files,
        driveTotalBytes: disk.totalBytes,
        driveFreeBytes: disk.freeBytes,
      };
    });
    return {
      ok: true,
      bootstrapDir: rootBase,
      configFile,
      categories,
    };
  }

  function migrateCategory(categoryKey, targetDir) {
    if (isBusy()) {
      throw Object.assign(new Error('Hay un proceso activo (grabación/render). Detenlo antes de migrar almacenamiento.'), { statusCode: 409 });
    }
    const meta = CATEGORY_META.find((m) => m.key === categoryKey);
    if (!meta) throw Object.assign(new Error(`Categoría desconocida: ${categoryKey}`), { statusCode: 400 });

    const dest = validateStorageDestination(targetDir, { appRoot });
    const src = path.resolve(locations[categoryKey]);
    if (src === dest) {
      return { ok: true, unchanged: true, category: categoryKey, path: dest };
    }

    const srcUsage = measureDirBytes(src);
    const destDisk = diskStatsFor(dest);
    const requiredBytes = Math.ceil(srcUsage.bytes * 1.2) + 50 * 1024 * 1024;
    if (destDisk.freeBytes > 0 && destDisk.freeBytes < requiredBytes) {
      throw Object.assign(
        new Error(`Espacio insuficiente en destino (${(destDisk.freeBytes / 1e9).toFixed(2)} GB libres, requeridos ${(requiredBytes / 1e9).toFixed(2)} GB).`),
        { statusCode: 507 }
      );
    }

    // Create destination & verify write permission
    fs.mkdirSync(dest, { recursive: true });
    const probe = path.join(dest, `.write-probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe, { force: true });

    // Copy all files from src to dest with SHA-256 verification (preserving src intact for rollback!)
    const manifest = [];
    let totalBytes = 0;

    function copyVerified(fromDir, toDir, relBase = '') {
      if (!fs.existsSync(fromDir)) return;
      for (const ent of fs.readdirSync(fromDir, { withFileTypes: true })) {
        if (ent.isSymbolicLink()) continue;
        const fromFull = path.join(fromDir, ent.name);
        const toFull = path.join(toDir, ent.name);
        const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          fs.mkdirSync(toFull, { recursive: true });
          copyVerified(fromFull, toFull, rel);
        } else if (ent.isFile()) {
          fs.copyFileSync(fromFull, toFull);
          const srcHash = sha256File(fromFull);
          const dstHash = sha256File(toFull);
          if (srcHash !== dstHash) {
            throw new Error(`Fallo de integridad SHA-256 al migrar ${rel}. Origen intacto.`);
          }
          const sz = fs.statSync(toFull).size;
          totalBytes += sz;
          manifest.push({ path: rel, sha256: dstHash, bytes: sz });
        }
      }
    }

    copyVerified(src, dest);
    fs.writeFileSync(path.join(dest, '.jmc-storage-root'), JSON.stringify({ category: categoryKey, migratedAt: new Date().toISOString() }));
    const manifestPath = path.join(dest, '.jmc-migration-manifest.sha256.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ category: categoryKey, sourcePreserved: src, files: manifest }, null, 2));

    // Atomic pointer commit ONLY after all hashes verified
    locations[categoryKey] = dest;
    saveConfig();

    return {
      ok: true,
      category: categoryKey,
      previousPath: src,
      newPath: dest,
      filesVerified: manifest.length,
      totalBytes,
      manifestPath,
      sourcePreserved: true,
    };
  }

  function cleanRegenerableCache(categoryKeys = ['cacheDir', 'tempDir']) {
    if (isBusy()) {
      throw Object.assign(new Error('Hay un proceso activo; espera a que finalice antes de limpiar caché.'), { statusCode: 409 });
    }
    let freedBytes = 0;
    let removedFiles = 0;
    for (const key of categoryKeys) {
      const meta = CATEGORY_META.find((m) => m.key === key);
      if (!meta || meta.essential) {
        throw Object.assign(new Error(`No se permite limpiar categoría esencial: ${key}`), { statusCode: 403 });
      }
      const dir = locations[key];
      if (!fs.existsSync(dir)) continue;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === '.jmc-storage-root') continue;
        const full = path.join(dir, ent.name);
        const st = measureDirBytes(full);
        if (ent.isFile()) {
          freedBytes += fs.statSync(full).size;
          removedFiles++;
        } else {
          freedBytes += st.bytes;
          removedFiles += st.files;
        }
        fs.rmSync(full, { recursive: true, force: true });
      }
    }
    return { ok: true, freedBytes, removedFiles };
  }

  async function handle(req, res, url) {
    try {
      const p = url.pathname;
      if (p === '/api/storage/locations' && req.method === 'GET') {
        return sendJson(res, 200, getStatus());
      }
      if (p === '/api/storage/locations/migrate' && req.method === 'POST') {
        const body = await readJson(req);
        const result = migrateCategory(String(body.category || ''), String(body.targetDir || ''));
        return sendJson(res, 200, result);
      }
      if (p === '/api/storage/cache/clean' && req.method === 'POST') {
        const body = await readJson(req);
        const cats = Array.isArray(body.categories) ? body.categories : ['cacheDir', 'tempDir'];
        return sendJson(res, 200, cleanRegenerableCache(cats));
      }
      return false;
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { ok: false, message: e instanceof Error ? e.message : String(e) });
    }
  }

  return {
    getStatus,
    migrateCategory,
    cleanRegenerableCache,
    handle,
  };
}
