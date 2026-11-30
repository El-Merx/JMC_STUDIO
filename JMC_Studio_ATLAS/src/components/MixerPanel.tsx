import { useState, useRef, useEffect } from 'react';
import { ChannelInsertRack, resolveOrderedInserts, splitInsertsToLegacy } from './ChannelInsertRack';
import { PluginBrowserDrawer } from './PluginBrowserDrawer';
import { SIGNAL_DSP_CATALOG, createDefaultDspSlot } from '../audio/signalDspRack';
import {
  createVst3Instance,
  deleteVst3Instance,
  getVst3Catalog,
  getVst3Instance,
  openVst3NativeGui,
  updateVst3Instance,
  type HostedVstInstance,
  type VstCatalogResponse,
} from '../utils/vstHostClient';
import { RotateCcw } from 'lucide-react';
import type {
  ChannelInsertItem,
  ChannelMixSettings,
  MasterSettings,
  MetronomeSettings,
  MixBusConfig,
  ReverbRoomType,
  SignalDspProcessorType,
  TrackState,
  VstPluginSlot,
} from '../types/studio';
import {
  clamp,
  computeEffectiveAudible,
  formatFaderDb,
  formatMsOffset,
  formatPanLabel,
} from '../utils/audioMath';
import { RotaryControl } from './RotaryControl';
import { VuMeter } from './VuMeter';

const CHANNEL_WIDTH=148;

interface MixerPanelProps {
  locked?: boolean;
  tracks: TrackState[];
  armedTrackId: number;
  master: MasterSettings;
  metronome: MetronomeSettings;
  onUpdateTrackMix: (trackId: number, patch: Partial<ChannelMixSettings>) => void;
  onResetTrackMix: (trackId: number) => void;
  onSelectArm: (trackId: number) => void;
  onUpdateMaster: (patch: Partial<MasterSettings>) => void;
  onUpdateMetronome: (patch: Partial<MetronomeSettings>) => void;
  onCreateInstrumentTrack?: () => void;
  onOpenPianoRoll?: (trackId: number) => void;
}

const ROOM_OPTIONS: { value: ReverbRoomType; label: string }[] = [
  { value: 'small_room', label: 'Small Room' },
  { value: 'hall', label: 'Hall' },
  { value: 'plate', label: 'Plate' },
];

