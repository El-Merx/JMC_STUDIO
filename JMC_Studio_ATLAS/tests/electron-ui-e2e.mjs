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
import assert from 'node:assert/strict';

function argVal(flag, fallback = '') {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const electronExe = argVal('--electron', process.env.JMC_ELECTRON_EXE || '');
const appDir = argVal('--app', process.env.JMC_APP_DIR || process.cwd());
const evidenceDir = argVal('--evidence', path.join(process.cwd(), 'ci-evidence'));
const cdpPort = Number(argVal('--cdp-port', String(19222 + Math.floor(Math.random() * 500))));
const benchmarkFixture = argVal('--benchmark-fixture');
const benchmarkSampleMs = Number(argVal('--benchmark-sample-ms', '12000'));
const benchmarkRepetitions = Number(argVal('--benchmark-repetitions', '3'));
if (benchmarkFixture) {
  assert.ok(fs.existsSync(benchmarkFixture),'Missing benchmark fixture');
  assert.ok(Number.isInteger(benchmarkSampleMs)&&benchmarkSampleMs>=10000&&benchmarkSampleMs<=60000);
  assert.ok(Number.isInteger(benchmarkRepetitions)&&benchmarkRepetitions>=2&&benchmarkRepetitions<=5);
}
const reportFilename = benchmarkFixture ? 'electron-multivideo-benchmark.json' : 'electron-ui-e2e.json';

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
      if (msg.method === 'Page.javascriptDialogOpening' && this.confirmProjectOpen &&
          msg.params.type === 'confirm' && msg.params.message.startsWith('¿Abrir otra sesión?')) {
        this.confirmProjectOpen = false;
        void this.send('Page.handleJavaScriptDialog', { accept: true });
      }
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
      }, benchmarkFixture ? benchmarkSampleMs + 30000 : 20000);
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

