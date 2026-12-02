/**
 * Fase 1 — Verification tests for P0/P1 stabilization fixes:
 *  - Zero fs.writeSync in signal-live-engine.mjs + async dry WAV writer
 *  - Per-track inFlightTracks in signal-live-ws.mjs
 *  - Loopback state reset & full inputTapsList restore in atlas-device-manager.mjs
 *  - SPLASH_MS=1200 & clean before-quit shutdown in desktop/main.cjs
 *  - Content-Disposition sanitization in storage-engine.mjs
 *  - flac-XXXXXX cleanup in atlas-jobs.mjs
 *  - Version synchronization from version.json
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanAtlasJobs, createAtlasJobDirectory } from '../server/atlas-jobs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

test('Fase 1: zero fs.writeSync in signal-live-engine.mjs audio loop and strict routeBudgetMs', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/signal-live-engine.mjs'), 'utf8');
  assert.equal(/writeSync\s*\(/.test(src), false, 'signal-live-engine.mjs must not call fs.writeSync');
  assert.match(src, /const FLUSH_BYTES = 131072;/, 'dry WAV writer must use 128 KB FLUSH_BYTES accumulator');
  assert.match(src, /await s\.dryWriter\.finalize\(\)/, 'stopMonitorSession must await dryWriter.finalize()');
  assert.match(
    src,
    /const routeBudgetMs = Math\.max\(4, Math\.min\(24, Math\.ceil\(blockPeriodMs \* 1\.5\)\)\);/,
    'routeBudgetMs must be strictly bounded to 4..24 ms'
  );
  assert.equal(/const silent = new Float32Array\(frames\);/.test(src), false, 'renderMidiRouteBlock must reuse scratchSilent');
  assert.equal(/const pcmBuf = Buffer\.allocUnsafe\(frames \* 8\);/.test(src), false, 'renderRealtimeMasterBlock must reuse scratchPcmBuf');
});

test('Fase 1: signal-live-ws.mjs uses per-track inFlightTracks Set', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/signal-live-ws.mjs'), 'utf8');
  assert.equal(/inFlightMonitor/.test(src), false, 'global inFlightMonitor boolean must be removed');
  assert.match(src, /inFlightTracks:\s*new Set\(\)/, 'client must track inFlightTracks per trackId');
  assert.match(src, /client\.inFlightTracks\.has\(trackKey\)/);
  assert.match(src, /client\.inFlightTracks\.add\(trackKey\)/);
  assert.match(src, /client\.inFlightTracks\.delete\(trackKey\)/);
});

test('Fase 1: atlas-device-manager.mjs resets loopback before pulse and restores full inputTapsList', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/atlas-device-manager.mjs'), 'utf8');
  assert.match(
    src,
    /activeInfo\.loopback\s*=\s*\{\s*running:\s*true,\s*completed:\s*false,\s*measuredSamples:\s*-1,\s*measuredMs:\s*-1,\s*measuredPeak:\s*0\s*\}/
  );
  assert.match(src, /if \(inputTapsList\.length > 0\)\s*\{\s*sendCommand\(\{\s*cmd:\s*'set_input_taps',\s*taps:\s*inputTapsList\s*\}\);/);
});

test('Fase 1: cleanAtlasJobs removes expired flac-XXXXXX directories from dead owners', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-flac-clean-'));
  try {
    const dir = await createAtlasJobDirectory(tmp, 'flac-');
    // Backdate created timestamp by 2 days
    const marker = path.join(dir, '.atlas-owner.json');
    await fsp.writeFile(marker, JSON.stringify({ pid: 999999, created: Date.now() - 2 * 86400000 }));
    const removed = await cleanAtlasJobs(tmp, Date.now(), () => false);
    assert.equal(removed, 1);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('Fase 1: storage-engine.mjs sanitizes Content-Disposition filename', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/storage-engine.mjs'), 'utf8');
  assert.match(src, /replace\(\/\[\^a-zA-Z0-9_-\]\/g,\s*'_'\)/);
});

test('Fase 1: desktop/main.cjs uses 1200ms splash and awaits shutdown() up to 2500ms on before-quit', () => {
  const src = fs.readFileSync(path.join(ROOT, 'desktop/main.cjs'), 'utf8');
  assert.match(src, /SPLASH_MS=Number\(process\.env\.JMC_SPLASH_MS\?\?1200\)/);
  assert.match(src, /app\.on\('before-quit',e=>/);
  assert.match(src, /Promise\.race\(\[shutdown\(\),wait\(2500\)\]\)/);
});

test('Fase 1: version.json is synchronized across package.json, desktop/package.json and runtime', () => {
  const ver = JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8')).version;
  const pkgVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const deskVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop/package.json'), 'utf8')).version;
  assert.equal(pkgVer, ver);
  assert.equal(deskVer, ver);
  const telemetrySrc = fs.readFileSync(path.join(ROOT, 'server/render-telemetry.mjs'), 'utf8');
  assert.equal(telemetrySrc.includes("version:'3.1.0'"), false, 'render-telemetry.mjs must not hardcode 3.1.0');
});
