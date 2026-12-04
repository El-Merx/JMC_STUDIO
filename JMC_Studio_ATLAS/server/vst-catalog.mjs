/**
 * JMC SIGNAL HOST — Isolated Per-Module VST3/VSTi Scanner & Persistent Multi-Folder Catalog (LIVE-02).
 *
 * Solves incomplete plugin scans:
 *  1. Phase 1: Fast recursive inventory (Unicode, spaces, subfolders, case-insensitive .vst3 & .dll)
 *     with zero-execution PE/ELF architecture inspection (x64 vs x86 vs ARM64).
 *  2. Phase 2: One isolated child `jmc-vst3-host` process PER MODULE with bounded concurrency and
 *     per-module timeout — a crash/hang in one plugin NEVER aborts the rest of the folder.
 *  3. Incremental cache (mtime + size) + persistent custom roots + favorites + explicit failure reasons.
 *  4. Strictly excludes QA Fault_Test_Plugin unless JMC_ALLOW_FAULT_PLUGIN=1.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultScanRoots, runHost } from './vst-host.mjs';
import { validateVstFolder } from './vst-inventory.mjs';

const CATALOG_HERE = path.dirname(fileURLToPath(import.meta.url));
const SCANNER_BIN = path.resolve(
  CATALOG_HERE,
  '..',
  'native',
  'bin',
  process.platform === 'win32' ? 'jmc-vst3-scanner.exe' : 'jmc-vst3-scanner'
);

function runIsolatedScanner(bundlePath, { timeoutMs = 10000 } = {}) {
  if (!fs.existsSync(SCANNER_BIN)) return null;
  return new Promise((resolve) => {
    const child = spawn(SCANNER_BIN, ['--bundle', bundlePath], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ ok: false, error: 'plugin_timeout' });
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => finish({ ok: false, error: 'spawn_error', message: e.message }));
    child.on('close', (code, signal) => {
      if (signal || (code !== 0 && !out.trim())) {
        return finish({ ok: false, error: 'plugin_crashed', exitCode: code, signal });
      }
      try {
        const parsed = JSON.parse(out.trim());
        const classes = (parsed.plugins || []).map((p) => ({
          name: p.name,
          vendor: p.vendor,
          version: p.version,
          cid: p.cid,
          subCategories: p.subCategories,
          category: p.category,
          pluginRole: p.pluginRole || (p.isInstrument ? 'instrument' : (p.hasEventInput ? 'fx_midi' : 'fx')),
          index: p.classIndex,
          classIndex: p.classIndex,
          instrument: Boolean(p.isInstrument),
          isInstrument: Boolean(p.isInstrument),
          hasAudioInput: p.hasAudioInput !== undefined ? Boolean(p.hasAudioInput) : !Boolean(p.isInstrument),
          hasAudioOutput: p.hasAudioOutput !== undefined ? Boolean(p.hasAudioOutput) : true,
          hasEventInput: p.hasEventInput !== undefined ? Boolean(p.hasEventInput) : Boolean(p.isInstrument),
        }));
        if (classes.length > 0) {
          return finish({ ok: true, plugins: [{ ok: true, path: bundlePath, classes }] });
        }
        const firstErr = (parsed.errors || [])[0]?.error || err.trim() || 'El módulo no expone clases de audio VST3 válidas.';
        return finish({ ok: true, plugins: [{ ok: false, path: bundlePath, error: firstErr }] });
      } catch {
        return finish({ ok: false, error: 'load_failed', message: err.trim() || 'Respuesta JSON inválida de jmc-vst3-scanner.' });
      }
    });
  });
}

function isQaFaultPath(p) {
  return path.basename(String(p || '')).toLowerCase().includes('fault_test_plugin');
}

function realPathSafe(p) {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

/**
 * Inspect binary architecture safely by reading only the file header (never loads/executes the binary).
 * Returns 'x64' | 'x86' | 'arm64' | 'unknown'.
 */
