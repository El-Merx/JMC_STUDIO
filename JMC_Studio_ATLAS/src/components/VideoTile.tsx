import {visualStyle} from '../utils/visualFx';
import { computeWaveformPeaks } from "../utils/waveformMath";
import { memo, useMemo, useEffect, useRef, useState } from 'react';
import {
  Check,
  Circle,
  CircleDot,
  Download,
  FlipHorizontal2,
  Maximize2,
  Minimize2,
  Minus,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  ZoomIn,
} from 'lucide-react';
import type { CountInState, TrackState } from '../types/studio';
import { formatMsOffset, formatTimecode } from '../utils/audioMath';

interface VideoTileProps {
  track: TrackState;
  index: number;
  isArmed: boolean;
  isVisualSelected?: boolean;
  onInspectImage?: (id:number)=>void;
  onSelectTake?: (id: number) => void;
  isRecording: boolean;
  isCountingIn: boolean;
  isForceLivePreview: boolean;
  isEffectivelyAudible: boolean;
  recordingElapsedSec: number;
  clipIsVisible?: boolean;
  liveStream: MediaStream | null;
  countInState: CountInState;
  onSelectArm: (trackId: number) => void;
  onQuickRecordHere: (trackId: number) => void;
  onPrepareRerecord: (trackId: number) => void;
  onDeleteTake: (trackId: number) => void;
  onUploadFile: (trackId: number, file: File) => void;
  onRename: (trackId: number, name: string) => void;
  onToggleMirror: (trackId: number) => void;
  onToggleFitMode: (trackId: number) => void;
  onToggleMute: (trackId: number) => void;
  onToggleSolo: (trackId: number) => void;
  onAdjustSyncOffset: (trackId: number, nextMs: number) => void;
  onCycleZoom: (trackId: number) => void;
  onDownloadTake: (trackId: number) => void;
  onVideoElementMount: (trackId: number, el: HTMLVideoElement | null) => void;
  previewUrl?:string;
  proxyAvailable?:boolean;
  proxyBusy?:boolean;
  proxyPreparing?:boolean;
  proxyEditable?:boolean;
  onPrepareProxy?:(id:number)=>void;
  onToggleProxy?:()=>void;
  onPreviewLoaded?:(id:number,el:HTMLVideoElement)=>void;
}

