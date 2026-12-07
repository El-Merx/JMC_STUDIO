export type GridTemplate = 1 | 2 | 3 | 4 | 5 | 6 | 8;

export type AspectRatio = '16:9' | '9:16';

export type TimeSignature = '4/4' | '3/4' | '6/8';

export type ReverbRoomType = 'small_room' | 'hall' | 'plate';

export type InputChannelMode = 'stereo' | 'mono_left' | 'mono_right' | 'mono_sum';

export type DurationMode = 'reference' | 'fixed';

export type TransportStatus = 'stopped' | 'playing' | 'paused' | 'counting_in' | 'recording' | 'exporting';

export type SignalDspProcessorType =
  | 'parametric_eq'
  | 'graphic_eq'
  | 'hpf'
  | 'lpf'
  | 'compressor'
  | 'limiter'
  | 'noise_gate'
  | 'expander'
  | 'de_esser'
  | 'reverb'
  | 'delay'
  | 'chorus'
  | 'flanger'
  | 'phaser'
  | 'saturation'
  | 'distortion'
  | 'transient_shaper'
  | 'stereo_width'
  | 'phase_control'
  | 'gain';

export interface SignalDspSlot {
  id: string;
  type: SignalDspProcessorType;
  enabled: boolean;
  dryWet: number; // 0..100
  params: Record<string, number | string | boolean>;
  presetName?: string;
  stateB?: Record<string, number | string | boolean>;
  activeSlotAB?: 'A' | 'B';
  latencySamples?: number;
}

export interface VstPluginSlot {
  instanceId: string;
  pluginUid: string;
  pluginName: string;
  pluginPath: string;
  vendor?: string;
  version?: string;
  category?: string;
  isInstrument?: boolean;
  enabled: boolean;
  bypassed: boolean;
  dryWet?: number;
  latencySamples: number;
  tailSamples?: number;
  tailSampleRate?: number;
  stateChunkBase64?: string;
  parameters: Record<string, number>;
  presetName?: string;
  sidechainSourceTrackId?: number | null;
  midiChannel?: number; // 0 = omni, 1..16
  windowBounds?: { x: number; y: number; width: number; height: number };
  missingOnSystem?: boolean;
}

export interface AuxSendConfig {
  busId: string;
  level: number; // 0..100
  preFader: boolean;
  enabled: boolean;
  pan?: number; // -1..+1
}

export type MixBusKind = 'group' | 'subgroup' | 'aux_return' | 'monitor';

export interface MixBusConfig {
  id: string;
  name: string;
  kind: MixBusKind;
  color: string;
  volume: number; // 0..100 (80 = 0 dB)
  pan: number;    // -1..+1
  muted: boolean;
  solo: boolean;
  targetBusId: string; // 'master' or parent group id
  physicalOutputPair?: string;
  inserts?: ChannelInsertItem[];
  dspChain?: SignalDspSlot[];
  vstInserts?: VstPluginSlot[];
  returnEffect?: 'reverb' | 'delay' | 'parallel_comp' | 'custom';
}

export interface AutomationPoint {
  timeSec: number;
  value: number;
  curve?: 'linear' | 'smooth' | 'step';
}

export interface AutomationLane {
  id: string;
  target: string; // e.g. 'volume' | 'pan' | 'dsp:<slotId>:<param>' | 'vst:<instanceId>:<paramId>'
  label: string;
  min: number;
  max: number;
  enabled: boolean;
  points: AutomationPoint[];
}

export interface ArrangementRegion {
  id: string;
  name: string;
  startSec: number;
  endSec: number;
  color: string;
  kind?: 'intro' | 'verse' | 'chorus' | 'bridge' | 'outro' | 'custom';
}

export interface MidiNoteEvent {
  id: string;
  pitch: number;       // 0..127
  startSec: number;
  durationSec: number;
  velocity: number;    // canonical 1..127
  channel: number;     // 0..15
  aftertouch?: number; // 0..127
  startTick?: number;
  durationTicks?: number;
  port?: number;
  program?: number;
}

export interface MidiControlEvent {
  id: string;
  type: 'cc' | 'pitch_bend' | 'program_change' | 'channel_pressure';
  timeSec: number;
  tick?: number;
  controller?: number; // 0..127 for CC
  value: number;       // canonical 0..127 or -8192..8191 for pitch_bend
  channel: number;     // 0..15
  port?: number;
}

