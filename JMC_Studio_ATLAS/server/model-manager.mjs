/**
 * JMC SMART ENGINE — Local AI Model Manager with SHA-256 verification and disk accounting.
 * Stores models strictly inside %LOCALAPPDATA%/JMCStudioAtlas/Models (or JMC_MODELS_DIR).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MODEL_CATALOG = [
  {
    id: 'dsp-analysis-builtin',
    name: 'JMC Spectral Analysis & Audio-to-MIDI (Built-in)',
    category: 'analysis',
    license: 'MIT / Apache-2.0 (NumPy/SciPy)',
    minVramMb: 0,
    estimatedSizeMb: 0,
    builtin: true,
    filename: null,
    sha256: null,
    description: 'Detección local de tonalidad, acordes, estructura, Audio-to-MIDI y reducción de ruido espectral (CPU).',
  },
  {
    id: 'htdemucs-4stems',
    name: 'Demucs htdemucs (4 Stems: Voz, Batería, Bajo, Otros)',
    category: 'stems',
    license: 'MIT (Meta Research)',
    minVramMb: 2800,
    estimatedSizeMb: 84,
    builtin: false,
    filename: 'htdemucs.th',
    sha256: '955717e8b36d719352431b6e10002d03f8a3be7225f890f0a4f13f1c7a7c64b0',
    description: 'Separación neuronal de 4 stems. Con GPU <= 3 GB VRAM (GTX 1050) usa segmentación segura o CPU.',
  },
  {
    id: 'htdemucs-6stems',
    name: 'Demucs htdemucs_6s (6 Stems: +Guitarra, +Piano)',
    category: 'stems',
    license: 'MIT (Meta Research)',
    minVramMb: 3200,
    estimatedSizeMb: 112,
    builtin: false,
    filename: 'htdemucs_6s.th',
    sha256: '5c90dfd2c3f90b4b75617df065e69f5c0f38a4086fb51a89f12817f18b2798b4',
    description: 'Separación neuronal de 6 stems. Recomendado en CPU o GPU >= 4 GB VRAM.',
  },
];

export function defaultModelsDir() {
  if (process.env.JMC_MODELS_DIR) return path.resolve(process.env.JMC_MODELS_DIR);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'JMCStudioAtlas', 'Models');
  }
  return path.join(os.homedir(), '.jmc-studio-atlas', 'models');
}

export function sha256File(filePath) {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(65536);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export class ModelManager {
  constructor(modelsDir = defaultModelsDir()) {
    this.modelsDir = path.resolve(modelsDir);
    fs.mkdirSync(this.modelsDir, { recursive: true });
    this.manifestPath = path.join(this.modelsDir, 'manifest.json');
  }

  _readManifest() {
    try {
      return JSON.parse(fs.readFileSync(this.manifestPath, 'utf8'));
    } catch {
      return { installed: {} };
    }
  }

  _writeManifest(data) {
    const tmp = `${this.manifestPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, this.manifestPath);
  }

  listModels() {
    const manifest = this._readManifest();
    return MODEL_CATALOG.map((m) => {
      if (m.builtin) {
        return { ...m, installed: true, verified: true, diskBytes: 0, localPath: null };
      }
      const localPath = path.join(this.modelsDir, m.filename);
      const exists = fs.existsSync(localPath);
      const st = exists ? fs.statSync(localPath) : null;
      const meta = manifest.installed?.[m.id] || null;
      return {
        ...m,
        installed: exists,
        verified: Boolean(exists && meta?.verified && meta?.size === st?.size),
        diskBytes: st ? st.size : 0,
        localPath: exists ? localPath : null,
        installedAt: meta?.installedAt || null,
      };
    });
  }

  /** Register a local model file (copying it into ModelsDir) and verify its SHA-256 hash. */
  installLocalModel(modelId, sourcePath, { expectedSha256 } = {}) {
    const entry = MODEL_CATALOG.find((m) => m.id === modelId);
    if (!entry || entry.builtin || !entry.filename) {
      throw new Error(`Modelo no instalable o desconocido: ${modelId}`);
    }
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`Archivo de modelo no encontrado: ${sourcePath}`);
    }
    const expected = (expectedSha256 ?? entry.sha256 ?? '').toLowerCase();
    const actual = sha256File(sourcePath).toLowerCase();
    if (expected && actual !== expected) {
      throw new Error(`Hash SHA-256 inválido para ${modelId}: esperado ${expected.slice(0, 12)}..., obtenido ${actual.slice(0, 12)}...`);
    }
    const dest = path.join(this.modelsDir, entry.filename);
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.copyFileSync(sourcePath, tmp);
    fs.renameSync(tmp, dest);
    const st = fs.statSync(dest);
    const manifest = this._readManifest();
    manifest.installed = manifest.installed || {};
    manifest.installed[modelId] = {
      sha256: actual,
      size: st.size,
      verified: true,
      installedAt: Date.now(),
    };
    this._writeManifest(manifest);
    return { ok: true, id: modelId, sha256: actual, bytes: st.size, path: dest };
  }

  verifyModel(modelId) {
    const entry = MODEL_CATALOG.find((m) => m.id === modelId);
    if (!entry) throw new Error(`Modelo desconocido: ${modelId}`);
    if (entry.builtin) return { ok: true, id: modelId, verified: true, builtin: true };
    const dest = path.join(this.modelsDir, entry.filename);
    if (!fs.existsSync(dest)) return { ok: false, id: modelId, verified: false, reason: 'not_installed' };
    const manifest = this._readManifest();
    const expected = (manifest.installed?.[modelId]?.sha256 || entry.sha256 || '').toLowerCase();
    const actual = sha256File(dest).toLowerCase();
    const verified = !expected || actual === expected;
    return { ok: verified, id: modelId, verified, sha256: actual, expectedSha256: expected || null };
  }

  removeModel(modelId) {
    const entry = MODEL_CATALOG.find((m) => m.id === modelId);
    if (!entry || entry.builtin || !entry.filename) {
      throw new Error(`No se puede eliminar el modelo integrado: ${modelId}`);
    }
    const dest = path.join(this.modelsDir, entry.filename);
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
    const manifest = this._readManifest();
    if (manifest.installed) delete manifest.installed[modelId];
    this._writeManifest(manifest);
    return { ok: true, id: modelId, removed: true };
  }
}

/** Decide safe Demucs execution profile respecting GTX 1050 3 GB VRAM ceiling. */
export function selectStemHardwarePolicy({ vramMb = 0, cudaAvailable = false, preferGpu = true } = {}) {
  if (!cudaAvailable || !preferGpu || vramMb < 2500) {
    return {
      device: 'cpu',
      segmentSec: 7,
      shifts: 1,
      reason: vramMb > 0 && vramMb < 2500 ? `VRAM ${vramMb} MB insuficiente; CPU seguro.` : 'CUDA no disponible; CPU seguro.',
    };
  }
  if (vramMb <= 3500) {
    // GTX 1050 3 GB Pascal guard: chunked 7s segments + shifts=1 to avoid OOM
    return {
      device: 'cuda',
      segmentSec: 7,
      shifts: 1,
      vramGuard: true,
      reason: `Guardia VRAM activa (${vramMb} MB <= 3.5 GB): segmentación 7s y shifts=1.`,
    };
  }
  return {
    device: 'cuda',
    segmentSec: 10,
    shifts: 1,
    vramGuard: false,
    reason: `GPU CUDA (${vramMb} MB VRAM).`,
  };
}