function VideoTileInner({
  track,
  index,
  isArmed,
  isVisualSelected=false,
  onInspectImage,
  onSelectTake,
  isRecording,
  isCountingIn,
  isForceLivePreview,
  isEffectivelyAudible,
  recordingElapsedSec,
  clipIsVisible=true,
  liveStream,
  countInState,
  onSelectArm,
  onQuickRecordHere,
  onPrepareRerecord,
  onDeleteTake,
  onUploadFile,
  onRename,
  onToggleMirror,
  onToggleFitMode,
  onToggleMute,
  onToggleSolo,
  onAdjustSyncOffset,
  onCycleZoom,
  onDownloadTake,
  onVideoElementMount,
  previewUrl,proxyAvailable,proxyBusy,proxyPreparing,proxyEditable,onPrepareProxy,onToggleProxy,onPreviewLoaded,
}: VideoTileProps) {
  const liveVideoRef = useRef<HTMLVideoElement | null>(null);
  const recordedVideoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(track.name);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [syncSliderOpen, setSyncSliderOpen] = useState(false);

  useEffect(() => {
    setDraftName(track.name);
  }, [track.name]);

  const hasTake = Boolean(track.videoUrl || track.blob);
  const audioShape=useMemo(()=>track.audioOnly&&track.audioBuffer?Array.from(computeWaveformPeaks(track.audioBuffer.getChannelData(0),110),(v,i)=>`M${i} ${20-v*18}v${Math.max(.6,v*36)}`).join(" "):"",[track.audioOnly,track.audioBuffer]);

  // Clear inline overlays if take is removed or recording begins
  useEffect(() => {
    if (!hasTake || (isRecording && isArmed)) {
      setConfirmDelete(false);
      setSyncSliderOpen(false);
    }
  }, [hasTake, isRecording, isArmed]);

  const showLivePreview =
    Boolean(liveStream) &&
    isArmed &&
    (!hasTake || isRecording || isCountingIn || isForceLivePreview);

  const zoom = track.zoom ?? 1;
  const [visualHeight,setVisualHeight]=useState(720);
  useEffect(()=>{const el=recordedVideoRef.current;if(!el)return;const measure=()=>{if(el.clientHeight>0)setVisualHeight(el.clientHeight);};measure();const observer=new ResizeObserver(measure);observer.observe(el);return()=>observer.disconnect();},[hasTake]);
  const tileVisualStyle=useMemo(()=>visualStyle(track.visualFx,zoom,track.mirrored,visualHeight,track.id),[track.visualFx,zoom,track.mirrored,visualHeight,track.id]);
  const fitMode = track.fitMode ?? 'cover';
  const videoTransform =
    `${track.mirrored ? 'scaleX(-1) ' : ''}${
      zoom > 1.01 ? `scale(${zoom})` : ''
    }`.trim() || 'none';

  // Attach live camera stream to preview video element
  useEffect(() => {
    const el = liveVideoRef.current;
    if (!el) return;
    if (showLivePreview && liveStream) {
      if (el.srcObject !== liveStream) {
        el.srcObject = liveStream;
      }
      void el.play().catch(() => {});
    } else if (el.srcObject) {
      el.srcObject = null;
    }
  }, [showLivePreview, liveStream]);

  // Register recorded video element with parent/audio engine
  useEffect(() => {
    onVideoElementMount(track.id, recordedVideoRef.current);
    return () => {
      onVideoElementMount(track.id, null);
    };
  }, [track.id, track.videoUrl, onVideoElementMount]);

  const commitName = () => {
    const trimmed = draftName.trim();
    if (trimmed) {
      onRename(track.id, trimmed);
    } else {
      setDraftName(track.name);
    }
    setEditingName(false);
  };

  const clampSync = (ms: number) => Math.max(-300, Math.min(300, Math.round(ms)));

  const isTileRecording = isRecording && isArmed;
  const isTileCounting = isCountingIn && isArmed;

  return (
    <div
      data-testid={`video-tile-${index}`}
      data-visual-selected={isVisualSelected}
      data-armed={isArmed ? 'true' : 'false'}
      data-has-take={hasTake ? 'true' : 'false'}
      data-fit-mode={fitMode}
      className={`studio-track-tile group relative w-full h-full overflow-hidden rounded-md bg-[#0C0E13] transition-all ${
        isTileRecording
          ? 'ring-2 ring-[#EF4444] shadow-[0_0_28px_rgba(239,68,68,0.48)]'
          : isArmed
          ? 'ring-2 ring-jmc-accent shadow-[0_0_20px_rgba(250,204,21,0.22)]'
          : 'ring-1 ring-[#2B303B] hover:ring-[#464E60]'
      }`}
    >
      {onInspectImage&&<button type="button" className="editor-pick-take" aria-label={`Editar imagen de ${track.name}`} aria-pressed={!!isVisualSelected} title={`Editar imagen de ${track.name}`} onClick={()=>onInspectImage(track.id)}><span>Editar imagen</span></button>}
      {/* Pulsing crimson outer glow frame while actively recording this tile */}
      {isTileRecording && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-30 rounded-md border-2 border-[#EF4444] animate-pulse"
        />
      )}

      {/* Bold 3px per-track accent stripe at top edge */}
      <div
        aria-hidden="true"
        className="editor-preview-chrome absolute top-0 inset-x-0 h-[3px] z-20 pointer-events-none"
        style={{
          backgroundColor: isTileRecording ? '#EF4444' : track.accentColor,
          opacity: isArmed || hasTake ? 1 : 0.45,
        }}
      />

      {/* Recorded Video Layer (muted whenever AudioBuffer provides sample-locked audio) */}
      {track.audioOnly && !showLivePreview && <div className="jmc-audio-tile"><svg viewBox="0 0 110 40" preserveAspectRatio="none" aria-hidden="true"><path d={audioShape} fill="none" stroke={track.accentColor}/></svg><small>{track.referenceInfo?"Referencia":"Stem"} · {track.name}</small></div>}
      {track.videoUrl && !track.audioOnly && (
        <video
          ref={recordedVideoRef}
          src={previewUrl ?? track.videoUrl ?? undefined}
          onLoadedMetadata={e=>onPreviewLoaded?.(track.id,e.currentTarget)}
          muted={Boolean(track.audioBuffer)}
          playsInline
          disableRemotePlayback
          preload={previewUrl||showLivePreview?"metadata":"auto"}
          className={`absolute inset-0 w-full h-full transition-opacity duration-150 ${
            fitMode === 'contain' ? 'object-contain bg-black' : 'object-cover'
          } ${showLivePreview || !clipIsVisible ? 'opacity-0 pointer-events-none' : 'opacity-100'} ${
            !isEffectivelyAudible && !showLivePreview ? 'brightness-65 saturate-50' : ''
          }`}
          style={{
            transform: videoTransform,
            contain: 'layout paint style',
            transitionDuration: track.clipRegions !== undefined ? '0ms' : undefined,
            ...(showLivePreview || !clipIsVisible ? {} : tileVisualStyle),
          }}
        />
      )}

      {/* Live Camera Preview Layer */}
      {showLivePreview && (
        <video
          ref={liveVideoRef}
          muted
          autoPlay
          playsInline
          className={`absolute inset-0 w-full h-full ${
            fitMode === 'contain' ? 'object-contain bg-black' : 'object-cover'
          }`}
          style={{ transform: videoTransform }}
        />
      )}

      {/* Modern Studio Dark Empty State with Prominent 1-Click Record CTA */}
      {!hasTake && !showLivePreview && (
        <div className="editor-preview-chrome absolute inset-0 flex flex-col items-center justify-center p-3 text-center bg-[radial-gradient(ellipse_at_center,_rgba(250,204,21,0.06)_0%,_rgba(14,16,22,0.96)_65%,_#090A0E_100%)]">
          {/* Angular viewfinder corner brackets */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-9 left-3 w-3.5 h-3.5 border-t-2 border-l-2 border-white/15"
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-9 right-3 w-3.5 h-3.5 border-t-2 border-r-2 border-white/15"
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-3 left-3 w-3.5 h-3.5 border-b-2 border-l-2 border-white/15"
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-3 right-3 w-3.5 h-3.5 border-b-2 border-r-2 border-white/15"
          />

          <button
            type="button"
            onClick={() => onQuickRecordHere(track.id)}
            aria-label={`Grabar directamente en cuadro ${index + 1} (${track.name})`}
            className="group/rec flex flex-col items-center gap-1.5 px-4 py-2.5 rounded-md bg-[#161922]/90 hover:bg-[#231518] border border-[#343B4B] hover:border-[#EF4444]/80 shadow-[0_8px_24px_rgba(0,0,0,0.45)] transition-all"
          >
            <span className="w-10 h-10 rounded-full bg-[#EF4444]/15 group-hover/rec:bg-[#EF4444] border border-[#EF4444]/70 flex items-center justify-center transition-colors">
              <Circle className="w-4 h-4 fill-[#EF4444] text-[#EF4444] group-hover/rec:fill-white group-hover/rec:text-white transition-colors" />
            </span>
            <span className="font-display text-xs font-bold uppercase tracking-wider text-white">
              Grabar aquí
            </span>
          </button>

          <div className="flex flex-wrap items-center justify-center gap-1.5 mt-2.5">
            {!isArmed && (
              <button
                type="button"
                onClick={() => onSelectArm(track.id)}
                className="px-2 py-0.5 text-[11px] font-semibold rounded-sm bg-[#171A22] hover:bg-[#252A36] text-[#D4D4D8] border border-[#323846] transition-colors whitespace-nowrap"
              >
                Armar pista
              </button>
            )}
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-2 py-0.5 text-[11px] font-semibold rounded-sm bg-[#12151B] hover:bg-[#1E232E] text-[#A1A1AA] hover:text-white border border-[#2B313E] transition-colors whitespace-nowrap flex items-center gap-1"
            >
              <Upload className="w-3 h-3" aria-hidden="true" />
              <span>Subir video</span>
            </button>
          </div>
        </div>
      )}

      {/* Top Always-Visible Floating Header Bar */}
      <div className="editor-preview-chrome absolute top-0 inset-x-0 z-20 flex items-center justify-between gap-1.5 px-2.5 pt-2 pb-2 bg-gradient-to-b from-black/88 via-black/55 to-transparent">
        {/* Left: Track Number + Editable Name */}
        <div className="flex items-center gap-1.5 min-w-0">
          {track.blob&&track.videoUrl&&track.audioBuffer&&!track.audioOnly&&proxyEditable&&(
            <button type="button" data-testid={`preview-proxy-${track.id}`}
              title={proxyAvailable?'Alternar originales y proxies en la previsualización':'Crear proxy 480p sin alterar el original'}
              disabled={proxyBusy}
              onClick={e=>{e.stopPropagation();if(proxyAvailable)onToggleProxy?.();else onPrepareProxy?.(track.id);}}
              className="shrink-0 rounded px-1 text-[10px] bg-black/60 border border-white/20 text-cyan-200">
              {proxyPreparing?'…':previewUrl?'480p':proxyAvailable?'HD':'Proxy'}
            </button>
          )}
          {onSelectTake && <button type="button" className="canvas-select-take" aria-pressed={!!isVisualSelected}
            aria-label={`Seleccionar ${track.name}`} title={`Seleccionar ${track.name}`} onClick={() => onSelectTake(track.id)}>
            <CircleDot size={13} aria-hidden="true"/>
          </button>}
          <span
            className="font-mono-tabular text-[11px] font-bold shrink-0"
            style={{ color: track.accentColor }}
          >
            {String(index + 1).padStart(2, '0')}
          </span>

          {editingName ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                commitName();
              }}
              className="flex items-center gap-1 min-w-0"
            >
              <input
                type="text"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onBlur={commitName}
                autoFocus
                maxLength={24}
                aria-label={`Nombre de pista ${index + 1}`}
                className="w-28 bg-[#090A0C]/95 text-xs font-semibold text-white px-1.5 py-0.5 rounded-sm border border-jmc-accent focus:outline-none"
              />
              <button
                type="submit"
                aria-label={`Guardar nombre de pista ${index + 1}`}
                className="p-1 rounded-sm bg-jmc-accent text-[#090A0C] hover:bg-jmc-accent-hover"
              >
                <Check className="w-3 h-3" />
              </button>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => setEditingName(true)}
              aria-label={`Renombrar pista ${index + 1}: ${track.name}`}
              title="Haz clic para editar el nombre de la pista"
              className="flex items-center gap-1 font-display text-xs font-bold uppercase tracking-wide text-white/95 hover:text-jmc-accent truncate max-w-[125px] focus-visible:outline-2 focus-visible:outline-jmc-accent rounded-sm"
            >
              <span className="truncate">{track.name}</span>
              <Pencil className="w-2.5 h-2.5 text-white/55 opacity-0 group-hover:opacity-100 shrink-0 transition-opacity" />
            </button>
          )}
        </div>

        {/* Right: Active Recording Badge OR Always-Visible Recorded Take Controls */}
        <div className="flex items-center gap-1 shrink-0">
          {isTileRecording ? (
            <span
              data-testid={`tile-rec-indicator-${index}`}
              className="flex items-center gap-1.5 px-2 py-0.5 rounded-sm bg-[#EF4444] text-white font-mono-tabular text-[11px] font-bold shadow-[0_0_12px_rgba(239,68,68,0.75)]"
            >
              <span className="w-2 h-2 rounded-full bg-white animate-pulse" />
              <span>REC {formatTimecode(recordingElapsedSec)}</span>
            </span>
          ) : hasTake ? (
            <>
              <span className="hidden sm:inline font-mono-tabular text-[10px] text-[#D4D4D8] mr-0.5">
                {formatTimecode(track.durationSec)}
              </span>

              {/* Quick Mute (M) */}
              <button
                type="button"
                onClick={() => onToggleMute(track.id)}
                aria-label={`Silenciar pista ${index + 1} (${track.name})`}
                aria-pressed={track.mix.muted}
                title={track.mix.muted ? 'Quitar silencio (Mute)' : 'Silenciar esta pista (Mute)'}
                className={`h-6 px-1.5 flex items-center gap-0.5 rounded-sm text-[10px] font-bold border transition-colors ${
                  track.mix.muted
                    ? 'bg-[#EF4444] border-[#EF4444] text-white'
                    : 'bg-[#12151C]/90 hover:bg-[#232836] text-[#D4D4D8] border-white/15'
                }`}
              >
                {track.mix.muted ? (
                  <VolumeX className="w-3 h-3" />
                ) : (
                  <Volume2 className="w-3 h-3" />
                )}
                <span>M</span>
              </button>

              {/* Quick Solo (S) */}
              <button
                type="button"
                onClick={() => onToggleSolo(track.id)}
                aria-label={`Aislar en Solo pista ${index + 1} (${track.name})`}
                aria-pressed={track.mix.solo}
                title={track.mix.solo ? 'Desactivar Solo' : 'Escuchar solo esta pista (Solo)'}
                className={`h-6 w-6 flex items-center justify-center rounded-sm text-[10px] font-bold border transition-colors ${
                  track.mix.solo
                    ? 'bg-jmc-accent border-jmc-accent text-[#090A0C]'
                    : 'bg-[#12151C]/90 hover:bg-[#232836] text-[#D4D4D8] border-white/15'
                }`}
              >
                S
              </button>

              {/* Rerecord (overwrite take) */}
              <button
                type="button"
                onClick={() => onPrepareRerecord(track.id)}
                aria-label={`Regrabar cuadro ${index + 1} (${track.name})`}
                title="Regrabar toma (sobrescribir)"
                className="h-6 px-1.5 flex items-center gap-1 rounded-sm bg-[#12151C]/90 hover:bg-[#262B38] text-[#F4F4F5] border border-white/15 text-[10px] font-semibold transition-colors"
              >
                <RotateCcw className="w-3 h-3 text-jmc-accent" />
                <span className="hidden md:inline">Regrabar</span>
              </button>

              {/* Delete Take (opens quick inline confirmation) */}
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                aria-label={`Eliminar toma de cuadro ${index + 1} (${track.name})`}
                title="Eliminar esta toma"
                className="h-6 w-6 flex items-center justify-center rounded-sm bg-[#241214]/90 hover:bg-[#EF4444] text-[#FCA5A5] hover:text-white border border-[#EF4444]/40 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </>
          ) : (
            <span
              className={`font-mono-tabular text-[10px] font-semibold ${
                isArmed ? 'text-jmc-accent' : 'text-[#9CA3AF]'
              }`}
            >
              {isTileCounting ? 'Pre-conteo' : isArmed ? 'Armada' : 'Vacía'}
            </span>
          )}
        </div>
      </div>

      {/* Inline Fast Delete Confirmation Overlay (prevents accidental loss) */}
      {confirmDelete && hasTake && (
        <div
          role="alertdialog"
          aria-label={`Confirmar eliminación de pista ${index + 1}`}
          data-testid={`confirm-delete-tile-${index}`}
          className="absolute inset-0 z-30 flex flex-col items-center justify-center p-3 bg-black/88 backdrop-blur-[3px] text-center"
        >
          <p className="font-display text-xs font-bold uppercase tracking-wider text-white mb-1">
            ¿Eliminar esta toma?
          </p>
          <p className="text-[11px] text-[#A1A1AA] mb-3 max-w-[200px]">
            Se borrará la toma de {track.name}. Se conservarán los ajustes y efectos del canal.
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setConfirmDelete(false);
                onDeleteTake(track.id);
              }}
              className="px-3 py-1 rounded-sm bg-[#EF4444] hover:bg-[#DC2626] text-white text-xs font-bold transition-colors"
            >
              Eliminar
            </button>
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              className="px-3 py-1 rounded-sm bg-[#1E222B] hover:bg-[#2C3240] text-[#E4E4E7] border border-[#3B4252] text-xs font-semibold transition-colors"
            >
              Cancelar
            </button>
          </div>
        </div>
      )}

      {/* Visual Pre-Count Overlay (3-2-1 or Bars) on Armed Tile */}
      {isTileCounting && countInState.active && (
        <div
          aria-live="assertive"
          data-testid={`tile-countin-${index}`}
          className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-black/80 backdrop-blur-[3px]"
        >
          <span className="font-display text-xs font-bold uppercase tracking-widest text-[#D4D4D8] mb-1">
            {countInState.subLabel || `Compás ${countInState.currentBar} de ${countInState.totalBars}`}
          </span>
          <span className="font-display text-7xl font-bold text-jmc-accent leading-none drop-shadow-[0_0_24px_rgba(250,204,21,0.65)]">
            {countInState.displayLabel || countInState.currentBeat}
          </span>
          <div className="flex items-center gap-1.5 mt-3" aria-hidden="true">
            {Array.from({ length: countInState.beatsPerBar }, (_, i) => {
              const step = i + 1;
              const active = step === countInState.currentBeat;
              const passed = step < countInState.currentBeat;
              return (
                <span
                  key={step}
                  className={`h-1.5 rounded-sm transition-all duration-75 ${
                    active
                      ? 'w-6 bg-[#EF4444]'
                      : passed
                      ? 'w-2.5 bg-jmc-accent'
                      : 'w-2 bg-white/25'
                  }`}
                />
              );
            })}
          </div>
          <span className="font-display text-xs uppercase tracking-wider text-white mt-2 font-bold">
            Prepárate · ¡Vamos!
          </span>
        </div>
      )}

      {/* Inline Micro-Sync Range Popover (when clicking offset readout on recorded tile) */}
      {syncSliderOpen && hasTake && !isTileRecording && (
        <div
          data-testid={`tile-sync-popover-${index}`}
          className="absolute bottom-10 left-2 right-2 z-25 rounded bg-[#0D0F14]/96 border border-jmc-accent/55 px-2.5 py-2 shadow-[0_10px_28px_rgba(0,0,0,0.85)]"
        >
          <div className="flex items-center justify-between text-[10px] mb-1">
            <span className="font-display font-bold uppercase tracking-wider text-jmc-accent">
              Posición A/V (audio + imagen)
            </span>
            <div className="flex items-center gap-2">
              <span className="font-mono-tabular font-bold text-white">
                {formatMsOffset(track.mix.syncOffsetMs)}
              </span>
              <button
                type="button"
                onClick={() => onAdjustSyncOffset(track.id, 0)}
                className="text-[#9CA3AF] hover:text-jmc-accent underline"
              >
                0 ms
              </button>
              <button
                type="button"
                onClick={() => setSyncSliderOpen(false)}
                className="text-[#9CA3AF] hover:text-white font-semibold"
              >
                Cerrar
              </button>
            </div>
          </div>
          <input
            type="range"
            min={-300}
            max={300}
            step={5}
            value={clampSync(track.mix.syncOffsetMs)}
            onChange={(e) => onAdjustSyncOffset(track.id, Number(e.target.value))}
            aria-label={`Deslizador de sincronía en milisegundos para cuadro ${index + 1}`}
            className="w-full"
          />
          <div className="flex justify-between font-mono-tabular text-[9px] text-[#71717A] mt-0.5">
            <span>-300 ms (Adelantar)</span>
            <span>0 ms</span>
            <span>+300 ms (Atrasar)</span>
          </div>
        </div>
      )}

      {/* Bottom Floating Bar: Always visible on recorded tiles (and on hover/live for empty tiles) */}
      {!isTileRecording && !isTileCounting && (
        <div
          className={`editor-preview-chrome absolute bottom-0 inset-x-0 z-20 flex items-center justify-between gap-1 px-2 py-1.5 bg-gradient-to-t from-black/92 via-black/62 to-transparent transition-opacity duration-150 ${
            hasTake
              ? 'opacity-100'
              : 'opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100'
          }`}
        >
          {/* Left: Sync Micro-Adjustment (-300..+300ms step 5ms) when recorded, or Arm/Upload when empty */}
          <div className="flex items-center gap-1 min-w-0">
            {hasTake ? (
              <div
                role="group"
                aria-label={`Ajuste fino de sincronía pista ${index + 1}`}
                className="flex items-center rounded-sm bg-[#101319]/92 border border-white/15 overflow-hidden"
              >
                <button
                  type="button"
                  onClick={() => onAdjustSyncOffset(track.id, clampSync(track.mix.syncOffsetMs - 5))}
                  aria-label={`Adelantar sincronía 5 ms en cuadro ${index + 1}`}
                  title="Adelantar inicio (-5 ms)"
                  className="h-6 w-5 flex items-center justify-center text-[#D4D4D8] hover:bg-[#252A36] hover:text-white transition-colors"
                >
                  <Minus className="w-2.5 h-2.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setSyncSliderOpen((v) => !v)}
                  onDoubleClick={() => onAdjustSyncOffset(track.id, 0)}
                  aria-label={`Offset de sincronía actual ${formatMsOffset(track.mix.syncOffsetMs)} en cuadro ${index + 1}`}
                  title="Clic para abrir deslizador (-300 a +300 ms) · Doble clic para volver a 0 ms"
                  className={`h-6 px-1.5 font-mono-tabular text-[10px] font-bold transition-colors whitespace-nowrap ${
                    track.mix.syncOffsetMs !== 0
                      ? 'text-jmc-accent bg-jmc-accent/10'
                      : 'text-[#E4E4E7] hover:text-jmc-accent'
                  }`}
                >
                  {formatMsOffset(track.mix.syncOffsetMs)}
                </button>
                <button
                  type="button"
                  onClick={() => onAdjustSyncOffset(track.id, clampSync(track.mix.syncOffsetMs + 5))}
                  aria-label={`Atrasar sincronía 5 ms en cuadro ${index + 1}`}
                  title="Atrasar inicio (+5 ms)"
                  className="h-6 w-5 flex items-center justify-center text-[#D4D4D8] hover:bg-[#252A36] hover:text-white transition-colors"
                >
                  <Plus className="w-2.5 h-2.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => onSelectArm(track.id)}
                aria-label={`Seleccionar cuadro ${index + 1} (${track.name}) para grabar`}
                aria-pressed={isArmed}
                className={`h-6 px-2 text-[10px] font-bold rounded-sm transition-colors whitespace-nowrap ${
                  isArmed
                    ? 'bg-jmc-accent text-[#090A0C]'
                    : 'bg-[#14171E]/95 hover:bg-[#232834] text-[#F4F4F5] border border-white/15'
                }`}
              >
                {isArmed ? 'Activa' : 'Armar'}
              </button>
            )}
          </div>

          {/* Right: Framing (Cover/Contain), Zoom, Mirror, Upload, Download */}
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => onToggleFitMode(track.id)}
              aria-label={`Cambiar encuadre de cuadro ${index + 1} (actual ${fitMode === 'cover' ? 'llenar' : 'ajustar'})`}
              title={
                fitMode === 'cover'
                  ? 'Encuadre: Llenar cuadro (Cover) · clic para Ajustar completo'
                  : 'Encuadre: Ajustar completo (Contain) · clic para Llenar cuadro'
              }
              className={`h-6 w-6 flex items-center justify-center rounded-sm border transition-colors ${
                fitMode === 'contain'
                  ? 'bg-jmc-accent/20 border-jmc-accent/70 text-jmc-accent'
                  : 'bg-[#12151C]/90 hover:bg-[#232836] text-[#A1A1AA] hover:text-white border-white/15'
              }`}
            >
              {fitMode === 'contain' ? (
                <Minimize2 className="w-3 h-3" />
              ) : (
                <Maximize2 className="w-3 h-3" />
              )}
            </button>

            <button
              type="button"
              onClick={() => onCycleZoom(track.id)}
              aria-label={`Cambiar zoom de cuadro ${index + 1} (actual ${zoom}x)`}
              title={`Zoom digital de encuadre (${zoom}× → clic para cambiar)`}
              className={`h-6 px-1.5 flex items-center gap-0.5 rounded-sm border font-mono-tabular text-[10px] font-bold transition-colors ${
                zoom > 1.01
                  ? 'bg-jmc-accent/20 border-jmc-accent/70 text-jmc-accent'
                  : 'bg-[#12151C]/90 hover:bg-[#232836] text-[#A1A1AA] hover:text-white border-white/15'
              }`}
            >
              <ZoomIn className="w-3 h-3" />
              <span>{zoom}×</span>
            </button>

            <button
              type="button"
              onClick={() => onToggleMirror(track.id)}
              aria-label={`Voltear cámara en espejo en cuadro ${index + 1} (${track.name})`}
              aria-pressed={track.mirrored}
              title={track.mirrored ? 'Espejo activado' : 'Espejo desactivado'}
              className={`h-6 w-6 flex items-center justify-center rounded-sm border transition-colors ${
                track.mirrored
                  ? 'bg-jmc-accent/20 border-jmc-accent/70 text-jmc-accent'
                  : 'bg-[#12151C]/90 hover:bg-[#232836] text-[#A1A1AA] hover:text-white border-white/15'
              }`}
            >
              <FlipHorizontal2 className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              aria-label={`Subir video local en cuadro ${index + 1} (${track.name})`}
              title="Subir o reemplazar con video local"
              className="h-6 w-6 flex items-center justify-center rounded-sm bg-[#12151C]/90 hover:bg-[#232836] text-[#D4D4D8] border border-white/15 transition-colors"
            >
              <Upload className="w-3 h-3" />
            </button>

            {hasTake && (
              <button
                type="button"
                onClick={() => onDownloadTake(track.id)}
                aria-label={`Descargar toma individual de cuadro ${index + 1} (${track.name})`}
                title="Descargar esta toma individual"
                className="h-6 w-6 flex items-center justify-center rounded-sm bg-[#12151C]/90 hover:bg-[#232836] text-[#D4D4D8] border border-white/15 transition-colors"
              >
                <Download className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Hidden local video file uploader */}
      <input
        ref={fileInputRef}
        type="file"
        accept="video/*"
        className="hidden"
        aria-label={`Archivo de video para cuadro ${index + 1}`}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) {
            onUploadFile(track.id, file);
          }
          e.target.value = '';
        }}
      />
    </div>
  );
}

export const VideoTile=memo(VideoTileInner);