export function inspectBinaryArch(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const hdr = Buffer.alloc(512);
      const n = fs.readSync(fd, hdr, 0, 512, 0);
      if (n < 64) return 'unknown';
      // Windows PE: "MZ"
      if (hdr[0] === 0x4d && hdr[1] === 0x5a) {
        const peOff = hdr.readUInt32LE(0x3c);
        const peBuf = Buffer.alloc(24);
        const m = fs.readSync(fd, peBuf, 0, 24, peOff);
        if (m >= 6 && peBuf[0] === 0x50 && peBuf[1] === 0x45 && peBuf[2] === 0 && peBuf[3] === 0) {
          const machine = peBuf.readUInt16LE(4);
          if (machine === 0x8664) return 'x64';
          if (machine === 0x014c) return 'x86';
          if (machine === 0xaa64) return 'arm64';
        }
        return 'unknown';
      }
      // Linux ELF: 0x7f 'E' 'L' 'F'
      if (hdr[0] === 0x7f && hdr[1] === 0x45 && hdr[2] === 0x4c && hdr[3] === 0x46) {
        const cls = hdr[4];
        const eMachine = hdr.readUInt16LE(18);
        if (cls === 2 && eMachine === 62) return 'x64';
        if (cls === 1 && eMachine === 3) return 'x86';
        if (cls === 2 && eMachine === 183) return 'arm64';
      }
      return 'unknown';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 'unknown';
  }
}

/**
 * Resolve the actual binary inside a `.vst3` bundle directory or standalone `.vst3` file.
 */
