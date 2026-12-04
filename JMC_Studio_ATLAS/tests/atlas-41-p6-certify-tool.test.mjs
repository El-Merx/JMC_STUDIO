import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, '..');
const scriptPath = path.join(rootDir, 'scripts', 'certify-atlas-physical.mjs');

test('Phase 6 CERTIFY TOOL: --backend asio on Linux returns BLOCKED (exit 2) without synthetic fallback and writes --report JSON', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'atlas-41-p6-cert-'));
  const reportFile = path.join(tmpDir, 'asio-report.json');
  try {
    const res = spawnSync(
      process.execPath,
      [scriptPath, '--backend', 'asio', '--sample-rate', '44100', '--buffer', '512', '--t04-seconds', '1', '--report', reportFile],
      { cwd: rootDir, encoding: 'utf8', timeout: 15000 }
    );
    if (process.platform !== 'win32') {
      assert.equal(res.status, 2, `Expected exit 2 (BLOCKED) for ASIO on non-Windows, got ${res.status}: ${res.stderr}`);
      const rep = JSON.parse(await fs.readFile(reportFile, 'utf8'));
      assert.equal(rep.verdict, 'BLOCKED');
      assert.equal(rep.physicalValidated, false);
      assert.equal(rep.commercialPluginsValidated, false);
      assert.equal(rep.requested.backend, 'asio');
      assert.equal(rep.requested.sampleRate, 44100);
      assert.equal(rep.requested.bufferSize, 512);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Phase 6 CERTIFY TOOL: --backend synthetic explicit self-test writes PASS JSON report with physicalValidated=false', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'atlas-41-p6-syn-'));
  const reportFile = path.join(tmpDir, 'synthetic-report.json');
  try {
    const res = spawnSync(
      process.execPath,
      [scriptPath, '--backend', 'synthetic', '--sample-rate', '48000', '--buffer', '256', '--t04-seconds', '1', '--report', reportFile],
      { cwd: rootDir, encoding: 'utf8', timeout: 20000 }
    );
    const report = await fs.readFile(reportFile, 'utf8').catch(() => '');
    assert.equal(res.status, 0, `Expected exit 0 for explicit synthetic run, got ${res.status}: ${res.stdout}\n${res.stderr}\n${report}`);
    const rep = JSON.parse(report);
    assert.equal(rep.verdict, 'PASS');
    assert.equal(rep.physicalValidated, false, 'Synthetic run MUST NEVER claim physicalValidated=true');
    assert.equal(rep.commercialPluginsValidated, false);
    assert.equal(rep.checks.p0_device_owner.status, 'PASS');
    assert.equal(rep.checks.t01_vsti_fx_audio.status, 'PASS');
    assert.equal(rep.checks.t03_non_destructive_rec.status, 'PASS');
    assert.equal(rep.checks.t04_soak.status, 'PASS');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
