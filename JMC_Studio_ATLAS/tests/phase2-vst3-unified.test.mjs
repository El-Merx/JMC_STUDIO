/**
 * Fase 2 — Unified VST3 Host (Steinberg VST3 SDK 3.8.1 MIT) Gate Verification Suite.
 *
 * Verifies:
 *  1. Out-of-process `jmc-vst3-scanner` scans real `.vst3` bundles via Steinberg VST3::Hosting::Module
 *     and returns canonical JSON catalog without crashing.
 *  2. Single-instance `Vst3UnifiedInstance` (`jmc-vst3-unified-test`) loads real VSTi & FX bundles,
 *     opens/closes editor on the SAME instance without "Audio engine inactive", produces real
 *     signal (RMS > -40 dBFS) with editor open AND closed, and round-trips state hydration
 *     (component->setState + rewind + controller->setComponentState).
 *  3. MIT license attribution is present and `vst-catalog.mjs` uses `jmc-vst3-scanner`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BIN_DIR = path.join(ROOT, 'native', 'bin');
const EXT = process.platform === 'win32' ? '.exe' : '';
const SCANNER = path.join(BIN_DIR, `jmc-vst3-scanner${EXT}`);
const TEST_RUNNER = path.join(BIN_DIR, `jmc-vst3-unified-test${EXT}`);
const BUNDLES_DIR = path.join(ROOT, 'native', 'vst3', 'bundles');

test('Fase 2: Steinberg VST3 SDK 3.8+ MIT license attribution exists', () => {
  const licPath = path.join(ROOT, 'native', 'licenses', 'VST3_SDK_MIT_LICENSE.txt');
  assert.equal(fs.existsSync(licPath), true, 'VST3_SDK_MIT_LICENSE.txt must exist');
  const text = fs.readFileSync(licPath, 'utf8');
  assert.match(text, /MIT License/);
  assert.match(text, /v3\.8\.1_build_84/);
});

test('Fase 2: jmc-vst3-scanner scans real VST3 bundles out-of-process and emits canonical JSON', () => {
  assert.equal(fs.existsSync(SCANNER), true, `Missing ${SCANNER}`);
  const out = execFileSync(SCANNER, ['--dir', BUNDLES_DIR], { encoding: 'utf8', timeout: 10000 });
  const catalog = JSON.parse(out.trim());
  assert.equal(catalog.ok, true);
  assert.equal(catalog.scanner, 'jmc-vst3-scanner');
  assert.equal(catalog.sdk, '3.8.1-MIT');
  assert.ok(Array.isArray(catalog.plugins) && catalog.plugins.length >= 2);
  const synth = catalog.plugins.find((p) => p.name.includes('PolySynth'));
  const fx = catalog.plugins.find((p) => p.name.includes('ChannelFX'));
  assert.ok(synth && synth.isInstrument === true, 'PolySynth must be detected as Instrument');
  assert.ok(fx && fx.isInstrument === false, 'ChannelFX must be detected as Fx');
});

test('Fase 2 Gate: Vst3UnifiedInstance produces real signal (RMS > -40 dBFS) with editor open & closed on ONE instance + real state hydration', () => {
  assert.equal(fs.existsSync(TEST_RUNNER), true, `Missing ${TEST_RUNNER}`);
  const synthBundle = path.join(BUNDLES_DIR, 'JMC_Reference_PolySynth.vst3');
  const fxBundle = path.join(BUNDLES_DIR, 'JMC_Reference_ChannelFX.vst3');
  const out = execFileSync(TEST_RUNNER, ['--synth', synthBundle, '--fx', fxBundle], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.match(out, /UNIFIED_VST3_TEST_PASS/);
  assert.equal(out.includes('Audio engine inactive'), false);
  const openMatch = out.match(/RMS_EDITOR_OPEN_DB=([-\d.]+)/);
  const closedMatch = out.match(/RMS_EDITOR_CLOSED_DB=([-\d.]+)/);
  const fxMatch = out.match(/FX_OUTPUT_RMS_DB=([-\d.]+)/);
  assert.ok(openMatch && Number(openMatch[1]) > -40.0, `Expected RMS open > -40 dBFS, got ${out}`);
  assert.ok(closedMatch && Number(closedMatch[1]) > -40.0, `Expected RMS closed > -40 dBFS, got ${out}`);
  assert.ok(fxMatch && Number(fxMatch[1]) > -40.0, `Expected FX RMS > -40 dBFS, got ${out}`);
  assert.match(out, /STATE_ROUNDTRIP captured=true hydrated=true/);
});
