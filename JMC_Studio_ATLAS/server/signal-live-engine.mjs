/**
 * JMC SIGNAL LIVE ENGINE — Persistent Realtime VST3 Monitoring + Dry RAW Capture + Multi-Device MIDI LIVE Router (LIVE-03 + LIVE-04).
 *
 * Key invariants:
 *  - Persistent `openPluginStream()` child workers per active insert/instrument (NEVER spawns a process per block).
 *  - Continuous DSP/VST3/VSTi state preserved across consecutive blocks (reverb tails, compressor envelopes, polyphony, sustain).
 *  - Live parameter updates applied without restarting audio.
 *  - Dry RAW PCM capture is split BEFORE inserts so a monitor plugin crash/fault NEVER destroys the dry take.
 *  - Multi-device MIDI router supports Device A -> Track 1, Device B -> Track 2, "all", or channel 1..16/Omni with zero cross-bleed.
 *  - All Notes Off / Panic clears held notes + CC64 sustain on stop, disarm, or device disconnect (zero stuck notes).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openPluginStream } from './vst-host.mjs';
import { createNativeTransport } from './native-transport.mjs';

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
  return sorted[idx];
}

function buildFloat32StereoWavHeader(totalFrames, sampleRate) {
  const dataBytes = totalFrames * 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20); // IEEE float
  header.writeUInt16LE(2, 22); // stereo
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 8, 28);
  header.writeUInt16LE(8, 32);
  header.writeUInt16LE(32, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/**
 * S08: Incremental O(blockSize) streaming dry RAW WAV writer.
 * Keeps constant RAM regardless of session duration and preserves every flushed sample on disk
 * even if a monitor plugin crashes mid-take.
 */
function createIncrementalDryWavWriter(filePath, sampleRate) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'w');
  const initialHeader = buildFloat32StereoWavHeader(0, sampleRate);
  fs.writeSync(fd, initialHeader, 0, 44, 0);
  let writePos = 44;
  let totalFrames = 0;
  let closed = false;
  let scratch = Buffer.allocUnsafe(1024 * 8);

  return {
    filePath,
    append(inL, inR, n) {
      if (closed || n <= 0) return;
      const bytesNeeded = n * 8;
      if (scratch.length < bytesNeeded) scratch = Buffer.allocUnsafe(bytesNeeded);
      for (let i = 0; i < n; i++) {
        scratch.writeFloatLE(inL[i], i * 8);
        scratch.writeFloatLE(inR[i], i * 8 + 4);
      }
      fs.writeSync(fd, scratch, 0, bytesNeeded, writePos);
      writePos += bytesNeeded;
      totalFrames += n;
    },
    finalize() {
      if (closed) return { filePath, totalFrames, bytes: 44 + totalFrames * 8 };
      closed = true;
      const finalHeader = buildFloat32StereoWavHeader(totalFrames, sampleRate);
      fs.writeSync(fd, finalHeader, 0, 44, 0);
      fs.closeSync(fd);
      return { filePath, totalFrames, bytes: 44 + totalFrames * 8 };
    },
    get totalFrames() { return totalFrames; },
  };
}

