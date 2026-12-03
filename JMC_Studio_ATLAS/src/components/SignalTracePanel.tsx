/**
 * JMC SIGNAL TRACE — Live Signal-Chain Diagnostics, Safe Test Tone, Built-in Diagnostic Synth & Report Export (Section 09 & 30.4).
 */
import { useEffect, useState } from 'react';
import { Activity, Download, Radio, Volume2, Zap } from 'lucide-react';
import { midiLiveService, type LiveServiceSnapshot } from '../audio/midiLiveService';
import type { UnifiedEngineTelemetry } from '../audio/unifiedEngineClient';

interface TraceRoute {
  trackId: number | string;
  vstiInstanceId?: string | null;
  stateHydrated?: boolean;
  stateAccepted?: boolean;
  stateError?: string | null;
  deviceId: string;
  channel: number;
  outputChannel?: number;
  monitorMode: string;
  armed: boolean;
  playbackPlaying?: boolean;
  clipNoteCount?: number;
  hasVstiStream: boolean;
  vstiPluginName: string | null;
  activeNoteCount: number;
  eventsDelivered: number;
  eventsSentToVsti?: number;
  preFaderPeak?: number;
  postFaderPeak?: number;
  lastPeak: number;
  lastRms: number;
  muted: boolean;
  solo: boolean;
  gain: number;
  diagnosis: string;
}

interface TraceAudioMonitorRoute {
  trackId: number | string;
  pluginName: string | null;
  insertCount?: number;
  monitorMode: string;
  armed: boolean;
  muted?: boolean;
  bypassed: boolean;
  faulted: boolean;
  faultReason: string | null;
  inputPeak: number;
  outputPeak: number;
  blocksProcessed: number;
}

interface SignalTraceData {
  engineRunning: boolean;
  nativeOutputActive?: boolean;
  clockSource?: 'hrtime' | 'native-hardware';
  hardwareClockTicks?: number;
  lateRouteBlocks?: number;
  outputSinksConnected: number;
  sampleRate: number;
  blockSize: number;
  midiPortsConnected: number;
  midiEventsReceived: number;
  midiEventsFiltered: number;
  midiEventsDelivered: number;
  blocksRendered: number;
  framesProcessed: number;
  masterPeak: number;
  masterRms: number;
  masterGain: number;
  masterMuted: boolean;
  testToneActive: boolean;
  diagnosticSynthEnabled: boolean;
  lastEngineError: string;
  metrics: {
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    xruns: number;
    droppedBlocks: number;
    clockSource?: string;
    lateRouteBlocks?: number;
  };
  routes: TraceRoute[];
  audioMonitorRoutes?: TraceAudioMonitorRoute[];
}

const H = { 'x-jmc-studio': '1' };

function dbLabel(lin: number): string {
  if (lin <= 0.00001) return '-∞ dBFS';
  return `${(20 * Math.log10(lin)).toFixed(1)} dBFS`;
}

