import {exportRange,type ExportScope} from '../utils/avRange';
import { exportClipsToSmf } from '../utils/midiNative';
import { useEffect,useMemo, useState } from 'react';
import {remainingSeconds,formatElapsed,type RenderTiming} from '../utils/sessionPlayback';
import { CheckCircle2, Download, Film, Loader2, Sparkles, X } from 'lucide-react';
import type {
  AspectRatio,
  ExportConfig,
  ExportFormat,
  ExportFps,
  ExportFrameStyle,
  ExportQualityPreset,
  ExportResolution,
  ExportVisualSettings,
  GridTemplate,
  TrackState,
} from '../types/studio';
import { formatTimecode } from '../utils/audioMath';
import {
  computeExportBitrates,
  estimateExportSizeMb,
  getExportDimensions,
} from '../utils/gridLayout';
import { getSupportedExportFormats } from '../utils/videoExporter';
import { nativeAvailability } from '../utils/nativeVideo';
import { outputAspect,hasVisualContent } from '../utils/exportComposition';
import { ExportPreview } from './ExportPreview';

interface ExportModalProps {
  open: boolean;
  template: GridTemplate;
  aspectRatio: AspectRatio;
  activeTracks: TrackState[];
  totalDurationSec: number;
  exportVisual: ExportVisualSettings;
  isExporting: boolean;
  exportProgress: number;
  timing:RenderTiming|null;
  mixWavReady:boolean;
  onDownloadMixWav:()=>void;
  exportError: string | null;
  exportNotice: string | null;
  lastExportReady: boolean;
  onClose: () => void;
  onUpdateVisual: (patch: Partial<ExportVisualSettings>) => void;
  onWav:(scope:ExportScope,tailSec:number)=>void;
  onStartExport: (config: ExportConfig) => void;
  onCancelExport: () => void;
  onDownloadLastExport: () => void;
  onDownloadIndividualTrack: (trackId: number) => void;
  onDownloadAllIndividual: () => void;
}

const RESOLUTIONS: { value: ExportResolution; title: string; sub: string }[] = [
  { value: '480p', title: '480p SD', sub: 'Liviano y rápido' },
  { value: '720p', title: '720p HD', sub: 'Recomendado · Fluido' },
  { value: '1080p', title: '1080p Full HD', sub: 'Redes y YouTube' },
  { value: '1440p', title: '1440p 2K', sub: 'Máxima nitidez' },
];

const QUALITIES: { value: ExportQualityPreset; title: string; sub: string }[] = [
  { value: 'low', title: 'Ligera', sub: '128 kbps' },
  { value: 'standard', title: 'Estándar', sub: '192 kbps' },
  { value: 'high', title: 'Alta', sub: '256 kbps' },
  { value: 'studio', title: 'Estudio', sub: '320 kbps' },
];

const FPS_OPTIONS: ExportFps[] = [24, 30, 60];

const FRAME_STYLES: { value: ExportFrameStyle; label: string }[] = [
  { value: 'ska_checker', label: 'Ajedrez' },
  { value: 'metal_rivets', label: 'Industrial' },
  { value: 'clean', label: 'Minimalista' },
  { value: 'outline', label: 'Contorno fino' },
];

const BORDER_COLORS: { value: string; label: string }[] = [
  { value: '#090A0C', label: 'Negro' },
  { value: '#FACC15', label: 'Amarillo' },
  { value: '#EF4444', label: 'Rojo' },
  { value: '#F4F4F5', label: 'Blanco' },
  { value: '#272B35', label: 'Grafito' },
];