export function createSignalLiveEngine({ openStream = openPluginStream } = {}) {
  // Active persistent VST3 FX monitoring sessions keyed by trackId
  const monitorSessions = new Map();
  // Active MIDI routes & persistent VSTi workers keyed by trackId
  const midiRoutes = new Map();
  // U01: Per-track serialization locks so rapid syncs never spawn duplicate concurrent VSTi streams
  const routeLocks = new Map();
  // U08: Real group/submix buses keyed by busId (no accidental parallel Master double-summing)
  const groupBuses = new Map();
  // U04: Optional isolated per-track/master PCM taps for internal VSTi AV recording
  const trackAudioTaps = new Map();
  // Registered MIDI ports (real + optional QA)
  const midiPorts = new Map();

  // U01: Non-destructive outbound drum pitch presets (never mutates original MIDI clip)
  const DRUM_MAP_PRESETS = {
    none: null,
    gm: null,
    ezdrummer: {
      35: 36, // Acoustic Bass Drum -> Kick
      37: 37, // Sidestick
      38: 38, // Snare
      40: 38, // Electric Snare -> Snare Center
      42: 42, // Closed Hi-Hat
      44: 44, // Pedal Hi-Hat
      46: 46, // Open Hi-Hat
      41: 41, // Low Floor Tom
      43: 43, // High Floor Tom
      45: 45, // Low Tom
      47: 47, // Low-Mid Tom
      48: 48, // Hi-Mid Tom
      49: 49, // Crash 1
      51: 51, // Ride 1
      52: 52, // China
      53: 53, // Ride Bell
      55: 55, // Splash
      57: 57, // Crash 2
    },
  };

  function mapOutboundPitch(route, rawPitch) {
    const p = Math.max(0, Math.min(127, Math.round(Number(rawPitch) || 0)));
    if (route.drumMapOverrides && route.drumMapOverrides[p] != null) {
      return Math.max(0, Math.min(127, Math.round(Number(route.drumMapOverrides[p]))));
    }
    const preset = DRUM_MAP_PRESETS[route.drumMap || 'none'];
    if (preset && preset[p] != null) return preset[p];
    return p;
  }

  let monitorMuted = false;
  let monitorGain = 1.0;
  let lowLatencyMode = false;

  const latencySamplesMs = [];
  let xruns = 0;
  let droppedBlocks = 0;
  let skippedTicks = 0;
  let overruns = 0;
  let underruns = 0;
  let wsDroppedFrames = 0;
  let clippedSamplesBeforeLimit = 0;
  let lastPreClipPeak = 0;
  let routeFaults = 0;

  // Consumer demand/watermark feedback from AudioWorklet via WebSocket (S01/S03)
  let consumerStats = {
    bufferedFrames: 0,
    targetFrames: 512,
    underruns: 0,
    overruns: 0,
    seqGaps: 0,
    updatedAt: 0,
  };

  // ==================== P2 / 3.5.1: REALTIME HIGH-PRECISION OUTPUT SINK + SIGNAL TRACE TELEMETRY ====================
  const outputSinks = new Set(); // fn(interleavedFloat32Buffer: Buffer, meta)
  let realtimeTimer = null;
  let realtimeRunning = false;
  let realtimeInFlight = false;
  // External hardware clock owns rendering exclusively; no WebAudio timer or duplicate output sink.
  let nativeClock = null;
  let nativeRendering = false;
  const nativeRoutePending = new Map();
  let nativeDeadlineMisses = 0;
  let nativeBusyRoutes = 0;
  let realtimeSampleRate = 48000;
  let realtimeBlockSize = 256;
  let nextTickNs = 0n;
  let sequenceCounter = 0;
  let blocksRendered = 0;
  let framesProcessed = 0;
  let masterPeak = 0;
  let masterRms = 0;
  let masterGainLinear = 1.0;
  let masterMuted = false;
  let transportContext = { playing: false, tempo: 120, sigNum: 4, sigDen: 4 };

  // Preallocated scratch buffers for realtime master mix (S02)
  let scratchMixL = new Float32Array(realtimeBlockSize);
  let scratchMixR = new Float32Array(realtimeBlockSize);
  let scratchSilent = new Float32Array(realtimeBlockSize);
  let scratchPcmBuf = Buffer.allocUnsafe(realtimeBlockSize * 8);

  function ensureScratchCapacity(frames) {
    if (scratchMixL.length !== frames) {
      scratchMixL = new Float32Array(frames);
      scratchMixR = new Float32Array(frames);
      scratchSilent = new Float32Array(frames);
      scratchPcmBuf = Buffer.allocUnsafe(frames * 8);
    }
  }

  // Signal Trace real counters
  let midiEventsReceived = 0;
  let midiEventsFiltered = 0;
  let midiEventsDelivered = 0;
  let lastEngineError = '';

  // Safe Diagnostic Output Test Tone (-18 dBFS, 440 Hz with smooth fade ramp)
  let testToneActive = false;
  let testTonePhase = 0;
  let testToneEnv = 0;

  // Built-in Diagnostic Polyphonic Synth (tests MIDI->Audio->Master->Sink independently of external VST3)
  let diagnosticSynthEnabled = false;
  const diagVoices = new Map(); // pitch -> { pitch, freq, phase, vel, releasing, env }

  function recordBlockLatency(ms, budgetMs) {
    latencySamplesMs.push(ms);
    if (latencySamplesMs.length > 512) latencySamplesMs.shift();
    if (budgetMs > 0 && ms > budgetMs) {
      xruns++;
      overruns++;
    }
  }

  function updateConsumerStats(stats = {}) {
    if (Number.isFinite(Number(stats.bufferedFrames))) consumerStats.bufferedFrames = Math.max(0, Number(stats.bufferedFrames));
    if (Number.isFinite(Number(stats.targetFrames))) consumerStats.targetFrames = Math.max(128, Number(stats.targetFrames));
    if (Number.isFinite(Number(stats.underruns))) {
      consumerStats.underruns = Math.max(0, Number(stats.underruns));
      underruns = consumerStats.underruns;
    }
    if (Number.isFinite(Number(stats.overruns))) consumerStats.overruns = Math.max(0, Number(stats.overruns));
    if (Number.isFinite(Number(stats.seqGaps))) consumerStats.seqGaps = Math.max(0, Number(stats.seqGaps));
    consumerStats.updatedAt = Date.now();
  }

  function recordWsDrop(count = 1) {
    wsDroppedFrames += Math.max(1, Number(count) || 1);
    droppedBlocks += Math.max(1, Number(count) || 1);
  }

  function getMetrics() {
    const sorted = [...latencySamplesMs].sort((a, b) => a - b);
    const blockPeriodMs = (realtimeBlockSize / Math.max(1, realtimeSampleRate)) * 1000;
    const queueLatencyMs = (consumerStats.bufferedFrames / Math.max(1, realtimeSampleRate)) * 1000;
    return {
      blocksMeasured: sorted.length,
      blocksRendered,
      framesProcessed,
      sequence: sequenceCounter,
      sampleRate: realtimeSampleRate,
      blockSize: realtimeBlockSize,
      blockPeriodMs: Number(blockPeriodMs.toFixed(3)),
      p50Ms: Number(percentile(sorted, 50).toFixed(3)),
      p95Ms: Number(percentile(sorted, 95).toFixed(3)),
      p99Ms: Number(percentile(sorted, 99).toFixed(3)),
      xruns,
      droppedBlocks,
      skippedTicks,
      overruns,
      underruns,
      wsDroppedFrames,
      clippedSamplesBeforeLimit,
      lastPreClipPeak: Number(lastPreClipPeak.toFixed(4)),
      routeFaults,
      consumerBufferedFrames: consumerStats.bufferedFrames,
      consumerTargetFrames: consumerStats.targetFrames,
      consumerOverruns: consumerStats.overruns,
      consumerSeqGaps: consumerStats.seqGaps,
      queueLatencyMs: Number(queueLatencyMs.toFixed(2)),
    };
  }

  // ==================== LIVE-03 / S08 / S10: PERSISTENT AUDIO MONITORING + INCREMENTAL DRY RAW CAPTURE ====================

  async function startMonitorSession({
    trackId,
    pluginPath,
    classIndex = 0,
    sampleRate = realtimeSampleRate || 48000,
    blockSize = realtimeBlockSize || 256,
    params = {},
    dryRecord = true,
    dryOutDir,
    monitorMode = 'on',
    armed = true,
    gain = 1.0,
    pan = 0.0,
    muted = false,
    solo = false,
    nativeInput = null,
    busId = 'master',
    instanceId = null,
    stateBase64 = null,
  }) {
    if (nativeClock) {
      sampleRate = nativeClock.profile.sampleRate;
      blockSize = nativeClock.profile.blockFrames;
      if (dryRecord) throw new Error('Native monitoring requires independent dry capture, not the legacy synchronous writer.');
      validateNativeInput(nativeInput, nativeClock.profile.inputChannels);
    }
    const prev = monitorSessions.get(String(trackId));
    // Open replacement stream BEFORE tearing down previous session (S04/S10 resilience)
    const stream = pluginPath
      ? await openStream({
          pluginPath,
          classIndex,
          sampleRate,
          block: blockSize,
          params,
          stateBase64,
          timeoutMs: 2500,
          startupTimeoutMs: 25000,
          ...transportContext,
        })
      : null;

    if (stream?.instrument === true) { await stream.close(); throw new Error('Instrument cannot be loaded as a monitor effect.'); }
    if (prev) {
      await stopMonitorSession(trackId);
    }

    const outDir = dryRecord ? (dryOutDir || fs.mkdtempSync(path.join(os.tmpdir(), `jmc-dry-t${trackId}-`))) : null;
    const dryWriter = dryRecord
      ? createIncrementalDryWavWriter(path.join(outDir, `track-${String(trackId)}-dry-raw.wav`), sampleRate)
      : null;

    const session = {
      trackId,
      pluginPath: pluginPath || null,
      pluginName: pluginPath ? path.basename(pluginPath) : null,
      instanceId,
      classIndex,
      sampleRate,
      blockSize,
      params: { ...params },
      pendingParams: null,
      stream,
      faulted: false,
      faultReason: null,
      bypassed: false,
      monitorMode: String(monitorMode || 'on'),
      armed: Boolean(armed),
      gain: Number.isFinite(Number(gain)) ? Math.max(0, Math.min(4, Number(gain))) : 1.0,
      pan: Number.isFinite(Number(pan)) ? Math.max(-1, Math.min(1, Number(pan))) : 0.0,
      muted: Boolean(muted),
      solo: Boolean(solo),
      dryRecord: Boolean(dryRecord),
      dryOutDir: outDir,
      dryWriter,
      nativeInput: nativeInput ? { ...nativeInput } : null,
      busId: typeof busId === 'string' ? busId : 'master',
      pendingOutputBlocks: [], // Queued processed blocks mixed into Master bus for continuous vocal monitoring (S10)
      inputPeak: 0,
      outputPeak: 0,
      clipping: false,
      blocksProcessed: 0,
      latencySamples: stream?.latencySamples ?? 0,
    };
    monitorSessions.set(String(trackId), session);
    return {
      ok: true,
      trackId,
      sampleRate,
      blockSize,
      latencySamples: session.latencySamples,
      dryRecord: session.dryRecord,
      monitorMode: session.monitorMode,
    };
  }

  function updateMonitorParams(trackId, { params, bypassed, monitorMode, armed, gain, pan, muted, solo, busId } = {}) {
    const s = monitorSessions.get(String(trackId));
    if (!s) throw new Error(`No hay sesión de monitoreo activa en pista ${trackId}.`);
    if (params && typeof params === 'object') {
      s.params = { ...s.params, ...params };
      s.pendingParams = { ...(s.pendingParams || {}), ...params };
    }
    if (typeof bypassed === 'boolean') s.bypassed = bypassed;
    if (typeof monitorMode === 'string') s.monitorMode = monitorMode;
    if (typeof armed === 'boolean') s.armed = armed;
    if (Number.isFinite(Number(gain))) s.gain = Math.max(0, Math.min(4, Number(gain)));
    if (Number.isFinite(Number(pan))) s.pan = Math.max(-1, Math.min(1, Number(pan)));
    if (typeof muted === 'boolean') s.muted = muted;
    if (typeof solo === 'boolean') s.solo = solo;
    if (typeof busId === 'string') s.busId = busId || 'master';
    return {
      ok: true,
      trackId,
      params: s.params,
      bypassed: s.bypassed,
      monitorMode: s.monitorMode,
      armed: s.armed,
    };
  }

  /**
   * Process one consecutive stereo Float32 block:
   *  1. Splits dry input BEFORE inserts and writes incrementally to disk if dryRecord=true (S08).
   *  2. Streams block through persistent VST3 worker (keeping continuous plugin state).
   *  3. On worker fault/crash: isolates fault, increments xruns, preserves dry RAW take untouched!
   *  4. Enqueues wet output into Master live sink queue when audible (S10).
   */
  async function processMonitorBlock(trackId, inL, inR, { enqueueToMaster = false, hardwareToken = null } = {}) {
    if (nativeClock && hardwareToken !== nativeClock.token) throw new Error('Hardware clock owns input monitoring.');
    const hardwareMix = Boolean(nativeClock && hardwareToken === nativeClock.token);
    const s = monitorSessions.get(String(trackId));
    if (!s) throw new Error(`Sesión de monitoreo no iniciada para pista ${trackId}.`);
    const t0 = performance.now();
    const n = Math.min(inL.length, inR.length);

    // Measure input peak & capture DRY RAW BEFORE inserts (S08 incremental writer)
    let inPk = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.max(Math.abs(inL[i]), Math.abs(inR[i]));
      if (a > inPk) inPk = a;
    }
    s.inputPeak = inPk;

    if (s.dryRecord && s.dryWriter) {
      s.dryWriter.append(inL, inR, n);
    }

    const monitoringActive =
      s.monitorMode === 'on' || (s.monitorMode === 'auto' && s.armed);

    let outL = new Float32Array(n);
    let outR = new Float32Array(n);
    if (monitoringActive) {
      outL.set(inL.subarray(0, n));
      outR.set(inR.subarray(0, n));

      if (hardwareMix && s.faulted && !s.bypassed) {
        outL.fill(0); outR.fill(0);
      } else if (s.stream && !s.bypassed && !s.faulted && !(lowLatencyMode && s.latencySamples > 256 && !hardwareMix)) {
        const paramsToSend = s.pendingParams;
        s.pendingParams = null;
        try {
          const res = await s.stream.process(outL, outR, { params: paramsToSend || undefined });
          if (hardwareMix && (res.L?.length !== n || res.R?.length !== n)) throw new Error('Plugin returned an incompatible audio block');
          outL = res.L;
          outR = res.R;
        } catch (e) {
          s.faulted = true;
          s.faultReason = e instanceof Error ? e.message : 'plugin_worker_fault';
          xruns++;
          droppedBlocks++;
          routeFaults++;
          // Protected safe silence on monitor output (explicitly flagged faulted; NEVER silent dry bypass)
          outL = new Float32Array(n);
          outR = new Float32Array(n);
        }
      }
    }

    // Apply monitor mute / gain safely (respect monitorMode === 'off' => true silence)
    const effGain = hardwareMix
      ? (!monitoringActive || s.muted ? 0 : s.gain)
      : (!monitoringActive || monitorMuted || (s.muted && s.monitorMode !== 'on') ? 0 : monitorGain * s.gain);
    let outPk = 0;
    for (let i = 0; i < outL.length; i++) {
      const l = Number.isFinite(outL[i]) ? outL[i] * effGain : 0;
      const r = Number.isFinite(outR[i]) ? outR[i] * effGain : 0;
      outL[i] = l;
      outR[i] = r;
      const a = Math.max(Math.abs(l), Math.abs(r));
      if (a > outPk) outPk = a;
    }
    s.outputPeak = outPk;
    s.clipping = outPk >= 0.999;
    s.blocksProcessed++;

    if (enqueueToMaster && monitoringActive) {
      s.pendingOutputBlocks.push({ left: outL, right: outR, offset: 0 });
      // Bound monitor queue to 8 blocks max to avoid runaway latency buildup
      while (s.pendingOutputBlocks.length > 8) {
        s.pendingOutputBlocks.shift();
        droppedBlocks++;
      }
    }

    const elapsedMs = performance.now() - t0;
    const budgetMs = (n / s.sampleRate) * 1000;
    recordBlockLatency(elapsedMs, budgetMs);

    return {
      left: outL,
      right: outR,
      inputPeak: s.inputPeak,
      outputPeak: s.outputPeak,
      clipping: s.clipping,
      faulted: s.faulted,
      faultReason: s.faultReason,
      monitoringActive,
      blocksProcessed: s.blocksProcessed,
      elapsedMs,
    };
  }

  async function stopMonitorSession(trackId) {
    const key = String(trackId);
    const s = monitorSessions.get(key);
    if (!s) return { ok: true, stopped: false };
    monitorSessions.delete(key);
    if (s.stream) {
      try { await s.stream.close(); } catch { /* ignore */ }
    }
    let dryWav = null;
    if (s.dryWriter) {
      const res = s.dryWriter.finalize();
      if (res.totalFrames > 0) dryWav = res;
    }
    return {
      ok: true,
      stopped: true,
      trackId,
      blocksProcessed: s.blocksProcessed,
      faulted: s.faulted,
      faultReason: s.faultReason,
      dryWav,
    };
  }

  // ==================== LIVE-04: MULTI-DEVICE MIDI LIVE ROUTER + REALTIME VSTi ====================

  function registerMidiPort({ id, name, direction = 'input', physical = true, connected = true }) {
    midiPorts.set(String(id), {
      id: String(id),
      name: String(name || id),
      direction,
      physical: Boolean(physical),
      connected: Boolean(connected),
      lastActivityAt: 0,
    });
    return midiPorts.get(String(id));
  }

  function disconnectMidiPort(deviceId) {
    const port = midiPorts.get(String(deviceId));
    if (port) port.connected = false;
    // Immediately send Note-Off for any active notes originating from this device (zero stuck notes!)
    const released = [];
    for (const route of midiRoutes.values()) {
      for (const [key, active] of [...route.activeNotes.entries()]) {
        if (active.deviceId === String(deviceId)) {
          route.pendingEvents.push({ type: 'noteOff', channel: active.channel ?? 0, pitch: active.pitch, velocity: 0, sampleOffset: 0 });
          route.activeNotes.delete(key);
          released.push({ trackId: route.trackId, pitch: active.pitch });
          if (route.recording) {
            finalizeRecordedNote(route, active, (Date.now() - route.recordStartMs) / 1000);
          }
        }
      }
    }
    return { ok: true, deviceId, connected: false, releasedNotes: released.length };
  }

  function reconnectMidiPort(deviceId) {
    const port = midiPorts.get(String(deviceId));
    if (port) port.connected = true;
    return { ok: true, deviceId, connected: true };
  }

  async function configureMidiRoute(opts) {
    const key = String(opts.trackId);
    const prevLock = routeLocks.get(key) || Promise.resolve();
    const run = prevLock
      .catch(() => {})
      .then(() => configureMidiRouteLocked(opts));
    routeLocks.set(key, run);
    try {
      return await run;
    } finally {
      if (routeLocks.get(key) === run) routeLocks.delete(key);
    }
  }

  async function configureMidiRouteLocked({
    trackId,
    deviceId = 'all',
    channel = 0, // 0 = Omni, 1..16
    outputChannel, // undefined = keep prev; 0 = preserve original SMF channel, 1..16 = explicit remap
    outputBusMask, // undefined = keep prev; bitmask of enabled VST3 output buses (default 1 = main stereo bus 0)
    drumMap, // undefined = keep prev; 'none' | 'gm' | 'ezdrummer' | 'custom'
    drumMapOverrides, // optional { [srcPitch]: dstPitch }
    busId, // undefined = keep prev; 'master' or MixBusConfig.id
    vstiPluginPath = undefined,
    vstiClassIndex = 0,
    instanceId,
    params,
    stateBase64,
    sampleRate = realtimeSampleRate || 48000,
    blockSize = realtimeBlockSize || 256,
    armed = true,
    monitorMode = 'auto',
  }) {
    const key = String(trackId);
    const prev = midiRoutes.get(key);
    let stream = prev?.stream ?? null;
    const effSr = nativeClock?.profile.sampleRate ?? (Number(sampleRate) || realtimeSampleRate || 48000);
    const effBlock = nativeClock?.profile.blockFrames ?? (Number(blockSize) || realtimeBlockSize || 256);
    const effPath = vstiPluginPath !== undefined ? vstiPluginPath : (prev?.vstiPluginPath ?? null);

    const effInstance = instanceId === undefined ? (prev?.instanceId ?? null) : instanceId;
    const sameIdentity = prev?.vstiPluginPath === effPath && prev?.vstiClassIndex === vstiClassIndex && prev?.instanceId === effInstance;
    // A project/renderer sync may repeat old parameter values after a GUI edit. Apply only
    // changes relative to the last client snapshot, preserving the live instance edits.
    const clientParams = params === undefined && sameIdentity ? (prev?.clientParams || {}) : (params || {});
    const paramDelta = Object.fromEntries(Object.entries(clientParams).filter(([k,v]) => !sameIdentity || prev?.clientParams?.[k] !== v));
    const effParams = { ...(sameIdentity ? prev?.params : {}), ...paramDelta };
    const effState = stateBase64 === undefined ? (sameIdentity ? prev?.stateBase64 : null) : stateBase64;
    const effOutputBusMask = outputBusMask !== undefined ? ((Number(outputBusMask) >>> 0) || 1) : (prev?.outputBusMask ?? 1);
    const missingBus = stream?.activeOutputBusMask !== undefined && (effOutputBusMask & ~stream.activeOutputBusMask) !== 0;
    const needsNewStream =
      Boolean(effPath) &&
      (!stream ||
        stream.faulted ||
        prev?.vstiPluginPath !== effPath ||
        prev?.vstiClassIndex !== vstiClassIndex ||
        prev?.sampleRate !== effSr ||
        prev?.blockSize !== effBlock || !sameIdentity || missingBus || (stateBase64 !== undefined && effState !== prev?.stateBase64));

    if (needsNewStream) {
      if (prev?.stream && (prev.recording || prev.playbackPlaying || prev.activeNotes.size || prev.playbackActivePitches.size || prev.sustainDown)) throw new Error('Stop playback and release held notes before changing the VST instance, format or output buses.');
      // S04: Open and validate replacement stream BEFORE closing previous stream (preserves state on failure)
      const nextStream = await openStream({
        pluginPath: effPath,
        classIndex: vstiClassIndex,
        sampleRate: effSr,
        block: effBlock,
        params: effParams,
        stateBase64: effState,
        outputBusMask: effOutputBusMask,
        timeoutMs: 2500,
        startupTimeoutMs: 25000,
        ...transportContext,
      });
      if (nextStream.instrument === false || (nextStream.activeOutputBusMask !== undefined && (effOutputBusMask & ~nextStream.activeOutputBusMask) !== 0)) {
        await nextStream.close(); throw new Error('Plugin is not an instrument or requested output buses are unavailable.');
      }
      if (stream) {
        try { await stream.close(); } catch { /* ignore */ }
      }
      stream = nextStream;
    } else if (vstiPluginPath === null && stream) {
      try { await stream.close(); } catch { /* ignore */ }
      stream = null;
    }

    if (stream && typeof stream.setOutputBusMask === 'function' && stream.setOutputBusMask(effOutputBusMask) === false) {
      throw new Error('Cannot select inactive VST output buses.');
    }

    const effOutputChannel =
      outputChannel !== undefined
        ? Math.max(0, Math.min(16, Math.round(Number(outputChannel) || 0)))
        : (prev?.outputChannel ?? 0);

    const route = {
      trackId,
      deviceId: String(deviceId || 'all'),
      channel: Number(channel) || 0,
      vstiPluginPath: effPath,
      vstiPluginName: effPath ? path.basename(effPath) : null,
      vstiClassIndex,
      instanceId: effInstance,
      params: effParams,
      clientParams: {...clientParams},
      stateBase64: effState,
      pendingParams: needsNewStream ? {} : { ...(prev?.pendingParams || {}), ...paramDelta },
      sampleRate: effSr,
      blockSize: effBlock,
      armed: Boolean(armed),
      monitorMode,
      gain: prev?.gain ?? 1.0,
      pan: prev?.pan ?? 0.0,
      muted: prev?.muted ?? false,
      solo: prev?.solo ?? false,
      busId: busId !== undefined ? String(busId || 'master') : (prev?.busId ?? 'master'),
      midiInCount: prev?.midiInCount ?? 0,
      eventsDelivered: prev?.eventsDelivered ?? 0,
      eventsSentToVsti: prev?.eventsSentToVsti ?? 0,
      lastPeak: prev?.lastPeak ?? 0,
      lastRms: prev?.lastRms ?? 0,
      tailActive: prev?.tailActive ?? false,
      tailSilentBlocks: prev?.tailSilentBlocks ?? 0,
      outputChannel: effOutputChannel, // 0 = preserve source channel (0..15), 1..16 = explicit remap
      outputBusMask: effOutputBusMask,
      drumMap: drumMap !== undefined ? String(drumMap || 'none') : (prev?.drumMap ?? 'none'),
      drumMapOverrides: drumMapOverrides !== undefined ? (drumMapOverrides || null) : (prev?.drumMapOverrides ?? null),
      stream,
      pendingEvents: prev?.pendingEvents ?? [],
      activeNotes: prev?.activeNotes ?? new Map(), // `${deviceId}:${ch}:${pitch}` -> { pitch, startSec, velocity, channel, deviceId }
      sustainDown: prev?.sustainDown ?? false,
      recording: prev?.recording ?? false,
      recordStartMs: prev?.recordStartMs ?? 0,
      recordedNotes: prev?.recordedNotes ?? [],
      recordedControls: prev?.recordedControls ?? [],
      playbackClip: prev?.playbackClip ?? null,
      playbackPlaying: prev?.playbackPlaying ?? false,
      playbackCursorSec: prev?.playbackCursorSec ?? 0,
      loopStartSec: prev?.loopStartSec ?? null,
      loopEndSec: prev?.loopEndSec ?? null,
      playbackActivePitches: prev?.playbackActivePitches ?? new Map(), // `${ch}:${pitch}` -> { pitch, channel, endSec }
    };
    midiRoutes.set(key, route);
    return {
      ok: true,
      trackId,
      deviceId: route.deviceId,
      channel: route.channel,
      outputChannel: route.outputChannel,
      outputBusMask: route.outputBusMask,
      outputBusCount: route.stream?.outputBusCount ?? 1,
      drumMap: route.drumMap,
      busId: route.busId,
      sampleRate: route.sampleRate,
      blockSize: route.blockSize,
      hasVstiStream: Boolean(route.stream),
      latencySamples: route.stream?.latencySamples ?? 0,
      armed: route.armed,
      monitorMode: route.monitorMode,
    };
  }

  async function deleteMidiRoute(trackId) {
    const key = String(trackId);
    const prevLock = routeLocks.get(key) || Promise.resolve();
    const run = prevLock
      .catch(() => {})
      .then(async () => {
        const route = midiRoutes.get(key);
        if (!route) return { ok: true, deleted: false, trackId };
        route.playbackPlaying = false;
        releasePlaybackNotes(route);
        midiRoutes.delete(key);
        if (route.stream) {
          try { await route.stream.close(); } catch { /* ignore */ }
        }
        return { ok: true, deleted: true, trackId };
      });
    routeLocks.set(key, run);
    try {
      return await run;
    } finally {
      if (routeLocks.get(key) === run) routeLocks.delete(key);
    }
  }

  function setBuses(busList = []) {
    const nextIds = new Set();
    const validList = Array.isArray(busList) ? busList : [];
    for (const b of validList) {
      if (!b || !b.id || b.id === 'master') continue;
      const id = String(b.id);
      nextIds.add(id);
      const prev = groupBuses.get(id);
      groupBuses.set(id, {
        id,
        name: String(b.name || id),
        gain: Number.isFinite(Number(b.gain)) ? Math.max(0, Math.min(4, Number(b.gain))) : (prev?.gain ?? 1.0),
        pan: Number.isFinite(Number(b.pan)) ? Math.max(-1, Math.min(1, Number(b.pan))) : (prev?.pan ?? 0.0),
        muted: typeof b.muted === 'boolean' ? b.muted : (prev?.muted ?? false),
        solo: typeof b.solo === 'boolean' ? b.solo : (prev?.solo ?? false),
        lastPeak: prev?.lastPeak ?? 0,
        lastRms: prev?.lastRms ?? 0,
      });
    }
    for (const existingId of [...groupBuses.keys()]) {
      if (!nextIds.has(existingId)) {
        groupBuses.delete(existingId);
        // Reassign any tracks pointing to deleted bus safely back to 'master'
        for (const r of midiRoutes.values()) {
          if (r.busId === existingId) r.busId = 'master';
        }
      }
    }
    return { ok: true, busCount: groupBuses.size };
  }

  function finalizeRecordedNote(route, active, endSec) {
    const durationSec = Math.max(0.015, endSec - active.startSec);
    route.recordedNotes.push({
      id: `mn-${route.trackId}-${route.recordedNotes.length + 1}`,
      pitch: active.pitch,
      startSec: Math.max(0, active.startSec),
      durationSec,
      velocity: active.velocity,
      channel: active.channel,
    });
  }

  function routeMatchesEvent(route, ev) {
    // Always deliver release for a held note, even if AUTO has since been disarmed.
    const noteOff = ev.type === 'noteOff' || (ev.type === 'noteOn' && Number(ev.velocity) === 0);
    const noteKey = `${String(ev.deviceId || 'unknown')}:${Number(ev.channel ?? 0)}:${Math.max(0, Math.min(127, Math.round(Number(ev.pitch))))}`;
    if (noteOff && route.activeNotes.has(noteKey)) return true;
    const sustainRelease = ev.type === 'cc' && Number(ev.controller) === 64 && Number(ev.value) < (ev.normalized ? 0.5 : 64) && route.sustainDown;
    if (!route.armed && route.monitorMode !== 'on' && !route.recording && !sustainRelease) return false;
    if (route.deviceId === 'none' || !route.deviceId) return false;
    if (route.deviceId !== 'all' && route.deviceId !== String(ev.deviceId || '')) return false;
    const evCh = Number(ev.channel ?? 0); // 0..15
    if (route.channel > 0 && evCh + 1 !== route.channel) return false;
    return true;
  }

  function queueControlToRoute(route, ev, sampleOffset = 0) {
    const ch = Number(ev.channel ?? 0);
    if (ev.type === 'cc' && ev.controller != null) {
      const ctrlNum = Math.max(0, Math.min(127, Math.round(Number(ev.controller))));
      const rawVal = Number(ev.value) || 0;
      const cc127 = ev.normalized ? Math.round(Math.max(0, Math.min(1, rawVal)) * 127) : Math.max(0, Math.min(127, Math.round(rawVal)));
      if (ctrlNum === 64) route.sustainDown = cc127 >= 64;
      const normVal = cc127 / 127;
      route.pendingEvents.push({ type: 'cc', kind: 2, pitch: ((ch & 0x0f) << 16) | ctrlNum, velocity: normVal, sampleOffset });
    } else if (ev.type === 'pitch_bend') {
      const raw = Number(ev.value) || 0;
      const clamped = Math.max(-8192, Math.min(8191, Math.round(raw)));
      const normVal = (clamped + 8192) / 16383;
      route.pendingEvents.push({ type: 'pitch_bend', kind: 2, pitch: ((ch & 0x0f) << 16) | 129, velocity: normVal, sampleOffset });
    } else if (ev.type === 'channel_pressure') {
      const rawVal = Number(ev.value) || 0;
      const val127 = ev.normalized ? Math.round(Math.max(0, Math.min(1, rawVal)) * 127) : Math.max(0, Math.min(127, Math.round(rawVal)));
      route.pendingEvents.push({ type: 'channel_pressure', kind: 2, pitch: ((ch & 0x0f) << 16) | 128, velocity: val127 / 127, sampleOffset });
    }
  }

  function releasePlaybackNotes(route) {
    let released = 0;
    for (const active of route.playbackActivePitches.values()) {
      route.pendingEvents.push({ type: 'noteOff', channel: active.channel ?? 0, pitch: active.pitch, velocity: 0, sampleOffset: 0 });
      released++;
    }
    route.playbackActivePitches.clear();
    if (route.sustainDown) {
      route.pendingEvents.push({ type: 'cc', kind: 2, pitch: 64, velocity: 0, sampleOffset: 0 });
      route.sustainDown = false;
    }
    if (released > 0) {
      route.tailActive = true;
      route.tailSilentBlocks = 0;
    }
    return released;
  }

  function chaseControlsAt(route, targetSec) {
    const controls = route.playbackClip?.controls;
    if (!Array.isArray(controls) || controls.length === 0) return;
    const latestCc = new Map();
    const latestPb = new Map();
    for (const c of controls) {
      if (c.timeSec > targetSec) continue;
      const ch = Number(c.channel ?? 0);
      if (c.type === 'cc' && c.controller != null) {
        latestCc.set(`${ch}:${c.controller}`, c);
      } else if (c.type === 'pitch_bend') {
        latestPb.set(ch, c);
      }
    }
    for (const ev of latestCc.values()) queueControlToRoute(route, ev, 0);
    for (const ev of latestPb.values()) queueControlToRoute(route, ev, 0);
  }

  function setMidiClipPlayback(trackId, { clip, startSec = 0, playing = true, loopStartSec = null, loopEndSec = null } = {}) {
    const key = String(trackId);
    const route = midiRoutes.get(key);
    if (!route) throw new Error(`No existe ruta MIDI configurada para pista ${trackId}.`);
    releasePlaybackNotes(route);
    route.playbackClip = clip
      ? {
          notes: [...(clip.notes ?? [])].sort((a, b) => a.startSec - b.startSec),
          controls: [...(clip.controls ?? [])].sort((a, b) => a.timeSec - b.timeSec),
        }
      : null;
    route.playbackCursorSec = Math.max(0, Number(startSec) || 0);
    route.playbackPlaying = Boolean(playing && route.playbackClip);
    route.loopStartSec = loopStartSec != null ? Math.max(0, Number(loopStartSec)) : null;
    route.loopEndSec = loopEndSec != null ? Math.max(0, Number(loopEndSec)) : null;
    if (route.playbackPlaying) {
      chaseControlsAt(route, route.playbackCursorSec);
    }
    return {
      ok: true,
      trackId,
      playing: route.playbackPlaying,
      cursorSec: route.playbackCursorSec,
      noteCount: route.playbackClip?.notes?.length ?? 0,
      controlCount: route.playbackClip?.controls?.length ?? 0,
    };
  }

  /**
   * U01: Atomically arm and start multiple MIDI tracks on the exact same sample cursor (zero HTTP stagger).
   */
  function startAllMidiClipPlayback(entries = []) {
    const started = [];
    const skipped = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
      const key = String(entry.trackId);
      const route = midiRoutes.get(key);
      if (!route || !route.stream || route.stream.faulted) {
        skipped.push({ trackId: entry.trackId, reason: !route ? 'no_route' : 'no_vsti_stream' });
        continue;
      }
      setMidiClipPlayback(entry.trackId, {
        clip: entry.clip,
        startSec: entry.startSec ?? 0,
        playing: true,
        loopStartSec: entry.loopStartSec ?? null,
        loopEndSec: entry.loopEndSec ?? null,
      });
      started.push(entry.trackId);
    }
    return { ok: true, started, skipped };
  }

  function seekMidiClipPlayback(trackId, targetSec = 0) {
    const route = midiRoutes.get(String(trackId));
    if (!route) throw new Error(`No existe ruta MIDI configurada para pista ${trackId}.`);
    const released = releasePlaybackNotes(route);
    route.playbackCursorSec = Math.max(0, Number(targetSec) || 0);
    if (route.playbackClip) chaseControlsAt(route, route.playbackCursorSec);
    return { ok: true, trackId, cursorSec: route.playbackCursorSec, releasedNotes: released };
  }

  function stopMidiClipPlayback(trackId = null) {
    let released = 0;
    for (const route of midiRoutes.values()) {
      if (trackId != null && String(route.trackId) !== String(trackId)) continue;
      route.playbackPlaying = false;
      released += releasePlaybackNotes(route);
    }
    return { ok: true, releasedNotes: released };
  }

  function ingestMidiEvent(ev) {
    midiEventsReceived++;
    const deviceId = String(ev.deviceId || 'unknown');
    const port = midiPorts.get(deviceId);
    if (port) port.lastActivityAt = Date.now();

    // Feed built-in diagnostic polyphonic synth when explicitly enabled in SIGNAL TRACE
    if (diagnosticSynthEnabled) {
      const p = Math.max(0, Math.min(127, Math.round(Number(ev.pitch) || 0)));
      if (ev.type === 'noteOn' && Number(ev.velocity) > 0) {
        const vel127 = ev.normalized ? Math.round(Number(ev.velocity) * 127) : Math.round(Number(ev.velocity));
        diagVoices.set(p, {
          pitch: p,
          freq: 440 * Math.pow(2, (p - 69) / 12),
          phase: 0,
          vel: Math.max(0.02, Math.min(1, vel127 / 127)) * 0.25,
          releasing: false,
          env: 0.001,
        });
      } else if (ev.type === 'noteOff' || (ev.type === 'noteOn' && Number(ev.velocity) === 0)) {
        const v = diagVoices.get(p);
        if (v) v.releasing = true;
      }
    }

    const matchedTracks = [];
    for (const route of midiRoutes.values()) {
      if (!routeMatchesEvent(route, ev)) {
        midiEventsFiltered++;
        continue;
      }
      matchedTracks.push(route.trackId);
      midiEventsDelivered++;
      route.midiInCount++;
      route.eventsDelivered++;

      const ch = Number(ev.channel ?? 0);
      const timeSec =
        typeof ev.timeSec === 'number'
          ? ev.timeSec
          : route.recording
          ? Math.max(0, (Date.now() - route.recordStartMs) / 1000)
          : 0;
      const sampleOffset = Math.max(0, Math.round(Number(ev.sampleOffset) || 0));

      if (ev.type === 'noteOn' && Number(ev.velocity) > 0) {
        const velRaw = Number(ev.velocity);
        const vel127 = ev.normalized
          ? Math.max(1, Math.min(127, Math.round(velRaw * 127)))
          : Math.max(1, Math.min(127, Math.round(velRaw)));
        const velNorm = vel127 / 127;
        const pitch = Math.max(0, Math.min(127, Math.round(Number(ev.pitch))));
        const noteKey = `${deviceId}:${ch}:${pitch}`;
        route.activeNotes.set(noteKey, { pitch, startSec: timeSec, velocity: vel127, channel: ch, deviceId });
        route.pendingEvents.push({ type: 'noteOn', channel: ch, pitch, velocity: velNorm, sampleOffset });
        route.tailActive = true;
        route.tailSilentBlocks = 0;
      } else if (ev.type === 'noteOff' || (ev.type === 'noteOn' && Number(ev.velocity) === 0)) {
        const pitch = Math.max(0, Math.min(127, Math.round(Number(ev.pitch))));
        const noteKey = `${deviceId}:${ch}:${pitch}`;
        const active = route.activeNotes.get(noteKey);
        if (active) {
          route.activeNotes.delete(noteKey);
          if (route.recording) finalizeRecordedNote(route, active, timeSec);
        }
        route.pendingEvents.push({ type: 'noteOff', channel: ch, pitch, velocity: 0, sampleOffset });
        // F05: Keep rendering natural release tail after Note Off until true silence
        route.tailActive = true;
        route.tailSilentBlocks = 0;
      } else if (ev.type === 'cc' || ev.type === 'pitch_bend' || ev.type === 'program_change' || ev.type === 'channel_pressure') {
        queueControlToRoute(route, ev, sampleOffset);
        if (route.recording) {
          route.recordedControls.push({
            id: `mc-${route.trackId}-${route.recordedControls.length + 1}`,
            type: ev.type,
            timeSec,
            controller: ev.controller != null ? Number(ev.controller) : undefined,
            value: Number(ev.value) || 0,
            channel: ch,
          });
        }
      }
    }
    return { ok: true, matchedTracks };
  }

  /**
   * Render the next realtime audio block from a track's persistent VSTi worker,
   * draining queued MIDI events with exact sampleOffset, preserved/remapped MIDI channel (0..15),
   * non-destructive drumMap pitch mapping, and optional live parameter changes.
   */
  async function renderMidiRouteBlock(trackId, frames = 256, { params } = {}) {
    const route = midiRoutes.get(String(trackId));
    if (!route?.stream) throw new Error(`No hay VSTi realtime activo en pista ${trackId}.`);
    const rawEvents = route.pendingEvents.splice(0, route.pendingEvents.length);
    const events = rawEvents.map((e) => {
      const kind = e.kind ?? (e.type === 'noteOn' ? 1 : 0);
      let packedPitch = e.pitch;
      if (kind !== 2) {
        const srcCh = Number.isFinite(Number(e.channel)) ? (Number(e.channel) & 0x0f) : 0;
        const effCh = route.outputChannel > 0 ? ((route.outputChannel - 1) & 0x0f) : srcCh;
        const mappedPitch = mapOutboundPitch(route, e.pitch);
        packedPitch = (effCh << 8) | (mappedPitch & 0x7f);
      } else if (route.outputChannel > 0) {
        // Controller events must follow the same output channel as their notes.
        packedPitch = (((route.outputChannel - 1) & 0x0f) << 16) | (Number(e.pitch) & 0xffff);
      }
      return {
        offset: e.sampleOffset ?? 0,
        kind,
        on: e.type === 'noteOn' && (e.velocity ?? 0.8) > 0,
        pitch: packedPitch,
        velocity: e.velocity ?? 0.8,
      };
    });
    route.eventsSentToVsti = (route.eventsSentToVsti || 0) + events.length;
    const silent = new Float32Array(frames);
    const t0 = performance.now();
    const nextParams = { ...route.pendingParams, ...(params || {}) };
    route.pendingParams = {};
    const res = await route.stream.process(silent, silent, { events, params: nextParams });
    const elapsedMs = performance.now() - t0;
    recordBlockLatency(elapsedMs, (frames / route.sampleRate) * 1000);
    let peak = 0;
    for (let i = 0; i < res.L.length; i++) {
      const a = Math.max(Math.abs(res.L[i]), Math.abs(res.R[i]));
      if (a > peak) peak = a;
    }
    // F05: Track natural release tail energy; stop tail only after sustained silence with no held notes/sustain
    const hasLiveSource =
      route.activeNotes.size > 0 ||
      route.playbackActivePitches.size > 0 ||
      route.sustainDown ||
      route.pendingEvents.length > 0 ||
      peak > 1e-5;
    if (hasLiveSource) {
      route.tailSilentBlocks = 0;
      if (peak > 1e-5 || route.activeNotes.size > 0 || route.playbackActivePitches.size > 0 || route.sustainDown) {
        route.tailActive = true;
      }
    } else if (route.tailActive) {
      route.tailSilentBlocks = (route.tailSilentBlocks || 0) + 1;
      const minTailBlocks = Math.max(24, Math.ceil((route.stream.tailSamples || 0) / Math.max(1, frames)));
      if (route.tailSilentBlocks >= minTailBlocks) {
        route.tailActive = false;
      }
    }
    return { left: res.L, right: res.R, peak, eventsDispatched: events.length, elapsedMs };
  }

  /**
   * Advance a track's editable MIDI clip sequencer by one audio block and render directly through its persistent VSTi (MIDI-05/MIDI-06/F03/U01).
   */
  async function advanceMidiPlaybackBlock(trackId, frames = 256, { params } = {}) {
    const route = midiRoutes.get(String(trackId));
    if (!route?.stream) throw new Error(`No hay VSTi realtime activo en pista ${trackId}.`);
    const sr = route.sampleRate || 48000;
    const blockDurSec = frames / sr;

    if (route.playbackPlaying && route.playbackClip) {
      let t0 = route.playbackCursorSec;
      let t1 = t0 + blockDurSec;

      // Handle loop wrap cleanly (release sounding notes before jumping back + chase CCs)
      if (route.loopEndSec != null && route.loopStartSec != null && route.loopEndSec > route.loopStartSec && t0 >= route.loopEndSec) {
        releasePlaybackNotes(route);
        t0 = route.loopStartSec;
        t1 = t0 + blockDurSec;
        chaseControlsAt(route, t0);
      }

      // 1. Emit noteOff for active playback notes ending in [t0, t1)
      for (const [pk, active] of [...route.playbackActivePitches.entries()]) {
        if (active.endSec < t1) {
          const off = Math.min(frames - 1, Math.max(0, Math.round((active.endSec - t0) * sr)));
          route.pendingEvents.push({ type: 'noteOff', channel: active.channel ?? 0, pitch: active.pitch, velocity: 0, sampleOffset: off });
          route.playbackActivePitches.delete(pk);
          route.tailActive = true;
          route.tailSilentBlocks = 0;
        }
      }

      // 2. Emit controls in [t0, t1)
      for (const c of route.playbackClip.controls) {
        if (c.timeSec >= t0 && c.timeSec < t1) {
          const off = Math.min(frames - 1, Math.max(0, Math.round((c.timeSec - t0) * sr)));
          queueControlToRoute(route, c, off);
        }
      }

      // 3. Emit noteOn for clip notes starting in [t0, t1)
      for (const n of route.playbackClip.notes) {
        if (n.startSec >= t0 && n.startSec < t1) {
          const off = Math.min(frames - 1, Math.max(0, Math.round((n.startSec - t0) * sr)));
          const velNorm = Math.max(0.01, Math.min(1, (n.velocity ?? 100) / 127));
          const ch = Number(n.channel ?? 0) & 0x0f;
          const pitch = Math.max(0, Math.min(127, Math.round(n.pitch)));
          const endSec = n.startSec + Math.max(0.015, n.durationSec);
          const pk = `${ch}:${pitch}`;
          // U01: Cleanly release overlapping same-pitch note before re-triggering
          if (route.playbackActivePitches.has(pk)) {
            route.pendingEvents.push({ type: 'noteOff', channel: ch, pitch, velocity: 0, sampleOffset: off });
            route.playbackActivePitches.delete(pk);
          }
          route.pendingEvents.push({ type: 'noteOn', channel: ch, pitch, velocity: velNorm, sampleOffset: off });
          route.eventsDelivered++;
          route.tailActive = true;
          route.tailSilentBlocks = 0;
          if (endSec < t1) {
            const offEnd = Math.min(frames - 1, Math.max(off + 1, Math.round((endSec - t0) * sr)));
            route.pendingEvents.push({ type: 'noteOff', channel: ch, pitch, velocity: 0, sampleOffset: offEnd });
          } else {
            route.playbackActivePitches.set(pk, { pitch, channel: ch, endSec });
          }
        }
      }

      route.playbackCursorSec = t1;
    }

    const rendered = await renderMidiRouteBlock(trackId, frames, { params });
    return {
      ...rendered,
      cursorSec: route.playbackCursorSec,
      activePlaybackNotes: route.playbackActivePitches.size,
    };
  }

  function startMidiRecording(trackIds = null, startOffsetSec = 0) {
    const now = Date.now() - Math.round(startOffsetSec * 1000);
    const started = [];
    for (const route of midiRoutes.values()) {
      if (trackIds && !trackIds.map(String).includes(String(route.trackId))) continue;
      if (!route.armed) continue;
      route.recording = true;
      route.recordStartMs = now;
      route.recordedNotes = [];
      route.recordedControls = [];
      started.push(route.trackId);
    }
    return { ok: true, recordingTracks: started };
  }

  function stopMidiRecording(trackIds = null) {
    const clips = {};
    for (const route of midiRoutes.values()) {
      if (trackIds && !trackIds.map(String).includes(String(route.trackId))) continue;
      if (!route.recording) continue;
      const endSec = Math.max(0, (Date.now() - route.recordStartMs) / 1000);
      // Close any still-held notes cleanly (no stuck/hanging notes!)
      for (const active of route.activeNotes.values()) {
        finalizeRecordedNote(route, active, endSec);
        route.pendingEvents.push({ type: 'noteOff', channel: active.channel ?? 0, pitch: active.pitch, velocity: 0, sampleOffset: 0 });
      }
      route.activeNotes.clear();
      route.sustainDown = false;
      route.recording = false;
      clips[String(route.trackId)] = {
        name: `MIDI Live Pista ${route.trackId}`,
        ppq: 480,
        notes: [...route.recordedNotes].sort((a, b) => a.startSec - b.startSec),
        controls: [...route.recordedControls].sort((a, b) => a.timeSec - b.timeSec),
      };
    }
    return { ok: true, clips };
  }

  function updateTrackMix(trackId, { gain, pan, muted, solo, monitorMode, armed, busId, outputChannel, drumMap, outputBusMask } = {}) {
    const route = midiRoutes.get(String(trackId));
    const pcmUpdated = nativeClock?.transport.updateMix(Number(trackId), { gain,pan,muted,solo,busId });
    if (!route) return pcmUpdated ? {ok:true,trackId} : { ok: false, message: `Ruta MIDI ${trackId} no encontrada.` };
    if (Number.isFinite(Number(gain))) route.gain = Math.max(0, Math.min(4, Number(gain)));
    if (Number.isFinite(Number(pan))) route.pan = Math.max(-1, Math.min(1, Number(pan)));
    if (typeof muted === 'boolean') route.muted = muted;
    if (typeof solo === 'boolean') route.solo = solo;
    if (typeof monitorMode === 'string') route.monitorMode = monitorMode;
    if (typeof armed === 'boolean') route.armed = armed;
    if (typeof busId === 'string') route.busId = busId || 'master';
    if (outputChannel !== undefined) route.outputChannel = Math.max(0, Math.min(16, Math.round(Number(outputChannel) || 0)));
    if (typeof drumMap === 'string') route.drumMap = drumMap || 'none';
    if (outputBusMask !== undefined) {
      const mask = (Number(outputBusMask) >>> 0) || 1;
      if (route.stream?.setOutputBusMask?.(mask) === false) return { ok: false, message: 'Reconfigure instrument to activate requested output buses.' };
      route.outputBusMask = mask;
    }
    return {
      ok: true,
      trackId,
      gain: route.gain,
      pan: route.pan,
      muted: route.muted,
      solo: route.solo,
      monitorMode: route.monitorMode,
      busId: route.busId,
      outputChannel: route.outputChannel,
      drumMap: route.drumMap,
      outputBusMask: route.outputBusMask,
    };
  }

  function updatePluginInstanceParams(instanceId, params) {
    if (!instanceId || !params || typeof params !== 'object') return {ok:false,updated:0};
    const valid = Object.fromEntries(Object.entries(params).filter(([k,v]) => /^\d+$/.test(k) && Number.isFinite(Number(v))).map(([k,v]) => [k,Number(v)]));
    let updated = 0;
    for (const route of midiRoutes.values()) if (route.instanceId === instanceId) {
      route.params = {...route.params,...valid}; route.pendingParams = {...route.pendingParams,...valid}; updated++;
    }
    for (const session of monitorSessions.values()) if (session.instanceId === instanceId) {
      updateMonitorParams(session.trackId,{params:valid}); updated++;
    }
    return {ok:updated>0,updated};
  }

  function registerTrackAudioTap(sourceKey, fn) {
    const key = String(sourceKey);
    if (!trackAudioTaps.has(key)) trackAudioTaps.set(key, new Set());
    trackAudioTaps.get(key).add(fn);
    return () => {
      const set = trackAudioTaps.get(key);
      if (!set) return;
      set.delete(fn);
      if (set.size === 0) trackAudioTaps.delete(key);
    };
  }

  function setMasterMix({ gain, muted } = {}) {
    if (Number.isFinite(Number(gain))) masterGainLinear = Math.max(0, Math.min(2, Number(gain)));
    if (typeof muted === 'boolean') masterMuted = muted;
    return { ok: true, masterGain: masterGainLinear, masterMuted };
  }

  function setDiagnosticControls({ testTone, diagnosticSynth } = {}) {
    if (typeof testTone === 'boolean') testToneActive = testTone;
    if (typeof diagnosticSynth === 'boolean') {
      diagnosticSynthEnabled = diagnosticSynth;
      if (!diagnosticSynthEnabled) diagVoices.clear();
    }
    return { ok: true, testToneActive, diagnosticSynthEnabled };
  }

  function setTransportContext({ playing, tempo, sigNum, sigDen } = {}) {
    if (typeof playing === 'boolean') transportContext.playing = playing;
    if (Number.isFinite(Number(tempo)) && Number(tempo) >= 20 && Number(tempo) <= 400) transportContext.tempo = Number(tempo);
    if (Number.isFinite(Number(sigNum)) && Number(sigNum) >= 1 && Number(sigNum) <= 32) transportContext.sigNum = Math.round(Number(sigNum));
    if (Number.isFinite(Number(sigDen)) && [1, 2, 4, 8, 16].includes(Math.round(Number(sigDen)))) transportContext.sigDen = Math.round(Number(sigDen));
    for (const r of midiRoutes.values()) r.stream?.setTransport?.(transportContext);
    for (const s of monitorSessions.values()) s.stream?.setTransport?.(transportContext);
    return { ok: true, ...transportContext };
  }

  /**
   * Render ONE stereo Float32 master block across ALL active realtime VSTi routes (concurrently via Promise.allSettled),
   * real group/submix buses (U08, zero accidental parallel Master summing), active live vocal/audio monitor sessions (S10),
   * optional built-in diagnostic synth, and optional safe -18 dBFS test tone.
   * Measures pre-clip peaks & clipped sample count BEFORE soft limiting, applies Master gain ONCE,
   * and dispatches interleaved Float32 PCM + sequence metadata to all registered output sinks.
   */
  async function renderRealtimeMasterBlock(frames = realtimeBlockSize, { hardwareToken = null, nativeMonitorBlocks = [], nativeMonitorWork = null, hardwareSequence = null } = {}) {
    if (nativeClock && hardwareToken !== nativeClock.token) throw new Error('Hardware clock owns master rendering.');
    const hardwareMix = Boolean(nativeClock && hardwareToken === nativeClock.token);
    ensureScratchCapacity(frames);
    const mixL = scratchMixL;
    const mixR = scratchMixR;
    mixL.fill(0);
    mixR.fill(0);
    const sr = realtimeSampleRate || 48000;
    const anyBusSolo = [...groupBuses.values()].some((b) => b.solo);
    const anySolo =
      anyBusSolo ||
      [...midiRoutes.values()].some((r) => r.solo) ||
      [...monitorSessions.values()].some((s) => s.solo) ||
      (hardwareMix && nativeClock.transport.hasSolo());

    // U08: Per-block bus accumulators (only allocated for existing group buses)
    const busAccum = new Map();
    for (const b of groupBuses.values()) {
      busAccum.set(b.id, { L: new Float32Array(frames), R: new Float32Array(frames), bus: b });
    }

    // S02: Execute independent VSTi routes CONCURRENTLY with per-route fault isolation
    const activeMidiRoutes = [];
    for (const route of midiRoutes.values()) {
      const monitoring = route.monitorMode === 'on' || (route.monitorMode === 'auto' && route.armed);
      const shouldRun =
        Boolean(route.stream) &&
        !route.stream.faulted &&
        (monitoring ||
          route.playbackPlaying ||
          route.activeNotes.size > 0 ||
          route.playbackActivePitches.size > 0 ||
          route.sustainDown ||
          route.tailActive ||
          route.pendingEvents.length > 0);
      if (!shouldRun) {
        route.lastPeak *= 0.85;
        route.lastRms *= 0.85;
        continue;
      }
      activeMidiRoutes.push(route);
    }

    if (activeMidiRoutes.length > 0) {
      const results = await Promise.allSettled(
        activeMidiRoutes.map((route) => {
          const work = () => route.playbackPlaying
            ? advanceMidiPlaybackBlock(route.trackId, frames)
            : renderMidiRouteBlock(route.trackId, frames);
          return hardwareMix ? runNativeRoute(route.stream, work) : work();
        })
      );

      for (let rIdx = 0; rIdx < activeMidiRoutes.length; rIdx++) {
        const route = activeMidiRoutes[rIdx];
        const settled = results[rIdx];
        if (settled.status !== 'fulfilled') {
          routeFaults++;
          lastEngineError = settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
          route.lastPeak = 0;
          route.lastRms = 0;
          continue;
        }
        const block = settled.value;
        const targetBus = route.busId && route.busId !== 'master' ? busAccum.get(route.busId) : null;
        // If a track belongs to a soloed group bus, allow it through the bus even if the track itself isn't soloed
        const busIsSoloed = Boolean(targetBus?.bus.solo);
        const audible = anySolo
          ? (route.solo || (busIsSoloed && !route.muted))
          : (hardwareMix ? !route.muted : (!route.muted || route.monitorMode === 'on'));
        const chGain = audible && (!hardwareMix || (!route.muted && (!route.busId || route.busId === 'master' || targetBus))) ? route.gain : 0;
        const panAngle = ((route.pan + 1) * Math.PI) / 4;
        const gL = chGain * Math.cos(panAngle);
        const gR = chGain * Math.sin(panAngle);

        // U04: Feed isolated pre-fader / post-fader per-track audio taps if registered
        const taps = trackAudioTaps.get(String(route.trackId));
        if (taps && taps.size > 0) {
          for (const fn of taps) {
            try { fn({ trackId: route.trackId, preL: block.left, preR: block.right, gainL: gL, gainR: gR, frames, sampleRate: sr }); } catch { /* ignore */ }
          }
        }

        const dstL = targetBus ? targetBus.L : mixL;
        const dstR = targetBus ? targetBus.R : mixR;

        let pk = 0;
        let sumSq = 0;
        for (let i = 0; i < frames; i++) {
          const sl = Number.isFinite(block.left[i]) ? block.left[i] * gL : 0;
          const srVal = Number.isFinite(block.right[i]) ? block.right[i] * gR : 0;
          dstL[i] += sl;
          dstR[i] += srVal;
          const a = Math.max(Math.abs(sl), Math.abs(srVal));
          if (a > pk) pk = a;
          sumSq += 0.5 * (sl * sl + srVal * srVal);
        }
        route.lastPeak = pk;
        route.lastRms = Math.sqrt(sumSq / frames);
      }
    }

    // Mix prepared PCM and click using the callback's absolute position, not a wall timer.
    if (hardwareMix) nativeClock.transport.render(hardwareSequence,mixL,mixR,busAccum,anySolo,anyBusSolo);
    if (hardwareMix && nativeMonitorWork) nativeMonitorBlocks = await nativeMonitorWork;
    if (hardwareMix && !monitorMuted) for (const { session, block } of nativeMonitorBlocks) {
      const targetBus = session.busId !== 'master' ? busAccum.get(session.busId) : null;
      if (monitorSessions.get(String(session.trackId)) !== session || session.muted ||
          (session.busId !== 'master' && !targetBus) || (anySolo && !session.solo && !targetBus?.bus.solo)) continue;
      const gL = monitorGain * (session.pan > 0 ? Math.cos(session.pan * Math.PI / 2) : 1);
      const gR = monitorGain * (session.pan < 0 ? Math.cos(session.pan * Math.PI / 2) : 1);
      const l=targetBus?.L || mixL, r=targetBus?.R || mixR;
      for (let i=0;i<frames;i++) {
        l[i] += Number.isFinite(block.left[i]) ? block.left[i] * gL : 0;
        r[i] += Number.isFinite(block.right[i]) ? block.right[i] * gR : 0;
      }
    }

    // U08: Sum real Group Buses into Master ONCE (zero accidental parallel Master path!)
    for (const { L: bL, R: bR, bus } of busAccum.values()) {
      const busAudible = hardwareMix ? (!bus.muted && (!anyBusSolo || bus.solo)) : (anyBusSolo ? bus.solo : !bus.muted);
      const bGain = busAudible ? bus.gain : 0;
      const bPanAngle = ((bus.pan + 1) * Math.PI) / 4;
      const bgL = bGain * Math.cos(bPanAngle);
      const bgR = bGain * Math.sin(bPanAngle);
      let bPk = 0;
      let bSumSq = 0;
      for (let i = 0; i < frames; i++) {
        const sl = bL[i] * bgL;
        const srVal = bR[i] * bgR;
        mixL[i] += sl;
        mixR[i] += srVal;
        const a = Math.max(Math.abs(sl), Math.abs(srVal));
        if (a > bPk) bPk = a;
        bSumSq += 0.5 * (sl * sl + srVal * srVal);
      }
      bus.lastPeak = bPk;
      bus.lastRms = Math.sqrt(bSumSq / frames);
    }

    // S10: Mix queued compatibility live vocal/audio monitor blocks through the same Master bus
    if (!hardwareMix) for (const s of monitorSessions.values()) {
      if (s.pendingOutputBlocks.length === 0) continue;
      const audible = anySolo ? s.solo : (!s.muted || s.monitorMode === 'on');
      const panAngle = ((s.pan + 1) * Math.PI) / 4;
      const gL = audible ? Math.cos(panAngle) : 0;
      const gR = audible ? Math.sin(panAngle) : 0;
      let filled = 0;
      while (filled < frames && s.pendingOutputBlocks.length > 0) {
        const head = s.pendingOutputBlocks[0];
        const avail = head.left.length - head.offset;
        const take = Math.min(frames - filled, avail);
        for (let i = 0; i < take; i++) {
          const sl = head.left[head.offset + i] * gL;
          const srVal = head.right[head.offset + i] * gR;
          if (Number.isFinite(sl)) mixL[filled + i] += sl;
          if (Number.isFinite(srVal)) mixR[filled + i] += srVal;
        }
        head.offset += take;
        filled += take;
        if (head.offset >= head.left.length) s.pendingOutputBlocks.shift();
      }
    }

    // Mix built-in Diagnostic Polyphonic Synth (if enabled in SIGNAL TRACE)
    if (diagnosticSynthEnabled && diagVoices.size > 0) {
      const twoPi = Math.PI * 2;
      for (const [pitch, v] of [...diagVoices.entries()]) {
        const inc = (twoPi * v.freq) / sr;
        for (let i = 0; i < frames; i++) {
          if (v.releasing) v.env *= 0.992;
          else v.env = Math.min(1, v.env + 0.02);
          const s = Math.sin(v.phase) * v.vel * v.env;
          mixL[i] += s;
          mixR[i] += s;
          v.phase += inc;
          if (v.phase > twoPi) v.phase -= twoPi;
        }
        if (v.releasing && v.env < 0.0005) diagVoices.delete(pitch);
      }
    }

    // Mix safe low-level Output Test Tone (-18 dBFS = ~0.125 amplitude, 440 Hz with smooth ramp)
    if (testToneActive || testToneEnv > 0.0001) {
      const twoPi = Math.PI * 2;
      const inc = (twoPi * 440) / sr;
      for (let i = 0; i < frames; i++) {
        testToneEnv += testToneActive ? (1 - testToneEnv) * 0.015 : -testToneEnv * 0.02;
        const s = Math.sin(testTonePhase) * 0.125 * testToneEnv;
        mixL[i] += s;
        mixR[i] += s;
        testTonePhase += inc;
        if (testTonePhase > twoPi) testTonePhase -= twoPi;
      }
    }

    // S02: Measure pre-clip peak & clipped sample count BEFORE soft limiting + interleave Float32 stereo PCM
    const effMaster = hardwareMix ? (masterMuted ? 0 : masterGainLinear) : (masterMuted || monitorMuted ? 0 : masterGainLinear * monitorGain);
    const pcmBuf = Buffer.allocUnsafe(frames * 8);
    let mPk = 0;
    let prePk = 0;
    let mSq = 0;
    let blockClipped = 0;

    for (let i = 0; i < frames; i++) {
      let l = mixL[i] * effMaster;
      let r = mixR[i] * effMaster;
      if (!Number.isFinite(l)) l = 0;
      if (!Number.isFinite(r)) r = 0;
      const absPre = Math.max(Math.abs(l), Math.abs(r));
      if (absPre > prePk) prePk = absPre;
      if (Math.abs(l) > 1.0) blockClipped++;
      if (Math.abs(r) > 1.0) blockClipped++;

      // Smooth soft-knee safety ceiling above 0.96 (prevents harsh digital crackle while counting overs honestly)
      if (Math.abs(l) > 0.96) {
        const sgn = l >= 0 ? 1 : -1;
        l = sgn * (0.96 + 0.039 * Math.tanh((Math.abs(l) - 0.96) / 0.039));
      }
      if (Math.abs(r) > 0.96) {
        const sgn = r >= 0 ? 1 : -1;
        r = sgn * (0.96 + 0.039 * Math.tanh((Math.abs(r) - 0.96) / 0.039));
      }

      pcmBuf.writeFloatLE(l, i * 8);
      pcmBuf.writeFloatLE(r, i * 8 + 4);
      const a = Math.max(Math.abs(l), Math.abs(r));
      if (a > mPk) mPk = a;
      mSq += 0.5 * (l * l + r * r);
    }

    lastPreClipPeak = prePk;
    clippedSamplesBeforeLimit += blockClipped;
    masterPeak = mPk;
    masterRms = Math.sqrt(mSq / frames);
    const seq = ++sequenceCounter;
    const framePos = framesProcessed;
    blocksRendered++;
    framesProcessed += frames;

    const meta = {
      sequence: seq,
      framePos,
      frames,
      sampleRate: sr,
      masterPeak,
      masterRms,
      preClipPeak: prePk,
      clippedSamples: blockClipped,
    };

    if (!hardwareMix) for (const sink of outputSinks) {
      try {
        sink(pcmBuf, meta);
      } catch { /* isolate sink error */ }
    }
    return { pcmBuf, left: new Float32Array(mixL), right: new Float32Array(mixR), ...meta };
  }

  /**
   * S01: Monotonic high-resolution hrtime scheduler with catch-up burst & consumer-demand watermark pacing.
   * Handles both Linux (1 ms timer) and Windows (15.625 ms default timer tick) cleanly:
   * on each wake-up, renders every block whose monotonic deadline has elapsed (capped at 4 blocks/burst)
   * so sustained sample rate matches sampleRate exactly without starvation or overdrive.
   */
  function scheduleNextTick() {
    if (!realtimeRunning || nativeClock) return;
    const periodNs = BigInt(Math.round((realtimeBlockSize * 1e9) / Math.max(8000, realtimeSampleRate)));
    const nowNs = process.hrtime.bigint();
    if (nextTickNs === 0n) nextTickNs = nowNs;

    // Consumer-demand watermark gently adjusts pacing within ±1 block when WS feedback is fresh (<1s)
    let targetDelayNs = nextTickNs - nowNs;
    const feedbackFresh = consumerStats.updatedAt > 0 && Date.now() - consumerStats.updatedAt < 1000;
    if (feedbackFresh && outputSinks.size > 0) {
      if (consumerStats.bufferedFrames < consumerStats.targetFrames * 0.65) {
        targetDelayNs = 0n;
      } else if (consumerStats.bufferedFrames > consumerStats.targetFrames * 2.5) {
        targetDelayNs += periodNs;
      }
    }

    const delayMs = targetDelayNs > 0n ? Number(targetDelayNs) / 1e6 : 0;
    const waitMs = delayMs >= 1.5 ? Math.floor(delayMs) : 0;

    const runTick = () => {
      if (!realtimeRunning) return;
      if (realtimeInFlight) {
        skippedTicks++;
        scheduleNextTick();
        return;
      }

      const now = process.hrtime.bigint();
      if (nextTickNs === 0n) nextTickNs = now;

      // Determine how many blocks are due right now (absorbs Windows 15.625 ms timer quantum smoothly)
      let dueBlocks = 0;
      if (now >= nextTickNs) {
        const behindNs = now - nextTickNs;
        const totalDue = 1 + Number(behindNs / periodNs);
        if (totalDue > 6) {
          // OS stalled > 6 periods: count skipped ticks honestly and resync monotonic anchor
          skippedTicks += totalDue - 4;
          dueBlocks = 4;
          nextTickNs = now + periodNs;
        } else {
          dueBlocks = Math.min(4, totalDue);
          nextTickNs += periodNs * BigInt(dueBlocks);
        }
      } else {
        // Woke slightly early — wait remaining nanoseconds cleanly
        scheduleNextTick();
        return;
      }

      const hasWork =
        outputSinks.size > 0 ||
        testToneActive ||
        diagnosticSynthEnabled ||
        midiRoutes.size > 0 ||
        monitorSessions.size > 0;

      if (!hasWork) {
        scheduleNextTick();
        return;
      }

      realtimeInFlight = true;
      void (async () => {
        for (let b = 0; b < dueBlocks && realtimeRunning; b++) {
          await renderRealtimeMasterBlock(realtimeBlockSize);
        }
      })()
        .catch((e) => { lastEngineError = e instanceof Error ? e.message : String(e); })
        .finally(() => {
          realtimeInFlight = false;
          scheduleNextTick();
        });
    };

    if (waitMs === 0 && delayMs <= 0) {
      realtimeTimer = setImmediate(runTick);
    } else {
      realtimeTimer = setTimeout(runTick, waitMs);
      if (realtimeTimer.unref) realtimeTimer.unref();
    }
  }

  function startRealtimeOutput({ sampleRate, blockSize } = {}) {
    if (nativeClock) return { ok: true, running: true, clock: 'native', sampleRate: realtimeSampleRate, blockSize: realtimeBlockSize };
    const validSr = [44100, 48000, 96000];
    const validBlocks = [64, 128, 256, 512, 1024];
    if (sampleRate != null && validSr.includes(Number(sampleRate))) realtimeSampleRate = Number(sampleRate);
    if (blockSize != null && validBlocks.includes(Number(blockSize))) realtimeBlockSize = Number(blockSize);
    ensureScratchCapacity(realtimeBlockSize);

    if (realtimeRunning) {
      // Safe live reconfigure: reset monotonic anchor without dropping routes or notes
      nextTickNs = 0n;
      return { ok: true, running: true, sampleRate: realtimeSampleRate, blockSize: realtimeBlockSize, reconfigured: true };
    }
    realtimeRunning = true;
    nextTickNs = 0n;
    scheduleNextTick();
    return { ok: true, running: true, sampleRate: realtimeSampleRate, blockSize: realtimeBlockSize };
  }

  function stopRealtimeOutput() {
    realtimeRunning = false;
    nextTickNs = 0n;
    if (realtimeTimer) {
      clearTimeout(realtimeTimer);
      clearImmediate(realtimeTimer);
      realtimeTimer = null;
    }
    return { ok: true, running: false };
  }

  function addOutputSink(fn) {
    outputSinks.add(fn);
    if (!realtimeRunning && !nativeClock) startRealtimeOutput();
    return () => {
      outputSinks.delete(fn);
      if (outputSinks.size === 0) stopRealtimeOutput();
    };
  }

  // A worker may miss a block deadline, but it must not hold the entire master hostage.
  // Never dispatch a second request to that same persistent worker until the first settles.
  function runNativeRoute(key, work) {
    if (nativeRoutePending.has(key)) {
      nativeBusyRoutes++;
      return Promise.reject(new Error('Native route still processing previous block'));
    }
    const budget = Math.max(1, 1000 * nativeClock.profile.blockFrames / nativeClock.profile.sampleRate);
    const task = Promise.resolve().then(work);
    nativeRoutePending.set(key, task);
    const clear = () => { if (nativeRoutePending.get(key) === task) nativeRoutePending.delete(key); };
    task.then(clear, clear);
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        nativeDeadlineMisses++;
        reject(new Error('Native route missed block deadline'));
      }, budget);
    });
    return Promise.race([task, deadline]).finally(() => clearTimeout(timer));
  }

  function validateNativeInput(input, channels) {
    if (!input || !Number.isInteger(input.left) || input.left < 0 || input.left >= channels ||
        (input.right != null && (!Number.isInteger(input.right) || input.right < 0 || input.right >= channels))) {
      throw new Error('Select valid native input channels (zero based).');
    }
  }

  // The caller must own the physical device for this entire lease. Existing streams must
  // already match the negotiated profile; never change a plugin's clock behind its back.
  async function acquireNativeClock(profile) {
    if (nativeClock) throw new Error('Native clock already owned');
    if (!Number.isInteger(profile?.sampleRate) || profile.sampleRate < 8000 ||
        !Number.isInteger(profile.blockFrames) || profile.blockFrames < 16 || profile.blockFrames > 32768 ||
        !Number.isInteger(profile.inputChannels) || profile.inputChannels < 1 || profile.outputChannels !== 2) {
      throw new Error('Invalid negotiated hardware profile');
    }
    for (const r of [...monitorSessions.values(), ...midiRoutes.values()]) {
      if (r.sampleRate !== profile.sampleRate || r.blockSize !== profile.blockFrames) throw new Error('Existing plugin route format differs from hardware; reopen routes first.');
    }
    for (const s of monitorSessions.values()) {
      if (s.dryWriter) throw new Error('Stop legacy dry recording before switching clock.');
      validateNativeInput(s.nativeInput, profile.inputChannels);
    }
    const token = Symbol('native-clock');
    nativeClock = { token, profile: Object.freeze({ ...profile }), lastSequence: -1, closing: false, transport: createNativeTransport(profile) };
    nativeDeadlineMisses = 0; nativeBusyRoutes = 0;
    stopRealtimeOutput();
    const until = Date.now() + 5000;
    while (realtimeInFlight && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 2));
    if (realtimeInFlight) { nativeClock = null; throw new Error('Legacy renderer did not stop'); }
    realtimeSampleRate = profile.sampleRate;
    realtimeBlockSize = profile.blockFrames;
    ensureScratchCapacity(realtimeBlockSize);
    for (const s of monitorSessions.values()) s.pendingOutputBlocks.length = 0;
    return token;
  }

  async function renderNativeBlock(token, block, { onDryInput } = {}) {
    if (!nativeClock || token !== nativeClock.token || nativeClock.closing || nativeRendering) throw new Error('Invalid or busy hardware clock lease');
    const profile = nativeClock.profile;
    if (block.frames !== profile.blockFrames || block.channels !== profile.inputChannels ||
        !(block.samples instanceof Float32Array) || block.samples.length !== block.frames * block.channels ||
        !Number.isSafeInteger(block.sequence) || block.sequence <= nativeClock.lastSequence) throw new Error('Invalid native capture block');
    nativeClock.lastSequence = block.sequence;
    nativeRendering = true;
    try {
      // Dry input is independent of arm, effects, monitor mute and master. The consumer
      // must enqueue it without blocking; persistent disk/AV capture is a separate phase.
      if (onDryInput) onDryInput(block);
      const sessions = [...monitorSessions.values()];
      const nativeMonitorWork = Promise.allSettled(sessions.map(session => runNativeRoute(session.stream || session, async () => {
        validateNativeInput(session.nativeInput, profile.inputChannels);
        const left = new Float32Array(block.frames), right = new Float32Array(block.frames);
        const l = session.nativeInput.left, r = session.nativeInput.right ?? l;
        for (let i = 0; i < block.frames; i++) {
          left[i] = block.samples[i * block.channels + l];
          right[i] = block.samples[i * block.channels + r];
        }
        const processed = await processMonitorBlock(session.trackId, left, right, { hardwareToken: token });
        return { session, block: processed };
      }))).then(results => {
        for (const result of results) if (result.status === 'rejected') {
          routeFaults++; lastEngineError = String(result.reason?.message || result.reason);
        }
        return results.filter(r => r.status === 'fulfilled').map(r => r.value);
      });
      const mixed = await renderRealtimeMasterBlock(block.frames, { hardwareToken: token, nativeMonitorWork, hardwareSequence: block.sequence });
      // The returned left/right arrays are pre-master; the PCM is the actual limited master output.
      const samples = new Float32Array(block.frames * 2);
      for (let i = 0; i < samples.length; i++) samples[i] = mixed.pcmBuf.readFloatLE(i * 4);
      return { samples, sequence: block.sequence, frames: block.frames, sampleRate: profile.sampleRate };
    } finally { nativeRendering = false; }
  }

  async function releaseNativeClock(token) {
    if (!nativeClock || token !== nativeClock.token || nativeRendering || nativeClock.closing) throw new Error('Cannot release active or foreign native clock');
    nativeClock.closing = true;
    await Promise.allSettled([...nativeRoutePending.values()]);
    nativeClock = null;
    // Compatibility restarts only by an explicit caller, never implicitly during a device switch.
  }

  function nativeTransportControl(body = {}) {
    if (!nativeClock || nativeClock.closing) throw Object.assign(new Error('Native device is not active'),{statusCode:409});
    const t=nativeClock.transport;
    switch(body.action){
      case 'status':return t.status();
      case 'track':return t.setTrack(body.track);
      case 'configure':return t.configure(body);
      case 'start':return t.start(body);
      case 'stop':return t.stop();
      case 'clear':return t.clear();
      default:throw Object.assign(new Error('Invalid native transport action'),{statusCode:400});
    }
  }

  function getSignalTrace() {
    const routes = [...midiRoutes.values()].map((r) => {
      let diagnosis = 'Esperando notas MIDI';
      if (!r.stream && !diagnosticSynthEnabled) diagnosis = 'Sin instrumento VSTi cargado';
      else if (r.stream?.faulted) diagnosis = `Plugin aislado por fallo: ${r.stream.faulted.error || 'fault'}`;
      else if (r.monitorMode === 'off' && !r.playbackPlaying) diagnosis = 'Monitoreo OFF (activa IN o AUTO)';
      else if (r.muted && r.monitorMode !== 'on') diagnosis = 'Pista silenciada (Mute)';
      else if (r.lastPeak > 0.0005) diagnosis = 'OK · Generando audio';
      else if (r.eventsDelivered > 0) diagnosis = 'MIDI recibido por VSTi (verificar preset / CC11 / rango)';
      return {
        trackId: r.trackId,
        deviceId: r.deviceId,
        channel: r.channel,
        monitorMode: r.monitorMode,
        armed: r.armed,
        hasVstiStream: Boolean(r.stream && !r.stream.faulted),
        vstiPluginName: r.vstiPluginName,
        latencySamples: r.stream?.latencySamples ?? 0,
        activeNoteCount: r.activeNotes.size + r.playbackActivePitches.size,
        tailActive: Boolean(r.tailActive),
        sustainDown: Boolean(r.sustainDown),
        outputChannel: r.outputChannel ?? 0,
        outputBusMask: r.outputBusMask ?? 1,
        outputBusCount: r.stream?.outputBusCount ?? 1,
        drumMap: r.drumMap ?? 'none',
        busId: r.busId ?? 'master',
        midiInCount: r.midiInCount ?? 0,
        eventsDelivered: r.eventsDelivered,
        eventsSentToVsti: r.eventsSentToVsti ?? 0,
        lastPeak: Number(r.lastPeak.toFixed(4)),
        lastRms: Number(r.lastRms.toFixed(4)),
        muted: r.muted,
        solo: r.solo,
        gain: r.gain,
        diagnosis,
      };
    });

    const buses = [...groupBuses.values()].map((b) => ({
      id: b.id,
      name: b.name,
      gain: b.gain,
      pan: b.pan,
      muted: b.muted,
      solo: b.solo,
      lastPeak: Number(b.lastPeak.toFixed(4)),
      lastRms: Number(b.lastRms.toFixed(4)),
    }));

    const audioMonitorRoutes = [...monitorSessions.values()].map((s) => ({
      trackId: s.trackId,
      pluginName: s.pluginName,
      monitorMode: s.monitorMode,
      armed: s.armed,
      bypassed: s.bypassed,
      faulted: s.faulted,
      faultReason: s.faultReason,
      latencySamples: s.latencySamples,
      inputPeak: Number(s.inputPeak.toFixed(4)),
      outputPeak: Number(s.outputPeak.toFixed(4)),
      blocksProcessed: s.blocksProcessed,
      dryFramesWritten: s.dryWriter?.totalFrames ?? 0,
    }));

    return {
      ok: true,
      engineRunning: realtimeRunning || Boolean(nativeClock),
      clockSource: nativeClock ? 'native' : 'compatibility',
      nativeProfile: nativeClock?.profile ?? null,
      nativeTransport: nativeClock?.transport.status() ?? null,
      nativeDeadlineMisses,
      nativeBusyRoutes,
      outputSinksConnected: outputSinks.size,
      sampleRate: realtimeSampleRate,
      blockSize: realtimeBlockSize,
      transportContext,
      midiPortsConnected: [...midiPorts.values()].filter((p) => p.connected).length,
      midiEventsReceived,
      midiEventsFiltered,
      midiEventsDelivered,
      blocksRendered,
      framesProcessed,
      masterPeak: Number(masterPeak.toFixed(4)),
      masterRms: Number(masterRms.toFixed(4)),
      masterGain: masterGainLinear,
      masterMuted,
      testToneActive,
      diagnosticSynthEnabled,
      lastEngineError,
      metrics: getMetrics(),
      routes,
      buses,
      audioMonitorRoutes,
    };
  }

  function panic(trackId = null) {
    let cleared = 0;
    diagVoices.clear();
    testToneActive = false;
    for (const route of midiRoutes.values()) {
      if (trackId != null && String(route.trackId) !== String(trackId)) continue;
      for (const active of route.activeNotes.values()) {
        route.pendingEvents.push({ type: 'noteOff', channel: active.channel ?? 0, pitch: active.pitch, velocity: 0, sampleOffset: 0 });
        cleared++;
      }
      route.activeNotes.clear();
      cleared += releasePlaybackNotes(route);
      route.playbackPlaying = false;
      route.sustainDown = false;
    }
    return { ok: true, clearedNotes: cleared };
  }

  async function shutdown() {
    if (nativeClock) throw new Error('Close the native device session before engine shutdown');
    stopRealtimeOutput();
    outputSinks.clear();
    trackAudioTaps.clear();
    diagVoices.clear();
    for (const key of [...monitorSessions.keys()]) await stopMonitorSession(key);
    for (const route of midiRoutes.values()) {
      if (route.stream) {
        try { await route.stream.close(); } catch { /* ignore */ }
      }
    }
    midiRoutes.clear();
    groupBuses.clear();
  }

  return {
    startMonitorSession,
    updateMonitorParams,
    processMonitorBlock,
    stopMonitorSession,
    setMonitorGlobal({ muted, gain, lowLatency } = {}) {
      if (typeof muted === 'boolean') monitorMuted = muted;
      if (Number.isFinite(Number(gain))) monitorGain = Math.max(0, Math.min(2, Number(gain)));
      if (typeof lowLatency === 'boolean') lowLatencyMode = lowLatency;
      return { ok: true, monitorMuted, monitorGain, lowLatencyMode };
    },
    registerMidiPort,
    disconnectMidiPort,
    reconnectMidiPort,
    configureMidiRoute,
    deleteMidiRoute,
    setBuses,
    registerTrackAudioTap,
    updateTrackMix,
    updatePluginInstanceParams,
    setMasterMix,
    setTransportContext,
    setDiagnosticControls,
    updateConsumerStats,
    recordWsDrop,
    renderRealtimeMasterBlock,
    acquireNativeClock,
    nativeTransportControl,
    renderNativeBlock,
    releaseNativeClock,
    startRealtimeOutput,
    stopRealtimeOutput,
    addOutputSink,
    getSignalTrace,
    setMidiClipPlayback,
    startAllMidiClipPlayback,
    seekMidiClipPlayback,
    stopMidiClipPlayback,
    advanceMidiPlaybackBlock,
    ingestMidiEvent,
    renderMidiRouteBlock,
    startMidiRecording,
    stopMidiRecording,
    panic,
    getStatus() {
      const allowQa = process.env.JMC_QA_MIDI === '1';
      return {
        ok: true,
        monitorMuted,
        monitorGain,
        lowLatencyMode,
        transportContext,
        metrics: getMetrics(),
        monitorSessions: [...monitorSessions.values()].map((s) => ({
          trackId: s.trackId,
          pluginPath: s.pluginPath,
          pluginName: s.pluginName,
          sampleRate: s.sampleRate,
          blockSize: s.blockSize,
          latencySamples: s.latencySamples,
          monitorMode: s.monitorMode,
          armed: s.armed,
          bypassed: s.bypassed,
          faulted: s.faulted,
          faultReason: s.faultReason,
          dryRecord: s.dryRecord,
          dryFramesWritten: s.dryWriter?.totalFrames ?? 0,
          inputPeak: s.inputPeak,
          outputPeak: s.outputPeak,
          clipping: s.clipping,
          blocksProcessed: s.blocksProcessed,
        })),
        midiPorts: [...midiPorts.values()].filter((p) => p.physical || allowQa),
        midiRoutes: [...midiRoutes.values()].map((r) => ({
          trackId: r.trackId,
          deviceId: r.deviceId,
          channel: r.channel,
          outputChannel: r.outputChannel ?? 0,
          outputBusMask: r.outputBusMask ?? 1,
          outputBusCount: r.stream?.outputBusCount ?? 1,
          drumMap: r.drumMap ?? 'none',
          busId: r.busId ?? 'master',
          vstiPluginName: r.vstiPluginName,
          sampleRate: r.sampleRate,
          blockSize: r.blockSize,
          armed: r.armed,
          monitorMode: r.monitorMode,
          hasVstiStream: Boolean(r.stream && !r.stream.faulted),
          latencySamples: r.stream?.latencySamples ?? 0,
          activeNoteCount: r.activeNotes.size + r.playbackActivePitches.size,
          midiInCount: r.midiInCount ?? 0,
          eventsSentToVsti: r.eventsSentToVsti ?? 0,
          lastPeak: Number(r.lastPeak.toFixed(4)),
          lastRms: Number(r.lastRms.toFixed(4)),
          recording: r.recording,
        })),
        buses: [...groupBuses.values()].map((b) => ({
          id: b.id,
          name: b.name,
          gain: b.gain,
          pan: b.pan,
          muted: b.muted,
          solo: b.solo,
          lastPeak: Number(b.lastPeak.toFixed(4)),
          lastRms: Number(b.lastRms.toFixed(4)),
        })),
      };
    },
    active() {
      return Boolean(nativeClock) || monitorSessions.size > 0 || [...midiRoutes.values()].some((r) => r.recording);
    },
    shutdown,
  };
}
