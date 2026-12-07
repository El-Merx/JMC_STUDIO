import type { RehearsalTick } from '../utils/rehearsalCountIn';
import {readAudioPrecision,precisionContextOptions,setAudioTarget,scheduleTransportEnvelope,TRANSPORT_FADE_SEC} from './audioPrecision';
import {actualChannels} from "../utils/desktopU1.mjs";
import {buildPairedMetricGrid,midiMeterAt,type MeterBeatGrid} from '../utils/tempoAnalysis';
import {countInPhase} from '../utils/avAlign';
import { jmcResolveFx, jmcApplyNativeFx, jmcCreatePeak, jmcGateTarget, jmcCreatePeakGuard, jmcApplyPeakGuard, jmcReadFxAnalysis, type NativeFxSettings } from './nativeFx';
import { renderMixOfflineAsync, type OfflineTrackSource } from './offlineMixRenderer';
import { processVstChainViaHost, renderVstiTrackViaHost } from './vstGraphBridge';
import type { SignalMeterSnapshot } from './lufsCorrelationMeter';
import type {
  ChannelMixSettings,
  CountInState,
  InputChannelMode,
  MasterSettings,
  MetronomeSettings,
  MixBusConfig,
  ReverbRoomType,
  SignalDspSlot,
  VstPluginSlot,
} from '../types/studio';
import {
  clamp,
  computeMetronomeTimings,
  faderToGain,
  generateImpulseResponseSamples,
} from '../utils/audioMath';
import { configurePanInput } from './panRouting';
import {sessionPlaybackPlan,audibleClock} from '../utils/sessionPlayback';
import { stitchAndTrimPcmChunks, type PcmChunk } from '../utils/pcmBuffer';
import {
  detectPulseLatencyMs,
  type PulseCalibrationResult,
} from '../utils/latencyCalibrator';

interface TrackGraph {
  trackId: number;
  source: MediaElementAudioSourceNode | null;
  videoEl: HTMLVideoElement | null;
  activeBufferSource: AudioBufferSourceNode | null;
  activeEnvelope?: GainNode;
  gateWorklet?: AudioWorkletNode;
  gateConfig?: string;
  inputNode: GainNode;
  highPassFilter: BiquadFilterNode;
  preGateAnalyser: AnalyserNode;
  preGateData: Float32Array<ArrayBuffer>;
  gateGain: GainNode;
  gateEnabled: boolean;
  trackComp: DynamicsCompressorNode;
  trackCompWet: GainNode;
  trackCompDry: GainNode;
  lowEQ: BiquadFilterNode;
  jmcLowMid: BiquadFilterNode;
  jmcHighMid: BiquadFilterNode;
  jmcNativeFx: NativeFxSettings;
  jmcSpectrum?: AnalyserNode;
  midEQ: BiquadFilterNode;
  highEQ: BiquadFilterNode;
  panner: StereoPannerNode;
  channelGain: GainNode;
  dryGain: GainNode;
  reverbSend: GainNode;
  analyser: AnalyserNode;
  analyserData: Float32Array<ArrayBuffer>;
}

export interface StereoMeterReading {
  left: number;   // 0..1 normalized meter level
  right: number;  // 0..1 normalized meter level
  peakDb: number; // approximate dBFS
  clipping: boolean;
}

interface AudioContextWithSink extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

export class StudioAudioEngine {
  private ctx: AudioContextWithSink | null = null;
  private audioWarmedUp = false;
  private precision=readAudioPrecision();
  public getAudioPrecision(){return {...this.precision};}
  private precisionReady=false;
  private precisionLoading:Promise<void>|null=null;
  private precisionError:string|null=null;
  private masterMeter:AudioWorkletNode|null=null;
  private masterMeterSink:GainNode|null=null;
  private masterSignalStats:{frames:number;peak:number;overs:number;invalid:number}|null=null;
  private lastMasterExport:{peak:number;overs:number}|null=null;
  private captureStats:{droppedFrames:number;emptyInputFrames:number;suspectZeroRuns:number;flushAcknowledged:boolean}|null=null;
  private lastCaptureEngine:'AudioWorklet'|'ScriptProcessor'|null=null;
  private nativeUnifiedEngineActive = false;

  /**
   * Fase 4: When the native C++ ASIO/WASAPI unified engine is active, mute/disable
   * parallel WebAudio mixing to prevent dual clocks and double audio output.
   */
  public setNativeUnifiedEngineActive(active: boolean): void {
    this.nativeUnifiedEngineActive = Boolean(active);
    if (this.ctx && this.musicMonitorGate) {
      const now = this.ctx.currentTime;
      setAudioTarget(this.musicMonitorGate.gain, this.nativeUnifiedEngineActive ? 0 : 1, now);
    }
  }

  public isNativeUnifiedEngineActive(): boolean {
    return this.nativeUnifiedEngineActive;
  }
  private captureSequence=0;
  private captureMissingBlocks=0;
  private inputPostSplitter:ChannelSplitterNode|null=null;
  private mediaElementSources = new WeakMap<HTMLVideoElement, MediaElementAudioSourceNode>();
  private trackGraphs = new Map<number, TrackGraph>();

  // Master bus nodes
  private masterSumGain: GainNode | null = null;
  private reverbConvolver: ConvolverNode | null = null;
  private reverbReturnGain: GainNode | null = null;
  private compressorNode: DynamicsCompressorNode | null = null;
  private compWetGain: GainNode | null = null;
  private compDryGain: GainNode | null = null;
  private masterGain: GainNode | null = null;
  private jmcMasterFader: GainNode | null = null;
  private jmcPeakGuard: ReturnType<typeof jmcCreatePeakGuard> | null = null;
  private jmcMasterSpectrum: AnalyserNode | null = null;
  private masterSplitter: ChannelSplitterNode | null = null;
  private masterAnalyserL: AnalyserNode | null = null;
  private masterAnalyserR: AnalyserNode | null = null;
  private masterDataL = new Float32Array(256);
  private masterDataR = new Float32Array(256);
  private exportDestination: MediaStreamAudioDestinationNode | null = null;
  // One physical monitoring endpoint shared by backing tracks and the metronome.
  // The export bus stays separate so the click is never baked into the final mix.
  private monitorBusGain: GainNode | null = null;
  private musicMonitorGate: GainNode | null = null;

  // Export silent keep-alive oscillator (prevents Chromium MediaRecorder muxer stall on silence)
  private exportKeepAliveOsc: OscillatorNode | null = null;
  private exportKeepAliveGain: GainNode | null = null;

  // Input hardware monitoring & mono/stereo routing (never connected to speakers)
  private inputSource: MediaStreamAudioSourceNode | null = null;
  private inputSplitter: ChannelSplitterNode | null = null;
  private inputMerger: ChannelMergerNode | null = null;
  private inputLeftGainA: GainNode | null = null;
  private inputLeftGainB: GainNode | null = null;
  private inputRightGainA: GainNode | null = null;
  private inputRightGainB: GainNode | null = null;
  private inputAnalyserL: AnalyserNode | null = null;
  private inputAnalyserR: AnalyserNode | null = null;
  private inputDataL = new Float32Array(256);
  private inputDataR = new Float32Array(256);
  private recordDestination: MediaStreamAudioDestinationNode | null = null;
  private currentChannelMode: InputChannelMode = 'stereo';
  // S10: Live vocal/audio monitoring (mutually exclusive direct WebAudio vs VST3 host tap; dry recording always pre-FX)
  private inputMonitorPanner: StereoPannerNode | null = null;
  private inputMonitorGain: GainNode | null = null;
  private inputMonitorTapNode: ScriptProcessorNode | null = null;
  private inputMonitorTapSink: GainNode | null = null;
  private inputMonitorConfig: {
    mode: 'off' | 'direct' | 'vst3';
    gain: number;
    pan: number;
    trackId: number | null;
    onBlock?: (trackId: number, left: Float32Array, right: Float32Array) => void;
  } = { mode: 'off', gain: 0, pan: 0, trackId: null };

  // Live raw PCM capture nodes (attached ONLY during recording for sample-accurate overdub)
  private pcmCaptureNode: ScriptProcessorNode | null = null;
  private pcmCaptureWorkletNode: AudioWorkletNode | null = null;
  private pcmSilentSink: GainNode | null = null;
  private pcmWorkletReady = false;
  private pcmWorkletLoadPromise: Promise<boolean> | null = null;
  private pcmFlushing = false;
  private pcmFlushResolver: (() => void) | null = null;
  private pcmChunks: PcmChunk[] = [];
  private pcmCapturing = false;

  // High-precision Web Audio lookahead metronome
  private metroGain: GainNode | null = null;
  private metroTimerId: number | null = null;
  private metroRunning = false;
  private metroScheduledClicks = new Map<OscillatorNode,number>();
  private metroNextNoteTime = 0;
  private metroCurrentBeatIndex = 0;
  private metroBeatGridSec: readonly number[] | null = null;
  private metroGridIndex = 0;
  private metroGridAnchorAudioTime = 0;
  private metroGridOffsetSec = 0;
  private metroSettings: MetronomeSettings = {
    enabled: true,
    bpm: 110,
    timeSignature: '4/4',
    volume: 70,
    countInBars: 1,
    countInMode: '1_bar',
    countInSound: true,
    followReferenceTempo: false,
  };
  private visualTimers = new Set<number>();
  private visualTimeout(callback:()=>void, delay:number):number {
    const id=window.setTimeout(()=>{this.visualTimers.delete(id);callback();},delay);
    this.visualTimers.add(id);return id;
  }
  private currentReverbRoom: ReverbRoomType = 'small_room';
  private gateLoopTimerId: number | null = null;