export function SignalTracePanel() {
  const [trace, setTrace] = useState<SignalTraceData | null>(null);
  const [unifiedRunning, setUnifiedRunning] = useState(false);
  const [unifiedTel, setUnifiedTel] = useState<UnifiedEngineTelemetry | null>(null);
  const [liveSnap, setLiveSnap] = useState<LiveServiceSnapshot>(midiLiveService.getSnapshot());
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const unsub = midiLiveService.subscribe(setLiveSnap);
    const pollController = new AbortController();
    let inFlight = false;
    const poll = async () => {
      if (inFlight || pollController.signal.aborted) return;
      inFlight = true;
      const options = { headers: H, signal: pollController.signal };
      try {
        const [rLive, rUni] = await Promise.all([
          fetch('/api/live/trace', options),
          fetch('/api/audio/unified/telemetry', options),
        ]);
        if (rLive.ok) {
          const value = await rLive.json();
          if (!pollController.signal.aborted) setTrace(value);
        }
        if (rUni.ok) {
          const u = await rUni.json();
          if (pollController.signal.aborted) return;
          setUnifiedRunning(Boolean(u?.running));
          setUnifiedTel((u?.telemetry ?? null) as UnifiedEngineTelemetry | null);
        }
      } catch { /* Server may be starting or the panel may have closed. */ }
      finally { inFlight = false; }
    };
    void poll();
    const id = setInterval(() => void poll(), 400);
    return () => {
      pollController.abort();
      clearInterval(id);
      unsub();
    };
  }, []);

  async function toggleTestTone() {
    await midiLiveService.ensureAudioOutput();
    const next = !trace?.testToneActive;
    const res = await fetch('/api/live/diagnostic', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ testTone: next }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.ok === false) throw new Error(data?.error || data?.message || 'No se pudo cambiar el tono de prueba.');
    setNotice(next ? 'Tono de referencia seguro (-18 dBFS · 440 Hz) activo.' : 'Tono de referencia detenido.');
  }

  async function toggleDiagnosticSynth() {
    await midiLiveService.ensureAudioOutput();
    const next = !trace?.diagnosticSynthEnabled;
    await fetch('/api/live/diagnostic', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ diagnosticSynth: next }),
    });
    setNotice(
      next
        ? 'Sintetizador de diagnóstico integrado activo. Nota: su funcionamiento NO demuestra por sí solo que un VST3 externo esté operativo.'
        : 'Sintetizador de diagnóstico desactivado.'
    );
  }

  async function sendTestMidiNote() {
    await midiLiveService.ensureAudioOutput();
    midiLiveService.sendMidiEvent({ deviceId: 'signal-trace', type: 'noteOn', pitch: 60, velocity: 100, channel: 0 });
    setTimeout(() => {
      midiLiveService.sendMidiEvent({ deviceId: 'signal-trace', type: 'noteOff', pitch: 60, velocity: 0, channel: 0 });
    }, 320);
    setNotice('Nota de prueba C4 (vel=100, 320 ms) enviada a la cadena MIDI LIVE.');
  }

  function exportAnonymizedReport() {
    const report = {
      exportedAt: new Date().toISOString(),
      product: 'JMC Studio ATLAS 4.0 · UNIFIED AUDIO ENGINE',
      unifiedEngine: {
        running: unifiedRunning,
        telemetry: unifiedTel,
      },
      realtimeBridge: {
        nativeDuplexActive: liveSnap.nativeDuplexActive,
        wsConnected: liveSnap.wsConnected,
        audioOutputActive: liveSnap.audioOutputActive,
        webMidiActive: liveSnap.webMidiActive,
        pcmBlocksReceived: liveSnap.pcmBlocksReceived,
        workletUnderruns: liveSnap.workletUnderruns,
      },
      signalTrace: trace,
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `JMC_ATLAS_SignalTrace_${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    setNotice('Reporte de diagnóstico anonimizado exportado.');
  }

  const nativeOut = Boolean((unifiedRunning && unifiedTel?.isPhysical) || trace?.nativeOutputActive);
  const stages = [
    {
      label: '1. MIDI Entrada',
      ok: liveSnap.webMidiActive || (trace?.midiEventsReceived ?? 0) > 0,
      detail: `${trace?.midiPortsConnected ?? 0} puertos · ${trace?.midiEventsReceived ?? 0} ev`,
    },
    {
      label: '2. Router MIDI',
      ok: (trace?.routes.length ?? 0) > 0,
      detail: `${trace?.midiEventsDelivered ?? 0} entregados / ${trace?.midiEventsFiltered ?? 0} filt.`,
    },
    {
      label: '3. Motor & Reloj',
      ok: Boolean(trace?.engineRunning),
      detail: `${trace?.clockSource === 'native-hardware' ? 'ASIO HW CLK' : 'HRTIME'} · ${trace?.sampleRate ?? 48000} Hz/${trace?.blockSize ?? 256} · p95 ${trace?.metrics?.p95Ms ?? 0} ms`,
    },
    {
      label: '4. Master Bus',
      ok: (trace?.masterPeak ?? 0) > 0.0005,
      detail: `${dbLabel(trace?.masterPeak ?? 0)} · ${trace?.blocksRendered ?? 0} blq · late:${trace?.lateRouteBlocks ?? 0}`,
    },
    {
      label: '5. Salida Audio',
      ok: nativeOut || (liveSnap.wsConnected && liveSnap.audioOutputActive),
      detail: nativeOut
        ? `ASIO/WASAPI Nativo (Master único · WebAudio muteado)`
        : liveSnap.audioOutputActive
        ? `WebAudio compatibilidad · ${liveSnap.pcmBlocksReceived} blq`
        : 'Haz clic en la ventana para activar salida',
    },
  ];

  return (
    <div className="p-3 space-y-3 text-xs text-zinc-200 bg-zinc-950 rounded-lg border border-zinc-800" data-testid="signal-trace-panel">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <Activity className="w-4 h-4 text-cyan-400" />
          <strong className="text-sm">SIGNAL TRACE · Diagnóstico de Cadena de Señal en Tiempo Real</strong>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            data-testid="signal-trace-test-tone"
            onClick={() => void toggleTestTone().catch(error => setNotice(String(error)))}
            className={`px-2.5 py-1 rounded border text-xs font-semibold flex items-center gap-1 ${
              trace?.testToneActive
                ? 'bg-amber-500 text-zinc-950 border-amber-400'
                : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-700 text-zinc-200'
            }`}
          >
            <Volume2 className="w-3.5 h-3.5" /> {trace?.testToneActive ? 'Detener Tono -18 dBFS' : 'Probar Salida (-18 dBFS)'}
          </button>
          <button
            type="button"
            data-testid="signal-trace-diag-synth"
            onClick={() => void toggleDiagnosticSynth()}
            className={`px-2.5 py-1 rounded border text-xs font-semibold flex items-center gap-1 ${
              trace?.diagnosticSynthEnabled
                ? 'bg-purple-500 text-white border-purple-400'
                : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-700 text-zinc-200'
            }`}
          >
            <Radio className="w-3.5 h-3.5" /> {trace?.diagnosticSynthEnabled ? 'Synth Diagnóstico ON' : 'Synth Diagnóstico'}
          </button>
          <button
            type="button"
            data-testid="signal-trace-test-note"
            onClick={() => void sendTestMidiNote()}
            className="px-2.5 py-1 rounded bg-emerald-600/25 hover:bg-emerald-600/40 border border-emerald-500/50 text-emerald-200 font-semibold flex items-center gap-1"
          >
            <Zap className="w-3.5 h-3.5" /> Nota C4
          </button>
          <button
            type="button"
            onClick={exportAnonymizedReport}
            className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 flex items-center gap-1"
          >
            <Download className="w-3.5 h-3.5" /> Exportar JSON
          </button>
        </div>
      </div>

      {/* ATLAS 4.1.1 Unified C++ Engine Telemetry (Honest Physical vs Synthetic + Per-Track Signal Trace) */}
      <div className="px-2.5 py-2 rounded border border-zinc-800 bg-zinc-900/90 space-y-1.5 font-mono text-[11px]">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`px-1.5 py-0.5 rounded font-bold text-[10px] ${
              unifiedRunning && unifiedTel?.isPhysical
                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                : unifiedRunning
                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                : 'bg-zinc-800 text-zinc-400 border border-zinc-700'
            }`}>
              {unifiedRunning && unifiedTel?.isPhysical
                ? `HARDWARE FÍSICO · ${(unifiedTel.effectiveBackend || 'ASIO').toUpperCase()}`
                : unifiedRunning
                ? `NO FÍSICO · ${(unifiedTel?.effectiveBackend || 'SYNTHETIC').toUpperCase()}`
                : 'MOTOR UNIFICADO C++ EN ESPERA'}
            </span>
            {unifiedRunning && unifiedTel && (
              <span className="text-zinc-300">
                {unifiedTel.driverName || unifiedTel.effectiveBackend} · {unifiedTel.sampleRate} Hz / {unifiedTel.blockSize} smp
                · {unifiedTel.playing ? 'PLAY' : 'STOP'}{unifiedTel.recording ? '+REC' : ''}
                · Master:{dbLabel(Math.max(unifiedTel.masterPeakL, unifiedTel.masterPeakR))}
                · CB:{unifiedTel.callbacksProcessed}
              </span>
            )}
          </div>
          {unifiedRunning && unifiedTel && (
            <span className="text-zinc-400">
              p99:{unifiedTel.p99BlockMs.toFixed(2)}ms · XRuns:{unifiedTel.xruns} · Overruns:{unifiedTel.overruns}
              · Pistas:{unifiedTel.tracks?.length ?? 0} · Buses:{unifiedTel.buses?.length ?? 0} · MIDI:{unifiedTel.midiPortsOpen}
            </span>
          )}
        </div>
        {unifiedRunning && unifiedTel && unifiedTel.tracks && unifiedTel.tracks.length > 0 && (
          <div className="space-y-1 pt-1 border-t border-zinc-800/80 max-h-32 overflow-y-auto">
            {unifiedTel.tracks.map((ut) => {
              const preFx = Math.max(ut.preFxPeakL ?? ut.prePeakL, ut.preFxPeakR ?? ut.prePeakR);
              const postFx = Math.max(ut.postFxPeakL ?? ut.prePeakL, ut.postFxPeakR ?? ut.prePeakR);
              const postFader = Math.max(ut.peakL, ut.peakR);
              const dropStage = ut.invalidInput
                ? 'ENTRADA FÍSICA INVÁLIDA'
                : ut.muted
                ? 'MUTEADO'
                : preFx > 0.0005 && postFx <= 0.0001 && (ut.insertCount ?? 0) > 0
                ? 'SEÑAL PERDIDA EN FX INSERT'
                : postFx > 0.0005 && postFader <= 0.0001
                ? 'FADER/SOLO EN 0'
                : unifiedTel.playing && (ut.clipCount ?? 0) > 0 && (ut.clipSamplesRead ?? 0) === 0
                ? 'CLIP FUERA DE RANGO O SIN LEER'
                : postFader > 0.0005
                ? 'SEÑAL OK → MASTER'
                : 'EN REPOSO';
              return (
                <div key={ut.trackId} className="flex items-center justify-between gap-2 text-[10px] text-zinc-300 flex-wrap">
                  <span>
                    Tr#{ut.trackId} · Mon:{ut.monitorEnabled ? 'ON' : 'OFF'} · Rec:{ut.recArmed ? 'ARM' : '-'} · Clips:{ut.clipCount ?? 0} ({ut.clipSamplesRead ?? 0} smp) · FX:{ut.insertCount ?? 0} · MIDI:{ut.midiEventsDelivered ?? 0}
                  </span>
                  <span className="text-zinc-400">
                    PreFX:{dbLabel(preFx)} → PostFX:{dbLabel(postFx)} → Out:{dbLabel(postFader)}
                  </span>
                  <span className={postFader > 0.0005 ? 'text-emerald-400' : dropStage.includes('PERDIDA') || dropStage.includes('INVÁLIDA') ? 'text-red-400' : 'text-zinc-500'}>
                    {dropStage}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 5-Stage Visual Signal Chain */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
        {stages.map((st) => (
          <div
            key={st.label}
            className={`p-2 rounded border ${
              st.ok ? 'bg-emerald-950/30 border-emerald-500/40' : 'bg-zinc-900/80 border-zinc-800'
            }`}
          >
            <div className="flex items-center justify-between gap-1 mb-0.5">
              <span className="font-semibold text-[11px]">{st.label}</span>
              <span className={`w-2 h-2 rounded-full ${st.ok ? 'bg-emerald-400' : 'bg-zinc-600'}`} />
            </div>
            <p className="text-[10px] text-zinc-400 font-mono leading-tight">{st.detail}</p>
          </div>
        ))}
      </div>

      {/* Per-Track MIDI/VSTi Route Diagnostics */}
      <div className="space-y-1">
        <div className="text-[11px] font-semibold text-zinc-400 uppercase tracking-wide">
          Rutas MIDI / VSTi Activas ({trace?.routes.length ?? 0})
        </div>
        {!trace || trace.routes.length === 0 ? (
          <p className="text-[11px] text-zinc-500">
            Sin pistas instrumentales enrutadas todavía. Crea una pista con «+ Pista VSTi» o importa un MIDI nativo.
          </p>
        ) : (
          <div className="space-y-1 max-h-36 overflow-y-auto">
            {trace.routes.map((r) => (
              <div key={String(r.trackId)} className="flex items-center justify-between gap-2 px-2 py-1.5 rounded bg-zinc-900 border border-zinc-800 font-mono text-[11px] flex-wrap">
                <span>
                  Pista #{r.trackId} · {r.vstiPluginName || 'Sin VSTi'}
                  {r.vstiInstanceId ? ` [${r.vstiInstanceId.slice(0, 10)}]` : ''}
                  {r.stateAccepted || r.stateHydrated ? ' · State✓' : r.stateError ? ` · State✗(${r.stateError})` : ''}
                  {' · '}Mon:{r.monitorMode.toUpperCase()}
                  {r.playbackPlaying ? ` · PLAY(${r.clipNoteCount ?? 0}n)` : ''}
                </span>
                <span className="text-zinc-400">
                  MIDI:{r.eventsDelivered}→VSTi:{r.eventsSentToVsti ?? 0} · Pre:{dbLabel(r.preFaderPeak ?? r.lastPeak)} / Post:{dbLabel(r.postFaderPeak ?? r.lastPeak)}
                </span>
                <span className={r.lastPeak > 0.0005 ? 'text-emerald-400' : 'text-amber-300'}>
                  {r.diagnosis}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Active Audio/Vocal VST3 FX Monitor Chains (BUG-012) */}
      {trace?.audioMonitorRoutes && trace.audioMonitorRoutes.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] font-semibold text-zinc-400 uppercase tracking-wide">
            Monitoreo Vocal / Audio con Cadena VST3 FX ({trace.audioMonitorRoutes.length})
          </div>
          <div className="space-y-1 max-h-28 overflow-y-auto">
            {trace.audioMonitorRoutes.map((s) => (
              <div key={String(s.trackId)} className="flex items-center justify-between gap-2 px-2 py-1.5 rounded bg-zinc-900 border border-zinc-800 font-mono text-[11px] flex-wrap">
                <span>
                  Pista #{s.trackId} · {s.pluginName || 'Sin FX'} ({s.insertCount ?? 1} insertos) · Mon:{s.monitorMode.toUpperCase()}
                </span>
                <span className="text-zinc-400">
                  In:{dbLabel(s.inputPeak)} → Out:{dbLabel(s.outputPeak)} · Blq:{s.blocksProcessed}
                </span>
                <span className={s.faulted ? 'text-red-400' : s.outputPeak > 0.0005 ? 'text-emerald-400' : 'text-amber-300'}>
                  {s.faulted ? `Fallo aislado: ${s.faultReason}` : s.muted ? 'Muteado' : s.outputPeak > 0.0005 ? 'OK · FX en tiempo real' : 'Esperando señal de micrófono'}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {trace?.diagnosticSynthEnabled && (
        <p className="text-[11px] text-amber-300 bg-amber-950/30 border border-amber-500/30 rounded px-2 py-1">
          Aviso de diagnóstico: el sintetizador interno comprueba la cadena MIDI → Motor → Salida de forma independiente; su sonido no valida un plugin VST3 externo.
        </p>
      )}
      {notice && <p className="text-[11px] text-cyan-300" role="status">{notice}</p>}
      {trace?.lastEngineError && <p className="text-[11px] text-red-400" role="alert">Error motor: {trace.lastEngineError}</p>}
    </div>
  );
}
