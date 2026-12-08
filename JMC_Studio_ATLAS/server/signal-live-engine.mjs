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
 * S08 / Fase 1: Incremental O(blockSize) async streaming dry RAW WAV writer.
 * Accumulates up to 128 KB in RAM (FLUSH_BYTES = 131072) and flushes via chained
 * fs.promises.open / fh.write calls so disk I/O NEVER blocks the audio event loop.
 */
function createIncrementalDryWavWriter(filePath, sampleRate) {
  const FLUSH_BYTES = 131072; // 128 KB RAM accumulator
  let writePos = 44;
  let totalFrames = 0;
  let closed = false;
  let finalizePromise = null;
  let fh = null;
  let acc = Buffer.allocUnsafe(FLUSH_BYTES);
  let accOffset = 0;

  let writeChain = (async () => {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    fh = await fs.promises.open(filePath, 'w');
    const initialHeader = buildFloat32StereoWavHeader(0, sampleRate);
    await fh.write(initialHeader, 0, 44, 0);
  })();

  function enqueueFlush(buf, pos) {
    writeChain = writeChain.then(async () => {
      if (!fh) return;
      let written = 0;
      while (written < buf.length) {
        const res = await fh.write(buf, written, buf.length - written, pos + written);
        if (!res.bytesWritten) break;
        written += res.bytesWritten;
      }
    });
  }

  function flushAccumulator() {
    if (accOffset <= 0) return;
    const chunk = Buffer.from(acc.subarray(0, accOffset));
    const pos = writePos;
    writePos += accOffset;
    accOffset = 0;
    enqueueFlush(chunk, pos);
  }

  return {
    filePath,
    ready: writeChain,
    append(inL, inR, n) {
      if (closed || n <= 0) return;
      for (let i = 0; i < n; i++) {
        if (accOffset + 8 > FLUSH_BYTES) {
          flushAccumulator();
        }
        acc.writeFloatLE(inL[i], accOffset);
        acc.writeFloatLE(inR[i], accOffset + 4);
        accOffset += 8;
      }
      totalFrames += n;
    },
    async finalize() {
      if (finalizePromise) return finalizePromise;
      closed = true;
      flushAccumulator();
      const finalFrames = totalFrames;
      finalizePromise = writeChain.then(async () => {
        if (fh) {
          const finalHeader = buildFloat32StereoWavHeader(finalFrames, sampleRate);
          await fh.write(finalHeader, 0, 44, 0);
          await fh.close();
          fh = null;
        }
        return { filePath, totalFrames: finalFrames, bytes: 44 + finalFrames * 8 };
      });
      return finalizePromise;
    },
    get totalFrames() { return totalFrames; },
  };
}

