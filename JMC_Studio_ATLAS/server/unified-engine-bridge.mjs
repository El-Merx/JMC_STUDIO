/**
 * JMC Studio ATLAS — Unified C++ Audio Engine Control-Plane Bridge (Fase 3).
 *
 * Strictly CONTROL PLANE ONLY (JSON stdin/stdout + 30 Hz telemetry):
 *  - ZERO PCM audio samples ever pass through Node.js (no JMCP/JMCI TCP bridge).
 *  - Controls `jmc-audio-engine[.exe]` directly for device open/close, tracks, VST3
 *    single-instance plugins & editors, transport, multitrack DRY recording, loopback
 *    calibration, and `render_offline_wav` bounce for FFmpeg video muxing.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const UNIFIED_ENGINE_BIN = path.resolve(
  HERE,
  '..',
  'native',
  'bin',
  process.platform === 'win32' ? 'jmc-audio-engine.exe' : 'jmc-audio-engine'
);

export function createUnifiedEngineBridge({ binaryPath = UNIFIED_ENGINE_BIN, externalMidi = false } = {}) {
  let proc = null;
  let rl = null;
  let reqSeq = 0;
  let running = false;
  let latestTelemetry = null;
  let startPromise = null;
  const pending = new Map();
  const telemetryListeners = new Set();

  function rejectAllPending(reason) {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  }

  async function start({ timeoutMs = 5000 } = {}) {
    if (proc && proc.exitCode === null && running) {
      return { ok: true, alreadyRunning: true, pid: proc.pid };
    }
    if (startPromise) return startPromise;
    if (!fs.existsSync(binaryPath)) {
      throw new Error(`Binario motor unificado no encontrado: ${binaryPath}`);
    }

    latestTelemetry = null;
    startPromise = new Promise((resolve, reject) => {
      const child = spawn(binaryPath, externalMidi ? ['--external-midi'] : [], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      proc = child;
      let readySettled = false;

      const readyTimer = setTimeout(() => {
        if (!readySettled) {
          readySettled = true;
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          reject(new Error('Timeout esperando ready de jmc-audio-engine.'));
        }
      }, timeoutMs);
      readyTimer.unref?.();

      rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        if (proc !== child || !line || !line.trim()) return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.type === 'ready' && !readySettled) {
          readySettled = true;
          running = true;
          clearTimeout(readyTimer);
          resolve({ ok: true, pid: child.pid, protocol: msg.protocol, midiInputOwner: msg.midiInputOwner });
          return;
        }
        if (msg.type === 'telemetry' || msg.type === 'status') {
          latestTelemetry = msg;
          for (const fn of telemetryListeners) {
            try { fn(msg); } catch { /* isolate listener */ }
          }
          if (msg.type === 'status' && pending.has('__status__')) {
            const entry = pending.get('__status__');
            pending.delete('__status__');
            clearTimeout(entry.timer);
            entry.resolve(msg);
          }
          return;
        }
        if (msg.type === 'ack' && msg.reqId && pending.has(msg.reqId)) {
          const entry = pending.get(msg.reqId);
          pending.delete(msg.reqId);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      });

      child.on('error', (err) => {
        if (proc !== child) return;
        running = false;
        latestTelemetry = null;
        if (!readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          reject(err);
        }
        rejectAllPending(`Error de proceso jmc-audio-engine: ${err.message}`);
      });

      child.on('exit', (code, signal) => {
        if (proc !== child) return;
        running = false;
        latestTelemetry = null;
        proc = null;
        if (!readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          reject(new Error(`jmc-audio-engine termino prematuramente (code=${code}, signal=${signal})`));
        }
        rejectAllPending(`jmc-audio-engine cerrado (code=${code}, signal=${signal})`);
      });
    });
    try { return await startPromise; }
    finally { startPromise = null; }
  }

  function sendCommand(payload, { timeoutMs = 8000 } = {}) {
    if (!proc || proc.exitCode !== null || !proc.stdin?.writable) {
      return Promise.reject(new Error('jmc-audio-engine no esta activo.'));
    }
    const isStatus = payload?.cmd === 'status';
    const reqId = isStatus ? '__status__' : `r${++reqSeq}`;
    const msg = isStatus ? { cmd: 'status' } : { ...payload, reqId };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error(`Timeout en comando '${payload?.cmd}' (${timeoutMs} ms).`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(reqId, { resolve, reject, timer });
      try {
        proc.stdin.write(JSON.stringify(msg) + '\n');
      } catch (err) {
        clearTimeout(timer);
        pending.delete(reqId);
        reject(err);
      }
    });
  }

  async function stop() {
    if (startPromise) await startPromise.catch(() => {});
    if (!proc || proc.exitCode !== null) {
      running = false;
      proc = null;
      return { ok: true };
    }
    const child = proc;
    try {
      await Promise.race([
        sendCommand({ cmd: 'quit' }, { timeoutMs: 1200 }),
        new Promise((r) => setTimeout(r, 1200)),
      ]);
    } catch { /* ignore */ }
    if (child.exitCode === null) {
      try { child.kill(); } catch { /* ignore */ }
    }
    try { rl?.close(); } catch { /* ignore */ }
    rl = null;
    proc = null;
    running = false;
    latestTelemetry = null;
    rejectAllPending('jmc-audio-engine detenido');
    return { ok: true };
  }

  function onTelemetry(fn) {
    telemetryListeners.add(fn);
    return () => telemetryListeners.delete(fn);
  }

  return {
    binaryPath,
    isAvailable: () => fs.existsSync(binaryPath),
    isRunning: () => Boolean(running && proc && proc.exitCode === null),
    getPid: () => (proc && proc.exitCode === null ? proc.pid : 0),
    start,
    stop,
    sendCommand,
    onTelemetry,
    getLatestTelemetry: () => latestTelemetry,
    listDevices: () => sendCommand({ cmd: 'list_devices' }),
    openDevice: (opts) => sendCommand({ cmd: 'open_device', ...opts }),
    closeDevice: () => sendCommand({ cmd: 'close_device' }),
    configureTrack: (cfg) => sendCommand({ cmd: 'configure_track', ...cfg }),
    configureTrackDspRack: (trackId, inserts) => sendCommand({ cmd: 'configure_track_dsp_rack', trackId, inserts }, { timeoutMs: 10000 }),
    removeTrack: (trackId) => sendCommand({ cmd: 'remove_track', trackId }),
    configureBusVstRack: (busId, inserts) => sendCommand({ cmd: 'configure_bus_vst_rack', busId, inserts }, { timeoutMs: 20000 }),
    configureBus: (cfg) => sendCommand({ cmd: 'configure_bus', ...cfg }),
    removeBus: (busId) => sendCommand({ cmd: 'remove_bus', busId }),
    loadBusPlugin: (opts) => sendCommand({ cmd: 'load_bus_plugin', ...opts }),
    unloadBusPlugin: (opts) => sendCommand({ cmd: 'unload_bus_plugin', ...opts }),
    loadPlugin: (opts) => sendCommand({ cmd: 'load_plugin', ...opts }),
    unloadPlugin: (opts) => sendCommand({ cmd: 'unload_plugin', ...opts }),
    setInsertBypass: (opts) => sendCommand({ cmd: 'set_insert_bypass', ...opts }),
    openRackEditor: (opts) => sendCommand({ cmd: 'open_rack_editor', ...opts }),
    closeRackEditor: (opts) => sendCommand({ cmd: 'close_rack_editor', ...opts }),
    captureRackState: (opts) => sendCommand({ cmd: 'capture_rack_state', ...opts }),
    openEditor: (opts) => sendCommand({ cmd: 'open_editor', ...opts }),
    closeEditor: (opts) => sendCommand({ cmd: 'close_editor', ...opts }),
    setParam: (opts) => sendCommand({ cmd: 'set_param', ...opts }),
    capturePluginState: (opts) => sendCommand({ cmd: 'capture_plugin_state', ...opts }),
    applyPluginState: (opts) => sendCommand({ cmd: 'apply_plugin_state', ...opts }),
    sendMidi: (opts) => sendCommand({ cmd: 'send_midi', ...opts }),
    loadAudioClip: (opts) => sendCommand({ cmd: 'load_audio_clip', ...opts }, { timeoutMs: 20000 }),
    clearAudioClips: (trackId) => sendCommand({ cmd: 'clear_audio_clips', trackId }),
    setClipImpulse: (opts) => sendCommand({ cmd: 'set_clip_impulse', ...opts }),
    setClipMidi: (opts) => sendCommand({ cmd: 'set_clip_midi', ...opts }),
    setSyntheticSignal: (opts) => sendCommand({ cmd: 'set_synthetic_signal', ...opts }),
    transportPlay: () => sendCommand({ cmd: 'transport_play' }),
    transportStop: () => sendCommand({ cmd: 'transport_stop' }),
    transportSeek: (samplePos) => sendCommand({ cmd: 'transport_seek', samplePos }),
    setLoop: (enabled, startSample, endSample) => sendCommand({ cmd: 'set_loop', enabled, startSample, endSample }),
    setTempo: (tempo, sigNum = 4, sigDen = 4) => sendCommand({ cmd: 'set_tempo', tempo, sigNum, sigDen }),
    setMetronome: (enabled, gain = 0.35) => sendCommand({ cmd: 'set_metronome', enabled, gain }),
    setDiagnosticTestTone: (enabled) => sendCommand({ cmd: 'set_diagnostic_test_tone', enabled }),
    setMaster: (gain, muted = false) => sendCommand({ cmd: 'set_master', gain, muted }),
    setLatencyComp: (samples) => sendCommand({ cmd: 'set_latency_comp', samples }),
    startRecordingAt: (targetSamplePos, outDir, opts = {}) =>
      sendCommand({
        cmd: 'start_recording_at',
        targetSamplePos,
        outDir,
        ...(opts.vstiTrackId !== undefined ? { vstiTrackId: opts.vstiTrackId } : {}),
        ...(opts.excludePlaybackTrackId !== undefined ? { excludePlaybackTrackId: opts.excludePlaybackTrackId } : {}),
        ...(Number.isFinite(Number(opts?.targetDeviceSamplePos)) ? { targetDeviceSamplePos: Number(opts.targetDeviceSamplePos) } : {}),
        ...(typeof opts?.preserveRaw === 'boolean' ? { preserveRaw: opts.preserveRaw } : {}),
      }),
    stopRecording: () => sendCommand({ cmd: 'stop_recording' }),
    loopbackPulse: (inputCh = 0) => sendCommand({ cmd: 'loopback_pulse', inputCh }),
    renderOfflineWav: ({ outPath, startSec = 0, endSec = 1, pcm24 = false }) =>
      sendCommand({ cmd: 'render_offline_wav', outPath, startSec, endSec, pcm24 }, { timeoutMs: 60000 }),
    getStatus: () => sendCommand({ cmd: 'status' }),
  };
}