export interface MidiTrackClip {
  name: string;
  ppq: number;
  notes: MidiNoteEvent[];
  controls: MidiControlEvent[];
  soundfontProgram?: number;
  isPercussion?: boolean;
  targetVstiInstanceId?: string | null;
  physicalTrackId?: number;
  activeLaneCount?: number;
}

export type AdaptiveProfileName = 'Performance' | 'Balanced' | 'Studio' | 'Custom';

export interface AdaptiveProfileConfig {
  name: AdaptiveProfileName;
  previewResolution: '360p' | '480p' | '720p' | '1080p' | 'native';
  previewFps: 24 | 30 | 60;
  meterHz: 15 | 30 | 60;
  motion: boolean;
  useProxies: boolean;
  liveFxPreview: boolean;
  maxConcurrentTasks: number;
  cacheLimitMiB: number;
  memoryLimitMiB: number;
}

export type ChannelInsertItem =
  | { id: string; kind: 'dsp'; dsp: SignalDspSlot }
  | { id: string; kind: 'vst3'; vst: VstPluginSlot };

export interface ChannelMixSettings {
  nativeFx?: Partial<import('../audio/nativeFx').NativeFxSettings>;
  /** Canonical ordered insert chain interleaving JMC SIGNAL DSP and VST3 plugins (LIVE-01). */
  inserts?: ChannelInsertItem[];
  dspChain?: SignalDspSlot[];
  vstInserts?: VstPluginSlot[];
  vstiInstrument?: VstPluginSlot | null;
  busId?: string; // 'master' by default, or MixBusConfig.id
  auxSends?: AuxSendConfig[];
  sidechainSourceTrackId?: number | null;
  phaseInvertL?: boolean;
  phaseInvertR?: boolean;
  stereoWidth?: number; // 0..200 (100 = normal)
  physicalOutputPair?: string;
  inputMonitorEnabled?: boolean;
  /** Independent live input monitoring mode: off | on | auto (LIVE-03). */
  monitorMode?: 'off' | 'on' | 'auto';
  /** Per-track physical MIDI input routing (LIVE-04). 'all' = All active inputs, null/'' = None. */
  midiInputDeviceId?: string | null;
  midiInputChannel?: number; // 0 = Omni, 1..16
  /** U01: Outbound MIDI channel to VSTi: 0 = preserve original SMF/controller channel, 1..16 = explicit remap. */
  midiOutputChannel?: number;
  /** U01: Non-destructive drum pitch map preset ('none' | 'gm' | 'ezdrummer' | 'custom'). */
  midiDrumMap?: 'none' | 'gm' | 'ezdrummer' | 'custom';
  /** U01: Explicit VST3 output bus bitmask (default 1 = main stereo bus 0). */
  vstiOutputBusMask?: number;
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
  videoCalibrationDeviceId?: string;
  syncOffsetMs: number; // -500 to +500 ms
  gateEnabled: boolean; // Per-channel 85Hz HPF + smooth real-time noise gate
  compEnabled: boolean; // Per-channel dynamics compressor
}

export type ExportResolution = '480p' | '720p' | '1080p' | '1440p' | '4k';

export type ExportQualityPreset = 'low' | 'standard' | 'high' | 'studio';

export type ExportFps = 24 | 30 | 60;

export type ExportFormat = 'webm_vp9' | 'webm_vp8' | 'mp4';

