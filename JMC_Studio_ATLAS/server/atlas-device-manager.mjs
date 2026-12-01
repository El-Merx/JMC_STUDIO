/**
 * ATLAS UNIFIED CORE — Authoritative Audio Device Manager (BUG-001, BUG-002, BUG-003).
 *
 * Single source of truth for:
 *  - Requested vs actually opened audio driver/device/sampleRate/buffer/I/O topology
 *  - Persistent configuration on disk (device-config.json)
 *  - Native C++17 full-duplex engine lifecycle (`jmc-signal-engine duplex`)
 *  - Direct local-only TCP binary PCM bridge (`JMCP`) from SIGNAL LIVE -> ASIO/WASAPI output
 *  - Zero-silent-fallback enforcement (if ASIO fails, reports explicit error; never claims ASIO while on WebAudio)
 *  - Real-time software monitor channel sync (Mono-to-Stereo equal-power pan + in-callback DSP)
 *  - Hardware loopback roundtrip latency calibration
 *  - Section 24 comprehensive technical diagnostic report export
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { signalEnginePath, signalDevices } from './signal-core.mjs';

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readJson(req, maxBytes = 1024 * 1024) {
  let total = 0;
  const chunks = [];
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw Object.assign(new Error('Payload de dispositivo demasiado grande.'), { statusCode: 413 });
    chunks.push(c);
  }
  return total ? JSON.parse(Buffer.concat(chunks, total).toString('utf8')) : {};
}

const VALID_BACKENDS = new Set(['asio', 'wasapi-exclusive', 'wasapi-shared', 'synthetic', 'webaudio']);
const VALID_SR = new Set([44100, 48000, 88200, 96000]);
const VALID_BUFFERS = new Set([32, 64, 128, 256, 512, 1024, 2048]);

const DEFAULT_CONFIG = Object.freeze({
  backend: 'webaudio',
  deviceId: '',
  outputDeviceId: '',
  sampleRate: 48000,
  bufferSize: 128,
  mainOutputPairLeft: 0,
  mainOutputPairRight: 1,
  format: 'float32',
});

export function createAtlasDeviceManager(opts = {}) {
  const configDir =
    opts.configDir ||
    process.env.JMC_USER_BASE ||
    path.join(process.env.LOCALAPPDATA || os.homedir(), 'JMCStudioAtlas');
  const configFile = path.join(configDir, 'device-config.json');

  let persistedConfig = { ...DEFAULT_CONFIG };
  try {
    if (fs.existsSync(configFile)) {
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      persistedConfig = normalizeConfig(raw, persistedConfig);
    }
  } catch { /* fallback to defaults */ }

  let proc = null;
  let pcmSocket = null;
  let pcmBridgeConnected = false;
  let pcmPort = 0;
  let liveEngineRef = null;
  let detachLiveSink = null;
  let statusPollTimer = null;
  let closing = false;
  let operationLock = Promise.resolve();
  let lastError = null;
  let state = persistedConfig.backend === 'webaudio' ? 'webaudio_active' : 'idle';
  const eventLog = [];
  const monitorSlots = new Map(); // slot (0..15) -> config
  let masterConfig = {
    gain: 1.0,
    muted: false,
    outPairL: persistedConfig.mainOutputPairLeft,
    outPairR: persistedConfig.mainOutputPairRight,
  };

  let activeInfo = {
    running: false,
    backend: persistedConfig.backend === 'webaudio' ? 'webaudio' : 'none',
    requestedDevice: persistedConfig.deviceId || '',
    openedDevice: persistedConfig.backend === 'webaudio' ? 'Browser WebAudio (No Native ASIO/WASAPI)' : '',
    openedOutputDevice: persistedConfig.backend === 'webaudio' ? 'Browser Default Output' : '',
    requestedSampleRate: persistedConfig.sampleRate,
    effectiveSampleRate: persistedConfig.sampleRate,
    requestedBuffer: persistedConfig.bufferSize,
    effectiveBuffer: persistedConfig.bufferSize,
    minBuffer: 32,
    maxBuffer: 2048,
    preferredBuffer: 128,
    bufferGranularity: -1,
    inputChannels: 0,
    outputChannels: 0,
    inputChannelNames: [],
    outputChannelNames: [],
    mainOutputPairLeft: persistedConfig.mainOutputPairLeft,
    mainOutputPairRight: persistedConfig.mainOutputPairRight,
    inputLatencyFrames: 0,
    outputLatencyFrames: 0,
    discrepancyReason: '',
    disconnected: false,
    callbackCount: 0,
    lastCallbackUs: 0,
    dspLoadPct: 0,
    xruns: 0,
    underruns: 0,
    overruns: 0,
    extRingFrames: 0,
    extFramesPushed: 0,
    masterPeakL: 0,
    masterPeakR: 0,
    recording: false,
    inputPeaks: [],
    loopback: { running: false, completed: false, measuredSamples: -1, measuredMs: -1, measuredPeak: 0 },
  };

  const pendingWaiters = new Set();

  function logEvent(type, detail = {}) {
    eventLog.push({ ts: new Date().toISOString(), type, ...detail });
    if (eventLog.length > 80) eventLog.shift();
  }

  function normalizeConfig(input = {}, base = DEFAULT_CONFIG) {
    const backend = VALID_BACKENDS.has(String(input.backend || '')) ? String(input.backend) : base.backend;
    const sr = VALID_SR.has(Number(input.sampleRate)) ? Number(input.sampleRate) : base.sampleRate;
    const buf = VALID_BUFFERS.has(Number(input.bufferSize)) ? Number(input.bufferSize) : base.bufferSize;
    const outL = Number.isInteger(Number(input.mainOutputPairLeft)) && Number(input.mainOutputPairLeft) >= 0
      ? Number(input.mainOutputPairLeft) : base.mainOutputPairLeft;
    const outR = Number.isInteger(Number(input.mainOutputPairRight)) && Number(input.mainOutputPairRight) >= 0
      ? Number(input.mainOutputPairRight) : base.mainOutputPairRight;
    return {
      backend,
      deviceId: input.deviceId !== undefined ? String(input.deviceId || '') : base.deviceId,
      outputDeviceId: input.outputDeviceId !== undefined ? String(input.outputDeviceId || '') : base.outputDeviceId,
      sampleRate: sr,
      bufferSize: buf,
      mainOutputPairLeft: outL,
      mainOutputPairRight: outR,
      format: input.format === 'pcm24' ? 'pcm24' : 'float32',
    };
  }

  async function persistConfig() {
    try {
      await mkdir(configDir, { recursive: true });
      await writeFile(configFile, JSON.stringify(persistedConfig, null, 2), 'utf8');
    } catch { /* non-fatal */ }
  }

  function sendCommand(obj) {
    if (!proc || proc.exitCode !== null || !proc.stdin?.writable) return false;
    try {
      proc.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  function disconnectPcmBridge() {
    pcmBridgeConnected = false;
    if (detachLiveSink) {
      try { detachLiveSink(); } catch { /* ignore */ }
      detachLiveSink = null;
    }
    if (liveEngineRef?.setNativeOutputActive) {
      liveEngineRef.setNativeOutputActive(false);
    }
    if (pcmSocket) {
      try { pcmSocket.destroy(); } catch { /* ignore */ }
      pcmSocket = null;
    }
  }

  function connectPcmBridge(port) {
    disconnectPcmBridge();
    if (!port || port <= 0) return;
    const sock = net.createConnection({ host: '127.0.0.1', port });
    sock.setNoDelay(true);
    pcmSocket = sock;
    sock.on('connect', () => {
      if (pcmSocket !== sock) return;
      pcmBridgeConnected = true;
      logEvent('pcm_bridge_connected', { port });
      if (liveEngineRef) {
        if (liveEngineRef.setNativeOutputActive) liveEngineRef.setNativeOutputActive(true);
        detachLiveSink = liveEngineRef.addOutputSink((pcmBuf, meta) => {
          pushMasterPcm(pcmBuf, meta?.frames || (pcmBuf.length / 8));
        });
      }
    });
    sock.on('error', (err) => {
      logEvent('pcm_bridge_error', { message: err.message });
    });
    sock.on('close', () => {
      if (pcmSocket === sock) {
        pcmBridgeConnected = false;
        pcmSocket = null;
        if (detachLiveSink) {
          try { detachLiveSink(); } catch { /* ignore */ }
          detachLiveSink = null;
        }
        if (liveEngineRef?.setNativeOutputActive) liveEngineRef.setNativeOutputActive(false);
      }
    });
  }

  function pushMasterPcm(pcmBuf, frames) {
    if (!pcmBridgeConnected || !pcmSocket || pcmSocket.destroyed) return false;
    if (!pcmBuf || !frames || frames <= 0 || frames > 8192) return false;
    if (pcmSocket.writableLength > 65536) return false; // drop oldest burst rather than queueing latency
    const hdr = Buffer.allocUnsafe(8);
    hdr.writeUInt32LE(0x50434d4a, 0); // "JMCP"
    hdr.writeUInt32LE(frames >>> 0, 4);
    try {
      pcmSocket.write(Buffer.concat([hdr, pcmBuf]));
      return true;
    } catch {
      return false;
    }
  }

  function applyStatusPayload(ev) {
    const keys = [
      'backend', 'requestedDevice', 'openedDevice', 'openedOutputDevice',
      'requestedSampleRate', 'effectiveSampleRate', 'requestedBuffer', 'effectiveBuffer',
      'minBuffer', 'maxBuffer', 'preferredBuffer', 'bufferGranularity',
      'inputChannels', 'outputChannels', 'inputChannelNames', 'outputChannelNames',
      'mainOutputPairLeft', 'mainOutputPairRight', 'inputLatencyFrames', 'outputLatencyFrames',
      'discrepancyReason', 'disconnected', 'callbackCount', 'lastCallbackUs', 'dspLoadPct',
      'xruns', 'underruns', 'overruns', 'extRingFrames', 'extFramesPushed',
      'masterPeakL', 'masterPeakR', 'recording', 'inputPeaks', 'loopback',
    ];
    for (const k of keys) {
      if (ev[k] !== undefined) activeInfo[k] = ev[k];
    }
    if (ev.disconnected) {
      state = 'disconnected';
      lastError = 'Dispositivo de audio desconectado inesperadamente.';
      logEvent('device_disconnected', { openedDevice: activeInfo.openedDevice });
    }
  }

  async function stopNativeDuplex() {
    if (statusPollTimer) {
      clearInterval(statusPollTimer);
      statusPollTimer = null;
    }
    disconnectPcmBridge();
    const current = proc;
    proc = null;
    pcmPort = 0;
    if (!current) return;
    closing = true;
    try {
      if (current.exitCode === null) {
        if (current.stdin && current.stdin.writable && !current.stdin.destroyed) {
          try { current.stdin.write('{"cmd":"stop"}\n', () => {}); } catch { /* ignore */ }
        }
        await new Promise((resolve) => {
          let settled = false;
          const finish = () => { if (!settled) { settled = true; resolve(); } };
          current.once('close', finish);
          setTimeout(() => {
            if (current.exitCode === null) {
              try { current.kill('SIGKILL'); } catch { /* ignore */ }
            }
            finish();
          }, 1500).unref();
        });
      }
    } finally {
      closing = false;
      activeInfo.running = false;
    }
  }

  function computeLatencyMetrics() {
    const sr = Math.max(8000, Number(activeInfo.effectiveSampleRate) || persistedConfig.sampleRate || 48000);
    const buf = Math.max(32, Number(activeInfo.effectiveBuffer) || persistedConfig.bufferSize || 128);
    // Theoretical minimum double-buffer roundtrip (in + out = 2 * buffer)
    const calculatedRoundtripMs = Number(((buf * 2 * 1000) / sr).toFixed(2));
    // Driver-reported roundtrip (ASIOGetLatencies / WASAPI device period)
    const driverFrames = (Number(activeInfo.inputLatencyFrames) || 0) + (Number(activeInfo.outputLatencyFrames) || 0);
    const driverReportedRoundtripMs = driverFrames > 0 ? Number(((driverFrames * 1000) / sr).toFixed(2)) : null;
    // Physical or synthetic loopback impulse calibration
    const lbSamples = Number(activeInfo.loopback?.measuredSamples ?? -1);
    const loopbackMeasuredMs = lbSamples >= 0 ? Number(((lbSamples * 1000) / sr).toFixed(2)) : null;
    return {
      calculatedRoundtripMs,
      driverReportedRoundtripMs,
      loopbackMeasuredSamples: lbSamples >= 0 ? lbSamples : null,
      loopbackMeasuredMs,
    };
  }

  function getStatus() {
    const latency = computeLatencyMetrics();
    const nativeActive = Boolean(proc && proc.exitCode === null && activeInfo.running && !activeInfo.disconnected);
    return {
      ok: true,
      state,
      nativeActive,
      pcmBridgeConnected,
      fallbackActive: state === 'webaudio_active',
      lastError,
      requested: { ...persistedConfig },
      active: {
        ...activeInfo,
        running: nativeActive,
        pcmPort: nativeActive ? pcmPort : 0,
      },
      latency,
      monitorSlots: [...monitorSlots.entries()].map(([slot, cfg]) => ({ slot, ...cfg })),
      master: { ...masterConfig },
      configFile,
    };
  }

  async function configure(input = {}) {
    const run = operationLock.catch(() => {}).then(async () => {
      const nextCfg = normalizeConfig(input, persistedConfig);
      persistedConfig = nextCfg;
      masterConfig.outPairL = nextCfg.mainOutputPairLeft;
      masterConfig.outPairR = nextCfg.mainOutputPairRight;
      await persistConfig();

      await stopNativeDuplex();

      // Explicit WebAudio selection (honest, never pretends to be ASIO/WASAPI)
      if (nextCfg.backend === 'webaudio') {
        state = 'webaudio_active';
        lastError = null;
        activeInfo = {
          ...activeInfo,
          running: false,
          backend: 'webaudio',
          requestedDevice: nextCfg.deviceId || 'default',
          openedDevice: 'WebAudio del navegador (sin motor ASIO/WASAPI nativo activo)',
          openedOutputDevice: 'Salida predeterminada del navegador',
          requestedSampleRate: nextCfg.sampleRate,
          effectiveSampleRate: nextCfg.sampleRate,
          requestedBuffer: nextCfg.bufferSize,
          effectiveBuffer: nextCfg.bufferSize,
          inputChannels: 2,
          outputChannels: 2,
          inputLatencyFrames: nextCfg.bufferSize,
          outputLatencyFrames: nextCfg.bufferSize,
          discrepancyReason: '',
          disconnected: false,
          dspLoadPct: 0,
          xruns: 0,
        };
        if (liveEngineRef?.startRealtimeOutput) {
          try {
            liveEngineRef.startRealtimeOutput({ sampleRate: nextCfg.sampleRate, blockSize: nextCfg.bufferSize });
          } catch { /* non-fatal */ }
        }
        logEvent('configured_webaudio', { sampleRate: nextCfg.sampleRate, bufferSize: nextCfg.bufferSize });
        return { ok: true, status: getStatus() };
      }

      const bin = signalEnginePath();
      if (!bin) {
        state = 'error';
        lastError = 'jmc-signal-engine no está compilado en esta instalación.';
        logEvent('configure_error', { backend: nextCfg.backend, error: lastError });
        return { ok: false, error: lastError, status: getStatus() };
      }

      state = 'opening';
      lastError = null;
      const args = [
        'duplex',
        '--backend', nextCfg.backend,
        '--rate', String(nextCfg.sampleRate),
        '--block', String(nextCfg.bufferSize),
        '--out-pair', `${nextCfg.mainOutputPairLeft},${nextCfg.mainOutputPairRight}`,
      ];
      if (nextCfg.deviceId) args.push('--device', nextCfg.deviceId);
      if (nextCfg.outputDeviceId) args.push('--out-device', nextCfg.outputDeviceId);
      if (input.syntheticLoopbackDelay != null) {
        args.push('--synthetic-loopback-delay', String(Math.max(0, Math.round(Number(input.syntheticLoopbackDelay)))));
      }
      if (input.dumpOutWav) {
        args.push('--dump-out-wav', String(input.dumpOutWav));
      }

      const child = spawn(bin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, JMC_DESKTOP_TOKEN: '' },
      });
      child.stdin?.on('error', () => {});
      proc = child;

      const startResult = await new Promise((resolve) => {
        let settled = false;
        let stdoutBuf = '';
        let stderrTail = '';
        const finish = (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(res);
        };
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          finish({ ok: false, error: `Tiempo agotado (8 s) abriendo dispositivo ${nextCfg.backend}.` });
        }, 8000);
        timer.unref?.();

        child.stderr.on('data', (chunk) => {
          stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048);
        });

        child.stdout.on('data', (chunk) => {
          stdoutBuf += chunk.toString('utf8');
          let nl;
          while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
            const line = stdoutBuf.slice(0, nl).trim();
            stdoutBuf = stdoutBuf.slice(nl + 1);
            if (!line) continue;
            let ev;
            try { ev = JSON.parse(line); } catch { continue; }

            if (ev.event === 'started' && ev.ok) {
              activeInfo.running = true;
              applyStatusPayload(ev);
              pcmPort = Number(ev.pcmPort) || 0;
              state = 'active';
              finish({ ok: true, ev });
            } else if (ev.ok === false && !settled) {
              finish({ ok: false, error: ev.error || 'No se pudo abrir el dispositivo de audio.' });
            } else if (ev.event === 'status') {
              applyStatusPayload(ev);
            }
            for (const w of [...pendingWaiters]) {
              try { w(ev); } catch { /* ignore */ }
            }
          }
        });

        child.on('error', (err) => {
          finish({ ok: false, error: `Error al iniciar jmc-signal-engine: ${err.message}` });
        });

        child.on('close', (code, signal) => {
          if (!settled) {
            finish({ ok: false, error: stderrTail.trim() || `jmc-signal-engine terminó inesperadamente (code=${code}, sig=${signal}).` });
          } else if (!closing && proc === child) {
            proc = null;
            activeInfo.running = false;
            disconnectPcmBridge();
            state = 'disconnected';
            lastError = `Motor de audio nativo cerrado inesperadamente (code=${code ?? signal}).`;
            logEvent('duplex_exited', { code, signal });
          }
        });
      });

      if (!startResult.ok) {
        await stopNativeDuplex();
        state = 'error';
        lastError = startResult.error;
        activeInfo.running = false;
        activeInfo.openedDevice = '';
        activeInfo.openedOutputDevice = '';
        logEvent('configure_failed', { backend: nextCfg.backend, deviceId: nextCfg.deviceId, error: lastError });
        return { ok: false, error: lastError, status: getStatus() };
      }

      // Re-apply master + monitor slots and connect TCP PCM bridge for VSTi/playback -> ASIO/WASAPI
      sendCommand({ cmd: 'set_master', ...masterConfig });
      for (const [slot, cfg] of monitorSlots.entries()) {
        sendCommand({ cmd: 'set_monitor', slot, ...cfg });
      }
      if (pcmPort > 0) connectPcmBridge(pcmPort);

      // Sync SIGNAL LIVE engine to exact effective sample rate & buffer size
      if (liveEngineRef?.startRealtimeOutput) {
        try {
          liveEngineRef.startRealtimeOutput({
            sampleRate: activeInfo.effectiveSampleRate || nextCfg.sampleRate,
            blockSize: activeInfo.effectiveBuffer || nextCfg.bufferSize,
          });
        } catch { /* non-fatal */ }
      }

      // Poll telemetry gently every 500 ms while active
      statusPollTimer = setInterval(() => {
        sendCommand({ cmd: 'status' });
      }, 500);
      statusPollTimer.unref?.();

      logEvent('configured_native', {
        backend: activeInfo.backend,
        openedDevice: activeInfo.openedDevice,
        effectiveSampleRate: activeInfo.effectiveSampleRate,
        effectiveBuffer: activeInfo.effectiveBuffer,
        discrepancyReason: activeInfo.discrepancyReason,
      });
      return { ok: true, status: getStatus() };
    });
    operationLock = run;
    return run;
  }

  function setMonitorChannel(cfg = {}) {
    const slot = Math.max(0, Math.min(15, Math.round(Number(cfg.slot ?? 0))));
    const prev = monitorSlots.get(slot) || {
      enabled: false,
      stereo: false,
      monoSum: false,
      inputChL: 0,
      inputChR: 1,
      gain: 1.0,
      inputTrim: 1.0,
      pan: 0.0,
      muted: false,
      solo: false,
      eqLow: 0,
      eqMid: 0,
      eqHigh: 0,
      comp: false,
      reverb: 0,
    };
    const next = { ...prev };
    if (typeof cfg.enabled === 'boolean') next.enabled = cfg.enabled;
    if (typeof cfg.stereo === 'boolean') next.stereo = cfg.stereo;
    if (typeof cfg.monoSum === 'boolean') next.monoSum = cfg.monoSum;
    if (cfg.inputChL != null) next.inputChL = Math.max(0, Math.round(Number(cfg.inputChL)));
    if (cfg.inputChR != null) next.inputChR = Math.max(0, Math.round(Number(cfg.inputChR)));
    if (cfg.gain != null && Number.isFinite(Number(cfg.gain))) next.gain = Math.max(0, Math.min(4, Number(cfg.gain)));
    if (cfg.inputTrim != null && Number.isFinite(Number(cfg.inputTrim))) next.inputTrim = Math.max(0, Math.min(4, Number(cfg.inputTrim)));
    if (cfg.pan != null && Number.isFinite(Number(cfg.pan))) next.pan = Math.max(-1, Math.min(1, Number(cfg.pan)));
    if (typeof cfg.muted === 'boolean') next.muted = cfg.muted;
    if (typeof cfg.solo === 'boolean') next.solo = cfg.solo;
    if (cfg.eqLow != null && Number.isFinite(Number(cfg.eqLow))) next.eqLow = Math.max(-18, Math.min(18, Number(cfg.eqLow)));
    if (cfg.eqMid != null && Number.isFinite(Number(cfg.eqMid))) next.eqMid = Math.max(-18, Math.min(18, Number(cfg.eqMid)));
    if (cfg.eqHigh != null && Number.isFinite(Number(cfg.eqHigh))) next.eqHigh = Math.max(-18, Math.min(18, Number(cfg.eqHigh)));
    if (typeof cfg.comp === 'boolean') next.comp = cfg.comp;
    if (cfg.reverb != null && Number.isFinite(Number(cfg.reverb))) next.reverb = Math.max(0, Math.min(1, Number(cfg.reverb)));
    monitorSlots.set(slot, next);
    const sent = sendCommand({ cmd: 'set_monitor', slot, ...next });
    return { ok: true, slot, appliedToNative: sent, config: next };
  }

  function setMaster(cfg = {}) {
    if (cfg.gain != null && Number.isFinite(Number(cfg.gain))) masterConfig.gain = Math.max(0, Math.min(2, Number(cfg.gain)));
    if (typeof cfg.muted === 'boolean') masterConfig.muted = cfg.muted;
    if (cfg.outPairL != null) masterConfig.outPairL = Math.max(0, Math.round(Number(cfg.outPairL)));
    if (cfg.outPairR != null) masterConfig.outPairR = Math.max(0, Math.round(Number(cfg.outPairR)));
    const sent = sendCommand({ cmd: 'set_master', ...masterConfig });
    return { ok: true, appliedToNative: sent, master: { ...masterConfig } };
  }

  async function runLoopbackCalibration({ inputCh = 0, timeoutMs = 2500 } = {}) {
    if (!proc || proc.exitCode !== null || !activeInfo.running) {
      return {
        ok: false,
        error: 'El motor full-duplex nativo (ASIO/WASAPI) no está activo. Abre un dispositivo nativo primero.',
      };
    }
    const ch = Math.max(0, Math.round(Number(inputCh) || 0));
    sendCommand({ cmd: 'loopback_pulse', inputCh: ch });
    const deadline = Date.now() + Math.max(500, Math.min(5000, Number(timeoutMs) || 2500));
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
      sendCommand({ cmd: 'status' });
      await new Promise((r) => setTimeout(r, 20));
      if (activeInfo.loopback?.completed) {
        const sr = Math.max(8000, Number(activeInfo.effectiveSampleRate) || 48000);
        const samples = Number(activeInfo.loopback.measuredSamples);
        const measuredMs = samples >= 0 ? Number(((samples * 1000) / sr).toFixed(2)) : null;
        logEvent('loopback_calibrated', { inputCh: ch, samples, measuredMs, peak: activeInfo.loopback.measuredPeak });
        return {
          ok: samples >= 0,
          completed: true,
          inputCh: ch,
          measuredSamples: samples,
          measuredMs,
          measuredPeak: activeInfo.loopback.measuredPeak,
          sampleRate: sr,
          message: samples >= 0
            ? `Latencia real medida por loopback: ${measuredMs} ms (${samples} muestras @ ${sr} Hz)`
            : 'No se detectó el impulso de retorno. Conecta físicamente Out 1 -> In 1 con un cable TRS/TS y sube la ganancia.',
        };
      }
    }
    return {
      ok: false,
      completed: false,
      error: 'Tiempo agotado esperando calibración loopback.',
    };
  }

  async function buildDiagnosticReport(extraSources = {}) {
    let devicesSnapshot = null;
    try { devicesSnapshot = await signalDevices(); } catch { devicesSnapshot = { ok: false }; }
    const status = getStatus();
    return {
      generatedAt: new Date().toISOString(),
      app: 'JMC Studio ATLAS — Unified Core',
      version: process.env.JMC_DESKTOP_VERSION || '3.5.4',
      commit: process.env.JMC_BUILD_COMMIT || 'unverified',
      host: {
        platform: process.platform,
        arch: process.arch,
        release: os.release(),
        cpus: os.cpus()?.length || 0,
        totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
        freeMemMb: Math.round(os.freemem() / (1024 * 1024)),
        nodeVersion: process.version,
      },
      audioDevice: status,
      enumeratedDevices: devicesSnapshot,
      liveEngine: liveEngineRef?.getSignalTrace ? liveEngineRef.getSignalTrace() : null,
      vstHost: typeof extraSources.getVstSummary === 'function' ? extraSources.getVstSummary() : null,
      recentEvents: [...eventLog],
    };
  }

  async function handle(req, res, url, extraSources = {}) {
    try {
      const p = url.pathname;
      if (p === '/api/audio/device/status' && req.method === 'GET') {
        if (proc && proc.exitCode === null) sendCommand({ cmd: 'status' });
        return sendJson(res, 200, getStatus());
      }
      if (p === '/api/audio/device/configure' && req.method === 'POST') {
        const body = await readJson(req);
        const result = await configure(body);
        return sendJson(res, result.ok ? 200 : 422, result);
      }
      if (p === '/api/audio/device/close' && req.method === 'POST') {
        await stopNativeDuplex();
        state = 'idle';
        return sendJson(res, 200, { ok: true, status: getStatus() });
      }
      if (p === '/api/audio/device/monitor' && req.method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 200, setMonitorChannel(body));
      }
      if (p === '/api/audio/device/master' && req.method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 200, setMaster(body));
      }
      if (p === '/api/audio/device/loopback' && req.method === 'POST') {
        const body = await readJson(req);
        const result = await runLoopbackCalibration(body);
        return sendJson(res, result.ok ? 200 : 422, result);
      }
      if (p === '/api/audio/diagnostics/export' && req.method === 'GET') {
        const report = await buildDiagnosticReport(extraSources);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Disposition': 'attachment; filename="atlas-audio-diagnostics.json"',
        });
        return res.end(JSON.stringify(report, null, 2));
      }
      return false;
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { ok: false, error: e.message });
    }
  }

  function attachLiveEngine(engine) {
    liveEngineRef = engine;
    if (pcmBridgeConnected && engine) {
      if (engine.setNativeOutputActive) engine.setNativeOutputActive(true);
      if (!detachLiveSink) {
        detachLiveSink = engine.addOutputSink((pcmBuf, meta) => {
          pushMasterPcm(pcmBuf, meta?.frames || (pcmBuf.length / 8));
        });
      }
    }
  }

  return {
    configure,
    close: stopNativeDuplex,
    getStatus,
    setMonitorChannel,
    setMaster,
    pushMasterPcm,
    runLoopbackCalibration,
    buildDiagnosticReport,
    attachLiveEngine,
    handle,
    active() {
      return Boolean(proc && proc.exitCode === null && activeInfo.running);
    },
  };
}
