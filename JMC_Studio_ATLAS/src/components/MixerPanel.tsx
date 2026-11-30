import { useState, useRef, useEffect } from 'react';
import { NativeFxPanel } from './NativeFxPanel';
import { SignalHostPanel } from './SignalHostPanel';
import { SignalFxRackPanel } from './SignalFxRackPanel';
import { ChannelInsertRack, resolveOrderedInserts, splitInsertsToLegacy } from './ChannelInsertRack';
import { PluginBrowserDrawer } from './PluginBrowserDrawer';
import { createDefaultDspSlot } from '../audio/signalDspRack';
import { createVst3Instance, getVst3Catalog, type VstCatalogResponse } from '../utils/vstHostClient';
import { RotateCcw } from 'lucide-react';
import type {
  ChannelMixSettings,
  MasterSettings,
  MetronomeSettings,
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
  onUpdateTrackMix,
  onResetTrackMix,
  onSelectArm,
  onUpdateMaster,
  onUpdateMetronome,
}: MixerPanelProps & { catalog: VstCatalogResponse | null }) {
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
                className={`jmc-channel relative flex flex-col min-w-[184px] flex-1 px-3 pt-3 pb-3 transition-colors ${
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

                {/* Direct Per-Channel Ordered Insert Rack (JMC DSP + VST3/VSTi) */}
                <ChannelInsertRack
                  scopeKey={`track:${track.id}`}
                  scopeLabel={track.name}
                  mix={track.mix}
                  scannedVst={scannedVst}
                  locked={locked}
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

export function MixerPanel(props:MixerPanelProps){
  const [view,setView]=useState<'console'|'fx'|'dsp'|'vst'>('console');
  const [inspect,setInspect]=useState(false);
  const [browserOpen,setBrowserOpen]=useState(true);
  const [catalog,setCatalog]=useState<VstCatalogResponse|null>(null);
  const [inspectId,setInspectId]=useState<number|null>(null);
  const channel=props.tracks.find(t=>t.id===inspectId)??props.tracks.find(t=>t.id===props.armedTrackId)??props.tracks[0];

  useEffect(() => {
    void getVst3Catalog().then(setCatalog).catch(() => {});
  }, []);

  function handleBrowserInsertDsp(type: SignalDspProcessorType) {
    if (!channel) return;
    const prev = resolveOrderedInserts(channel.mix);
    const slot = createDefaultDspSlot(type);
    props.onUpdateTrackMix(channel.id, splitInsertsToLegacy([...prev, { id: slot.id, kind: 'dsp', dsp: slot }]));
  }

  async function handleBrowserInsertVst(pluginPath: string, classIndex: number) {
    if (!channel) return;
    try {
      const res = await createVst3Instance({ pluginPath, classIndex, trackId: `track:${channel.id}` });
      const i = res.instance;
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
      const prev = resolveOrderedInserts(channel.mix);
      props.onUpdateTrackMix(channel.id, splitInsertsToLegacy([...prev, { id: slot.instanceId, kind: 'vst3', vst: slot }]));
    } catch { /* error shown in panel */ }
  }

  return <div className="jmc-pro-mixer" data-channel-width="fixed"><nav className="jmc-fx-nav" aria-label="Vistas de mezcla">{([['console','Consola'],['fx','Native FX'],['dsp','SIGNAL DSP'],['vst','VST3 / VSTi']] as const).map(([id,label])=><button key={id} type="button" aria-pressed={view===id} onClick={()=>setView(id)}>{label}</button>)}<span>SIGNAL LIVE · {view==='console'?'Consola Unificada':view==='fx'?'Native FX':view==='dsp'?'DSP 20 FX, Buses & BS.1770':'VST3 / VSTi Host'}</span>{view==='console'&&<><button type="button" aria-pressed={browserOpen} onClick={()=>setBrowserOpen(v=>!v)}>{browserOpen?'Ocultar navegador':'Navegador Plugins'}</button><button type="button" aria-pressed={inspect} onClick={()=>setInspect(v=>!v)}>{inspect?'Ocultar inspector':'Inspector'}</button></>}</nav><div className="jmc-console-view flex items-stretch" hidden={view!=='console'}><div className="flex-1 min-w-0"><LegacyMixerPanel {...props} catalog={catalog}/></div><PluginBrowserDrawer open={browserOpen} catalog={catalog} targetLabel={channel?.name || 'Pista 1'} locked={props.locked} onCatalogUpdated={setCatalog} onInsertDsp={handleBrowserInsertDsp} onInsertVst={(p,idx)=>void handleBrowserInsertVst(p,idx)} onClose={()=>setBrowserOpen(false)}/>{inspect&&channel&&<aside className="atlas-mix-inspector" aria-label="Inspector de canal"><header><strong>Inspector de canal</strong><button type="button" aria-label="Cerrar inspector" onClick={()=>setInspect(false)}>×</button></header><select aria-label="Canal a inspeccionar" value={channel.id} onChange={e=>setInspectId(Number(e.target.value))}>{props.tracks.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select><div className="atlas-mix-identity" style={{borderLeftColor:channel.accentColor}}><strong>{channel.name}</strong><small>{channel.audioOnly?'Acompañamiento independiente':channel.videoUrl?'Toma disponible':'Sin toma'}</small></div><dl><div><dt>Ganancia</dt><dd>{formatFaderDb(channel.mix.volume)}</dd></div><div><dt>Panorama</dt><dd>{formatPanLabel(channel.mix.pan)}</dd></div><div><dt>Sincronía</dt><dd>{formatMsOffset(channel.mix.syncOffsetMs)}</dd></div><div><dt>Entrada</dt><dd>{channel.mix.stereoInput?'Estéreo':'Mono'}</dd></div></dl><section><h3>EQ · ajustes de canal</h3>{([{key:'eqLow',label:'Graves'},{key:'eqMid',label:'Medios'},{key:'eqHigh',label:'Agudos'}] as const).map(({key,label})=><label key={key}><span>{label}<output>{channel.mix[key]} dB</output></span><input type="range" aria-label={label+' · '+channel.name} min={-12} max={12} step={1} value={channel.mix[key]} disabled={props.locked} onChange={e=>props.onUpdateTrackMix(channel.id,{[key]:Number(e.target.value)})}/></label>)}<label><span>Reverb<output>{channel.mix.reverbSend}%</output></span><input type="range" aria-label={'Reverb · '+channel.name} min={0} max={100} value={channel.mix.reverbSend} disabled={props.locked} onChange={e=>props.onUpdateTrackMix(channel.id,{reverbSend:Number(e.target.value)})}/></label></section><button onClick={()=>setView('dsp')}>Abrir SIGNAL DSP</button></aside>}</div><div hidden={view!=='fx'}><NativeFxPanel {...props} active={view==='fx'}/></div>{view==='dsp'&&<SignalFxRackPanel tracks={props.tracks} master={props.master} locked={Boolean(props.locked)} onUpdateTrackMix={props.onUpdateTrackMix} onUpdateMaster={props.onUpdateMaster}/>}{view==='vst'&&<SignalHostPanel tracks={props.tracks} master={props.master} locked={Boolean(props.locked)} onUpdateTrackMix={props.onUpdateTrackMix} onUpdateMaster={props.onUpdateMaster}/>}</div>;
}
