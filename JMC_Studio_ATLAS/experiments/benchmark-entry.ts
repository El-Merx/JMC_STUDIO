import {exportNativeVideo} from '../src/utils/nativeVideo';
import {createInitialTracks,createDefaultExportVisual,type ExportConfig,type GridTemplate,type AspectRatio} from '../src/types/studio';
import type {StudioAudioEngine} from '../src/audio/StudioAudioEngine';
(async()=>{try{
 const cfg=await (await fetch('/case.json')).json() as {fps:30|60;duration:number;encoder:'nvenc'|'qsv'|'cpu';mode?:'canvas'|'velocity';resolution:'1080p'|'480p';aspect:AspectRatio;logo:boolean};
 const tracks=createInitialTracks();for(let i=0;i<3;i++){const b=await (await fetch(`/sources/${i}.mp4`)).blob();Object.assign(tracks[i],{blob:b,videoUrl:URL.createObjectURL(b),durationSec:cfg.duration,mirrored:false,source:'uploaded'});}
 const wav=await (await fetch('/master.wav')).arrayBuffer();const ctx=new AudioContext({sampleRate:48000});const pcm=await ctx.decodeAudioData(wav);await ctx.close();
 const visual={...createDefaultExportVisual(),layout:'original' as const,borderRadiusPx:0,showLogo:cfg.logo};const config:ExportConfig={renderEngine:cfg.encoder,resolution:cfg.resolution,quality:'studio',fps:cfg.fps,format:'mp4',visual};
 // The same pre-mixed master is injected in both paths; excludes mix generation from benchmark.
 const fixture:Pick<StudioAudioEngine,'ensureContextAsync'|'captureMasterPcm'|'renderOfflineSignalMix'>={
  ensureContextAsync:async()=>ctx,
  captureMasterPcm:async()=>pcm,
  renderOfflineSignalMix:async(_tracks,start,duration,opts)=>{
   if(start!==0||Math.round(duration*pcm.sampleRate)!==pcm.length)throw Error('Benchmark PCM range mismatch');
   if(!opts?.skipOutputBuffer||!opts.onOutputBlock)throw Error('Benchmark must exercise the blockwise master sink');
   const l=pcm.getChannelData(0),r=pcm.getChannelData(Math.min(1,pcm.numberOfChannels-1));
   for(let pos=0;pos<pcm.length;pos+=1024){
    opts.signal?.throwIfAborted();
    const end=Math.min(pos+1024,pcm.length);
    await opts.onOutputBlock(l.subarray(pos,end),r.subarray(pos,end),pos);
    opts.progress?.(end/pcm.length*100);
   }
   return pcm;
  },
 };
 const audioEngine=fixture as StudioAudioEngine;const t=performance.now();const result=await exportNativeVideo({config,template:3 as GridTemplate,aspectRatio:cfg.aspect,tracks,videoElements:new Map(),durationSec:cfg.duration,audioEngine,onProgress:()=>{}},cfg.mode==='velocity'?'auto':'canvas');const wallSeconds=(performance.now()-t)/1000;
 const save=await fetch('/output',{method:'POST',body:result.blob});if(!save.ok)throw Error(await save.text());await fetch('/result',{method:'POST',body:JSON.stringify({wallSeconds,warnings:result.warnings})});
}catch(e){await fetch('/result',{method:'POST',body:JSON.stringify({error:String(e),stack:e instanceof Error?e.stack:null})});}})();
