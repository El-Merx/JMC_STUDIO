import { Midi } from '@tonejs/midi';
import { analyzeReferenceTempo, type ReferenceTempoAnalysis } from './tempoAnalysis';
import { studioAudioEngine } from '../audio/StudioAudioEngine';

export type ReferenceGrid = ReferenceTempoAnalysis;
export interface ReferenceInfo { originalMidi?: Blob; originalMidiName?: string; grid: ReferenceGrid | null; midi: boolean; role?: 'rhythm' | 'master'; source?: 'manual' | 'neural' | 'drums' | 'audio' | 'midi'; }
export interface ImportedAudio { name: string; blob: Blob; buffer: AudioBuffer; referenceInfo?: ReferenceInfo; }

export function wavBlob(buffer: AudioBuffer): Blob {
  const count = Math.min(buffer.numberOfChannels, 2);
  const channels = Array.from({length: count}, (_, c) => buffer.getChannelData(c));
  const bytes = buffer.length * count * 2;
  const view = new DataView(new ArrayBuffer(44 + bytes));
  const label = (p: number, s: string) => [...s].forEach((c, i) => view.setUint8(p+i,c.charCodeAt(0)));
  label(0, 'RIFF'); view.setUint32(4, bytes+36, true); label(8, 'WAVE'); label(12, 'fmt ');
  view.setUint32(16,16,true); view.setUint16(20,1,true); view.setUint16(22,count,true);
  view.setUint32(24,buffer.sampleRate,true); view.setUint32(28,buffer.sampleRate*count*2,true);
  view.setUint16(32,count*2,true); view.setUint16(34,16,true); label(36,'data'); view.setUint32(40,bytes,true);
  let offset=44;
  for (let i=0;i<buffer.length;i++) for(const ch of channels) {
    const sample = Math.min(1,Math.max(-1,ch[i]));
    view.setInt16(offset, Math.round(sample*(sample<0?32768:32767)),true); offset+=2;
  }
  return new Blob([view.buffer],{type:'audio/wav'});
}

async function renderMidi(file: File): Promise<ImportedAudio> {
  if(file.size>4*1024*1024) throw Error('Usa un MIDI de hasta 4 MB.');
  const binary = await file.arrayBuffer();
  const head = new DataView(binary);
  if(binary.byteLength<14 || head.getUint32(0)!==0x4d546864 || head.getUint16(8)>1 || !head.getUint16(12) || head.getUint16(12)>=32768)
    throw Error('Usa un archivo MIDI musical tipo 0 o 1 (PPQ).');
  const midi = new Midi(binary);
  if (!midi.header.tempos.some(t=>t.ticks===0)) { midi.header.tempos.unshift({ticks:0,bpm:120}); midi.header.update(); }
  if (midi.header.tempos.some(t=>!Number.isFinite(t.bpm)||t.bpm<20||t.bpm>400)) throw Error('Tempo MIDI fuera del rango de la beta (20–400 BPM).');
  const dur=midi.duration;
  if(!Number.isFinite(dur)||dur<=0||dur>900) throw Error('La guía MIDI necesita notas y una duración máxima de 15 minutos.');
  const rate=22050, ctx=studioAudioEngine.ensureContext();
  const buffer=ctx.createBuffer(1,Math.ceil((dur+.04)*rate),rate);
  const samples=buffer.getChannelData(0);
  let work=0;
  for(const track of midi.tracks) for(const note of track.notes){
    const drum=track.channel===9, start=Math.round(note.time*rate);
    const len=Math.min(samples.length-start,Math.ceil(rate*((drum?Math.min(.12,note.duration):note.duration)+.025)));
    if((work+=len)>2e8) throw Error('MIDI muy denso. Prueba con una sección más corta.');
    const freq=drum?75+note.midi*2:440*2**((note.midi-69)/12);
    for(let j=0;j<len;j++){
      const t=j/rate,env=Math.min(1,t*200,(len-j)/(.025*rate));
      samples[start+j]+=.2*note.velocity*env*Math.sin(2*Math.PI*freq*t)*(drum?Math.exp(-24*t):1);
    }
  }
  let peak=1; for(const x of samples) peak=Math.max(peak,Math.abs(x)); if(peak>1) for(let i=0;i<samples.length;i++)samples[i]/=peak;
  const beatTimesSec:number[]=[];
  for(let tick=0;tick<=midi.durationTicks+midi.header.ppq;tick+=midi.header.ppq)beatTimesSec.push(midi.header.ticksToSeconds(tick));
  const bpm=midi.header.tempos.filter(t=>t.ticks===0).at(-1)!.bpm;
  return {name:file.name,blob:wavBlob(buffer),buffer,referenceInfo:{midi:true,grid:{bpm,confidence:1,beatIntervalSec:60/bpm,phaseOffsetSec:0,beatTimesSec}}};
}

export async function importAudio(file: File, guide: boolean): Promise<ImportedAudio> {
  if(guide && /\.midi?$/i.test(file.name)) return renderMidi(file);
  if(file.size>220*1024*1024) throw Error('Usa archivos de hasta 220 MB.');
  const buffer=await studioAudioEngine.decodeAudioBlob(file);
  if(!buffer)throw Error('No se pudo leer el audio de '+file.name);
  if(buffer.duration>900)throw Error('Usa una referencia de hasta 15 minutos.');
  const analysis=guide?analyzeReferenceTempo(buffer):null;
  return {name:file.name,blob:file,buffer,referenceInfo:guide?{midi:false,grid:analysis&&analysis.confidence>=.16?analysis:null}:undefined};
}

export function editGrid(previous: ReferenceGrid|null, start:number, bpm:number, duration:number, section:boolean):ReferenceGrid {
  const times=section?previous?.beatTimesSec.filter(s=>s<start-.001)??[]:[];
  for(let i=0;start+i*60/bpm<=duration+.001;i++)times.push(start+i*60/bpm);
  const initial=section && times[0]<start && previous?previous.bpm:bpm;
  return {bpm:initial,confidence:1,beatIntervalSec:60/initial,phaseOffsetSec:times[0],beatTimesSec:times};
}
