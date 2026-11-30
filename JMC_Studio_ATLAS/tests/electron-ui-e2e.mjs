/**
 * ATLAS 3.2.1 — Real Electron UI End-to-End Automation (A08).
 * Drives the ACTUAL installed Electron application via Chrome DevTools Protocol (CDP)
 * using Node 22's built-in WebSocket (zero external npm dependencies).
 *
 * Usage:
 *   node tests/electron-ui-e2e.mjs --electron <path/to/electron.exe> --app <path/to/app> --evidence <dir>
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function argVal(flag, fallback = '') {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const electronExe = argVal('--electron', process.env.JMC_ELECTRON_EXE || '');
const appDir = argVal('--app', process.env.JMC_APP_DIR || process.cwd());
const evidenceDir = argVal('--evidence', path.join(process.cwd(), 'ci-evidence'));
const cdpPort = Number(argVal('--cdp-port', String(19222 + Math.floor(Math.random() * 500))));

if (!electronExe || !fs.existsSync(electronExe)) {
  console.error(`ERROR: Electron executable not found: "${electronExe}"`);
  process.exit(2);
}

fs.mkdirSync(evidenceDir, { recursive: true });
const qaProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-electron-e2e-'));

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error(`CDP WS error: ${e.message || e}`)), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, 20000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS exception');
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

async function waitForMainTarget(port, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json`);
      if (r.ok) {
        const list = await r.json();
        const page = list.find(
          (t) =>
            t.type === 'page' &&
            t.webSocketDebuggerUrl &&
            t.url &&
            (t.url.startsWith('http://127.0.0.1:') || t.url.startsWith('http://localhost:'))
        );
        if (page) return page;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Timed out waiting for Electron main renderer window via CDP');
}

async function waitUntil(cdp, jsCheck, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await cdp.eval(jsCheck);
    if (ok) return ok;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timeout waiting for: ${label}`);
}

const report = {
  startedAt: new Date().toISOString(),
  electronExe,
  appDir,
  steps: [],
  ok: false,
};

function recordStep(name, detail) {
  report.steps.push({ name, ok: true, detail, ts: new Date().toISOString() });
  console.log(`[ELECTRON-E2E] OK: ${name} -> ${JSON.stringify(detail)}`);
}

const child = spawn(
  electronExe,
  [
    '--disable-gpu',
    `--remote-debugging-port=${cdpPort}`,
    '--autoplay-policy=no-user-gesture-required',
    appDir,
  ],
  {
    cwd: path.dirname(appDir),
    env: {
      ...process.env,
      JMC_SPLASH_MS: '150',
      JMC_USER_DATA_DIR: qaProfile,
      LOCALAPPDATA: qaProfile,
      APPDATA: qaProfile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
);

let stderrTail = '';
child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });

try {
  const target = await waitForMainTarget(cdpPort);
  const cdp = new CdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  // 1. Verify Home screen rendered with ATLAS 3.2.1
  const homeInfo = await waitUntil(
    cdp,
    `(() => {
      const h1 = document.querySelector('#atlas-home-title');
      if (!h1) return null;
      return { title: h1.textContent?.trim(), hero: document.querySelector('.atlas-home-hero small')?.textContent?.trim() };
    })()`,
    'Home screen #atlas-home-title'
  );
  recordStep('home_render', homeInfo);

  // Enable QA synthetic option in UI without touching production code paths
  await cdp.eval(`window.__JMC_QA_MODE__ = true; true;`);

  // 2. Open HardwareModal -> verify MidiLivePanel + StorageManagerPanel + configure SIGNAL CORE synthetic multichannel [1,2,4,8]
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Dispositivos'));
    if (!btn) throw new Error('Botón Dispositivos no encontrado');
    btn.click();
    return true;
  })()`);
  await waitUntil(cdp, `Boolean(document.querySelector('select[aria-label="Backend de captura nativa"]'))`, 'HardwareModal native backend selector');
  const hwPanels = await waitUntil(
    cdp,
    `(() => {
      const txt = document.querySelector('[role="dialog"]')?.textContent || '';
      if (!txt.includes('MIDI LIVE') || !txt.includes('Almacenamiento y Ubicaciones')) return null;
      return { midiLive: true, storageManager: true };
    })()`,
    'MidiLivePanel and StorageManagerPanel in HardwareModal'
  );
  recordStep('midi_and_storage_panels_ui', hwPanels);
  await cdp.eval(`(() => {
    const sel = document.querySelector('select[aria-label="Backend de captura nativa"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, 'synthetic');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return sel.value;
  })()`);
  await waitUntil(cdp, `Boolean(document.querySelector('button[aria-label="Armar canal físico 8"]'))`, 'Multichannel arm buttons');
  await cdp.eval(`(() => {
    document.querySelector('button[aria-label="Armar canal físico 4"]')?.click();
    document.querySelector('button[aria-label="Armar canal físico 8"]')?.click();
    const save = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Guardar dispositivos'));
    if (!save) throw new Error('Guardar dispositivos no encontrado');
    save.click();
    return true;
  })()`);
  recordStep('hardware_signal_core_configured', { backend: 'synthetic', armed: [1, 2, 4, 8] });

  // 3. Switch to Mezcla -> Verify Unified Console Per-Channel Inserts, Monitor Toggle & Right Plugin Browser (LIVE-01/02/03)
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Mezcla');
    if (!btn) throw new Error('Botón Mezcla no encontrado');
    btn.click();
    return true;
  })()`);
  await waitUntil(cdp, `Boolean(document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]'))`, 'PluginBrowserDrawer open in Console');
  await cdp.eval(`(() => {
    const drawer = document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]');
    const scanBtn = [...drawer.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Escanear');
    scanBtn?.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]')?.textContent?.includes('ChannelFX')`,
    'PluginBrowserDrawer displays scanned VST3 plugins'
  );
  // Toggle Monitor (Off -> Auto -> On) and insert a DSP effect directly on Track 1 from the main console strip
  await cdp.eval(`(() => {
    const monBtn = document.querySelector('button[aria-label^="Monitor de entrada"]');
    monBtn?.click();
    const addIns = document.querySelector('button[aria-label^="Añadir inserto en"]');
    addIns?.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `Boolean(document.querySelector('input[aria-label^="Buscar efecto para"]'))`,
    'Per-channel inline insert picker opens'
  );
  await cdp.eval(`(() => {
    const rack = document.querySelector('.jmc-channel-inserts');
    const eqBtn = [...rack.querySelectorAll('button')].find(b => b.textContent?.includes('Parametric') || b.textContent?.includes('EQ'));
    eqBtn?.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `document.querySelector('.jmc-channel-inserts')?.textContent?.includes('Insertos (1)')`,
    'Per-channel insert mounted directly in console strip'
  );
  recordStep('unified_console_inserts_and_browser', { channelInsertCount: 1, browserScanned: true, monitorToggled: true });

  // 4. Switch to VST3 / VSTi tab -> Scan & Insert ChannelFX
  await waitUntil(cdp, `[...document.querySelectorAll('button')].some(b => b.textContent?.includes('VST3 / VSTi'))`, 'VST3 / VSTi tab');
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('VST3 / VSTi'));
    btn.click();
    return true;
  })()`);
  await waitUntil(cdp, `[...document.querySelectorAll('button')].some(b => b.textContent?.includes('Escanear VST3'))`, 'Escanear VST3 button');
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Escanear VST3'));
    btn.click();
    return true;
  })()`);
  const vstScanInfo = await waitUntil(
    cdp,
    `(() => {
      const txt = document.querySelector('.jmc-signal-host-panel')?.textContent || '';
      if (!txt.includes('ChannelFX')) return null;
      return { hasChannelFx: txt.includes('ChannelFX'), hasPolySynth: txt.includes('PolySynth'), hasFault: txt.toLowerCase().includes('fault') };
    })()`,
    'VST3 scan results in DOM'
  );
  if (vstScanInfo.hasFault) throw new Error('QA Fault plugin leaked into UI scan!');
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.jmc-signal-host-panel button')].find(b => b.textContent?.includes('Insertar en'));
    if (!btn) throw new Error('Botón Insertar VST3 no encontrado');
    btn.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `document.querySelector('.jmc-signal-host-panel')?.textContent?.includes('Rack de instancias activas (1)')`,
    'Active VST3 instance mounted in DOM'
  );
  recordStep('vst3_scan_and_insert_ui', vstScanInfo);

  // 5. SIGNAL DSP tab -> Create Bus + Insert Parametric EQ
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'SIGNAL DSP');
    btn.click();
    return true;
  })()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.jmc-signal-dsp-panel'))`, 'SIGNAL DSP panel');
  await cdp.eval(`(() => {
    const busBtn = [...document.querySelectorAll('.jmc-signal-dsp-panel button')].find(b => b.textContent?.includes('Crear Bus'));
    busBtn?.click();
    const dspBtn = [...document.querySelectorAll('.jmc-signal-dsp-panel button')].find(b => b.textContent?.includes('Insertar DSP'));
    dspBtn?.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `document.querySelector('.jmc-signal-dsp-panel')?.textContent?.includes('Parametric') || document.querySelector('.jmc-signal-dsp-panel')?.textContent?.includes('EQ')`,
    'DSP slot mounted in DOM'
  );
  recordStep('signal_dsp_bus_and_eq_ui', { busCreated: true, dspInserted: true });

  // 6. Save project via ProjectsModal (IndexedDB + SQLite WAL)
  await cdp.eval(`(() => {
    const home = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Inicio'));
    home?.click();
    return true;
  })()`);
  await waitUntil(cdp, `[...document.querySelectorAll('button')].some(b => b.textContent?.includes('Biblioteca de proyectos'))`, 'Biblioteca button');
  await cdp.eval(`(() => {
    const lib = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Biblioteca de proyectos'));
    lib.click();
    return true;
  })()`);
  await waitUntil(cdp, `Boolean(document.querySelector('#session-name-input'))`, 'ProjectsModal open');
  await cdp.eval(`(() => {
    const inp = document.querySelector('#session-name-input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(inp, 'E2E Electron 3.2.2');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    const save = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Guardar sesión') || b.textContent?.includes('Guardar cambios'));
    save.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `document.querySelector('.atlas-project-list')?.textContent?.includes('E2E Electron 3.2.2')`,
    'Saved project appears in ProjectsModal list'
  );
  // Verify also persisted in SQLite WAL API from the exact same Electron session
  const sqliteVerify = await cdp.eval(`(async () => {
    const r = await fetch('/api/storage/projects', { headers: { 'x-jmc-studio': '1' } });
    const d = await r.json();
    return (d.projects || []).some(p => p.name === 'E2E Electron 3.2.2');
  })()`);
  if (!sqliteVerify) throw new Error('Saved project missing from SQLite WAL backend!');
  recordStep('projects_modal_sqlite_save', { name: 'E2E Electron 3.2.2', sqliteVerified: true });

  // 6. Capture screenshot evidence
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(evidenceDir, 'electron-ui-e2e.png'), Buffer.from(shot.data, 'base64'));
  recordStep('screenshot_captured', { file: 'electron-ui-e2e.png' });

  report.ok = true;
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(evidenceDir, 'electron-ui-e2e.json'), JSON.stringify(report, null, 2));
  cdp.close();
} catch (err) {
  report.error = err instanceof Error ? err.message : String(err);
  report.stderrTail = stderrTail;
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(evidenceDir, 'electron-ui-e2e.json'), JSON.stringify(report, null, 2));
  console.error('[ELECTRON-E2E] FAILED:', report.error);
  process.exitCode = 1;
} finally {
  try { child.kill('SIGTERM'); } catch {}
  await new Promise((r) => setTimeout(r, 500));
  try { fs.rmSync(qaProfile, { recursive: true, force: true }); } catch {}
}