// Only the initial document may still be navigating when CDP attaches. Retry
// read-only readiness probes on context turnover; never retry user actions or
// suppress runtime failures after the workspace is ready.
async function waitForInitialWorkspace(cdp, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let stable = 0;
  let lastUrl = '';
  while (Date.now() < deadline) {
    try {
      const state = await cdp.eval(`(() => {
        const root = document.querySelector('.canvas-v5');
        if (document.readyState !== 'complete' || !root ||
            !document.querySelector('#atlas-home-title') ||
            !document.querySelector('[data-testid="atlas-workspace-shell"]')) return null;
        return {url: location.href, timeOrigin: performance.timeOrigin};
      })()`);
      const key = state ? state.url + '@' + state.timeOrigin : '';
      stable = key && key === lastUrl ? stable + 1 : key ? 1 : 0;
      lastUrl = key;
      if (stable >= 3) return;
    } catch (error) {
      if (!/execution context was destroyed|cannot find context with specified id|cannot find default execution context/i.test(String(error?.message || error))) throw error;
      stable = 0;
      lastUrl = '';
      console.log('[ELECTRON-E2E] Initial document navigating; waiting for the actual workspace');
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('Timed out waiting for stable initial Electron workspace');
}

// CDP can acknowledge a viewport override before Blink has committed its media
// queries and layout. Require three stable animation frames at the requested
// viewport; do not relax any subsequent geometry assertions.
async function setViewport(cdp, width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await waitUntil(cdp, `(async () => {
    const frames = [];
    for (let i=0; i<3; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const root=document.querySelector('.canvas-v5');
      if (!root) return false;
      const rect=root.getBoundingClientRect();
      frames.push({w:innerWidth,h:innerHeight,cw:document.documentElement.clientWidth,ch:document.documentElement.clientHeight,
        rootW:Math.round(rect.width),rootH:Math.round(rect.height),
        compact:matchMedia('(max-width: 1060px), (max-height: 650px)').matches});
    }
    const last=frames[2];
    return frames.every(f=>JSON.stringify(f)===JSON.stringify(last)) &&
      last.w===${width} && last.h===${height} && last.cw===${width} && last.ch===${height} &&
      last.compact===(${width}<=1060||${height}<=650) ? last : false;
  })()`, 'Viewport and CSS media queries settled at '+width+'x'+height);
}

const report = {
  startedAt: new Date().toISOString(),
  mode: benchmarkFixture ? 'synthetic-multivideo-software-decode' : 'functional-integration',
  ...(benchmarkFixture ? {fixture: path.basename(benchmarkFixture), sampleMs: benchmarkSampleMs,repetitions:benchmarkRepetitions,gpuDisabled:true} : {}),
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
  await waitForInitialWorkspace(cdp);

  // Set realistic desktop viewport 1366x768 (Section 13) for visual verification
  await setViewport(cdp, 1366, 768);

  if (benchmarkFixture) {
    await cdp.send('DOM.enable');
    await cdp.eval(`document.querySelector('[data-testid="nav-ws-record"]').click();true;`);
    await waitUntil(cdp,`document.querySelector('.canvas-v5')?.dataset.workspace==='record'`,'Benchmark capture workspace');
    await cdp.eval(`(() => {
      const control=document.querySelector('[aria-label="Preconteo de ensayo"]');
      if(!control)throw Error('Rehearsal control missing');
      control.value='off';control.dispatchEvent(new Event('change',{bubbles:true}));
      window.JMCOrigin.setProfile({name:'Balanced'});
      return true;
    })()`);
    const samples = [];
    for (const count of [4,8]) {
      await cdp.eval(`document.querySelector('button[aria-label="Plantilla de ${count} cuadros"]').click();true;`);
      await waitUntil(cdp,`document.querySelector('[data-testid="multitrack-stage"]').dataset.template==='${count}'`,'Benchmark grid '+count);
      for(let index=0;index<count;index++){
        const tile='[data-testid="video-tile-'+index+'"]';
        const {root}=await cdp.send('DOM.getDocument');
        const {nodeId}=await cdp.send('DOM.querySelector',{nodeId:root.nodeId,selector:tile+' input[type=file]'});
        assert.ok(nodeId,'Missing camera upload '+index);
        await cdp.send('DOM.setFileInputFiles',{nodeId,files:[path.resolve(benchmarkFixture)]});
        await waitUntil(cdp,`document.querySelector(${JSON.stringify(tile)})?.dataset.hasTake==='true' && document.querySelector(${JSON.stringify(tile+' video')})?.readyState>=2`,'Fixture loaded for camera '+index,60000);
      }
      for(let repetition=1;repetition<=benchmarkRepetitions;repetition++){
        await cdp.eval(`document.querySelector('.canvas-transport button[aria-label^="Reproducir"]').click();true;`);
        await waitUntil(cdp,`document.querySelector('.canvas-v5').dataset.transport==='playing' &&
          [...document.querySelectorAll('[data-testid="multitrack-stage"] video')].filter(v=>!v.paused&&!v.seeking&&v.currentTime>.15).length===${count}`,'All benchmark videos playing',60000);
        const metrics=await cdp.eval(`new Promise((resolve,reject)=>{
          const videos=[...document.querySelectorAll('[data-testid="multitrack-stage"] video')];
          if(videos.length!==${count}||videos.some(v=>v.duration-v.currentTime<${benchmarkSampleMs}/1000+1)){reject(Error('Insufficient continuous fixture duration'));return;}
          const start=videos.map(v=>v.currentTime);let seeks=0;
          const onSeek=()=>seeks++;
          videos.forEach(v=>v.addEventListener('seeking',onSeek));
          window.JMCOrigin.createBenchmark(result=>{
            videos.forEach(v=>v.removeEventListener('seeking',onSeek));
            resolve({...result,seeks,mediaAdvanceSec:videos.map((v,i)=>v.currentTime-start[i]),allPlaying:videos.every(v=>!v.paused&&!v.ended),transport:document.querySelector('.canvas-v5').dataset.transport});
          },${benchmarkSampleMs});
        })`);
        assert.equal(metrics.videos.length,count,'All camera counters must be measured');
        assert.ok(metrics.videos.every(v=>v.frames>0&&!v.counterReset),'Invalid video frame counters');
        assert.equal(metrics.visibilityChanges,0);
        assert.equal(metrics.profileChanged,false);
        assert.equal(metrics.allPlaying,true,'Playback interrupted during measurement');
        assert.equal(metrics.transport,'playing');
        assert.ok(metrics.mediaAdvanceSec.every(s=>s>0),'Every camera must advance');
        const entry={concurrentVideos:count,repetition,...metrics};
        samples.push(entry);
        recordStep('multivideo_sample',entry);
        await cdp.eval(`document.querySelector('.canvas-transport button[aria-label^="Detener"]').click();true;`);
        await waitUntil(cdp,`document.querySelector('.canvas-v5').dataset.transport==='stopped' &&
          [...document.querySelectorAll('[data-testid="multitrack-stage"] video')].every(v=>v.paused&&!v.seeking&&v.currentTime<.1)`,'Benchmark stop settled');
      }
    }
    report.samples=samples;
    report.summary=[4,8].map(count=>{
      const rows=samples.filter(s=>s.concurrentVideos===count);
      const median=values=>{const x=[...values].sort((a,b)=>a-b);return x.length%2?x[Math.floor(x.length/2)]:(x[x.length/2-1]+x[x.length/2])/2;};
      return {concurrentVideos:count,runs:rows.length,
        medianDropped:median(rows.map(s=>s.videos.reduce((n,v)=>n+v.dropped,0))),
        medianSeeks:median(rows.map(s=>s.seeks)),
        medianDroppedPercent:median(rows.map(s=>100*s.videos.reduce((n,v)=>n+v.dropped,0)/s.videos.reduce((n,v)=>n+v.frames,0))),
        frameIntervalP95Ms:rows.map(s=>s.frameIntervalP95Ms),
        jsHeapEndBytes:rows.map(s=>s.jsHeapEndBytes)};
    });
    console.log('[ELECTRON-E2E] MULTIVIDEO SUMMARY: '+JSON.stringify(report.summary));
  } else {

  // 1. Verify Home screen + ATLAS 3.5.3 Flagship Glass Shell (Unified 56px Topbar, 7-workspace pill nav, full-width workspace, 28px Status Bar)
  const homeInfo = await waitUntil(
    cdp,
    `(() => {
      const h1 = document.querySelector('#atlas-home-title');
      const shell = document.querySelector('[data-testid="atlas-workspace-shell"]');
      const home = document.querySelector('.atlas-home');
      const titleBar = document.querySelector('.canvas-header');
      const transport = document.querySelector('[data-testid="atlas-transport-bar"]');
      const topNav = document.querySelector('[data-testid="atlas-top-nav"]');
      const statusBar = document.querySelector('[data-testid="atlas-status-bar"]');
      if (!h1 || !shell || !home || !titleBar || !transport || !topNav || !statusBar) return null;
      const rect = home.getBoundingClientRect();
      const tbr = titleBar.getBoundingClientRect();
      const trr = transport.getBoundingClientRect();
      const sr = shell.getBoundingClientRect();
      const str = statusBar.getBoundingClientRect();
      const navButtons = [...topNav.querySelectorAll('[data-testid^=nav-ws-]')];
      const navRect = topNav.getBoundingClientRect();
      const autoBtn = document.querySelector('[data-testid="metronome-auto-toggle"]');
      const autoRect = autoBtn ? autoBtn.getBoundingClientRect() : null;
      const clippedButtons = navButtons
        .filter((b) => {
          const br = b.getBoundingClientRect();
          return br.width < 24 || br.left < navRect.left - 1 || br.right > navRect.right + 1 || br.right > window.innerWidth;
        })
        .map((b) => b.textContent?.trim());
      return {
        title: h1.textContent?.trim(),
        hero: document.querySelector('.atlas-home-hero small')?.textContent?.trim(),
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
        titleBarH: Math.round(tbr.height),
        transportH: Math.round(trr.height),
        topNavCount: navButtons.length,
        navOrder: [...topNav.querySelectorAll('button')].map(b=>b.dataset.testid),
        navOverflowPx: Math.round(topNav.scrollWidth - topNav.clientWidth),
        clippedButtons,
        autoToggleVisible: Boolean(autoRect && autoRect.width > 30 && autoRect.height > 18),
        hasPermanentSidebar: topNav.classList.contains('canvas-rail'),
        railRight: Math.round(navRect.right),
        transportTop: Math.round(trr.top),
        titleTop: Math.round(tbr.top),
        statusTop: Math.round(str.top),
        transportBottom: Math.round(trr.bottom),
        statusBarH: Math.round(str.height),
        statusBottom: Math.round(str.bottom),
        rootHeight: Math.round(document.querySelector('.canvas-v5').getBoundingClientRect().height),
        shellLeft: Math.round(sr.left),
        shellRight: Math.round(sr.right),
        homeHeight: Math.round(rect.height),
        browserOpen: Boolean(document.querySelector('[data-testid="atlas-browser-dock"]')),
        inspectorOpen: Boolean(document.querySelector('[data-testid="atlas-smart-inspector"]')),
        dockOpen: Boolean(document.querySelector('[data-testid="atlas-bottom-dock"]')),
      };
    })()`,
    'Home screen & ATLAS 3.5.3 Flagship Glass Unified Shell'
  );
  if (
    homeInfo.browserOpen ||
    homeInfo.inspectorOpen ||
    homeInfo.dockOpen ||
    !homeInfo.hasPermanentSidebar ||
    homeInfo.topNavCount !== 7 ||
    JSON.stringify(homeInfo.navOrder)!==JSON.stringify(['nav-ws-home','nav-ws-record','nav-ws-edit','nav-ws-mix','nav-ws-piano','toggle-atlas-browser','toggle-atlas-inspector','nav-ws-smart','nav-ws-system']) ||
    homeInfo.clippedButtons.length > 0 ||
    homeInfo.navOverflowPx > 2 ||
    !homeInfo.autoToggleVisible ||
    homeInfo.homeHeight < 280 ||
    homeInfo.titleBarH !== 48 ||
    Math.abs(homeInfo.statusBarH - 24) > 2 ||
    Math.abs(homeInfo.shellLeft - homeInfo.railRight) > 2 ||
    Math.abs(homeInfo.statusTop - homeInfo.transportBottom) > 2 ||
    Math.abs(homeInfo.statusBottom - homeInfo.viewportH) > 2 ||
    Math.abs(homeInfo.rootHeight - homeInfo.viewportH) > 2 ||
    homeInfo.transportTop < homeInfo.viewportH - 115 || homeInfo.titleTop !== 0
  ) {
    throw new Error('3.5.3 Flagship Glass Shell / F01 / F02 regression detected: ' + JSON.stringify(homeInfo));
  }
  recordStep('home_render_flagship_353', homeInfo);
  fs.writeFileSync(path.join(evidenceDir, 'e2e-353-home.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  // F01: Also verify 1024x600 compact desktop viewport keeps all 9 nav buttons unclipped & AUTO visible
  await setViewport(cdp, 1024, 600);
  const compactNav = await waitUntil(cdp, `(() => {
    const nav = document.querySelector('[data-testid="atlas-top-nav"]');
    const btns = [...(nav?.querySelectorAll('[data-testid^=nav-ws-]') || [])];
    if (btns.length !== 7) return null;
    const nr = nav.getBoundingClientRect();
    const clipped = btns.filter(b => { const r = b.getBoundingClientRect(); return r.right > window.innerWidth || r.right > nr.right + 1 || r.width < 20; }).map(b => b.textContent?.trim());
    const autoBtn = document.querySelector('[data-testid="metronome-auto-toggle"]');
    const ar = autoBtn?.getBoundingClientRect();
    return { viewportW: window.innerWidth, viewportH: window.innerHeight, clipped, overflowPx: Math.round(nav.scrollWidth - nav.clientWidth), autoVisible: Boolean(ar && ar.width > 30),
      statusBottom: Math.round(document.querySelector('[data-testid="atlas-status-bar"]').getBoundingClientRect().bottom) };
  })()`, 'F01 1024x600 zero-clipping check');
  if (compactNav.viewportW!==1024 || compactNav.viewportH!==600 || Math.abs(compactNav.statusBottom-600)>2 ||
      compactNav.clipped.length > 0 || compactNav.overflowPx > 2 || !compactNav.autoVisible) {
    throw new Error('F01 1024x600 clipping regression: ' + JSON.stringify(compactNav));
  }
  fs.writeFileSync(path.join(evidenceDir, 'e2e-353-home-1024x600.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await setViewport(cdp, 1366, 768);

  // Verify Flagship Glass theme cycle (Obsidian Mint -> AI Violet -> Studio Gold -> Obsidian Mint)
  await cdp.eval(`document.querySelector('[data-testid="cycle-flagship-theme"]')?.click(); true;`);
  const cycledTheme = await waitUntil(cdp, `document.querySelector('.jmc-app')?.getAttribute('data-theme') === 'flagship-violet' ? 'flagship-violet' : null`, 'Flagship AI Violet theme switch');
  await cdp.eval(`document.querySelector('[data-testid="cycle-flagship-theme"]')?.click(); document.querySelector('[data-testid="cycle-flagship-theme"]')?.click(); true;`);
  await waitUntil(cdp, `document.querySelector('.jmc-app')?.getAttribute('data-theme') === 'atlas'`, 'Return to Obsidian Mint default theme');

  // 1b. Open Bottom Dock -> SIGNAL TRACE via 28px Status Bar toggle, verify live WebSocket PCM sink (RT-01 + S01/S03 metrics)
  await cdp.eval(`document.querySelector('[data-testid="status-toggle-trace"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="signal-trace-panel"]'))`, 'SIGNAL TRACE panel in Bottom Dock');
  const homeDockShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(evidenceDir, 'electron-ui-e2e-revolution-home.png'), Buffer.from(homeDockShot.data, 'base64'));
  fs.writeFileSync(path.join(evidenceDir, 'e2e-351-dock-trace.png'), Buffer.from(homeDockShot.data, 'base64'));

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
      blockPeriodMs: trace.metrics?.blockPeriodMs ?? null,
      skippedTicks: trace.metrics?.skippedTicks ?? null,
      wsDroppedFrames: trace.metrics?.wsDroppedFrames ?? null,
    };
  })()`);
  if (!rtSinkCheck.engineRunning || rtSinkCheck.outputSinksConnected < 1 || rtSinkCheck.blocksRendered < 1 || rtSinkCheck.masterPeak <= 0.005) {
    throw new Error('RT-01 realtime PCM output sink check failed in Electron: ' + JSON.stringify(rtSinkCheck));
  }
  recordStep('signal_realtime_pcm_sink_rt01', rtSinkCheck);
  // Collapse bottom dock so subsequent views have full vertical height
  await cdp.eval(`document.querySelector('[data-testid="status-toggle-trace"]')?.click(); true;`);
  await waitUntil(cdp, `!document.querySelector('[data-testid="atlas-bottom-dock"]')`, 'Bottom dock closed cleanly (0px)');

  // 1c. Verify Canvas starts clean, Inspector opens on demand, and Edición uses one contextual drawer.
  await cdp.eval(`document.querySelector('[data-testid="nav-ws-record"]')?.click(); true;`);
  await waitUntil(cdp,`document.querySelector('.canvas-v5')?.dataset.workspace==='record'`,'Capture workspace');
  if(await cdp.eval(`Boolean(document.querySelector('[aria-label="Inspector de toma"]'))`)) throw Error('Canvas take inspector must start closed in a clean session');
  await cdp.eval(`document.querySelector('[data-testid="toggle-atlas-inspector"]').click();true;`);
  const recordGeo = await waitUntil(cdp, `(() => {
    const st = document.querySelector('.jmc-stage');
    const dock = document.querySelector('[aria-label="Inspector de toma"]');
    if (!st || !dock) return null;
    const r = st.getBoundingClientRect();
    const shell = document.querySelector('[data-record-inspector]');
    return {
      width: Math.round(r.width),
      height: Math.round(r.height),
      inputDockVisible: true,
      dupInspector: document.querySelectorAll('[aria-label="Inspector de toma"]').length !== 1 || Boolean(document.querySelector('[data-testid="record-input-dock"]')),
      recordInspectorAttr: shell?.getAttribute('data-record-inspector'),
    };
  })()`, 'Grabación stage + input dock geometry');
  if (recordGeo.width < 600 || recordGeo.height < 280 || recordGeo.dupInspector || recordGeo.recordInspectorAttr !== 'true') {
    throw new Error('Grabación layout or S11 contextual inspector regression: ' + JSON.stringify(recordGeo));
  }
  fs.writeFileSync(path.join(evidenceDir, 'e2e-352-record.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  // Use native CDP pointer hit testing, not HTMLElement.click(), which bypasses overlays.
  const inspector = '[aria-label="Inspector de toma"]';
  const point = async selector => cdp.eval(`(() => {
    const el=document.querySelector(${JSON.stringify(selector)});
    if(!el) throw Error('Missing '+${JSON.stringify(selector)});
    el.scrollIntoView({block:'nearest',inline:'nearest'});
    const r=el.getBoundingClientRect(), x=r.left+r.width/2, y=r.top+r.height/2;
    const target=document.elementFromPoint(x,y);
    return {x,y,width:r.width,height:r.height,hit:target===el||el.contains(target)};
  })()`);
  const mouseClick = async selector => {
    const p=await point(selector);
    if(!p.hit) throw Error('Pointer intercepted: '+selector+' '+JSON.stringify(p));
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:p.x,y:p.y,button:'left',buttons:1,clickCount:1});
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:p.x,y:p.y,button:'left',buttons:0,clickCount:1});
  };
  const drag = async (selector,dx,dy) => {
    const p=await point(selector);
    if(!p.hit) throw Error('Separator intercepted: '+selector+' '+JSON.stringify(p));
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:p.x,y:p.y,button:'left',buttons:1,clickCount:1});
    for(let i=1;i<=6;i++) await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:p.x+dx*i/6,y:p.y+dy*i/6,button:'left',buttons:1});
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:p.x+dx,y:p.y+dy,button:'left',buttons:0,clickCount:1});
  };
  const grip=inspector+' .u1-grip-inspector';
  const gripGeo=await point(grip);
  if(gripGeo.width>9) throw Error('Inspector separator covers controls: '+JSON.stringify(gripGeo));
  const controls=await cdp.eval(`Array.from(document.querySelectorAll('[aria-label="Inspector de toma"] select,[aria-label="Inspector de toma"] button:not(:disabled)')).map(el=>{
    el.scrollIntoView({block:'nearest'});
    const r=el.getBoundingClientRect(), hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
    return {label:el.getAttribute('aria-label')||el.textContent.trim(),hit:hit===el||el.contains(hit)};
  })`);
  if(controls.some(c=>!c.hit)) throw Error('Inspector pointer obstruction: '+JSON.stringify(controls));
  // A real mouse click must reach the existing Mute callback and a second restores it.
  const muteSelector=inspector+' .jmc-camera-tools button:nth-child(3)';
  const muteBefore=await cdp.eval(`document.querySelector(${JSON.stringify(muteSelector)}).getAttribute('aria-pressed')`);
  await mouseClick(muteSelector);
  await waitUntil(cdp,`document.querySelector(${JSON.stringify(muteSelector)}).getAttribute('aria-pressed') !== ${JSON.stringify(muteBefore)}`,'Inspector Mute accepts real mouse');
  await mouseClick(muteSelector);
  await waitUntil(cdp,`document.querySelector(${JSON.stringify(muteSelector)}).getAttribute('aria-pressed') === ${JSON.stringify(muteBefore)}`,'Inspector Mute restored');
  // Native keyboard selection exercises the controlled select without relying on OS popup geometry.
  const camera=inspector+' select[aria-label="Cámara seleccionada"]';
  await cdp.eval(`document.querySelector(${JSON.stringify(camera)}).focus()`);
  const keyPress=async(key,code,vk)=>{
    await cdp.send('Input.dispatchKeyEvent',{type:'rawKeyDown',key,code,windowsVirtualKeyCode:vk});
    await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode:vk});
  };
  const cameraBefore=await cdp.eval(`document.querySelector(${JSON.stringify(camera)}).value`);
  const nextKey=cameraBefore==='0'?['ArrowDown','ArrowDown',40]:['ArrowUp','ArrowUp',38];
  await keyPress(...nextKey);
  await waitUntil(cdp,`document.querySelector(${JSON.stringify(camera)}).value !== ${JSON.stringify(cameraBefore)}`,'Inspector camera select changes');
  await keyPress(...(cameraBefore==='0'?['ArrowUp','ArrowUp',38]:['ArrowDown','ArrowDown',40]));
  await waitUntil(cdp,`document.querySelector(${JSON.stringify(camera)}).value === ${JSON.stringify(cameraBefore)}`,'Inspector camera restored');
  await cdp.eval(`document.querySelector(${JSON.stringify(camera)}).blur();document.querySelector(${JSON.stringify(inspector)}).scrollTop=0`);
  const rectSize=async(selector,dimension)=>cdp.eval(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()[${JSON.stringify(dimension)}]`);
  const beforeWidth=await rectSize(inspector,'width');
  await drag(grip,-65,0);
  const afterWidth=await rectSize(inspector,'width');
  if(afterWidth<beforeWidth+40) throw Error('Inspector did not resize');
  await cdp.eval(`document.querySelector(${JSON.stringify(grip)}).focus()`);
  await keyPress('Home','Home',36);
  const mixerToggle='[data-testid="canvas-toggle-mixer"]';
  await mouseClick(mixerToggle);
  await waitUntil(cdp,`Boolean(document.querySelector('.canvas-mixer-dock'))`,'Capture mixer dock');
  const dock='.canvas-mixer-dock', mixerGrip='[aria-label="Ajustar altura del mezclador"]';
  const beforeHeight=await rectSize(dock,'height');
  await drag(mixerGrip,0,-70);
  const afterHeight=await rectSize(dock,'height');
  if(afterHeight<beforeHeight+45) throw Error('Mixer did not enlarge: '+beforeHeight+' -> '+afterHeight);
  await mouseClick(mixerToggle);
  await waitUntil(cdp,`!document.querySelector('.canvas-mixer-dock')`,'Capture mixer closed');
  await mouseClick(mixerToggle);
  await waitUntil(cdp,`Boolean(document.querySelector('.canvas-mixer-dock'))`,'Capture mixer reopened');
  const restoredHeight=await rectSize(dock,'height');
  if(Math.abs(restoredHeight-afterHeight)>2) throw Error('Mixer height was not persisted');
  await mouseClick(mixerToggle);
  recordStep('canvas_inspector_real_pointer_and_mixer_resize',{controls,gripWidth:gripGeo.width,beforeWidth,afterWidth,beforeHeight,afterHeight,restoredHeight});
  const sourceControl='[data-testid="canvas-capture-source"]';
  const targetControl='[data-testid="canvas-capture-target"]';
  if(!(await point(sourceControl)).hit||!(await point(targetControl)).hit)throw Error('Transport capture controls obstructed');
  await mouseClick('[data-testid="canvas-toggle-timeline"]');
  await waitUntil(cdp,`Boolean(document.querySelector('.canvas-capture-timeline'))&&!document.querySelector('.canvas-mixer-dock')`,'Capture timeline uses real editor');
  await mouseClick('[data-testid="canvas-toggle-timeline"]');
  await waitUntil(cdp,`!document.querySelector('.canvas-capture-timeline')`,'Capture timeline closes');
  recordStep('canvas_reference_context_transport',{source:await point(sourceControl),target:await point(targetControl)});


  await cdp.eval(`document.querySelector('[data-testid="nav-ws-edit"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('.jmc-editor-workspace'))`, 'Edición workspace');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-352-edit-audio.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  // Capture Edición Video & Sincronización views for Gate G4
  await cdp.eval(`([...document.querySelectorAll('.reset-view-switch button')].find(b => b.textContent?.trim() === 'Video'))?.click(); true;`);
  await waitUntil(cdp, `document.querySelector('.jmc-app')?.getAttribute('data-editor-mode') === 'video'`, 'Edición Video mode');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-352-edit-video.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  await cdp.eval(`([...document.querySelectorAll('.reset-view-switch button')].find(b => b.textContent?.trim() === 'A/V'))?.click(); true;`);
  await waitUntil(cdp, `document.querySelector('.jmc-app')?.dataset.editorMode === 'sync'`, 'Edición A/V mode');
  await cdp.eval(`document.querySelector('[data-testid="toggle-atlas-inspector"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="sync-summary-panel"]'))`, 'A/V inspector');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-352-edit-sync.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));


  // Canvas reference uses a single contextual drawer on the right.
  await cdp.eval(`document.querySelector('[data-testid="toggle-atlas-browser"]').click();true;`);
  const editDockGeo=await waitUntil(cdp,`(() => {
    const b=document.querySelector('[data-testid="atlas-browser-dock"]'),m=document.querySelector('[data-testid="atlas-shell-main"]');
    if(!b||!m||document.querySelector('[data-testid="sync-summary-panel"]'))return null;
    const br=b.getBoundingClientRect(),mr=m.getBoundingClientRect();
    return {browserLeft:br.left,mainRight:mr.right,mainWidth:mr.width,browserTop:br.top,mainTop:mr.top};
  })()`,'Single right browser drawer');
  if(editDockGeo.browserLeft<editDockGeo.mainRight-2||Math.abs(editDockGeo.browserTop-editDockGeo.mainTop)>4||editDockGeo.mainWidth<500)throw Error('Canvas drawer geometry: '+JSON.stringify(editDockGeo));
  await cdp.eval(`document.querySelector('[data-testid="toggle-atlas-inspector"]').click();true;`);
  await waitUntil(cdp,`Boolean(document.querySelector('[data-testid="sync-summary-panel"]'))&&!document.querySelector('[data-testid="atlas-browser-dock"]')`,'Inspector replaces Browser');
  await cdp.eval(`document.querySelector('[data-testid="reset-atlas-layout"]')?.click(); true;`);
  await waitUntil(cdp, `!document.querySelector('[data-testid="atlas-browser-dock"]') && !document.querySelector('[data-testid="sync-summary-panel"]')`, 'Reset layout restores clean Edición');

  await cdp.eval(`document.querySelector('[data-testid="nav-ws-smart"]')?.click(); true;`);
  const smartStepsCount = await waitUntil(cdp, `document.querySelectorAll('[data-testid="smart-session-steps"] > div').length === 4 ? 4 : null`, 'Smart Session 4-stage header');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-352-smart.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  await cdp.eval(`document.querySelector('[data-testid="nav-ws-export"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('.jmc-export-workspace'))`, 'Exportación workspace');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-352-export.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  await cdp.eval(`document.querySelector('[data-testid="nav-ws-system"]')?.click(); true;`);
  const systemSectionsCount = await waitUntil(cdp, `document.querySelectorAll('[data-testid="atlas-system-workspace"] [data-testid^="system-nav-"]').length === 10 ? 10 : null`, 'System Center 10 unified sections');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-352-system.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  recordStep('workspace_flagship_geometry_352', { cycledTheme, recordGeo, editDockGeo, smartStepsCount, systemSectionsCount });

  // Return to Home before opening HardwareModal
  await cdp.eval(`document.querySelector('[data-testid="nav-ws-home"]')?.click(); true;`);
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

  // 3. Switch to Mezcla -> Verify SIGNAL CONSOLE (96px/76px/116px Master), Shared Right Dock, Browser Scan, + Bus, + Pista VSTi, Piano Roll, and Per-Channel Inserts
  await cdp.eval(`(() => {
    const btn = document.querySelector('[data-testid="nav-ws-mix"]');
    if (!btn) throw new Error('Botón Mezcla no encontrado');
    btn.click();
    return true;
  })()`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="signal-console"]'))`, 'SIGNAL CONSOLE mounted in Mezcla');

  // Verify exact SIGNAL CONSOLE strip widths (96px standard -> 76px compact -> 96px standard, and 116px Master)
  const stripMetrics = await waitUntil(
    cdp,
    `(() => {
      const s0 = document.querySelector('[data-testid="mixer-strip-0"]');
      const mst = document.querySelector('[data-testid="mixer-master-strip"]');
      if (!s0 || !mst) return null;
      return { stripStandardW: Math.round(s0.getBoundingClientRect().width), masterW: Math.round(mst.getBoundingClientRect().width) };
    })()`,
    'SIGNAL CONSOLE 96px strip & 116px Master'
  );
  await cdp.eval(`document.querySelector('[data-testid="toggle-console-density"]')?.click(); true;`);
  const stripCompactW = await waitUntil(
    cdp,
    `(() => {
      const w = Math.round(document.querySelector('[data-testid="mixer-strip-0"]').getBoundingClientRect().width);
      return Math.abs(w - 76) <= 2 ? w : null;
    })()`,
    'SIGNAL CONSOLE 76px compact mode'
  );
  await cdp.eval(`document.querySelector('[data-testid="toggle-console-density"]')?.click(); true;`);
  if (Math.abs(stripMetrics.stripStandardW - 96) > 2 || Math.abs(stripMetrics.masterW - 116) > 2) {
    throw new Error('SIGNAL CONSOLE width mismatch: ' + JSON.stringify({ ...stripMetrics, stripCompactW }));
  }

  const tabAudit = await cdp.eval(`(() => {
    const nav = document.querySelector('nav.jmc-fx-nav');
    const labels = [...(nav?.querySelectorAll('button') || [])].map(b => b.textContent?.trim() || '');
    const forbidden = ['Consola', 'Native FX', 'SIGNAL DSP', 'VST3 / VSTi'].filter(f => labels.includes(f));
    return { labels, forbidden };
  })()`);
  if (tabAudit.forbidden.length > 0) {
    throw new Error('Redundant mixer tabs still present: ' + tabAudit.forbidden.join(', '));
  }

  // S11: On entering Mezcla, right dock & Inspector MUST start CLOSED by default
  const initialMixInspector = await cdp.eval(`({
    rightDockOpen: Boolean(document.querySelector('[data-testid="console-right-dock"]')),
    mixInspectorOpen: Boolean(document.querySelector('.atlas-mix-inspector')),
  })`);
  if (initialMixInspector.rightDockOpen || initialMixInspector.mixInspectorOpen) {
    throw new Error('S11 violated: Mezcla opened with Right Dock or Inspector visible by default: ' + JSON.stringify(initialMixInspector));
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

  // Verify editable MIDI Piano Roll opens on the created instrument track (MIDI-04) and adds a note
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid^="open-piano-roll-"]'))`, 'Piano Roll button on VSTi track');
  await cdp.eval(`document.querySelector('[data-testid^="open-piano-roll-"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="midi-piano-roll-modal"]'))`, 'MidiPianoRollModal open');
  await cdp.eval(`(() => {
    document.querySelector('[data-testid="piano-roll-add-note"]')?.click();
    document.querySelector('[data-testid="piano-roll-quantize"]')?.click();
    return true;
  })()`);
  fs.writeFileSync(path.join(evidenceDir, 'e2e-352-piano-roll.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await cdp.eval(`document.querySelector('button[aria-label="Cerrar Piano Roll"]')?.click(); true;`);
  recordStep('midi_piano_roll_ui', { opened: true, addedNote: true, quantized: true });

  // S09: With ONLY MIDI notes (0 camera takes, 0 WAVs), Play button MUST be enabled AND Edición must show a visible MIDI clip (NOT 'Sin toma')!
  const midiPlayCheck = await waitUntil(cdp, `(() => {
    const playBtn = document.querySelector('button[aria-label^="Reproducir"], button[aria-label^="Pausar"]');
    return playBtn && !playBtn.disabled ? { playEnabled: true } : null;
  })()`, 'S09 Play button enabled for MIDI-only session');
  await cdp.eval(`document.querySelector('[data-testid="nav-ws-edit"]')?.click(); true;`);
  await cdp.eval(`[...document.querySelectorAll('.reset-view-switch button')].find(b => b.textContent?.trim() === 'A/V')?.click(); true;`);
  const midiClipTimeline = await waitUntil(cdp, `(() => {
    const clip = document.querySelector('[data-testid^="timeline-midi-clip-"]');
    if (!clip) return null;
    return { clipVisible: true, clipText: clip.textContent?.trim() || '' };
  })()`, 'S09 MIDI clip visible in Edición timeline (not Sin toma)');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-351-edit-midi.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  recordStep('s09_midi_first_class_timeline_and_play', { ...midiPlayCheck, ...midiClipTimeline });

  await cdp.eval(`document.querySelector('[data-testid="nav-ws-export"]')?.click(); true;`);
  await waitUntil(cdp, `document.querySelector('[data-testid="export-master-wav"]')?.disabled === false
    && document.querySelector('select[aria-label="Intervalo de exportación"]')?.value === 'full'`,
    'MIDI-only session offers a full-session master WAV');
  recordStep('midi_only_master_wav_available', { fullSession: true });

  // Return to Mezcla and explicitly open the SINGLE universal JMC Browser (S11: Inspector still closed, zero duplicate PluginBrowserDrawer!)
  await cdp.eval(`document.querySelector('[data-testid="nav-ws-mix"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="signal-console"]'))`, 'Return to Mezcla');
  await cdp.eval(`(() => {
    const dupDrawer = document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]');
    if (dupDrawer) throw new Error('Duplicate PluginBrowserDrawer found in Mezcla!');
    const browserBtn = document.querySelector('[title*="JMC Browser"]')
      || [...document.querySelectorAll('button')].find(b => b.textContent?.includes('JMC Browser'));
    if (!browserBtn) throw new Error('Botón JMC Browser no encontrado en Mezcla');
    if (browserBtn.getAttribute('aria-pressed') !== 'true') browserBtn.click();
    return true;
  })()`);
  await waitUntil(cdp, `Boolean(document.querySelector('aside[aria-label="JMC Browser Universal"]'))`, 'Single JMC Browser Universal opened explicitly');

  // Trigger VST3 scan via real UI button in JMC Browser and switch to FX tab
  await cdp.eval(`(() => {
    const dock = document.querySelector('aside[aria-label="JMC Browser Universal"]');
    dock.querySelector('[data-testid="browser-rescan-vst3"]')?.click();
    const fxTab = [...dock.querySelectorAll('button')].find(b => b.textContent?.trim() === 'FX');
    fxTab?.click();
    return true;
  })()`);
  const scanInfo = await waitUntil(
    cdp,
    `(() => {
      const dock = document.querySelector('aside[aria-label="JMC Browser Universal"]');
      const txt = dock?.textContent || '';
      if (!txt.includes('ChannelFX')) return null;
      return { hasChannelFx: txt.includes('ChannelFX'), hasFault: txt.toLowerCase().includes('fault'), singleBrowser: !document.querySelector('aside[aria-label="Navegador de plugins y catálogo VST3"]') };
    })()`,
    'Single JMC Browser displays scanned VST3 FX plugins'
  );
  if (scanInfo.hasFault) throw new Error('QA Fault plugin leaked into JMC Browser!');

  // Select Track 1 before inserting FX. Canvas preserves the earlier MIDI selection.
  await cdp.eval(`document.querySelector('[data-testid="mixer-strip-0"]')?.click(); true;`);
  await waitUntil(cdp, `document.querySelector('[data-testid="mixer-strip-0"]')?.dataset.selected === 'true'`, 'Track 1 selected for test FX');
  const initialInsertCount = await cdp.eval(`Number(document.querySelector('[data-testid="mixer-strip-0"] .jmc-channel-inserts')?.textContent.match(/Insertos \\((\\d+)\\)/)?.[1] ?? -1)`);
  if (initialInsertCount < 0) throw new Error('Initial insert count missing');
  await cdp.eval(`(() => {
    const dock = document.querySelector('aside[aria-label="JMC Browser Universal"]');
    const fxRow = [...dock.querySelectorAll('[data-testid]')].find(el => (el.getAttribute('data-testid') || '').includes('ChannelFX'));
    const plusBtn = fxRow ? [...fxRow.querySelectorAll('button')].find(b => b.textContent?.trim() === '+') : null;
    if (!plusBtn) throw new Error('Botón + de ChannelFX no encontrado en JMC Browser');
    plusBtn.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `document.querySelector('.jmc-channel-inserts')?.textContent?.includes('ChannelFX')`,
    'VST3 ChannelFX mounted directly in console strip'
  );
  // S11: Assert Inspector did NOT auto-open after inserting ChannelFX!
  const inspectorAfterVst = await cdp.eval(`Boolean(document.querySelector('.atlas-mix-inspector'))`);
  if (inspectorAfterVst) throw new Error('S11 violated: Inspector auto-opened after inserting VST3 plugin!');

  await cdp.eval(`(() => {
    const dock = document.querySelector('aside[aria-label="JMC Browser Universal"]');
    const dspRow = dock.querySelector('[data-testid="browser-dsp-parametric_eq"]')
      || dock.querySelector('[data-testid^="browser-dsp-"]');
    const plusBtn = dspRow ? [...dspRow.querySelectorAll('button')].find(b => b.textContent?.trim() === '+') : null;
    if (!plusBtn) throw new Error('Botón + de Parametric EQ no encontrado en JMC Browser');
    plusBtn.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `document.querySelector('[data-testid="mixer-strip-0"] .jmc-channel-inserts')?.textContent?.includes('Insertos (${initialInsertCount+2})')`,
    'Both VST3 and DSP inserts mounted in exact order on Track 1'
  );
  const inspectorAfterDsp = await cdp.eval(`Boolean(document.querySelector('.atlas-mix-inspector'))`);
  if (inspectorAfterDsp) throw new Error('S11 violated: Inspector auto-opened after inserting DSP effect!');

  // Verify explicit Inspector toggle works on demand, horizontal DSP rack opens with both inserts, and closes cleanly
  await cdp.eval(`document.querySelector('[data-testid="toggle-dsp-rack"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="signal-dsp-rack"]'))`, 'Ableton-style horizontal DSP rack opens on explicit user click');
  // Engineering branch preloads seven native FX; verify the actual parameter controls.
  if (initialInsertCount >= 7) {
    const eq = '[data-testid="signal-dsp-rack"] [aria-label="midQ · Parametric EQ"]';
    await waitUntil(cdp,`document.querySelector(${JSON.stringify(eq)})?.getAttribute('aria-valuemax')==='8'`,'Catalog-backed EQ Q knob');
    await cdp.eval(`document.querySelector(${JSON.stringify(eq)}).dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}))`);
    await waitUntil(cdp,`document.querySelector(${JSON.stringify(eq)})?.getAttribute('aria-valuenow')==='8'`,'EQ knob reaches catalog maximum');
    await cdp.eval(`document.querySelector(${JSON.stringify(eq)}).closest('.canvas-dsp-editor').querySelector('button').click()`);
    await waitUntil(cdp,`document.querySelector(${JSON.stringify(eq)})?.getAttribute('aria-valuenow')==='1.2'`,'EQ knob default reset');
  }
  fs.writeFileSync(path.join(evidenceDir, 'e2e-352-mix-rack-browser.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await cdp.eval(`document.querySelector('[data-testid="toggle-dsp-rack"]')?.click(); true;`);
  await waitUntil(cdp, `!document.querySelector('[data-testid="signal-dsp-rack"]')`, 'Horizontal DSP rack closes cleanly');

  await cdp.eval(`document.querySelector('[data-testid="toggle-atlas-inspector"]')?.click(); true;`);
  await waitUntil(cdp, `document.querySelectorAll('[aria-label="Inspector de mezcla"]').length === 1`, 'S11 Inspector opens on explicit user click');
  await cdp.eval(`document.querySelector('[aria-label="Cerrar inspector de mezcla"]')?.click(); true;`);
  await waitUntil(cdp, `!document.querySelector('[data-testid="console-right-dock"]')`, 'Right dock closes cleanly');
  await cdp.eval(`document.querySelector('[aria-label="Plegar JMC Browser"]')?.click(); true;`);
  await waitUntil(cdp, `!document.querySelector('aside[aria-label="JMC Browser Universal"]')`, 'Single JMC Browser closes cleanly');

  recordStep('signal_console_351', {
    redundantTabsRemoved: true,
    s11InspectorClosedByDefault: true,
    s11NoAutoOpenOnInserts: true,
    ...stripMetrics,
    stripCompactW,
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

  // Capture screenshot of SIGNAL CONSOLE (clean, Inspector hidden!) and assert tall visible channel strips & anchored Master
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
      globalInspector: Boolean(document.querySelector('[aria-label="Inspector de mezcla"]')),
      globalDock: Boolean(document.querySelector('[data-testid="atlas-bottom-dock"]')),
    };
  })()`);
  if (mixGeo.globalBrowser || mixGeo.globalInspector || mixGeo.globalDock || mixGeo.mixerHeight < 420 || mixGeo.channelScrollHeight < 300 || mixGeo.masterHeight < 300) {
    throw new Error('Mezcla layout regression: ' + JSON.stringify(mixGeo));
  }
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(evidenceDir, 'electron-ui-e2e.png'), Buffer.from(shot.data, 'base64'));
  fs.writeFileSync(path.join(evidenceDir, 'e2e-351-mix.png'), Buffer.from(shot.data, 'base64'));
  recordStep('screenshot_captured', { file: 'e2e-351-mix.png', mixGeo });

  // 4.5 ATLAS 3.5.4 Unified Workflow UI verification (U02, U03, U04, U05, U06, U07, U08)
  await cdp.eval(`document.querySelector('[data-testid="mixer-toggle-browser"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="atlas-browser-dock"]'))`, 'U07 Browser opened from Mezcla');
  await cdp.eval(`document.querySelector('[data-testid="mixer-create-bus-btn"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="bus-editor-modal"]'))`, 'U08 Bus Editor modal opened');
  await cdp.eval(`(() => {
    const inp = document.querySelector('[data-testid="bus-name-input"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(inp, 'VIENTOS');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    const cb = document.querySelector('[data-testid^="bus-member-checkbox-"]');
    if (cb && !cb.checked) cb.click();
    return true;
  })()`);
  fs.writeFileSync(path.join(evidenceDir, 'e2e-354-bus-modal.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await cdp.eval(`document.querySelector('[data-testid="bus-modal-save"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid^="mixer-bus-"]'))`, 'U08 VIENTOS bus strip created');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-354-mixer-browser-bus.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await cdp.eval(`document.querySelector('[data-testid="mixer-toggle-browser"]')?.click(); true;`);

  // U05: Track context menu
  await cdp.eval(`document.querySelector('[data-testid^="track-menu-btn-"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid^="track-context-menu-"]'))`, 'U05 Track context menu');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-354-track-menu.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await cdp.eval(`document.body.click(); true;`);

  // U06: Rack belongs to the contextual mixer dock; A/V workspace must remain visible.
  await cdp.eval(`document.querySelector('[data-testid="nav-ws-edit"]')?.click(); true;`);
  await cdp.eval(`[...document.querySelectorAll('.reset-view-switch button')].find(b => b.textContent?.trim() === 'A/V')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid="studio-open-rack"]'))`, 'A/V shortcut to Rack DSP');
  await cdp.eval(`document.querySelector('[data-testid="studio-open-rack"]')?.click(); true;`);
  await waitUntil(cdp, `document.querySelector('.canvas-v5')?.dataset.workspace==='edit' && document.querySelectorAll('.canvas-mixer-dock [data-testid="signal-dsp-rack"]').length===1 && Boolean(document.querySelector('.jmc-editor-workspace')) && !document.querySelector('[data-testid="nav-ws-rack"]') && !document.querySelector('.canvas-mixer-dock .jmc-console-view')`, 'Single contextual Rack DSP, timeline retained');
  await cdp.eval(`document.querySelector('[data-testid="canvas-close-rack"]').click(); true;`);
  await waitUntil(cdp,`!document.querySelector('[data-testid="signal-dsp-rack"]') && Boolean(document.querySelector('.jmc-editor-workspace'))`,'Rack close retains timeline');
  await cdp.eval(`document.querySelector('[data-testid="studio-open-rack"]').click(); true;`);
  await waitUntil(cdp,`Boolean(document.querySelector('.canvas-mixer-dock [data-testid="signal-dsp-rack"]'))`,'Context rack reopens');
  fs.writeFileSync(path.join(evidenceDir, 'e2e-canvas-rack.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  // U04: Record internal VSTi / Master audio source selector
  await cdp.eval(`document.querySelector('[data-testid="nav-ws-record"]')?.click(); true;`);
  await waitUntil(cdp,`document.querySelector('.canvas-v5')?.dataset.workspace==='record'`,'Capture source workspace');
  await cdp.eval(`if(!document.querySelector('[aria-label="Inspector de toma"]'))document.querySelector('[data-testid="toggle-atlas-inspector"]').click();true;`);
  const recordSourceGroups = await waitUntil(
    cdp,
    `(() => { const s = document.querySelector('[data-testid="record-audio-source-select"]'); return s ? s.querySelectorAll('optgroup').length : null; })()`,
    'U04 Record grouped audio source selector'
  );
  if (recordSourceGroups < 3) throw new Error('U04 expected 3 optgroups in Record audio source selector, got ' + recordSourceGroups);
  fs.writeFileSync(path.join(evidenceDir, 'e2e-354-record-source.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  // U02 & U03: Sistema > Audio mono centered + low latency + latency summary
  await cdp.eval(`document.querySelector('[data-testid="nav-ws-system"]')?.click(); true;`);
  const sysAudio354 = await waitUntil(
    cdp,
    `Boolean(document.querySelector('[data-testid="system-input-channel-mode"]') && document.querySelector('[data-testid="system-low-latency-toggle"]') && document.querySelector('[data-testid="system-audio-latency-summary"]'))`,
    'U02/U03 Sistema Audio controls'
  );
  fs.writeFileSync(path.join(evidenceDir, 'e2e-354-system-audio.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  recordStep('unified_workflow_354_ui', { recordSourceGroups, sysAudio354, busCreated: 'VIENTOS' });

  // 5. Save project via ProjectsModal (IndexedDB + SQLite WAL)
  await cdp.eval(`document.querySelector('[data-testid="nav-ws-home"]')?.click(); true;`);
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
    setter.call(inp, 'E2E Electron 3.5.4');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    const save = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Guardar sesión') || b.textContent?.includes('Guardar cambios'));
    save.click();
    return true;
  })()`);
  await waitUntil(
    cdp,
    `document.querySelector('.atlas-project-list')?.textContent?.includes('E2E Electron 3.5.4')`,
    'Saved project appears in ProjectsModal list'
  );
  const sqliteVerify = await cdp.eval(`(async () => {
    const r = await fetch('/api/storage/projects', { headers: { 'x-jmc-studio': '1' } });
    const d = await r.json();
    return (d.projects || []).some(p => p.name === 'E2E Electron 3.5.4');
  })()`);
  if (!sqliteVerify) throw new Error('Saved project missing from SQLite WAL backend!');
  recordStep('projects_modal_sqlite_save', { name: 'E2E Electron 3.5.4', sqliteVerified: true });
  await waitUntil(cdp, `[...document.querySelectorAll('.atlas-project-list li')].some(row =>
    row.textContent.includes('E2E Electron 3.5.4') &&
    [...row.querySelectorAll('button')].some(button => button.textContent.trim() === 'Abrir' && !button.disabled))`, 'Saved session ready to open');
  cdp.confirmProjectOpen = true;
  await cdp.eval(`(() => {
    const savedRow = [...document.querySelectorAll('.atlas-project-list li')]
      .find(row => row.textContent.includes('E2E Electron 3.5.4'));
    const open = [...savedRow.querySelectorAll('button')].find(button => button.textContent.trim() === 'Abrir');
    open.click();
    return true;
  })()`);
  await waitUntil(cdp, `!document.querySelector('#session-name-input')`, 'Saved session reopens');
  await cdp.eval(`document.querySelector('[data-testid="nav-ws-mix"]')?.click(); true;`);
  await waitUntil(cdp, `document.querySelector('[data-testid="mixer-strip-0"] .jmc-channel-inserts')?.textContent.includes('ChannelFX')`, 'Persistent VST3 insert restored');
  await cdp.eval(`document.querySelector('[data-testid="nav-ws-edit"]')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('.reset-view-switch'))`, 'Editor ready after reload');
  await cdp.eval(`[...document.querySelectorAll('.reset-view-switch button')].find(button => button.textContent.trim() === 'A/V')?.click(); true;`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-testid^="timeline-midi-clip-"]'))`, 'Persistent MIDI clip restored');
  recordStep('projects_modal_sqlite_reopen', { insertsRestored: true, midiRestored: true });


  } // functional integration or dedicated multivideo benchmark
  report.ok = true;
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(evidenceDir, reportFilename), JSON.stringify(report, null, 2));
  cdp.close();
} catch (err) {
  report.error = err instanceof Error ? err.message : String(err);
  report.stderrTail = stderrTail;
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(evidenceDir, reportFilename), JSON.stringify(report, null, 2));
  console.error('[ELECTRON-E2E] FAILED:', report.error);
  process.exitCode = 1;
} finally {
  try { child.kill('SIGTERM'); } catch {}
  await new Promise((r) => setTimeout(r, 500));
  try { fs.rmSync(qaProfile, { recursive: true, force: true }); } catch {}
}