export type ExportAudioFormat = 'wav_16' | 'wav_24' | 'wav_32f' | 'flac' | 'mid';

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
  audioFormat?: ExportAudioFormat;
  realtimePluginRender?: boolean;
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
  automationLanes?: AutomationLane[];
  midiClip?: MidiTrackClip;
  proxyVideoUrl?: string | null;
  pagedPcmSessionId?: string | null;
  frozenStemBuffer?: AudioBuffer | null;
  isFrozen?: boolean;
  linkedCameraSlot?: number | null;
  inputRoute?: { deviceId: string; leftChannel: number; rightChannel: number; mono: boolean } | null;
  armedForMultiRecord?: boolean;
  audioOnly?: boolean;
  isInstrumentTrack?: boolean;
  startSec?: number;

  id: number;           // 0..7 cameras, 8+ audio/MIDI/VSTi channels
  name: string;
  accentColor: string;
  mirrored: boolean;
  fitMode: 'cover' | 'contain';
  zoom: number;         // 1.0, 1.25, 1.5
  blob: Blob | null;
  videoUrl: string | null;
  nativeVstiWav?: Blob;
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
  inserts?: ChannelInsertItem[];
  dspChain?: SignalDspSlot[];
  vstInserts?: VstPluginSlot[];
  buses?: MixBusConfig[];
  volume: number;             // 0 to 100 (80 = 0 dB)
  reverbRoom: ReverbRoomType;
  compressorEnabled: boolean;
}

export type CountInMode = 'countdown_321' | '1_bar' | '2_bars' | 'off';

export interface MetronomeSettings {
  enabled: boolean;
  bpm: number;                // 40 to 240
  timeSignature: TimeSignature;
  barOneTimeSignature?: TimeSignature | null; // Optional variable meter e.g. 3/4 bar 1 -> 4/4 bars 2+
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
  videoLatencyByDeviceMs?: Record<string, number>;
  videoWidthIdeal?: number;
  videoHeightIdeal?: number;
  videoFpsIdeal?: number;
  audioDriverBackend?: 'webaudio' | 'wasapi_shared' | 'wasapi_exclusive' | 'asio' | 'synthetic';
  nativeAudioDeviceId?: string;
  nativeOutputDeviceId?: string;
  mainOutputPairLeft?: number;
  mainOutputPairRight?: number;
  sampleRatePreferred?: number;
  bufferSizeSamples?: number;
  nativeArmedChannels?: number[];
  nativeFormat?: 'float32' | 'pcm24';
  audioInputDeviceId: string;
  audioOutputDeviceId: string;
  channelMode: InputChannelMode;
  musicMode: boolean;         // true = echoCancellation/noiseSuppression/autoGainControl all false
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  feedbackProtection?: boolean;
  /** U02: Contextual low-latency monitoring mode (reversibly bypasses high-latency/lookahead FX during REC/mon). */
  lowLatencyMode?: boolean;
  /** U02: User-declared hardware direct monitoring (e.g., UMC1820 Mix knob) to warn against double-monitoring echo. */
  hardwareDirectMonitor?: boolean;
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
    dspChain: [
      { id: 'jmc-ch-eq', type: 'parametric_eq', enabled: false, dryWet: 100, params: { lowFreq: 100, lowGain: 0, midFreq: 1200, midGain: 0, midQ: 1.2, highFreq: 8000, highGain: 0 }, activeSlotAB: 'A', latencySamples: 0 },
      { id: 'jmc-ch-comp', type: 'compressor', enabled: false, dryWet: 100, params: { threshold: -18, ratio: 4, attackMs: 10, releaseMs: 150, makeupDb: 0 }, activeSlotAB: 'A', latencySamples: 0 },
      { id: 'jmc-ch-reverb', type: 'reverb', enabled: false, dryWet: 25, params: { roomSize: 0.6, damping: 0.45, preDelayMs: 12 }, activeSlotAB: 'A', latencySamples: 0 },
      { id: 'jmc-ch-delay', type: 'delay', enabled: false, dryWet: 25, params: { timeMs: 320, feedback: 0.35, pingPong: 1, toneHz: 6000 }, activeSlotAB: 'A', latencySamples: 0 },
      { id: 'jmc-ch-gate', type: 'noise_gate', enabled: false, dryWet: 100, params: { threshold: -42, rangeDb: -60, attackMs: 2, releaseMs: 80 }, activeSlotAB: 'A', latencySamples: 0 },
      { id: 'jmc-ch-deesser', type: 'de_esser', enabled: false, dryWet: 100, params: { freq: 6500, threshold: -20, amount: 6 }, activeSlotAB: 'A', latencySamples: 0 },
      { id: 'jmc-ch-limiter', type: 'limiter', enabled: false, dryWet: 100, params: { ceilingDb: -1.0, driveDb: 0, releaseMs: 60 }, activeSlotAB: 'A', latencySamples: 64 },
    ],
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
