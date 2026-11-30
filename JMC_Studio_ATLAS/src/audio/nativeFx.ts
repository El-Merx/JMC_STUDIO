import {setAudioTarget} from './audioPrecision';
/** Native insert settings. Optional on older sessions: defaults preserve their existing sound. */
export interface NativeFxSettings {
  eqEnabled: boolean;
  hpfHz: number; lowHz: number; lowMidHz: number; lowMidDb: number; lowMidQ: number;
  midHz: number; midQ: number; highMidHz: number; highMidDb: number; highMidQ: number; highHz: number;
  thresholdDb: number; ratio: number; kneeDb: number; attackMs: number; releaseMs: number; makeupDb: number;
  gateThresholdDb: number; gateFloorDb: number; gateAttackMs: number; gateReleaseMs: number;
}
export interface NativeMasterFx { peakGuard: boolean; ceilingDb: number; }
export const jmcFxDefaults: NativeFxSettings = {eqEnabled:true,hpfHz:10,lowHz:120,lowMidHz:350,lowMidDb:0,lowMidQ:1,midHz:1000,midQ:1,highMidHz:3200,highMidDb:0,highMidQ:1,highHz:6000,thresholdDb:-20,ratio:4,kneeDb:14,attackMs:5,releaseMs:140,makeupDb:0,gateThresholdDb:-44.0132,gateFloorDb:-30.4576,gateAttackMs:8,gateReleaseMs:110};
export const jmcFxBounds: Record<Exclude<keyof NativeFxSettings,'eqEnabled'>,[number,number]> = {hpfHz:[10,500],lowHz:[30,500],lowMidHz:[80,2000],lowMidDb:[-12,12],lowMidQ:[0.3,10],midHz:[100,8000],midQ:[0.3,10],highMidHz:[500,14000],highMidDb:[-12,12],highMidQ:[0.3,10],highHz:[1000,18000],thresholdDb:[-60,0],ratio:[1,20],kneeDb:[0,40],attackMs:[1,100],releaseMs:[20,1000],makeupDb:[-12,12],gateThresholdDb:[-80,-10],gateFloorDb:[-80,0],gateAttackMs:[1,100],gateReleaseMs:[20,1000]};
export function jmcFxNumber(value: unknown, fallback: number, min: number, max: number): number {return typeof value==='number'&&Number.isFinite(value)?Math.min(max,Math.max(min,value)):fallback;}
export function jmcResolveFx(mix: {gateEnabled?:boolean;nativeFx?:Partial<NativeFxSettings>}): NativeFxSettings {
  const result={...jmcFxDefaults,hpfHz:mix.gateEnabled?85:10};
  const raw=mix.nativeFx;
  if(raw?.eqEnabled===false)result.eqEnabled=false;
  for(const key of Object.keys(jmcFxBounds) as (keyof typeof jmcFxBounds)[]){const [min,max]=jmcFxBounds[key];result[key]=jmcFxNumber(raw?.[key],result[key],min,max);}
  return result;
}
export function jmcResolveMasterFx(raw?:Partial<NativeMasterFx>):NativeMasterFx {return {peakGuard:raw?.peakGuard===true,ceilingDb:jmcFxNumber(raw?.ceilingDb,-1,-12,0)};}
export function jmcDbGain(db:number):number{return 10**(db/20);}
/** Static sample clipper, NOT a true-peak / look-ahead limiter. Bypassed by default. */
export function jmcPeakCurve(ceilingDb:number):Float32Array<ArrayBuffer>{const ceiling=jmcDbGain(jmcResolveMasterFx({ceilingDb}).ceilingDb);const curve=new Float32Array(4097);for(let i=0;i<curve.length;i++){const x=2*i/(curve.length-1)-1;curve[i]=Math.max(-ceiling,Math.min(ceiling,x));}return curve;}
export function jmcApplyNativeFx(graph:any,mix:any,now:number,sampleRate:number):void{
  const f=jmcResolveFx(mix), set=(p:AudioParam,v:number)=>setAudioTarget(p,v,now,.015), hz=(v:number)=>Math.min(v,sampleRate*.48);
  graph.jmcNativeFx=f;
  set(graph.highPassFilter.frequency,hz(f.hpfHz));
  set(graph.lowEQ.frequency,hz(f.lowHz));set(graph.lowEQ.gain,f.eqEnabled?jmcFxNumber(mix.eqLow,0,-12,12):0);
  set(graph.jmcLowMid.frequency,hz(f.lowMidHz));set(graph.jmcLowMid.Q,f.lowMidQ);set(graph.jmcLowMid.gain,f.eqEnabled?f.lowMidDb:0);
  set(graph.midEQ.frequency,hz(f.midHz));set(graph.midEQ.Q,f.midQ);set(graph.midEQ.gain,f.eqEnabled?jmcFxNumber(mix.eqMid,0,-12,12):0);
  set(graph.jmcHighMid.frequency,hz(f.highMidHz));set(graph.jmcHighMid.Q,f.highMidQ);set(graph.jmcHighMid.gain,f.eqEnabled?f.highMidDb:0);
  set(graph.highEQ.frequency,hz(f.highHz));set(graph.highEQ.gain,f.eqEnabled?jmcFxNumber(mix.eqHigh,0,-12,12):0);
  set(graph.trackComp.threshold,f.thresholdDb);set(graph.trackComp.ratio,f.ratio);set(graph.trackComp.knee,f.kneeDb);set(graph.trackComp.attack,f.attackMs/1000);set(graph.trackComp.release,f.releaseMs/1000);
  set(graph.trackCompWet.gain,mix.compEnabled?jmcDbGain(f.makeupDb):0);
}
/** Additional neutral peaking stages, with no additional look-ahead buffers. */
export function jmcCreatePeak(ctx:BaseAudioContext,hz:number):BiquadFilterNode{const filter=ctx.createBiquadFilter();filter.type='peaking';filter.frequency.value=hz;filter.Q.value=1;filter.gain.value=0;return filter;}
export function jmcGateTarget(rms:number,fx:NativeFxSettings):{gain:number;time:number}{const open=rms>=jmcDbGain(fx.gateThresholdDb);return {gain:open?1:jmcDbGain(fx.gateFloorDb),time:(open?fx.gateAttackMs:fx.gateReleaseMs)/1000};}
export function jmcCreatePeakGuard(ctx:BaseAudioContext,from:AudioNode,to:AudioNode){const dry=ctx.createGain(),wet=ctx.createGain(),shaper=ctx.createWaveShaper();dry.gain.value=1;wet.gain.value=0;shaper.oversample='none';shaper.curve=jmcPeakCurve(-1);from.connect(dry);dry.connect(to);from.connect(shaper);shaper.connect(wet);wet.connect(to);return {dry,wet,shaper,ceilingDb:-1};}
export function jmcApplyPeakGuard(guard:ReturnType<typeof jmcCreatePeakGuard>,raw:Partial<NativeMasterFx>|undefined,now:number){const f=jmcResolveMasterFx(raw);if(guard.ceilingDb!==f.ceilingDb){guard.shaper.curve=jmcPeakCurve(f.ceilingDb);guard.ceilingDb=f.ceilingDb;}if(f.peakGuard&&guard.shaper.oversample!=='4x')guard.shaper.oversample='4x';setAudioTarget(guard.dry.gain,f.peakGuard?0:1,now,.015);setAudioTarget(guard.wet.gain,f.peakGuard?1:0,now,.015);}
const analysisScratch=new WeakMap<AnalyserNode,{data:Float32Array<ArrayBuffer>;frequencies:Float32Array<ArrayBuffer>;mag:Float32Array<ArrayBuffer>;phase:Float32Array<ArrayBuffer>}>();
export function jmcReadFxAnalysis(ctx:BaseAudioContext|null,graph:any,output:AudioNode|null,masterAnalyser:AnalyserNode|null):{spectrum:number[];response:number[];reduction:number;masterAnalyser:AnalyserNode|null}{
  const count=80,spectrum=Array(count).fill(-96),response=Array(count).fill(0);let reduction=0;
  if(!ctx||!output)return {spectrum,response,reduction,masterAnalyser};
  let analyser:AnalyserNode|null=graph?graph.jmcSpectrum:masterAnalyser;
  if(!analyser){analyser=ctx.createAnalyser();analyser.fftSize=4096;analyser.smoothingTimeConstant=.75;output.connect(analyser);if(graph)graph.jmcSpectrum=analyser;else masterAnalyser=analyser;}
  let scratch=analysisScratch.get(analyser);if(!scratch||scratch.data.length!==analyser.frequencyBinCount){scratch={data:new Float32Array(analyser.frequencyBinCount),frequencies:new Float32Array(count),mag:new Float32Array(count),phase:new Float32Array(count)};analysisScratch.set(analyser,scratch);}
  const {data,frequencies,mag,phase}=scratch;analyser.getFloatFrequencyData(data);
  for(let i=0;i<count;i++){const hz=20*1000**(i/(count-1));frequencies[i]=Math.min(hz,ctx.sampleRate*.48);const bin=Math.min(data.length-1,Math.max(0,Math.round(frequencies[i]*analyser.fftSize/ctx.sampleRate)));spectrum[i]=jmcFxNumber(data[bin],-96,-96,0);}
  if(graph){for(const filter of [graph.highPassFilter,graph.lowEQ,graph.jmcLowMid,graph.midEQ,graph.jmcHighMid,graph.highEQ]){filter.getFrequencyResponse(frequencies,mag,phase);for(let i=0;i<count;i++)response[i]+=20*Math.log10(Math.max(1e-6,mag[i]||0));}reduction=graph.trackCompWet.gain.value>.01?Math.min(0,graph.trackComp.reduction||0):0;}
  return {spectrum,response,reduction,masterAnalyser};
}
