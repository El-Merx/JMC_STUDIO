import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  tileVisualFxFilters,
  validateVelocity,
  velocityDecodeArgs,
  velocityEncodePipeArgs,
} from '../server/velocity-graph.mjs';
import { nativeRenderApi } from '../server/native-render.mjs';
import { generateThumbnail, generateVideoProxy } from '../server/vision-proxies.mjs';
import { applyCubeLutToRgba, parseCubeLut } from '../src/utils/visualFx.ts';

const ff = process.env.JMC_FFMPEG || 'ffmpeg';
const fp = process.env.JMC_FFPROBE || 'ffprobe';
const available = spawnSync(ff, ['-version'], { stdio: 'ignore' }).status === 0;

test('VELOCITY II validates 4K (3840x2160), 3600s and AMF', () => {
  const spec = validateVelocity({
    width: 3840,
    height: 2160,
    fps: 30,
    count: 30 * 3600,
    videoRate: 28000000,
    audioRate: 256000,
    encoder: 'amf',
    background: '#090a0c',
    radius: 12,
    audio: 'a.wav',
    logo: null,
    tiles: [{ file: 'v.mp4', offset: 0, x: 0, y: 0, width: 3840, height: 2160, fit: 'cover', zoom: 1, mirrored: false }],
  });
  assert.equal(spec.width, 3840);
  assert.equal(spec.encoder, 'amf');
});

test('tileVisualFxFilters maps Visual FX parameters deterministically', () => {
  const filters = tileVisualFxFilters({
    enabled: true,
    brightness: 110,
    contrast: 120,
    saturation: 90,
    hue: 15,
    warmth: 20,
    sepia: 30,
    sharpness: 40,
    blur: 1.5,
  }, 720);
  assert.ok(filters.some((f) => f.startsWith('eq=')));
  assert.ok(filters.some((f) => f.startsWith('hue=')));
  assert.ok(filters.some((f) => f.startsWith('colorchannelmixer=')));
  assert.ok(filters.some((f) => f.startsWith('unsharp=')));
  assert.ok(filters.some((f) => f.startsWith('gblur=')));
  assert.deepEqual(tileVisualFxFilters({ enabled: false, brightness: 150 }), []);
});

test('Isolated VELOCITY decode->encode pipe produces verified CFR MP4 with Visual FX', { skip: !available, timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jmc-vel-pipe-'));
  try {
    const src = path.join(root, 'src.mp4');
    const wav = path.join(root, 'a.wav');
    const out = path.join(root, 'out.mp4');
    assert.equal(spawnSync(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30', '-t', '1', '-c:v', 'libx264', src]).status, 0);
    assert.equal(spawnSync(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1', '-ac', '2', '-c:a', 'pcm_f32le', wav]).status, 0);

    const spec = {
      width: 320, height: 240, fps: 30, count: 30, videoRate: 1500000, audioRate: 192000,
      encoder: 'cpu', background: '#090a0c', radius: 0, audio: wav, logo: null,
      tiles: [{ file: src, offset: 0, x: 0, y: 0, width: 320, height: 240, fit: 'cover', zoom: 1, mirrored: false, visualFx: { enabled: true, contrast: 115, warmth: 25, sharpness: 30 } }],
    };
    const decArgs = velocityDecodeArgs(spec, null);
    const encArgs = velocityEncodePipeArgs(spec, out);
    // Security invariant: encode stage only reads rawvideo pipe:0 + local wav, never user mp4
    assert.ok(!encArgs.includes(src));
    assert.ok(encArgs.includes('pipe:0'));

    const dec = spawn(ff, decArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    const enc = spawn(ff, encArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
    const decClose = new Promise((res, rej) => dec.on('close', (c) => (c === 0 ? res() : rej(new Error(`dec ${c}`)))));
    const encClose = new Promise((res, rej) => enc.on('close', (c) => (c === 0 ? res() : rej(new Error(`enc ${c}`)))));
    await Promise.all([pipeline(dec.stdout, enc.stdin), decClose, encClose]);

    const probe = JSON.parse(spawnSync(fp, ['-v', 'error', '-show_entries', 'stream=codec_type,width,height,nb_frames', '-of', 'json', out], { encoding: 'utf8' }).stdout);
    const v = probe.streams.find((s) => s.codec_type === 'video');
    assert.equal(v.width, 320);
    assert.equal(Number(v.nb_frames), 30);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('FLAC export endpoint + VISION proxy/thumbnail generation', { skip: !available, timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jmc-flac-vision-'));
  const api = nativeRenderApi(path.join(root, 'jobs'));
  const server = http.createServer((req, res) =>
    api.handle(req, res, new URL(req.url, 'http://localhost')).catch((e) => {
      res.writeHead(e.statusCode || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: e.message }));
    })
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const wav = path.join(root, 'in.wav');
    const vid = path.join(root, 'in.mp4');
    assert.equal(spawnSync(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1', '-ac', '2', '-c:a', 'pcm_s24le', wav]).status, 0);
    assert.equal(spawnSync(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-t', '1', '-c:v', 'libx264', vid]).status, 0);

    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/native-render/flac`, {
      method: 'POST',
      body: await readFile(wav),
    });
    assert.equal(res.status, 200);
    const flacBuf = Buffer.from(await res.arrayBuffer());
    assert.equal(flacBuf.subarray(0, 4).toString('ascii'), 'fLaC');

    const proxy = await generateVideoProxy(vid, { cacheDir: path.join(root, 'cache'), maxHeight: 480 });
    assert.equal(proxy.cached, false);
    const proxy2 = await generateVideoProxy(vid, { cacheDir: path.join(root, 'cache'), maxHeight: 480 });
    assert.equal(proxy2.cached, true);
    const thumb = await generateThumbnail(vid, { cacheDir: path.join(root, 'cache'), atSec: 0.2, width: 240 });
    assert.ok(thumb.bytes > 200);
  } finally {
    await api.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(root, { recursive: true, force: true });
  }
});

test('.cube 3D LUT parser and trilinear applier', () => {
  const cube = [
    'TITLE "Invert"',
    'LUT_3D_SIZE 2',
    '1.0 1.0 1.0', '0.0 1.0 1.0',
    '1.0 0.0 1.0', '0.0 0.0 1.0',
    '1.0 1.0 0.0', '0.0 1.0 0.0',
    '1.0 0.0 0.0', '0.0 0.0 0.0',
  ].join('\n');
  const lut = parseCubeLut(cube);
  assert.equal(lut.title, 'Invert');
  assert.equal(lut.size, 2);
  const px = new Uint8ClampedArray([255, 0, 128, 255]);
  applyCubeLutToRgba(px, lut, 1);
  assert.equal(px[0], 0);
  assert.equal(px[1], 255);
  assert.ok(Math.abs(px[2] - 127) <= 1);
  assert.equal(px[3], 255);
});
