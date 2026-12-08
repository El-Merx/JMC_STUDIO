import {exportFixedVideo} from './preciseVideo';
import {exportNativeVideo} from './nativeVideo';
import type {
  AspectRatio,
  ExportConfig,
  ExportFormat,
  GridTemplate,
  TrackState,
} from '../types/studio';
import { StudioAudioEngine } from '../audio/StudioAudioEngine';
export interface ExportOptions {
  template: GridTemplate;
  aspectRatio: AspectRatio;
  config: ExportConfig;
  tracks: TrackState[];
  videoElements: Map<number, HTMLVideoElement>;
  durationSec: number;
  rangeStartSec?:number;
  audioEngine: StudioAudioEngine;
  onProgress: (percent: number) => void;
  onTiming?: (phase:import('./sessionPlayback').RenderPhase,completed:number,total:number)=>void;
  onMasterPcm?: (pcm:AudioBuffer)=>void;
  onMasterWav?: (wav:Blob)=>void;
  signal?: AbortSignal;
}

export interface FormatSupportInfo {
  id: ExportFormat;
  label: string;
  extension: 'webm' | 'mp4';
  mimeType: string;
  supported: boolean;
}

interface CanvasCaptureTrack extends MediaStreamTrack {
  requestFrame?: () => void;
}

export function getSupportedExportFormats(): FormatSupportInfo[] {
  const isSup = (m: string) =>
    typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m);

  const vp8Candidates = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8', 'video/webm'];
  const vp8SupportedMime = vp8Candidates.find(isSup) ?? '';
  const vp8Mime = vp8SupportedMime || 'video/webm';

  const vp9Candidates = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp9'];
  const vp9Mime = vp9Candidates.find(isSup) ?? '';

  const mp4Candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a',
    'video/mp4',
  ];
  const mp4Mime = mp4Candidates.find(isSup) ?? '';

  return [
    {
      id: 'webm_vp8',
      label: 'WebM preciso (VP8 + Opus)',
      extension: 'webm',
      mimeType: vp8Mime,
      supported: typeof VideoEncoder!=='undefined' && typeof (globalThis as any).AudioEncoder!=='undefined',
    },
    {
      id: 'webm_vp9',
      label: 'WebM preciso (VP9 + Opus)',
      extension: 'webm',
      mimeType: vp9Mime || vp8Mime,
      supported: typeof VideoEncoder!=='undefined' && typeof (globalThis as any).AudioEncoder!=='undefined',
    },
    {
      id: 'mp4',
      label: 'MP4 preciso (H.264 + AAC)',
      extension: 'mp4',
      mimeType: mp4Mime,
      supported: typeof VideoEncoder!=='undefined' && typeof (globalThis as any).AudioEncoder!=='undefined',
    },
  ];
}

// Capture compatibility is independent of the deterministic WebCodecs exporter.
// Keep MediaRecorder selection for cameras exactly as in P1.
export function pickSupportedVideoMimeType(preferred?:ExportFormat):{mimeType:string;extension:'webm'|'mp4'}{
 const support=(m:string)=>typeof MediaRecorder!=='undefined'&&MediaRecorder.isTypeSupported(m);
 const groups=[{id:'webm_vp8',extension:'webm' as const,types:['video/webm;codecs=vp8,opus','video/webm;codecs=vp8','video/webm']},{id:'webm_vp9',extension:'webm' as const,types:['video/webm;codecs=vp9,opus','video/webm;codecs=vp9']},{id:'mp4',extension:'mp4' as const,types:['video/mp4;codecs=avc1.42E01E,mp4a.40.2','video/mp4;codecs=avc1,mp4a','video/mp4']}];
 for(const g of [...groups.filter(g=>g.id===preferred),...groups.filter(g=>g.id!==preferred)]){const m=g.types.find(support);if(m)return {mimeType:m,extension:g.extension};}return {mimeType:'video/webm',extension:'webm'};
}

export interface ExportCompositeResult {
  blob: Blob;
  extension: 'webm' | 'mp4';
  warnings: string[];
  actualVideoBitsPerSecond: number;
  actualAudioBitsPerSecond: number;
}

export async function exportCompositeVideo(options: ExportOptions):Promise<ExportCompositeResult>{return options.config.format==='mp4'&&options.config.renderEngine!=='precise'?exportNativeVideo(options):exportFixedVideo(options);}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 60000);
}