export function ExportModal({
  open,
  template,
  aspectRatio,
  activeTracks,
  totalDurationSec,
  exportVisual,
  isExporting,
  exportProgress,timing,mixWavReady,onDownloadMixWav,
  exportError,
  exportNotice,
  lastExportReady,
  onClose,
  onUpdateVisual,
  onWav,onStartExport,
  onCancelExport,
  onDownloadLastExport,
  onDownloadIndividualTrack,
  onDownloadAllIndividual,
}: ExportModalProps) {
  const supportedFormats = useMemo(() => getSupportedExportFormats(), []);
  const defaultFormat: ExportFormat =
    supportedFormats.find((f) => f.id==='mp4'&&f.supported)?.id ?? supportedFormats.find((f) => f.supported)?.id ?? 'webm_vp8';

  const [resolution, setResolution] = useState<ExportResolution>('720p');
  const [quality, setQuality] = useState<ExportQualityPreset>('high');
  const [fps, setFps] = useState<ExportFps>(30);
  const [format, setFormat] = useState<ExportFormat>(defaultFormat);
  const [renderEngine,setRenderEngine]=useState<NonNullable<ExportConfig['renderEngine']>>('auto');
  const [nativeReady,setNativeReady]=useState<boolean|null>(null);
  useEffect(()=>{if(!open)return;const controller=new AbortController();setNativeReady(null);void nativeAvailability(controller.signal).then(v=>{if(!controller.signal.aborted)setNativeReady(v.available);});return ()=>controller.abort();},[open]);

  const [scope,setScope]=useState<ExportScope>('full');
  const [effectTailSec,setEffectTailSec]=useState(0);
  const [includeMixWav,setIncludeMixWav]=useState(false),[now,setNow]=useState(0);
  useEffect(()=>{if(!isExporting)return;setNow(performance.now());const id=window.setInterval(()=>setNow(performance.now()),250);return()=>window.clearInterval(id);},[isExporting]);
  if (!open) return null;
  const elapsed=timing?Math.max(0,(now-timing.startedMs)/1000):0,remaining=timing?remainingSeconds(timing,now):null;

  const recordedTracks = activeTracks.filter((t) => Boolean(t.videoUrl));
  const visualTracks=recordedTracks.filter(t=>!t.audioOnly&&hasVisualContent(t));
  const range=exportRange(activeTracks,totalDurationSec,scope,effectTailSec);
  const hasMixSources = activeTracks.some(t => t.videoUrl || t.audioBuffer || t.midiClip?.notes.length);
  const ratio = outputAspect(aspectRatio, exportVisual);
  const dims = getExportDimensions(ratio, resolution);
  const bitrates = computeExportBitrates(resolution, quality, fps);
  const estMb = estimateExportSizeMb(
    range.duration,
    bitrates.videoBitsPerSecond,
    bitrates.audioBitsPerSecond
  );
  const selectedFormatInfo =
    supportedFormats.find(f=>f.id===format&&(f.supported||(format==='mp4'&&renderEngine!=='precise'&&nativeReady===true&&typeof VideoFrame!=='undefined')))??null;
  const canExportInThisBrowser = Boolean(selectedFormatInfo);

  return (
    <div
      role="region"
      aria-labelledby="export-modal-title"
      className="jmc-export-workspace"
    >
      <div className="w-full max-w-6xl jmc-export-dialog bg-[#121419] border border-[#303540] rounded-lg shadow-[0_24px_64px_rgba(0,0,0,0.85)] overflow-hidden">
        <div className="jmc-divider h-[5px] w-full" aria-hidden="true" />

        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#252932] studio-header-bar">
          <div className="flex items-center gap-2">
            <Film className="w-4 h-4 text-jmc-accent" aria-hidden="true" />
            <h2
              id="export-modal-title"
              className="font-display text-sm font-bold uppercase tracking-wider text-white"
            >
              Exportar Video Final y Tomas
            </h2>
          </div>
          <span role="status" className="jmc-export-status">{isExporting?(exportProgress===0?'Preparando exportación…':`Exportando · ${exportProgress}%`):exportError?'Error de exportación · revisa el mensaje':lastExportReady?'Archivo disponible para descargar':'Listo para configurar'}</span>
          <button
            type="button"
            onClick={isExporting ? onCancelExport : onClose}
            aria-label={isExporting?'Cancelar exportación':'Volver a grabación'}
            className="p-1.5 rounded text-[#9CA3AF] hover:text-white hover:bg-[#1E222B]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="jmc-export-body p-5 max-h-[80vh] overflow-y-auto">
          <div className="jmc-export-preview-column">
            {!isExporting ? <ExportPreview tracks={activeTracks.filter(t=>!t.audioOnly)} template={template} aspect={ratio} width={dims.width} height={dims.height} visual={exportVisual} duration={range.duration} rangeStartSec={range.start} disabled={false} onUpdateVisual={onUpdateVisual}/> : <div className="jmc-preview"><strong>Exportando composición…</strong><p>Vista previa pausada para dedicar los recursos al video final.</p></div>}
          {!isExporting&&<div className="beta-export-options"><label><input type="checkbox" checked={exportVisual.hideEmpty!==false} onChange={e=>onUpdateVisual({hideEmpty:e.target.checked})}/> Omitir cuadros sin toma</label><small>{activeTracks.filter(t=>!t.audioOnly&&!hasVisualContent(t)).length} cuadros vacíos detectados. No se eliminan pistas de audio.</small><button type="button" onClick={()=>onUpdateVisual({tileOrder:undefined,featuredTrackId:undefined})}>Restablecer orden</button><small>Arrastra un cuadro sobre otro en la vista previa, o selecciona dos cuadros.</small></div>}
          </div>
          <div className="space-y-4 min-w-0">
          <div className="jmc-range-options"><label>Intervalo de exportación <select aria-label="Intervalo de exportación" value={scope} disabled={isExporting} onChange={e=>setScope(e.target.value as ExportScope)}><option value="takes">Solo intervalo de tomas</option><option value="full">Sesión completa</option></select></label>{scope==='full'&&<label>Cola de efectos (s) <input type="number" min={0} max={30} step={0.1}
            value={effectTailSec} disabled={isExporting} onChange={e=>setEffectTailSec(Math.max(0,Math.min(30,e.target.valueAsNumber||0)))}/></label>}<span>{formatTimecode(range.start)} → {formatTimecode(range.end)} · Duración {formatTimecode(range.duration)}</span></div>
          {/* Output Summary */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3 rounded studio-lcd border border-[#272B35] text-xs">
            <div>
              <span className="block text-[#8C95A6] text-[10px]">Dimensiones</span>
              <span className="font-mono-tabular font-bold text-white">
                {dims.width}×{dims.height}
              </span>
            </div>
            <div>
              <span className="block text-[#8C95A6] text-[10px]">Bitrate</span>
              <span className="font-mono-tabular font-bold text-white">
                {bitrates.videoMbpsLabel} · {bitrates.audioKbpsLabel}
              </span>
            </div>
            <div>
              <span className="block text-[#8C95A6] text-[10px]">Pistas · Duración</span>
              <span className="font-mono-tabular font-bold text-white">
                {visualTracks.length}/{template} · {formatTimecode(range.duration)}
              </span>
            </div>
            <div>
              <span className="block text-[#8C95A6] text-[10px]">Peso aprox.</span>
              <span className="font-mono-tabular font-bold text-jmc-accent">
                {range.duration > 0 ? `~${estMb} MB` : '—'}
              </span>
            </div>
          </div>

          <details className="reset-export-advanced"><summary>Composición, encuadre y acabados</summary><fieldset disabled={isExporting} className="jmc-composition-options">
            <legend>Composición del video</legend>
            <div className="jmc-export-presets"><span>Estilos rápidos</span><div>
              <button type="button" onClick={()=>onUpdateVisual({layout:'balanced',frameStyle:'clean',gapPx:8,borderRadiusPx:8,borderColor:'#111820',showTrackNames:false,fit:'track'})}>Minimal</button>
              <button type="button" onClick={()=>onUpdateVisual({layout:'focus',frameStyle:'outline',gapPx:14,borderRadiusPx:16,borderColor:'#202831',showTrackNames:true,fit:'cover'})}>Editorial</button>
              <button type="button" onClick={()=>onUpdateVisual({layout:'balanced',outputAspect:'9:16',frameStyle:'clean',gapPx:14,borderRadiusPx:24,borderColor:'#242039',showTrackNames:true,fit:'cover'})}>Redes</button>
            </div></div>
            <label>Formato de pantalla<select value={exportVisual.outputAspect??'session'} onChange={e=>onUpdateVisual({outputAspect:e.target.value as ExportVisualSettings['outputAspect']})}><option value="session">Igual que la sesión</option><option value="16:9">16:9 · Horizontal</option><option value="9:16">9:16 · Vertical</option><option value="1:1">1:1 · Cuadrado</option></select></label>
            <label>Distribución<select value={exportVisual.layout??'original'} onChange={e=>onUpdateVisual({layout:e.target.value as ExportVisualSettings['layout']})}><option value="balanced">Equilibrada · Solo tomas grabadas</option><option value="original">Cuadrícula de la sesión</option><option value="focus">Protagonista + acompañantes</option><option value="strip">Tira de videos</option></select></label>
            {exportVisual.layout==='focus'&&<label>Pista protagonista<select value={visualTracks.some(t=>t.id===exportVisual.featuredTrackId)?exportVisual.featuredTrackId:visualTracks[0]?.id??''} onChange={e=>onUpdateVisual({featuredTrackId:Number(e.target.value)})}>{visualTracks.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label>}
            <label>Encuadre<select value={exportVisual.fit??'track'} onChange={e=>onUpdateVisual({fit:e.target.value as ExportVisualSettings['fit']})}><option value="track">Respetar cada pista</option><option value="cover">Rellenar cuadro</option><option value="contain">Mostrar imagen completa</option></select></label>
            <label>Fondo personalizado<input type="color" value={exportVisual.borderColor} onChange={e=>onUpdateVisual({borderColor:e.target.value})}/></label>
            <label>Posición del título<select value={exportVisual.titlePosition??'bottom'} onChange={e=>onUpdateVisual({titlePosition:e.target.value as ExportVisualSettings['titlePosition']})}><option value="bottom">Abajo</option><option value="top">Arriba</option></select></label>
            <label className="jmc-option-check"><input type="checkbox" checked={!!exportVisual.showTrackNames} onChange={e=>onUpdateVisual({showTrackNames:e.target.checked})}/> Mostrar nombres de las pistas</label>
            <label className="jmc-option-check"><input type="checkbox" checked={!!exportVisual.showLogo} onChange={e=>onUpdateVisual({showLogo:e.target.checked})}/> Incluir logo JMC (opcional)</label>
          </fieldset>
          {/* Visual Frame Customization */}
          <div className="p-3.5 rounded bg-[#0B0D11] border border-[#272B35] space-y-3">
            <div className="flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-jmc-accent" aria-hidden="true" />
              <span className="font-display text-xs font-bold uppercase tracking-wider text-white">
                Estilo visual del video final
              </span>
            </div>

            {/* Frame Style */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
              {FRAME_STYLES.map((st) => {
                const active = exportVisual.frameStyle === st.value;
                return (
                  <button
                    key={st.value}
                    type="button"
                    disabled={isExporting}
                    onClick={() => onUpdateVisual({ frameStyle: st.value })}
                    aria-pressed={active}
                    className={`h-8 px-2 rounded-sm border text-xs font-semibold transition-colors ${
                      active
                        ? 'bg-jmc-accent text-[#090A0C] border-jmc-accent'
                        : 'bg-[#14171E] text-[#D4D4D8] border-[#2C313E] hover:border-[#4B5364]'
                    }`}
                  >
                    {st.label}
                  </button>
                );
              })}
            </div>

            {/* Gap, Radius & Border Color */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <div className="flex items-center justify-between text-[11px] text-[#9CA3AF] mb-1">
                  <span>Borde / Espacio</span>
                  <span className="font-mono-tabular text-white">{exportVisual.gapPx} px</span>
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {[0, 4, 8, 14, 24, 32].map((px) => (
                    <button
                      key={px}
                      type="button"
                      disabled={isExporting}
                      onClick={() => onUpdateVisual({ gapPx: px })}
                      className={`h-7 rounded-sm font-mono-tabular text-[11px] font-semibold border ${
                        exportVisual.gapPx === px
                          ? 'bg-jmc-accent/20 border-jmc-accent text-jmc-accent'
                          : 'bg-[#14171E] border-[#2C313E] text-[#A1A1AA] hover:text-white'
                      }`}
                    >
                      {px}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between text-[11px] text-[#9CA3AF] mb-1">
                  <span>Esquinas</span>
                  <span className="font-mono-tabular text-white">
                    {exportVisual.borderRadiusPx} px
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-1">
                  {[0, 8, 16, 24].map((r) => (
                    <button
                      key={r}
                      type="button"
                      disabled={isExporting}
                      onClick={() => onUpdateVisual({ borderRadiusPx: r })}
                      className={`h-7 rounded-sm font-mono-tabular text-[11px] font-semibold border ${
                        exportVisual.borderRadiusPx === r
                          ? 'bg-jmc-accent/20 border-jmc-accent text-jmc-accent'
                          : 'bg-[#14171E] border-[#2C313E] text-[#A1A1AA] hover:text-white'
                      }`}
                    >
                      {r === 0 ? 'Recta' : `${r}px`}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <span className="block text-[11px] text-[#9CA3AF] mb-1">
                  Color del marco
                </span>
                <div className="flex items-center gap-1.5 h-7">
                  {BORDER_COLORS.map((c) => {
                    const active = exportVisual.borderColor === c.value;
                    return (
                      <button
                        key={c.value}
                        type="button"
                        disabled={isExporting}
                        onClick={() => onUpdateVisual({ borderColor: c.value })}
                        title={c.label}
                        aria-label={`Color de marco: ${c.label}`}
                        aria-pressed={active}
                        className={`w-6 h-6 rounded-sm border-2 transition-transform ${
                          active
                            ? 'border-jmc-accent scale-110'
                            : 'border-[#3E4554] hover:scale-105'
                        }`}
                        style={{ backgroundColor: c.value }}
                      />
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Optional Band / Watermark Title */}
            <div>
              <label
                htmlFor="export-watermark-input"
                className="block text-[11px] text-[#9CA3AF] mb-1"
              >
                Título / Marca de agua en el video (opcional)
              </label>
              <input
                id="export-watermark-input"
                type="text"
                maxLength={32}
                disabled={isExporting}
                value={exportVisual.watermarkTitle}
                onChange={(e) => onUpdateVisual({ watermarkTitle: e.target.value })}
                placeholder="Ej. MI PROYECTO · SESIÓN EN VIVO"
                className="w-full h-8 px-2.5 rounded-sm bg-[#14171E] border border-[#2C313E] text-xs text-white placeholder-[#6B7280] focus:outline-none focus:border-jmc-accent"
              />
            </div>
          </div>

          </details>
          {/* Resolution Selector */}
          <div>
            <span className="block text-xs font-semibold text-[#D4D4D8] mb-1.5">
              Resolución de video
            </span>
            <div
              role="group"
              aria-label="Resolución de exportación"
              className="grid grid-cols-2 sm:grid-cols-4 gap-2"
            >
              {RESOLUTIONS.map((res) => {
                const active = resolution === res.value;
                return (
                  <button
                    key={res.value}
                    type="button"
                    disabled={isExporting}
                    onClick={() => setResolution(res.value)}
                    aria-pressed={active}
                    className={`p-2 rounded border text-left transition-colors ${
                      active
                        ? 'bg-jmc-accent/15 border-jmc-accent text-white'
                        : 'bg-[#0B0D11] border-[#252932] text-[#A1A1AA] hover:text-white hover:border-[#3A404F]'
                    }`}
                  >
                    <span className="block text-xs font-bold font-mono-tabular">
                      {res.title}
                    </span>
                    <span className="block text-[10px] text-[#9CA3AF] mt-0.5">
                      {res.sub}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Quality & FPS/Format */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <span className="block text-xs font-semibold text-[#D4D4D8] mb-1.5">
                Calidad de exportación · audio y video
              </span>
              <div
                role="group"
                aria-label="Calidad de exportación"
                className="grid grid-cols-2 gap-1.5"
              >
                {QUALITIES.map((q) => {
                  const active = quality === q.value;
                  return (
                    <button
                      key={q.value}
                      type="button"
                      disabled={isExporting}
                      onClick={() => setQuality(q.value)}
                      aria-pressed={active}
                      className={`px-2 py-1.5 rounded border text-left transition-colors ${
                        active
                          ? 'bg-jmc-accent/15 border-jmc-accent text-white'
                          : 'bg-[#0B0D11] border-[#252932] text-[#A1A1AA] hover:text-white'
                      }`}
                    >
                      <span className="block text-xs font-semibold">{q.title}</span>
                      <span className="block text-[10px] font-mono-tabular text-[#8C95A6]">
                        {q.sub}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2.5">
              <div>
                <span className="block text-xs font-semibold text-[#D4D4D8] mb-1.5">
                  Cuadros por segundo (FPS)
                </span>
                <div
                  role="group"
                  aria-label="Cuadros por segundo"
                  className="grid grid-cols-3 gap-1.5"
                >
                  {FPS_OPTIONS.map((f) => {
                    const active = fps === f;
                    return (
                      <button
                        key={f}
                        type="button"
                        disabled={isExporting}
                        onClick={() => setFps(f)}
                        aria-pressed={active}
                        className={`h-8 rounded border font-mono-tabular text-xs font-bold transition-colors ${
                          active
                            ? 'bg-jmc-accent/15 border-jmc-accent text-white'
                            : 'bg-[#0B0D11] border-[#252932] text-[#A1A1AA] hover:text-white'
                        }`}
                      >
                        {f} fps
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label
                  htmlFor="export-format-select"
                  className="block text-xs font-semibold text-[#D4D4D8] mb-1"
                >
                  Formato y códec
                </label>
                <select
                  id="export-format-select"
                  disabled={isExporting}
                  value={format}
                  onChange={(e) => setFormat(e.target.value as ExportFormat)}
                  className="w-full h-8 px-2.5 rounded bg-[#0B0D11] border border-[#252932] text-xs text-[#F4F4F5] focus:outline-none focus:border-jmc-accent"
                >
                  {supportedFormats.map((fmt) => (
                    <option key={fmt.id} value={fmt.id} disabled={!fmt.supported&&!(fmt.id==='mp4'&&nativeReady===true&&typeof VideoFrame!=='undefined')}>
                      {fmt.label}
                      {!fmt.supported&&!(fmt.id==='mp4'&&nativeReady===true) ? ' (No soportado en este navegador)' : ''}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {format==='mp4'&&<div className="space-y-2 px-3 py-2 rounded border border-[#353c43]">
            <label htmlFor="render-engine" className="block text-xs font-semibold">Motor de exportación MP4</label>
            <select id="render-engine" className="w-full h-8 px-2 rounded bg-[#0B0D11] border border-[#252932] text-xs" value={renderEngine} disabled={isExporting} onChange={e=>setRenderEngine(e.target.value as NonNullable<ExportConfig['renderEngine']>)}>
              <option value="auto">Automático · NVIDIA / Intel / AMD / CPU</option><option value="nvenc">Preferir NVIDIA NVENC</option><option value="qsv">Preferir Intel Quick Sync</option><option value="amf">Preferir AMD AMF</option><option value="cpu">FFmpeg CPU</option><option value="precise">Preciso anterior (respaldo)</option>
            </select>
            <p className="text-xs opacity-80">{renderEngine==='precise'?'Motor anterior: puede tardar varios minutos.':nativeReady===null?'Comprobando FFmpeg…':nativeReady?'FFmpeg disponible. Se prueba la codificación real antes del render.':'FFmpeg no disponible. Ejecuta Preparar_FFmpeg.cmd y reinicia ATLAS, o elige Preciso anterior.'}</p>
          </div>}

          {!canExportInThisBrowser && (
            <p role="alert" className="text-xs text-[#FCA5A5] bg-[#2B1214] border border-[#EF4444]/55 rounded px-3 py-2">
              Este navegador no informa ningún formato de exportación compatible. Abre JMC Studio en una versión actualizada de Chrome o Edge.
            </p>
          )}

          {/* Individual Takes Download Section */}
          <div className="pt-3 border-t border-[#252932]">
            <div className="flex items-center justify-between mb-2">
              <h3 className="font-display text-xs font-bold uppercase tracking-wider text-white">
                Tomas individuales por separado
              </h3>
              {recordedTracks.length > 1 && (
                <button
                  type="button"
                  disabled={isExporting}
                  onClick={onDownloadAllIndividual}
                  className="text-xs font-semibold text-jmc-accent hover:underline disabled:opacity-40"
                >
                  Descargar todas ({recordedTracks.length})
                </button>
              )}
            </div>

            {recordedTracks.length === 0 ? (
              <p className="text-xs text-[#8C95A6] py-1">
                Aún no hay tomas grabadas ni videos importados en la cuadrícula actual.
              </p>
            ) : (
              <ul className="divide-y divide-[#20242E] border border-[#252932] rounded bg-[#0B0D11]">
                {recordedTracks.map((track) => (
                  <li
                    key={track.id}
                    className="flex items-center justify-between px-3 py-2 text-xs"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-2 h-2 rounded-sm shrink-0"
                        style={{ backgroundColor: track.accentColor }}
                        aria-hidden="true"
                      />
                      <span className="font-mono-tabular text-[11px] text-[#71717A]">
                        {String(track.id + 1).padStart(2, '0')}
                      </span>
                      <span className="font-semibold text-[#F4F4F5] truncate">
                        {track.name}
                      </span>
                      <span className="text-[#525A68]" aria-hidden="true">·</span>
                      <span className="font-mono-tabular text-[#9CA3AF]">
                        {formatTimecode(track.durationSec)}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={isExporting}
                      onClick={() => onDownloadIndividualTrack(track.id)}
                      className="px-2.5 py-1 rounded-sm bg-[#1A1D26] hover:bg-[#262B38] text-[#F4F4F5] border border-[#303642] transition-colors whitespace-nowrap"
                    >
                      Descargar
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          </div>
        </div>
        <div className="atlas-export-footer"><div className="atlas-export-summary"><strong>Salida</strong><span>{dims.width} × {dims.height} · {fps} fps · {selectedFormatInfo?.extension.toUpperCase()??format.toUpperCase()} · {(bitrates.videoBitsPerSecond/1e6).toFixed(1)} Mbps video · {Math.round(bitrates.audioBitsPerSecond/1000)} kbps audio · {formatTimecode(range.duration)} · {range.duration>0?`≈ ${estMb.toFixed(1)} MB`:"peso pendiente"}</span></div>
          {/* Composite Render Action */}
          <div className="space-y-3 pt-1 jmc-export-actions">
            {!visualTracks.length&&!isExporting&&<p role="status" className="text-xs">No hay tomas de video. Puedes exportar una mezcla WAV si hay audio.</p>}
            {exportError && (
              <p role="alert" className="text-xs text-[#FCA5A5] bg-[#2B1214] border border-[#EF4444]/55 rounded px-3 py-2">
                {exportError}
              </p>
            )}
            {exportNotice && !isExporting && (
              <p role="status" className="text-xs text-[#D4D4D8] bg-[#101820] border border-[#334155] rounded px-3 py-2 leading-relaxed">
                {exportNotice}
              </p>
            )}

            {isExporting ? (
              <div className="p-3.5 rounded studio-lcd border border-jmc-accent/45 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-2 text-white font-semibold">
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-jmc-accent" />
                    {timing?.phase==='audio'?'Capturando mezcla PCM…':timing?.phase==='encodeAudio'?'Codificando audio…':timing?.phase==='video'?`Renderizando ${resolution} · ${quality} · ${fps} FPS`:timing?.phase==='finalize'?'Finalizando archivo…':'Preparando exportación…'}
                  </span>
                  <span className="font-mono-tabular font-bold text-jmc-accent">
                    {exportProgress}%
                  </span>
                </div>
                <div className="w-full h-2 bg-[#1B1F27] rounded-sm overflow-hidden">
                  <div
                    className="h-full bg-jmc-accent transition-all duration-150"
                    style={{ width: `${exportProgress}%` }}
                  />
                </div>
                <div className="p4-render-timing" role="status"><span>Transcurrido <b>{formatElapsed(elapsed)}</b></span><span>Restante aprox. <b>{remaining===null?(timing?.phase==='audio'&&!timing.isWav?`${formatElapsed(Math.max(0,timing.total-timing.completed))} de audio + video por medir`:'Calculando…'):formatElapsed(remaining)}</b></span>{timing?.phase==='video'&&<span>Fotogramas <b>{timing.completed} / {timing.total}</b> · {timing.completed>=8?`${(timing.completed/Math.max(.001,(elapsed-(timing.phaseStartedMs-timing.startedMs)/1000))).toFixed(1)} FPS de proceso`:'Midiendo…'}</span>}</div>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={onCancelExport}
                    className="text-xs text-[#EF4444] hover:underline font-medium"
                  >
                    Cancelar exportación
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <label className="p4-mix-compare"><input type="checkbox" checked={includeMixWav} onChange={e=>setIncludeMixWav(e.target.checked)}/> Conservar WAV de la misma mezcla del video (para comparar audio)</label>
                {mixWavReady&&<button type="button" onClick={onDownloadMixWav} className="px-3 py-2 rounded border border-[#4a5361]">Descargar WAV exacto del video</button>}
                <button
                  type="button"
                  disabled={visualTracks.length === 0 || !canExportInThisBrowser || (format==='mp4'&&renderEngine!=='precise'&&nativeReady!==true)}
                  onClick={() =>
                    onStartExport({
                      scope,includeMixWav,renderEngine,effectTailSec,
                      resolution,
                      quality,
                      fps,
                      format: selectedFormatInfo?.id ?? format,
                      visual: exportVisual,
                    })
                  }
                  className="flex-1 h-10 px-4 flex items-center justify-center gap-2 rounded font-display text-xs font-bold uppercase tracking-wider bg-jmc-accent hover:bg-jmc-accent-hover disabled:opacity-40 disabled:cursor-not-allowed text-[#090A0C] transition-colors"
                >
                  <Download className="w-4 h-4" aria-hidden="true" />
                  <span>
                    Exportar Video Final ({selectedFormatInfo ? `.${selectedFormatInfo.extension}` : 'no disponible'})
                  </span>
                </button>
                <button type="button" data-testid="export-master-wav" disabled={!hasMixSources || range.duration <= 0} onClick={()=>onWav(scope,effectTailSec)} className="px-3 py-2 rounded border border-[#4a5361]">Guardar mezcla WAV</button>
                {activeTracks.some((t) => (t.midiClip?.notes?.length ?? 0) > 0) && (
                  <button
                    type="button"
                    data-testid="export-session-midi-btn"
                    onClick={() => {
                      const midiTracks = activeTracks
                        .filter((t) => (t.midiClip?.notes?.length ?? 0) > 0)
                        .map((t) => ({
                          name: t.name,
                          channel: t.midiClip!.isPercussion ? 9 : Math.max(0, (t.mix.midiInputChannel ?? 1) - 1),
                          clip: t.midiClip!,
                        }));
                      const bytes = exportClipsToSmf(midiTracks, { bpm: 120 });
                      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/midi' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = 'JMC_Studio_ATLAS_Session.mid';
                      document.body.appendChild(a);
                      a.click();
                      a.remove();
                      setTimeout(() => URL.revokeObjectURL(url), 30000);
                    }}
                    className="px-3 py-2 rounded border border-purple-500/50 bg-purple-950/40 hover:bg-purple-900/50 text-purple-200 text-xs font-semibold"
                  >
                    Exportar MIDI (.mid)
                  </button>
                )}
                {lastExportReady && (
                  <button
                    type="button"
                    onClick={onDownloadLastExport}
                    className="h-10 px-3 flex items-center gap-1.5 rounded text-xs font-semibold bg-[#142210] hover:bg-[#1C3016] text-[#BEF264] border border-[#84CC16]/45 transition-colors"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Descargar nuevamente</span>
                  </button>
                )}
              </div>
            )}
          </div>

        </div>
      </div>
    </div>
  );
}
