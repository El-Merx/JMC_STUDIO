import type {TrackState} from '../types/studio';
import {computeEffectiveAudible,computePlaybackStartOffset} from './audioMath';
import {playbackClipTrack} from './clipEditing';
/** Identical PCM selection, mute/solo and timeline offsets for playback and export. */
export function sessionPlaybackPlan(tracks:TrackState[],from:number,exclude:number|null=null){
 return tracks.map((raw,index)=>{const t=playbackClipTrack(raw);const audible=computeEffectiveAudible(index,tracks);const buffer=t.audioBuffer;const plan=buffer?computePlaybackStartOffset(from,t.mix.syncOffsetMs,buffer.duration,0,t.startSec):null;return {track:t,audible,buffer: t.id===exclude?null:buffer,plan:t.id===exclude?null:plan};});
}
export function audibleClock(renderTime:number,nowMs:number,stamp:{contextTime:number;performanceTime:number}|undefined,latency:number){
 const fallback=Math.max(0,renderTime-Math.max(0,Math.min(1,Number.isFinite(latency)?latency:0)));
 if(!stamp||!Number.isFinite(stamp.contextTime)||!Number.isFinite(stamp.performanceTime)||stamp.performanceTime<=0||stamp.contextTime<0||Math.abs(nowMs-stamp.performanceTime)>1000)return fallback;
 const t=stamp.contextTime+(nowMs-stamp.performanceTime)/1000;
 return t>=renderTime-1&&t<=renderTime+.02?Math.max(0,Math.min(renderTime,t)):fallback;
}
export type RenderPhase='prepare'|'audio'|'encodeAudio'|'video'|'finalize'|'done';
export interface RenderTiming {phase:RenderPhase;completed:number;total:number;phaseStartedMs:number;startedMs:number;audioDuration:number;isWav:boolean;}
/** Never extrapolate the audio phase's speed to a per-frame video workload. */
export function remainingSeconds(t:RenderTiming,now:number):number|null {
 if(t.phase==='done')return 0;
 if(t.phase==='audio'&&t.isWav)return Math.max(0,t.total-t.completed);
 if(t.phase!=='video'||t.completed<8||t.total<=0)return null;
 const elapsed=Math.max(0,(now-t.phaseStartedMs)/1000);return Math.max(0,(t.total-t.completed)*elapsed/t.completed);
}
export function formatElapsed(seconds:number){const n=Math.max(0,Math.floor(seconds));return [Math.floor(n/3600),Math.floor(n/60)%60,n%60].map(x=>String(x).padStart(2,'0')).join(':');}

/**
 * Read the already-edited session PCM exactly once. Output frames are relative
 * to the export range, source positions to the original buffer sample rate.
 * Equal-rate reads are direct copies; differing rates use a bounded polyphase
 * windowed-sinc table with an anti-alias cutoff for downsampling.
 */
export function createTimelinePcmReader(
  buffer: AudioBuffer,
  rangeStartSec: number,
  trackStartSec: number,
  syncOffsetMs: number,
  outputRate: number,
): (startFrame: number, count: number, outL: Float32Array, outR: Float32Array) => void {
  const l = buffer.getChannelData(0);
  const r = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : l;
  const rate = buffer.sampleRate;
  if (!(rate > 0 && outputRate > 0 && Number.isFinite(rate) && Number.isFinite(outputRate))) {
    throw new Error('Frecuencia PCM inválida.');
  }
  const offset = Math.round((Math.max(0, trackStartSec) + Math.max(-500, Math.min(500, syncOffsetMs)) / 1000 - Math.max(0, rangeStartSec)) * outputRate);
  if (rate === outputRate) {
    return (startFrame, count, outL, outR) => {
      outL.fill(0, 0, count);
      outR.fill(0, 0, count);
      const start = startFrame - offset;
      const first = Math.max(0, start);
      const end = Math.min(l.length, start + count);
      if (end > first) {
        const dst = first - start;
        outL.set(l.subarray(first, end), dst);
        outR.set(r.subarray(first, end), dst);
      }
    };
  }
  const half = 16, taps = 32, phases = 512;
  const cutoff = Math.min(1, outputRate / rate);
  const table = new Float64Array(phases * taps);
  for (let p = 0; p < phases; p++) {
    const frac = p / phases;
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const x = k - half + 1 - frac;
      const a = Math.PI * x * cutoff;
      const w = Math.abs(x) < half ? 0.5 + 0.5 * Math.cos(Math.PI * x / half) : 0;
      const c = cutoff * (Math.abs(a) < 1e-12 ? 1 : Math.sin(a) / a) * w;
      table[p * taps + k] = c;
      sum += c;
    }
    for (let k = 0; k < taps; k++) table[p * taps + k] /= sum || 1;
  }
  const ratio = rate / outputRate;
  return (startFrame, count, outL, outR) => {
    for (let i = 0; i < count; i++) {
      const pos = (startFrame + i - offset) * ratio;
      if (pos < 0 || pos >= l.length) { outL[i] = outR[i] = 0; continue; }
      const base = Math.floor(pos);
      const phase = Math.min(phases - 1, Math.floor((pos - base) * phases));
      let sl = 0, sr = 0;
      for (let k = 0; k < taps; k++) {
        const j = base + k - half + 1;
        if (j < 0 || j >= l.length) continue;
        const c = table[phase * taps + k];
        sl += l[j] * c;
        sr += r[j] * c;
      }
      outL[i] = sl;
      outR[i] = sr;
    }
  };
}

/** View-only projection; MIDI does not require a decoded audio buffer. */
export function audioEditorTracks(tracks:readonly TrackState[]):TrackState[]{
 return tracks.filter(t=>Boolean(t.audioBuffer||t.isInstrumentTrack||t.midiClip||t.mix.vstiInstrument||t.mix.vstInserts?.some(v=>v.isInstrument)));
}
