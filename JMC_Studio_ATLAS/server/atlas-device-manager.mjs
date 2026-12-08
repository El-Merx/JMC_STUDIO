/**
 * ATLAS UNIFIED CORE — Authoritative Audio Device Manager (BUG-001, BUG-002, BUG-003, BUG-008, BUG-012, BUG-013, BUG-015, BUG-017).
 *
 * Single owner of the physical audio device (`jmc-signal-engine duplex`):
 *  - Coherent strict state machine: closed | opening | active | recording | resetting | webaudio_active | disconnected | driver_error | storage_error
 *  - Single-owner duplex REC/STOP (`startDuplexRecording` / `stopDuplexRecording`) with ZERO second ASIO process
 *  - Bidirectional local-only TCP binary bridge:
 *      TX Node->C++: JMCP (VSTi/FX pre-Master PCM -> ASIO output)
 *      RX C++->Node: JMCK (hardware ASIO clock tick pacing Node engine without drift)
 *                    JMCI (physical ASIO mic input tap -> MANTRA/VST3 FX chain without WebAudio)
 *  - Multi-channel deterministic monitor slot sync (`0..15`) with stale slot cleanup
 *  - Zero silent fallback and immediate bridge/state invalidation on disconnect/error
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import {pipeline} from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';
import { signalEnginePath, signalDevices } from './signal-core.mjs';
import { createUnifiedEngineBridge } from './unified-engine-bridge.mjs';

const MAGIC_JMCP = 0x50434d4a; // "JMCP" LE
const MAGIC_JMCK = 0x4b434d4a; // "JMCK" LE
const MAGIC_JMCI = 0x49434d4a; // "JMCI" LE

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
  let stagedClipDirectory;
  let masterCaptureBusy=false,masterCaptureCancel=null,masterCaptureProgress=0;
  const stagedClips = new Map();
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
  let state = persistedConfig.backend === 'webaudio' ? 'webaudio_active' : 'closed';
  let clockTicksReceived = 0;
  let micTapFramesReceived = 0;
  let micTapInFlight = false;
  const eventLog = [];
  const monitorSlots = new Map(); // slot (0..15) -> config
  let inputTapConfig = { enabled: false, trackId: 0, inputChL: 0, inputChR: 1, stereo: false, monoSum: false };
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
    resetRequested: false,
    bufferSizeChanged: false,
    resyncRequested: false,
    latenciesChanged: false,
    lastAsioSelector: 0,
    callbackCount: 0,
    lastCallbackUs: 0,
    dspLoadPct: 0,
    xruns: 0,
    underruns: 0,
    overruns: 0,
    extUnderruns: 0,
    extOverruns: 0,
    extRingFrames: 0,
    extRingCapacity: 0,
    extFramesPushed: 0,
    masterPeakL: 0,
    masterPeakR: 0,
    recording: false,
    capturedFrames: 0,
    recordOverrunFrames: 0,
    tapEnabled: false,
    tapTrackId: 0,
    inputPeaks: [],
    loopback: { running: false, completed: false, measuredSamples: -1, measuredMs: -1, measuredPeak: 0 },
  };

  const pendingWaiters = new Set();

  function logEvent(type, detail = {}) {
    eventLog.push({ ts: new Date().toISOString(), type, ...detail });
    if (eventLog.length > 100) eventLog.shift();
  }

  function transitionState(nextState, reason = null) {
    const prev = state;
    state = nextState;
    if (reason !== null) lastError = reason;
    if (prev !== nextState) {
      logEvent('state_transition', { from: prev, to: nextState, reason: reason || undefined });
    }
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
    if (!proc || proc.exitCode !== null || !proc.stdin?.writable || proc.stdin.destroyed) return false;
    try {
      proc.stdin.write(JSON.stringify(obj) + '\n', () => {});
      return true;
    } catch {
      return false;
    }
  }

  function waitForEvent(predicate, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      let done = false;
      const fn = (ev) => {
        if (!done && predicate(ev)) {
          done = true;
          clearTimeout(timer);
          pendingWaiters.delete(fn);
          resolve(ev);
        }
      };
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          pendingWaiters.delete(fn);
          reject(new Error('Tiempo agotado esperando respuesta del motor dúplex nativo.'));
        }
      }, timeoutMs);
      timer.unref?.();
      pendingWaiters.add(fn);
    });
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

  const micTapInFlightTracks = new Set();

  function handleIncomingTcpBinary(rxState, chunk) {
    rxState.buf = rxState.buf.length > 0 ? Buffer.concat([rxState.buf, chunk]) : chunk;
    while (rxState.buf.length >= 4) {
      const magic = rxState.buf.readUInt32LE(0);
      if (magic === MAGIC_JMCK) {
        if (rxState.buf.length < 32) return;
        const frames = rxState.buf.readUInt32LE(4);
        const extReadable = rxState.buf.readUInt32LE(8);
        const seq = rxState.buf.readUInt32LE(12);
        const sessionId = rxState.buf.readUInt32LE(16);
        const clockEpoch = rxState.buf.readUInt32LE(20);
        const absLo = rxState.buf.readUInt32LE(24);
        const absHi = rxState.buf.readUInt32LE(28);
        const absSamplePos = absHi * 4294967296 + absLo;
        rxState.buf = rxState.buf.subarray(32);
        clockTicksReceived++;
        activeInfo.sessionId = sessionId;
        activeInfo.clockEpoch = clockEpoch;
        activeInfo.absSamplePos = absSamplePos;
        if (liveEngineRef?.onHardwareClockTick && activeInfo.running && pcmBridgeConnected) {
          liveEngineRef.onHardwareClockTick({ frames, extReadable, seq, sessionId, clockEpoch, absSamplePos });
        }
        continue;
      }
      if (magic === MAGIC_JMCI) {
        if (rxState.buf.length < 12) return;
        const trackId = rxState.buf.readUInt32LE(4);
        const frames = rxState.buf.readUInt32LE(8);
        if (frames === 0 || frames > 8192) {
          rxState.buf = Buffer.alloc(0);
          return;
        }
        const need = 12 + frames * 8;
        if (rxState.buf.length < need) return;
        const L = new Float32Array(frames);
        const R = new Float32Array(frames);
        for (let i = 0; i < frames; i++) {
          L[i] = rxState.buf.readFloatLE(12 + i * 8);
          R[i] = rxState.buf.readFloatLE(12 + i * 8 + 4);
        }
        rxState.buf = rxState.buf.subarray(need);
        micTapFramesReceived += frames;
        // Multi-track per-track FX tap dispatch (independent tracks NEVER block each other)
        const tKey = String(trackId);
        if (liveEngineRef?.processMonitorBlock && !micTapInFlightTracks.has(tKey)) {
          micTapInFlightTracks.add(tKey);
          void liveEngineRef
            .processMonitorBlock(trackId, L, R, { enqueueToMaster: true })
            .catch(() => {})
            .finally(() => { micTapInFlightTracks.delete(tKey); });
        }
        continue;
      }
      // Resync stream if unknown magic byte appears
      rxState.buf = rxState.buf.subarray(1);
    }
  }

  function connectPcmBridge(port) {
    disconnectPcmBridge();
    if (!port || port <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (!settled) {
          settled = true;
          clearTimeout(t);
          resolve(ok);
        }
      };
      const t = setTimeout(() => done(false), 500);
      t.unref?.();

      const sock = net.createConnection({ host: '127.0.0.1', port });
      sock.setNoDelay(true);
      pcmSocket = sock;
      const rxState = { buf: Buffer.alloc(0) };

      sock.on('connect', () => {
        if (pcmSocket !== sock) return done(false);
        pcmBridgeConnected = true;
        logEvent('pcm_bridge_connected', { port });
        if (liveEngineRef) {
          if (liveEngineRef.setNativeOutputActive) liveEngineRef.setNativeOutputActive(true);
          detachLiveSink = liveEngineRef.addOutputSink((pcmBuf, meta) => {
            pushMasterPcm(pcmBuf, meta?.frames || (pcmBuf.length / 8));
          });
        }
        done(true);
      });
      sock.on('data', (chunk) => {
        if (pcmSocket !== sock) return;
        handleIncomingTcpBinary(rxState, chunk);
      });
      sock.on('error', (err) => {
        logEvent('pcm_bridge_error', { message: err.message });
        done(false);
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
        done(false);
      });
    });
  }

  function pushMasterPcm(pcmBuf, frames) {
    if (!pcmBridgeConnected || !pcmSocket || pcmSocket.destroyed) return false;
    if (!pcmBuf || !frames || frames <= 0 || frames > 8192) return false;
    if (pcmSocket.writableLength > 65536) return false;
    const hdr = Buffer.allocUnsafe(8);
    hdr.writeUInt32LE(MAGIC_JMCP, 0);
    hdr.writeUInt32LE(frames >>> 0, 4);
    try {
      pcmSocket.write(Buffer.concat([hdr, pcmBuf]));
      return true;
    } catch {
      return false;
    }
  }

  function invalidateNativeSession(nextState, errMsg) {
    if (statusPollTimer) {
      clearInterval(statusPollTimer);
      statusPollTimer = null;
    }
    activeInfo.running = false;
    activeInfo.recording = false;
    disconnectPcmBridge();
    transitionState(nextState, errMsg);
  }

  function applyStatusPayload(ev) {
    const keys = [
      'backend', 'requestedDevice', 'openedDevice', 'openedOutputDevice',
      'requestedSampleRate', 'effectiveSampleRate', 'requestedBuffer', 'effectiveBuffer',
      'minBuffer', 'maxBuffer', 'preferredBuffer', 'bufferGranularity',
      'inputChannels', 'outputChannels', 'inputChannelNames', 'outputChannelNames',
      'mainOutputPairLeft', 'mainOutputPairRight', 'inputLatencyFrames', 'outputLatencyFrames',
      'discrepancyReason', 'disconnected', 'resetRequested', 'bufferSizeChanged',
      'resyncRequested', 'latenciesChanged', 'lastAsioSelector',
      'sessionId', 'clockEpoch', 'absSamplePos', 'clockDiscontinuities', 'supportsHardwareTimeInfo',
      'callbackCount', 'lastCallbackUs', 'dspLoadPct',
      'xruns', 'underruns', 'overruns', 'extUnderruns', 'extOverruns',
      'extRingFrames', 'extRingCapacity', 'extFramesPushed',
      'masterPeakL', 'masterPeakR', 'recording', 'firstSamplePos', 'receivedFrames',
      'capturedFrames', 'recordOverrunFrames', 'recordGapCount',
      'tapEnabled', 'tapTrackId', 'activeTaps', 'inputPeaks', 'loopback',
    ];
    for (const k of keys) {
      if (ev[k] !== undefined) activeInfo[k] = ev[k];
    }
    // BUG-013: Coherent state machine — NEVER allow disconnected + pcmBridgeConnected=true + nativeOutputActive=true!
    if (ev.disconnected) {
      if (state !== 'disconnected') {
        invalidateNativeSession('disconnected', 'Dispositivo de audio desconectado físicamente.');
      }
    } else if (ev.resetRequested || ev.bufferSizeChanged) {
      if (state === 'active' || state === 'recording') {
        transitionState('resetting', `Controlador ASIO solicitó reinicio/cambio de buffer (selector=${ev.lastAsioSelector}).`);
      }
    } else if (activeInfo.running) {
      const targetState = activeInfo.recording ? 'recording' : 'active';
      if (state !== targetState && state !== 'opening') transitionState(targetState, null);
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
    if (!current) {
      activeInfo.running = false;
      activeInfo.recording = false;
      return;
    }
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
      activeInfo.recording = false;
    }
  }

  function computeLatencyMetrics() {
    const sr = Math.max(8000, Number(activeInfo.effectiveSampleRate) || persistedConfig.sampleRate || 48000);
    const buf = Math.max(32, Number(activeInfo.effectiveBuffer) || persistedConfig.bufferSize || 128);
    const calculatedRoundtripMs = Number(((buf * 2 * 1000) / sr).toFixed(2));
    const blockDurationMs = Number(((buf * 1000) / sr).toFixed(2));
    const driverFrames = (Number(activeInfo.inputLatencyFrames) || 0) + (Number(activeInfo.outputLatencyFrames) || 0);
    const driverReportedRoundtripMs = driverFrames > 0 ? Number(((driverFrames * 1000) / sr).toFixed(2)) : null;
    const extQueueMs = Number((((Number(activeInfo.extRingFrames) || 0) * 1000) / sr).toFixed(2));
    const lbSamples = Number(activeInfo.loopback?.measuredSamples ?? -1);
    const loopbackMeasuredMs = lbSamples >= 0 ? Number(((lbSamples * 1000) / sr).toFixed(2)) : null;
    return {
      blockDurationMs,
      calculatedRoundtripMs,
      driverReportedRoundtripMs,
      extQueueMs,
      loopbackMeasuredSamples: lbSamples >= 0 ? lbSamples : null,
      loopbackMeasuredMs,
    };
  }

  // ATLAS 4.1 P0: Single authoritative DeviceSession state shared across status, monitor, REC, VST3, MIDI & diagnostics
  const deviceSession = {
    owner: 'none', // 'none' | 'unified' | 'legacy' | 'webaudio'
    ownerPid: 0,
    sessionEpoch: 0,
    processReady: false,
    driverOpened: false,
    callbackRunning: false,
    graphReady: false,
    recording: false,
  };
  let unifiedRecTrackMap = new Map(); // trackId -> { ch, slot, prevMonitorEnabled }

  function syncUnifiedTelemetryIntoSession() {
    if (deviceSession.owner !== 'unified') return null;
    const running = unifiedBridge.isRunning();
    deviceSession.processReady = running;
    deviceSession.ownerPid = running ? unifiedBridge.getPid() : 0;
    if (!running) {
      deviceSession.driverOpened = false;
      deviceSession.callbackRunning = false;
      deviceSession.graphReady = false;
      deviceSession.recording = false;
      return null;
    }
    const u = unifiedBridge.getLatestTelemetry();
    if (u) {
      deviceSession.callbackRunning = Number(u.callbacksProcessed || 0) > 0 && !u.disconnected;
      deviceSession.recording = Boolean(u.recording);
      if (u.disconnected) {
        deviceSession.driverOpened = false;
      }
    }
    return u;
  }

  function getStatus() {
    const latency = computeLatencyMetrics();
    if (deviceSession.owner === 'unified') {
      const u = syncUnifiedTelemetryIntoSession();
      const driverOpen = Boolean(deviceSession.processReady && deviceSession.driverOpened && !u?.disconnected);
      const effectiveState = u?.disconnected
        ? 'disconnected'
        : deviceSession.recording
        ? 'recording'
        : driverOpen
        ? 'active'
        : state;
      const mergedActive = {
        ...activeInfo,
        running: driverOpen,
        recording: deviceSession.recording,
        backend: u?.effectiveBackend || activeInfo.backend,
        openedDevice: u?.driverName || activeInfo.openedDevice,
        effectiveSampleRate: u?.sampleRate || activeInfo.effectiveSampleRate,
        effectiveBuffer: u?.blockSize || activeInfo.effectiveBuffer,
        inputChannels: u?.inputChannels ?? activeInfo.inputChannels,
        outputChannels: u?.outputChannels ?? activeInfo.outputChannels,
        inputLatencyFrames: u?.inputLatencySamples ?? activeInfo.inputLatencyFrames,
        outputLatencyFrames: u?.outputLatencySamples ?? activeInfo.outputLatencyFrames,
        disconnected: Boolean(u?.disconnected),
        callbackCount: u?.callbacksProcessed || 0,
        xruns: u?.xruns || 0,
        overruns: u?.overruns || 0,
        masterPeakL: u?.masterPeakL || 0,
        masterPeakR: u?.masterPeakR || 0,
        absSamplePos: u?.absSamplePos ?? activeInfo.absSamplePos ?? 0,
        loopback: u?.loopback || activeInfo.loopback,
        pcmPort: 0,
      };
      return {
        ok: true,
        state: effectiveState,
        owner: 'unified',
        ownerPid: deviceSession.ownerPid,
        sessionEpoch: deviceSession.sessionEpoch,
        processReady: deviceSession.processReady,
        driverOpened: driverOpen,
        callbackRunning: deviceSession.callbackRunning,
        graphReady: deviceSession.graphReady,
        recording: deviceSession.recording,
        nativeActive: driverOpen,
        pcmBridgeConnected: false,
        fallbackActive: false,
        clockTicksReceived,
        micTapFramesReceived,
        sessionId: deviceSession.sessionEpoch,
        clockEpoch: u?.clockEpoch ?? deviceSession.sessionEpoch,
        absSamplePos: mergedActive.absSamplePos,
        lastError,
        requested: { ...persistedConfig },
        active: mergedActive,
        unifiedEngine: { running: deviceSession.processReady, telemetry: u },
        latency,
        monitorSlots: [...monitorSlots.entries()].map(([slot, cfg]) => ({ slot, ...cfg })),
        inputTap: { ...inputTapConfig },
        inputTaps: [...inputTapsList],
        master: { ...masterConfig },
        configFile,
      };
    }

    const nativeActive = Boolean(
      proc && proc.exitCode === null && activeInfo.running && !activeInfo.disconnected &&
      (state === 'active' || state === 'recording')
    );
    deviceSession.processReady = Boolean(proc && proc.exitCode === null);
    deviceSession.driverOpened = nativeActive;
    deviceSession.ownerPid = nativeActive && proc ? proc.pid : 0;
    deviceSession.callbackRunning = nativeActive && Number(activeInfo.callbackCount || 0) > 0;
    deviceSession.recording = Boolean(nativeActive && activeInfo.recording);
    return {
      ok: true,
      state,
      owner: nativeActive ? 'legacy' : (state === 'webaudio_active' ? 'webaudio' : 'none'),
      ownerPid: deviceSession.ownerPid,
      sessionEpoch: deviceSession.sessionEpoch,
      processReady: deviceSession.processReady,
      driverOpened: deviceSession.driverOpened,
      callbackRunning: deviceSession.callbackRunning,
      graphReady: nativeActive,
      recording: deviceSession.recording,
      nativeActive,
      pcmBridgeConnected: nativeActive && pcmBridgeConnected,
      fallbackActive: state === 'webaudio_active',
      clockTicksReceived,
      micTapFramesReceived,
      sessionId: activeInfo.sessionId ?? 0,
      clockEpoch: activeInfo.clockEpoch ?? 1,
      absSamplePos: activeInfo.absSamplePos ?? 0,
      lastError,
      requested: { ...persistedConfig },
      active: {
        ...activeInfo,
        running: nativeActive,
        pcmPort: nativeActive ? pcmPort : 0,
      },
      latency,
      monitorSlots: [...monitorSlots.entries()].map(([slot, cfg]) => ({ slot, ...cfg })),
      inputTap: { ...inputTapConfig },
      inputTaps: [...inputTapsList],
      master: { ...masterConfig },
      configFile,
    };
  }

  async function configure(input = {}) {
    const run = operationLock.catch(() => {}).then(async () => {
      if ((deviceSession.recording || activeInfo.recording) && !input.force) {
        return {
          ok: false,
          error: 'No se puede cambiar el controlador de audio mientras hay una grabación activa. Detén la grabación primero.',
          code: 'recording_active_driver_switch_blocked',
          status: getStatus(),
        };
      }
      const nextCfg = normalizeConfig(input, persistedConfig);
      persistedConfig = nextCfg;
      masterConfig.outPairL = nextCfg.mainOutputPairLeft;
      masterConfig.outPairR = nextCfg.mainOutputPairRight;
      await persistConfig();

      await stopNativeDuplex();
      clockTicksReceived = 0;
      micTapFramesReceived = 0;

      if (nextCfg.backend === 'webaudio') {
        liveEngineRef?.setUnifiedEngineActive?.(false);
        if (unifiedBridge.isRunning()) {
          await unifiedBridge.closeDevice().catch(() => {});
        }
        deviceSession.owner = 'webaudio';
        deviceSession.ownerPid = 0;
        deviceSession.driverOpened = false;
        deviceSession.callbackRunning = false;
        deviceSession.graphReady = false;
        deviceSession.recording = false;
        transitionState('webaudio_active', null);
        activeInfo = {
          ...activeInfo,
          running: false,
          recording: false,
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
          resetRequested: false,
          bufferSizeChanged: false,
          dspLoadPct: 0,
          xruns: 0,
        };
        if (liveEngineRef?.startRealtimeOutput) {
          try {
            liveEngineRef.startRealtimeOutput({ sampleRate: nextCfg.sampleRate, blockSize: nextCfg.bufferSize });
          } catch { /* non-fatal */ }
        }
        await liveEngineRef?.reconcileMidiRoutesForEngineMode?.().catch(() => {});
        return { ok: true, status: getStatus() };
      }

      // ATLAS 4.1 P0: Route physical backends (and explicit engine='unified' synthetic) through single unified owner
      const reqBackend = String(nextCfg.backend || '').toLowerCase();
      const wantsUnified =
        input.engine !== 'legacy' &&
        unifiedBridge.isAvailable() &&
        (reqBackend === 'asio' ||
          reqBackend === 'wasapi-exclusive' ||
          reqBackend === 'wasapi-shared' ||
          (reqBackend === 'synthetic' && input.engine === 'unified'));

      if (wantsUnified) {
        transitionState('opening', null);
        try {
          if (deviceSession.recording && unifiedBridge.isRunning()) {
            await unifiedBridge.stopRecording().catch(() => {});
            deviceSession.recording = false;
            activeInfo.recording = false;
          }
          if (!unifiedBridge.isRunning()) {
            await unifiedBridge.start();
          } else if (deviceSession.driverOpened) {
            // Controlled switch: stop transport and close previous driver before opening new one
            // (never open two drivers simultaneously; jmc-audio-engine preserves all tracks/plugins/clips)
            await unifiedBridge.transportStop().catch(() => {});
            await unifiedBridge.closeDevice().catch(() => {});
            deviceSession.driverOpened = false;
            deviceSession.callbackRunning = false;
          }
          const openRes = await unifiedBridge.openDevice({
            backend: reqBackend,
            inputDeviceId: nextCfg.deviceId || input.inputDeviceId || '',
            outputDeviceId: nextCfg.outputDeviceId || '',
            sampleRate: nextCfg.sampleRate,
            blockSize: nextCfg.bufferSize,
            outPairL: nextCfg.mainOutputPairLeft,
            outPairR: nextCfg.mainOutputPairRight,
          });
          const validOutputChannels = Number(openRes?.outputChannels || 0) > 0 || reqBackend === 'synthetic';
          if (!openRes?.ok || !validOutputChannels) {
            deviceSession.owner = 'none';
            deviceSession.ownerPid = 0;
            deviceSession.driverOpened = false;
            deviceSession.callbackRunning = false;
            deviceSession.graphReady = false;
            activeInfo.running = false;
            activeInfo.openedDevice = '';
            activeInfo.openedOutputDevice = '';
            activeInfo.effectiveSampleRate = 0;
            activeInfo.effectiveBuffer = 0;
            liveEngineRef?.setUnifiedEngineActive?.(false);
            liveEngineRef?.setNativeOutputActive?.(false);
            const errMsg = openRes?.error || (!validOutputChannels ? `El dispositivo ${reqBackend} no expuso canales de salida operativos.` : `Error abriendo ${reqBackend}`);
            transitionState('driver_error', errMsg);
            return { ok: false, unified: true, error: errMsg, status: getStatus() };
          }
          deviceSession.owner = 'unified';
          deviceSession.ownerPid = unifiedBridge.getPid();
          deviceSession.sessionEpoch += 1;
          deviceSession.processReady = true;
          deviceSession.driverOpened = true;
          deviceSession.graphReady = true;
          deviceSession.recording = false;

          activeInfo = {
            ...activeInfo,
            running: true,
            recording: false,
            backend: openRes.backend || reqBackend,
            requestedDevice: nextCfg.deviceId || 'default',
            openedDevice: openRes.driverName || nextCfg.deviceId || reqBackend,
            openedOutputDevice: openRes.driverName || nextCfg.outputDeviceId || reqBackend,
            requestedSampleRate: nextCfg.sampleRate,
            effectiveSampleRate: Number(openRes.sampleRate) || nextCfg.sampleRate,
            requestedBuffer: nextCfg.bufferSize,
            effectiveBuffer: Number(openRes.blockSize) || nextCfg.bufferSize,
            inputChannels: Number(openRes.inputChannels) || 2,
            outputChannels: Number(openRes.outputChannels) || 2,
            inputLatencyFrames: Number(openRes.inputLatencySamples) || 0,
            outputLatencyFrames: Number(openRes.outputLatencySamples) || 0,
            discrepancyReason: openRes.discrepancyReason || '',
            disconnected: false,
          };

          // Hydrate master & monitor slots into unified engine BEFORE enabling unified output authority
          await unifiedBridge.setMaster(masterConfig.gain, masterConfig.muted).catch(() => {});
          for (const [slot, cfg] of monitorSlots.entries()) {
            const trackId = Number.isInteger(cfg.trackId) && cfg.trackId >= 0 ? cfg.trackId : (slot + 1);
            await unifiedBridge.configureTrack({
              trackId,
              kind: 'audio',
              inputEnabled: Boolean(cfg.enabled),
              stereo: Boolean(cfg.stereo),
              chL: cfg.inputChL,
              chR: cfg.inputChR,
              monitorEnabled: Boolean(cfg.enabled && !cfg.muted),
              recArmed: Boolean(cfg.recArmed),
              muted: Boolean(cfg.muted),
              solo: Boolean(cfg.solo),
              gain: cfg.gain,
              pan: cfg.pan,
            }).catch(() => {});
          }

          liveEngineRef?.setUnifiedEngineActive?.(true);
          await liveEngineRef?.reconcileMidiRoutesForEngineMode?.().catch(() => {});
          transitionState('active', null);
          logEvent('configured_unified', {
            backend: activeInfo.backend,
            openedDevice: activeInfo.openedDevice,
            ownerPid: deviceSession.ownerPid,
            sessionEpoch: deviceSession.sessionEpoch,
            effectiveSampleRate: activeInfo.effectiveSampleRate,
            effectiveBuffer: activeInfo.effectiveBuffer,
          });
          return { ok: true, unified: true, device: openRes, status: getStatus() };
        } catch (err) {
          deviceSession.owner = 'none';
          deviceSession.driverOpened = false;
          deviceSession.graphReady = false;
          liveEngineRef?.setUnifiedEngineActive?.(false);
          const msg = err instanceof Error ? err.message : String(err);
          transitionState('driver_error', msg);
          return { ok: false, unified: true, error: msg, status: getStatus() };
        }
      }

      // Legacy duplex fallback (only for explicit legacy/synthetic tests)
      liveEngineRef?.setUnifiedEngineActive?.(false);
      if (unifiedBridge.isRunning()) {
        await unifiedBridge.closeDevice().catch(() => {});
      }
      deviceSession.owner = 'legacy';
      deviceSession.sessionEpoch += 1;

      const bin = signalEnginePath();
      if (!bin) {
        transitionState('driver_error', 'jmc-signal-engine no está compilado en esta instalación.');
        return { ok: false, error: lastError, status: getStatus() };
      }

      transitionState('opening', null);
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
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(res);
          }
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
              activeInfo.disconnected = false;
              activeInfo.resetRequested = false;
              activeInfo.bufferSizeChanged = false;
              applyStatusPayload(ev);
              pcmPort = Number(ev.pcmPort) || 0;
              transitionState('active', null);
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
            invalidateNativeSession('disconnected', `Motor de audio nativo cerrado inesperadamente (code=${code ?? signal}).`);
          }
        });
      });

      if (!startResult.ok) {
        await stopNativeDuplex();
        activeInfo.openedDevice = '';
        activeInfo.openedOutputDevice = '';
        transitionState('driver_error', startResult.error);
        return { ok: false, error: lastError, status: getStatus() };
      }

      // Re-apply master + all monitor slots + physical input tap + TCP bridge
      sendCommand({ cmd: 'set_master', ...masterConfig });
      for (const [slot, cfg] of monitorSlots.entries()) {
        sendCommand({ cmd: 'set_monitor', slot, ...cfg });
      }
      if (inputTapsList.length > 0) {
        sendCommand({ cmd: 'set_input_taps', taps: inputTapsList });
      } else if (inputTapConfig.enabled) {
        sendCommand({ cmd: 'set_input_tap', ...inputTapConfig });
      }
      if (pcmPort > 0) await connectPcmBridge(pcmPort);

      // Sync SIGNAL LIVE engine to exact effective sample rate & buffer size
      if (liveEngineRef?.startRealtimeOutput) {
        try {
          liveEngineRef.startRealtimeOutput({
            sampleRate: activeInfo.effectiveSampleRate || nextCfg.sampleRate,
            blockSize: activeInfo.effectiveBuffer || nextCfg.bufferSize,
          });
        } catch { /* non-fatal */ }
      }

      statusPollTimer = setInterval(() => {
        if (proc && proc.exitCode === null) sendCommand({ cmd: 'status' });
      }, 250);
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

  /**
   * ATLAS 4.1 P0 / BUG-008: Single-owner recording inside the ALREADY OPEN session (unified OR legacy)!
   * Never spawns a second process, never reopens ASIO, never changes PID/epoch, never drops live monitoring.
   */
  async function startDuplexRecording({ arm = [0], outDir, prefix = 'take', format = 'float32', vstiTrackId, projectStartSec, excludePlaybackTrackId } = {}) {
    const captureVsti = vstiTrackId !== undefined;
    if (captureVsti && deviceSession.owner !== 'unified') {
      return { ok: false, error: 'La captura digital VSTi requiere una sesión activa del motor unificado.' };
    }
    if (deviceSession.owner === 'unified') {
      syncUnifiedTelemetryIntoSession();
      if (!deviceSession.processReady || !deviceSession.driverOpened) {
        return { ok: false, error: 'El dispositivo nativo de audio no está activo. Ábrelo antes de grabar.' };
      }
      if (deviceSession.recording) {
        return { ok: false, error: 'Ya existe una grabación activa en el motor unificado.' };
      }
      const maxIn = Math.max(1, Number(activeInfo.inputChannels) || 32);
      const cleanArm = captureVsti ? [] : (Array.isArray(arm) ? arm : [0])
        .map(Number)
        .filter((c) => Number.isInteger(c) && c >= 0 && c < maxIn);
      if (!captureVsti && cleanArm.length === 0) {
        return { ok: false, error: 'Ningún canal físico válido armado para grabación.' };
      }
      try {
        unifiedRecTrackMap = new Map();
        for (let i = 0; i < cleanArm.length; i++) {
          const ch = cleanArm[i];
          // Reuse existing monitor slot matching this physical input if present, else assign deterministic trackId
          let existingSlot = null;
          for (const [slotIdx, cfg] of monitorSlots.entries()) {
            if (cfg.inputChL === ch) {
              existingSlot = { slotIdx, cfg };
              break;
            }
          }
          const trackId = existingSlot
            ? (Number.isInteger(existingSlot.cfg.trackId) && existingSlot.cfg.trackId >= 0 ? existingSlot.cfg.trackId : (existingSlot.slotIdx + 1))
            : (1000 + ch);
          const monOn = existingSlot ? Boolean(existingSlot.cfg.enabled && !existingSlot.cfg.muted) : false;
          unifiedRecTrackMap.set(trackId, { ch, trackId, existingSlot });
          await unifiedBridge.configureTrack({
            trackId,
            kind: 'audio',
            inputEnabled: true,
            stereo: existingSlot ? Boolean(existingSlot.cfg.stereo) : false,
            chL: ch,
            chR: existingSlot ? existingSlot.cfg.inputChR : ch,
            monitorEnabled: monOn,
            recArmed: true,
            muted: existingSlot ? Boolean(existingSlot.cfg.muted) : false,
            solo: existingSlot ? Boolean(existingSlot.cfg.solo) : false,
            gain: existingSlot ? existingSlot.cfg.gain : 1.0,
            pan: existingSlot ? existingSlot.cfg.pan : 0.0,
          });
        }
        const tele = unifiedBridge.getLatestTelemetry();
        const targetSamplePos = projectStartSec === undefined
          ? Number(tele?.absSamplePos || 0)
          : Math.round(projectStartSec * activeInfo.effectiveSampleRate);
        const recAck = await unifiedBridge.startRecordingAt(targetSamplePos, String(outDir), {
          preserveRaw: true,
          vstiTrackId,
          excludePlaybackTrackId,
        });
        if (!recAck?.ok) {
          return { ok: false, error: recAck?.error || 'Error iniciando grabación en motor unificado.' };
        }
        deviceSession.recording = true;
        activeInfo.recording = true;
        transitionState('recording', null);
        logEvent('unified_record_started', {
          ownerPid: deviceSession.ownerPid,
          sessionEpoch: deviceSession.sessionEpoch,
          arm: cleanArm,
          targetSamplePos,
          nonDestructive: true,
          sampleRate: activeInfo.effectiveSampleRate,
          buffer: activeInfo.effectiveBuffer,
        });
        return {
          ok: true,
          owner: 'unified',
          ownerPid: deviceSession.ownerPid,
          sessionEpoch: deviceSession.sessionEpoch,
          backend: activeInfo.backend,
          sampleRate: activeInfo.effectiveSampleRate,
          effectiveBuffer: activeInfo.effectiveBuffer,
          arm: cleanArm,
          format: !captureVsti && format === 'pcm24' ? 'pcm24' : 'float32',
          sessionId: deviceSession.sessionEpoch,
          clockEpoch: tele?.clockEpoch ?? deviceSession.sessionEpoch,
          armSamplePos: targetSamplePos,
          nonDestructive: true,
        };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }

    if (!proc || proc.exitCode !== null || !activeInfo.running || activeInfo.disconnected) {
      return { ok: false, error: 'El dispositivo nativo de audio no está activo. Ábrelo antes de grabar.' };
    }
    if (activeInfo.recording) {
      return { ok: false, error: 'Ya existe una grabación activa en la sesión dúplex.' };
    }
    const cleanArm = (Array.isArray(arm) ? arm : [0])
      .map(Number)
      .filter((c) => Number.isInteger(c) && c >= 0 && c < Math.max(1, activeInfo.inputChannels || 32));
    if (cleanArm.length === 0) {
      return { ok: false, error: 'Ningún canal físico válido armado para grabación.' };
    }
    const waiter = waitForEvent((ev) => ev.event === 'record_started' || ev.event === 'record_error', 4000);
    const sent = sendCommand({
      cmd: 'start_record',
      outDir: String(outDir),
      prefix: String(prefix || 'take'),
      format: format === 'pcm24' ? 'pcm24' : 'float32',
      arm: cleanArm,
    });
    if (!sent) return { ok: false, error: 'No se pudo enviar comando start_record al motor dúplex.' };
    try {
      const ev = await waiter;
      if (!ev.ok) {
        if (ev.error === 'cannot_open_wav') transitionState('storage_error', 'No se pudo abrir archivo WAV en disco.');
        return { ok: false, error: ev.error || 'Error iniciando grabación dúplex.' };
      }
      activeInfo.recording = true;
      transitionState('recording', null);
      logEvent('duplex_record_started', { arm: cleanArm, format, sampleRate: activeInfo.effectiveSampleRate, buffer: activeInfo.effectiveBuffer });
      return {
        ok: true,
        owner: 'legacy',
        ownerPid: proc ? proc.pid : 0,
        sessionEpoch: deviceSession.sessionEpoch,
        backend: activeInfo.backend,
        sampleRate: activeInfo.effectiveSampleRate,
        effectiveBuffer: activeInfo.effectiveBuffer,
        arm: cleanArm,
        format: format === 'pcm24' ? 'pcm24' : 'float32',
        sessionId: ev.sessionId ?? activeInfo.sessionId ?? 0,
        clockEpoch: ev.clockEpoch ?? activeInfo.clockEpoch ?? 1,
        armSamplePos: ev.armSamplePos ?? activeInfo.absSamplePos ?? 0,
      };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async function stopDuplexRecording() {
    if (deviceSession.owner === 'unified') {
      if (!unifiedBridge.isRunning()) {
        deviceSession.recording = false;
        activeInfo.recording = false;
        return { ok: false, error: 'Motor unificado no está en ejecución.' };
      }
      try {
        const stopAck = await unifiedBridge.stopRecording();
        deviceSession.recording = false;
        activeInfo.recording = false;
        // Disarm temporary recording tracks without altering user MON state
        for (const [trackId, meta] of unifiedRecTrackMap.entries()) {
          if (meta.existingSlot) {
            const c = meta.existingSlot.cfg;
            await unifiedBridge.configureTrack({
              trackId,
              kind: 'audio',
              inputEnabled: Boolean(c.enabled),
              stereo: Boolean(c.stereo),
              chL: c.inputChL,
              chR: c.inputChR,
              monitorEnabled: Boolean(c.enabled && !c.muted),
              recArmed: false,
              muted: Boolean(c.muted),
              solo: Boolean(c.solo),
              gain: c.gain,
              pan: c.pan,
            }).catch(() => {});
          } else {
            await unifiedBridge.removeTrack(trackId).catch(() => {});
          }
        }
        const files = (Array.isArray(stopAck?.files) ? stopAck.files : []).map((f) => {
          const meta = unifiedRecTrackMap.get(Number(f.trackId));
          const ch = meta ? meta.ch : Math.max(0, Number(f.trackId) >= 1000 ? Number(f.trackId) - 1000 : Number(f.trackId) - 1);
          return {
            channel: ch,
            trackId: Number(f.trackId),
            path: f.filePath,
            frames: Number(f.framesWritten || 0),
            framesTrimmed: Number(f.framesTrimmed || 0),
            overruns: Number(f.overruns || 0),
            firstDeviceSamplePos: Number(f.firstDeviceSamplePos ?? -1),
            lastDeviceSamplePos: Number(f.lastDeviceSamplePos ?? -1),
            projectStartSample: Number(f.projectStartSample ?? 0),
            clockEpoch: Number(f.clockEpoch ?? deviceSession.sessionEpoch),
            compensationOffsetSamples: Number(f.compensationOffsetSamples ?? 0),
            sampleRate: Number(f.sampleRate || activeInfo.effectiveSampleRate || 48000),
            channels: Number(f.channels || 1),
            nonDestructive: Boolean(f.nonDestructive),
          };
        });
        unifiedRecTrackMap.clear();
        if (deviceSession.driverOpened && !activeInfo.disconnected) {
          transitionState('active', null);
        }
        const writtenFrames = files.length > 0 ? Math.min(...files.map((f) => f.frames)) : 0;
        const overrunFrames = files.reduce((s, f) => s + f.overruns, 0);
        logEvent('unified_record_stopped', {
          ownerPid: deviceSession.ownerPid,
          sessionEpoch: deviceSession.sessionEpoch,
          files: files.length,
          writtenFrames,
          overrunFrames,
        });
        return {
          ok: Boolean(stopAck?.ok),
          event: 'record_done',
          owner: 'unified',
          ownerPid: deviceSession.ownerPid,
          sessionEpoch: deviceSession.sessionEpoch,
          backend: activeInfo.backend,
          sampleRate: activeInfo.effectiveSampleRate,
          capturedFrames: writtenFrames,
          writtenFrames,
          overrunFrames,
          storageError: stopAck?.ok === false,
          error: stopAck?.error,
          files,
          midiEvents: stopAck?.midiEvents || [],
        };
      } catch (e) {
        deviceSession.recording = false;
        activeInfo.recording = false;
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }

    if (!proc || proc.exitCode !== null) {
      activeInfo.recording = false;
      return { ok: false, error: 'Motor dúplex no está en ejecución.' };
    }
    const waiter = waitForEvent((ev) => ev.event === 'record_done' || (ev.recording === false && ev.ok === true), 6000);
    sendCommand({ cmd: 'stop_record' });
    try {
      const ev = await waiter;
      activeInfo.recording = false;
      if (ev.storageError) {
        transitionState('storage_error', 'Error de escritura en disco durante la grabación (toma parcial preservada).');
      } else if (activeInfo.running && !activeInfo.disconnected) {
        transitionState('active', null);
      }
      logEvent('duplex_record_stopped', {
        capturedFrames: ev.capturedFrames ?? 0,
        writtenFrames: ev.writtenFrames ?? 0,
        overrunFrames: ev.overrunFrames ?? 0,
        storageError: Boolean(ev.storageError),
      });
      return ev;
    } catch (e) {
      activeInfo.recording = false;
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  function setMonitorChannel(cfg = {}) {
    const slot = Math.max(0, Math.min(15, Math.round(Number(cfg.slot ?? 0))));
    const prev = monitorSlots.get(slot) || {
      trackId: slot + 1,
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
      recArmed: false,
      extFxBypass: false,
      eqLow: 0,
      eqMid: 0,
      eqHigh: 0,
      comp: false,
      reverb: 0,
    };
    const next = { ...prev };
    if (cfg.trackId != null && Number.isInteger(Number(cfg.trackId)) && Number(cfg.trackId) >= 0) next.trackId = Number(cfg.trackId);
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
    if (typeof cfg.recArmed === 'boolean') next.recArmed = cfg.recArmed;
    if (typeof cfg.extFxBypass === 'boolean') next.extFxBypass = cfg.extFxBypass;
    if (cfg.eqLow != null && Number.isFinite(Number(cfg.eqLow))) next.eqLow = Math.max(-18, Math.min(18, Number(cfg.eqLow)));
    if (cfg.eqMid != null && Number.isFinite(Number(cfg.eqMid))) next.eqMid = Math.max(-18, Math.min(18, Number(cfg.eqMid)));
    if (cfg.eqHigh != null && Number.isFinite(Number(cfg.eqHigh))) next.eqHigh = Math.max(-18, Math.min(18, Number(cfg.eqHigh)));
    if (typeof cfg.comp === 'boolean') next.comp = cfg.comp;
    if (cfg.reverb != null && Number.isFinite(Number(cfg.reverb))) next.reverb = Math.max(0, Math.min(1, Number(cfg.reverb)));
    monitorSlots.set(slot, next);

    if (deviceSession.owner === 'unified' && deviceSession.driverOpened && unifiedBridge.isRunning()) {
      const trackId = Number.isInteger(next.trackId) && next.trackId >= 0 ? next.trackId : (slot + 1);
      void unifiedBridge.configureTrack({
        trackId,
        kind: 'audio',
        inputEnabled: Boolean(next.enabled),
        stereo: Boolean(next.stereo),
        chL: next.inputChL,
        chR: next.inputChR,
        monitorEnabled: Boolean(next.enabled && !next.muted),
        recArmed: Boolean(next.recArmed),
        muted: Boolean(next.muted),
        solo: Boolean(next.solo),
        gain: next.gain,
        pan: next.pan,
      }).catch(() => {});
      return { ok: true, slot, trackId, owner: 'unified', appliedToNative: true, config: next };
    }

    const sent = sendCommand({ cmd: 'set_monitor', slot, ...next });
    return { ok: true, slot, owner: 'legacy', appliedToNative: sent, config: next };
  }

  /**
   * BUG-017: Deterministically synchronize all active physical monitor channels (0..15)
   * and disable any stale slots no longer present.
   */
  function setMonitorChannels(list = []) {
    const activeSlots = new Set();
    const results = [];
    for (const item of Array.isArray(list) ? list : []) {
      const r = setMonitorChannel(item);
      activeSlots.add(r.slot);
      results.push(r);
    }
    for (const existingSlot of [...monitorSlots.keys()]) {
      if (!activeSlots.has(existingSlot)) {
        const disabled = setMonitorChannel({ slot: existingSlot, enabled: false, muted: true, gain: 0, solo: false, extFxBypass: false });
        monitorSlots.delete(existingSlot);
        results.push(disabled);
      }
    }
    return { ok: true, count: activeSlots.size, results };
  }

  let inputTapsList = [];

  function setInputTap(cfg = {}) {
    inputTapConfig = {
      enabled: Boolean(cfg.enabled),
      trackId: Math.max(0, Math.round(Number(cfg.trackId ?? inputTapConfig.trackId) || 0)),
      inputChL: Math.max(0, Math.round(Number(cfg.inputChL ?? inputTapConfig.inputChL) || 0)),
      inputChR: Math.max(0, Math.round(Number(cfg.inputChR ?? inputTapConfig.inputChR) || 0)),
      stereo: Boolean(cfg.stereo),
      monoSum: Boolean(cfg.monoSum),
    };
    inputTapsList = inputTapConfig.enabled ? [{ ...inputTapConfig }] : [];
    const sent = sendCommand({ cmd: 'set_input_tap', ...inputTapConfig });
    return { ok: true, appliedToNative: sent, inputTap: { ...inputTapConfig } };
  }

  function setInputTaps(taps = []) {
    const normalized = (Array.isArray(taps) ? taps : [])
      .slice(0, 8)
      .map((cfg) => ({
        enabled: cfg.enabled !== false,
        trackId: Math.max(0, Math.round(Number(cfg.trackId) || 0)),
        inputChL: Math.max(0, Math.round(Number(cfg.inputChL) || 0)),
        inputChR: Math.max(0, Math.round(Number(cfg.inputChR ?? cfg.inputChL) || 0)),
        stereo: Boolean(cfg.stereo),
        monoSum: Boolean(cfg.monoSum),
      }));
    inputTapsList = normalized;
    if (normalized.length > 0) {
      inputTapConfig = { ...normalized[0] };
    } else {
      inputTapConfig = { ...inputTapConfig, enabled: false };
    }
    const sent = sendCommand({ cmd: 'set_input_taps', taps: normalized });
    return { ok: true, appliedToNative: sent, count: normalized.length, taps: normalized };
  }

  function setMaster(cfg = {}) {
    if (cfg.gain != null && Number.isFinite(Number(cfg.gain))) masterConfig.gain = Math.max(0, Math.min(2, Number(cfg.gain)));
    if (typeof cfg.muted === 'boolean') masterConfig.muted = cfg.muted;
    if (cfg.outPairL != null) masterConfig.outPairL = Math.max(0, Math.round(Number(cfg.outPairL)));
    if (cfg.outPairR != null) masterConfig.outPairR = Math.max(0, Math.round(Number(cfg.outPairR)));
    if (deviceSession.owner === 'unified' && deviceSession.driverOpened && unifiedBridge.isRunning()) {
      void unifiedBridge.setMaster(masterConfig.gain, masterConfig.muted).catch(() => {});
      return { ok: true, owner: 'unified', appliedToNative: true, master: { ...masterConfig } };
    }
    const sent = sendCommand({ cmd: 'set_master', ...masterConfig });
    return { ok: true, owner: 'legacy', appliedToNative: sent, master: { ...masterConfig } };
  }

  async function runLoopbackCalibration({ inputCh = 0, timeoutMs = 2500 } = {}) {
    const ch = Math.max(0, Math.round(Number(inputCh) || 0));
    if (deviceSession.owner === 'unified' && deviceSession.driverOpened && unifiedBridge.isRunning()) {
      activeInfo.loopback = { running: true, completed: false, measuredSamples: -1, measuredMs: -1, measuredPeak: 0 };
      await unifiedBridge.loopbackPulse(ch);
      const deadline = Date.now() + Math.max(500, Math.min(5000, Number(timeoutMs) || 2500));
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
        const tele = await unifiedBridge.getStatus().catch(() => unifiedBridge.getLatestTelemetry());
        const lb = tele?.loopback;
        if (lb?.completed) {
          const sr = Math.max(8000, Number(tele?.sampleRate || activeInfo.effectiveSampleRate) || 48000);
          const samples = Number(lb.measuredSamples);
          const measuredMs = samples >= 0 ? Number(((samples * 1000) / sr).toFixed(2)) : null;
          activeInfo.loopback = lb;
          logEvent('loopback_calibrated', { owner: 'unified', inputCh: ch, samples, measuredMs, peak: lb.measuredPeak });
          return {
            ok: samples >= 0,
            owner: 'unified',
            completed: true,
            inputCh: ch,
            measuredSamples: samples,
            measuredMs,
            measuredPeak: lb.measuredPeak,
            sampleRate: sr,
            message: samples >= 0
              ? `Latencia real medida por loopback: ${measuredMs} ms (${samples} muestras @ ${sr} Hz)`
              : 'No se detectó el impulso de retorno. Conecta físicamente Out 1 -> In 1 con un cable TRS/TS y sube la ganancia.',
          };
        }
      }
      return { ok: false, completed: false, error: 'Tiempo agotado esperando calibración loopback.' };
    }

    if (!proc || proc.exitCode !== null || !activeInfo.running) {
      return {
        ok: false,
        error: 'El motor full-duplex nativo (ASIO/WASAPI) no está activo. Abre un dispositivo nativo primero.',
      };
    }
    activeInfo.loopback = { running: true, completed: false, measuredSamples: -1, measuredMs: -1, measuredPeak: 0 };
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
    return { ok: false, completed: false, error: 'Tiempo agotado esperando calibración loopback.' };
  }

  async function buildDiagnosticReport(extraSources = {}) {
    let devicesSnapshot = null;
    try { devicesSnapshot = await signalDevices(); } catch { devicesSnapshot = { ok: false }; }
    const status = getStatus();
    return {
      generatedAt: new Date().toISOString(),
      app: 'JMC Studio ATLAS — Unified Core',
      version: process.env.JMC_DESKTOP_VERSION || (() => { try { return JSON.parse(fs.readFileSync(path.resolve(HERE, '../version.json'), 'utf8')).version; } catch { return '4.1.5'; } })(),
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
      if(p==='/api/audio/unified/master-capture'&&req.method==='GET')return sendJson(res,200,{ok:true,busy:masterCaptureBusy,frames:masterCaptureProgress});
      if(p==='/api/audio/unified/master-capture'&&req.method==='DELETE'){
        masterCaptureCancel?.();return sendJson(res,200,{ok:true});
      }
      if(masterCaptureBusy && req.method==='POST' && p!=='/api/audio/unified/master-capture')return sendJson(res,409,{ok:false,error:'Captura maestra en curso.'});
      if (p === '/api/audio/device/status' && req.method === 'GET') {
        if (deviceSession.owner === 'legacy' && proc && proc.exitCode === null) sendCommand({ cmd: 'status' });
        return sendJson(res, 200, getStatus());
      }
      if (p === '/api/audio/device/configure' && req.method === 'POST') {
        const body = await readJson(req);
        const result = await configure(body);
        return sendJson(res, result.ok ? 200 : 422, result);
      }
      if (p === '/api/audio/device/close' && req.method === 'POST') {
        liveEngineRef?.setUnifiedEngineActive?.(false);
        if (unifiedBridge.isRunning()) {
          await unifiedBridge.closeDevice().catch(() => {});
        }
        await stopNativeDuplex();
        deviceSession.owner = 'none';
        deviceSession.ownerPid = 0;
        deviceSession.driverOpened = false;
        deviceSession.callbackRunning = false;
        deviceSession.graphReady = false;
        deviceSession.recording = false;
        transitionState('closed', null);
        return sendJson(res, 200, { ok: true, status: getStatus() });
      }
      if (p === '/api/audio/device/monitor' && req.method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 200, setMonitorChannel(body));
      }
      if (p === '/api/audio/device/monitors' && req.method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 200, setMonitorChannels(body.channels || []));
      }
      if (p === '/api/audio/device/input-tap' && req.method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 200, setInputTap(body));
      }
      if (p === '/api/audio/device/input-taps' && req.method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 200, setInputTaps(body.taps || []));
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
      if (p === '/api/audio/unified/devices' && req.method === 'GET') {
        if (!unifiedBridge.isAvailable()) {
          return sendJson(res, 503, { ok: false, error: 'jmc-audio-engine no disponible.' });
        }
        // Enumerating devices starts the process if needed, NEVER marks driverOpened or silences active audio
        if (!unifiedBridge.isRunning()) await unifiedBridge.start();
        return sendJson(res, 200, await unifiedBridge.listDevices());
      }
      if (p === '/api/audio/unified/start' && req.method === 'POST') {
        const body = await readJson(req);
        if (body.backend) {
          const cfgRes = await configure({ ...body, engine: 'unified' });
          return sendJson(res, cfgRes.ok ? 200 : 422, cfgRes);
        }
        const resStart = await unifiedBridge.start();
        return sendJson(res, 200, { ok: true, ...resStart });
      }
      if (p === '/api/audio/unified/stop' && req.method === 'POST') {
        liveEngineRef?.setUnifiedEngineActive?.(false);
        deviceSession.owner = 'none';
        deviceSession.ownerPid = 0;
        deviceSession.driverOpened = false;
        deviceSession.callbackRunning = false;
        deviceSession.graphReady = false;
        deviceSession.recording = false;
        return sendJson(res, 200, await unifiedBridge.stop());
      }
      if (p === '/api/audio/unified/master-capture' && req.method === 'POST') {
        const body=await readJson(req);
        const start=Number(body.startSec),end=Number(body.endSec);
        const expected=Array.isArray(body.expected)?body.expected:[];
        if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<=start||end>3600||expected.length>128||expected.some(x=>!Number.isInteger(x)||x<0||x>2147483647))
          return sendJson(res,400,{ok:false,error:'Rango o pistas de captura inválidos.'});
        if(masterCaptureBusy||deviceSession.owner!=='unified'||!deviceSession.driverOpened||!unifiedBridge.isRunning())
          return sendJson(res,409,{ok:false,error:'Dispositivo nativo no disponible o captura ocupada.'});
        masterCaptureBusy=true;masterCaptureProgress=0;
        let dir=null,started=false,aborted=false;
        const cancel=()=>{if(!res.writableEnded)aborted=true;};masterCaptureCancel=cancel;
        res.once('close',cancel);
        try{
          dir=await mkdtemp(path.join(os.tmpdir(),'jmc-master-'));
          const file=path.join(dir,'master.wav');
          const ack=await unifiedBridge.sendCommand({cmd:'master_capture_start',outPath:file,startSec:start,endSec:end,expected:expected.join(',')});
          if(!ack?.ok)throw Error(ack?.error||'No se pudo iniciar captura nativa.');
          started=true;
          const deadline=Date.now()+end*1000+60000;
          while(!aborted&&!res.destroyed){
            if(Date.now()>deadline)throw Error('Tiempo de espera agotado en captura nativa.');
            const state=await unifiedBridge.sendCommand({cmd:'master_capture_status'});
            if(!state?.ok)throw Error(state?.error||'Captura sin respuesta.');
            masterCaptureProgress=Number(state.frames)||0;
            if(state.done)break;
            await new Promise(resolve=>setTimeout(resolve,200));
          }
          if(aborted||res.destroyed){
            const finished=await unifiedBridge.sendCommand({cmd:'master_capture_finish',cancel:true},{timeoutMs:15000});
            if(!finished?.ok)throw Error(finished?.error||'No se pudo cancelar la captura.');
            started=false;
            if(!res.destroyed)sendJson(res,409,{ok:false,error:'Captura cancelada.'});return;
          }
          const done=await unifiedBridge.sendCommand({cmd:'master_capture_finish',cancel:false},{timeoutMs:15000});
          started=false;
          if(!done?.ok)throw Error(done?.error||'No se pudo finalizar captura.');
          const size=(await fs.promises.stat(file)).size;
          res.writeHead(200,{'Content-Type':'audio/wav','Content-Length':size,'Cache-Control':'no-store'});
          await pipeline(fs.createReadStream(file),res);
        }catch(e){
          if(started){const finished=await unifiedBridge.sendCommand({cmd:'master_capture_finish',cancel:true},{timeoutMs:15000}).catch(()=>null);if(finished?.ok)started=false;}
          if(!res.destroyed&&!res.headersSent)return sendJson(res,422,{ok:false,error:String(e.message||e)});
        }finally{
          if(started)await unifiedBridge.sendCommand({cmd:'master_capture_finish',cancel:true},{timeoutMs:15000}).catch(()=>{});
          if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>{});
          masterCaptureBusy=false;masterCaptureCancel=null;res.removeListener('close',cancel);
        }
        return;
      }
      if (p === '/api/audio/unified/command' && req.method === 'POST') {
        const body = await readJson(req);
        if(String(body.cmd||'').startsWith('master_capture_'))return sendJson(res,403,{ok:false,error:'Comando reservado a exportación.'});
        if (!unifiedBridge.isRunning()) await unifiedBridge.start();
        return sendJson(res, 200, await unifiedBridge.sendCommand(body));
      }
      if (p === '/api/audio/unified/clip-upload' && req.method === 'POST') {
        const q = url.searchParams;
        const rawKey = String(q.get('clipKey') || `clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
          .replace(/[^a-zA-Z0-9._-]/g, '_');
        const clipDir = await (stagedClipDirectory ??= mkdtemp(path.join(os.tmpdir(), 'jmc-atlas-clips-')));
        const uploadId = randomUUID();
        const wavPath = path.join(clipDir, `${uploadId}.wav`);
        const fd = await open(wavPath, 'wx');
        let retained = false;
        let total = 0;
        const maxWavBytes = 256 * 1024 * 1024;
        try {
          for await (const chunk of req) {
            total += chunk.length;
            if (total > maxWavBytes) {
              return sendJson(res, 413, { ok: false, error: 'Archivo WAV demasiado grande (>256 MB).' });
            }
            await fd.writeFile(chunk);
          }
          if (total < 44) return sendJson(res, 400, { ok: false, error: 'Payload WAV invalido o vacio.' });
          await fd.close();
          stagedClips.set(uploadId, wavPath);
          retained = true;
        } finally {
          if (!retained) {
            await fd.close().catch(() => {});
            await rm(wavPath, { force: true }).catch(() => {});
          }
        }

        // Optional immediate load into a track if trackId query param is provided
        const trackIdParam = q.get('trackId');
        if (trackIdParam != null && trackIdParam !== '' && unifiedBridge.isRunning()) {
          const tid = Number(trackIdParam);
          if (Number.isInteger(tid) && tid >= 0) {
            const loadRes = await unifiedBridge.loadAudioClip({
              trackId: tid,
              clipId: String(q.get('clipId') || rawKey),
              wavPath,
              startSample: Math.max(0, Math.round(Number(q.get('startSample') || 0))),
              trimStartSample: Math.max(0, Math.round(Number(q.get('trimStartSample') || 0))),
              lengthSamples: Math.max(0, Math.round(Number(q.get('lengthSamples') || 0))),
              gain: q.get('gain') != null && q.get('gain') !== '' && Number.isFinite(Number(q.get('gain'))) ? Number(q.get('gain')) : 1.0,
              clearExisting: q.get('clearExisting') === '1' || q.get('clearExisting') === 'true',
            });
            return sendJson(res, loadRes?.ok ? 200 : 422, { ok: Boolean(loadRes?.ok), wavPath, uploadId, clipKey: rawKey, ...loadRes });
          }
        }
        return sendJson(res, 200, { ok: true, wavPath, uploadId, clipKey: rawKey, bytes: total });
      }
      if (p === '/api/audio/unified/clip-release' && req.method === 'POST') {
        const { uploadId } = await readJson(req);
        const wavPath = stagedClips.get(uploadId);
        if (wavPath) {
          await rm(wavPath, { force: true });
          stagedClips.delete(uploadId);
        }
        return sendJson(res, 200, { ok: true });
      }
      if (p === '/api/audio/unified/telemetry' && req.method === 'GET') {
        const status = getStatus();
        return sendJson(res, 200, {
          ok: true,
          owner: status.owner,
          ownerPid: status.ownerPid,
          sessionEpoch: status.sessionEpoch,
          driverOpened: status.driverOpened,
          pcmBridgeConnected: status.pcmBridgeConnected,
          effectiveSampleRate: status.active.effectiveSampleRate,
          effectiveBuffer: status.active.effectiveBuffer,
          running: unifiedBridge.isRunning(),
          telemetry: status.owner === 'unified' && status.driverOpened ? unifiedBridge.getLatestTelemetry() : null,
        });
      }
      if (p === '/api/audio/diagnostics/export' && req.method === 'GET') {
        const report = await buildDiagnosticReport(extraSources);
        report.unifiedEngine = {
          available: unifiedBridge.isAvailable(),
          running: unifiedBridge.isRunning(),
          ownerPid: deviceSession.ownerPid,
          sessionEpoch: deviceSession.sessionEpoch,
          driverOpened: deviceSession.driverOpened,
          telemetry: unifiedBridge.getLatestTelemetry(),
        };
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

  // The desktop's existing WebMIDI router owns physical MIDI on every audio backend.
  const unifiedBridge = createUnifiedEngineBridge({ externalMidi: true });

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

  async function close() {
    liveEngineRef?.setUnifiedEngineActive?.(false);
    await unifiedBridge.stop();
    await stopNativeDuplex();
    const directory = await stagedClipDirectory?.catch(() => null);
    stagedClipDirectory = undefined;
    stagedClips.clear();
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    deviceSession.owner = 'none';
    deviceSession.ownerPid = 0;
    deviceSession.driverOpened = false;
    deviceSession.callbackRunning = false;
    deviceSession.graphReady = false;
    deviceSession.recording = false;
    transitionState('closed', null);
  }

  return {
    configure,
    close,
    getStatus,
    getDeviceSession: () => ({ ...deviceSession }),
    getUnifiedBridge: () => unifiedBridge,
    startDuplexRecording,
    stopDuplexRecording,
    setMonitorChannel,
    setMonitorChannels,
    setInputTap,
    setInputTaps,
    setMaster,
    pushMasterPcm,
    runLoopbackCalibration,
    buildDiagnosticReport,
    attachLiveEngine,
    handle,
    active() {
      if (deviceSession.owner === 'unified') {
        const u = syncUnifiedTelemetryIntoSession();
        return Boolean(deviceSession.processReady && deviceSession.driverOpened && !u?.disconnected);
      }
      return Boolean(
        proc && proc.exitCode === null && activeInfo.running && !activeInfo.disconnected &&
        (state === 'active' || state === 'recording')
      );
    },
  };
}