function LegacyMixerPanel({
  tracks,
  armedTrackId,
  master,
  metronome,
  locked,
  catalog,
  selectedInsertId,
  onSelectInsert,
  onFocusBrowser,
  onUpdateTrackMix,
  onResetTrackMix,
  onSelectArm,
  onUpdateMaster,
  onUpdateMetronome,
  onOpenPianoRoll,
}: MixerPanelProps & {
  catalog: VstCatalogResponse | null;
  selectedInsertId: string | null;
  onSelectInsert: (scopeKey: string, item: ChannelInsertItem) => void;
  onFocusBrowser: (scopeKey: string) => void;
}) {
  const channelScroll=useRef<HTMLDivElement>(null);const [scroll,setScroll]=useState({left:0,max:0});
  useEffect(()=>{const el=channelScroll.current;if(!el)return;const read=()=>setScroll({left:el.scrollLeft,max:Math.max(0,el.scrollWidth-el.clientWidth)});const observer=new ResizeObserver(read);observer.observe(el);for(const c of el.children)observer.observe(c);el.addEventListener('scroll',read,{passive:true});read();return()=>{observer.disconnect();el.removeEventListener('scroll',read);};},[tracks.length]);
  const scrollTo=(left:number)=>{if(channelScroll.current)channelScroll.current.scrollLeft=left;};
  const scannedVst = catalog?.plugins ?? [];
  return (
    <section
      aria-label="Consola mezcladora multipista"
      className="studio-mixer-shell w-full studio-mixer-chassis border-t-2 border-[#2A2F3A] select-none shrink-0"
    >
      <div className="beta-mixer-nav"><button type="button" aria-label="Canales anteriores" disabled={scroll.left<=0} onClick={()=>scrollTo(scroll.left-CHANNEL_WIDTH)}>‹</button><input aria-label="Desplazar canales horizontalmente" type="range" min={0} max={Math.max(1,scroll.max)} step="any" value={scroll.left} disabled={!scroll.max} onChange={e=>scrollTo(+e.target.value)}/><button type="button" aria-label="Canales siguientes" disabled={scroll.left>=scroll.max-1} onClick={()=>scrollTo(scroll.left+CHANNEL_WIDTH)}>›</button><small>Canales · Shift + rueda</small></div><div className="p2-mixer-body">
        {/* Individual Track Channel Strips (1..N active grid slots) */}
        <div ref={channelScroll} className="p2-channel-scroll flex items-stretch divide-x divide-[#20242D]" onWheel={e=>{if(e.shiftKey&&Math.abs(e.deltaY)>Math.abs(e.deltaX)){e.currentTarget.scrollLeft+=e.deltaY;}}}>
          {tracks.map((track, idx) => {
            const isAudible = computeEffectiveAudible(idx, tracks);
            const hasTake = Boolean(track.videoUrl);
            const isArmed = track.id === armedTrackId;
            const monMode = track.mix.monitorMode ?? (track.mix.inputMonitorEnabled ? 'on' : 'off');
            const cycleMonitor = () => {
              const next = monMode === 'off' ? 'auto' : monMode === 'auto' ? 'on' : 'off';
              onUpdateTrackMix(track.id, { monitorMode: next, inputMonitorEnabled: next !== 'off' });
            };

            return (
              <div
                key={track.id}
                data-testid={`mixer-strip-${idx}`} data-signal-kind={track.audioOnly?'audio':'visual'}
                className={`jmc-channel relative flex flex-col min-w-[176px] flex-1 px-2.5 pt-2 pb-2 transition-colors ${
                  isArmed
                    ? 'bg-gradient-to-b from-[#191C24] to-[#111319]'
                    : 'bg-gradient-to-b from-[#13151B] to-[#0C0E12]'
                }`}
              >

                {/* Bold per-track color stripe */}
                <div
                  aria-hidden="true"
                  className="absolute top-0 inset-x-0 h-[3px]"
                  style={{
                    backgroundColor: track.accentColor,
                    opacity: isArmed || hasTake ? 1 : 0.38,
                  }}
                />

                {/* Strip Header */}
                <div className="flex items-center justify-between gap-1 mb-1 pb-1 border-b border-[#222630]">
                  <button
                    type="button"
                    onClick={() => onSelectArm(track.id)}
                    disabled={Boolean(track.audioOnly)}
                    title={`Seleccionar pista ${idx + 1}: ${track.name}`}
                    className="flex items-center gap-1.5 min-w-0 text-left group"
                  >
                    <span
                      className="font-mono-tabular text-[10px] font-bold"
                      style={{ color: isArmed ? track.accentColor : '#71717A' }}
                    >
                      {track.isInstrumentTrack ? 'VSTi' : track.audioOnly ? 'REF' : String(idx + 1).padStart(2, '0')}
                    </span>
                    <span className="font-display text-[11px] font-bold uppercase tracking-wide text-[#F4F4F5] truncate max-w-[110px] group-hover:text-jmc-accent">
                      {track.name}
                    </span>
                  </button>
                  <div className="flex items-center gap-1 shrink-0">
                    {!track.audioOnly && (
                      <button
                        type="button"
                        onClick={() => onSelectArm(track.id)}
                        aria-pressed={isArmed}
                        aria-label={`Armar grabación ${track.name}`}
                        title="Armar pista para grabación (R)"
                        className={`px-1 h-4 text-[9px] font-bold rounded-sm border ${
                          isArmed ? 'bg-[#DC2626] text-white border-[#EF4444]' : 'bg-[#161921] text-[#9CA3AF] border-[#292E3A]'
                        }`}
                      >
                        R
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={cycleMonitor}
                      aria-pressed={monMode !== 'off'}
                      aria-label={`Monitor de entrada ${track.name}`}
                      title={`Monitoreo de entrada: ${monMode.toUpperCase()} (Off → Auto → On · independiente de Mute)`}
                      className={`px-1 h-4 text-[9px] font-bold rounded-sm border ${
                        monMode === 'on'
                          ? 'bg-[#0284C7] text-white border-[#38BDF8]'
                          : monMode === 'auto'
                          ? 'bg-[#0E4A6E] text-[#BAE6FD] border-[#0284C7]'
                          : 'bg-[#161921] text-[#71717A] border-[#292E3A]'
                      }`}
                    >
                      {monMode === 'on' ? 'MON' : monMode === 'auto' ? 'AUTO' : '🎧'}
                    </button>
                    <button
                      type="button"
                      onClick={() => onResetTrackMix(track.id)}
                      aria-label={`Restablecer mezcla de ${track.name}`}
                      title="Restablecer canal"
                      className="p-0.5 text-[#71717A] hover:text-jmc-accent rounded-sm"
                    >
                      <RotateCcw className="w-3 h-3" />
                    </button>
                  </div>
                </div>

                {/* Native MIDI / Instrument Piano Roll Launcher */}
                {(track.isInstrumentTrack || track.midiClip) && onOpenPianoRoll && (
                  <button
                    type="button"
                    data-testid={`open-piano-roll-${track.id}`}
                    onClick={() => onOpenPianoRoll(track.id)}
                    className="mb-1 w-full px-1.5 py-0.5 rounded bg-[#2B1638] hover:bg-[#3B1E4D] border border-[#C084FC]/45 text-[#F3E8FF] text-[9px] font-semibold flex items-center justify-between gap-1"
                    title="Abrir editor MIDI Piano Roll (notas, velocidad, CC y cuantización)"
                  >
                    <span>🎹 Piano Roll</span>
                    <span className="font-mono text-[#D8B4FE]">{track.midiClip?.notes.length ?? 0}n</span>
                  </button>
                )}

                {/* Direct Per-Channel Ordered Insert Rack (JMC DSP + VST3/VSTi) */}
                <ChannelInsertRack
                  scopeKey={`track:${track.id}`}
                  scopeLabel={track.name}
                  mix={track.mix}
                  scannedVst={scannedVst}
                  locked={locked}
                  selectedInsertId={selectedInsertId}
                  onSelectInsert={onSelectInsert}
                  onFocusBrowser={onFocusBrowser}
                  onChange={(patch) => onUpdateTrackMix(track.id, patch)}
                />

                {/* Latency / Sync Offset (-500 ms to +500 ms) */}
                <details className="jmc-advanced mb-2">
                  <summary>Ajuste de sincronía <span>{formatMsOffset(track.mix.syncOffsetMs)}</span></summary>
                  <div className="jmc-advanced-body">
                  <div className="flex items-center justify-between text-[10px] mb-0.5">
                    <span className="text-[#9CA3AF]">Latencia</span>
                    <button
                      type="button"
                      onClick={() => onUpdateTrackMix(track.id, { syncOffsetMs: 0 })}
                      title="Restablecer latencia a 0 ms"
                      className={`font-mono-tabular font-semibold hover:underline ${
                        track.mix.syncOffsetMs !== 0 ? 'text-jmc-accent' : 'text-[#D4D4D8]'
                      }`}
                    >
                      {formatMsOffset(track.mix.syncOffsetMs)}
                    </button>
                  </div>
                  <input
                    type="range"
                    min={-500}
                    max={500}
                    step={1}
                    value={track.mix.syncOffsetMs}
                    onChange={(e) =>
                      onUpdateTrackMix(track.id, {
                        syncOffsetMs: Number(e.target.value),
                      })
                    }
                    aria-label={`Latencia en milisegundos de ${track.name}`}
                    className="studio-slider w-full mb-1"
                  />
                  <div className="grid grid-cols-4 gap-0.5">
                    {([-10, -1, 1, 10] as const).map((delta) => (
                      <button
                        key={delta}
                        type="button"
                        onClick={() =>
                          onUpdateTrackMix(track.id, {
                            syncOffsetMs: clamp(track.mix.syncOffsetMs + delta, -500, 500),
                          })
                        }
                        aria-label={`Ajustar latencia ${delta > 0 ? `+${delta}` : delta} ms en ${track.name}`}
                        className="h-4 text-[9px] font-mono-tabular rounded-sm bg-[#161921] hover:bg-[#262B37] text-[#D4D4D8] border border-[#292E3A] transition-colors"
                      >
                        {delta > 0 ? `+${delta}` : delta}
                      </button>
                    ))}
                  </div>
                  </div>
                </details>

                <details className="reset-channel-eq"><summary>EQ / Reverb</summary><div className="jmc-knob-grid">
                  {([{key:'eqHigh',label:'Agudos',val:track.mix.eqHigh},{key:'eqMid',label:'Medios',val:track.mix.eqMid},{key:'eqLow',label:'Graves',val:track.mix.eqLow}] as const).map(band=><RotaryControl key={band.key} label={band.label} value={band.val} min={-12} max={12} step={0.5} reset={0} display={`${band.val>0?'+':''}${band.val} dB`} onChange={v=>onUpdateTrackMix(track.id,{[band.key]:v})}/>)}
                  <RotaryControl label="Reverb" value={track.mix.reverbSend} min={0} max={100} reset={15} display={`${track.mix.reverbSend}%`} onChange={v=>onUpdateTrackMix(track.id,{reverbSend:v})}/></div></details><div className="jmc-knob-grid reset-pan-grid">
                  <RotaryControl label="Paneo" value={track.mix.pan} min={-1} max={1} step={0.05} reset={0} display={formatPanLabel(track.mix.pan)} onChange={v=>onUpdateTrackMix(track.id,{pan:v})}/>
                  <div className="jmc-knob-control"><span className="jmc-knob-label">Entrada</span><button type="button" className="jmc-mode-button" aria-pressed={track.mix.stereoInput===true} title="Cambiar entre mono centrado y estéreo original" onClick={()=>onUpdateTrackMix(track.id,{stereoInput:!track.mix.stereoInput})}>{track.mix.stereoInput?'ST':'MONO'}</button><small>{track.mix.stereoInput?'Estéreo':'Centrado'}</small></div>
                </div>

                {/* M/S + Gate/Comp 2x2 Hardware Switch Matrix + Vertical Fader + VU */}
                <div className="flex items-end justify-between gap-1.5 pt-0.5 mt-auto">
                  <div className="flex flex-col gap-1">
                    <div className="grid grid-cols-2 gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          onUpdateTrackMix(track.id, { muted: !track.mix.muted })
                        }
                        aria-label={`Silenciar pista ${idx + 1} (${track.name})`}
                        aria-pressed={track.mix.muted}
                        title="Mute (silenciar pista)"
                        className={`w-9 h-8 rounded-sm text-[10px] font-bold transition-colors border ${
                          track.mix.muted
                            ? 'bg-[#EF4444] text-white border-[#F87171] shadow-[0_0_8px_rgba(239,68,68,0.5)]'
                            : 'bg-[#171A22] text-[#A1A1AA] hover:text-white border-[#2B303C]'
                        }`}
                      >
                        M
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          onUpdateTrackMix(track.id, {
                            gateEnabled: !track.mix.gateEnabled,
                          })
                        }
                        aria-label={`Noise Gate y filtro pasa-altos de ${track.name}`}
                        aria-pressed={track.mix.gateEnabled}
                        title="Noise Gate + filtro pasa-altos (configurable en Native FX)"
                        className={`w-9 h-8 rounded-sm text-[10px] font-bold transition-colors border ${
                          track.mix.gateEnabled
                            ? 'bg-[#84CC16] text-[#090A0C] border-[#A3E635] shadow-[0_0_8px_rgba(132,204,22,0.45)]'
                            : 'bg-[#171A22] text-[#A1A1AA] hover:text-white border-[#2B303C]'
                        }`}
                      >
                        G
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          onUpdateTrackMix(track.id, { solo: !track.mix.solo })
                        }
                        aria-label={`Solo pista ${idx + 1} (${track.name})`}
                        aria-pressed={track.mix.solo}
                        title="Solo (escuchar únicamente esta pista)"
                        className={`w-9 h-8 rounded-sm text-[10px] font-bold transition-colors border ${
                          track.mix.solo
                            ? 'bg-jmc-accent text-[#090A0C] border-jmc-accent-hover shadow-[0_0_8px_rgba(250,204,21,0.45)]'
                            : 'bg-[#171A22] text-[#A1A1AA] hover:text-white border-[#2B303C]'
                        }`}
                      >
                        S
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          onUpdateTrackMix(track.id, {
                            compEnabled: !track.mix.compEnabled,
                          })
                        }
                        aria-label={`Compresor de canal de ${track.name}`}
                        aria-pressed={track.mix.compEnabled}
                        title="Compresor de canal (empareja dinámica de voz o instrumento)"
                        className={`w-9 h-8 rounded-sm text-[10px] font-bold transition-colors border ${
                          track.mix.compEnabled
                            ? 'bg-[#38BDF8] text-[#090A0C] border-[#7DD3FC] shadow-[0_0_8px_rgba(56,189,248,0.45)]'
                            : 'bg-[#171A22] text-[#A1A1AA] hover:text-white border-[#2B303C]'
                        }`}
                      >
                        C
                      </button>
                    </div>
                    <span
                      className={`font-mono-tabular text-[10px] ${
                        isAudible ? 'text-[#D4D4D8]' : 'text-[#525A68]'
                      }`}
                    >
                      {formatFaderDb(track.mix.volume)}
                    </span>
                  </div>

                  <div className="flex items-center gap-1">
                    <div
                      aria-hidden="true"
                      className="hidden sm:flex flex-col justify-between h-[128px] text-[8px] font-mono-tabular text-[#525A68] leading-none py-0.5"
                    >
                      <span>+6</span>
                      <span>0</span>
                      <span>-∞</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={track.mix.volume}
                      onDoubleClick={() => onUpdateTrackMix(track.id, { volume: 80 })}
                      onChange={(e) =>
                        onUpdateTrackMix(track.id, {
                          volume: Number(e.target.value),
                        })
                      }
                      aria-label={`Volumen de ${track.name}`}
                      className="studio-fader h-[130px] w-8"
                    />
                    <VuMeter
                      mode="track"
                      trackId={track.id}
                      orientation="vertical"
                      width={10}
                      height={130}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Dedicated Master Channel Strip with 2-Tone Ska Top Rail */}
        <div
          data-testid="mixer-master-strip"
          className="relative flex flex-col w-[216px] shrink-0 px-3 pt-2 pb-1.5 bg-gradient-to-b from-[#171A22] to-[#0E1015] border-l border-[#303642]"
        >
          <div
            aria-hidden="true"
            className="jmc-divider absolute top-0 inset-x-0 h-[4px]"
          />

          <div className="flex items-center justify-between mb-1 pb-1 border-b border-[#272C37] mt-0.5">
            <span className="font-display text-xs font-bold uppercase tracking-widest text-jmc-accent">
              MASTER
            </span>
            <span className="font-mono-tabular text-[10px] text-[#8C95A6]">
              Bus Estéreo
            </span>
          </div>

          <ChannelInsertRack
            scopeKey="master"
            scopeLabel="Master"
            mix={master}
            scannedVst={scannedVst}
            locked={locked}
            selectedInsertId={selectedInsertId}
            onSelectInsert={onSelectInsert}
            onFocusBrowser={onFocusBrowser}
            onChange={(patch) =>
              onUpdateMaster({
                inserts: patch.inserts,
                dspChain: patch.dspChain,
                vstInserts: patch.vstInserts,
              })
            }
          />

          {/* Shared Reverb Room Type */}
          <div className="mb-1.5">
            <span className="block text-[10px] text-[#9CA3AF] mb-1">
              Sala de Reverb (IR)
            </span>
            <div
              role="group"
              aria-label="Tamaño de sala de reverb"
              className="grid grid-cols-3 gap-1"
            >
              {ROOM_OPTIONS.map((room) => {
                const active = master.reverbRoom === room.value;
                return (
                  <button
                    key={room.value}
                    type="button"
                    onClick={() => onUpdateMaster({ reverbRoom: room.value })}
                    aria-pressed={active}
                    className={`py-1 px-1 text-[10px] font-semibold rounded-sm border transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-jmc-accent text-[#090A0C] border-jmc-accent'
                        : 'bg-[#0C0E12] text-[#A1A1AA] hover:text-white border-[#282D38]'
                    }`}
                  >
                    {room.value === 'small_room' ? 'Small' : room.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Master Soft Compressor Toggle */}
          <div className="mb-1.5 pb-1 border-b border-[#222630]">
            <div className="flex items-center justify-between gap-2">
              <div>
                <span className="block text-[11px] font-semibold text-[#F4F4F5]">
                  Compresor Master
                </span>
                <span className="block text-[10px] text-[#8C95A6]">
                  Limitador suave
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={master.compressorEnabled}
                aria-label="Activar compresor suave en el canal Master"
                onClick={() =>
                  onUpdateMaster({ compressorEnabled: !master.compressorEnabled })
                }
                className={`relative w-9 h-5 rounded-sm transition-colors shrink-0 border ${
                  master.compressorEnabled
                    ? 'bg-[#84CC16] border-[#A3E635]'
                    : 'bg-[#232730] border-[#343A47]'
                }`}
              >
                <span
                  className={`block w-3.5 h-3.5 rounded-sm bg-[#090A0C] transition-transform ${
                    master.compressorEnabled ? 'translate-x-4.5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>
          </div>

          {/* Metronome Click Level */}
          <div className="mb-1.5">
            <div className="flex items-center justify-between text-[10px] leading-none mb-0.5">
              <span className="text-[#9CA3AF]">Volumen del Clic</span>
              <span className="font-mono-tabular text-[#F4F4F5]">
                {metronome.volume}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={metronome.volume}
              onChange={(e) =>
                onUpdateMetronome({ volume: Number(e.target.value) })
              }
              aria-label="Volumen del clic del metrónomo en mezclador"
              className="studio-slider w-full block"
            />
          </div>

          {/* Master Fader + Stereo VU Meter */}
          <div className="flex items-end justify-between gap-2 pt-0.5 mt-auto">
            <div className="flex flex-col">
              <span className="text-[10px] text-[#9CA3AF]">Ganancia</span>
              <span className="font-mono-tabular text-xs font-bold text-white">
                {formatFaderDb(master.volume)}
              </span>
              <button
                type="button"
                onClick={() => onUpdateMaster({ volume: 80 })}
                className="mt-1 text-left text-[10px] font-mono-tabular font-semibold text-jmc-accent hover:underline"
              >
                0.0 dB
              </button>
            </div>

            <div className="flex items-center gap-2">
              <input
                type="range"
                min={0}
                max={100}
                value={master.volume}
                onDoubleClick={() => onUpdateMaster({ volume: 80 })}
                onChange={(e) =>
                  onUpdateMaster({ volume: Number(e.target.value) })
                }
                aria-label="Volumen Master"
                className="studio-fader h-[130px] w-8"
              />
              <VuMeter
                mode="master"
                orientation="vertical"
                stereo
                width={22}
                height={130}
              />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

export function MixerPanel(props: MixerPanelProps) {
  const [inspect, setInspect] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(true);
  const [catalog, setCatalog] = useState<VstCatalogResponse | null>(null);
  const [targetScope, setTargetScope] = useState<string>(`track:${props.armedTrackId}`);
  const [selectedInsert, setSelectedInsert] = useState<{ scopeKey: string; id: string } | null>(null);
  const [vstLiveInfo, setVstLiveInfo] = useState<HostedVstInstance | null>(null);
  const [midiPorts, setMidiPorts] = useState<{ id: string; name: string; connected: boolean }[]>([]);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const targetTrackId = targetScope.startsWith('track:') ? Number(targetScope.slice(6)) : null;
  const channel =
    (targetTrackId != null ? props.tracks.find((t) => t.id === targetTrackId) : undefined) ??
    props.tracks.find((t) => t.id === props.armedTrackId) ??
    props.tracks[0];
  const isMasterTarget = targetScope === 'master';
  const targetLabel = isMasterTarget ? 'Master' : channel?.name || 'Pista 1';

  useEffect(() => {
    void getVst3Catalog().then(setCatalog).catch(() => {});
    void fetch('/api/live/midi/ports', { headers: { 'x-jmc-studio': '1' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.ports) setMidiPorts(d.ports);
      })
      .catch(() => {});
  }, []);

  const targetMix = isMasterTarget ? props.master : channel?.mix;
  const targetInserts = targetMix ? resolveOrderedInserts(targetMix) : [];
  const activeInsert: ChannelInsertItem | null =
    (selectedInsert && selectedInsert.scopeKey === targetScope
      ? targetInserts.find((it) => it.id === selectedInsert.id)
      : null) ?? targetInserts[0] ?? null;

  useEffect(() => {
    if (activeInsert?.kind === 'vst3') {
      void getVst3Instance(activeInsert.vst.instanceId)
        .then((r) => setVstLiveInfo(r.instance))
        .catch(() => setVstLiveInfo(null));
    } else {
      setVstLiveInfo(null);
    }
  }, [activeInsert?.id, activeInsert?.kind]);

  function commitTargetInserts(scopeKey: string, next: ChannelInsertItem[]) {
    const split = splitInsertsToLegacy(next);
    if (scopeKey === 'master') {
      props.onUpdateMaster({ inserts: split.inserts, dspChain: split.dspChain, vstInserts: split.vstInserts });
    } else if (scopeKey.startsWith('track:')) {
      const tid = Number(scopeKey.slice(6));
      props.onUpdateTrackMix(tid, split);
    }
  }

  function handleBrowserInsertDsp(type: SignalDspProcessorType) {
    setErrorMsg('');
    const prev = targetMix ? resolveOrderedInserts(targetMix) : [];
    const slot = createDefaultDspSlot(type);
    const item: ChannelInsertItem = { id: slot.id, kind: 'dsp', dsp: slot };
    commitTargetInserts(targetScope, [...prev, item]);
    setSelectedInsert({ scopeKey: targetScope, id: item.id });
    setInspect(true);
    setStatusMsg(`${SIGNAL_DSP_CATALOG[type]?.label || type} insertado en ${targetLabel}.`);
  }

  async function handleBrowserInsertVst(pluginPath: string, classIndex: number) {
    setErrorMsg('');
    try {
      const res = await createVst3Instance({ pluginPath, classIndex, trackId: targetScope });
      const i = res.instance;
      if (targetScope === 'master' && i.instrument) {
        await deleteVst3Instance(i.instanceId).catch(() => {});
        setErrorMsg('Los instrumentos VSTi solo se insertan en pistas MIDI/Instrumento, no en el bus Master.');
        return;
      }
      const slot: VstPluginSlot = {
        instanceId: i.instanceId,
        pluginUid: `${i.pluginPath}#${i.classIndex}`,
        pluginPath: i.pluginPath,
        pluginName: i.name,
        vendor: i.vendor,
        isInstrument: i.instrument,
        enabled: true,
        bypassed: i.bypassed,
        dryWet: i.dryWet,
        latencySamples: i.latencySamples,
        parameters: i.params,
        stateChunkBase64: i.stateBase64 ?? undefined,
      };
      const prev = targetMix ? resolveOrderedInserts(targetMix) : [];
      const item: ChannelInsertItem = { id: slot.instanceId, kind: 'vst3', vst: slot };
      commitTargetInserts(targetScope, [...prev, item]);
      setSelectedInsert({ scopeKey: targetScope, id: item.id });
      setVstLiveInfo(i);
      setInspect(true);
      if (typeof window !== 'undefined' && window.innerWidth < 1400) setBrowserOpen(false);
      setStatusMsg(`${i.name} insertado en ${targetLabel}.`);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : 'Error insertando plugin VST3.');
    }
  }

  function handleSelectInsert(scopeKey: string, item: ChannelInsertItem) {
    setTargetScope(scopeKey);
    setSelectedInsert({ scopeKey, id: item.id });
    setInspect(true);
    if (typeof window !== 'undefined' && window.innerWidth < 1400) setBrowserOpen(false);
  }

  function handleFocusBrowser(scopeKey: string) {
    setTargetScope(scopeKey);
    setBrowserOpen(true);
    if (typeof window !== 'undefined' && window.innerWidth < 1400) setInspect(false);
  }

  function updateDspParam(slotId: string, paramKey: string, val: number) {
    const next = targetInserts.map((it) =>
      it.id === slotId && it.kind === 'dsp'
        ? { ...it, dsp: { ...it.dsp, params: { ...it.dsp.params, [paramKey]: val } } }
        : it
    );
    commitTargetInserts(targetScope, next);
  }

  async function updateVstParam(instanceId: string, paramId: string, val: number) {
    try {
      const res = await updateVst3Instance(instanceId, { params: { [paramId]: val } });
      setVstLiveInfo(res.instance);
      const next = targetInserts.map((it) =>
        it.id === instanceId && it.kind === 'vst3'
          ? {
              ...it,
              vst: {
                ...it.vst,
                parameters: res.instance.params,
                stateChunkBase64: res.instance.stateBase64 ?? it.vst.stateChunkBase64,
              },
            }
          : it
      );
      commitTargetInserts(targetScope, next);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : 'Error actualizando parámetro VST3.');
    }
  }

  async function openSelectedVstGui(vst: VstPluginSlot) {
    setErrorMsg('');
    setStatusMsg('');
    try {
      const r = await openVst3NativeGui(vst.instanceId);
      setStatusMsg(
        r.focused
          ? `Editor nativo enfocado (${vst.pluginName})`
          : `Editor nativo abierto (${vst.pluginName}${r.hwnd ? ` · ${r.hwnd}` : ''})`
      );
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : 'No se pudo abrir la interfaz original del plugin.');
    }
  }

  function handleCreateBus() {
    const buses = props.master.buses ?? [];
    const idx = buses.length + 1;
    const newBus: MixBusConfig = {
      id: `bus-${Date.now()}-${idx}`,
      name: `Bus ${idx}`,
      kind: 'group',
      color: '#38bdf8',
      volume: 80,
      pan: 0,
      muted: false,
      solo: false,
      targetBusId: 'master',
      dspChain: [],
      vstInserts: [],
    };
    props.onUpdateMaster({ buses: [...buses, newBus] });
    setStatusMsg(`Bus "${newBus.name}" creado.`);
  }

  const buses = props.master.buses ?? [];

  return (
    <div className="jmc-pro-mixer" data-channel-width="fixed">
      <nav className="jmc-fx-nav" aria-label="Herramientas de consola">
        <span>SIGNAL MIXER · Consola Unificada ({targetLabel})</span>
        {props.onCreateInstrumentTrack && (
          <button
            type="button"
            disabled={props.locked}
            onClick={props.onCreateInstrumentTrack}
            title="Añadir nueva pista de instrumento virtual VSTi / MIDI"
          >
            + Pista VSTi
          </button>
        )}
        <button
          type="button"
          disabled={props.locked}
          onClick={handleCreateBus}
          title="Crear bus de grupo o retorno en la mezcla"
        >
          + Bus ({buses.length})
        </button>
        <button type="button" aria-pressed={browserOpen} onClick={() => setBrowserOpen((v) => !v)}>
          {browserOpen ? 'Ocultar navegador' : 'Navegador Plugins'}
        </button>
        <button type="button" aria-pressed={inspect} onClick={() => setInspect((v) => !v)}>
          {inspect ? 'Ocultar inspector' : 'Inspector'}
        </button>
      </nav>

      {errorMsg && (
        <div role="alert" className="px-3 py-1 text-[11px] bg-[#2D1215] text-[#FCA5A5] border-b border-[#7F1D1D]">
          {errorMsg}
        </div>
      )}
      {!errorMsg && statusMsg && (
        <div role="status" className="px-3 py-1 text-[11px] bg-[#0D1F2D] text-[#7DD3FC] border-b border-[#1E3A5F]">
          {statusMsg}
        </div>
      )}

      <div className="jmc-console-view flex items-stretch">
        <div className="flex-1 min-w-0">
          <LegacyMixerPanel
            {...props}
            catalog={catalog}
            selectedInsertId={activeInsert?.id ?? null}
            onSelectInsert={handleSelectInsert}
            onFocusBrowser={handleFocusBrowser}
          />
        </div>

        <PluginBrowserDrawer
          open={browserOpen}
          catalog={catalog}
          targetLabel={targetLabel}
          locked={props.locked}
          onCatalogUpdated={setCatalog}
          onInsertDsp={handleBrowserInsertDsp}
          onInsertVst={(p, idx) => void handleBrowserInsertVst(p, idx)}
          onClose={() => setBrowserOpen(false)}
        />

        {inspect && (
          <aside className="atlas-mix-inspector" aria-label="Inspector contextual de canal e insertos">
            <header>
              <strong>Inspector · {targetLabel}</strong>
              <button type="button" aria-label="Cerrar inspector" onClick={() => setInspect(false)}>
                ×
              </button>
            </header>

            <select
              aria-label="Destino a inspeccionar"
              value={targetScope}
              onChange={(e) => {
                setTargetScope(e.target.value);
                setSelectedInsert(null);
              }}
            >
              {props.tracks.map((t) => (
                <option key={t.id} value={`track:${t.id}`}>
                  {t.name}
                </option>
              ))}
              <option value="master">MASTER</option>
            </select>

            {activeInsert && activeInsert.kind === 'dsp' && (
              <section aria-label="Parámetros del inserto JMC DSP">
                <h3>JMC DSP · {SIGNAL_DSP_CATALOG[activeInsert.dsp.type]?.label || activeInsert.dsp.type}</h3>
                {Object.entries(activeInsert.dsp.params).map(([pk, pv]) => (
                  <label key={pk}>
                    <span>
                      {pk}
                      <output>{Number(pv).toFixed(2)}</output>
                    </span>
                    <input
                      type="range"
                      aria-label={`${pk} · ${activeInsert.dsp.type}`}
                      min={pk.toLowerCase().includes('freq') ? 20 : pk.toLowerCase().includes('gain') || pk.toLowerCase().includes('thresh') ? -36 : 0}
                      max={pk.toLowerCase().includes('freq') ? 20000 : pk.toLowerCase().includes('gain') ? 24 : pk.toLowerCase().includes('ratio') ? 20 : 100}
                      step={pk.toLowerCase().includes('freq') ? 10 : 0.5}
                      value={Number(pv)}
                      disabled={props.locked}
                      onChange={(e) => updateDspParam(activeInsert.id, pk, Number(e.target.value))}
                    />
                  </label>
                ))}
              </section>
            )}

            {activeInsert && activeInsert.kind === 'vst3' && (
              <section aria-label="Editor y parámetros VST3">
                <h3>VST3 · {activeInsert.vst.pluginName}</h3>
                <div className="flex gap-1 mb-2">
                  <button
                    type="button"
                    disabled={props.locked}
                    onClick={() => void openSelectedVstGui(activeInsert.vst)}
                  >
                    Abrir interfaz original (UI)
                  </button>
                </div>
                <small style={{ display: 'block', opacity: 0.75, marginBottom: '6px' }}>
                  Latencia PDC: {activeInsert.vst.latencySamples || 0} muestras · Controles genéricos (respaldo sincronizado):
                </small>
                {(vstLiveInfo?.parameters ?? []).slice(0, 12).map((p) => {
                  const val = activeInsert.vst.parameters?.[String(p.id)] ?? p.plain;
                  return (
                    <label key={p.id}>
                      <span>
                        {p.title}
                        <output>
                          {Number(val).toFixed(2)} {p.units}
                        </output>
                      </span>
                      <input
                        type="range"
                        aria-label={`${p.title} · ${activeInsert.vst.pluginName}`}
                        min={p.units === 'dB' ? -48 : p.units === 'Hz' ? 20 : 0}
                        max={p.units === 'dB' ? 24 : p.units === 'Hz' ? 20000 : p.units === '%' ? 100 : p.units === 'ms' ? 2000 : 1}
                        step={p.stepCount === 1 ? 1 : p.units === 'Hz' ? 10 : 0.1}
                        value={Number(val)}
                        disabled={props.locked}
                        onChange={(e) => void updateVstParam(activeInsert.vst.instanceId, String(p.id), Number(e.target.value))}
                      />
                    </label>
                  );
                })}
              </section>
            )}

            {!isMasterTarget && channel && (
              <>
                <div className="atlas-mix-identity" style={{ borderLeftColor: channel.accentColor }}>
                  <strong>{channel.name}</strong>
                  <small>
                    {channel.isInstrumentTrack
                      ? 'Pista Instrumento VSTi / MIDI'
                      : channel.audioOnly
                      ? 'Audio / acompañamiento'
                      : channel.videoUrl
                      ? 'Toma disponible'
                      : 'Sin toma'}
                  </small>
                </div>

                <section aria-label="Ruteo y MIDI del canal">
                  <h3>Ruteo, Bus y MIDI</h3>
                  <label>
                    <span>Salida (Bus)</span>
                    <select
                      aria-label={`Bus de salida · ${channel.name}`}
                      value={channel.mix.busId || 'master'}
                      disabled={props.locked}
                      onChange={(e) => props.onUpdateTrackMix(channel.id, { busId: e.target.value })}
                    >
                      <option value="master">MASTER</option>
                      {buses.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label>
                    <span>Entrada MIDI</span>
                    <select
                      aria-label={`Controlador MIDI · ${channel.name}`}
                      value={channel.mix.midiInputDeviceId || 'all'}
                      disabled={props.locked}
                      onChange={(e) => props.onUpdateTrackMix(channel.id, { midiInputDeviceId: e.target.value })}
                    >
                      <option value="none">Ninguna</option>
                      <option value="all">Todas las entradas activas</option>
                      {midiPorts.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} {p.connected ? '' : '(desconectado)'}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label>
                    <span>Canal MIDI</span>
                    <select
                      aria-label={`Canal MIDI · ${channel.name}`}
                      value={channel.mix.midiInputChannel ?? 0}
                      disabled={props.locked}
                      onChange={(e) => props.onUpdateTrackMix(channel.id, { midiInputChannel: Number(e.target.value) })}
                    >
                      <option value={0}>Omni (1–16)</option>
                      {Array.from({ length: 16 }, (_, i) => i + 1).map((ch) => (
                        <option key={ch} value={ch}>
                          Canal {ch}
                        </option>
                      ))}
                    </select>
                  </label>
                </section>

                <section aria-label="Dinámica y EQ del canal">
                  <h3>EQ, Gate y Compresión</h3>
                  {(
                    [
                      { key: 'eqLow', label: 'Graves' },
                      { key: 'eqMid', label: 'Medios' },
                      { key: 'eqHigh', label: 'Agudos' },
                    ] as const
                  ).map(({ key, label }) => (
                    <label key={key}>
                      <span>
                        {label}
                        <output>{channel.mix[key]} dB</output>
                      </span>
                      <input
                        type="range"
                        aria-label={`${label} · ${channel.name}`}
                        min={-12}
                        max={12}
                        step={0.5}
                        value={channel.mix[key]}
                        disabled={props.locked}
                        onChange={(e) => props.onUpdateTrackMix(channel.id, { [key]: Number(e.target.value) })}
                      />
                    </label>
                  ))}
                  <label>
                    <span>
                      Reverb
                      <output>{channel.mix.reverbSend}%</output>
                    </span>
                    <input
                      type="range"
                      aria-label={`Reverb · ${channel.name}`}
                      min={0}
                      max={100}
                      value={channel.mix.reverbSend}
                      disabled={props.locked}
                      onChange={(e) => props.onUpdateTrackMix(channel.id, { reverbSend: Number(e.target.value) })}
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2">
                    <span>Noise Gate + HPF 85 Hz</span>
                    <input
                      type="checkbox"
                      aria-label={`Noise Gate · ${channel.name}`}
                      checked={Boolean(channel.mix.gateEnabled)}
                      disabled={props.locked}
                      onChange={(e) => props.onUpdateTrackMix(channel.id, { gateEnabled: e.target.checked })}
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2">
                    <span>Compresor de canal</span>
                    <input
                      type="checkbox"
                      aria-label={`Compresor · ${channel.name}`}
                      checked={Boolean(channel.mix.compEnabled)}
                      disabled={props.locked}
                      onChange={(e) => props.onUpdateTrackMix(channel.id, { compEnabled: e.target.checked })}
                    />
                  </label>
                </section>
              </>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