function findVst3BinaryInside(vst3Path) {
  try {
    const st = fs.statSync(vst3Path);
    if (st.isFile()) return vst3Path;
    if (!st.isDirectory()) return null;
    const candidates = [
      path.join(vst3Path, 'Contents', 'x86_64-win'),
      path.join(vst3Path, 'Contents', 'x86_64-linux'),
      path.join(vst3Path, 'Contents', 'x86-win'),
      path.join(vst3Path, 'Contents', 'arm64-win'),
    ];
    for (const dir of candidates) {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        const low = f.toLowerCase();
        if (low.endsWith('.vst3') || low.endsWith('.so') || low.endsWith('.dll')) {
          return path.join(dir, f);
        }
      }
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * Phase 1: Recursively inventory candidate plugin files/bundles under authorized roots.
 * ATLAS 4.1 Phase 4: Safe symlink/junction traversal with canonical loop guard, maxDepth=32,
 * explicit CLAP & VST2/DLL classification, and non-silent directory error reporting.
 */
export function inventoryCandidates(roots, { includeDllDiagnostic = true, maxDepth = 32, errorsOut = null } = {}) {
  const seen = new Set();
  const visitedDirs = new Set();
  const candidates = [];
  const allowFault = process.env.JMC_ALLOW_FAULT_PLUGIN === '1';

  function walk(dir, depth) {
    if (depth > maxDepth || !fs.existsSync(dir)) return;
    const canonDir = realPathSafe(dir);
    const dirKey = process.platform === 'win32' ? canonDir.toLowerCase() : canonDir;
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (Array.isArray(errorsOut)) {
        errorsOut.push({ dir, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const low = ent.name.toLowerCase();
      if (low.endsWith('.vst3')) {
        const canon = realPathSafe(full);
        const key = process.platform === 'win32' ? canon.toLowerCase() : canon;
        if (seen.has(key)) continue;
        if (!allowFault && isQaFaultPath(canon)) continue;
        seen.add(key);
        const bin = findVst3BinaryInside(canon);
        let st;
        try {
          st = bin ? fs.statSync(bin) : fs.statSync(canon);
        } catch (e) {
          if (Array.isArray(errorsOut)) {
            errorsOut.push({ dir: full, error: e instanceof Error ? e.message : String(e) });
          }
          continue;
        }
        candidates.push({
          path: canon,
          discoveredPath: path.resolve(full),
          binaryPath: bin,
          format: 'VST3',
          arch: bin ? inspectBinaryArch(bin) : 'unknown',
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
        });
        continue;
      }
      if (includeDllDiagnostic && low.endsWith('.clap')) {
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.isFile() || st.isDirectory()) {
          const canon = realPathSafe(full);
          const key = process.platform === 'win32' ? canon.toLowerCase() : canon;
          if (seen.has(key)) continue;
          seen.add(key);
          candidates.push({
            path: canon,
            discoveredPath: path.resolve(full),
            binaryPath: canon,
            format: 'CLAP',
            arch: st.isFile() ? inspectBinaryArch(canon) : 'unknown',
            size: st.size,
            mtimeMs: Math.round(st.mtimeMs),
          });
        }
        continue;
      }
      if (includeDllDiagnostic && low.endsWith('.dll')) {
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.isFile()) {
          const canon = realPathSafe(full);
          const key = process.platform === 'win32' ? canon.toLowerCase() : canon;
          if (seen.has(key)) continue;
          seen.add(key);
          candidates.push({
            path: canon,
            discoveredPath: path.resolve(full),
            binaryPath: canon,
            format: 'VST2_OR_DLL',
            arch: inspectBinaryArch(canon),
            size: st.size,
            mtimeMs: Math.round(st.mtimeMs),
          });
        }
        continue;
      }
      if (!low.startsWith('.')) {
        let isDir = ent.isDirectory();
        if (!isDir && ent.isSymbolicLink()) {
          try { isDir = fs.statSync(full).isDirectory(); } catch { isDir = false; }
        }
        if (isDir) {
          walk(full, depth + 1);
        }
      }
    }
  }

  for (const r of roots) walk(r, 0);
  return candidates;
}

export function createVstCatalogManager(storageDir) {
  const dir = storageDir || path.join(os.tmpdir(), 'jmc-vst-catalog');
  fs.mkdirSync(dir, { recursive: true });
  const catalogFile = path.join(dir, 'vst-catalog.json');

  let state = {
    version: 1,
    customRoots: [],
    disabledRoots: [],
    favorites: [],
    modules: {}, // canonicalPath -> { path, format, arch, size, mtimeMs, status, reason, scannedAt, classes: [...] }
  };

  function loadPersisted() {
    try {
      if (fs.existsSync(catalogFile)) {
        const parsed = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          state = {
            version: 1,
            customRoots: Array.isArray(parsed.customRoots) ? parsed.customRoots.filter((r) => typeof r === 'string') : [],
            disabledRoots: Array.isArray(parsed.disabledRoots) ? parsed.disabledRoots.filter((r) => typeof r === 'string') : [],
            favorites: Array.isArray(parsed.favorites) ? parsed.favorites.filter((f) => typeof f === 'string') : [],
            modules: parsed.modules && typeof parsed.modules === 'object' ? parsed.modules : {},
          };
        }
      }
    } catch { /* start fresh if corrupted */ }
  }

  function savePersisted() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${catalogFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, catalogFile);
    } catch { /* non-fatal */ }
  }

  loadPersisted();

  let scanJob = {
    running: false,
    cancelled: false,
    total: 0,
    inspected: 0,
    usable: 0,
    rejected: 0,
    unsupported: 0,
    skippedCached: 0,
    currentModule: '',
    startedAt: 0,
    finishedAt: 0,
  };

  const norm = (s) => (process.platform === 'win32' ? String(s).toLowerCase() : String(s));

  function allRoots({ includeDisabled = false } = {}) {
    const set = new Set([...defaultScanRoots(), ...state.customRoots]);
    const disabled = new Set(state.disabledRoots.map(root => norm(realPathSafe(root))));
    return [...set].filter(root => fs.existsSync(root) && (includeDisabled || !disabled.has(norm(realPathSafe(root)))));
  }

  function addCustomRoot(folder) {
    const valid = validateVstFolder(folder);
    const canon = realPathSafe(valid);
    if (!state.customRoots.includes(canon)) {
      state.customRoots.push(canon);
      savePersisted();
    }
    return canon;
  }

  function removeCustomRoot(folder) {
    const canon = realPathSafe(folder);
    state.customRoots = state.customRoots.filter((r) => realPathSafe(r) !== canon);
    state.disabledRoots = state.disabledRoots.filter(root => norm(realPathSafe(root)) !== norm(canon));
    savePersisted();
    return state.customRoots;
  }

  function setCustomRootEnabled(folder, enabled) {
    const canon = norm(realPathSafe(folder));
    const root = state.customRoots.find(candidate => norm(realPathSafe(candidate)) === canon);
    if (!root) throw Error('La carpeta no está entre las rutas personalizadas.');
    state.disabledRoots = state.disabledRoots.filter(candidate => norm(realPathSafe(candidate)) !== canon);
    if (!enabled) state.disabledRoots.push(root);
    savePersisted();
    return buildCatalogView();
  }

  function toggleFavorite(uid) {
    const s = String(uid || '').trim();
    if (!s) return state.favorites;
    if (state.favorites.includes(s)) {
      state.favorites = state.favorites.filter((x) => x !== s);
    } else {
      state.favorites.push(s);
    }
    savePersisted();
    return state.favorites;
  }

  let lastScanErrors = [];

  async function probeSingleModule(cand, { timeoutMs = 25000 } = {}) {
    const now = Date.now();
    if (cand.format === 'CLAP') {
      return {
        ...cand,
        status: 'unsupported_format',
        reason: `Archivo .clap (${cand.arch}) — formato CLAP no soportado en esta versión (solo VST3 x64).`,
        scannedAt: now,
        classes: [],
      };
    }
    if (cand.format === 'VST2_OR_DLL') {
      return {
        ...cand,
        status: 'unsupported_format',
        reason: `Archivo .dll (${cand.arch}) — formato VST2/DLL no soportado en esta versión (solo VST3 x64).`,
        scannedAt: now,
        classes: [],
      };
    }
    if (cand.arch === 'x86') {
      return {
        ...cand,
        status: 'rejected_arch',
        reason: 'Módulo VST3 x86 (32-bit) incompatible con host VST3 x64.',
        scannedAt: now,
        classes: [],
      };
    }
    if (!cand.binaryPath) {
      return {
        ...cand,
        status: 'invalid_bundle',
        reason: 'Paquete .vst3 sin binario ejecutable para esta plataforma.',
        scannedAt: now,
        classes: [],
      };
    }

    // ATLAS 4.1 Phase 4: Use ONLY isolated jmc-vst3-scanner (Steinberg SDK 3.8.1 MIT).
    // Do NOT silently fall back to legacy jmc-vst3-host when jmc-vst3-scanner is present.
    const r = (await runIsolatedScanner(cand.path, { timeoutMs })) || {
      ok: false,
      error: 'scanner_unavailable',
      message: 'jmc-vst3-scanner no está disponible en native/bin.',
    };
    if (!r.ok) {
      const status =
        r.error === 'plugin_timeout'
          ? 'timeout'
          : r.error === 'plugin_crashed'
          ? 'crashed'
          : 'load_failed';
      return {
        ...cand,
        status,
        reason:
          status === 'timeout'
            ? `Tiempo agotado (${timeoutMs} ms) al inicializar el módulo.`
            : status === 'crashed'
            ? `El módulo falló/crasheó de forma aislada (${r.signal || r.exitCode || 'crash'}).`
            : r.message || r.error || 'No se pudo cargar el módulo VST3.',
        scannedAt: now,
        classes: [],
      };
    }

    const found = (r.plugins || []).find((p) => p.ok && Array.isArray(p.classes) && p.classes.length > 0);
    if (!found) {
      const errEntry = (r.plugins || []).find((p) => !p.ok);
      return {
        ...cand,
        status: 'rejected_no_classes',
        reason: errEntry?.error || 'El módulo no expone clases de audio VST3 válidas.',
        scannedAt: now,
        classes: [],
      };
    }

    return {
      ...cand,
      status: 'usable',
      reason: 'Verificado VST3 x64',
      scannedAt: now,
      classes: found.classes.map((c) => ({
        ...c,
        uid: `${c.cid || c.name}::${cand.arch}`,
      })),
    };
  }

  /**
   * Run isolated per-module scan with bounded concurrency and incremental cache.
   */
  async function scanAll({
    roots = allRoots(),
    forceFull = false,
    timeoutMs = 25000,
    concurrency = Math.max(1, Math.min(4, os.cpus().length >> 1 || 2)),
  } = {}) {
    lastScanErrors = [];
    const candidates = inventoryCandidates(roots, { includeDllDiagnostic: true, errorsOut: lastScanErrors });
    scanJob = {
      running: true,
      cancelled: false,
      total: candidates.length,
      inspected: 0,
      usable: 0,
      rejected: 0,
      unsupported: 0,
      skippedCached: 0,
      currentModule: '',
      startedAt: Date.now(),
      finishedAt: 0,
    };

    const queue = [...candidates];
    const results = [];

    const worker = async () => {
      while (queue.length > 0 && !scanJob.cancelled) {
        const cand = queue.shift();
        if (!cand) break;
        scanJob.currentModule = path.basename(cand.path);

        const cached = state.modules[cand.path];
        let entry;
        if (
          !forceFull &&
          cached &&
          cached.mtimeMs === cand.mtimeMs &&
          cached.size === cand.size &&
          cached.status !== 'timeout'
        ) {
          entry = cached;
          scanJob.skippedCached++;
        } else {
          entry = await probeSingleModule(cand, { timeoutMs });
          state.modules[cand.path] = entry;
        }

        results.push(entry);
        scanJob.inspected++;
        if (entry.status === 'usable') scanJob.usable++;
        else if (entry.status === 'unsupported_format') scanJob.unsupported++;
        else scanJob.rejected++;
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    scanJob.running = false;
    scanJob.finishedAt = Date.now();
    scanJob.currentModule = '';
    savePersisted();

    return buildCatalogView(roots);
  }

  async function retryModule(modulePath, { timeoutMs = 15000 } = {}) {
    const canon = realPathSafe(modulePath);
    const existing = state.modules[canon];
    if (!existing && !fs.existsSync(canon)) {
      throw new Error('Módulo no encontrado para reintentar.');
    }
    const bin = findVst3BinaryInside(canon);
    const st = bin ? fs.statSync(bin) : fs.statSync(canon);
    const cand = {
      path: canon,
      binaryPath: bin,
      format: canon.toLowerCase().endsWith('.vst3') ? 'VST3' : 'VST2_OR_DLL',
      arch: bin ? inspectBinaryArch(bin) : 'unknown',
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
    };
    const entry = await probeSingleModule(cand, { timeoutMs });
    state.modules[canon] = entry;
    savePersisted();
    return entry;
  }

  function buildCatalogView(roots = allRoots()) {
    const allowFault = process.env.JMC_ALLOW_FAULT_PLUGIN === '1';
    const realRoots = roots.map((r) => norm(realPathSafe(r)));
    const resolvedRoots = roots.map((r) => norm(path.resolve(r)));
    const entries = Object.values(state.modules).filter((m) => {
      if (!allowFault && isQaFaultPath(m.path)) return false;
      const rm = norm(realPathSafe(m.path));
      const dm = norm(path.resolve(m.discoveredPath || m.path));
      return (
        realRoots.some((rr) => rm === rr || rm.startsWith(rr + path.sep)) ||
        resolvedRoots.some((rr) => dm === rr || dm.startsWith(rr + path.sep))
      );
    });
    const usable = entries.filter((e) => e.status === 'usable');
    const rejected = entries.filter((e) => e.status !== 'usable' && e.status !== 'unsupported_format');
    const unsupported = entries.filter((e) => e.status === 'unsupported_format');
    const pluginsCompat = usable.map((u) => ({ path: u.path, ok: true, classes: u.classes }));
    const totalClasses = usable.reduce((acc, u) => acc + (u.classes?.length || 0), 0);

    return {
      ok: true,
      roots,
      customRoots: state.customRoots,
      disabledRoots: state.disabledRoots,
      favorites: state.favorites,
      plugins: pluginsCompat,
      catalog: entries,
      summary: {
        foundModules: entries.length,
        usableModules: usable.length,
        usableClasses: totalClasses,
        rejectedModules: rejected.length,
        unsupportedModules: unsupported.length,
        skippedCached: scanJob.skippedCached,
        cancelled: scanJob.cancelled,
      },
      scanJob: { ...scanJob },
    };
  }

  return {
    allRoots,
    addCustomRoot,
    removeCustomRoot,
    setCustomRootEnabled,
    toggleFavorite,
    scanAll,
    retryModule,
    cancelScan() {
      scanJob.cancelled = true;
      return { ok: true, cancelled: true };
    },
    getStatus() {
      return { ...scanJob };
    },
    getCatalog() {
      return buildCatalogView(allRoots());
    },
    getReport() {
      const view = buildCatalogView(allRoots());
      const sanitizeReason = (txt) => {
        let out = String(txt || '');
        for (const r of view.roots) {
          if (r) out = out.split(r).join('<vst-root>');
        }
        return out.replace(/[A-Za-z]:\\[^\s'":]+/g, '<path>').replace(/\/(?:tmp|home|Users|var)\/[^\s'":]+/g, '<path>');
      };
      const formatBreakdown = { VST3: 0, VST2_OR_DLL: 0, CLAP: 0 };
      for (const m of view.catalog) {
        if (m.format === 'VST3') formatBreakdown.VST3++;
        else if (m.format === 'CLAP') formatBreakdown.CLAP++;
        else formatBreakdown.VST2_OR_DLL++;
      }
      return {
        generatedAt: new Date().toISOString(),
        platform: process.platform,
        arch: process.arch,
        scanner: 'jmc-vst3-scanner',
        summary: view.summary,
        formatBreakdown,
        rootsCount: view.roots.length,
        scanErrors: lastScanErrors,
        modules: view.catalog.map((m) => ({
          name: path.basename(m.path),
          format: m.format,
          arch: m.arch,
          status: m.status,
          reason: sanitizeReason(m.reason),
          classCount: m.classes?.length || 0,
          classes: (m.classes || []).map((c) => ({
            name: c.name,
            vendor: c.vendor,
            instrument: Boolean(c.instrument),
            uid: c.uid,
          })),
        })),
      };
    },
    getReportCsv() {
      const rep = this.getReport();
      const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const header = ['name', 'format', 'arch', 'status', 'classCount', 'classes', 'reason'].join(',');
      const lines = [header];
      for (const m of rep.modules) {
        const clsNames = (m.classes || []).map((c) => `${c.name}${c.instrument ? ' [VSTi]' : ' [FX]'}`).join('; ');
        lines.push([
          esc(m.name),
          esc(m.format),
          esc(m.arch),
          esc(m.status),
          m.classCount,
          esc(clsNames),
          esc(m.reason),
        ].join(','));
      }
      return lines.join('\n') + '\n';
    },
  };
}