export function createSignalLiveEngine({ resolveVstInstance = null, deviceManager = null } = {}) {
  function getUnifiedBridge() {
    if (!unifiedEngineActive || !deviceManager) return null;
    const sess = typeof deviceManager.getDeviceSession === 'function' ? deviceManager.getDeviceSession() : null;
    if (!sess || sess.owner !== 'unified' || !sess.driverOpened) return null;
    const bridge = typeof deviceManager.getUnifiedBridge === 'function' ? deviceManager.getUnifiedBridge() : null;
    if (!bridge || !bridge.isRunning()) return null;
    return bridge;
  }

  function parseNumTrackId(tid) {
    if (typeof tid === 'number' && Number.isInteger(tid) && tid >= 0) return tid;
    const m = String(tid ?? '').match(/(\d+)/);
    return m ? Number(m[1]) : -1;
  }

  // Active persistent VST3 FX monitoring sessions keyed by trackId
  const monitorSessions = new Map();
  // Active MIDI routes & persistent VSTi workers keyed by trackId
  const midiRoutes = new Map();
  // U01: Per-track serialization locks so rapid syncs never spawn duplicate concurrent VSTi streams
  const routeLocks = new Map();
  // U08: Real group/submix buses keyed by busId (no accidental parallel Master double-summing)
  const groupBuses = new Map();
  const syncedNativeBuses = new Map();
  const syncedNativeRacks = new Map();
  let masterRack;
  let nativeBusOwner = 0;
  let nativeRackEpoch;
  let nativeBusSync = Promise.resolve();

  function syncNativeBuses() {
    const job = nativeBusSync.catch(() => {}).then(async () => {
      const bridge = getUnifiedBridge();
      if (!bridge) return;
      if (nativeBusOwner !== bridge.getPid()) {
        nativeBusOwner = bridge.getPid();
        syncedNativeBuses.clear();
        syncedNativeRacks.clear();
      }

      const epoch = deviceManager.getDeviceSession().sessionEpoch;
      if (nativeRackEpoch !== epoch) {
        nativeRackEpoch = epoch;
        syncedNativeRacks.clear();
      }
      const buses = [...groupBuses.values()];
      const desiredIds = new Set(buses.map(bus => bus.id));
      for (const id of syncedNativeBuses.keys()) {
        if (!desiredIds.has(id)) {
          await bridge.removeBus(id);
          syncedNativeBuses.delete(id);
          syncedNativeRacks.delete(id);
        }
      }
      for (const bus of buses) {
        const config = {
          busId: bus.id,
          name: bus.name,
          outputBusId: desiredIds.has(bus.targetBusId) ? bus.targetBusId : '',
          gain: bus.gain,
          pan: bus.pan,
          muted: bus.muted,
          solo: bus.solo,
        };
        const signature = JSON.stringify(config);
        if (syncedNativeBuses.get(bus.id) === signature) continue;
        const response = await bridge.configureBus(config);
        if (!response?.ok) throw new Error(response?.error || `No se pudo configurar el bus ${bus.name}.`);
        syncedNativeBuses.set(bus.id, signature);
      }
      for (const { id, rack } of [...buses, { id: 'master', rack: masterRack }]) {
        if (rack === undefined) continue;
        const inserts = rack;
        const signature = JSON.stringify(inserts);
        if (syncedNativeRacks.get(id) === signature) continue;
        const response = await bridge.configureBusVstRack(id, inserts);
        if (!response?.ok) throw new Error(response?.error || `No se pudo configurar el Rack de ${id}.`);
        syncedNativeRacks.set(id, signature);
      }
    });
    nativeBusSync = job;
    return job;
  }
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
  let selectedTrackId = null;
  let nativeOutputActive = false;
  let unifiedEngineActive = false;

  // BUG-015: Authoritative clock tracking ('hrtime' vs 'native-hardware' driven by ASIO JMCK ticks)
  let clockSource = 'hrtime';
  let hardwareClockTicks = 0;
  let lastHardwareTickAt = 0;
  let lateRouteBlocks = 0;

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

  // Consumer demand/watermark feedback from AudioWorklet via WebSocket (S01/S03 — ignored while ASIO nativeOutputActive)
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
    for (const b of groupBuses.values()) {
      if (!b.bufL || b.bufL.length !== frames) {
        b.bufL = new Float32Array(frames);
        b.bufR = new Float32Array(frames);
      }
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
      if (!nativeOutputActive) underruns = consumerStats.underruns;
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
    const queueLatencyMs = nativeOutputActive ? 0 : (consumerStats.bufferedFrames / Math.max(1, realtimeSampleRate)) * 1000;
    return {
      blocksMeasured: sorted.length,
      blocksRendered,
      framesProcessed,
      sequence: sequenceCounter,
      sampleRate: realtimeSampleRate,
      blockSize: realtimeBlockSize,
      blockPeriodMs: Number(blockPeriodMs.toFixed(3)),
      clockSource,
      hardwareClockTicks,
      lateRouteBlocks,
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
      consumerBufferedFrames: nativeOutputActive ? 0 : consumerStats.bufferedFrames,
      consumerTargetFrames: consumerStats.targetFrames,
      consumerOverruns: nativeOutputActive ? 0 : consumerStats.overruns,
      consumerSeqGaps: nativeOutputActive ? 0 : consumerStats.seqGaps,
      queueLatencyMs: Number(queueLatencyMs.toFixed(2)),
    };
  }

  // ==================== LIVE-03 / S08 / S10: PERSISTENT AUDIO MONITORING + INCREMENTAL DRY RAW CAPTURE ====================

  async function startMonitorSession({
    trackId,
    pluginPath,
    classIndex = 0,
    instanceId = null,
    stateBase64 = null,
    inserts = null,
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
  }) {
    const prev = monitorSessions.get(String(trackId));

    // BUG-012: Build ordered insert specs (supports full multi-insert chain OR legacy single pluginPath)
    const rawSpecs = Array.isArray(inserts) && inserts.length > 0
      ? inserts.filter((x) => x && x.pluginPath)
      : (pluginPath
        ? [{ instanceId, pluginPath, classIndex, params, stateBase64, bypassed: false, dryWet: 100 }]
        : []);

    const unifiedBridge = getUnifiedBridge();
    const numericTid = parseNumTrackId(trackId);
    if (unifiedBridge && numericTid >= 0) {
      if (prev) {
        await stopMonitorSession(trackId);
      }
      await unifiedBridge.configureTrack({
        trackId: numericTid,
        kind: 'audio',
        monitorEnabled: (monitorMode === 'on' || (monitorMode === 'auto' && Boolean(armed))) && !Boolean(muted),
        recArmed: Boolean(armed),
        muted: Boolean(muted),
        solo: Boolean(solo),
        gain: Number.isFinite(Number(gain)) ? Math.max(0, Math.min(4, Number(gain))) : 1.0,
        pan: Number.isFinite(Number(pan)) ? Math.max(-1, Math.min(1, Number(pan))) : 0.0,
      });
      const unifiedChain = [];
      for (let slot = 0; slot < rawSpecs.length; slot++) {
        const spec = rawSpecs[slot];
        const canonical = spec.instanceId && typeof resolveVstInstance === 'function'
          ? resolveVstInstance(spec.instanceId)
          : null;
        const effParams = { ...(canonical?.params || {}), ...(spec.params || {}) };
        const effState = typeof spec.stateBase64 === 'string' && spec.stateBase64.trim()
          ? spec.stateBase64
          : (typeof canonical?.stateBase64 === 'string' && canonical.stateBase64.trim() ? canonical.stateBase64 : null);
        // The UI may already own this exact native instance. Do not load a
        // second copy or reset its preset just because monitoring was configured.
        const reuse = Boolean(canonical?.unifiedEngine &&
          canonical.ownerPid === unifiedBridge.getPid() &&
          parseNumTrackId(canonical.trackId) === numericTid &&
          canonical.slotIndex === slot && canonical.pluginPath === spec.pluginPath &&
          canonical.classIndex === (Number(spec.classIndex) || 0));
        const loadRes = reuse ? {ok:true} : await unifiedBridge.loadPlugin({
          trackId: numericTid,
          isInstrument: false,
          slot,
          path: spec.pluginPath,
          classIndex: Number(spec.classIndex) || 0,
        });
        if (!loadRes?.ok) {
          throw new Error(loadRes?.error || `No se pudo cargar insert VST3 en el motor unificado: ${path.basename(spec.pluginPath)}`);
        }
        if (!reuse && effState) {
          const ack = await unifiedBridge.applyPluginState({ trackId: numericTid, isInstrument: false, slot, stateBase64: effState });
          if (!ack?.ok) throw new Error(ack?.error || 'No se pudo restaurar el estado del insert VST3.');
        }
        for (const [pk, pv] of Object.entries(reuse ? {} : effParams)) {
          const pid = Number(pk);
          const val = Number(pv);
          if (Number.isFinite(pid) && Number.isFinite(val)) {
            await unifiedBridge.setParam({ trackId: numericTid, isInstrument: false, slot, paramId: pid, value: val }).catch(() => {});
          }
        }
        await unifiedBridge.setInsertBypass({
          trackId: numericTid,
          slot,
          bypassed: Boolean(spec.bypassed),
        }).catch(() => {});
        // Keep the export/GUI registry bound to the actual graph position.
        if (canonical) {
          canonical.trackId = numericTid;
          canonical.slotIndex = slot;
          canonical.unifiedEngine = true;
          canonical.ownerPid = unifiedBridge.getPid();
        }
        unifiedChain.push({
          instanceId: spec.instanceId ? String(spec.instanceId) : null,
          pluginPath: spec.pluginPath,
          pluginName: path.basename(spec.pluginPath),
          classIndex: Number(spec.classIndex) || 0,
          slot,
          params: { ...effParams },
          pendingParams: null,
          stateBase64: effState,
          bypassed: Boolean(spec.bypassed),
          dryWet: Number.isFinite(Number(spec.dryWet)) ? Math.max(0, Math.min(100, Number(spec.dryWet))) : 100,
          stream: null,
          faulted: false,
          faultReason: null,
          latencySamples: 0,
        });
      }
      const firstInsert = unifiedChain[0] || null;
      const session = {
        trackId,
        unifiedEngine: true,
        ownerPid: unifiedBridge.getPid(),
        pluginPath: firstInsert?.pluginPath || null,
        pluginName: unifiedChain.length > 1
          ? unifiedChain.map((it) => it.pluginName).join(' -> ')
          : (firstInsert?.pluginName || null),
        classIndex: firstInsert?.classIndex ?? classIndex,
        sampleRate,
        blockSize,
        params: { ...(firstInsert?.params || params) },
        pendingParams: null,
        stream: null,
        insertChain: unifiedChain,
        processing: false,
        faulted: false,
        faultReason: null,
        bypassed: false,
        monitorMode: String(monitorMode || 'on'),
        armed: Boolean(armed),
        gain: Number.isFinite(Number(gain)) ? Math.max(0, Math.min(4, Number(gain))) : 1.0,
        pan: Number.isFinite(Number(pan)) ? Math.max(-1, Math.min(1, Number(pan))) : 0.0,
        muted: Boolean(muted),
        solo: Boolean(solo),
        dryRecord: false,
        dryOutDir: null,
        dryWriter: null,
        pendingOutputBlocks: [],
        inputPeak: 0,
        outputPeak: 0,
        clipping: false,
        blocksProcessed: 0,
        latencySamples: 0,
      };
      monitorSessions.set(String(trackId), session);
      return {
        ok: true,
        unifiedEngine: true,
        ownerPid: unifiedBridge.getPid(),
        trackId,
        sampleRate,
        blockSize,
        insertCount: unifiedChain.length,
        inserts: unifiedChain.map((it) => ({
          instanceId: it.instanceId,
          pluginName: it.pluginName,
          bypassed: it.bypassed,
          dryWet: it.dryWet,
          latencySamples: it.latencySamples,
        })),
        latencySamples: 0,
        dryRecord: false,
        monitorMode: session.monitorMode,
      };
    }

    const openedChain = [];
    try {
      for (const spec of rawSpecs) {
        const canonical = spec.instanceId && typeof resolveVstInstance === 'function'
          ? resolveVstInstance(spec.instanceId)
          : null;
        const effParams = { ...(canonical?.params || {}), ...(spec.params || {}) };
        const effState = typeof spec.stateBase64 === 'string' && spec.stateBase64.trim()
          ? spec.stateBase64
          : (typeof canonical?.stateBase64 === 'string' && canonical.stateBase64.trim() ? canonical.stateBase64 : null);
        const st = await openPluginStream({
          pluginPath: spec.pluginPath,
          classIndex: Number(spec.classIndex) || 0,
          sampleRate,
          block: blockSize,
          params: effParams,
          stateBase64: effState,
          timeoutMs: 2500,
          startupTimeoutMs: 45000,
          ...transportContext,
        });
        openedChain.push({
          instanceId: spec.instanceId ? String(spec.instanceId) : null,
          pluginPath: spec.pluginPath,
          pluginName: path.basename(spec.pluginPath),
          classIndex: Number(spec.classIndex) || 0,
          params: { ...effParams },
          pendingParams: null,
          stateBase64: effState,
          bypassed: Boolean(spec.bypassed),
          dryWet: Number.isFinite(Number(spec.dryWet)) ? Math.max(0, Math.min(100, Number(spec.dryWet))) : 100,
          stream: st,
          faulted: false,
          faultReason: null,
          latencySamples: st?.latencySamples ?? 0,
        });
      }
    } catch (e) {
      for (const item of openedChain) {
        try { await item.stream?.close(); } catch { /* ignore */ }
      }
      throw e;
    }

    if (prev) {
      await stopMonitorSession(trackId);
    }

    const outDir = dryOutDir || fs.mkdtempSync(path.join(os.tmpdir(), `jmc-dry-t${trackId}-`));
    const dryWriter = dryRecord
      ? createIncrementalDryWavWriter(path.join(outDir, `track-${String(trackId)}-dry-raw.wav`), sampleRate)
      : null;
    if (dryWriter) await dryWriter.ready;

    const totalLatencySamples = openedChain.reduce((acc, it) => acc + (it.bypassed ? 0 : it.latencySamples), 0);
    const firstInsert = openedChain[0] || null;
    const session = {
      trackId,
      pluginPath: firstInsert?.pluginPath || null,
      pluginName: openedChain.length > 1
        ? openedChain.map((it) => it.pluginName).join(' -> ')
        : (firstInsert?.pluginName || null),
      classIndex: firstInsert?.classIndex ?? classIndex,
      sampleRate,
      blockSize,
      params: { ...(firstInsert?.params || params) },
      pendingParams: null,
      stream: firstInsert?.stream || null,
      insertChain: openedChain,
      processing: false,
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
      pendingOutputBlocks: [], // Queued processed blocks mixed into Master bus for continuous vocal monitoring (S10/BUG-012)
      inputPeak: 0,
      outputPeak: 0,
      clipping: false,
      blocksProcessed: 0,
      latencySamples: totalLatencySamples,
    };
    monitorSessions.set(String(trackId), session);
    return {
      ok: true,
      trackId,
      sampleRate,
      blockSize,
      insertCount: openedChain.length,
      inserts: openedChain.map((it) => ({
        instanceId: it.instanceId,
        pluginName: it.pluginName,
        bypassed: it.bypassed,
        dryWet: it.dryWet,
        latencySamples: it.latencySamples,
      })),
      latencySamples: session.latencySamples,
      dryRecord: session.dryRecord,
      monitorMode: session.monitorMode,
    };
  }

  function updateMonitorParams(trackId, changes = {}) {
    const { instanceId, params, stateBase64, bypassed, dryWet, monitorMode, armed, gain, pan, muted, solo } = changes;
    const s = monitorSessions.get(String(trackId));
    if (!s) throw new Error(`No hay sesión de monitoreo activa en pista ${trackId}.`);
    if (!s.unifiedEngine) return updateMonitorParamsLocal(trackId, changes);
    return (async () => {
      const bridge = getUnifiedBridge();
      if (!bridge || s.ownerPid !== bridge.getPid()) throw new Error('La sesión VST3 pertenece a otro motor.');
      const tid = parseNumTrackId(trackId);
      const target = instanceId ? s.insertChain.find(it => it.instanceId === String(instanceId)) : s.insertChain[0];
      if (instanceId && !target) throw new Error('Insert VST3 no encontrado en la pista.');
      const requireAck = (ack) => { if (!ack?.ok) throw new Error(ack?.error || 'Cambio VST3 no confirmado.'); };
      if (target) {
        for (const [k,v] of Object.entries(params || {})) {
          if (Number.isFinite(Number(k)) && Number.isFinite(Number(v)) && Number(target.params?.[k]) !== Number(v))
            requireAck(await bridge.setParam({trackId:tid,isInstrument:false,slot:target.slot,paramId:Number(k),value:Number(v)}));
        }
        if (typeof bypassed === 'boolean' && bypassed !== target.bypassed)
          requireAck(await bridge.setInsertBypass({trackId:tid,slot:target.slot,bypassed}));
        if (typeof stateBase64 === 'string' && stateBase64.trim() && stateBase64 !== target.stateBase64) {
          requireAck(await bridge.applyPluginState({trackId:tid,isInstrument:false,slot:target.slot,stateBase64}));
          target.stateBase64 = stateBase64;
        }
      }
      const mode = typeof monitorMode === 'string' ? monitorMode : s.monitorMode;
      const nextArmed = typeof armed === 'boolean' ? armed : s.armed;
      const nextMuted = typeof muted === 'boolean' ? muted : s.muted;
      const patch = {trackId:tid};
      if (mode !== s.monitorMode || nextArmed !== s.armed || nextMuted !== s.muted)
        patch.monitorEnabled = !nextMuted && (mode === 'on' || (mode === 'auto' && nextArmed));
      if (nextArmed !== s.armed) patch.recArmed = nextArmed;
      if (nextMuted !== s.muted) patch.muted = nextMuted;
      if (typeof solo === 'boolean' && solo !== s.solo) patch.solo = solo;
      if (Number.isFinite(Number(gain)) && Number(gain) !== s.gain) patch.gain = Math.max(0,Math.min(4,Number(gain)));
      if (Number.isFinite(Number(pan)) && Number(pan) !== s.pan) patch.pan = Math.max(-1,Math.min(1,Number(pan)));
      if (Object.keys(patch).length > 1) requireAck(await bridge.configureTrack(patch));
      return updateMonitorParamsLocal(trackId, changes);
    })();
  }

  function updateMonitorParamsLocal(trackId, { instanceId, params, stateBase64, bypassed, dryWet, monitorMode, armed, gain, pan, muted, solo } = {}) {
    const s = monitorSessions.get(String(trackId));
    if (!s) throw new Error(`No hay sesión de monitoreo activa en pista ${trackId}.`);
    const targetInsert = instanceId
      ? (s.insertChain || []).find((it) => it.instanceId === String(instanceId)) || null
      : (s.insertChain?.[0] || null);
    if (params && typeof params === 'object') {
      if (targetInsert) {
        targetInsert.params = { ...targetInsert.params, ...params };
        targetInsert.pendingParams = { ...(targetInsert.pendingParams || {}), ...params };
      }
      if (!instanceId || targetInsert === s.insertChain?.[0]) {
        s.params = { ...s.params, ...params };
        s.pendingParams = { ...(s.pendingParams || {}), ...params };
      }
    }
    if (typeof stateBase64 === 'string' && stateBase64.trim() && targetInsert?.stream && !targetInsert.faulted) {
      targetInsert.stateBase64 = stateBase64;
      targetInsert.stream.setStateBase64?.(stateBase64);
    }
    if (typeof bypassed === 'boolean') {
      if (instanceId && targetInsert) targetInsert.bypassed = bypassed;
      else s.bypassed = bypassed;
    }
    if (Number.isFinite(Number(dryWet)) && targetInsert) {
      targetInsert.dryWet = Math.max(0, Math.min(100, Number(dryWet)));
    }
    if (typeof monitorMode === 'string') s.monitorMode = monitorMode;
    if (typeof armed === 'boolean') s.armed = armed;
    if (Number.isFinite(Number(gain))) s.gain = Math.max(0, Math.min(4, Number(gain)));
    if (Number.isFinite(Number(pan))) s.pan = Math.max(-1, Math.min(1, Number(pan)));
    if (typeof muted === 'boolean') s.muted = muted;
    if (typeof solo === 'boolean') s.solo = solo;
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
   *  2. Streams block sequentially through ALL ordered persistent VST3 FX inserts (BUG-012).
   *  3. On worker fault/crash: isolates fault with safe silence, increments xruns, preserves dry RAW take untouched!
   *  4. Enqueues wet output into Master live sink queue when audible (S10/BUG-012).
   */
  async function processMonitorBlock(trackId, inL, inR, { enqueueToMaster = false } = {}) {
    const s = monitorSessions.get(String(trackId));
    if (!s) throw new Error(`Sesión de monitoreo no iniciada para pista ${trackId}.`);
    // Guard against concurrent re-entry from asynchronous JMCI TCP chunks (avoids block_in_flight faults)
    if (s.processing) {
      droppedBlocks++;
      return {
        left: new Float32Array(Math.min(inL.length, inR.length)),
        right: new Float32Array(Math.min(inL.length, inR.length)),
        inputPeak: s.inputPeak,
        outputPeak: s.outputPeak,
        clipping: s.clipping,
        faulted: s.faulted,
        faultReason: s.faultReason,
        monitoringActive: s.monitorMode === 'on' || (s.monitorMode === 'auto' && s.armed),
        blocksProcessed: s.blocksProcessed,
        elapsedMs: 0,
        skippedBusy: true,
      };
    }
    s.processing = true;
    try {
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

        if (!s.bypassed && !s.faulted && Array.isArray(s.insertChain) && s.insertChain.length > 0) {
          for (const ins of s.insertChain) {
            if (!ins.stream || ins.bypassed) continue;
            if (lowLatencyMode && ins.latencySamples > 256) continue;
            if (ins.faulted) {
              s.faulted = true;
              s.faultReason = ins.faultReason || 'plugin_worker_fault';
              outL = new Float32Array(n);
              outR = new Float32Array(n);
              break;
            }
            const paramsToSend = ins.pendingParams;
            ins.pendingParams = null;
            if (ins === s.insertChain[0]) s.pendingParams = null;
            const dryL = ins.dryWet < 100 ? new Float32Array(outL) : null;
            const dryR = ins.dryWet < 100 ? new Float32Array(outR) : null;
            try {
              const res = await ins.stream.process(outL, outR, { params: paramsToSend || undefined });
              if (ins.dryWet < 100 && dryL && dryR) {
                const wet = Math.max(0, Math.min(1, ins.dryWet / 100));
                const dry = 1 - wet;
                for (let i = 0; i < n; i++) {
                  outL[i] = dryL[i] * dry + res.L[i] * wet;
                  outR[i] = dryR[i] * dry + res.R[i] * wet;
                }
              } else {
                outL = res.L;
                outR = res.R;
              }
            } catch (e) {
              ins.faulted = true;
              ins.faultReason = e instanceof Error ? e.message : 'plugin_worker_fault';
              s.faulted = true;
              s.faultReason = ins.faultReason;
              xruns++;
              droppedBlocks++;
              routeFaults++;
              // Protected safe silence on monitor output (explicitly flagged faulted; NEVER silent dry bypass)
              outL = new Float32Array(n);
              outR = new Float32Array(n);
              break;
            }
          }
        }
      }

      // BUG-012 / BUG-004 strict contract: Mute ALWAYS silences monitoring (even when monitorMode==='on')
      const effGain = !monitoringActive || monitorMuted || s.muted ? 0 : monitorGain * s.gain;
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
    } finally {
      s.processing = false;
    }
  }

  async function stopMonitorSession(trackId) {
    const key = String(trackId);
    const s = monitorSessions.get(key);
    if (!s) return { ok: true, stopped: false };
    monitorSessions.delete(key);
    const unifiedBridge = getUnifiedBridge();
    const numericTid = parseNumTrackId(trackId);
    if (s.unifiedEngine && unifiedBridge && numericTid >= 0 && Array.isArray(s.insertChain)) {
      for (const ins of s.insertChain) {
        const slot = Number.isInteger(ins.slot) ? ins.slot : 0;
        const canonical = ins.instanceId && typeof resolveVstInstance === 'function' ? resolveVstInstance(ins.instanceId) : null;
        if (canonical?.unifiedEngine && canonical.ownerPid === unifiedBridge.getPid() &&
            canonical.slotIndex === slot && parseNumTrackId(canonical.trackId) === numericTid) {
          const saved = await unifiedBridge.capturePluginState({trackId:numericTid,isInstrument:false,slot}).catch(()=>null);
          if (saved?.ok && saved.stateBase64) canonical.stateBase64 = saved.stateBase64;
          canonical.unifiedEngine = false;
          canonical.ownerPid = null;
        }
        await unifiedBridge.unloadPlugin({ trackId: numericTid, isInstrument: false, slot }).catch(() => {});
      }
    } else if (Array.isArray(s.insertChain) && s.insertChain.length > 0) {
      for (const ins of s.insertChain) {
        try { await ins.stream?.close(); } catch { /* ignore */ }
      }
    } else if (s.stream) {
      try { await s.stream.close(); } catch { /* ignore */ }
    }
    let dryWav = null;
    if (s.dryWriter) {
      const res = await s.dryWriter.finalize();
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
          route.pendingEvents.push({ type: 'noteOff', pitch: active.pitch, velocity: 0, sampleOffset: 0 });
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
    vstiInstanceId = undefined,
    vstiPluginPath = undefined,
    vstiClassIndex = 0,
    params = undefined,
    stateBase64 = undefined,
    sampleRate = realtimeSampleRate || 48000,
    blockSize = realtimeBlockSize || 256,
    armed = undefined,
    monitorMode = 'auto',
  }) {
    const key = String(trackId);
    const prev = midiRoutes.get(key);
    let stream = prev?.stream ?? null;
    const effSr = Number(sampleRate) || realtimeSampleRate || 48000;
    const effBlock = Number(blockSize) || realtimeBlockSize || 256;
    const effInstanceId = vstiInstanceId !== undefined ? (vstiInstanceId ? String(vstiInstanceId) : null) : (prev?.vstiInstanceId ?? null);
    const canonical = effInstanceId && typeof resolveVstInstance === 'function' ? resolveVstInstance(effInstanceId) : null;
    const effPath = vstiPluginPath !== undefined
      ? vstiPluginPath
      : (canonical?.pluginPath ?? prev?.vstiPluginPath ?? null);
    const effClassIndex = Number.isInteger(vstiClassIndex) ? vstiClassIndex : (canonical?.classIndex ?? prev?.vstiClassIndex ?? 0);
    const effParams = {
      ...(canonical?.params || {}),
      ...(params && typeof params === 'object' ? params : {}),
    };
    const effStateBase64 =
      typeof stateBase64 === 'string' && stateBase64.trim()
        ? stateBase64
        : (typeof canonical?.stateBase64 === 'string' && canonical.stateBase64.trim()
          ? canonical.stateBase64
          : (prev?.stateBase64 ?? null));

    const needsNewStream =
      Boolean(effPath) &&
      (!stream ||
        stream.faulted ||
        prev?.vstiPluginPath !== effPath ||
        prev?.vstiClassIndex !== effClassIndex ||
        prev?.vstiInstanceId !== effInstanceId ||
        prev?.sampleRate !== effSr ||
        prev?.blockSize !== effBlock);

    const unifiedBridge = getUnifiedBridge();
    const numericTid = parseNumTrackId(trackId);
    let unifiedStateAccepted = false;
    let unifiedStateError = null;
    let unifiedLoaded = false;

    if (unifiedBridge && numericTid >= 0) {
      if (stream) {
        try { await stream.close(); } catch { /* ignore */ }
        stream = null;
      }
      const effBusId = busId !== undefined ? String(busId || 'master') : (prev?.busId ?? 'master');
      const effArmedNow = armed !== undefined ? Boolean(armed) : (prev?.armed ?? true);
      const effMonEnabled = String(monitorMode || 'auto') !== 'off' && (String(monitorMode || 'auto') === 'on' || effArmedNow);
      await unifiedBridge.configureTrack({
        trackId: numericTid,
        kind: 'instrument',
        inputEnabled: false,
        outputBusId: effBusId !== 'master' ? effBusId : '',
        midiInputDeviceId: String(deviceId || 'all'),
        midiInputChannel: Number(channel) > 0 ? Number(channel) - 1 : -1,
        recArmed: effArmedNow,
        monitorEnabled: effMonEnabled,
        muted: Boolean(prev?.muted ?? false),
        solo: Boolean(prev?.solo ?? false),
        gain: Number.isFinite(Number(prev?.gain)) ? Number(prev.gain) : 1.0,
        pan: Number.isFinite(Number(prev?.pan)) ? Number(prev.pan) : 0.0,
      });

      const alreadyLoadedByVstApi = Boolean(
        canonical?.unifiedEngine &&
        canonical.ownerPid === unifiedBridge.getPid() &&
        parseNumTrackId(canonical.trackId) === numericTid &&
        Number(canonical.slotIndex ?? 0) === 0 &&
        canonical.pluginPath === effPath &&
        Number(canonical.classIndex || 0) === effClassIndex
      );

      const needsUnifiedLoad =
        Boolean(effPath) &&
        !alreadyLoadedByVstApi &&
        (!prev?.unifiedEngine ||
          prev?.ownerPid !== unifiedBridge.getPid() ||
          prev?.vstiPluginPath !== effPath ||
          prev?.vstiClassIndex !== effClassIndex ||
          prev?.vstiInstanceId !== effInstanceId);

      if (needsUnifiedLoad) {
        const loadRes = await unifiedBridge.loadPlugin({
          trackId: numericTid,
          isInstrument: true,
          slot: 0,
          path: effPath,
          classIndex: effClassIndex,
        });
        if (!loadRes?.ok) {
          throw new Error(loadRes?.error || `No se pudo cargar VSTi en motor unificado: ${path.basename(effPath)}`);
        }
        unifiedLoaded = true;
        if (effStateBase64) {
          const stRes = await unifiedBridge.applyPluginState({
            trackId: numericTid,
            isInstrument: true,
            slot: 0,
            stateBase64: effStateBase64,
          });
          unifiedStateAccepted = Boolean(stRes?.ok);
          unifiedStateError = stRes?.ok ? null : (stRes?.error || 'apply_state_failed');
        }
        if (params && typeof params === 'object') {
          for (const [pk, pv] of Object.entries(params)) {
            const pid = Number(pk);
            const val = Number(pv);
            if (Number.isFinite(pid) && Number.isFinite(val)) {
              await unifiedBridge.setParam({ trackId: numericTid, isInstrument: true, slot: 0, paramId: pid, value: Math.max(0, Math.min(1, val)) }).catch(() => {});
            }
          }
        }
      } else if (vstiPluginPath === null) {
        await unifiedBridge.unloadPlugin({ trackId: numericTid, isInstrument: true, slot: 0 }).catch(() => {});
      } else {
        unifiedLoaded = Boolean(effPath);
        if (effStateBase64 && effStateBase64 !== prev?.stateBase64) {
          const stRes = await unifiedBridge.applyPluginState({
            trackId: numericTid,
            isInstrument: true,
            slot: 0,
            stateBase64: effStateBase64,
          });
          unifiedStateAccepted = Boolean(stRes?.ok);
          unifiedStateError = stRes?.ok ? null : (stRes?.error || 'apply_state_failed');
        } else {
          unifiedStateAccepted = Boolean(effStateBase64);
        }
        if (params && typeof params === 'object') {
          for (const [pk, pv] of Object.entries(params)) {
            const pid = Number(pk);
            const val = Number(pv);
            if (Number.isFinite(pid) && Number.isFinite(val)) {
              await unifiedBridge.setParam({ trackId: numericTid, isInstrument: true, slot: 0, paramId: pid, value: Math.max(0, Math.min(1, val)) }).catch(() => {});
            }
          }
        }
      }
      // The route may have loaded the instance rather than the VST API.
      // Register the actual owner so export snapshots read the live preset.
      if (canonical && unifiedLoaded && effPath) {
        canonical.trackId = numericTid;
        canonical.slotIndex = 0;
        canonical.unifiedEngine = true;
        canonical.ownerPid = unifiedBridge.getPid();
      }
    } else if (needsNewStream) {
      // S04/BUG-010/011: Open, validate, and hydrate replacement stream BEFORE closing previous stream (45s timeout for heavy samplers)
      const nextStream = await openPluginStream({
        pluginPath: effPath,
        classIndex: effClassIndex,
        sampleRate: effSr,
        block: effBlock,
        params: Object.keys(effParams).length > 0 ? effParams : undefined,
        stateBase64: effStateBase64,
        timeoutMs: 2500,
        startupTimeoutMs: 45000,
        ...transportContext,
      });
      // Warm the new stream before exposing it to the scheduled master callback.
      // A slow sampler must not extend the deadline of unrelated live routes.
      try {
        const silence = new Float32Array(effBlock);
        await nextStream.process(silence, silence, { events: [] });
      } catch (error) {
        await nextStream.close().catch(() => {});
        throw error;
      }
      if (stream) {
        try { await stream.close(); } catch { /* ignore */ }
      }
      stream = nextStream;
    } else if (vstiPluginPath === null && stream) {
      try { await stream.close(); } catch { /* ignore */ }
      stream = null;
    } else if (stream && !stream.faulted && effStateBase64 && effStateBase64 !== prev?.stateBase64) {
      await stream.setStateBase64?.(effStateBase64);
    }

    const effOutputBusMask =
      outputBusMask !== undefined
        ? ((Number(outputBusMask) >>> 0) || 1)
        : (prev?.outputBusMask ?? 1);
    if (stream && typeof stream.setOutputBusMask === 'function') {
      stream.setOutputBusMask(effOutputBusMask);
    }

    const effOutputChannel =
      outputChannel !== undefined
        ? Math.max(0, Math.min(16, Math.round(Number(outputChannel) || 0)))
        : (prev?.outputChannel ?? 0);

    const effArmed = armed !== undefined ? Boolean(armed) : (prev?.armed ?? true);
    const mergedPendingParams = !needsNewStream && Object.keys(effParams).length > 0
      ? { ...(prev?.pendingParams || {}), ...effParams }
      : (prev?.pendingParams ?? {});

    const isUnifiedRoute = Boolean(unifiedBridge && numericTid >= 0);
    const route = {
      trackId,
      unifiedEngine: isUnifiedRoute,
      ownerPid: isUnifiedRoute ? unifiedBridge.getPid() : null,
      deviceId: String(deviceId || 'all'),
      channel: Number(channel) || 0,
      vstiInstanceId: effInstanceId,
      vstiPluginPath: effPath,
      vstiPluginName: effPath ? path.basename(effPath) : null,
      vstiClassIndex: effClassIndex,
      stateBase64: effStateBase64,
      sampleRate: effSr,
      blockSize: effBlock,
      armed: effArmed,
      monitorMode,
      gain: prev?.gain ?? 1.0,
      pan: prev?.pan ?? 0.0,
      muted: prev?.muted ?? false,
      solo: prev?.solo ?? false,
      busId: busId !== undefined ? String(busId || 'master') : (prev?.busId ?? 'master'),
      midiInCount: prev?.midiInCount ?? 0,
      eventsDelivered: prev?.eventsDelivered ?? 0,
      eventsSentToVsti: prev?.eventsSentToVsti ?? 0,
      eventsFailedToVsti: prev?.eventsFailedToVsti ?? 0,
      lastMidiDeliveryError: prev?.lastMidiDeliveryError ?? null,
      preFaderPeak: prev?.preFaderPeak ?? 0,
      lastPeak: prev?.lastPeak ?? 0,
      lastRms: prev?.lastRms ?? 0,
      blockInFlight: !needsNewStream && stream === prev?.stream ? Boolean(prev?.blockInFlight) : false,
      tailActive: prev?.tailActive ?? false,
      tailSilentBlocks: prev?.tailSilentBlocks ?? 0,
      outputChannel: effOutputChannel, // 0 = preserve source channel (0..15), 1..16 = explicit remap
      outputBusMask: effOutputBusMask,
      drumMap: drumMap !== undefined ? String(drumMap || 'none') : (prev?.drumMap ?? 'none'),
      drumMapOverrides: drumMapOverrides !== undefined ? (drumMapOverrides || null) : (prev?.drumMapOverrides ?? null),
      stream,
      pendingParams: mergedPendingParams,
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
    // Keep the same route object while an existing stream is processing a block.
    // Otherwise its finally handler clears the obsolete object's in-flight flag.
    if (prev && !needsNewStream && stream === prev.stream && isUnifiedRoute === prev.unifiedEngine) {
      Object.assign(prev, route);
      midiRoutes.set(key, prev);
    } else {
      midiRoutes.set(key, route);
    }
    const realStateAccepted = isUnifiedRoute ? unifiedStateAccepted : Boolean(route.stream?.stateAccepted);
    return {
      ok: true,
      unifiedEngine: isUnifiedRoute,
      ownerPid: route.ownerPid,
      trackId,
      vstiInstanceId: route.vstiInstanceId,
      stateHydrated: realStateAccepted,
      stateAccepted: realStateAccepted,
      stateError: isUnifiedRoute ? unifiedStateError : (route.stream?.stateError ?? null),
      deviceId: route.deviceId,
      channel: route.channel,
      outputChannel: route.outputChannel,
      outputBusMask: route.outputBusMask,
      outputBusCount: route.stream?.outputBusCount ?? 1,
      drumMap: route.drumMap,
      busId: route.busId,
      sampleRate: route.sampleRate,
      blockSize: route.blockSize,
      hasVstiStream: isUnifiedRoute ? unifiedLoaded : Boolean(route.stream),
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
        const unifiedBridge = getUnifiedBridge();
        const numericTid = parseNumTrackId(trackId);
        if (route.unifiedEngine && unifiedBridge && numericTid >= 0) {
          const canonical=route.vstiInstanceId && typeof resolveVstInstance==='function' ? resolveVstInstance(route.vstiInstanceId) : null;
          if(canonical?.unifiedEngine && canonical.ownerPid===unifiedBridge.getPid() &&
             parseNumTrackId(canonical.trackId)===numericTid && Number(canonical.slotIndex??0)===0){
            const saved=await unifiedBridge.capturePluginState({trackId:numericTid,isInstrument:true,slot:0}).catch(()=>null);
            if(saved?.ok && saved.stateBase64)canonical.stateBase64=saved.stateBase64;
            canonical.unifiedEngine=false;canonical.ownerPid=null;
          }
          await unifiedBridge.unloadPlugin({ trackId: numericTid, isInstrument: true, slot: 0 }).catch(() => {});
        } else if (route.stream) {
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
        rack: b.rack ?? prev?.rack,
        targetBusId: typeof b.targetBusId === 'string' ? b.targetBusId : 'master',
        gain: Number.isFinite(Number(b.gain)) ? Math.max(0, Math.min(4, Number(b.gain))) : (prev?.gain ?? 1.0),
        pan: Number.isFinite(Number(b.pan)) ? Math.max(-1, Math.min(1, Number(b.pan))) : (prev?.pan ?? 0.0),
        muted: typeof b.muted === 'boolean' ? b.muted : (prev?.muted ?? false),
        solo: typeof b.solo === 'boolean' ? b.solo : (prev?.solo ?? false),
        lastPeak: prev?.lastPeak ?? 0,
        lastRms: prev?.lastRms ?? 0,
        bufL: prev?.bufL?.length === realtimeBlockSize ? prev.bufL : new Float32Array(realtimeBlockSize),
        bufR: prev?.bufR?.length === realtimeBlockSize ? prev.bufR : new Float32Array(realtimeBlockSize),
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
    const isSelected = selectedTrackId != null && String(route.trackId) === String(selectedTrackId);
    const monitorActive = route.monitorMode === 'on' || (route.monitorMode === 'auto' && (route.armed || isSelected));
    if (!route.armed && !monitorActive) return false;
    if (route.deviceId === 'none' || !route.deviceId) return false;
    if (route.deviceId !== 'all' && route.deviceId !== String(ev.deviceId || '')) return false;
    const evCh = Number(ev.channel ?? 0); // 0..15
    if (route.channel > 0 && evCh + 1 !== route.channel) return false;
    return true;
  }

  function queueControlToRoute(route, ev, sampleOffset = 0) {
    // BUG-014: Apply same outputChannel remap to CCs, PitchBend, and ChannelPressure as NoteOn/NoteOff
    const srcCh = Number.isFinite(Number(ev.channel)) ? (Number(ev.channel) & 0x0f) : 0;
    const ch = route.outputChannel > 0 ? ((route.outputChannel - 1) & 0x0f) : srcCh;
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

  async function pushClipToUnifiedEngine(route) {
    const unifiedBridge = getUnifiedBridge();
    const numericTid = parseNumTrackId(route.trackId);
    if (!route.unifiedEngine || !unifiedBridge || numericTid < 0) return false;
    const tele = unifiedBridge.getLatestTelemetry();
    const sr = Number(tele?.sampleRate) > 0 ? Number(tele.sampleRate) : (route.sampleRate || 48000);
    const notes = (route.playbackClip?.notes ?? []).map((n) => {
      const startSec = Math.max(0, Number(n.startSec) || 0);
      const durSec = Math.max(0.01, Number(n.durationSec ?? (Number(n.endSec) - startSec)) || 0.1);
      const rawVel = Number(n.velocity ?? 100);
      const velNorm = rawVel > 1 ? Math.max(0.01, Math.min(1, rawVel / 127)) : Math.max(0.01, Math.min(1, rawVel));
      return {
        startSample: Math.round(startSec * sr),
        endSample: Math.round((startSec + durSec) * sr),
        channel: Math.max(0, Math.min(15, Number(n.channel ?? 0))),
        pitch: mapOutboundPitch(route, Math.max(0, Math.min(127, Math.round(Number(n.pitch ?? 60))))),
        velocity: velNorm,
      };
    });
    const controls = (route.playbackClip?.controls ?? []).map((c) => {
      const timeSec = Math.max(0, Number(c.timeSec) || 0);
      const ch = Math.max(0, Math.min(15, Number(c.channel ?? 0)));
      if (c.type === 'pitch_bend') {
        const raw = Number(c.value ?? 0);
        const pbNorm = raw >= -1 && raw <= 1 ? (raw + 1) * 0.5 : Math.max(0, Math.min(1, (raw + 8192) / 16383));
        return { samplePos: Math.round(timeSec * sr), kind: 'pitchBend', channel: ch, data1: 0, value: pbNorm };
      }
      if (c.type === 'channel_pressure' || c.type === 'aftertouch') {
        const raw = Number(c.value ?? 0);
        const vNorm = raw > 1 ? Math.max(0, Math.min(1, raw / 127)) : Math.max(0, Math.min(1, raw));
        return { samplePos: Math.round(timeSec * sr), kind: 'aftertouch', channel: ch, data1: 0, value: vNorm };
      }
      const ctrl = Math.max(0, Math.min(127, Math.round(Number(c.controller ?? 64))));
      const raw = Number(c.value ?? 0);
      const vNorm = raw > 1 ? Math.max(0, Math.min(1, raw / 127)) : Math.max(0, Math.min(1, raw));
      return { samplePos: Math.round(timeSec * sr), kind: 'cc', channel: ch, data1: ctrl, value: vNorm };
    });
    const result = await unifiedBridge.setClipMidi({ trackId: numericTid, notes, controls });
    if (!result?.ok) throw new Error(result?.error || `El motor unificado rechazo el clip MIDI de la pista ${route.trackId}.`);
    return true;
  }

  async function setMidiClipPlayback(trackId, { clip, startSec = 0, playing = true, loopStartSec = null, loopEndSec = null } = {}) {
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
    if (route.unifiedEngine) {
      await pushClipToUnifiedEngine(route);
    } else if (route.playbackPlaying) {
      chaseControlsAt(route, route.playbackCursorSec);
    }
    return {
      ok: true,
      trackId,
      unified: Boolean(route.unifiedEngine),
      playing: route.playbackPlaying,
      cursorSec: route.playbackCursorSec,
      noteCount: route.playbackClip?.notes?.length ?? 0,
      controlCount: route.playbackClip?.controls?.length ?? 0,
    };
  }

  /**
   * U01 + ATLAS 4.1.1: Atomically arm and start multiple MIDI tracks on the exact same sample cursor.
   * Supports BOTH unified C++ VSTi instances (no route.stream needed!) and legacy streams.
   */
  async function startAllMidiClipPlayback(entries = []) {
    const started = [];
    const skipped = [];
    const unifiedBridge = getUnifiedBridge();
    for (const entry of Array.isArray(entries) ? entries : []) {
      const key = String(entry.trackId);
      const route = midiRoutes.get(key);
      if (!route) {
        skipped.push({ trackId: entry.trackId, reason: 'no_route' });
        continue;
      }
      const numericTid = parseNumTrackId(route.trackId);
      const hasUnifiedVsti = Boolean(route.unifiedEngine && unifiedBridge && numericTid >= 0 && route.vstiPluginPath);
      const hasLegacyStream = Boolean(route.stream && !route.stream.faulted);
      if (!hasUnifiedVsti && !hasLegacyStream) {
        skipped.push({ trackId: entry.trackId, reason: 'no_vsti_stream' });
        continue;
      }
      await setMidiClipPlayback(entry.trackId, {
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
    if (!route.unifiedEngine && route.playbackClip) {
      chaseControlsAt(route, route.playbackCursorSec);
    }
    return { ok: true, trackId, cursorSec: route.playbackCursorSec, releasedNotes: released };
  }

  function stopMidiClipPlayback(trackId = null) {
    let released = 0;
    const unifiedBridge = getUnifiedBridge();
    for (const route of midiRoutes.values()) {
      if (trackId != null && String(route.trackId) !== String(trackId)) continue;
      route.playbackPlaying = false;
      released += releasePlaybackNotes(route);
      const numericTid = parseNumTrackId(route.trackId);
      if (route.unifiedEngine && unifiedBridge && numericTid >= 0) {
        void unifiedBridge.sendMidi({ trackId: numericTid, kind: 'cc', channel: 0, data1: 64, value: 0, sampleOffset: 0 }).catch(() => {});
        void unifiedBridge.sendMidi({ trackId: numericTid, kind: 'cc', channel: 0, data1: 123, value: 0, sampleOffset: 0 }).catch(() => {});
      }
    }
    return { ok: true, releasedNotes: released };
  }

  function dispatchMidiToUnified(route, unifiedBridge, payload) {
    route.eventsDispatchAttempted = (route.eventsDispatchAttempted ?? 0) + 1;
    void unifiedBridge.sendMidi(payload).then((result) => {
      if (result?.ok) {
        route.eventsSentToVsti++;
        route.lastMidiDeliveryError = null;
        return;
      }
      const message = result?.error || 'El motor rechazo el evento MIDI.';
      route.eventsFailedToVsti++;
      route.lastMidiDeliveryError = message;
      lastEngineError = message;
    }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      route.eventsFailedToVsti++;
      route.lastMidiDeliveryError = message;
      lastEngineError = message;
    });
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

      const unifiedBridge = getUnifiedBridge();
      const numericTid = parseNumTrackId(route.trackId);
      const outCh = route.outputChannel > 0 ? Math.max(0, Math.min(15, route.outputChannel - 1)) : Math.max(0, Math.min(15, ch));

      if (ev.type === 'noteOn' && Number(ev.velocity) > 0) {
        const velRaw = Number(ev.velocity);
        const vel127 = ev.normalized
          ? Math.max(1, Math.min(127, Math.round(velRaw * 127)))
          : Math.max(1, Math.min(127, Math.round(velRaw)));
        const velNorm = vel127 / 127;
        const pitch = Math.max(0, Math.min(127, Math.round(Number(ev.pitch))));
        const noteKey = `${deviceId}:${ch}:${pitch}`;
        route.activeNotes.set(noteKey, { pitch, startSec: timeSec, velocity: vel127, channel: ch, deviceId });
        if (route.unifiedEngine && unifiedBridge && numericTid >= 0) {
          const outPitch = mapOutboundPitch(route, pitch);
          dispatchMidiToUnified(route, unifiedBridge, {
            trackId: numericTid,
            kind: 'noteOn',
            channel: outCh,
            data1: outPitch,
            value: velNorm,
            sampleOffset,
          });
        } else {
          route.pendingEvents.push({ type: 'noteOn', channel: ch, pitch, velocity: velNorm, sampleOffset });
        }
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
        if (route.unifiedEngine && unifiedBridge && numericTid >= 0) {
          const outPitch = mapOutboundPitch(route, pitch);
          dispatchMidiToUnified(route, unifiedBridge, {
            trackId: numericTid,
            kind: 'noteOff',
            channel: outCh,
            data1: outPitch,
            value: 0,
            sampleOffset,
          });
        } else {
          route.pendingEvents.push({ type: 'noteOff', channel: ch, pitch, velocity: 0, sampleOffset });
        }
        // F05: Keep rendering natural release tail after Note Off until true silence
        route.tailActive = true;
        route.tailSilentBlocks = 0;
      } else if (ev.type === 'cc' || ev.type === 'pitch_bend' || ev.type === 'program_change' || ev.type === 'channel_pressure') {
        if (route.unifiedEngine && unifiedBridge && numericTid >= 0) {
          if (ev.type === 'cc') {
            const ctrl = Math.max(0, Math.min(127, Math.round(Number(ev.controller) || 0)));
            const valNorm = Math.max(0, Math.min(1, Number(ev.value) > 1 ? Number(ev.value) / 127 : Number(ev.value) || 0));
            if (ctrl === 64) route.sustainDown = valNorm >= 0.5;
            dispatchMidiToUnified(route, unifiedBridge, { trackId: numericTid, kind: 'cc', channel: outCh, data1: ctrl, value: valNorm, sampleOffset });
          } else if (ev.type === 'pitch_bend') {
            const pbRaw = Number(ev.value) || 0;
            const pbNorm = Math.abs(pbRaw) > 1.5 ? Math.max(-1, Math.min(1, pbRaw / 8192)) : Math.max(-1, Math.min(1, pbRaw));
            dispatchMidiToUnified(route, unifiedBridge, { trackId: numericTid, kind: 'pitchBend', channel: outCh, data1: 0, value: pbNorm, sampleOffset });
          }
        } else {
          queueControlToRoute(route, ev, sampleOffset);
        }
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
    const mergedParams = Object.keys(route.pendingParams || {}).length > 0
      ? { ...route.pendingParams, ...(params || {}) }
      : (params || undefined);
    if (route.pendingParams && Object.keys(route.pendingParams).length > 0) route.pendingParams = {};
    if (scratchSilent.length < frames) ensureScratchCapacity(frames);
    const silent = scratchSilent.length === frames ? scratchSilent : scratchSilent.subarray(0, frames);
    const t0 = performance.now();
    const res = await route.stream.process(silent, silent, { events, params: mergedParams });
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
        route.pendingEvents.push({ type: 'noteOff', pitch: active.pitch, velocity: 0, sampleOffset: 0 });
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
    if (!route) return { ok: false, message: `Ruta MIDI ${trackId} no encontrada.` };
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
      route.outputBusMask = (Number(outputBusMask) >>> 0) || 1;
      route.stream?.setOutputBusMask?.(route.outputBusMask);
    }
    const unifiedBridge = getUnifiedBridge();
    const numericTid = parseNumTrackId(trackId);
    if (route.unifiedEngine && unifiedBridge && numericTid >= 0) {
      const effMonEnabled = String(route.monitorMode || 'auto') !== 'off' && (String(route.monitorMode || 'auto') === 'on' || Boolean(route.armed));
      void unifiedBridge.configureTrack({
        trackId: numericTid,
        kind: 'instrument',
        inputEnabled: false,
        outputBusId: route.busId && route.busId !== 'master' ? route.busId : '',
        midiInputDeviceId: String(route.deviceId || 'all'),
        midiInputChannel: Number(route.channel) > 0 ? Number(route.channel) - 1 : -1,
        recArmed: Boolean(route.armed),
        monitorEnabled: effMonEnabled,
        muted: Boolean(route.muted),
        solo: Boolean(route.solo),
        gain: route.gain,
        pan: route.pan,
      }).catch(() => {});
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

  function setMasterMix({ gain, muted, rack } = {}) {
    if (rack !== undefined) masterRack = rack;
    if (Number.isFinite(Number(gain))) masterGainLinear = Math.max(0, Math.min(2, Number(gain)));
    if (typeof muted === 'boolean') masterMuted = muted;
    const unifiedBridge = getUnifiedBridge();
    if (unifiedBridge) {
      void unifiedBridge.setMaster(masterGainLinear, masterMuted).catch(() => {});
    }
    return { ok: true, masterGain: masterGainLinear, masterMuted };
  }

  async function setDiagnosticControls({ testTone, diagnosticSynth } = {}) {
    const unifiedBridge = getUnifiedBridge();
    if (typeof testTone === 'boolean') {
      if (unifiedEngineActive) {
        if (!unifiedBridge) throw new Error('Salida nativa desconectada.');
        const result = await unifiedBridge.setDiagnosticTestTone(testTone);
        if (!result?.ok) throw new Error(result?.error || 'El motor unificado rechazo el tono de prueba.');
      }
      testToneActive = testTone;
    }
    if (typeof diagnosticSynth === 'boolean') {
      diagnosticSynthEnabled = diagnosticSynth;
      if (!diagnosticSynthEnabled) diagVoices.clear();
    }
    return { ok: true, testToneActive, diagnosticSynthEnabled, renderedBy: unifiedEngineActive ? 'unified-engine' : 'signal-live-engine' };
  }

  function setTransportContext({ playing, tempo, sigNum, sigDen } = {}) {
    if (typeof playing === 'boolean') transportContext.playing = playing;
    if (Number.isFinite(Number(tempo)) && Number(tempo) >= 20 && Number(tempo) <= 400) transportContext.tempo = Number(tempo);
    if (Number.isFinite(Number(sigNum)) && Number(sigNum) >= 1 && Number(sigNum) <= 32) transportContext.sigNum = Math.round(Number(sigNum));
    if (Number.isFinite(Number(sigDen)) && [1, 2, 4, 8, 16].includes(Math.round(Number(sigDen)))) transportContext.sigDen = Math.round(Number(sigDen));
    const unifiedBridge = getUnifiedBridge();
    if (unifiedBridge) {
      void unifiedBridge.setTempo(transportContext.tempo, transportContext.sigNum, transportContext.sigDen).catch(() => {});
      if (typeof playing === 'boolean') {
        void (playing ? unifiedBridge.transportPlay() : unifiedBridge.transportStop()).catch(() => {});
      }
    }
    for (const r of midiRoutes.values()) r.stream?.setTransport?.(transportContext);
    for (const s of monitorSessions.values()) {
      if (Array.isArray(s.insertChain)) {
        for (const ins of s.insertChain) ins.stream?.setTransport?.(transportContext);
      } else {
        s.stream?.setTransport?.(transportContext);
      }
    }
    return { ok: true, ...transportContext };
  }

  /**
   * Render ONE stereo Float32 master block across ALL active realtime VSTi routes (concurrently with per-route timeout isolation),
   * real group/submix buses (U08, zero accidental parallel Master summing), active live vocal/audio monitor sessions (S10/BUG-012),
   * optional built-in diagnostic synth, and optional safe -18 dBFS test tone.
   * BUG-016: When nativeOutputActive===true, sends unity pre-master sum so C++ duplex_dsp.h applies Master gain, Master mute,
   * and soft-knee limiter EXACTLY ONCE across physical mics + VSTi/VST3 stream.
   */
  async function renderRealtimeMasterBlock(frames = realtimeBlockSize) {
    if (unifiedEngineActive) {
      return {
        pcmBuf: scratchPcmBuf.subarray(0, 0),
        left: new Float32Array(0),
        right: new Float32Array(0),
        sequence: sequenceCounter,
        framePos: framesProcessed,
        frames: 0,
        sampleRate: realtimeSampleRate || 48000,
        masterPeak: 0,
        masterRms: 0,
        preClipPeak: 0,
        clippedSamples: 0,
        unityPreMaster: true,
        bypassedForUnifiedEngine: true,
      };
    }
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
      [...monitorSessions.values()].some((s) => s.solo);

    // U08 / Fase 1: Zero preallocated group bus buffers in place (zero per-block GC allocations)
    for (const b of groupBuses.values()) {
      b.bufL.fill(0, 0, frames);
      b.bufR.fill(0, 0, frames);
    }

    // S02/BUG-015: Execute independent VSTi routes CONCURRENTLY with per-route fault & slow-route timeout isolation
    const activeMidiRoutes = [];
    for (const route of midiRoutes.values()) {
      const isSelected = selectedTrackId != null && String(route.trackId) === String(selectedTrackId);
      const monitoring = route.monitorMode === 'on' || (route.monitorMode === 'auto' && (route.armed || isSelected));
      const shouldRun =
        Boolean(route.stream) &&
        !route.stream.faulted &&
        !route.blockInFlight &&
        (monitoring ||
          route.playbackPlaying ||
          route.activeNotes.size > 0 ||
          route.playbackActivePitches.size > 0 ||
          route.sustainDown ||
          route.tailActive ||
          route.pendingEvents.length > 0);
      if (!shouldRun) {
        if (route.blockInFlight) lateRouteBlocks++;
        else {
          route.preFaderPeak = (route.preFaderPeak || 0) * 0.85;
          route.lastPeak *= 0.85;
          route.lastRms *= 0.85;
        }
        continue;
      }
      activeMidiRoutes.push(route);
    }

    if (activeMidiRoutes.length > 0) {
      const blockPeriodMs = (frames / Math.max(8000, sr)) * 1000;
      const routeBudgetMs = Math.max(4, Math.min(24, Math.ceil(blockPeriodMs * 1.5)));
      const LATE_SENTINEL = Symbol('route_late');

      const results = await Promise.allSettled(
        activeMidiRoutes.map((route) => {
          route.blockInFlight = true;
          const work = (route.playbackPlaying
            ? advanceMidiPlaybackBlock(route.trackId, frames)
            : renderMidiRouteBlock(route.trackId, frames)
          ).finally(() => {
            route.blockInFlight = false;
          });
          // Manual rendering has no device deadline. Scheduled blocks must not
          // replay expired PCM at a later timeline position.
          if (!realtimeRunning) return work;
          let timer = null;
          const timeoutPromise = new Promise((resolve) => {
            timer = setTimeout(() => resolve(LATE_SENTINEL), routeBudgetMs);
            timer.unref?.();
          });
          return Promise.race([
            work.then((v) => { clearTimeout(timer); return v; }, (e) => { clearTimeout(timer); throw e; }),
            timeoutPromise,
          ]);
        })
      );

      for (let rIdx = 0; rIdx < activeMidiRoutes.length; rIdx++) {
        const route = activeMidiRoutes[rIdx];
        const settled = results[rIdx];
        if (settled.status !== 'fulfilled') {
          routeFaults++;
          lastEngineError = settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
          route.preFaderPeak = 0;
          route.lastPeak = 0;
          route.lastRms = 0;
          continue;
        }
        if (settled.value === LATE_SENTINEL) {
          // BUG-015: Slow VSTi missed this block deadline — isolate without stalling sibling tracks!
          lateRouteBlocks++;
          continue;
        }
        const block = settled.value;
        route.preFaderPeak = Number.isFinite(block.peak) ? block.peak : 0;
        const targetBus = route.busId && route.busId !== 'master' ? groupBuses.get(route.busId) : null;
        // If a track belongs to a soloed group bus, allow it through the bus even if the track itself isn't soloed
        const busIsSoloed = Boolean(targetBus?.solo);
        // Section 12 / BUG-004 strict contract: Mute ALWAYS silences monitoring too (never bypassed by monitorMode==='on')
        const audible = anySolo
          ? ((route.solo && !route.muted) || (busIsSoloed && !route.muted))
          : !route.muted;
        const chGain = audible ? route.gain : 0;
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

        const dstL = targetBus ? targetBus.bufL : mixL;
        const dstR = targetBus ? targetBus.bufR : mixR;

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

    // U08: Sum real Group Buses into Master ONCE (zero accidental parallel Master double-summing!)
    for (const bus of groupBuses.values()) {
      const bL = bus.bufL;
      const bR = bus.bufR;
      const busAudible = anyBusSolo ? bus.solo : !bus.muted;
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

    // S10 / BUG-012: Mix queued live vocal/audio monitor blocks through the same Master bus
    for (const s of monitorSessions.values()) {
      if (s.pendingOutputBlocks.length === 0) continue;
      const audible = anySolo ? (s.solo && !s.muted) : !s.muted;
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

    // BUG-016: Single Master Gain Authority!
    // When native ASIO/WASAPI duplex is active, send UNITY pre-master PCM so C++ duplex_dsp.h applies
    // Master gain, Master mute, and soft-knee limiter EXACTLY ONCE across physical mics + VSTi/VST3 mix.
    // In WebAudio fallback mode (nativeOutputActive===false), Node applies effMaster + soft-knee ceiling.
    const telemetryMasterGain = masterMuted || monitorMuted ? 0 : masterGainLinear * monitorGain;
    const effMaster = nativeOutputActive ? 1.0 : telemetryMasterGain;
    const pcmBuf = scratchPcmBuf.length === frames * 8 ? scratchPcmBuf : scratchPcmBuf.subarray(0, frames * 8);
    let mPk = 0;
    let prePk = 0;
    let mSq = 0;
    let blockClipped = 0;

    for (let i = 0; i < frames; i++) {
      let l = mixL[i] * effMaster;
      let r = mixR[i] * effMaster;
      if (!Number.isFinite(l)) l = 0;
      if (!Number.isFinite(r)) r = 0;

      if (nativeOutputActive) {
        // Unity pre-master PCM to duplex_dsp.h (zero double gain, zero double tanh!)
        const tl = l * telemetryMasterGain;
        const tr = r * telemetryMasterGain;
        const absPre = Math.max(Math.abs(tl), Math.abs(tr));
        if (absPre > prePk) prePk = absPre;
        if (Math.abs(tl) > 1.0) blockClipped++;
        if (Math.abs(tr) > 1.0) blockClipped++;
        pcmBuf.writeFloatLE(l, i * 8);
        pcmBuf.writeFloatLE(r, i * 8 + 4);
        if (absPre > mPk) mPk = absPre;
        mSq += 0.5 * (tl * tl + tr * tr);
      } else {
        const absPre = Math.max(Math.abs(l), Math.abs(r));
        if (absPre > prePk) prePk = absPre;
        if (Math.abs(l) > 1.0) blockClipped++;
        if (Math.abs(r) > 1.0) blockClipped++;

        // Smooth soft-knee safety ceiling above 0.96 (WebAudio path only)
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
      unityPreMaster: nativeOutputActive,
    };

    for (const sink of outputSinks) {
      try {
        sink(pcmBuf, meta);
      } catch { /* isolate sink error */ }
    }
    return { pcmBuf, left: new Float32Array(mixL), right: new Float32Array(mixR), ...meta };
  }

  /**
   * BUG-015: Hardware ASIO clock-driven tick handler (invoked on each JMCK packet from jmc-signal-engine).
   * Cancels competing hrtime timers and keeps extPcmRing smoothly within [1..3] blocks of headroom
   * with zero clock drift against the hardware audio interface.
   */
  function onHardwareClockTick(framesArg, extReadableArg = 0, _seq = 0) {
    const frames = typeof framesArg === 'object' && framesArg !== null
      ? Number(framesArg.frames) || realtimeBlockSize
      : Number(framesArg) || realtimeBlockSize;
    const extReadable = typeof framesArg === 'object' && framesArg !== null
      ? Number(framesArg.extReadable) || 0
      : Number(extReadableArg) || 0;

    if (!realtimeRunning || !nativeOutputActive) return;
    if (frames > 0 && frames <= 4096 && frames !== realtimeBlockSize) {
      realtimeBlockSize = frames;
      ensureScratchCapacity(realtimeBlockSize);
    }

    clockSource = 'native-hardware';
    hardwareClockTicks++;
    lastHardwareTickAt = Date.now();

    // Stop any free-running hrtime timer so hardware ASIO callback is the sole clock authority
    if (realtimeTimer) {
      clearTimeout(realtimeTimer);
      clearImmediate(realtimeTimer);
      realtimeTimer = null;
    }

    const hasWork =
      outputSinks.size > 0 ||
      testToneActive ||
      diagnosticSynthEnabled ||
      midiRoutes.size > 0 ||
      monitorSessions.size > 0;
    if (!hasWork) return;

    // Target 1.5..3 blocks of jitter buffer in native extPcmRing (zero underruns, zero overruns)
    let blocksToRender = 1;
    if (extReadable < frames * 2) blocksToRender = 2;
    else if (extReadable >= frames * 3) blocksToRender = 0;
    if (blocksToRender === 0) return;

    if (realtimeInFlight) {
      skippedTicks++;
      return;
    }

    realtimeInFlight = true;
    void (async () => {
      for (let b = 0; b < blocksToRender && realtimeRunning && nativeOutputActive; b++) {
        await renderRealtimeMasterBlock(realtimeBlockSize);
      }
    })()
      .catch((e) => { lastEngineError = e instanceof Error ? e.message : String(e); })
      .finally(() => {
        realtimeInFlight = false;
      });
  }

  /**
   * S01: Monotonic high-resolution hrtime scheduler (used in WebAudio mode or before first ASIO JMCK tick).
   * BUG-015: Never consults WebAudio AudioWorklet consumerStats while nativeOutputActive is true,
   * and yields immediately when hardware ASIO clock ticks are active.
   */
  function scheduleNextTick() {
    if (!realtimeRunning) return;
    // Yield completely to ASIO hardware clock once JMCK ticks are flowing
    if (nativeOutputActive && clockSource === 'native-hardware' && (Date.now() - lastHardwareTickAt) < 1000) {
      return;
    }
    const periodNs = BigInt(Math.round((realtimeBlockSize * 1e9) / Math.max(8000, realtimeSampleRate)));
    const nowNs = process.hrtime.bigint();
    if (nextTickNs === 0n) nextTickNs = nowNs;

    // Consumer-demand watermark gently adjusts pacing ONLY in WebAudio mode (never when ASIO owns the clock)
    let targetDelayNs = nextTickNs - nowNs;
    const feedbackFresh = !nativeOutputActive && consumerStats.updatedAt > 0 && Date.now() - consumerStats.updatedAt < 1000;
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
      if (nativeOutputActive && clockSource === 'native-hardware' && (Date.now() - lastHardwareTickAt) < 1000) {
        return;
      }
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
    // A reconnecting WebSocket must not restart the legacy render loop while C++ owns output.
    if (unifiedEngineActive) {
      stopRealtimeOutput();
      const tele = getUnifiedBridge()?.getLatestTelemetry();
      return { ok: true, running: false, unified: true, sampleRate: tele?.sampleRate || realtimeSampleRate, blockSize: tele?.blockSize || realtimeBlockSize };
    }
    const validSr = [44100, 48000, 88200, 96000];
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
    clockSource = 'hrtime';
    if (realtimeTimer) {
      clearTimeout(realtimeTimer);
      clearImmediate(realtimeTimer);
      realtimeTimer = null;
    }
    return { ok: true, running: false };
  }

  function addOutputSink(fn) {
    outputSinks.add(fn);
    if (!realtimeRunning) startRealtimeOutput();
    return () => {
      outputSinks.delete(fn);
      if (outputSinks.size === 0) stopRealtimeOutput();
    };
  }

  function setSelectedTrack(trackId) {
    selectedTrackId = trackId != null ? trackId : null;
    return { ok: true, selectedTrackId };
  }

  function setNativeOutputActive(active) {
    const prev = nativeOutputActive;
    nativeOutputActive = Boolean(active);
    if (!nativeOutputActive) {
      clockSource = 'hrtime';
      if (prev && realtimeRunning && !realtimeTimer) {
        nextTickNs = 0n;
        scheduleNextTick();
      }
    }
    return { ok: true, nativeOutputActive, clockSource };
  }

  function isNativeOutputActive() {
    return nativeOutputActive;
  }

  function updateVstiRouteParams(trackId, params = {}) {
    const route = midiRoutes.get(String(trackId));
    if (!route) return { ok: false, message: `Ruta MIDI ${trackId} no encontrada.` };
    if (!route.pendingParams) route.pendingParams = {};
    const unifiedBridge = getUnifiedBridge();
    const numericTid = parseNumTrackId(trackId);
    if (params && typeof params === 'object') {
      for (const [k, v] of Object.entries(params)) {
        if (Number.isFinite(Number(v))) {
          const num = Number(v);
          route.pendingParams[k] = num;
          if (route.unifiedEngine && unifiedBridge && numericTid >= 0) {
            void unifiedBridge.setParam({
              trackId: numericTid,
              isInstrument: true,
              slot: 0,
              paramId: Number(k),
              value: num,
            }).catch(() => {});
          }
        }
      }
    }
    return { ok: true, trackId, unifiedEngine: Boolean(route.unifiedEngine), pendingCount: Object.keys(route.pendingParams).length };
  }

  async function updateVstiRouteState(trackId, stateBase64) {
    const route = midiRoutes.get(String(trackId));
    const unifiedBridge = getUnifiedBridge();
    const numericTid = parseNumTrackId(trackId);
    if (route?.unifiedEngine && unifiedBridge && numericTid >= 0) {
      route.stateBase64 = stateBase64;
      const res = await unifiedBridge.applyPluginState({
        trackId: numericTid,
        isInstrument: true,
        slot: 0,
        stateBase64,
      });
      return {
        ok: Boolean(res?.ok),
        accepted: Boolean(res?.ok),
        error: res?.ok ? null : (res?.error || 'apply_state_failed'),
        unifiedEngine: true,
        trackId,
      };
    }
    if (!route?.stream || route.stream.faulted) {
      return { ok: false, accepted: false, message: `No hay VSTi stream activo en pista ${trackId}.` };
    }
    route.stateBase64 = stateBase64;
    const res = typeof route.stream.setStateBase64 === 'function'
      ? await route.stream.setStateBase64(stateBase64)
      : { ok: false, accepted: false, error: 'setState_not_supported' };
    return {
      ok: Boolean(res?.ok),
      accepted: Boolean(res?.accepted),
      error: res?.error || null,
      trackId,
    };
  }

  function getSignalTrace() {
    const unifiedBridge = getUnifiedBridge();
    const uTel = unifiedBridge ? unifiedBridge.getLatestTelemetry() : null;
    const uTracksById = new Map();
    if (Array.isArray(uTel?.tracks)) {
      for (const ut of uTel.tracks) uTracksById.set(Number(ut.trackId), ut);
    }

    const routes = [...midiRoutes.values()].map((r) => {
      const ut = r.unifiedEngine ? uTracksById.get(parseNumTrackId(r.trackId)) : null;
      const prePk = ut
        ? Number(Math.max(Number(ut.prePeakL) || 0, Number(ut.prePeakR) || 0).toFixed(4))
        : Number((r.preFaderPeak || 0).toFixed(4));
      const postPk = ut
        ? Number(Math.max(Number(ut.peakL ?? ut.postPeakL) || 0, Number(ut.peakR ?? ut.postPeakR) || 0).toFixed(4))
        : Number(r.lastPeak.toFixed(4));
      const hasActiveVsti = r.unifiedEngine ? Boolean(r.vstiPluginPath) : Boolean(r.stream && !r.stream.faulted);
      const realStateAccepted = r.unifiedEngine ? Boolean(r.stateBase64) : Boolean(r.stream?.stateAccepted);
      const realStateError = r.unifiedEngine ? null : (r.stream?.stateError ?? null);
      let diagnosis = 'Esperando notas MIDI';
      if (!hasActiveVsti && !diagnosticSynthEnabled) {
        diagnosis = r.vstiPluginPath && !r.unifiedEngine
          ? 'Stream VSTi no inicializado en modo compatibilidad (reconfigura dispositivo o instrumento)'
          : 'Sin instrumento VSTi cargado';
      }
      else if (r.stream?.faulted) diagnosis = `Plugin aislado por fallo: ${r.stream.faulted.error || 'fault'}`;
      else if (realStateError) diagnosis = `Estado/preset rechazado por el plugin: ${realStateError}`;
      else if (r.muted) diagnosis = 'Pista silenciada (Mute)';
      else if (postPk > 0.0005) diagnosis = r.unifiedEngine ? 'OK · Motor Unificado C++ generando audio' : 'OK · Generando audio';
      else if (prePk > 0.0005 && postPk <= 0.0005) diagnosis = 'VSTi genera audio pero la ganancia/solo silencia la pista';
      else if (r.monitorMode === 'off' && !r.playbackPlaying) diagnosis = 'Monitoreo OFF (activa IN/AUTO o reproduce clip)';
      else if (r.lastMidiDeliveryError) diagnosis = `MIDI no confirmado por motor: ${r.lastMidiDeliveryError}`;
      else if (r.eventsSentToVsti > 0) diagnosis = 'Motor aceptó MIDI sin señal de salida (verificar instrumento y monitorización)';
      else if (r.blockInFlight && lateRouteBlocks > 0) diagnosis = 'Bloque VSTi tardío en curso (esperando respuesta del instrumento)';
      else if (r.eventsDelivered > 0) diagnosis = 'MIDI recibido en ruta (esperando bloque de render)';
      return {
        trackId: r.trackId,
        unifiedEngine: Boolean(r.unifiedEngine),
        ownerPid: r.ownerPid ?? null,
        vstiInstanceId: r.vstiInstanceId ?? null,
        stateHydrated: realStateAccepted,
        stateAccepted: realStateAccepted,
        stateError: realStateError,
        deviceId: r.deviceId,
        channel: r.channel,
        monitorMode: r.monitorMode,
        armed: r.armed,
        playbackPlaying: Boolean(r.playbackPlaying),
        clipNoteCount: r.playbackClip?.notes?.length ?? 0,
        hasVstiStream: hasActiveVsti,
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
        eventsFailedToVsti: r.eventsFailedToVsti ?? 0,
        lastMidiDeliveryError: r.lastMidiDeliveryError ?? null,
        preFaderPeak: prePk,
        postFaderPeak: postPk,
        lastPeak: postPk,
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

    const audioMonitorRoutes = [...monitorSessions.values()].map((s) => {
      const ut = s.unifiedEngine ? uTracksById.get(parseNumTrackId(s.trackId)) : null;
      return {
        trackId: s.trackId,
        unifiedEngine: Boolean(s.unifiedEngine),
        ownerPid: s.ownerPid ?? null,
        pluginName: s.pluginName,
        insertCount: s.insertChain?.length ?? (s.stream ? 1 : 0),
        inserts: (s.insertChain || []).map((it) => ({
          instanceId: it.instanceId,
          pluginName: it.pluginName,
          bypassed: it.bypassed,
          dryWet: it.dryWet,
          faulted: it.faulted,
          faultReason: it.faultReason,
          latencySamples: it.latencySamples,
        })),
        monitorMode: s.monitorMode,
        armed: s.armed,
        muted: s.muted,
        bypassed: s.bypassed,
        faulted: s.faulted,
        faultReason: s.faultReason,
        latencySamples: s.latencySamples,
        inputPeak: ut ? Number(Math.max(Number(ut.prePeakL) || 0, Number(ut.prePeakR) || 0).toFixed(4)) : Number(s.inputPeak.toFixed(4)),
        outputPeak: ut ? Number(Math.max(Number(ut.peakL ?? ut.postPeakL) || 0, Number(ut.peakR ?? ut.postPeakR) || 0).toFixed(4)) : Number(s.outputPeak.toFixed(4)),
        blocksProcessed: s.blocksProcessed,
        dryFramesWritten: s.dryWriter?.totalFrames ?? 0,
      };
    });

    const effMasterPeak = uTel
      ? Number(Math.max(Number(uTel.masterPeakL) || 0, Number(uTel.masterPeakR) || 0).toFixed(4))
      : Number(masterPeak.toFixed(4));

    return {
      ok: true,
      unifiedEngineActive,
      ownerPid: unifiedBridge ? unifiedBridge.getPid() : null,
      engineRunning: unifiedEngineActive ? Boolean(unifiedBridge?.isRunning()) : realtimeRunning,
      nativeOutputActive,
      clockSource: unifiedEngineActive ? 'unified-cpp-engine' : clockSource,
      hardwareClockTicks,
      lateRouteBlocks,
      selectedTrackId,
      outputSinksConnected: outputSinks.size,
      sampleRate: Number(uTel?.sampleRate) || realtimeSampleRate,
      blockSize: Number(uTel?.blockSize) || realtimeBlockSize,
      transportContext,
      midiPortsConnected: [...midiPorts.values()].filter((p) => p.connected).length,
      midiEventsReceived,
      midiEventsFiltered,
      midiEventsDelivered,
      blocksRendered,
      framesProcessed,
      masterPeak: effMasterPeak,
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
    const unifiedBridge = getUnifiedBridge();
    if (testToneActive && unifiedBridge) {
      void setDiagnosticControls({ testTone: false }).catch(error => { lastEngineError = String(error); });
    } else {
      testToneActive = false;
    }
    for (const route of midiRoutes.values()) {
      if (trackId != null && String(route.trackId) !== String(trackId)) continue;
      const numericTid = parseNumTrackId(route.trackId);
      if (route.unifiedEngine && unifiedBridge && numericTid >= 0) {
        void unifiedBridge.sendMidi({ trackId: numericTid, kind: 'cc', channel: 0, data1: 64, value: 0, sampleOffset: 0 }).catch(() => {});
        void unifiedBridge.sendMidi({ trackId: numericTid, kind: 'cc', channel: 0, data1: 123, value: 0, sampleOffset: 0 }).catch(() => {});
      }
      for (const active of route.activeNotes.values()) {
        if (route.unifiedEngine && unifiedBridge && numericTid >= 0) {
          void unifiedBridge.sendMidi({ trackId: numericTid, kind: 'noteOff', channel: active.channel ?? 0, data1: mapOutboundPitch(route, active.pitch), value: 0, sampleOffset: 0 }).catch(() => {});
        } else {
          route.pendingEvents.push({ type: 'noteOff', channel: active.channel ?? 0, pitch: active.pitch, velocity: 0, sampleOffset: 0 });
        }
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
    setSelectedTrack,
    setNativeOutputActive,
    isNativeOutputActive,
    setUnifiedEngineActive(flag) {
      if (unifiedEngineActive !== Boolean(flag)) testToneActive = false;
      unifiedEngineActive = Boolean(flag);
      if (unifiedEngineActive) stopRealtimeOutput();
      return { ok: true, unifiedEngineActive };
    },
    async reconcileMidiRoutesForEngineMode() {
      const results = [];
      for (const route of [...midiRoutes.values()]) {
        if (!route.vstiPluginPath) continue;
        const needsUnified = Boolean(unifiedEngineActive && getUnifiedBridge() && parseNumTrackId(route.trackId) >= 0);
        const alreadyMatches = needsUnified
          ? Boolean(route.unifiedEngine && route.ownerPid === getUnifiedBridge()?.getPid())
          : Boolean(!route.unifiedEngine && route.stream && !route.stream.faulted);
        if (alreadyMatches) continue;
        try {
          const res = await configureMidiRoute({
            trackId: route.trackId,
            deviceId: route.deviceId,
            channel: route.channel,
            outputChannel: route.outputChannel,
            outputBusMask: route.outputBusMask,
            drumMap: route.drumMap,
            drumMapOverrides: route.drumMapOverrides,
            busId: route.busId,
            vstiInstanceId: route.vstiInstanceId,
            vstiPluginPath: route.vstiPluginPath,
            vstiClassIndex: route.vstiClassIndex,
            stateBase64: route.stateBase64,
            sampleRate: realtimeSampleRate || route.sampleRate || 48000,
            blockSize: realtimeBlockSize || route.blockSize || 256,
            armed: route.armed,
            monitorMode: route.monitorMode,
          });
          results.push({ trackId: route.trackId, ok: Boolean(res?.ok), unifiedEngine: Boolean(res?.unifiedEngine) });
        } catch (err) {
          results.push({ trackId: route.trackId, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return { ok: true, unifiedEngineActive, reconciled: results };
    },
    isUnifiedEngineActive() {
      return unifiedEngineActive;
    },
    onHardwareClockTick,
    updateVstiRouteParams,
    updateVstiRouteState,
    registerMidiPort,
    disconnectMidiPort,
    reconnectMidiPort,
    configureMidiRoute,
    deleteMidiRoute,
    setBuses,
    syncNativeBuses,
    registerTrackAudioTap,
    updateTrackMix,
    setMasterMix,
    setTransportContext,
    setDiagnosticControls,
    updateConsumerStats,
    recordWsDrop,
    renderRealtimeMasterBlock,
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
        nativeOutputActive,
        clockSource,
        hardwareClockTicks,
        lateRouteBlocks,
        selectedTrackId,
        transportContext,
        metrics: getMetrics(),
        monitorSessions: [...monitorSessions.values()].map((s) => ({
          trackId: s.trackId,
          pluginPath: s.pluginPath,
          pluginName: s.pluginName,
          insertCount: s.insertChain?.length ?? (s.stream ? 1 : 0),
          sampleRate: s.sampleRate,
          blockSize: s.blockSize,
          latencySamples: s.latencySamples,
          monitorMode: s.monitorMode,
          armed: s.armed,
          muted: s.muted,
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
          vstiInstanceId: r.vstiInstanceId ?? null,
          stateHydrated: Boolean(r.stream?.stateAccepted),
          stateAccepted: Boolean(r.stream?.stateAccepted),
          stateError: r.stream?.stateError ?? null,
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
          playbackPlaying: Boolean(r.playbackPlaying),
          clipNoteCount: r.playbackClip?.notes?.length ?? 0,
          hasVstiStream: Boolean(r.stream && !r.stream.faulted),
          latencySamples: r.stream?.latencySamples ?? 0,
          activeNoteCount: r.activeNotes.size + r.playbackActivePitches.size,
          midiInCount: r.midiInCount ?? 0,
          eventsSentToVsti: r.eventsSentToVsti ?? 0,
          preFaderPeak: Number((r.preFaderPeak || 0).toFixed(4)),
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
      return monitorSessions.size > 0 || [...midiRoutes.values()].some((r) => r.recording);
    },
    shutdown,
  };
}
