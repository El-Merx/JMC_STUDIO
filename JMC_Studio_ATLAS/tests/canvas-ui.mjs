import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const base = process.env.JMC_CANVAS_URL ?? 'http://127.0.0.1:13011';
const debug = process.env.JMC_CANVAS_CDP ?? 'http://127.0.0.1:13119';
const page = await fetch(`${debug}/json/new?about:blank`, {method: 'PUT'}).then(response => response.json());
assert.ok(page, 'A disposable Chromium CDP tab is required');
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', reject, { once: true });
});
const pending = new Map();
const errors = [];
let sequence = 0;
let acceptTakeDelete = false;
socket.addEventListener('message', ({data}) => {
  const message = JSON.parse(data);
  if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails);
  if (message.method === 'Page.javascriptDialogOpening' && acceptTakeDelete && message.params.type === 'confirm') {
    acceptTakeDelete = false;
    void send('Page.handleJavaScriptDialog', {accept: true});
  }
  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  if (message.error) request.reject(new Error(message.error.message));
  else request.resolve(message.result);
});
function send(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    pending.set(id, {resolve, reject});
    socket.send(JSON.stringify({id, method, params}));
  });
}
async function evaluate(expression) {
  const reply = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true, userGesture: true});
  assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails));
  return reply.result.value;
}
async function wait(expression, description) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await evaluate(expression);
    if (value) return value;
    await delay(60);
  }
  assert.fail(description);
}
const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const view = async name => {
  await click(`[data-testid="nav-ws-${name}"]`);
  await wait(`document.querySelector('.canvas-v5')?.dataset.workspace === '${name}'`, name);
};
const edit = async name => {
  await evaluate(`[...document.querySelectorAll('.reset-view-switch button')].find(button => button.textContent === '${name}').click()`);
};
try {
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Storage.clearDataForOrigin', {origin: new URL(base).origin, storageTypes: 'all'});
  await send('Page.navigate', {url: base});
  await wait('document.querySelector(".canvas-v5") !== null', 'React did not mount');
  for (const [width, height, deviceScaleFactor] of [[1366,768,1],[1093,614,1.25],[911,512,1.5]]) {
    await send('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor,mobile:false});
    const geometry = await wait(`(() => {
      const rect = selector => document.querySelector(selector)?.getBoundingClientRect();
      const top=rect('.canvas-header'), title=rect('[data-testid=atlas-title-bar]'), rail=rect('.canvas-rail'), deck=rect('.canvas-transport'), main=rect('.atlas-shell-body');
      if (!top||!title||!rail||!deck||!main||innerWidth!==${width}) return null;
      const control = [...document.querySelectorAll('.canvas-transport button')].find(node => node.getAttribute('aria-label')?.startsWith('Reproducir'));
      const r = control?.getBoundingClientRect();
      return {top:top.top, title:title.height, header:top.height, rail:rail.right, main:main.left, floor:main.bottom, transport:deck.top,
              bottom: deck.bottom, play: r ? r.width > 18 && r.right <= innerWidth : false, width:main.width};
    })()`, `layout at ${width}`);
    assert.ok(geometry.rail <= geometry.main + 1 && geometry.floor <= geometry.transport + 2, JSON.stringify(geometry));
    assert.ok(geometry.top === 0 && geometry.header === 48 && geometry.title >= 47 && geometry.bottom <= height && geometry.play && geometry.width > 600, JSON.stringify(geometry));
    console.log('Canvas geometry',width,height,deviceScaleFactor,geometry);
  }
  await send('Emulation.setDeviceMetricsOverride', {width:1366,height:768,deviceScaleFactor:1,mobile:false});
  await view('record');
  await evaluate(`if(!document.querySelector('[aria-label="Inspector de toma"]'))document.querySelector('[data-testid="toggle-atlas-inspector"]').click()`);
  await wait('document.querySelector(`[aria-label="Inspector de toma"]`) !== null', 'Capture inspector missing');
  const armed = await evaluate('document.querySelector(`[data-armed="true"]`)?.dataset.testid');
  await click('[data-testid="video-tile-1"] .canvas-select-take');
  assert.equal(await evaluate('document.querySelector(`[data-armed="true"]`)?.dataset.testid'), armed);
  assert.equal(await evaluate('document.querySelector(`[aria-label="Cámara seleccionada"]`).value'), '1');
  assert.equal(await evaluate('document.querySelectorAll(".flagship-rec-dock").length'), 0);
  await click('[data-testid="canvas-toggle-mixer"]');
  await wait('document.querySelectorAll(`.canvas-mixer-dock [data-testid="signal-console"]`).length === 1', 'Canvas mixer did not dock');
  assert.equal(await evaluate('document.querySelector(".canvas-v5").dataset.workspace'), 'record');
  await click('[data-testid="canvas-toggle-mixer"]');
  await evaluate('void (window.__canvasStage = document.querySelector(`[data-testid="multitrack-stage"]`))');
  if (process.env.JMC_CANVAS_FIXTURE) {
    const {root} = await send('DOM.getDocument');
    const {nodeId} = await send('DOM.querySelector', {nodeId: root.nodeId, selector: '[data-testid="video-tile-0"] input[type=file]'});
    assert.ok(nodeId);
    await send('DOM.setFileInputFiles', {nodeId, files: [process.env.JMC_CANVAS_FIXTURE]});
    await wait('Boolean(document.querySelector(`[data-testid="video-tile-0"][data-has-take="true"] video`))', 'Fixture video did not load');
    await evaluate('void (window.__canvasVideo = document.querySelector(`[data-testid="video-tile-0"] video`))');
    const rehearsalOptions = await evaluate(`[...document.querySelector('[aria-label="Preconteo de ensayo"]').options].map(option => option.value)`);
    assert.deepEqual(rehearsalOptions, ['off', 'countdown_321', '1_bar', '2_bars']);
    const recordingCountIn = await evaluate(`document.querySelector('[aria-label="Preconteo de grabación de toma"]').value`);
    await evaluate(`(() => {
      const control = document.querySelector('[aria-label="Preconteo de ensayo"]');
      control.value = 'countdown_321';
      control.dispatchEvent(new Event('change', {bubbles: true}));
    })()`);
    assert.equal(await evaluate(`document.querySelector('[aria-label="Preconteo de grabación de toma"]').value`), recordingCountIn);
    await click('.canvas-transport button[aria-label^="Reproducir"]');
    await wait(`Boolean(document.querySelector('output[aria-label="Pulso del preconteo de ensayo"]'))`, 'Rehearsal countdown did not run');
    assert.equal(await evaluate(`document.querySelector('.canvas-v5').dataset.transport`), 'stopped');
    const start = await wait('window.__canvasVideo.currentTime > 0.15 && window.__canvasVideo.currentTime', 'Fixture never started');
    await view('mix');
    await wait(`window.__canvasVideo.currentTime > ${start + .15}`, 'Media clock did not advance after leaving Canvas');
    await view('record');
    assert.equal(await evaluate('window.__canvasVideo === document.querySelector(`[data-testid="video-tile-0"] video`)'), true);
    await click('.canvas-transport button[aria-label^="Detener"]');
  }
  await view('edit');
  await edit('Audio');
  await wait('Boolean(document.querySelector(".jmc-editor-workspace")) && document.querySelector(".jmc-stage").hidden', 'Audio-only edit');
  await edit('A/V');
  await wait('!document.querySelector(".jmc-stage").hidden && Boolean(document.querySelector(".jmc-editor-workspace"))', 'Linked A/V edit');
  assert.equal(await evaluate(`document.querySelector('.jmc-stage').getBoundingClientRect().bottom <= document.querySelector('.jmc-editor-workspace').getBoundingClientRect().top + 2`), true);
  const monitorHeight = await evaluate(`document.querySelector('.jmc-stage').getBoundingClientRect().height`);
  await evaluate(`document.querySelector('[aria-label="Ajustar vista previa"]').dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown', bubbles:true}))`);
  await wait(`document.querySelector('.jmc-stage').getBoundingClientRect().height > ${monitorHeight}`, 'Keyboard did not resize the A/V monitor');
  await edit('Video');
  await wait('!document.querySelector(".jmc-stage").hidden && !document.querySelector(".jmc-editor-workspace")', 'Video-only edit');
  assert.equal(await evaluate('window.__canvasStage === document.querySelector(`[data-testid="multitrack-stage"]`)'), true);
  if (process.env.JMC_CANVAS_FIXTURE) {
    await view('record');
    await click('[data-testid="video-tile-0"] .canvas-select-take');
    acceptTakeDelete = true;
    await evaluate(`[...document.querySelectorAll('[aria-label="Inspector de toma"] button')].find(button => button.textContent === 'Eliminar').click()`);
    await wait(`document.querySelector('[data-testid="video-tile-0"]').dataset.hasTake === 'false'`, 'Selected take was not removed');
    assert.equal(await evaluate(`document.querySelector('.canvas-transport button[aria-label^="Reproducir"]').disabled`), true);
    assert.equal(acceptTakeDelete, false);
    console.log('Optional rehearsal and confirmed take deletion passed.');
  }
  await view('mix');
  await wait('document.querySelectorAll(`[data-testid="signal-console"]`).length === 1', 'Single mixer');
  await click('[data-testid="toggle-atlas-inspector"]');
  await wait('document.querySelectorAll(`[aria-label="Inspector de mezcla"]`).length === 1', 'Single contextual mixer inspector');
  await click('[aria-label="Cerrar inspector de mezcla"]');
  await wait('!document.querySelector(`[aria-label="Inspector de mezcla"]`)', 'Mixer inspector remained mounted');
  await click('[data-testid="status-toggle-trace"]');
  await wait('Boolean(document.querySelector(`[data-testid="signal-trace-panel"]`))', 'SIGNAL TRACE did not open in Mezcla');
  assert.equal(await evaluate('document.querySelectorAll(`[data-testid="dock-tab-mixer_quick"]`).length'), 0);
  await click('[data-testid="status-toggle-trace"]');
  await wait('!document.querySelector(`[data-testid="signal-trace-panel"]`)', 'SIGNAL TRACE remained mounted');

  await click('[data-testid="mixer-add-instrument"]');
  await wait('Boolean(document.querySelector(`[data-signal-kind="midi"]`))', 'New instrument channel missing');
  await click('[data-signal-kind="midi"]');
  const listInstruments = () => evaluate(`fetch('/api/vst3/instances', {headers: {'x-jmc-studio': '1'}})
    .then(response => response.json()).then(data => data.instances.filter(instance => instance.instrument).map(instance => instance.instanceId).sort())`);
  let instrumentId;
  if (process.env.JMC_CANVAS_VST3 === '1') {
    const originalIds = await listInstruments();
    await evaluate('localStorage.setItem("jmc.atlas.autoOpenPluginGui", "false")');
    await click('[data-testid="toggle-atlas-browser"]');
    await click('[data-testid="browser-rescan-vst3"]');
    await evaluate(`[...document.querySelectorAll('[data-testid="atlas-browser-dock"] button')].find(node => node.textContent === 'VSTi').click()`);
    const polySynth = '[data-testid^="browser-vsti-"][data-testid*="PolySynth"] button[title^="Asignar"]';
    await wait(`Boolean(document.querySelector(${JSON.stringify(polySynth)}))`, 'Reference PolySynth missing from catalog');
    await click(polySynth);
    instrumentId = await wait(`fetch('/api/vst3/instances', {headers: {'x-jmc-studio': '1'}})
      .then(response => response.json()).then(data => data.instances.find(instance => instance.instrument && !${JSON.stringify(originalIds)}.includes(instance.instanceId))?.instanceId)`, 'Real VSTi instance not created');
    await click('[data-testid="mixer-strip-0"]');
    await evaluate(`[...document.querySelectorAll('[data-testid="atlas-browser-dock"] button')].find(node => node.textContent === 'FX').click()`);
    await evaluate(`[...document.querySelectorAll('[data-testid*="ChannelFX"][data-testid^="browser-vst3-"] button')].find(node => node.textContent.trim() === '+').click()`);
    await wait(`document.querySelector('[data-testid="mixer-strip-0"] .jmc-channel-inserts')?.textContent.includes('ChannelFX')`, 'Browser FX was not inserted into the selected channel');
    await click('[data-signal-kind="midi"]');
  }
  await view('mix');
  await evaluate(`(() => {const b=document.querySelector('[data-testid="toggle-dsp-rack"]');if(b.getAttribute('aria-pressed')!=='true')b.click()})()`);
  await wait('Boolean(document.querySelector(`[data-testid="signal-dsp-rack"]`) && document.querySelector(".jmc-console-view"))', 'Contextual rack');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-testid=nav-ws-rack]"))'),false);
  const defaultCount = await evaluate("document.querySelectorAll('.canvas-context-rack .flagship-dsp-device').length");
  assert.equal(defaultCount, 7, 'New instrument strip starts with the seven native processors');
  const eqKnobs = await evaluate(`[...document.querySelectorAll('.canvas-context-rack .flagship-dsp-device')].find(n=>n.querySelector('header strong')?.textContent==='Parametric EQ').querySelectorAll('[role=slider]').length`);
  assert.equal(eqKnobs,8,'All seven EQ controls and dry/wet must be available');
  const reverb = `.canvas-context-rack [aria-label="roomSize · Algorithmic Reverb"]`;
  const room = await evaluate(`(() => {const n=document.querySelector(${JSON.stringify(reverb)});return [n.getAttribute('aria-valuemin'),n.getAttribute('aria-valuemax')]})()`);
  assert.deepEqual(room,['0.1','0.98'],'Reverb uses the catalog range');
  await evaluate(`document.querySelector(${JSON.stringify(reverb)}).dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}))`);
  await wait(`document.querySelector(${JSON.stringify(reverb)}).getAttribute('aria-valuenow')==='0.98'`,'Reverb knob writes real channel parameter');
  const mixKnob = `.canvas-context-rack [aria-label="dryWet · Algorithmic Reverb"]`;
  await evaluate(`document.querySelector(${JSON.stringify(mixKnob)}).dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true,cancelable:true}))`);
  await wait(`document.querySelector(${JSON.stringify(mixKnob)}).getAttribute('aria-valuenow')==='0'`,'Reverb wet setting changes');
  await evaluate(`document.querySelector(${JSON.stringify(reverb)}).closest('.canvas-dsp-editor').querySelector('button').click()`);
  await wait(`document.querySelector(${JSON.stringify(reverb)}).getAttribute('aria-valuenow')==='0.6' && document.querySelector(${JSON.stringify(mixKnob)}).getAttribute('aria-valuenow')==='30'`,'Reverb defaults restored');
  for (const option of [1, 2]) {
    await evaluate(`(() => {
      const field = document.querySelector('[data-testid="canvas-add-dsp"]');
      field.selectedIndex = ${option};
      field.dispatchEvent(new Event('change', {bubbles: true}));
    })()`);
    await wait(`document.querySelectorAll('.canvas-context-rack .flagship-dsp-device').length === ${defaultCount + option}`, 'DSP insert was not added');
  }
  const labels = () => evaluate('[...document.querySelectorAll(".canvas-context-rack .flagship-dsp-device header strong")].map(node => node.textContent)');
  const chain = await labels();
  assert.equal(chain.length, defaultCount + 2);
  await click('.canvas-insert-actions button[aria-label$="a la derecha"]');
  const reordered = [chain[1], chain[0], ...chain.slice(2)];
  assert.deepEqual(await labels(), reordered);
  await click('[data-testid="canvas-close-rack"]');
  await wait('!document.querySelector("[data-testid=signal-dsp-rack]")','Rack closed');
  await click('[data-testid="toggle-dsp-rack"]');
  await wait('Boolean(document.querySelector("[data-testid=signal-dsp-rack]"))','Rack reopened');
  assert.deepEqual(await labels(), reordered);
  if (instrumentId) {
    await wait(`[...document.querySelectorAll('[data-testid="canvas-add-vst3"] option')].some(node => node.textContent.includes('ChannelFX'))`, 'Reference FX missing from the shared catalog');
    await evaluate(`(() => {
      const field = document.querySelector('[data-testid="canvas-add-vst3"]');
      field.value = [...field.options].find(node => node.textContent.includes('ChannelFX')).value;
      field.dispatchEvent(new Event('change', {bubbles: true}));
    })()`);
    await wait(`document.querySelectorAll('.canvas-context-rack .flagship-dsp-device').length === ${chain.length + 1}`, 'VST3 effect was not added');
    await evaluate(`[...document.querySelectorAll('.flagship-dsp-device')].find(node => node.textContent.includes('ChannelFX'))
      .querySelector('.canvas-insert-actions button:last-child').click()`);
    await wait(`document.querySelectorAll('.canvas-context-rack .flagship-dsp-device').length === ${chain.length}`, 'VST3 effect was not removed');
    assert.ok((await listInstruments()).includes(instrumentId));
    console.log('Reference VSTi instance retained after DSP operations and workspace switches.');
  }
  await view('piano');
  await wait('document.querySelectorAll(`[data-testid="midi-piano-roll-modal"]`).length === 1', 'Dedicated Piano Roll');
  await click('[data-testid="piano-roll-add-note"]');
  await wait('document.querySelector(`[data-testid="midi-piano-roll-modal"] h2 + p`).textContent.includes("1 notas")', 'MIDI note was not added');
  await click('[data-testid="toggle-atlas-inspector"]');
  await wait('Boolean(document.querySelector(`[aria-label="Inspector de notas"] input`))', 'Note inspector did not expose selected note fields');
  await click('[data-testid="piano-roll-undo"]');
  await wait('document.querySelector(`[data-testid="midi-piano-roll-modal"] h2 + p`).textContent.includes("0 notas")', 'MIDI undo failed');
  if (process.env.JMC_CANVAS_MULTI === '1') {
    assert.ok(process.env.JMC_CANVAS_FIXTURE, 'The multi-camera benchmark requires a fixture.');
    await view('record');
    await evaluate(`(() => {
      const control = document.querySelector('[aria-label="Preconteo de ensayo"]');
      control.value = 'off';
      control.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const sampleMs = Number(process.env.JMC_CANVAS_SAMPLE_MS || 2500);
    const repetitions = Number(process.env.JMC_CANVAS_REPETITIONS || 1);
    assert.ok(Number.isInteger(sampleMs) && sampleMs>=2500 && sampleMs<=60000,'Invalid benchmark sample length');
    assert.ok(Number.isInteger(repetitions) && repetitions>=1 && repetitions<=5,'Invalid benchmark repetitions');
    for (const count of [4, 8]) {
      await click(`button[aria-label="Plantilla de ${count} cuadros"]`);
      await wait(`document.querySelector('[data-testid="multitrack-stage"]').dataset.template === '${count}'`, 'Missing camera grid');
      for (let index = 0; index < count; index++) {
        const tile = `[data-testid="video-tile-${index}"]`;
        const { root } = await send('DOM.getDocument');
        const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: `${tile} input[type=file]` });
        assert.ok(nodeId);
        await send('DOM.setFileInputFiles', { nodeId, files: [process.env.JMC_CANVAS_FIXTURE] });
        await wait(`document.querySelector('${tile}').dataset.hasTake === 'true'`, 'Camera fixture did not load');
      }
      for(let repetition=1;repetition<=repetitions;repetition++){
      await click('.canvas-transport button[aria-label^="Reproducir"]');
      await wait(`[...document.querySelectorAll('[data-testid="multitrack-stage"] video')]
        .filter(video => !video.paused && video.currentTime > 0.15).length === ${count}`, 'Not all cameras started playback');
      const remaining = await evaluate(`Math.min(...[...document.querySelectorAll('[data-testid="multitrack-stage"] video')].map(v=>v.duration-v.currentTime))`);
      assert.ok(remaining>sampleMs/1000+.2,'Fixture too short for the requested continuous playback sample');
      const metrics = await evaluate(`new Promise(resolve => {
        const videos = [...document.querySelectorAll('[data-testid="multitrack-stage"] video')];
        const seeks = [];
        const onSeek = () => seeks.push(performance.now());
        videos.forEach(video => video.addEventListener('seeking', onSeek));
        window.JMCOrigin.createBenchmark(metrics => {
          videos.forEach(video => video.removeEventListener('seeking', onSeek));
          resolve({ ...metrics, seeks: seeks.length });
        }, ${sampleMs});
      })`);
      assert.equal(metrics.videos.length, count);
      assert.ok(metrics.videos.every(video => video.frames > 0 && !video.counterReset));
      assert.equal(metrics.visibilityChanges,0);
      assert.equal(metrics.profileChanged,false);
      console.log(JSON.stringify({ concurrentVideos: count, repetition, requestedSampleMs:sampleMs, ...metrics }));
      await click('.canvas-transport button[aria-label^="Detener"]');
      await wait(`document.querySelector('.canvas-v5').dataset.transport==='stopped'`,'Benchmark stop did not settle');
      }
    }
  }
  assert.deepEqual(errors, []);
  console.log('Canvas navigation and mount continuity passed.');
} finally {
  socket.close();
  await fetch(`${debug}/json/close/${page.id}`);
}
