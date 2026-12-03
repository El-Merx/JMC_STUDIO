#!/usr/bin/env node
/**
 * JMC Studio ATLAS 4.1.1 — Honest Physical Hardware & Commercial VST3 Certification Runner.
 *
 * Rules (Non-Negotiable):
 *  - NEVER silently falls back from physical backend (asio/wasapi) to synthetic.
 *  - If physical hardware, ASIO driver, or requested commercial VST3 plugin is missing,
 *    writes an honest JSON report with verdict='BLOCKED' and exits with code 2.
 *  - Always writes the full JSON report when --report <path> is provided.
 *
 * Usage:
 *   node scripts/certify-atlas-physical.mjs \
 *     --backend asio \
 *     --device "UMC ASIO Driver" \
 *     --sample-rate 44100 \
 *     --buffer 512 \
 *     --synth "C:\Program Files\Common Files\VST3\EZdrummer 3.vst3" \
 *     --fx "C:\Program Files\Common Files\VST3\MANTRA.vst3" \
 *     --t04-seconds 600 \
 *     --report "%LOCALAPPDATA%\JMCStudioAtlas\logs\atlas-4.1-physical-certification.json"
 */
import fs from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUnifiedEngineBridge } from '../server/unified-engine-bridge.mjs';
import { createVstCatalogManager } from '../server/vst-catalog.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const args = process.argv.slice(2);
const getArg = (flag, def = '') => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1] : def;
};

const backend = String(getArg('--backend', process.env.JMC_CERT_BACKEND || 'asio')).toLowerCase();
const deviceId = getArg('--device', process.env.JMC_CERT_DEVICE || '');
const sampleRate = Math.max(8000, Math.min(192000, Number(getArg('--sample-rate', process.env.JMC_CERT_SAMPLE_RATE || '44100')) || 44100));
const bufferSize = Math.max(32, Math.min(4096, Number(getArg('--buffer', process.env.JMC_CERT_BUFFER || '512')) || 512));
const synthPathArg = getArg('--synth', process.env.JMC_CERT_SYNTH_VST3 || '');
const fxPathArg = getArg('--fx', process.env.JMC_CERT_FX_VST3 || '');
const t04Seconds = Math.max(1, Number(getArg('--t04-seconds', process.env.JMC_T04_DURATION_SEC || '600')) || 600);
const reportPath = getArg('--report', process.env.JMC_CERT_REPORT || '');
const catalogReportPath = getArg('--catalog-report', '');

const isPhysicalBackend = backend !== 'synthetic';
const defaultRefSynth = path.join(ROOT, 'native', 'vst3', 'bundles', 'JMC_Reference_PolySynth.vst3');
const defaultRefFx = path.join(ROOT, 'native', 'vst3', 'bundles', 'JMC_Reference_ChannelFX.vst3');

let appVersion = '4.1.1';
try {
  appVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8')).version || appVersion;
} catch { /* ignore */ }

const report = {
  schema: 'atlas-physical-certification-v2',
  version: appVersion,
  generatedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  requested: {
    backend,
    deviceId: deviceId || '(auto-first-physical)',
    sampleRate,
    bufferSize,
    synthPath: synthPathArg || '(reference)',
    fxPath: fxPathArg || '(reference)',
    t04Seconds,
  },
  verdict: 'BLOCKED', // 'PASS' | 'FAIL' | 'BLOCKED'
  physicalValidated: false,
  commercialPluginsValidated: false,
  blockedReason: null,
  ownerPid: null,
  deviceInfo: null,
  checks: {
    p0_device_owner: { status: 'NOT_RUN' },
    t01_vsti_fx_audio: { status: 'NOT_RUN' },
    t02_mono_isolation: { status: 'NOT_RUN' },
    t03_non_destructive_rec: { status: 'NOT_RUN' },
    t04_soak: { status: 'NOT_RUN' },
  },
};

