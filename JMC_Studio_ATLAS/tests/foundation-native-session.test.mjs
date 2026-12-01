import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { signalCoreApi } from '../server/signal-core-api.mjs';

function fakeRecording(options, { confirm = true } = {}) {
  const handle = new EventEmitter();
  let finish;
  handle.done = new Promise(resolve => { finish = resolve; });
  handle.stop = () => { finish({ ok: true, files: [] }); return handle.done; };
  handle.kill = () => finish({ ok: false, error: 'killed' });
  if (confirm) setImmediate(() => handle.emit('started', { event: 'started', ok: true, backend: options.backend + ':fixture', sampleRate: 44100, blockFrames: 256, deviceChannels: 2, outputChannels: 0 }));
  return handle;
}
async function withServer(record, fn) {
  const api = signalCoreApi({ record, startupTimeoutMs: 50 });
  const server = http.createServer((req, res) => void api.handle(req, res, new URL(req.url, 'http://localhost')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = async (suffix, body) => {
    const res = await fetch(base + '/api/signal/record/' + suffix, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try { await fn(post, api); }
  finally { await api.close(); await new Promise(resolve => server.close(resolve)); }
}

test('Native session reserves device exactly once and returns requested vs negotiated configuration', async () => {
  const calls = [];
  await withServer(options => { calls.push(options); return fakeRecording(options); }, async (post) => {
    const input = { backend: 'asio', arm: [0,1], sampleRate: 48000, block: 128 };
    const results = await Promise.all([post('start',input),post('start',input)]);
    assert.deepEqual(results.map(x=>x.status).sort(),[201,409]);
    assert.equal(calls.length,1);
    assert.equal(calls[0].block,128);
    const ready = results.find(x=>x.status===201).body;
    assert.equal(ready.requestedSampleRate,48000);
    assert.equal(ready.sampleRate,44100);
    assert.equal(ready.requestedBlockFrames,128);
    assert.equal(ready.blockFrames,256);
    assert.equal(ready.state,'recording');
    const stopped = await post(ready.sessionId+'/stop',{});
    assert.equal(stopped.body.ok,true);
  });
});

test('Native session rejects invalid selection and never claims recording before driver confirmation', async () => {
  let calls=0;
  await withServer(options => { calls++; return fakeRecording(options,{confirm:false}); }, async (post,api) => {
    const invalid = await post('start',{backend:'invalid'});
    assert.equal(invalid.status,400);
    assert.equal(calls,0);
    const invalidArm = await post('start',{backend:'asio',arm:[-1,0]});
    assert.equal(invalidArm.status,400);
    assert.equal(calls,0);
    const missing = await post('start',{backend:'asio',arm:[0]});
    assert.equal(missing.status,400);
    assert.equal(missing.body.ok,false);
    assert.equal(api.active(),false);
  });
});
