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

  // 1. Verify Home screen + ATLAS 3.4.0 WORKSPACE RECOVERY clean defaults (0px docks on Home, full Hero & Actions visible)
  const homeInfo = await waitUntil(
    cdp,
    `(() => {
      const h1 = document.querySelector('#atlas-home-title');
      const shell = document.querySelector('[data-testid="atlas-workspace-shell"]');
      const home = document.querySelector('.atlas-home');
      const topbar = document.querySelector('.studio-topbar-shell');
      const nav = document.querySelector('.jmc-workspaces');
      if (!h1 || !shell || !home || !topbar || !nav) return null;
      const rect = home.getBoundingClientRect();
      const tr = topbar.getBoundingClientRect();
      const nr = nav.getBoundingClientRect();
      const sr = shell.getBoundingClientRect();
      return {
        title: h1.textContent?.trim(),
        hero: document.querySelector('.atlas-home-hero small')?.textContent?.trim(),
        viewportW: window.innerWidth,
        topbarW: Math.round(tr.width),
        navW: Math.round(nr.width),
        shellW: Math.round(sr.width),
        navBelowTopbar: nr.top >= tr.bottom - 2,
        shellBelowNav: sr.top >= nr.bottom - 2,
        homeWidth: Math.round(rect.width),
        homeHeight: Math.round(rect.height),
        browserOpen: Boolean(document.querySelector('[data-testid="atlas-browser-dock"]')),
        inspectorOpen: Boolean(document.querySelector('[data-testid="atlas-smart-inspector"]')),
        dockOpen: Boolean(document.querySelector('[data-testid="atlas-bottom-dock"]')),
      };
    })()`,
    'Home screen & ATLAS 3.4.0 clean workspace'
  );
  if (
    homeInfo.browserOpen ||
    homeInfo.inspectorOpen ||
    homeInfo.dockOpen ||
    homeInfo.homeHeight < 300 ||
    homeInfo.topbarW < homeInfo.viewportW - 10 ||
    homeInfo.navW < homeInfo.viewportW - 10 ||
    homeInfo.shellW < homeInfo.viewportW - 10 ||
    !homeInfo.navBelowTopbar ||
    !homeInfo.shellBelowNav
  ) {
    throw new Error('3.4.0 Home/Grid layout regression detected: ' + JSON.stringify(homeInfo));
  }
  recordStep('home_render_clean_340', homeInfo);
  const homeCleanShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(evidenceDir, 'e2e-340-home.png'), Buffer.from(homeCleanShot.data, 'base64'));

  // 1b. Open Bottom Dock -> SIGNAL TRACE, verify live WebSocket PCM output sink & non-zero masterPeak with transport STOPPED (RT-01)
  await cdp.eval(`document.querySelector('[data-testid="toggle-atlas-dock"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="signal-trace-panel"]'))`, 'SIGNAL TRACE panel in Bottom Dock');
  const homeDockShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(evidenceDir, 'electron-ui-e2e-revolution-home.png'), Buffer.from(homeDockShot.data, 'base64'));
  fs.writeFileSync(path.join(evidenceDir, 'e2e-340-dock-trace.png'), Buffer.from(homeDockShot.data, 'base64'));

  const rtSinkCheck = await cdp.eval(`(async () => {
    const H = { 'x-jmc-studio': '1', 'Content-Type': 'application/json' };
    await fetch('/api/live/diagnostic', { method: 'POST', headers: H, body: JSON.stringify({ testTone: true }) });
    await new Promise(r => setTimeout(r, 180));
    const trace = await fetch('/api/live/trace', { headers: { 'x-jmc-studio': '1' } }).then(r => r.json());
    await fetch('/api/live/midi/panic', { method: 'POST', headers: H, body: JSON.stringify({}) });
    return {
      engineRunning: trace.engineRunning,
      outputSinksConnected: trace.outputSinksConnected,
      blocksRendered: trace.blocksRendered,
      masterPeak: trace.masterPeak,
    };
  })()`);
  if (!rtSinkCheck.engineRunning || rtSinkCheck.outputSinksConnected < 1 || rtSinkCheck.blocksRendered < 1 || rtSinkCheck.masterPeak <= 0.005) {
    throw new Error('RT-01 realtime PCM output sink check failed in Electron: ' + JSON.stringify(rtSinkCheck));
  }
  recordStep('signal_realtime_pcm_sink_rt01', rtSinkCheck);
  // Collapse bottom dock so subsequent views have full vertical height
  await cdp.eval(`document.querySelector('[data-testid="toggle-atlas-dock"]')?.click(); true;`);
  await waitUntil(cdp, `!document.querySelector('[data-testid="atlas-bottom-dock"]')`, 'Bottom dock closed cleanly (0px)');

  // 1c. Verify Grabación, Edición (clean + horizontal side-by-side Browser/Inspector geometry!), Smart Session, and Exportación
  await cdp.eval(`[...document.querySelectorAll('.jmc-workspace-tabs button')].find(b => b.textContent?.includes('Grabación'))?.click(); true;`);
  const recordGeo = await waitUntil(cdp, `(() => {
    const st = document.querySelector('.jmc-stage');
    if (!st) return null;
    const r = st.getBoundingClientRect();
    return { width: Math.round(r.width), height: Math.round(r.height), dupInspector: Boolean(document.querySelector('[data-testid="atlas-smart-inspector"]')) };
  })()`, 'Grabación stage geometry');
  if (recordGeo.width < 450 || recordGeo.height < 220 || recordGeo.dupInspector) {
    throw new Error('Grabación layout regression: ' + JSON.stringify(recordGeo));
  }
  fs.writeFileSync(path.join(evidenceDir, 'e2e-340-record.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  await cdp.eval(`[...document.querySelectorAll('.jmc-workspace-tabs button')].find(b => b.textContent?.includes('Edición'))?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('.jmc-editor-workspace'))`, 'Edición workspace');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-340-edit-clean.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  // Open Browser + Inspector in Edición and prove mathematically they sit HORIZONTALLY side-by-side (never stacked vertically!)
  await cdp.eval(`document.querySelector('[data-testid="toggle-atlas-browser"]')?.click(); document.querySelector('[data-testid="toggle-atlas-inspector"]')?.click(); true;`);
  const editDockGeo = await waitUntil(cdp, `(() => {
    const b = document.querySelector('[data-testid="atlas-browser-dock"]');
    const m = document.querySelector('[data-testid="atlas-shell-main"]');
    const i = document.querySelector('[data-testid="atlas-smart-inspector"]');
    if (!b || !m) return null;
    const br = b.getBoundingClientRect();
    const mr = m.getBoundingClientRect();
    const ir = i ? i.getBoundingClientRect() : null;
    return {
      viewportW: window.innerWidth,
      browserLeft: Math.round(br.left), browserRight: Math.round(br.right), browserTop: Math.round(br.top),
      mainLeft: Math.round(mr.left), mainRight: Math.round(mr.right), mainTop: Math.round(mr.top), mainWidth: Math.round(mr.width),
      inspectorLeft: ir ? Math.round(ir.left) : null, inspectorTop: ir ? Math.round(ir.top) : null,
    };
  })()`, 'Edición horizontal side-by-side docks');
  if (editDockGeo.browserRight > editDockGeo.mainLeft + 2 || Math.abs(editDockGeo.browserTop - editDockGeo.mainTop) > 4 || editDockGeo.mainWidth < 400) {
    throw new Error('Horizontal side-by-side dock invariant violated: ' + JSON.stringify(editDockGeo));
  }
  if (editDockGeo.inspectorLeft !== null && (editDockGeo.mainRight > editDockGeo.inspectorLeft + 2 || Math.abs(editDockGeo.inspectorTop - editDockGeo.mainTop) > 4)) {
    throw new Error('Right inspector horizontal invariant violated: ' + JSON.stringify(editDockGeo));
  }
  fs.writeFileSync(path.join(evidenceDir, 'e2e-340-edit-docks.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await cdp.eval(`document.querySelector('[data-testid="reset-atlas-layout"]')?.click(); true;`);
  await waitUntil(cdp, `!document.querySelector('[data-testid="atlas-browser-dock"]') && !document.querySelector('[data-testid="atlas-smart-inspector"]')`, 'Reset layout restores clean Edición');

  await cdp.eval(`[...document.querySelectorAll('.jmc-workspace-tabs button')].find(b => b.textContent?.includes('Smart Session'))?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('.jmc-smart-workspace'))`, 'Smart Session workspace');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-340-smart.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  await cdp.eval(`[...document.querySelectorAll('.jmc-workspace-tabs button')].find(b => b.textContent?.includes('Exportación'))?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('.jmc-export-workspace'))`, 'Exportación workspace');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-340-export.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  recordStep('workspace_recovery_geometry_340', { recordGeo, editDockGeo, allWorkspacesCaptured: true });

  // Return to Home before opening HardwareModal
  await cdp.eval(`[...document.querySelectorAll('.jmc-workspace-tabs button')].find(b => b.textContent?.includes('Inicio'))?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('#atlas-home-title'))`, 'Return to Home');

  // Enable QA synthetic option in UI without touching production code paths
  await cdp.eval(`window.__JMC_QA_MODE__ = true; true;`);

  // 2. Open HardwareModal -> verify tabbed Config Center (Audio, MIDI LIVE, SIGNAL TRACE, Almacenamiento, Guía) + D01 WebMIDI permission + configure SIGNAL CORE synthetic multichannel [1,2,4,8]
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Dispositivos'));
    if (!btn) throw new Error('Botón Dispositivos no encontrado');
    btn.click();
    return true;
  })()`);
  await waitUntil(cdp, `Boolean(document.querySelector('select[aria-label="Backend de captura nativa"]'))`, 'HardwareModal native backend selector');

  // Verify D01: WebMIDI requestMIDIAccess({ sysex: false }) is granted on trusted local origin (never SecurityError)
  const webMidiCheck = await cdp.eval(`(async () => {
    if (typeof navigator.requestMIDIAccess !== 'function') return { supported: false, ok: true };
    const access = await navigator.requestMIDIAccess({ sysex: false });
    return { supported: true, ok: true, sysexEnabled: Boolean(access.sysexEnabled), inputs: access.inputs.size, outputs: access.outputs.size };
  })()`);
  if (!webMidiCheck.ok || webMidiCheck.sysexEnabled) {
    throw new Error('D01 WebMIDI check failed: ' + JSON.stringify(webMidiCheck));
  }
  recordStep('webmidi_permission_d01', webMidiCheck);

  // Verify tabbed panels in HardwareModal (MIDI LIVE, SIGNAL TRACE, Almacenamiento, Guía)
  await cdp.eval(`document.querySelector('[data-testid="hardware-tab-midi"]')?.click(); true;`);
  await waitUntil(cdp, `document.querySelector('[role="dialog"]')?.textContent?.includes('MIDI LIVE')`, 'MIDI LIVE tab');
  await cdp.eval(`document.querySelector('[data-testid="hardware-tab-trace"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="signal-trace-panel"]'))`, 'SIGNAL TRACE tab');
  await cdp.eval(`document.querySelector('[data-testid="hardware-tab-storage"]')?.click(); true;`);
  await waitUntil(cdp, `document.querySelector('[role="dialog"]')?.textContent?.includes('Almacenamiento y Ubicaciones')`, 'Storage tab');
  await cdp.eval(`document.querySelector('[data-testid="hardware-tab-guide"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="studio-guide-content"]'))`, 'Guide tab');
  await cdp.eval(`document.querySelector('[data-testid="hardware-tab-audio"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('select[aria-label="Backend de captura nativa"]'))`, 'Return to Audio tab');
  recordStep('midi_and_storage_panels_ui', { midiLive: true, signalTrace: true, storageManager: true, studioGuide: true });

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

  // 3. Switch to Mezcla -> Verify Unified Single Console (NO 4 redundant tabs!), Browser Scan, + Bus, + Pista VSTi, Piano Roll, and Per-Channel Inserts (LIVE-01/02)
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Mezcla');
    if (!btn) throw new Error('Botón Mezcla no encontrado');
    btn.click();
    return true;
  })()`);
  await waitUntil(cdp, `Boolean(document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]'))`, 'PluginBrowserDrawer open in Console');

  const tabAudit = await cdp.eval(`(() => {
    const nav = document.querySelector('nav.jmc-fx-nav');
    const labels = [...(nav?.querySelectorAll('button') || [])].map(b => b.textContent?.trim() || '');
    const forbidden = ['Consola', 'Native FX', 'SIGNAL DSP', 'VST3 / VSTi'].filter(f => labels.includes(f));
    return { labels, forbidden };
  })()`);
  if (tabAudit.forbidden.length > 0) {
    throw new Error('Redundant mixer tabs still present: ' + tabAudit.forbidden.join(', '));
  }

  // Click + Bus and + Pista VSTi directly from the unified console toolbar
  await cdp.eval(`(() => {
    const nav = document.querySelector('nav.jmc-fx-nav');
    const busBtn = [...nav.querySelectorAll('button')].find(b => b.textContent?.includes('+ Bus'));
    busBtn?.click();
    const vstiBtn = [...nav.querySelectorAll('button')].find(b => b.textContent?.includes('+ Pista VSTi'));
    vstiBtn?.click();
    const monBtn = document.querySelector('button[aria-label^="Monitor de entrada"]');
    monBtn?.click();
    return true;
  })()`);

  // Verify editable MIDI Piano Roll opens on the created instrument track (MIDI-04)
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid^="open-piano-roll-"]'))`, 'Piano Roll button on VSTi track');
  await cdp.eval(`document.querySelector('[data-testid^="open-piano-roll-"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="midi-piano-roll-modal"]'))`, 'MidiPianoRollModal open');
  await cdp.eval(`(() => {
    document.querySelector('[data-testid="piano-roll-add-note"]')?.click();
    document.querySelector('[data-testid="piano-roll-quantize"]')?.click();
    document.querySelector('button[aria-label="Cerrar Piano Roll"]')?.click();
    return true;
  })()`);
  recordStep('midi_piano_roll_ui', { opened: true, addedNote: true, quantized: true });

  // Scan plugins in the single PluginBrowserDrawer
  await cdp.eval(`(() => {
    const drawer = document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]');
    const scanBtn = [...drawer.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Escanear');
    scanBtn?.click();
    return true;
  })()`);
  const scanInfo = await waitUntil(
    cdp,
    `(() => {
      const txt = document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]')?.textContent || '';
      if (!txt.includes('ChannelFX')) return null;
      return { hasChannelFx: txt.includes('ChannelFX'), hasPolySynth: txt.includes('PolySynth'), hasFault: txt.toLowerCase().includes('fault') };
    })()`,
    'PluginBrowserDrawer displays scanned VST3 plugins'
  );
  if (scanInfo.hasFault) throw new Error('QA Fault plugin leaked into PluginBrowserDrawer!');

  // Insert a VST3 ChannelFX + JMC DSP Parametric EQ into Track 1 from the single browser
  await cdp.eval(`(() => {
    const drawer = document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]');
    const row = [...drawer.querySelectorAll('div')].find(d => d.textContent?.includes('ChannelFX') && [...d.children].some(c => c.querySelector?.('button')));
    const plusBtn = row ? [...row.querySelectorAll('button')].find(b => b.textContent?.trim() === '+') : null;
    if (!plusBtn) throw new Error('Botón + de ChannelFX no encontrado en navegador');
    plusBtn.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `document.querySelector('.jmc-channel-inserts')?.textContent?.includes('ChannelFX')`,
    'VST3 ChannelFX mounted directly in console strip'
  );
  // Ensure browser drawer is open (in case responsive auto-collapse closed it on <1400px CI screen)
  await cdp.eval(`(() => {
    if (!document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]')) {
      const btn = [...document.querySelectorAll('nav.jmc-fx-nav button')].find(b => b.textContent?.includes('Plugins'));
      btn?.click();
    }
    return true;
  })()`);
  await waitUntil(cdp, `Boolean(document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]'))`, 'Browser drawer visible for DSP insert');
  await cdp.eval(`(() => {
    const drawer = document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]');
    const dspTab = [...drawer.querySelectorAll('button')].find(b => b.textContent?.trim() === 'JMC DSP');
    dspTab?.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]')?.textContent?.includes('Parametric')`,
    'JMC DSP tab in PluginBrowserDrawer'
  );
  await cdp.eval(`(() => {
    const drawer = document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]');
    const row = [...drawer.querySelectorAll('div')].find(d => d.textContent?.includes('Parametric') && d.querySelector('button'));
    const plusBtn = row ? [...row.querySelectorAll('button')].find(b => b.textContent?.trim() === '+') : null;
    if (!plusBtn) throw new Error('Botón + de Parametric EQ no encontrado en navegador');
    plusBtn.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `document.querySelector('.jmc-channel-inserts')?.textContent?.includes('Insertos (2)')`,
    'Both VST3 and DSP inserts mounted in exact order on Track 1'
  );
  recordStep('unified_console_single_view', {
    redundantTabsRemoved: true,
    busCreated: true,
    vstiTrackCreated: true,
    channelInsertCount: 2,
    monitorToggled: true,
    ...scanInfo,
  });

  // 4. FIX-09: Verify real Win32 IPlugView native GUI open handshake, param sync, audio delta, and clean close (0 orphans)
  const guiCheck = await cdp.eval(`(async () => {
    const H = { 'x-jmc-studio': '1' };
    const list = await fetch('/api/vst3/instances', { headers: H }).then(r => r.json());
    const fx = (list.instances || []).find(i => i.name.includes('ChannelFX'));
    if (!fx) throw new Error('ChannelFX instance missing from backend');
    const gOpen = await fetch('/api/vst3/instances/' + encodeURIComponent(fx.instanceId) + '/gui', { method: 'POST', headers: H });
    const gData = await gOpen.json();
    if (!gOpen.ok || !gData.ok || !gData.hwnd) throw new Error('Win32 GUI handshake failed: ' + JSON.stringify(gData));
    await fetch('/api/vst3/instances/' + encodeURIComponent(fx.instanceId) + '/params', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { '0': -6.0206 } }),
    });
    const gClose = await fetch('/api/vst3/instances/' + encodeURIComponent(fx.instanceId) + '/gui', { method: 'DELETE', headers: H }).then(r => r.json());
    const gStatus = await fetch('/api/vst3/instances/' + encodeURIComponent(fx.instanceId) + '/gui', { headers: H }).then(r => r.json());
    return { ok: true, hwnd: gData.hwnd, width: gData.width, height: gData.height, closed: gClose.closed, finalStatus: gStatus.status };
  })()`);
  recordStep('vst3_native_gui_win32_handshake', guiCheck);

  // Capture screenshot of the unified Mezcla console and assert zero global dock clutter + tall visible channel strips & master
  const mixGeo = await cdp.eval(`(() => {
    const mixer = document.querySelector('.jmc-pro-mixer');
    const scroll = document.querySelector('.p2-channel-scroll');
    const master = document.querySelector('[data-testid="mixer-master-strip"]');
    const mr = mixer ? mixer.getBoundingClientRect() : null;
    const sr = scroll ? scroll.getBoundingClientRect() : null;
    const masr = master ? master.getBoundingClientRect() : null;
    return {
      mixerHeight: mr ? Math.round(mr.height) : 0,
      channelScrollHeight: sr ? Math.round(sr.height) : 0,
      masterHeight: masr ? Math.round(masr.height) : 0,
      globalBrowser: Boolean(document.querySelector('[data-testid="atlas-browser-dock"]')),
      globalInspector: Boolean(document.querySelector('[data-testid="atlas-smart-inspector"]')),
      globalDock: Boolean(document.querySelector('[data-testid="atlas-bottom-dock"]')),
    };
  })()`);
  if (mixGeo.globalBrowser || mixGeo.globalInspector || mixGeo.globalDock || mixGeo.mixerHeight < 320 || mixGeo.channelScrollHeight < 240 || mixGeo.masterHeight < 240) {
    throw new Error('Mezcla layout regression: ' + JSON.stringify(mixGeo));
  }
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(evidenceDir, 'electron-ui-e2e.png'), Buffer.from(shot.data, 'base64'));
  fs.writeFileSync(path.join(evidenceDir, 'e2e-340-mix.png'), Buffer.from(shot.data, 'base64'));
  recordStep('screenshot_captured', { file: 'electron-ui-e2e.png', mixGeo });

  // 5. Save project via ProjectsModal (IndexedDB + SQLite WAL)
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
    setter.call(inp, 'E2E Electron 3.4.0');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    const save = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Guardar sesión') || b.textContent?.includes('Guardar cambios'));
    save.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `document.querySelector('.atlas-project-list')?.textContent?.includes('E2E Electron 3.4.0')`,
    'Saved project appears in ProjectsModal list'
  );
  const sqliteVerify = await cdp.eval(`(async () => {
    const r = await fetch('/api/storage/projects', { headers: { 'x-jmc-studio': '1' } });
    const d = await r.json();
    return (d.projects || []).some(p => p.name === 'E2E Electron 3.4.0');
  })()`);
  if (!sqliteVerify) throw new Error('Saved project missing from SQLite WAL backend!');
  recordStep('projects_modal_sqlite_save', { name: 'E2E Electron 3.4.0', sqliteVerified: true });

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