  public ensureContext(): AudioContextWithSink {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      try{this.ctx = new AudioCtx(precisionContextOptions(this.precision)) as AudioContextWithSink;}catch(e){this.precisionError='Configuración solicitada rechazada; usando formato automático: '+String(e);this.ctx=new AudioCtx({latencyHint:.04}) as AudioContextWithSink;}
      this.buildMasterBus(this.ctx);
      void this.preparePrecision(this.ctx);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  public async ensureContextAsync(): Promise<AudioContextWithSink> {
    const ctx = this.ensureContext();
    const wasSuspended = ctx.state === 'suspended';
    if (wasSuspended) {
      try {
        await ctx.resume();
      } catch {
        // Ignore resume rejection outside user gesture
      }
    }

    // Play a tiny silent 20ms pulse once to wake OS audio drivers (WASAPI/CoreAudio)
    // so the very first metronome count-in click is never clipped or swallowed.
    if (!this.audioWarmedUp && ctx.state === 'running') {
      try {
        const silentBuf = ctx.createBuffer(1, Math.max(128, Math.floor(ctx.sampleRate * 0.02)), ctx.sampleRate);
        const src = ctx.createBufferSource();
        src.buffer = silentBuf;
        src.connect(ctx.destination);
        src.start(ctx.currentTime);
        this.audioWarmedUp = true;
      } catch {
        // Ignore warm-up error
      }
    }

    if (wasSuspended) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 40));
    }

    // Load the real-time capture processor before recording starts. Browsers without
    // AudioWorklet transparently use the ScriptProcessor compatibility path.
    await this.preparePcmCaptureWorklet(ctx);
    await this.preparePrecision(ctx);
    return ctx;
  }

  private preparePrecision(ctx:AudioContext):Promise<void>{
    if(this.precisionLoading)return this.precisionLoading;
    if(!ctx.audioWorklet){this.precisionError='AudioWorklet DSP no disponible';return Promise.resolve();}
    this.precisionLoading=ctx.audioWorklet.addModule(new URL('./precision-dsp-worklet.js',import.meta.url)).then(()=>{
      this.precisionReady=true;
      for(const g of this.trackGraphs.values())this.installGate(g);
      if(this.masterGain&&!this.masterMeter){const node=new AudioWorkletNode(ctx,'atlas-meter',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1],channelCount:2,channelCountMode:'explicit'});const sink=ctx.createGain();sink.gain.value=0;node.port.onmessage=({data})=>{this.masterSignalStats=data;};node.onprocessorerror=()=>{this.precisionError='Falló medición continua';this.masterSignalStats=null;};this.masterGain.connect(node);node.connect(sink);sink.connect(ctx.destination);this.masterMeter=node;this.masterMeterSink=sink;}
      this.ensureGateLoop();
    }).catch(e=>{this.precisionError='DSP de precisión no disponible: '+String(e);this.precisionLoading=null;});return this.precisionLoading;
  }
  private installGate(g:TrackGraph):void{
    if(!this.ctx||!this.precisionReady||g.gateWorklet)return;
    try{const node=new AudioWorkletNode(this.ctx,'atlas-gate',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[2],channelCount:2,channelCountMode:'explicit'});
      node.onprocessorerror=()=>{try{g.preGateAnalyser.disconnect(node);node.disconnect();node.port.close();g.preGateAnalyser.connect(g.gateGain);}catch{}g.gateWorklet=undefined;g.gateConfig=undefined;this.precisionError='Gate DSP falló; modo de compatibilidad';this.ensureGateLoop();};
      g.preGateAnalyser.disconnect(g.gateGain);g.preGateAnalyser.connect(node);node.connect(g.gateGain);g.gateWorklet=node;setAudioTarget(g.gateGain.gain,1,this.ctx.currentTime,.015);this.sendGate(g);
    }catch(e){this.precisionError='Gate DSP: '+String(e);try{g.preGateAnalyser.connect(g.gateGain);}catch{}}
  }
  private sendGate(g:TrackGraph):void{if(!g.gateWorklet)return;const f=g.jmcNativeFx,p={type:'gate',enabled:g.gateEnabled,threshold:f.gateThresholdDb,floor:f.gateFloorDb,attack:f.gateAttackMs,release:f.gateReleaseMs};const key=JSON.stringify(p);if(key!==g.gateConfig){g.gateWorklet.port.postMessage(p);g.gateConfig=key;}}
  public resetPrecisionMeters():void{this.masterSignalStats=null;this.masterMeter?.port.postMessage({type:'reset'});}
  private lastPcmIntegrity: {gapSamples:number;overlapSamples:number;sampleRate:number}|null=null;
  private masterCaptureReady:Promise<void>|null=null;
  public readDiagnostics(){const c=this.ctx;const ms=(n:unknown)=>typeof n==='number'&&Number.isFinite(n)?Math.round(n*100000)/100:null;return {state:c?.state??'no iniciado',sampleRate:c?.sampleRate??null,baseLatencyMs:ms(c?.baseLatency),outputLatencyMs:ms(c?.outputLatency),audioClockSec:c?.currentTime??null,pcm:this.getPcmCaptureEngine(),lastCaptureEngine:this.lastCaptureEngine,lastPcmIntegrity:this.lastPcmIntegrity,captureStats:this.captureStats,captureMissingBlocks:this.captureMissingBlocks,masterSignalStats:this.masterSignalStats,lastMasterExport:this.lastMasterExport,precision:this.precision,precisionError:this.precisionError,gateDSP:[...this.trackGraphs.values()].filter(g=>g.gateEnabled&&!g.gateWorklet).length?'compatibilidad':this.precisionReady?'AudioWorklet':'no disponible',inputSettings:this.inputSource?.mediaStream.getAudioTracks().map(t=>{const a=t.getSettings();return {sampleRate:a.sampleRate??null,channelCount:a.channelCount??null,echoCancellation:a.echoCancellation??null,noiseSuppression:a.noiseSuppression??null,autoGainControl:a.autoGainControl??null};})??[],playbackStats:(()=>{try{const stats=(c as any)?.playbackStats;return stats?.toJSON?.()??(stats?{underrunCount:stats.underrunCount??stats.underrunEvents??null,underrunDuration:stats.underrunDuration??null,totalDuration:stats.totalDuration??null}:null);}catch{return null;}})(),metroRunning:this.metroRunning,queuedClicks:this.metroScheduledClicks.size,inputTracks:this.inputSource?.mediaStream?.getAudioTracks().length??0,metroGridBeats:this.metroBeatGridSec?.length??0};}
  public getAudioCurrentTime(): number {
    return this.ctx ? this.ctx.currentTime : performance.now() / 1000;
  }

  public getAudibleAudioTime(): number {
    const c=this.ctx;if(!c)return this.getAudioCurrentTime();let stamp:AudioTimestamp|undefined;try{stamp=c.getOutputTimestamp?.();}catch{}
    return audibleClock(c.currentTime,performance.now(),stamp&&stamp.contextTime!==undefined&&stamp.performanceTime!==undefined?{contextTime:stamp.contextTime,performanceTime:stamp.performanceTime}:undefined,this.getHardwareOutputLatencySec());
  }

  public getHardwareOutputLatencySec(): number {
    if (!this.ctx) return 0;
    const base = Number.isFinite(this.ctx.baseLatency) ? this.ctx.baseLatency : 0;
    const out =
      'outputLatency' in this.ctx &&
      Number.isFinite((this.ctx as AudioContext & { outputLatency?: number }).outputLatency)
        ? ((this.ctx as AudioContext & { outputLatency?: number }).outputLatency ?? 0)
        : 0;
    return Math.max(0, base + out);
  }

  private buildMasterBus(ctx: AudioContext): void {
    this.masterSumGain = ctx.createGain();
    this.masterSumGain.gain.value = 10**(this.precision.headroom/20);

    // Shared mathematical Reverb Convolver
    this.reverbConvolver = ctx.createConvolver();
    this.reverbReturnGain = ctx.createGain();
    this.reverbReturnGain.gain.value = 0.85;
    this.loadImpulseResponse(this.currentReverbRoom);
    this.reverbConvolver.connect(this.reverbReturnGain);
    this.reverbReturnGain.connect(this.masterSumGain);

    // Master Soft Compressor with click-free wet/bypass crossfade
    this.compressorNode = ctx.createDynamicsCompressor();
    this.compressorNode.threshold.value = -14;
    this.compressorNode.knee.value = 18;
    this.compressorNode.ratio.value = 3.5;
    this.compressorNode.attack.value = 0.008;
    this.compressorNode.release.value = 0.18;

    this.compWetGain = ctx.createGain();
    this.compWetGain.gain.value = 1;
    this.compDryGain = ctx.createGain();
    this.compDryGain.gain.value = 0;

    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = 1;
    this.jmcMasterFader = ctx.createGain();
    this.jmcMasterFader.gain.value = faderToGain(80);
    this.jmcPeakGuard = jmcCreatePeakGuard(ctx,this.jmcMasterFader,this.masterGain);

    // Parallel bypass routing for compressor
    this.masterSumGain.connect(this.compressorNode);
    this.compressorNode.connect(this.compWetGain);
    this.compWetGain.connect(this.jmcMasterFader);

    this.masterSumGain.connect(this.compDryGain);
    this.compDryGain.connect(this.jmcMasterFader);

    // Stereo Master Analysers
    this.masterSplitter = ctx.createChannelSplitter(2);
    this.masterAnalyserL = ctx.createAnalyser();
    this.masterAnalyserR = ctx.createAnalyser();
    this.masterAnalyserL.fftSize = 256;
    this.masterAnalyserR.fftSize = 256;
    this.masterGain.connect(this.masterSplitter);
    this.masterSplitter.connect(this.masterAnalyserL, 0);
    this.masterSplitter.connect(this.masterAnalyserR, 1);

    // Export and monitoring are deliberately separate. The click shares the same
    // final monitoring node as the music, but is never connected to the export bus.
    this.exportDestination = ctx.createMediaStreamDestination();
    this.masterGain.connect(this.exportDestination);

    this.monitorBusGain = ctx.createGain();
    this.monitorBusGain.gain.value = 1;
    this.monitorBusGain.connect(ctx.destination);
    // Only the listening output is gated; the export/analysis master must remain intact.
    this.musicMonitorGate = ctx.createGain();
    this.musicMonitorGate.gain.value = this.nativeUnifiedEngineActive ? 0 : 1;
    this.masterGain.connect(this.musicMonitorGate);
    this.musicMonitorGate.connect(this.monitorBusGain);

    this.metroGain = ctx.createGain();
    this.metroGain.gain.value = faderToGain(this.metroSettings.volume) * 0.65;
    this.metroGain.connect(this.monitorBusGain);
  }

  public loadImpulseResponse(roomType: ReverbRoomType): void {
    this.currentReverbRoom = roomType;
    if (!this.ctx || !this.reverbConvolver) return;
    const ir = generateImpulseResponseSamples(this.ctx.sampleRate, roomType);
    const buffer = this.ctx.createBuffer(2, ir.length, this.ctx.sampleRate);
    buffer.copyToChannel(new Float32Array(ir.left), 0);
    buffer.copyToChannel(new Float32Array(ir.right), 1);
    this.reverbConvolver.buffer = buffer;
  }

  private lastMasterSettings: MasterSettings | null = null;
  private signalMixSource: AudioBufferSourceNode | null = null;
  private signalMixEnvelope: GainNode | null = null;

  public updateMasterSettings(settings: MasterSettings): void {
    this.lastMasterSettings = settings;
    if (settings.reverbRoom !== this.currentReverbRoom) {
      this.loadImpulseResponse(settings.reverbRoom);
    }
    if (!this.ctx || !this.masterGain || !this.compWetGain || !this.compDryGain) return;
    const now = this.ctx.currentTime;
    if(this.jmcMasterFader)setAudioTarget(this.jmcMasterFader.gain,faderToGain(settings.volume),now,.015);
    if(this.jmcPeakGuard) jmcApplyPeakGuard(this.jmcPeakGuard,settings.nativeFx,now);
    setAudioTarget(this.compWetGain.gain,settings.compressorEnabled ? 1 : 0, now, 0.02);
    setAudioTarget(this.compDryGain.gain,settings.compressorEnabled ? 0 : 1, now, 0.02);
  }

  public readNativeFxAnalysis(trackId: number | null) {
    const graph=trackId===null?null:this.trackGraphs.get(trackId);
    const output=trackId===null?this.masterGain:graph?.channelGain??null;
    const result=jmcReadFxAnalysis(this.ctx,graph,output,this.jmcMasterSpectrum);
    this.jmcMasterSpectrum=result.masterAnalyser;
    return {...result,reduction:trackId===null?this.getCompressorReductionDb():result.reduction};
  }

  public getCompressorReductionDb(): number {
    if (!this.compressorNode) return 0;
    return this.compressorNode.reduction || 0;
  }

  public supportsSetSinkId(): boolean {
    if (typeof AudioContext === 'undefined') return false;
    return 'setSinkId' in AudioContext.prototype;
  }

  public async setAudioOutputDevice(deviceId: string): Promise<boolean> {
    const ctx = this.ensureContext();
    if (typeof ctx.setSinkId === 'function') {
      try {
        await ctx.setSinkId(deviceId);
        return true;
      } catch {
        return false;
      }
    }
    return !deviceId;
  }

  private getOrCreateTrackGraph(trackId: number): TrackGraph {
    const ctx = this.ensureContext();
    let graph = this.trackGraphs.get(trackId);
    if (graph) return graph;

    const inputNode = ctx.createGain();
    inputNode.gain.value = 1.0;

    // 85 Hz High-pass rumble cut (bypassed at 10 Hz when gate is off)
    const highPassFilter = ctx.createBiquadFilter();
    highPassFilter.type = 'highpass';
    highPassFilter.frequency.value = 10;
    highPassFilter.Q.value = 0.7;

    const preGateAnalyser = ctx.createAnalyser();
    preGateAnalyser.fftSize = 256;

    const gateGain = ctx.createGain();
    gateGain.gain.value = 1.0;

    // Per-channel soft dynamics compressor with parallel wet/dry bypass
    const trackComp = ctx.createDynamicsCompressor();
    trackComp.threshold.value = -20;
    trackComp.knee.value = 14;
    trackComp.ratio.value = 4.0;
    trackComp.attack.value = 0.005;
    trackComp.release.value = 0.14;

    const trackCompWet = ctx.createGain();
    trackCompWet.gain.value = 0;
    const trackCompDry = ctx.createGain();
    trackCompDry.gain.value = 1;

    const lowEQ = ctx.createBiquadFilter();
    lowEQ.type = 'lowshelf';
    lowEQ.frequency.value = 120;
    lowEQ.gain.value = 0;

    const midEQ = ctx.createBiquadFilter();
    midEQ.type = 'peaking';
    midEQ.frequency.value = 1000;
    midEQ.Q.value = 1.0;
    midEQ.gain.value = 0;

    const highEQ = ctx.createBiquadFilter();
    highEQ.type = 'highshelf';
    highEQ.frequency.value = 6000;
    highEQ.gain.value = 0;

    const panner = ctx.createStereoPanner();
    configurePanInput(panner);
    panner.pan.value = 0;

    const channelGain = ctx.createGain();
    channelGain.gain.value = faderToGain(80);

    const dryGain = ctx.createGain();
    dryGain.gain.value = 1.0;

    const reverbSend = ctx.createGain();
    reverbSend.gain.value = 0.15;

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;

    // Chain: inputNode -> highPass -> preGateAnalyser -> gateGain -> [comp wet/dry] -> 3-band EQ -> panner -> channelGain -> analyser
    inputNode.connect(highPassFilter);
    highPassFilter.connect(preGateAnalyser);
    preGateAnalyser.connect(gateGain);

    gateGain.connect(trackComp);
    trackComp.connect(trackCompWet);
    trackCompWet.connect(lowEQ);

    gateGain.connect(trackCompDry);
    trackCompDry.connect(lowEQ);

    const jmcLowMid=jmcCreatePeak(ctx,350), jmcHighMid=jmcCreatePeak(ctx,3200);
    lowEQ.connect(jmcLowMid);
    jmcLowMid.connect(midEQ);
    midEQ.connect(jmcHighMid);
    jmcHighMid.connect(highEQ);
    highEQ.connect(panner);
    panner.connect(channelGain);
    channelGain.connect(analyser);

    // Split to Dry Master and Wet Reverb Bus
    channelGain.connect(dryGain);
    if (this.masterSumGain) {
      dryGain.connect(this.masterSumGain);
    }

    channelGain.connect(reverbSend);
    if (this.reverbConvolver) {
      reverbSend.connect(this.reverbConvolver);
    }

    graph = {
      trackId,
      source: null,
      videoEl: null,
      activeBufferSource: null,
      inputNode,
      highPassFilter,
      preGateAnalyser,
      preGateData: new Float32Array(256),
      gateGain,
      gateEnabled: false,
      trackComp,
      trackCompWet,
      trackCompDry,
      lowEQ, jmcLowMid, jmcHighMid, jmcNativeFx:jmcResolveFx({}),
      midEQ,
      highEQ,
      panner,
      channelGain,
      dryGain,
      reverbSend,
      analyser,
      analyserData: new Float32Array(256),
    };

    this.trackGraphs.set(trackId, graph);
    this.installGate(graph);
    return graph;
  }

  private ensureGateLoop(): void {
    let anyEnabled = false;
    for (const graph of this.trackGraphs.values()) {
      if (graph.gateEnabled && !graph.gateWorklet) {
        anyEnabled = true;
        break;
      }
    }

    if (!anyEnabled) {
      if (this.gateLoopTimerId !== null) {
        window.clearInterval(this.gateLoopTimerId);
        this.gateLoopTimerId = null;
      }
      return;
    }

    if (this.gateLoopTimerId !== null) return;

    this.gateLoopTimerId = window.setInterval(() => {
      if (!this.ctx) return;
      const now = this.ctx.currentTime;
      for (const graph of this.trackGraphs.values()) {
        if (!graph.gateEnabled || graph.gateWorklet) continue;
        graph.preGateAnalyser.getFloatTimeDomainData(graph.preGateData);
        let sumSq = 0;
        for (let i = 0; i < graph.preGateData.length; i++) {
          const s = graph.preGateData[i];
          sumSq += s * s;
        }
        const rms = Math.sqrt(sumSq / graph.preGateData.length);
        // Open smoothly above -44 dBFS (~0.0063), gently attenuate room floor down to -30 dB (~0.03)
        const target=jmcGateTarget(rms,graph.jmcNativeFx);
        setAudioTarget(graph.gateGain.gain,target.gain,now,target.time);
      }
    }, 25);
  }

  /**
   * Attaches a track's HTMLVideoElement to its Web Audio DSP channel strip
   * (used as fallback when a video has no decoded AudioBuffer).
   */
  public attachVideoElement(trackId: number, videoEl: HTMLVideoElement): void {
    const ctx = this.ensureContext();
    const graph = this.getOrCreateTrackGraph(trackId);

    if (graph.videoEl === videoEl && graph.source) {
      return;
    }

    if (graph.source) {
      try {
        graph.source.disconnect();
      } catch {
        // Ignore already disconnected
      }
    }

    let source = this.mediaElementSources.get(videoEl);
    if (!source) {
      source = ctx.createMediaElementSource(videoEl);
      this.mediaElementSources.set(videoEl, source);
    }

    source.connect(graph.inputNode);
    graph.source = source;
    graph.videoEl = videoEl;
  }

  /**
   * Sample-accurate AudioBuffer playback routed through the track's full DSP strip
   * (HPF + Noise Gate, Track Compressor, 3-band EQ, StereoPanner, Fader, Mute/Solo, Reverb Send, VU Meter, Master & Export).
   */
  public detachVideoElement(trackId:number, videoEl:HTMLVideoElement):void {
    const graph=this.trackGraphs.get(trackId);
    if(graph?.videoEl!==videoEl)return;
    try{graph.source?.disconnect();}catch{}
    graph.source=null;graph.videoEl=null;
  }

  public startTrackBuffer(
    trackId: number,
    buffer: AudioBuffer,
    whenAudioTime: number,
    offsetSec: number = 0
  ): void {
    const ctx = this.ensureContext();
    const graph = this.getOrCreateTrackGraph(trackId);
    this.stopTrackBuffer(trackId);
    if(graph.videoEl){graph.videoEl.muted=true;this.detachVideoElement(trackId,graph.videoEl);}

    const safeOffset = Math.max(0, offsetSec);
    if (safeOffset >= buffer.duration - 0.01) {
      return;
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const envelope=ctx.createGain();
    src.connect(envelope);envelope.connect(graph.inputNode);
    graph.activeBufferSource = src;graph.activeEnvelope=envelope;

    src.onended = () => {
      if (graph.activeBufferSource === src) {
        graph.activeBufferSource = null;graph.activeEnvelope=undefined;
      }
      try {
        src.disconnect();envelope.disconnect();
      } catch {
        // Ignore
      }
    };

    const startAt = Math.max(ctx.currentTime, whenAudioTime);
    scheduleTransportEnvelope(envelope.gain,startAt,buffer.duration-safeOffset);
    src.start(startAt, safeOffset);
  }

  public stopTrackBuffer(trackId: number): void {
    const graph = this.trackGraphs.get(trackId);
    if (!graph?.activeBufferSource) return;
    const src = graph.activeBufferSource;
    const env=graph.activeEnvelope;graph.activeBufferSource = null;graph.activeEnvelope=undefined;
    try {
      if(env&&this.ctx){const now=this.ctx.currentTime;const p=env.gain;if(typeof p.cancelAndHoldAtTime==='function')p.cancelAndHoldAtTime(now);else{const v=p.value;p.cancelScheduledValues(now);p.setValueAtTime(v,now);}p.linearRampToValueAtTime(0,now+TRANSPORT_FADE_SEC);src.stop(now+TRANSPORT_FADE_SEC);}
      else src.stop();
    } catch {
      // Ignore already stopped
    }
  }

  public releaseTrackGraph(trackId:number):void {
    const g=this.trackGraphs.get(trackId);if(!g)return;
    this.stopTrackBuffer(trackId);
    g.gateWorklet?.port.close();
    for(const node of [g.gateWorklet,g.source,g.inputNode,g.highPassFilter,g.preGateAnalyser,g.gateGain,g.trackComp,g.trackCompWet,g.trackCompDry,g.lowEQ,g.jmcLowMid,g.midEQ,g.jmcHighMid,g.highEQ,g.panner,g.channelGain,g.dryGain,g.reverbSend,g.analyser,g.jmcSpectrum]){try{node?.disconnect();}catch{}}
    this.trackGraphs.delete(trackId);this.ensureGateLoop();
  }
  public retainTrackGraphs(ids:ReadonlySet<number>):void {for(const id of this.trackGraphs.keys())if(!ids.has(id))this.releaseTrackGraph(id);}
  public stopSignalGraphPlayback(): void {
    const src = this.signalMixSource;
    const env = this.signalMixEnvelope;
    this.signalMixSource = null;
    this.signalMixEnvelope = null;
    if (!src) return;
    try {
      if (env && this.ctx) {
        const now = this.ctx.currentTime;
        const p = env.gain;
        if (typeof p.cancelAndHoldAtTime === 'function') p.cancelAndHoldAtTime(now);
        else { const v = p.value; p.cancelScheduledValues(now); p.setValueAtTime(v, now); }
        p.linearRampToValueAtTime(0, now + TRANSPORT_FADE_SEC);
        src.stop(now + TRANSPORT_FADE_SEC);
      } else {
        src.stop();
      }
    } catch { /* already stopped */ }
  }

  public stopAllTrackBuffers(): void {
    this.stopSignalGraphPlayback();
    for (const trackId of this.trackGraphs.keys()) {
      this.stopTrackBuffer(trackId);
    }
  }

  /**
   * Decodes audio from an uploaded local video or recorded blob into an AudioBuffer
   * so uploaded clips enjoy the same 0.000ms-drift sample-locked playback & export.
   */
  public async decodeAudioBlob(blob: Blob): Promise<AudioBuffer | null> {
    try {
      const ctx = await this.ensureContextAsync();
      const arrayBuffer = await blob.arrayBuffer();
      if (arrayBuffer.byteLength === 0) return null;
      // The newly allocated ArrayBuffer has no other consumer; decodeAudioData may detach it.
      const decoded = await ctx.decodeAudioData(arrayBuffer);
      return decoded;
    } catch {
      return null;
    }
  }

  public updateTrackMix(trackId: number, mix: ChannelMixSettings, isAudible: boolean): void {
    const graph = this.getOrCreateTrackGraph(trackId);
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    graph.gateEnabled = Boolean(mix.gateEnabled);
    jmcApplyNativeFx(graph,mix,now,this.ctx.sampleRate);
    this.sendGate(graph);
    if (!mix.gateEnabled) {
      setAudioTarget(graph.gateGain.gain,1.0, now, 0.02);
    }
    this.ensureGateLoop();

    setAudioTarget(graph.trackCompDry.gain,mix.compEnabled ? 0 : 1, now, 0.02);

    configurePanInput(graph.panner, mix.stereoInput === true);
    setAudioTarget(graph.panner.pan,clamp(mix.pan, -1, 1), now, 0.015);

    const targetGain = isAudible ? faderToGain(mix.volume) : 0;
    setAudioTarget(graph.channelGain.gain,targetGain, now, 0.015);

    const wetRatio = clamp(mix.reverbSend, 0, 100) / 100;
    setAudioTarget(graph.dryGain.gain,1 - wetRatio * 0.45, now, 0.02);
    setAudioTarget(graph.reverbSend.gain,wetRatio * 1.15, now, 0.02);
  }

  /**
   * Runs a 0.9s automatic loopback pulse calibration:
   * Emits a crisp 18ms 2200Hz pulse through speakers/headphones while capturing raw PCM
   * via the microphone, then measures round-trip hardware latency in milliseconds.
   */
  public async runLatencyCalibrationTest(): Promise<PulseCalibrationResult | null> {
    const ctx = await this.ensureContextAsync();
    if (!this.inputMerger) return null;

    this.cancelPcmCapture();
    const started = this.startPcmCapture();
    if (!started) return null;

    const captureStartTime = ctx.currentTime;
    const emitDelaySec = 0.22;
    const pulseTime = captureStartTime + emitDelaySec;

    // Emit crisp calibration burst directly to output speakers/headphones
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(2200, pulseTime);
    osc.frequency.exponentialRampToValueAtTime(1400, pulseTime + 0.018);

    env.gain.setValueAtTime(0.0001, pulseTime);
    env.gain.linearRampToValueAtTime(0.85, pulseTime + 0.002);
    env.gain.exponentialRampToValueAtTime(0.0001, pulseTime + 0.022);

    osc.connect(env);
    env.connect(ctx.destination);
    osc.start(pulseTime);
    osc.stop(pulseTime + 0.028);

    // Wait 0.72s total to capture baseline + pulse + echo window
    await new Promise<void>((resolve) => window.setTimeout(resolve, 720));

    const chunks = this.pcmChunks;
    this.cancelPcmCapture();
    if (chunks.length === 0) return null;

    const stitched = stitchAndTrimPcmChunks(chunks, ctx.sampleRate, captureStartTime);
    if (!stitched || stitched.left.length === 0) return null;

    // Combine L+R into mono energy array for robust detection on any mono/stereo interface
    const mono = new Float32Array(stitched.left.length);
    for (let i = 0; i < mono.length; i++) {
      mono[i] = 0.5 * (stitched.left[i] + stitched.right[i]);
    }

    const detected = detectPulseLatencyMs(mono, stitched.sampleRate, emitDelaySec, 12, 340);
    if (!detected) return null;

    // The recording path adds browser output latency separately when trimming the
    // captured input. Store only the remaining measured round-trip component here;
    // subtracting half would apply part of the output delay twice.
    const knownOutMs = Math.round(this.getHardwareOutputLatencySec() * 1000);
    const netCompMs = Math.min(300, Math.max(0, detected.latencyMs - knownOutMs));

    return {
      latencyMs: netCompMs,
      confidence: detected.confidence,
      peakAmplitude: detected.peakAmplitude,
    };
  }

  // ==================== LIVE SAMPLE-ACCURATE PCM CAPTURE ====================

  /**
   * Starts capturing uncompressed stereo PCM directly from the hardware input matrix
   * stamped on AudioContext.currentTime. Never routed to speakers (0-gain pull sink).
   */
  private async preparePcmCaptureWorklet(ctx: AudioContext): Promise<boolean> {
    if (this.pcmWorkletReady) return true;
    if (!ctx.audioWorklet) return false;
    if (!this.pcmWorkletLoadPromise) {
      this.pcmWorkletLoadPromise = ctx.audioWorklet
        .addModule(new URL('./pcm-capture-worklet.js', import.meta.url))
        .then(() => {
          this.pcmWorkletReady = true;
          return true;
        })
        .catch((error) => { this.pcmWorkletLoadPromise=null;this.precisionError='No se pudo cargar el worklet de captura: '+String(error); console.warn('ATLAS: AudioWorklet no disponible',error); return false; });
    }
    return this.pcmWorkletLoadPromise;
  }

  /**
   * Captures raw stereo PCM on the audio rendering thread when AudioWorklet is
   * available. Every block is stamped with its exact AudioContext sample frame.
   * Older browsers retain a timestamped ScriptProcessor fallback.
   */
  public startPcmCapture(): boolean {
    this.cancelPcmCapture();
    if (!this.ctx || !this.inputMerger) return false;

    const ctx = this.ctx;
    const silentSink = ctx.createGain();
    silentSink.gain.value = 0;
    this.pcmChunks = [];
    this.pcmCapturing = true;
    this.captureStats={droppedFrames:0,emptyInputFrames:0,suspectZeroRuns:0,flushAcknowledged:false};this.captureSequence=0;this.captureMissingBlocks=0;this.lastPcmIntegrity=null;

    if (this.pcmWorkletReady && typeof AudioWorkletNode !== 'undefined') {
      try {
        const worklet = new AudioWorkletNode(ctx, 'cuadra-pcm-capture', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          channelCount: 2,
          channelCountMode: 'explicit',
          channelInterpretation: 'speakers',
        });
        worklet.port.onmessage = (event: MessageEvent<{
          type: 'block' | 'flushed';
          left?: Float32Array<ArrayBuffer>;
          right?: Float32Array<ArrayBuffer>;
          startFrame?: number;
          count?: number; sequence?:number; stats?:{droppedFrames:number;emptyInputFrames:number;suspectZeroRuns:number};
        }>) => {
          const block = event.data;
          if (block?.type === 'flushed') {
            if(block.stats)this.captureStats={...block.stats,flushAcknowledged:true};
            this.pcmCapturing = false;
            this.pcmFlushing = false;
            this.pcmFlushResolver?.();
            this.pcmFlushResolver = null;
            return;
          }
          if (!this.pcmCapturing || block?.type !== 'block' || !block.left || !block.right || block.startFrame === undefined) return;
          const count=block.count??block.left.length;
          if(!Number.isInteger(count)||count<=0||count>block.left.length||count>block.right.length)return;
          if(block.sequence!==undefined){this.captureMissingBlocks+=Math.max(0,block.sequence-this.captureSequence);this.captureSequence=block.sequence+1;}
          this.pcmChunks.push({
            left: block.left.slice(0,count),
            right: block.right.slice(0,count),
            startTimeSec: block.startFrame / ctx.sampleRate,
          });
          worklet.port.postMessage({type:'recycle',left:block.left,right:block.right},[block.left.buffer,block.right.buffer]);
        };
        worklet.onprocessorerror=()=>{this.precisionError='Fallo del procesador PCM de entrada. Revisa la toma y Diagnóstico.';};
        this.inputMerger.connect(worklet);
        worklet.connect(silentSink);
        silentSink.connect(ctx.destination);
        this.pcmCaptureWorkletNode = worklet;this.lastCaptureEngine='AudioWorklet';
        this.pcmSilentSink = silentSink;
        return true;
      } catch {
        // Fall through to the compatibility implementation below.
      }
    }

    this.lastCaptureEngine='ScriptProcessor';
    console.warn('ATLAS: captura PCM en modo de compatibilidad ScriptProcessor; revisa Diagnóstico.');
    const processor = ctx.createScriptProcessor(2048, 2, 2);
    processor.onaudioprocess = (ev) => {
      if (!this.pcmCapturing) return;
      const inBuf = ev.inputBuffer;
      const len = inBuf.length;
      const leftCopy = new Float32Array(inBuf.getChannelData(0));
      const rightCopy =
        inBuf.numberOfChannels > 1
          ? new Float32Array(inBuf.getChannelData(1))
          : new Float32Array(leftCopy);

      // playbackTime is a clock timestamp, unlike callback arrival time. If the
      // browser omits it, estimate from the current audio clock as a fallback.
      const blockEndTime = Number.isFinite(ev.playbackTime)
        ? ev.playbackTime
        : ctx.currentTime;
      const startTimeSec = Math.max(0, blockEndTime - len / ctx.sampleRate);
      this.pcmChunks.push({ left: leftCopy, right: rightCopy, startTimeSec });
    };

    this.inputMerger.connect(processor);
    processor.connect(silentSink);
    silentSink.connect(ctx.destination);
    this.pcmCaptureNode = processor;
    this.pcmSilentSink = silentSink;
    return true;
  }

  /**
   * Stops PCM capture and returns a clean stereo AudioBuffer where sample 0 is aligned
   * to `targetStartAudioTimeSec` (exact Beat 1 + hardware latency compensation).
   */
  public async stopPcmCapture(targetStartAudioTimeSec: number): Promise<AudioBuffer | null> {
    if (!this.ctx) {
      this.cancelPcmCapture();
      return null;
    }

    // Ask the render thread to finish its current quantum. MessagePort ordering
    // guarantees all audio blocks arrive before the flush acknowledgement.
    const stopTimeSec = this.ctx.currentTime;
    if (this.pcmCaptureWorkletNode && this.pcmCapturing) {
      const worklet = this.pcmCaptureWorkletNode;
      this.pcmFlushing = true;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timeoutId);
          this.pcmCapturing = false;
          this.pcmFlushing = false;
          this.pcmFlushResolver = null;
          resolve();
        };
        this.pcmFlushResolver = finish;
        const timeoutId = window.setTimeout(()=>{console.warn('ATLAS: no llegó confirmación de vaciado PCM; se conservan los bloques recibidos.');finish();}, 500);
        try {
          worklet.port.postMessage({ type: 'flush' });
        } catch {
          finish();
        }
      });
    }

    const chunks = this.pcmChunks;
    const sampleRate = this.ctx.sampleRate;
    this.cancelPcmCapture();
    if (chunks.length === 0) return null;

    const stitched = stitchAndTrimPcmChunks(
      chunks,
      sampleRate,
      targetStartAudioTimeSec,
      stopTimeSec
    );
    if (!stitched || stitched.left.length === 0) return null;

    this.lastPcmIntegrity={gapSamples:stitched.gapSamples,overlapSamples:stitched.overlapSamples,sampleRate:stitched.sampleRate};
    chunks.length = 0; // stitched owns the samples now
    const audioBuffer = this.ctx.createBuffer(2, stitched.left.length, stitched.sampleRate);
    audioBuffer.getChannelData(0).set(stitched.left);
    audioBuffer.getChannelData(1).set(stitched.right);
    return audioBuffer;
  }

  public getPcmCaptureEngine(): 'AudioWorklet' | 'ScriptProcessor' | 'inactive' {
    if (this.pcmCaptureWorkletNode) return 'AudioWorklet';
    if (this.pcmCaptureNode) return 'ScriptProcessor';
    return 'inactive';
  }

  public cancelPcmCapture(): void {
    this.pcmCapturing = false;
    this.pcmFlushing = false;
    this.pcmFlushResolver = null;
    this.pcmChunks = [];
    if (this.pcmCaptureNode) {
      this.pcmCaptureNode.onaudioprocess = null;
      try { this.inputMerger?.disconnect(this.pcmCaptureNode); } catch {}
      try {
        this.pcmCaptureNode.disconnect();
      } catch {
        // Ignore
      }
      this.pcmCaptureNode = null;
    }
    if (this.pcmCaptureWorkletNode) {
      this.pcmCaptureWorkletNode.port.onmessage = null;
      try {
        this.pcmCaptureWorkletNode.port.postMessage({ type: 'dispose' });
        this.pcmCaptureWorkletNode.port.close();
        try { this.inputMerger?.disconnect(this.pcmCaptureWorkletNode); } catch {}
        this.pcmCaptureWorkletNode.disconnect();
      } catch {
        // Ignore
      }
      this.pcmCaptureWorkletNode = null;
    }
    if (this.pcmSilentSink) {
      try {
        this.pcmSilentSink.disconnect();
      } catch {
        // Ignore
      }
      this.pcmSilentSink = null;
    }
  }

  // ==================== EXPORT SESSION (FRESH STREAM + SILENT KEEP-ALIVE) ====================

  public lastSignalMeters: SignalMeterSnapshot | null = null;
  public lastRoutingWarnings: string[] = [];

  /**
   * Single source-of-truth predicate deciding whether the session uses SIGNAL DSP, SIGNAL HOST (VST3/VSTi),
   * MIDI instrument synthesis, Buses/Aux/Sidechain, Master DSP/VST, ClipRegions, or Automation.
   */
  public usesSignalGraph(
    tracks: readonly import('../types/studio').TrackState[],
    master: MasterSettings | null = this.lastMasterSettings
  ): boolean {
    if (
      (master?.buses?.length ?? 0) > 0 ||
      (master?.dspChain?.some((s) => s.enabled) ?? false) ||
      (master?.vstInserts?.some((v) => v.enabled && !v.bypassed && !v.missingOnSystem) ?? false)
    ) {
      return true;
    }
    return tracks.some(
      (t) =>
        (t.mix.dspChain?.some((s) => s.enabled) ?? false) ||
        (t.mix.vstInserts?.some((v) => v.enabled && !v.bypassed && !v.missingOnSystem) ?? false) ||
        Boolean(t.mix.vstiInstrument?.enabled && !t.mix.vstiInstrument.bypassed && t.midiClip?.notes?.length) ||
        (t.mix.auxSends?.some((a) => a.enabled) ?? false) ||
        Boolean(t.mix.busId && t.mix.busId !== 'master') ||
        (t.clipRegions?.length ?? 0) > 0 ||
        (t.automationLanes?.some((l) => l.enabled && l.points.length > 0) ?? false)
    );
  }

  /**
   * Read the same edited PCM and timeline offsets used by session playback.
   */
  private buildBlockwiseTrackReader(
    buffer: AudioBuffer,
    delayBeforePlaySec: number,
    mediaTimeSec: number,
    sampleRate: number
  ): NonNullable<OfflineTrackSource['readBlock']> {
    const srcL = buffer.getChannelData(0);
    const srcR = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : srcL;
    const dstOffset = Math.max(0, Math.round(delayBeforePlaySec * sampleRate));
    const srcOffset = Math.max(0, Math.round(mediaTimeSec * buffer.sampleRate));
    const rateRatio = buffer.sampleRate / sampleRate;
    return (startFrame, count, outL, outR) => {
      for (let i = 0; i < count; i++) {
        const frame = startFrame + i - dstOffset;
        const idx = srcOffset + frame * rateRatio;
        if (frame < 0 || idx >= buffer.length) {
          outL[i] = 0;
          outR[i] = 0;
          continue;
        }
        const lo = Math.floor(idx);
        const hi = Math.min(lo + 1, buffer.length - 1);
        const phase = idx - lo;
        outL[i] = srcL[lo] + (srcL[hi] - srcL[lo]) * phase;
        outR[i] = srcR[lo] + (srcR[hi] - srcR[lo]) * phase;
      }
    };
  }

  /**
   * Unified offline/live mix renderer executing SIGNAL DSP (20 FX), SIGNAL HOST (real out-of-process VST3 FX + VSTi MIDI),
   * SIGNAL ROUTING (Buses/Groups/Pre-Post Aux/Sidechain/PDC), legacy 3-band EQ, ClipRegions, Automation,
   * and BS.1770-4 LUFS / 4x True Peak / Correlation metering.
   */
  public async renderOfflineSignalMix(
    tracks: import('../types/studio').TrackState[],
    rangeStart: number,
    duration: number,
    opts?: {
      buses?: readonly MixBusConfig[];
      masterDsp?: readonly SignalDspSlot[];
      masterVst?: readonly VstPluginSlot[];
      masterVolume?: number;
      signal?: AbortSignal;
      progress?: (n: number) => void;
      onOutputBlock?: (left: Float32Array, right: Float32Array, frameOffset: number) => void | Promise<void>;
      skipOutputBuffer?: boolean;
      isolateVst?: boolean;
    }
  ): Promise<AudioBuffer> {
    const ctx = await this.ensureContextAsync();
    const sr = ctx.sampleRate;
    const totalFrames = Math.max(1, Math.round(duration * sr));
    const streamingOnly = Boolean(opts?.skipOutputBuffer && opts?.onOutputBlock);
    if (!streamingOnly && totalFrames * 8 > 512 * 1024 * 1024) {
      throw Error('Mezcla PCM en memoria supera 512 MiB. Usa exportación streaming por bloques.');
    }

    const prepared: import('../types/studio').TrackState[] = [];
    for (const t of tracks) {
      opts?.signal?.throwIfAborted();
      if (!t.videoUrl && !t.blob && !t.audioBuffer) {
        prepared.push(t);
        continue;
      }
      const b = t.audioBuffer ?? (t.blob ? await this.decodeAudioBlob(t.blob) : null);
      if (!b) throw Error('No se pudo preparar el audio de ' + t.name);
      prepared.push({ ...t, audioBuffer: b });
    }

    const planned = sessionPlaybackPlan(prepared, rangeStart);
    const offlineSources: OfflineTrackSource[] = [];

    for (const { track, buffer, plan } of planned) {
      const hasVstiMidi = Boolean(
        track.midiClip?.notes?.length &&
          (track.mix.vstiInstrument ||
            track.mix.vstInserts?.some((v) => v.isInstrument && v.enabled && !v.bypassed))
      );
      const reader = buffer && plan?.shouldPlay
        ? this.buildBlockwiseTrackReader(buffer, plan.delayBeforePlaySec, plan.mediaTimeSec, sr)
        : undefined;
      if (!reader && !hasVstiMidi && !track.mix.solo) continue;

      const resolvedFx = jmcResolveFx(track.mix);
      const eqActive = resolvedFx.eqEnabled !== false && (track.mix.eqLow || track.mix.eqMid || track.mix.eqHigh);
      const orderedDsp = track.mix.inserts?.length
        ? track.mix.inserts.filter((it): it is Extract<typeof it, { kind: 'dsp' }> => it.kind === 'dsp').map((it) => it.dsp)
        : (track.mix.dspChain ?? []);
      const orderedVst = track.mix.inserts?.length
        ? track.mix.inserts.filter((it): it is Extract<typeof it, { kind: 'vst3' }> => it.kind === 'vst3').map((it) => it.vst)
        : (track.mix.vstInserts ?? []);

      offlineSources.push({
        id: track.id,
        name: track.name,
        muted: track.mix.muted,
        solo: track.mix.solo,
        volume: faderToGain(track.mix.volume),
        pan: track.mix.pan,
        outputBusId: track.mix.busId || 'master',
        auxSends: track.mix.auxSends ?? [],
        dspSlots: orderedDsp,
        vstSlots: orderedVst,
        inserts: opts?.isolateVst === false ? undefined : track.mix.inserts,
        sidechainSourceTrackId: track.mix.sidechainSourceTrackId ?? null,
        readBlock: reader,
        legacyEq: eqActive
          ? { lowDb: track.mix.eqLow, midDb: track.mix.eqMid, highDb: track.mix.eqHigh }
          : undefined,
        legacyNativeFx: {
          hpfHz: resolvedFx.hpfHz,
          lowHz: resolvedFx.lowHz,
          midHz: resolvedFx.midHz,
          midQ: resolvedFx.midQ,
          highHz: resolvedFx.highHz,
          compEnabled: track.mix.compEnabled,
          thresholdDb: resolvedFx.thresholdDb,
          ratio: resolvedFx.ratio,
          attackMs: resolvedFx.attackMs,
          releaseMs: resolvedFx.releaseMs,
          makeupDb: resolvedFx.makeupDb,
          gateEnabled: track.mix.gateEnabled,
          gateThresholdDb: resolvedFx.gateThresholdDb,
          gateFloorDb: resolvedFx.gateFloorDb,
          gateAttackMs: resolvedFx.gateAttackMs,
          gateReleaseMs: resolvedFx.gateReleaseMs,
          reverbSend: track.mix.reverbSend,
        },
        automationLanes: track.automationLanes,
        midiClip: track.midiClip,
        startSec: track.startSec,
        vstiInstrument: track.mix.vstiInstrument ?? null,
      });
    }

    const master = this.lastMasterSettings;
    const buses = opts?.buses ?? master?.buses ?? [];
    const baseMasterDsp = opts?.masterDsp ?? master?.dspChain ?? [];
    const extraMasterDsp: SignalDspSlot[] = [];
    if (master?.compressorEnabled) {
      extraMasterDsp.push({
        id: '__master_studio_comp',
        type: 'compressor',
        enabled: true,
        dryWet: 100,
        params: { threshold: -14, ratio: 2.5, attackMs: 12, releaseMs: 160, makeupDb: 0 },
      });
    }
    if (master?.nativeFx?.peakGuard) {
      extraMasterDsp.push({
        id: '__master_peak_guard',
        type: 'limiter',
        enabled: true,
        dryWet: 100,
        params: { ceilingDb: master.nativeFx.ceilingDb ?? -1.0, driveDb: 0, releaseMs: 40 },
        latencySamples: 64,
      });
    }
    const masterDsp = extraMasterDsp.length > 0 ? [...baseMasterDsp, ...extraMasterDsp] : baseMasterDsp;
    const masterVst = opts?.masterVst ?? master?.vstInserts ?? [];
    const masterVolume =
      opts?.masterVolume ?? (master ? faderToGain(master.volume) : 1);

    const rendered = await renderMixOfflineAsync({
      sampleRate: sr,
      totalFrames,
      timelineStartSec: rangeStart,
      tracks: offlineSources,
      buses,
      masterDsp,
      masterVst,
      masterInserts: opts?.masterDsp || opts?.masterVst || !master?.inserts?.length ? undefined
        : opts?.isolateVst === false ? master.inserts
        : [...master.inserts, ...extraMasterDsp.map(dsp => ({ id: dsp.id, kind: 'dsp' as const, dsp }))],
      masterVolume,
      compensateMasterLatency: true,
      signal: opts?.signal,
      onOutputBlock: opts?.onOutputBlock,
      skipOutputBuffer: opts?.skipOutputBuffer,
      onProgress: (f) => opts?.progress?.(Math.min(99, Math.round(f * 100))),
      processVstChain: (scope, slots, left, right, rate, sig) =>
        processVstChainViaHost(scope, slots, left, right, rate, sig, opts?.isolateVst),
      renderVstiTrack: (t, frames, rate, sig) =>
        renderVstiTrackViaHost(t, frames, rate, sig, rangeStart, opts?.isolateVst),
    });

    this.lastSignalMeters = rendered.meters;
    this.lastRoutingWarnings = rendered.routing.warnings ?? [];
    const peakLin = Math.pow(10, Math.max(rendered.meters.peakLeftDb, rendered.meters.peakRightDb) / 20);
    this.lastMasterExport = { peak: peakLin, overs: rendered.meters.clipping ? 1 : 0 };

    if (streamingOnly) {
      opts?.progress?.(100);
      return ctx.createBuffer(2, 1, sr);
    }

    const out = ctx.createBuffer(2, totalFrames, sr);
    out.getChannelData(0).set(rendered.left);
    out.getChannelData(1).set(rendered.right);
    opts?.progress?.(100);
    return out;
  }

  /**
   * Live monitor/playback parity: renders the unified SIGNAL/VST3/VSTi/Bus/Master graph
   * and plays the resulting stereo mix through the master bus so Play output matches Export sample-for-sample.
   */
  public async startSignalGraphPlayback(
    tracks: import('../types/studio').TrackState[],
    rangeStart: number,
    duration: number,
    whenAudioTime: number,
    master?: MasterSettings | null
  ): Promise<AudioBuffer> {
    if (master) this.lastMasterSettings = master;
    const ctx = await this.ensureContextAsync();
    const safeDur = Math.max(0.1, duration);
    const rendered = await this.renderOfflineSignalMix(tracks, rangeStart, safeDur, {
      buses: master?.buses,
      isolateVst: false,
      masterVolume: 1, // Applied once downstream via this.masterGain (REV-02 fix)
    });
    this.stopSignalGraphPlayback();
    const src = ctx.createBufferSource();
    src.buffer = rendered;
    const env = ctx.createGain();
    src.connect(env);
    env.connect(this.masterGain ?? ctx.destination);
    this.signalMixSource = src;
    this.signalMixEnvelope = env;
    src.onended = () => {
      if (this.signalMixSource === src) {
        this.signalMixSource = null;
        this.signalMixEnvelope = null;
      }
      try { src.disconnect(); env.disconnect(); } catch {}
    };
    const startAt = Math.max(ctx.currentTime, whenAudioTime);
    scheduleTransportEnvelope(env.gain, startAt, rendered.duration);
    src.start(startAt, 0);
    return rendered;
  }

  /**
   * Creates a fresh MediaStreamAudioDestinationNode connected to `masterGain` plus
   * an inaudible -100 dB continuous audio carrier so Chromium's MediaRecorder muxer
   * ALWAYS receives fresh, continuous audio packets on every export (even during silence).
   */
  public async captureMasterPcm(tracks: import('../types/studio').TrackState[], rangeStart:number, duration:number, signal:AbortSignal|undefined, progress:(n:number)=>void):Promise<AudioBuffer>{
    this.lastMasterExport=null;
    const master = this.lastMasterSettings;
    const anySolo = tracks.some(track => track.mix.solo);
    const playingTracks = tracks.filter(t => !t.mix.muted && (!anySolo || t.mix.solo));
    const racks = [master, ...(master?.buses ?? []).filter(bus => !bus.muted), ...playingTracks.map(t => t.mix)];
    let hasOrderedEffects = false;
    for (const rack of racks) {
      const inserts = rack?.inserts?.length ? rack.inserts : undefined;
      const vst = inserts?.flatMap(item => item.kind === 'vst3' ? [item.vst] : []) ?? rack?.vstInserts ?? [];
      const missing = vst.find(slot => slot.enabled && !slot.bypassed && (slot.dryWet ?? 100) > 0 && slot.missingOnSystem);
      if (missing) throw new Error(`No se puede exportar con el plugin ausente «${missing.pluginName}».`);
      if (inserts?.some(item => item.kind === 'dsp'
        ? item.dsp.enabled && (item.dsp.dryWet ?? 100) > 0
        : item.vst.enabled && !item.vst.bypassed && (item.vst.dryWet ?? 100) > 0)) hasOrderedEffects = true;
    }
    const legacyEffects = Boolean(master?.compressorEnabled || master?.nativeFx?.peakGuard || playingTracks.some(t =>
      t.mix.compEnabled || t.mix.gateEnabled || t.mix.reverbSend > 0 || t.mix.eqLow || t.mix.eqMid || t.mix.eqHigh));
    if (hasOrderedEffects || legacyEffects || this.usesSignalGraph(tracks, master)) {
      if (rangeStart <= 0) return this.renderOfflineSignalMix(tracks, 0, duration, { signal, progress });
      const ctx = await this.ensureContextAsync();
      const startFrame = Math.round(rangeStart * ctx.sampleRate);
      const frames = Math.max(1, Math.round(duration * ctx.sampleRate));
      const rendered = await this.renderOfflineSignalMix(tracks, 0, (startFrame + frames) / ctx.sampleRate, { signal, progress });
      const selected = ctx.createBuffer(2, frames, ctx.sampleRate);
      for (let channel = 0; channel < 2; channel++) {
        selected.getChannelData(channel).set(rendered.getChannelData(channel).subarray(startFrame, startFrame + frames));
      }
      return selected;
    }
    const ctx=await this.ensureContextAsync();if(ctx.state!=='running'||!ctx.audioWorklet||!this.masterGain)throw Error('Captura maestra PCM no disponible.');
    if(!this.masterCaptureReady)this.masterCaptureReady=ctx.audioWorklet.addModule(new URL('./master-capture-worklet.js',import.meta.url)).catch(e=>{this.masterCaptureReady=null;throw e;});
    await this.masterCaptureReady;signal?.throwIfAborted();
    const prepared:import('../types/studio').TrackState[]=[];
    for(const t of tracks){signal?.throwIfAborted();if(!t.videoUrl&&!t.blob&&!t.audioBuffer){prepared.push(t);continue;}const b=t.audioBuffer??(t.blob?await this.decodeAudioBlob(t.blob):null);if(!b)throw Error('No se pudo preparar el audio de '+t.name);prepared.push({...t,audioBuffer:b});}
    const planned=sessionPlaybackPlan(prepared,rangeStart);
    signal?.throwIfAborted();this.stopMetronome();this.stopAllTrackBuffers();
    const sr=ctx.sampleRate,length=Math.max(1,Math.round(duration*sr));if(length*8>512*1024*1024)throw Error('Mezcla PCM supera 512 MiB. Exporta por fragmentos.');
    const result=ctx.createBuffer(2,length,sr),left=result.getChannelData(0),right=result.getChannelData(1);
    planned.forEach(({track,audible})=>this.updateTrackMix(track.id,track.mix,audible));
    const start=Math.ceil((ctx.currentTime+.25)*sr),end=start+length,anchor=start/sr;
    const tap=new AudioWorkletNode(ctx,'atlas-master-capture',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[2],channelCount:2,channelCountMode:'explicit',processorOptions:{start,end}});
    const sink=ctx.createGain();sink.gain.value=0;let timer=0,watch=0,received=0;
    try{return await new Promise<AudioBuffer>((resolve,reject)=>{
      const abort=()=>finish(Error('Exportación cancelada.'));signal?.addEventListener('abort',abort,{once:true});
      // remove abort listener also on rejection or completion
      let settled=false;const finish=(err?:Error)=>{if(settled)return;settled=true;signal?.removeEventListener('abort',abort);if(err)reject(err);else resolve(result);};
      tap.onprocessorerror=()=>finish(Error('Falló el procesador PCM maestro.'));
      tap.port.onmessage=({data})=>{if(settled)return;if(data.error){finish(Error(data.error));return;}if(data.done){this.lastMasterExport={peak:data.peak,overs:data.overs};finish(received===length?undefined:Error('Mezcla PCM incompleta. No se descargó un archivo defectuoso.'));return;}if(data.offset!==received||!Number.isInteger(data.count)||data.count<=0||data.count>8192||received+data.count>length){finish(Error('Bloques PCM maestros fuera de orden.'));return;}left.set(data.a.subarray(0,data.count),received);right.set(data.b.subarray(0,data.count),received);received+=data.count;tap.port.postMessage({type:'recycle',a:data.a,b:data.b},[data.a.buffer,data.b.buffer]);};
      this.masterGain!.connect(tap);tap.connect(sink);sink.connect(ctx.destination);
      if(ctx.currentTime>=anchor-.04){finish(Error('No hubo margen para programar la mezcla PCM. Reintenta.'));return;}
      try{planned.forEach(({track,buffer,plan})=>{if(buffer&&plan?.shouldPlay)this.startTrackBuffer(track.id,buffer,anchor+plan.delayBeforePlaySec,plan.mediaTimeSec);});}catch(e){finish(e instanceof Error?e:Error(String(e)));return;}
      let previous=ctx.currentTime,advanced=performance.now();timer=window.setInterval(()=>{progress(Math.min(99,Math.max(0,Math.round((ctx.currentTime-anchor)/duration*100))));if(ctx.currentTime>previous){previous=ctx.currentTime;advanced=performance.now();}if(performance.now()-advanced>10000)finish(Error('Reloj de audio detenido.'));if(signal?.aborted)finish(Error('Exportación cancelada.'));},200);
      watch=window.setTimeout(()=>finish(Error('No se recibió la mezcla PCM completa.')),Math.ceil(duration*1000)+20000);
    });}finally{window.clearInterval(timer);window.clearTimeout(watch);tap.port.onmessage=null;tap.port.close();try{this.masterGain.disconnect(tap);}catch{}tap.disconnect();sink.disconnect();this.stopAllTrackBuffers();}
  }

  public createExportSession(): { stream: MediaStream; dispose: () => void } {
    const ctx = this.ensureContext();
    const dest = ctx.createMediaStreamDestination();
    if (this.masterGain) {
      this.masterGain.connect(dest);
    }

    const osc = ctx.createOscillator();
    osc.frequency.value = 20;
    const gain = ctx.createGain();
    gain.gain.value = 0.00001; // -100 dB, completely inaudible
    osc.connect(gain);
    gain.connect(dest);
    osc.start();

    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      try {
        osc.stop();
        osc.disconnect();
      } catch {
        // Ignore
      }
      try {
        gain.disconnect();
      } catch {
        // Ignore
      }
      try {
        if (this.masterGain) {
          this.masterGain.disconnect(dest);
        }
      } catch {
        // Ignore
      }
    };

    return { stream: dest.stream, dispose };
  }

  public startExportKeepAlive(): void {
    this.stopExportKeepAlive();
    const ctx = this.ensureContext();
    if (!this.exportDestination) return;

    const osc = ctx.createOscillator();
    osc.frequency.value = 20;
    const gain = ctx.createGain();
    gain.gain.value = 0.00001;

    osc.connect(gain);
    gain.connect(this.exportDestination);
    osc.start();

    this.exportKeepAliveOsc = osc;
    this.exportKeepAliveGain = gain;
  }

  public stopExportKeepAlive(): void {
    if (this.exportKeepAliveOsc) {
      try {
        this.exportKeepAliveOsc.stop();
        this.exportKeepAliveOsc.disconnect();
      } catch {
        // Ignore
      }
      this.exportKeepAliveOsc = null;
    }
    if (this.exportKeepAliveGain) {
      try {
        this.exportKeepAliveGain.disconnect();
      } catch {
        // Ignore
      }
      this.exportKeepAliveGain = null;
    }
  }

  // ==================== HARDWARE INPUT MATRIX & METERING ====================

  public attachInputStream(stream: MediaStream | null, channelMode: InputChannelMode): MediaStream | null {
    this.currentChannelMode = channelMode;
    this.cancelPcmCapture();
    this.disconnectInputGraph();

    if (!stream || stream.getAudioTracks().length === 0) {
      return null;
    }

    const ctx = this.ensureContext();
    this.inputSource = ctx.createMediaStreamSource(stream);
    this.inputSplitter = ctx.createChannelSplitter(Math.max(2,actualChannels(stream)));
    this.inputMerger = ctx.createChannelMerger(2);

    this.inputLeftGainA = ctx.createGain();
    this.inputLeftGainB = ctx.createGain();
    this.inputRightGainA = ctx.createGain();
    this.inputRightGainB = ctx.createGain();

    this.inputSource.connect(this.inputSplitter);
    this.inputSplitter.connect(this.inputLeftGainA, 0);
    this.inputSplitter.connect(this.inputLeftGainB, 0);
    this.inputSplitter.connect(this.inputRightGainA, 1);
    this.inputSplitter.connect(this.inputRightGainB, 1);

    this.inputLeftGainA.connect(this.inputMerger, 0, 0);
    this.inputRightGainA.connect(this.inputMerger, 0, 0);
    this.inputLeftGainB.connect(this.inputMerger, 0, 1);
    this.inputRightGainB.connect(this.inputMerger, 0, 1);

    this.applyChannelModeMatrix(channelMode);

    const postSplitter = this.inputPostSplitter=ctx.createChannelSplitter(2);
    this.inputAnalyserL = ctx.createAnalyser();
    this.inputAnalyserR = ctx.createAnalyser();
    this.inputAnalyserL.fftSize = 256;
    this.inputAnalyserR.fftSize = 256;

    this.recordDestination = ctx.createMediaStreamDestination();
    this.inputMerger.connect(this.recordDestination);
    this.inputMerger.connect(postSplitter);
    postSplitter.connect(this.inputAnalyserL, 0);
    postSplitter.connect(this.inputAnalyserR, 1);

    // S10/U03: Direct WebAudio live monitor branch with centered StereoPannerNode (starts muted at 0.0; only enabled when mode==='direct')
    this.inputMonitorPanner = ctx.createStereoPanner();
    this.inputMonitorPanner.pan.value = 0;
    this.inputMonitorGain = ctx.createGain();
    this.inputMonitorGain.gain.value = 0;
    this.inputMerger.connect(this.inputMonitorPanner);
    this.inputMonitorPanner.connect(this.inputMonitorGain);
    if (this.masterSumGain) {
      this.inputMonitorGain.connect(this.masterSumGain);
    }
    this.applyLiveInputMonitor();

    return this.recordDestination.stream;
  }

  public configureLiveInputMonitor(cfg: {
    mode: 'off' | 'direct' | 'vst3';
    gain?: number;
    pan?: number;
    trackId?: number | null;
    onBlock?: (trackId: number, left: Float32Array, right: Float32Array) => void;
  }): void {
    this.inputMonitorConfig = {
      mode: cfg.mode,
      gain: Number.isFinite(cfg.gain) ? Math.max(0, Math.min(2, Number(cfg.gain))) : 1.0,
      pan: Number.isFinite(cfg.pan) ? Math.max(-1, Math.min(1, Number(cfg.pan))) : 0,
      trackId: cfg.trackId ?? null,
      onBlock: cfg.onBlock,
    };
    this.applyLiveInputMonitor();
  }

  private detachMonitorTap(): void {
    if (this.inputMonitorTapNode) {
      this.inputMonitorTapNode.onaudioprocess = null;
      try { this.inputMerger?.disconnect(this.inputMonitorTapNode); } catch {}
      try { this.inputMonitorTapNode.disconnect(); } catch {}
      this.inputMonitorTapNode = null;
    }
    if (this.inputMonitorTapSink) {
      try { this.inputMonitorTapSink.disconnect(); } catch {}
      this.inputMonitorTapSink = null;
    }
  }

  private applyLiveInputMonitor(): void {
    const { mode, gain, pan, trackId, onBlock } = this.inputMonitorConfig;
    const now = this.ctx?.currentTime ?? 0;

    if (this.inputMonitorPanner) {
      setAudioTarget(this.inputMonitorPanner.pan, Number.isFinite(pan) ? Math.max(-1, Math.min(1, pan!)) : 0, now, 0.01);
    }

    if (mode === 'direct' && this.inputMonitorGain) {
      this.detachMonitorTap();
      setAudioTarget(this.inputMonitorGain.gain, gain, now, 0.01);
      return;
    }

    // In 'off' OR 'vst3' mode, direct WebAudio pass-through MUST be 0 (zero double-monitoring!)
    if (this.inputMonitorGain) {
      setAudioTarget(this.inputMonitorGain.gain, 0, now, 0.01);
    }

    if (mode === 'vst3' && this.ctx && this.inputMerger && trackId !== null && onBlock) {
      if (!this.inputMonitorTapNode && typeof this.ctx.createScriptProcessor === 'function') {
        try {
          const tap = this.ctx.createScriptProcessor(256, 2, 2);
          const sink = this.ctx.createGain();
          sink.gain.value = 0;
          tap.onaudioprocess = (ev) => {
            const cfg = this.inputMonitorConfig;
            if (cfg.mode !== 'vst3' || cfg.trackId === null || !cfg.onBlock) return;
            const inL = ev.inputBuffer.getChannelData(0);
            const inR = ev.inputBuffer.numberOfChannels > 1 ? ev.inputBuffer.getChannelData(1) : inL;
            cfg.onBlock(cfg.trackId, inL, inR);
          };
          this.inputMerger.connect(tap);
          tap.connect(sink);
          sink.connect(this.ctx.destination);
          this.inputMonitorTapNode = tap;
          this.inputMonitorTapSink = sink;
        } catch {
          this.detachMonitorTap();
        }
      }
      return;
    }

    this.detachMonitorTap();
  }

  public setInputRoute(route: {left:number;right:number}|null, mode: InputChannelMode): void {
    if (!this.inputSplitter || !this.inputLeftGainA || !this.inputLeftGainB || !this.inputRightGainA || !this.inputRightGainB) throw Error('Entrada de audio no inicializada.');
    const left=route?.left??0, right=route?.right??1;
    if(left<0||right<0||left>=this.inputSplitter.numberOfOutputs||right>=this.inputSplitter.numberOfOutputs) throw Error('Canales de entrada no disponibles.');
    this.inputSplitter.disconnect();
    this.inputSplitter.connect(this.inputLeftGainA,left);this.inputSplitter.connect(this.inputLeftGainB,left);
    this.inputSplitter.connect(this.inputRightGainA,right);this.inputSplitter.connect(this.inputRightGainB,right);
    // BUG-003: Never overwrite user's mono_left/mono_right/mono_sum with 'stereo' when routing a 2-ch pair.
    // Force mono_left only when an explicit single physical channel (left === right) is selected.
    this.setInputChannelMode(route && left === right ? 'mono_left' : mode);
  }

  public setInputChannelMode(mode: InputChannelMode): void {
    this.currentChannelMode = mode;
    this.applyChannelModeMatrix(mode);
  }

  private applyChannelModeMatrix(mode: InputChannelMode): void {
    if (
      !this.ctx ||
      !this.inputLeftGainA ||
      !this.inputLeftGainB ||
      !this.inputRightGainA ||
      !this.inputRightGainB
    ) {
      return;
    }

    const now = this.ctx.currentTime;
    let lToL = 1;
    let lToR = 0;
    let rToL = 0;
    let rToR = 1;

    switch (mode) {
      case 'stereo':
        lToL = 1; lToR = 0; rToL = 0; rToR = 1;
        break;
      case 'mono_left':
        lToL = 1; lToR = 1; rToL = 0; rToR = 0;
        break;
      case 'mono_right':
        lToL = 0; lToR = 0; rToL = 1; rToR = 1;
        break;
      case 'mono_sum':
        lToL = 0.707; lToR = 0.707; rToL = 0.707; rToR = 0.707;
        break;
    }

    this.inputLeftGainA.gain.setTargetAtTime(lToL, now, 0.01);
    this.inputLeftGainB.gain.setTargetAtTime(lToR, now, 0.01);
    this.inputRightGainA.gain.setTargetAtTime(rToL, now, 0.01);
    this.inputRightGainB.gain.setTargetAtTime(rToR, now, 0.01);
  }

  public getProcessedRecordAudioStream(): MediaStream | null {
    return this.recordDestination?.stream ?? null;
  }

  public getExportAudioStream(): MediaStream | null {
    this.ensureContext();
    return this.exportDestination?.stream ?? null;
  }

  private disconnectInputGraph(): void {
    this.detachMonitorTap();
    const nodes = [
      this.inputSource,
      this.inputSplitter,
      this.inputMerger,
      this.inputLeftGainA,
      this.inputLeftGainB,
      this.inputRightGainA,
      this.inputRightGainB,
      this.inputMonitorPanner,
      this.inputMonitorGain,
      this.inputPostSplitter,this.inputAnalyserL,this.inputAnalyserR,this.recordDestination,
    ];
    for (const n of nodes) {
      try {
        n?.disconnect();
      } catch {
        // Ignore
      }
    }
    this.inputSource = null;this.inputPostSplitter=null;
    this.inputMerger = null;
    this.inputMonitorPanner = null;
    this.inputMonitorGain = null;
    this.inputAnalyserL = null;
    this.inputAnalyserR = null;
    this.recordDestination = null;
  }

  private readAnalyserPeak(analyser: AnalyserNode | null, buf: Float32Array<ArrayBuffer>): number {
    if (!analyser) return 0;
    analyser.getFloatTimeDomainData(buf);
    let peak = 0;
    for (let i = 0; i < buf.length; i++) {
      const abs = Math.abs(buf[i]);
      if (abs > peak) peak = abs;
    }
    return peak;
  }

  private peakToMeterNormalized(peak: number): number {
    if (peak <= 0.0008) return 0;
    const db = 20 * Math.log10(peak);
    return clamp((db + 54) / 54, 0, 1);
  }

  public getInputMeterReading(): StereoMeterReading {
    const peakL = this.readAnalyserPeak(this.inputAnalyserL, this.inputDataL);
    const peakR = this.readAnalyserPeak(this.inputAnalyserR, this.inputDataR);
    const maxPeak = Math.max(peakL, peakR);
    const peakDb = maxPeak > 0.0001 ? 20 * Math.log10(maxPeak) : -96;
    return {
      left: this.peakToMeterNormalized(peakL),
      right: this.peakToMeterNormalized(peakR),
      peakDb,
      clipping: maxPeak >= 0.94,
    };
  }

  public getMasterMeterReading(): StereoMeterReading {
    const peakL = this.readAnalyserPeak(this.masterAnalyserL, this.masterDataL);
    const peakR = this.readAnalyserPeak(this.masterAnalyserR, this.masterDataR);
    const maxPeak = Math.max(peakL, peakR);
    const peakDb = maxPeak > 0.0001 ? 20 * Math.log10(maxPeak) : -96;
    return {
      left: this.peakToMeterNormalized(peakL),
      right: this.peakToMeterNormalized(peakR),
      peakDb,
      clipping: maxPeak >= 0.97,
    };
  }

  public getTrackMeterLevel(trackId: number): number {
    const graph = this.trackGraphs.get(trackId);
    if (!graph) return 0;
    const peak = this.readAnalyserPeak(graph.analyser, graph.analyserData);
    return this.peakToMeterNormalized(peak);
  }

  // ==================== HIGH-PRECISION WEB AUDIO METRONOME ====================

  public updateMetronomeSettings(settings: MetronomeSettings): void {
    this.metroSettings = { ...settings };
    if (this.ctx && this.metroGain) {
      this.metroGain.gain.setTargetAtTime(
        faderToGain(settings.volume) * 0.65,
        this.ctx.currentTime,
        0.015
      );
    }
  }

  private scheduleClickAt(timeSec: number, frequencyHz: number, isAccent: boolean): void {
    if (!this.ctx || !this.metroGain) return;

    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();
    osc.type = isAccent ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(frequencyHz, timeSec);
    osc.frequency.exponentialRampToValueAtTime(frequencyHz * 0.65, timeSec + 0.032);

    const peakAmp = isAccent ? 0.95 : 0.62;
    env.gain.setValueAtTime(0.0001, timeSec);
    env.gain.linearRampToValueAtTime(peakAmp, timeSec + 0.002);
    env.gain.exponentialRampToValueAtTime(0.0001, timeSec + 0.045);

    osc.connect(env);
    env.connect(this.metroGain);

    this.metroScheduledClicks.set(osc,timeSec);
    osc.onended=()=>{this.metroScheduledClicks.delete(osc);};
    osc.start(timeSec);
    osc.stop(timeSec + 0.055);
  }

  /**
   * Starts continuous high-precision lookahead metronome anchored at an exact
   * `exactStartAudioTime` (so AudioBuffer tracks and Click share the exact same Beat 1).
   */
  public startMetronome(
    onBeatVisual?: (beatInBar: number, beatsPerBar: number) => void,
    startOffsetSec: number = 0.04,
    exactStartAudioTime?: number,
    initialBeatOffsetSec: number = 0,
    referenceBeatGridSec?: readonly number[] | null
  ): void {
    // Preserve the last pre-count pulse during the validated recording handoff.
    this.stopMetronome(this.metroTimerId!==null);
    const ctx = this.ensureContext();
    this.metroRunning = true;

    const timings = computeMetronomeTimings(
      this.metroSettings.bpm,
      this.metroSettings.timeSignature,
      this.metroSettings.countInBars
    );

    const anchor =
      exactStartAudioTime !== undefined
        ? exactStartAudioTime
        : ctx.currentTime + startOffsetSec;

    const pairedGrid = referenceBeatGridSec
      ? buildPairedMetricGrid(
          referenceBeatGridSec,
          (referenceBeatGridSec as MeterBeatGrid).meterBeats,
          0
        )
      : null;
    const usableGrid = pairedGrid;

    if (usableGrid) {
      // The first recorded take or MIDI metric guide becomes the timing master.
      this.metroBeatGridSec = usableGrid;
      this.metroGridAnchorAudioTime = anchor;
      this.metroGridOffsetSec = Math.max(0, initialBeatOffsetSec);
      this.metroGridIndex = 0;
      while (
        this.metroGridIndex < usableGrid.length &&
        usableGrid[this.metroGridIndex] < this.metroGridOffsetSec - 0.006
      ) {
        this.metroGridIndex++;
      }
      this.metroCurrentBeatIndex = this.metroGridIndex;
      this.metroNextNoteTime = this.metroGridIndex < usableGrid.length
        ? anchor + Math.max(0, usableGrid[this.metroGridIndex] - this.metroGridOffsetSec)
        : Number.POSITIVE_INFINITY;
    } else {
      this.metroBeatGridSec = null;
      this.metroGridIndex = 0;
      const phase = (this.metroSettings.manualPhaseSec??0)+(this.metroSettings.clickOffsetMs??0)/1000;
      const relative=initialBeatOffsetSec-phase;
      const nextIdx=Math.ceil((relative-.006)/timings.beatIntervalSec);
      this.metroCurrentBeatIndex=nextIdx;
      this.metroNextNoteTime=anchor+Math.max(0,nextIdx*timings.beatIntervalSec-relative);
    }

    const scheduleAheadSec = 0.14;
    const lookaheadMs = 20;

    const tick = () => {
      if (!this.metroRunning || !this.ctx) return;
      const liveTimings = computeMetronomeTimings(
        this.metroSettings.bpm,
        this.metroSettings.timeSignature,
        this.metroSettings.countInBars
      );

      while (this.metroNextNoteTime < this.ctx.currentTime + scheduleAheadSec) {
        const beatIndex = this.metroCurrentBeatIndex;
        const metric = usableGrid && usableGrid.meterBeats?.length === usableGrid.length ? usableGrid.meterBeats[this.metroGridIndex] : undefined;
        const beatsPerBar = metric?.numerator ?? liveTimings.beatsPerBar;
        const beatInBar = metric?.beat ?? ((beatIndex % beatsPerBar)+beatsPerBar)%beatsPerBar;
        const freq = metric ? (beatInBar===0?1320:metric.numerator===6&&metric.denominator===8&&beatInBar===3?990:880) : liveTimings.accentFrequencies[beatInBar] ?? 880;
        const isAccent = beatInBar === 0;
        const noteTime = this.metroNextNoteTime;

        if (this.metroSettings.enabled && noteTime >= this.ctx.currentTime - 0.01) {
          this.scheduleClickAt(Math.max(this.ctx.currentTime, noteTime), freq, isAccent);
        }

        if (onBeatVisual && Number.isFinite(noteTime)) {
          const delayMs = Math.max(0, (noteTime - this.ctx.currentTime) * 1000);
          this.visualTimeout(() => {
            if (this.metroRunning) {
              onBeatVisual(beatInBar + 1, beatsPerBar);
            }
          }, delayMs);
        }

        this.metroCurrentBeatIndex += 1;
        if (this.metroBeatGridSec) {
          this.metroGridIndex += 1;
          this.metroNextNoteTime = this.metroGridIndex < this.metroBeatGridSec.length
            ? this.metroGridAnchorAudioTime +
              Math.max(0, this.metroBeatGridSec[this.metroGridIndex] - this.metroGridOffsetSec)
            : Number.POSITIVE_INFINITY;
        } else {
          this.metroNextNoteTime += liveTimings.beatIntervalSec;
        }
      }
    };

    tick();
    this.metroTimerId = window.setInterval(tick, lookaheadMs);
  }

  /**
   * Runs a visual + optionally audible pre-count (`3-2-1`, `1 compás`, `2 compases`, or `off`):
   * - 180ms hardware wake-up settle so Count #1 is never clipped
   * - `onPreRoll(downbeatAudioTime)` starts raw PCM capture slightly before Beat 1
   * - `onDownbeat(downbeatAudioTime)` hands off cleanly to `MediaRecorder.start()`, which then
   *   anchors backing tracks + ongoing metronome on `MediaRecorder.onstart` for zero startup skew.
   */
  public async startCountIn(options: {
    preRollLeadSec?: number;
    projectPositionSec?:number;
    beatGrid?:readonly number[]|null;
    onVisualTick: (state: CountInState) => void;
    onPreRoll: (downbeatAudioTime: number) => void;
    onDownbeat: (downbeatAudioTime: number) => void;
    onOngoingBeat?: (beatInBar: number, beatsPerBar: number) => void;
    continueMetronomeAfter: boolean;
  }): Promise<void> {
    this.stopMetronome();
    const ctx = await this.ensureContextAsync();
    this.metroRunning = true;

    const mode = this.metroSettings.countInMode ?? 'countdown_321';
    const soundOn = this.metroSettings.countInSound !== false;
    const barsForMode: 1 | 2 = mode === '2_bars' ? 2 : 1;

    const metric=options.beatGrid?.length ? midiMeterAt(options.beatGrid,(options.beatGrid as MeterBeatGrid).meterBeats,options.projectPositionSec??0) : undefined;
    const timings = metric ? {beatsPerBar:metric.numerator,beatIntervalSec:60/metric.quarterBpm*4/metric.denominator,totalCountInBeats:metric.numerator*barsForMode,accentFrequencies:Array.from({length:metric.numerator},(_,i)=>i===0?1320:880)} : computeMetronomeTimings(
      this.metroSettings.bpm,
      this.metroSettings.timeSignature,
      barsForMode
    );

    // Immediate start when pre-count is off
    if (mode === 'off') {
      const downbeatTime = ctx.currentTime + 0.35;
      options.onPreRoll(downbeatTime);
      this.visualTimeout(() => {
        if (!this.metroRunning) return;
        this.metroRunning = false;
        options.onDownbeat(downbeatTime);
      }, 60);
      return;
    }

    // 180ms hardware settle margin guarantees Beat 1 is crisp on cold PC audio drivers
    const startTime = ctx.currentTime + 0.18;
    const is321 = mode === 'countdown_321';
    const totalBeats = is321 ? 3 : timings.totalCountInBeats;
    // The spoken 3-2-1 count-in must use the detected reference tempo too.
    // Clamping it to 0.42..0.85s made fast and slow songs start with the wrong pulse.
    const stepSec = metric ? timings.beatIntervalSec : clamp(timings.beatIntervalSec, 0.25, 1.5);
    const downbeatTime = startTime + totalBeats * stepSec - countInPhase(options.beatGrid?.length?(options.projectPositionSec??0):(((options.projectPositionSec??0)-(this.metroSettings.manualPhaseSec??0)-(this.metroSettings.clickOffsetMs??0)/1000)%stepSec+stepSec)%stepSec,stepSec,options.beatGrid);

    for (let i = 0; i < totalBeats; i++) {
      const noteTime = startTime + i * stepSec;
      const beatInBar = is321 ? i : i % timings.beatsPerBar;
      const barNumber = is321 ? 1 : Math.floor(i / timings.beatsPerBar) + 1;
      const totalBars = is321 ? 1 : barsForMode;
      const remaining = totalBeats - i;
      const freq = is321
        ? remaining === 1
          ? 1320
          : 940
        : timings.accentFrequencies[beatInBar] ?? 880;
      const isAccent = is321 ? remaining === 1 : beatInBar === 0;

      if (soundOn) {
        this.scheduleClickAt(noteTime, freq, isAccent);
      }

      const delayMs = Math.max(0, (noteTime - ctx.currentTime) * 1000);
      this.visualTimeout(() => {
        if (!this.metroRunning) return;
        options.onVisualTick({
          active: true,
          currentBar: barNumber,
          totalBars,
          currentBeat: is321 ? i + 1 : beatInBar + 1,
          beatsPerBar: is321 ? 3 : timings.beatsPerBar,
          beatsRemaining: remaining,
          displayLabel: is321 ? String(remaining) : String(beatInBar + 1),
          subLabel: is321
            ? 'Pre-conteo'
            : `Compás ${barNumber} de ${totalBars}`,
        });
      }, delayMs);
    }

    // Start PCM pre-roll shortly before Beat 1 so sample 0 captures cleanly with zero gap
    const preRollSec = Math.min(
      options.preRollLeadSec ?? 0.3,
      Math.max(0.14, totalBeats * stepSec * 0.4)
    );
    const preRollDelayMs = Math.max(0, (downbeatTime - preRollSec - ctx.currentTime) * 1000);
    this.visualTimeout(() => {
      if (!this.metroRunning) return;
      options.onPreRoll(downbeatTime);
    }, preRollDelayMs);

    const completeDelayMs = Math.max(0, (downbeatTime - ctx.currentTime) * 1000);
    this.visualTimeout(() => {
      if (!this.metroRunning) return;
      options.onVisualTick({
        active: false,
        currentBar: 0,
        totalBars: barsForMode,
        currentBeat: 0,
        beatsPerBar: timings.beatsPerBar,
        beatsRemaining: 0,
        displayLabel: '',
        subLabel: '',
      });
      this.metroRunning = false;
      options.onDownbeat(downbeatTime);
    }, completeDelayMs);
  }

  public async playRehearsalCountIn(
    ticks: readonly RehearsalTick[],
    signal: AbortSignal,
    onTick: (tick: RehearsalTick) => void,
  ): Promise<void> {
    if (!ticks.length) return;
    const ctx = await this.ensureContextAsync();
    signal.throwIfAborted();
    if (ctx.state !== 'running') throw Error('No se pudo activar la salida del preconteo.');
    this.stopMetronome();
    const start = ctx.currentTime + 0.10 + ticks[0].beforeStartSec;
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.stopMetronome();
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      for (const tick of ticks) {
        const at = start - tick.beforeStartSec;
        this.scheduleClickAt(at, tick.accent ? 1320 : 880, tick.accent);
        this.visualTimeout(() => onTick(tick), Math.max(0, (at - ctx.currentTime) * 1000));
      }
      this.visualTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, Math.max(0, (start - ctx.currentTime) * 1000));
    });
  }

  public stopMetronome(cancelPending=true): void {
    if(cancelPending&&this.ctx){for(const [osc,when] of this.metroScheduledClicks){if(when>this.ctx.currentTime){try{osc.stop(this.ctx.currentTime);}catch{}this.metroScheduledClicks.delete(osc);}}}
    this.metroRunning = false;
    this.metroBeatGridSec = null;
    this.metroGridIndex = 0;
    if (this.metroTimerId !== null) {
      window.clearInterval(this.metroTimerId);
      this.metroTimerId = null;
    }
    for (const id of this.visualTimers) {
      window.clearTimeout(id);
    }
    this.visualTimers.clear();
  }

  public dispose(): void {
    this.stopMetronome();
    this.stopAllTrackBuffers();
    this.stopExportKeepAlive();
    this.cancelPcmCapture();
    this.disconnectInputGraph();
    if (this.gateLoopTimerId !== null) {
      window.clearInterval(this.gateLoopTimerId);
      this.gateLoopTimerId = null;
    }
    if (this.ctx && this.ctx.state !== 'closed') {
      void this.ctx.close();
    }
    this.ctx = null;
  }
}

export const studioAudioEngine = new StudioAudioEngine();
