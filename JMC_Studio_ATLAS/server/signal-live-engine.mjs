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

function writeFloat32StereoWav(filePath, leftChunks, rightChunks, sampleRate) {
  const totalFrames = leftChunks.reduce((acc, c) => acc + c.length, 0);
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

  const out = Buffer.alloc(44 + dataBytes);
  header.copy(out, 0);
  let off = 44;
  for (let c = 0; c < leftChunks.length; c++) {
    const l = leftChunks[c];
    const r = rightChunks[c];
    for (let i = 0; i < l.length; i++) {
      out.writeFloatLE(l[i], off);
      out.writeFloatLE(r[i], off + 4);
      off += 8;
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, out);
  return { filePath, totalFrames, bytes: out.length };
}

export function createSignalLiveEngine() {
  // Active persistent VST3 FX monitoring sessions keyed by trackId
  const monitorSessions = new Map();
  // Active MIDI routes & persistent VSTi workers keyed by trackId
  const midiRoutes = new Map();
  // Registered MIDI ports (real + optional QA)
  const midiPorts = new Map();

  let monitorMuted = false;
  let monitorGain = 1.0;
  let lowLatencyMode = false;

  const latencySamplesMs = [];
  let xruns = 0;
  let droppedBlocks = 0;

  // ==================== P2: REALTIME CONTINUOUS OUTPUT SINK + SIGNAL TRACE TELEMETRY ====================
  const outputSinks = new Set(); // fn(interleavedFloat32Buffer: Buffer, meta)
  let realtimeTimer = null;
  let realtimeRunning = false;
  let realtimeInFlight = false;
  let realtimeSampleRate = 48000;
  let realtimeBlockSize = 256;
  let blocksRendered = 0;
  let framesProcessed = 0;
  let masterPeak = 0;
  let masterRms = 0;
  let masterGainLinear = 1.0;
  let masterMuted = false;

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
    if (budgetMs > 0 && ms > budgetMs) xruns++;
  }

  function getMetrics() {
    const sorted = [...latencySamplesMs].sort((a, b) => a - b);
    return {
      blocksMeasured: sorted.length,
      blocksRendered,
      framesProcessed,
      sampleRate: realtimeSampleRate,
      blockSize: realtimeBlockSize,
      p50Ms: Number(percentile(sorted, 50).toFixed(3)),
      p95Ms: Number(percentile(sorted, 95).toFixed(3)),
      p99Ms: Number(percentile(sorted, 99).toFixed(3)),
      xruns,
      droppedBlocks,
    };
  }

  // ==================== LIVE-03: PERSISTENT AUDIO MONITORING + DRY RAW CAPTURE ====================

  async function startMonitorSession({
    trackId,
    pluginPath,
    classIndex = 0,
    sampleRate = 48000,
    blockSize = 256,
    params = {},
    dryRecord = true,
    dryOutDir,
  }) {
    await stopMonitorSession(trackId);
    const stream = pluginPath
      ? await openPluginStream({ pluginPath, classIndex, sampleRate, block: blockSize, params, timeoutMs: 2500 })
      : null;

    const session = {
      trackId,
      pluginPath: pluginPath || null,
      classIndex,
      sampleRate,
      blockSize,
      params: { ...params },
      pendingParams: null,
      stream,
      faulted: false,
      faultReason: null,
      bypassed: false,
      dryRecord: Boolean(dryRecord),
      dryOutDir: dryOutDir || fs.mkdtempSync(path.join(os.tmpdir(), `jmc-dry-t${trackId}-`)),
      dryL: [],
      dryR: [],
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
    };
  }

  function updateMonitorParams(trackId, { params, bypassed } = {}) {
    const s = monitorSessions.get(String(trackId));
    if (!s) throw new Error(`No hay sesión de monitoreo activa en pista ${trackId}.`);
    if (params && typeof params === 'object') {
      s.params = { ...s.params, ...params };
      s.pendingParams = { ...(s.pendingParams || {}), ...params };
    }
    if (typeof bypassed === 'boolean') s.bypassed = bypassed;
    return { ok: true, trackId, params: s.params, bypassed: s.bypassed };
  }

  /**
   * Process one consecutive stereo Float32 block:
   *  1. Splits dry input BEFORE inserts and appends to RAW recording buffer if dryRecord=true.
   *  2. Streams block through persistent VST3 worker (keeping continuous plugin state).
   *  3. On worker fault/crash: isolates fault, increments xruns, preserves dry RAW take untouched!
   */
  async function processMonitorBlock(trackId, inL, inR) {
    const s = monitorSessions.get(String(trackId));
    if (!s) throw new Error(`Sesión de monitoreo no iniciada para pista ${trackId}.`);
    const t0 = performance.now();
    const n = Math.min(inL.length, inR.length);

    // Measure input peak & capture DRY RAW BEFORE inserts
    let inPk = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.max(Math.abs(inL[i]), Math.abs(inR[i]));
      if (a > inPk) inPk = a;
    }
    s.inputPeak = inPk;

    if (s.dryRecord) {
      s.dryL.push(new Float32Array(inL.subarray(0, n)));
      s.dryR.push(new Float32Array(inR.subarray(0, n)));
    }

    let outL = new Float32Array(inL.subarray(0, n));
    let outR = new Float32Array(inR.subarray(0, n));

    if (s.stream && !s.bypassed && !s.faulted && !(lowLatencyMode && s.latencySamples > 256)) {
      const paramsToSend = s.pendingParams;
      s.pendingParams = null;
      try {
        const res = await s.stream.process(outL, outR, { params: paramsToSend || undefined });
        outL = res.L;
        outR = res.R;
      } catch (e) {
        s.faulted = true;
        s.faultReason = e instanceof Error ? e.message : 'plugin_worker_fault';
        xruns++;
        droppedBlocks++;
        // Protected safe silence on monitor output (explicitly flagged faulted; NEVER silent dry bypass)
        outL = new Float32Array(n);
        outR = new Float32Array(n);
      }
    }

    // Apply monitor mute / gain safely
    const effGain = monitorMuted ? 0 : monitorGain;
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
    if (s.dryRecord && s.dryL.length > 0) {
      const wavPath = path.join(s.dryOutDir, `track-${key}-dry-raw.wav`);
      dryWav = writeFloat32StereoWav(wavPath, s.dryL, s.dryR, s.sampleRate);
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

  async function configureMidiRoute({
    trackId,
    deviceId = 'all',
    channel = 0, // 0 = Omni, 1..16
    vstiPluginPath = null,
    vstiClassIndex = 0,
    sampleRate = 48000,
    blockSize = 256,
    armed = true,
    monitorMode = 'auto',
  }) {
    const key = String(trackId);
    const prev = midiRoutes.get(key);
    let stream = prev?.stream ?? null;

    const needsNewStream =
      vstiPluginPath &&
      (!stream || prev?.vstiPluginPath !== vstiPluginPath || prev?.vstiClassIndex !== vstiClassIndex);

    if (needsNewStream) {
      if (stream) {
        try { await stream.close(); } catch { /* ignore */ }
      }
      stream = await openPluginStream({
        pluginPath: vstiPluginPath,
        classIndex: vstiClassIndex,
        sampleRate,
        block: blockSize,
        timeoutMs: 2500,
      });
    }

    const route = {
      trackId,
      deviceId: String(deviceId || 'all'),
      channel: Number(channel) || 0,
      vstiPluginPath: vstiPluginPath !== undefined ? vstiPluginPath : (prev?.vstiPluginPath ?? null),
      vstiPluginName: prev?.vstiPluginName ?? (vstiPluginPath ? path.basename(vstiPluginPath) : null),
      vstiClassIndex,
      sampleRate,
      blockSize,
      armed: Boolean(armed),
      monitorMode,
      gain: prev?.gain ?? 1.0,
      pan: prev?.pan ?? 0.0,
      muted: prev?.muted ?? false,
      solo: prev?.solo ?? false,
      eventsDelivered: prev?.eventsDelivered ?? 0,
      lastPeak: prev?.lastPeak ?? 0,
      lastRms: prev?.lastRms ?? 0,
      stream,
      pendingEvents: prev?.pendingEvents ?? [],
      activeNotes: prev?.activeNotes ?? new Map(), // `${deviceId}:${ch}:${pitch}` -> { pitch, startSec, velocity, channel, deviceId }
      sustainDown: false,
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
      hasVstiStream: Boolean(route.stream),
      armed: route.armed,
      monitorMode: route.monitorMode,
    };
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
    if (!route.armed && route.monitorMode === 'off') return false;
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
      route.pendingEvents.push({ type: 'noteOff', pitch: active.pitch, velocity: 0, sampleOffset: 0 });
      released++;
    }
    route.playbackActivePitches.clear();
    if (route.sustainDown) {
      route.pendingEvents.push({ type: 'cc', kind: 2, pitch: 64, velocity: 0, sampleOffset: 0 });
      route.sustainDown = false;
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
        route.pendingEvents.push({ type: 'noteOn', pitch, velocity: velNorm, sampleOffset });
      } else if (ev.type === 'noteOff' || (ev.type === 'noteOn' && Number(ev.velocity) === 0)) {
        const pitch = Math.max(0, Math.min(127, Math.round(Number(ev.pitch))));
        const noteKey = `${deviceId}:${ch}:${pitch}`;
        const active = route.activeNotes.get(noteKey);
        if (active) {
          route.activeNotes.delete(noteKey);
          if (route.recording) finalizeRecordedNote(route, active, timeSec);
        }
        route.pendingEvents.push({ type: 'noteOff', pitch, velocity: 0, sampleOffset });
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
   * draining queued MIDI events with exact sampleOffset and optional live parameter changes.
   */
  async function renderMidiRouteBlock(trackId, frames = 256, { params } = {}) {
    const route = midiRoutes.get(String(trackId));
    if (!route?.stream) throw new Error(`No hay VSTi realtime activo en pista ${trackId}.`);
    const rawEvents = route.pendingEvents.splice(0, route.pendingEvents.length);
    const events = rawEvents.map((e) => ({
      offset: e.sampleOffset ?? 0,
      kind: e.kind ?? (e.type === 'noteOn' ? 1 : 0),
      on: e.type === 'noteOn',
      pitch: e.pitch,
      velocity: e.velocity ?? 0.8,
    }));
    const silent = new Float32Array(frames);
    const t0 = performance.now();
    const res = await route.stream.process(silent, silent, { events, params: params || undefined });
    const elapsedMs = performance.now() - t0;
    recordBlockLatency(elapsedMs, (frames / route.sampleRate) * 1000);
    let peak = 0;
    for (let i = 0; i < res.L.length; i++) {
      const a = Math.max(Math.abs(res.L[i]), Math.abs(res.R[i]));
      if (a > peak) peak = a;
    }
    return { left: res.L, right: res.R, peak, eventsDispatched: events.length, elapsedMs };
  }

  /**
   * Advance a track's editable MIDI clip sequencer by one audio block and render directly through its persistent VSTi (MIDI-05/MIDI-06).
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
          route.pendingEvents.push({ type: 'noteOff', pitch: active.pitch, velocity: 0, sampleOffset: off });
          route.playbackActivePitches.delete(pk);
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
          const ch = Number(n.channel ?? 0);
          const pitch = Math.max(0, Math.min(127, Math.round(n.pitch)));
          const endSec = n.startSec + Math.max(0.015, n.durationSec);
          route.pendingEvents.push({ type: 'noteOn', pitch, velocity: velNorm, sampleOffset: off });
          if (endSec < t1) {
            const offEnd = Math.min(frames - 1, Math.max(off + 1, Math.round((endSec - t0) * sr)));
            route.pendingEvents.push({ type: 'noteOff', pitch, velocity: 0, sampleOffset: offEnd });
          } else {
            route.playbackActivePitches.set(`${ch}:${pitch}`, { pitch, channel: ch, endSec });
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

  function updateTrackMix(trackId, { gain, pan, muted, solo, monitorMode, armed } = {}) {
    const route = midiRoutes.get(String(trackId));
    if (!route) return { ok: false, message: `Ruta MIDI ${trackId} no encontrada.` };
    if (Number.isFinite(Number(gain))) route.gain = Math.max(0, Math.min(4, Number(gain)));
    if (Number.isFinite(Number(pan))) route.pan = Math.max(-1, Math.min(1, Number(pan)));
    if (typeof muted === 'boolean') route.muted = muted;
    if (typeof solo === 'boolean') route.solo = solo;
    if (typeof monitorMode === 'string') route.monitorMode = monitorMode;
    if (typeof armed === 'boolean') route.armed = armed;
    return { ok: true, trackId, gain: route.gain, pan: route.pan, muted: route.muted, solo: route.solo, monitorMode: route.monitorMode };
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

  /**
   * Render ONE stereo Float32 master block across ALL active realtime VSTi routes (even when transport is STOPPED!),
   * optional built-in diagnostic synth, and optional safe -18 dBFS test tone.
   * Applies Master gain ONCE and dispatches interleaved Float32 PCM to all registered output sinks.
   */
  async function renderRealtimeMasterBlock(frames = realtimeBlockSize) {
    const mixL = new Float32Array(frames);
    const mixR = new Float32Array(frames);
    const sr = realtimeSampleRate || 48000;
    const anySolo = [...midiRoutes.values()].some((r) => r.solo);

    for (const route of midiRoutes.values()) {
      const monitoring = route.monitorMode === 'on' || (route.monitorMode === 'auto' && route.armed);
      const shouldRun = Boolean(route.stream) && (monitoring || route.playbackPlaying || route.activeNotes.size > 0 || route.pendingEvents.length > 0);
      if (!shouldRun) {
        route.lastPeak *= 0.85;
        route.lastRms *= 0.85;
        continue;
      }

      try {
        const block = route.playbackPlaying
          ? await advanceMidiPlaybackBlock(route.trackId, frames)
          : await renderMidiRouteBlock(route.trackId, frames);

        const audible = anySolo ? route.solo : (!route.muted || route.monitorMode === 'on');
        const chGain = audible ? route.gain : 0;
        const panAngle = ((route.pan + 1) * Math.PI) / 4;
        const gL = chGain * Math.cos(panAngle);
        const gR = chGain * Math.sin(panAngle);

        let pk = 0;
        let sumSq = 0;
        for (let i = 0; i < frames; i++) {
          const sl = Number.isFinite(block.left[i]) ? block.left[i] * gL : 0;
          const srVal = Number.isFinite(block.right[i]) ? block.right[i] * gR : 0;
          mixL[i] += sl;
          mixR[i] += srVal;
          const a = Math.max(Math.abs(sl), Math.abs(srVal));
          if (a > pk) pk = a;
          sumSq += 0.5 * (sl * sl + srVal * srVal);
        }
        route.lastPeak = pk;
        route.lastRms = Math.sqrt(sumSq / frames);
      } catch (e) {
        lastEngineError = e instanceof Error ? e.message : String(e);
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

    // Apply Master gain ONCE (REV-02 fix) + NaN/clip protection + interleave Float32 stereo PCM
    const effMaster = masterMuted || monitorMuted ? 0 : masterGainLinear * monitorGain;
    const pcmBuf = Buffer.allocUnsafe(frames * 8);
    let mPk = 0;
    let mSq = 0;
    for (let i = 0; i < frames; i++) {
      let l = mixL[i] * effMaster;
      let r = mixR[i] * effMaster;
      if (!Number.isFinite(l)) l = 0;
      if (!Number.isFinite(r)) r = 0;
      if (l > 0.995) l = 0.995;
      else if (l < -0.995) l = -0.995;
      if (r > 0.995) r = 0.995;
      else if (r < -0.995) r = -0.995;
      pcmBuf.writeFloatLE(l, i * 8);
      pcmBuf.writeFloatLE(r, i * 8 + 4);
      const a = Math.max(Math.abs(l), Math.abs(r));
      if (a > mPk) mPk = a;
      mSq += 0.5 * (l * l + r * r);
    }

    masterPeak = mPk;
    masterRms = Math.sqrt(mSq / frames);
    blocksRendered++;
    framesProcessed += frames;

    for (const sink of outputSinks) {
      try {
        sink(pcmBuf, { frames, sampleRate: sr, masterPeak, masterRms });
      } catch { /* isolate sink error */ }
    }
    return { pcmBuf, left: mixL, right: mixR, frames, sampleRate: sr, masterPeak, masterRms };
  }

  function startRealtimeOutput({ sampleRate = 48000, blockSize = 256 } = {}) {
    realtimeSampleRate = sampleRate;
    realtimeBlockSize = blockSize;
    if (realtimeRunning) return { ok: true, running: true, sampleRate: realtimeSampleRate, blockSize: realtimeBlockSize };
    realtimeRunning = true;
    const periodMs = Math.max(4, Math.floor((realtimeBlockSize / realtimeSampleRate) * 1000));
    realtimeTimer = setInterval(() => {
      if (realtimeInFlight || !realtimeRunning) return;
      // Only pump when at least one sink, active VSTi route, diagnostic synth, or test tone is present
      if (outputSinks.size === 0 && !testToneActive && !diagnosticSynthEnabled && midiRoutes.size === 0) return;
      realtimeInFlight = true;
      void renderRealtimeMasterBlock(realtimeBlockSize)
        .catch((e) => { lastEngineError = e instanceof Error ? e.message : String(e); })
        .finally(() => { realtimeInFlight = false; });
    }, periodMs);
    if (realtimeTimer.unref) realtimeTimer.unref();
    return { ok: true, running: true, sampleRate: realtimeSampleRate, blockSize: realtimeBlockSize };
  }

  function stopRealtimeOutput() {
    realtimeRunning = false;
    if (realtimeTimer) {
      clearInterval(realtimeTimer);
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

  function getSignalTrace() {
    const routes = [...midiRoutes.values()].map((r) => {
      let diagnosis = 'Esperando notas MIDI';
      if (!r.stream && !diagnosticSynthEnabled) diagnosis = 'Sin instrumento VSTi cargado';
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
        hasVstiStream: Boolean(r.stream),
        vstiPluginName: r.vstiPluginName,
        activeNoteCount: r.activeNotes.size + r.playbackActivePitches.size,
        eventsDelivered: r.eventsDelivered,
        lastPeak: Number(r.lastPeak.toFixed(4)),
        lastRms: Number(r.lastRms.toFixed(4)),
        muted: r.muted,
        solo: r.solo,
        gain: r.gain,
        diagnosis,
      };
    });

    return {
      ok: true,
      engineRunning: realtimeRunning,
      outputSinksConnected: outputSinks.size,
      sampleRate: realtimeSampleRate,
      blockSize: realtimeBlockSize,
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
    };
  }

  function panic(trackId = null) {
    let cleared = 0;
    diagVoices.clear();
    testToneActive = false;
    for (const route of midiRoutes.values()) {
      if (trackId != null && String(route.trackId) !== String(trackId)) continue;
      for (const active of route.activeNotes.values()) {
        route.pendingEvents.push({ type: 'noteOff', pitch: active.pitch, velocity: 0, sampleOffset: 0 });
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
    diagVoices.clear();
    for (const key of [...monitorSessions.keys()]) await stopMonitorSession(key);
    for (const route of midiRoutes.values()) {
      if (route.stream) {
        try { await route.stream.close(); } catch { /* ignore */ }
      }
    }
    midiRoutes.clear();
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
    updateTrackMix,
    setMasterMix,
    setDiagnosticControls,
    renderRealtimeMasterBlock,
    startRealtimeOutput,
    stopRealtimeOutput,
    addOutputSink,
    getSignalTrace,
    setMidiClipPlayback,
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
        metrics: getMetrics(),
        monitorSessions: [...monitorSessions.values()].map((s) => ({
          trackId: s.trackId,
          pluginPath: s.pluginPath,
          sampleRate: s.sampleRate,
          blockSize: s.blockSize,
          latencySamples: s.latencySamples,
          bypassed: s.bypassed,
          faulted: s.faulted,
          faultReason: s.faultReason,
          dryRecord: s.dryRecord,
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
          armed: r.armed,
          monitorMode: r.monitorMode,
          hasVstiStream: Boolean(r.stream),
          activeNoteCount: r.activeNotes.size,
          recording: r.recording,
        })),
      };
    },
    active() {
      return monitorSessions.size > 0 || [...midiRoutes.values()].some((r) => r.recording);
    },
    shutdown,
  };
}
