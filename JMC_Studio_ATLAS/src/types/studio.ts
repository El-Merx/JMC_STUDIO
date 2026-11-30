export type GridTemplate = 1 | 2 | 3 | 4 | 5 | 6 | 8;

export type AspectRatio = '16:9' | '9:16';

export type TimeSignature = '4/4' | '3/4' | '6/8';

export type ReverbRoomType = 'small_room' | 'hall' | 'plate';

export type InputChannelMode = 'stereo' | 'mono_left' | 'mono_right' | 'mono_sum';

export type DurationMode = 'reference' | 'fixed';

export type TransportStatus = 'stopped' | 'playing' | 'paused' | 'counting_in' | 'recording' | 'exporting';

export interface ChannelMixSettings {
  nativeFx?: Partial<import('../audio/nativeFx').NativeFxSettings>;
  volume: number;       // 0 to 100 (80 = 0 dB unity, 100 = +6 dB)
  pan: number;          // -1 (L) to +1 (R)
  stereoInput?: boolean; // false/undefined: fold to mono before panning; true: preserve stereo
  muted: boolean;
  solo: boolean;
  eqLow: number;        // -12 to +12 dB
  eqMid: number;        // -12 to +12 dB
  eqHigh: number;       // -12 to +12 dB
  reverbSend: number;   // 0 to 100 (%)
  videoAdvanceMs?: number; // independent video-only calibration, milliseconds
  syncOffsetMs: number; // -500 to +500 ms
  gateEnabled: boolean; // Per-channel 85Hz HPF + smooth real-time noise gate
  compEnabled: boolean; // Per-channel dynamics compressor
}

export type ExportResolution = '480p' | '720p' | '1080p' | '1440p';

export type ExportQualityPreset = 'low' | 'standard' | 'high' | 'studio';

export type ExportFps = 24 | 30 | 60;

export type ExportFormat = 'webm_vp9' | 'webm_vp8' | 'mp4';

export type ExportFrameStyle = 'clean' | 'ska_checker' | 'metal_rivets' | 'outline';
export type ExportAspectRatio = AspectRatio | '1:1';
export type ExportLayout = 'original' | 'balanced' | 'focus' | 'strip';

export interface ExportVisualSettings {
  gapPx: number;
  borderRadiusPx: number;
  borderColor: string;
  frameStyle: ExportFrameStyle;
  watermarkTitle: string;
  layout?: ExportLayout;
  outputAspect?: ExportAspectRatio | 'session';
  featuredTrackId?: number;
  hideEmpty?: boolean;
  tileOrder?: number[];
  showTrackNames?: boolean;
  showLogo?: boolean;
  titlePosition?: 'top' | 'bottom';
  fit?: 'track' | 'cover' | 'contain';
}

export interface ExportConfig {
  renderEngine?: 'auto'|'nvenc'|'qsv'|'amf'|'cpu'|'precise';
  includeMixWav?:boolean;
  scope?: import('../utils/avRange').ExportScope;
  resolution: ExportResolution;
  quality: ExportQualityPreset;
  fps: ExportFps;
  format: ExportFormat;
  visual: ExportVisualSettings;
}

export interface LoopRange {
  enabled: boolean;
  startSec: number;
  endSec: number;
}

export interface TrackState {
  visualFx?: import('../utils/visualFx').VisualFx;
  clipRegions?: import('../utils/clipEditing').ClipRegion[];
  referenceInfo?: import('../utils/reference').ReferenceInfo;
  audioOnly?: boolean;
  startSec?: number;

  id: number;           // 0..7
  name: string;
  accentColor: string;
  mirrored: boolean;
  fitMode: 'cover' | 'contain';
  zoom: number;         // 1.0, 1.25, 1.5
  blob: Blob | null;
  videoUrl: string | null;
  /** Sample-accurate decoded Web Audio buffer for 0ms-drift overdub & playback */
  audioBuffer: AudioBuffer | null;
  durationSec: number;
  /** Internal pre-roll alignment offset in seconds for video sync */
  trimStartSec: number;
  source: 'empty' | 'recorded' | 'uploaded';
  /** Creation time of the take; used to preserve the first recorded layer as tempo master. */
  recordedAtMs?: number | null;
  mix: ChannelMixSettings;
}