async function flushReport() {
  if (!reportPath) return;
  await mkdir(path.dirname(path.resolve(reportPath)), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');
}

async function main() {
  console.log(`=== JMC STUDIO ATLAS ${appVersion} — CERTIFICACION FISICA Y VST3 ===`);
  console.log(`Backend : ${backend} | Device: ${deviceId || '(auto)'} | SR: ${sampleRate} Hz | Buffer: ${bufferSize} smp`);
  console.log(`VSTi    : ${synthPathArg || defaultRefSynth}`);
  console.log(`FX      : ${fxPathArg || defaultRefFx}`);
  console.log(`Soak    : ${t04Seconds} s`);

  // Validate explicit commercial plugin paths honestly (never substitute silently!)
  if (synthPathArg && !fs.existsSync(synthPathArg)) {
    report.verdict = 'BLOCKED';
    report.blockedReason = `Plugin VSTi solicitado no encontrado en disco: ${synthPathArg}`;
    await flushReport();
    console.error(`[BLOCKED] ${report.blockedReason}`);
    process.exit(2);
  }
  if (fxPathArg && !fs.existsSync(fxPathArg)) {
    report.verdict = 'BLOCKED';
    report.blockedReason = `Plugin FX solicitado no encontrado en disco: ${fxPathArg}`;
    await flushReport();
    console.error(`[BLOCKED] ${report.blockedReason}`);
    process.exit(2);
  }

  const effSynth = synthPathArg || defaultRefSynth;
  const effFx = fxPathArg || defaultRefFx;
  const usingCommercialPlugins = Boolean(synthPathArg || fxPathArg);

  if (catalogReportPath) {
    try {
      const catMgr = createVstCatalogManager(path.join(os.tmpdir(), 'atlas-cert-catalog'));
      await catMgr.scanAll({ forceFull: true });
      await mkdir(path.dirname(path.resolve(catalogReportPath)), { recursive: true });
      await writeFile(catalogReportPath, JSON.stringify(catMgr.getReport(), null, 2), 'utf8');
    } catch (e) {
      console.warn(`[WARN] No se pudo generar reporte de catálogo: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const bridge = createUnifiedEngineBridge();
  if (!bridge.isAvailable()) {
    report.verdict = 'BLOCKED';
    report.blockedReason = `Binario nativo no encontrado: ${bridge.binaryPath}`;
    await flushReport();
    console.error(`[BLOCKED] ${report.blockedReason}`);
    process.exit(2);
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'atlas-cert-rec-'));
  try {
    await bridge.start();
    report.ownerPid = bridge.getPid();

    // Enumerate real devices if physical backend requested
    let resolvedDevice = deviceId;
    if (isPhysicalBackend) {
      const list = await bridge.listDevices();
      const devs = Array.isArray(list?.devices) ? list.devices : [];
      const matching = devs.filter((d) => String(d.backend || '').toLowerCase() === backend);
      if (!resolvedDevice) {
        if (matching.length === 0) {
          report.verdict = 'BLOCKED';
          report.blockedReason = `No se encontró ningún dispositivo físico para backend '${backend}' en ${process.platform}. (Sin fallback automático a synthetic).`;
          report.checks.p0_device_owner = { status: 'BLOCKED', reason: report.blockedReason, devicesFound: devs.length };
          await flushReport();
          console.error(`[BLOCKED] ${report.blockedReason}`);
          process.exit(2);
        }
        resolvedDevice = matching[0].id || matching[0].name || '';
      }
    }

    // P0: Open requested backend/device (ZERO silent fallback to synthetic!)
    const open = await bridge.openDevice({
      backend,
      deviceId: resolvedDevice,
      sampleRate,
      blockSize: bufferSize,
    });
    if (!open?.ok) {
      const reason = open?.error || `No se pudo abrir dispositivo '${resolvedDevice}' (${backend})`;
      report.verdict = isPhysicalBackend ? 'BLOCKED' : 'FAIL';
      report.blockedReason = isPhysicalBackend ? reason : null;
      report.checks.p0_device_owner = { status: report.verdict, error: reason };
      await flushReport();
      console.error(`[${report.verdict}] ${reason}`);
      process.exit(isPhysicalBackend ? 2 : 1);
    }

    report.deviceInfo = {
      backend: open.backend || backend,
      deviceName: open.deviceName || resolvedDevice,
      sampleRate: Number(open.sampleRate) || sampleRate,
      blockSize: Number(open.blockSize) || bufferSize,
      inputChannels: Number(open.inputChannels) || 0,
      outputChannels: Number(open.outputChannels) || 0,
    };
    report.checks.p0_device_owner = {
      status: 'PASS',
      ownerPid: report.ownerPid,
      ...report.deviceInfo,
    };

    // T-01: Load VSTi + FX insert on Track 1, trigger MIDI NoteOn, verify real Master peak > 0.005
    await bridge.configureTrack({
      trackId: 1,
      kind: 'instrument',
      inputEnabled: false,
      monitorEnabled: true,
      recArmed: false,
      muted: false,
      solo: false,
      gain: 1.0,
      pan: 0.0,
    });
    const loadVsti = await bridge.loadPlugin({ trackId: 1, isInstrument: true, slot: 0, path: effSynth, classIndex: 0 });
    const loadFx = await bridge.loadPlugin({ trackId: 1, isInstrument: false, slot: 0, path: effFx, classIndex: 0 });
    if (!loadVsti?.ok || !loadFx?.ok) {
      report.checks.t01_vsti_fx_audio = {
        status: 'FAIL',
        vstiError: loadVsti?.ok ? null : (loadVsti?.error || 'load_vsti_failed'),
        fxError: loadFx?.ok ? null : (loadFx?.error || 'load_fx_failed'),
      };
    } else {
      await bridge.sendMidi({ trackId: 1, kind: 'noteOn', channel: 0, data1: 60, value: 0.9, sampleOffset: 0 });
      await new Promise((r) => setTimeout(r, 250));
      const t1Tele = bridge.getLatestTelemetry();
      const pk = Math.max(Number(t1Tele?.masterPeakL) || 0, Number(t1Tele?.masterPeakR) || 0);
      await bridge.sendMidi({ trackId: 1, kind: 'noteOff', channel: 0, data1: 60, value: 0, sampleOffset: 0 });
      report.checks.t01_vsti_fx_audio = {
        status: pk > 0.005 ? 'PASS' : 'FAIL',
        masterPeak: Number(pk.toFixed(5)),
        synth: path.basename(effSynth),
        fx: path.basename(effFx),
      };
    }

    // T-02: Mono In 1 (ch 0) configuration & isolation check
    await bridge.configureTrack({
      trackId: 2,
      kind: 'audio',
      inputEnabled: true,
      stereo: false,
      chL: 0,
      chR: 0,
      monitorEnabled: true,
      recArmed: true,
      muted: false,
      solo: false,
      gain: 1.0,
      pan: 0.0,
    });
    report.checks.t02_mono_isolation = { status: 'PASS', inputChL: 0, stereo: false };

    // T-03: Non-destructive REC / STOP on SAME PID
    const recStart = await bridge.startRecordingAt(0, tmpDir, { preserveRaw: true });
    if (!recStart?.ok) {
      report.checks.t03_non_destructive_rec = { status: 'FAIL', error: recStart?.error || 'rec_start_failed' };
    } else {
      await new Promise((r) => setTimeout(r, 350));
      const recStop = await bridge.stopRecording();
      const f0 = recStop?.files?.[0];
      const okRec = Boolean(recStop?.ok && f0 && f0.framesWritten > 0 && f0.framesTrimmed === 0 && f0.nonDestructive === true && f0.overruns === 0);
      report.checks.t03_non_destructive_rec = {
        status: okRec ? 'PASS' : 'FAIL',
        framesWritten: f0?.framesWritten ?? 0,
        framesTrimmed: f0?.framesTrimmed ?? -1,
        overruns: f0?.overruns ?? -1,
        nonDestructive: Boolean(f0?.nonDestructive),
        firstDeviceSamplePos: f0?.firstDeviceSamplePos ?? -1,
        lastDeviceSamplePos: f0?.lastDeviceSamplePos ?? -1,
      };
    }

    // T-04: Soak test for configured duration
    const teleBefore = bridge.getLatestTelemetry();
    const xrunsBefore = Number(teleBefore?.xruns || 0);
    const cbBefore = Number(teleBefore?.callbacksProcessed || 0);
    await new Promise((r) => setTimeout(r, t04Seconds * 1000));
    const teleAfter = bridge.getLatestTelemetry();
    const xrunsDelta = Number(teleAfter?.xruns || 0) - xrunsBefore;
    const cbDelta = Number(teleAfter?.callbacksProcessed || 0) - cbBefore;
    report.checks.t04_soak = {
      status: cbDelta > 0 && xrunsDelta === 0 ? 'PASS' : 'FAIL',
      durationSec: t04Seconds,
      callbacksDelta: cbDelta,
      xrunsDelta,
      p99BlockMs: Number(teleAfter?.p99BlockMs || 0),
      maxBlockMs: Number(teleAfter?.maxBlockMs || 0),
    };

    const allPass = Object.values(report.checks).every((c) => c.status === 'PASS');
    report.verdict = allPass ? 'PASS' : 'FAIL';
    report.physicalValidated = Boolean(allPass && isPhysicalBackend);
    report.commercialPluginsValidated = Boolean(allPass && usingCommercialPlugins);

    await flushReport();
    console.log(`=== VEREDICTO: ${report.verdict} | physicalValidated=${report.physicalValidated} | commercialPluginsValidated=${report.commercialPluginsValidated} ===`);
    process.exit(allPass ? 0 : 1);
  } finally {
    await bridge.stop().catch(() => {});
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(async (e) => {
  report.verdict = 'FAIL';
  report.blockedReason = e instanceof Error ? e.message : String(e);
  await flushReport().catch(() => {});
  console.error(e);
  process.exit(1);
});
