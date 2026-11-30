import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  StorageEngine,
  BUILTIN_SESSION_TEMPLATES,
  buildDeterministicZip,
  parseSafeZip,
  encodeFloat32Interleaved,
  decodeFloat32Interleaved,
  encodePcm24Interleaved,
  decodePcm24Interleaved,
  sha256Hex,
} from '../server/storage-engine.mjs';

function tmpEngine() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-storage-'));
  const engine = new StorageEngine({ libraryDir: path.join(dir, 'lib') });
  return { dir, engine };
}

test('WAL + FULL sync + foreign keys are active', () => {
  const { dir, engine } = tmpEngine();
  try {
    const p = engine.getPragmas();
    assert.equal(String(p.journalMode).toLowerCase(), 'wal');
    assert.equal(Number(p.foreignKeys), 1);
    assert.equal(Number(p.synchronous), 2);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('built-in templates seeded and instantiable', () => {
  const { dir, engine } = tmpEngine();
  try {
    const list = engine.listTemplates();
    assert.ok(list.length >= BUILTIN_SESSION_TEMPLATES.length);
    assert.ok(list.length >= 6);
    const project = engine.instantiateTemplate(list[0].id ?? list[0].templateId);
    assert.ok(project);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('save / version / restore / duplicate / delete project', () => {
  const { dir, engine } = tmpEngine();
  try {
    const saved = engine.saveProject({ id: 'p1', name: 'Uno', bpm: 100, tracks: [] }, {});
    assert.equal(saved.id ?? 'p1', 'p1');
    engine.saveProject({ id: 'p1', name: 'Uno v2', bpm: 101, tracks: [] }, { versionLabel: 'v2' });
    const versions = engine.listProjectVersions('p1');
    assert.ok(versions.length >= 2, 'two versions kept');
    const got = engine.getProject('p1');
    assert.equal(got.name, 'Uno v2');
    const dup = engine.duplicateProject('p1', 'Copia');
    assert.notEqual(dup.id, 'p1');
    assert.equal(engine.listProjects().length, 2);
    engine.updateProjectMetadata('p1', { favorite: true, tags: ['demo', 'voz'], folder: 'Álbum' });
    assert.equal(engine.listProjects({ favoriteOnly: true }).length, 1);
    assert.ok(engine.listTags().length >= 2);
    engine.deleteProject('p1');
    assert.equal(engine.listProjects().length, 1);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('media dedup by SHA-256, integrity detects missing, relink fixes it', () => {
  const { dir, engine } = tmpEngine();
  try {
    const bytes = Buffer.from('JMC-media-' + 'x'.repeat(4096));
    engine.saveProject(
      { id: 'pm', name: 'Media', tracks: [{ id: 1, name: 'T1' }] },
      { mediaFiles: [{ buffer: bytes, trackId: 1, originalName: 'a.webm', mimeType: 'video/webm' }] }
    );
    const again = engine.ingestMediaAsset({ buffer: bytes, originalName: 'b.webm', mimeType: 'video/webm' });
    assert.equal(again.sha256, sha256Hex(bytes));
    assert.equal(engine.verifyProjectIntegrity('pm').healthy, true);

    const proj = engine.getProject('pm');
    const asset = proj.mediaAssets[0];
    const abs = path.join(engine.mediaDir, ...asset.relPath.split('/'));
    fs.rmSync(abs);
    const broken = engine.verifyProjectIntegrity('pm');
    assert.equal(broken.healthy, false);
    assert.equal(broken.missing.length, 1);

    engine.relocateMissingMedia('pm', asset.assetId, bytes);
    assert.equal(engine.verifyProjectIntegrity('pm').healthy, true);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('.jmcp portable bundle round-trips into a second library', () => {
  const a = tmpEngine();
  const b = tmpEngine();
  try {
    const bytes = Buffer.from('bundle-media-' + 'y'.repeat(2048));
    a.engine.saveProject(
      { id: 'pb', name: 'Portable', tracks: [{ id: 1 }] },
      { mediaFiles: [{ buffer: bytes, trackId: 1, originalName: 'm.webm', mimeType: 'video/webm' }] }
    );
    const zip = a.engine.exportPortableBundle('pb');
    assert.ok(Buffer.isBuffer(zip) || zip instanceof Uint8Array);
    const zbuf = Buffer.from(zip.buffer ? zip : zip);
    const imported = b.engine.importPortableBundle(zbuf, {});
    assert.ok(imported);
    const ids = b.engine.listProjects().map((p) => p.id);
    assert.equal(ids.length, 1);
    assert.equal(b.engine.verifyProjectIntegrity(ids[0]).healthy, true);
  } finally {
    a.engine.close();
    b.engine.close();
    fs.rmSync(a.dir, { recursive: true, force: true });
    fs.rmSync(b.dir, { recursive: true, force: true });
  }
});

test('zip parser rejects path traversal and zip bombs', () => {
  assert.throws(() => buildDeterministicZip([{ path: '../evil.txt', data: Buffer.from('x') }]));
  const forged = Buffer.from(buildDeterministicZip([{ path: 'aa/evil.txt', data: Buffer.from('x') }]));
  let idx = 0;
  const needle = Buffer.from('aa/evil.txt');
  while ((idx = forged.indexOf(needle, idx)) !== -1) {
    Buffer.from('../evil.txt').copy(forged, idx);
    idx += needle.length;
  }
  assert.throws(() => parseSafeZip(forged));
  const ok = buildDeterministicZip([{ path: 'a.txt', data: Buffer.from('hello') }]);
  const m = parseSafeZip(ok);
  assert.equal(Buffer.from(m.get('a.txt')).toString(), 'hello');
  assert.throws(() => parseSafeZip(ok, 2));
});

test('PCM codecs round-trip', () => {
  const ch = [new Float32Array([0, 0.5, -0.5, 1]), new Float32Array([0.25, -0.25, 0, -1])];
  const f = decodeFloat32Interleaved(encodeFloat32Interleaved(ch), 2);
  assert.deepEqual(Array.from(f[0]), Array.from(ch[0]));
  const p = decodePcm24Interleaved(encodePcm24Interleaved(ch), 2);
  for (let i = 0; i < 4; i++) assert.ok(Math.abs(p[1][i] - ch[1][i]) < 1e-5);
});

test('60-minute segmented PCM stream: bounded writes, range read, peaks', () => {
  const { dir, engine } = tmpEngine();
  try {
    const sr = 8000; // keep CI light; 4 s blocks => 900 blocks == 3600 s
    const s = engine.createPcmStream({ sampleRate: sr, channels: 1, blockDurationSec: 4 });
    const id = s.streamId ?? s.id ?? s.stream_id;
    const blockFrames = sr * 4;
    const blocks = 900;
    const block = new Float32Array(blockFrames);
    for (let i = 0; i < blockFrames; i++) block[i] = Math.sin((i / sr) * 2 * Math.PI * 220) * 0.5;
    const rssBefore = process.memoryUsage().rss;
    for (let c = 0; c < blocks; c++) engine.writePcmStreamChunk(id, c, [block]);
    const grew = process.memoryUsage().rss - rssBefore;
    assert.ok(grew < 512 * 1024 * 1024, `rss growth bounded (${grew})`);
    const info = engine.getPcmStreamInfo(id);
    assert.ok(info);
    const range = engine.readPcmStreamRange(id, blockFrames * 450 - 10, 20);
    assert.ok(range);
    const peaks = engine.getPcmStreamPeaks(id, 512);
    assert.ok(peaks);
    engine.finalizePcmStream(id);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