export interface MasterSettings {
  nativeFx?: Partial<import('../audio/nativeFx').NativeMasterFx>;
  volume: number;             // 0 to 100 (80 = 0 dB)
  reverbRoom: ReverbRoomType;
  compressorEnabled: boolean;
}

export type CountInMode = 'countdown_321' | '1_bar' | '2_bars' | 'off';

export interface MetronomeSettings {
  enabled: boolean;
  bpm: number;                // 40 to 240
  timeSignature: TimeSignature;
  volume: number;             // 0 to 100
  countInBars: 1 | 2;
  countInMode: CountInMode;
  countInSound: boolean;
  /** Follow the first recorded layer's detected beat grid instead of a free-running BPM. */
  followReferenceTempo: boolean;
  /** Independent click timing; positive delays the click. */
  clickOffsetMs?: number;
  /** Project-time phase of a manually tapped beat. */
  manualPhaseSec?: number;
}

export interface HardwareSettings {
  videoDeviceId: string;
  audioInputDeviceId: string;
  audioOutputDeviceId: string;
  channelMode: InputChannelMode;
  musicMode: boolean;         // true = echoCancellation/noiseSuppression/autoGainControl all false
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  /** Extra capture latency compensation in ms applied automatically to recorded takes (0..300 ms) */
  recordingLatencyCompMs: number;
}

export interface CountInState {
  active: boolean;
  currentBar: number;
  totalBars: number;
  currentBeat: number;
  beatsPerBar: number;
  beatsRemaining: number;
  displayLabel: string;
  subLabel: string;
}

export interface DeviceLists {
  cameras: MediaDeviceInfo[];
  audioInputs: MediaDeviceInfo[];
  audioOutputs: MediaDeviceInfo[];
}

export const DEFAULT_TRACK_NAMES: readonly string[] = [
  'Voz',
  'Guitarra',
  'Bajo',
  'Batería',
  'Trompeta',
  'Teclado',
  'Coros',
  'Percusión',
];

export const TRACK_ACCENT_COLORS: readonly string[] = [
  '#67C9BE', // Voz
  '#E99B80', // Guitarra
  '#A8C779', // Bajo
  '#82A9ED', // Batería
  '#E5BD75', // Trompeta
  '#C8A4E7', // Teclado
  '#C2CBD4', // Coros
  '#7DBDB0', // Percusión
];

export function createDefaultExportVisual(): ExportVisualSettings {
  return {
    gapPx: 8,
    borderRadiusPx: 8,
    borderColor: '#090A0C',
    frameStyle: 'clean',
    watermarkTitle: '',
    layout: 'balanced',
    hideEmpty: true,
    outputAspect: 'session',
    showTrackNames: false,
    showLogo: false,
    titlePosition: 'bottom',
    fit: 'track',
  };
}

export function createDefaultMixSettings(): ChannelMixSettings {
  return {
    volume: 80,
    pan: 0,
    stereoInput: false,
    muted: false,
    solo: false,
    eqLow: 0,
    eqMid: 0,
    eqHigh: 0,
    reverbSend: 15,
    syncOffsetMs: 0,
    gateEnabled: false,
    compEnabled: false,
  };
}

export function createInitialTracks(): TrackState[] {
  return DEFAULT_TRACK_NAMES.map((name, index) => ({
    id: index,
    name,
    accentColor: TRACK_ACCENT_COLORS[index % TRACK_ACCENT_COLORS.length],
    mirrored: true,
    fitMode: 'cover',
    zoom: 1,
    blob: null,
    videoUrl: null,
    audioBuffer: null,
    durationSec: 0,
    trimStartSec: 0,
    source: 'empty',
    recordedAtMs: null,
    mix: createDefaultMixSettings(),
  }));
}
