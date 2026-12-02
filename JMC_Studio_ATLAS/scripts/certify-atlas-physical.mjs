#!/usr/bin/env node
/**
 * JMC Studio ATLAS — Physical Hardware & Commercial VST3 Certification Runner (Windows x64 / Linux).
 *
 * Runs T-01..T-04 with real plugins (e.g., EZdrummer 3, Roland SRX Keyboards, MANTRA) and
 * configurable T-04 soak duration (default 600s = 10 minutes for full physical sign-off).
 *
 * Usage:
 *   node scripts/certify-atlas-physical.mjs \
 *     --synth "C:\Program Files\Common Files\VST3\EZdrummer 3.vst3" \
 *     --fx "C:\Program Files\Common Files\VST3\MANTRA.vst3" \
 *     --t04-seconds 600
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const args = process.argv.slice(2);
const getArg = (flag, def = '') => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : def;
};

const synthPath = getArg('--synth', process.env.JMC_CERT_SYNTH_VST3 || '');
const fxPath = getArg('--fx', process.env.JMC_CERT_FX_VST3 || '');
const t04Sec = getArg('--t04-seconds', process.env.JMC_T04_DURATION_SEC || '600');

console.log('=== JMC STUDIO ATLAS — CERTIFICACION REAL (T-01 .. T-04) ===');
console.log(`VSTi (T-01/T-04): ${synthPath || '(JMC_Reference_PolySynth.vst3)'}`);
console.log(`FX   (T-01/T-04): ${fxPath || '(JMC_Reference_ChannelFX.vst3)'}`);
console.log(`T-04 Soak       : ${t04Sec} s (8 rec ch + 2 VSTi + 1 VST3 insert @ 128 smp / 48 kHz)`);

const env = {
  ...process.env,
  ...(synthPath ? { JMC_CERT_SYNTH_VST3: synthPath } : {}),
  ...(fxPath ? { JMC_CERT_FX_VST3: fxPath } : {}),
  JMC_T04_DURATION_SEC: String(t04Sec),
};

const res = spawnSync(process.execPath, ['--test', path.join(ROOT, 'tests', 'phase5-certification-suite.test.mjs')], {
  cwd: ROOT,
  env,
  stdio: 'inherit',
});

process.exit(res.status ?? 1);
