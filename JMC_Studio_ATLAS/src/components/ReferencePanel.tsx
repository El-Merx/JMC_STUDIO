import {subscribeMusicCancellation,cancelCurrentMusicRequest} from '../utils/musicClient';
import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import type { TrackState } from '../types/studio';
import { wavBlob } from '../utils/reference';
import { parseMidiFileToNativeTracks, type ParsedMidiTrack, type ParsedNativeMidiFile } from '../utils/midiNative';
import { SmartEnginePanel } from './SmartEnginePanel';

export interface NativeMidiTrackSelection {
  parsedTrack: ParsedMidiTrack;
  customName?: string;
  vstiPlugin?: { uid: string; name: string; path: string; index?: number; vendor?: string; category?: string } | null;
}

interface Props {
 guide?: TrackState; rhythmGuide?: TrackState; backing:TrackState[]; free: number; time: number; bpm:number;
 onAnalyze:(progress:(s:string)=>void)=>Promise<string>; onScale:(factor:number)=>void; onClear:()=>void;
 onImport:(files:File[],guide:boolean,progress?:(s:string)=>void,neural?:boolean)=>Promise<string>;
 onImportNativeMidi?: (parsed: ParsedNativeMidiFile, selections: NativeMidiTrackSelection[], adoptTempo: boolean) => Promise<string> | string;
 onGrid:(start:number,bpm:number,section:boolean)=>void;
 onClose:()=>void;
 onEdit:()=>void;
 onBusy:(busy:boolean)=>void; locked:boolean;
 onApplyMidiToSession?: (notes: import('../types/studio').MidiNoteEvent[], mode: 'mono' | 'poly' | 'drums', name: string) => void;
 onApplyDenoisedToSession?: (wavBytes: ArrayBuffer, name: string) => Promise<void>;
 onApplyStructureMarkers?: (sections: { name: string; startSec: number; endSec: number }[]) => void;
}
const names:Record<string,string>={vocals:'Voz',drums:'Batería',bass:'Bajo',guitar:'Guitarra',piano:'Piano',wind:'Vientos',trumpet:'Trompeta',saxophone:'Saxofón',trombone:'Trombón',other:'Otros'};
const profiles=[{key:'demucs6',label:'Demucs · 6 pistas (recomendado)',count:6},{key:'demucs4',label:'Demucs · 4 pistas (ligero)',count:4},{key:'roformer6',label:'BS-RoFormer SW · 6 pistas (experimental)',count:6},{key:'mega7',label:'Mega 53 · 7 grupos (experimental)',count:7},{key:'wind',label:'Mega 53 · Vientos + resto',count:2},{key:'trumpet',label:'Mega 53 · Trompeta + resto',count:2},{key:'saxophone',label:'Mega 53 · Saxofón + resto',count:2},{key:'trombone',label:'Mega 53 · Trombón + resto',count:2}];
const headers={'X-JMC-Studio':'1'};
async function request(url:string,options:RequestInit={}){
 const res=await fetch(url,{...options,headers:{...headers,...options.headers}});
 if(!res.ok){const body=await res.json().catch(()=>({}));throw Error(body.message||'Abre el estudio con el acceso directo de ATLAS para separar la canción.');}
 return res;
}
export function ReferencePanel({guide,rhythmGuide,backing,free,time,bpm,onImport,onImportNativeMidi,onGrid,onClose,onEdit,onAnalyze,onScale,onClear,onBusy,locked,onApplyMidiToSession,onApplyDenoisedToSession,onApplyStructureMarkers}:Props){
 const gate=useRef(false);
 const [musicCancelable,setMusicCancelable]=useState(false);
 useEffect(()=>subscribeMusicCancellation(setMusicCancelable),[]);
 const [cancelUrl,setCancelUrl]=useState<string|null>(null);
 const [profile,setProfile]=useState('demucs6'),[destination,setDestination]=useState('mix'),[consent,setConsent]=useState(false);
 const selected=profiles.find(p=>p.key===profile)!;
 const heavy=!profile.startsWith('demucs')&&profile!=='roformer6';
 const [neural,setNeural]=useState(true);
 const tempoTrack=rhythmGuide??guide;
 const meterChanges=(tempoTrack?.referenceInfo?.grid?.meterBeats??[]).filter((m,i,a)=>i===0||m.numerator!==a[i-1].numerator||m.denominator!==a[i-1].denominator);
 const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[tempo,setTempo]=useState(String(tempoTrack?.referenceInfo?.grid?.bpm??bpm));
 const [start,setStart]=useState(time.toFixed(3));
 // Canonical Native Multitrack MIDI Import Assistant (Section 06.4 & 29.3)
 const [pendingMidiFile,setPendingMidiFile]=useState<File|null>(null);
 const [parsedMidi,setParsedMidi]=useState<ParsedNativeMidiFile|null>(null);
 const [midiImportMode,setMidiImportMode]=useState<'preserve_physical'|'expand_lanes'>('preserve_physical');
 const [selectedMidiTracks,setSelectedMidiTracks]=useState<Record<number,boolean>>({});
 const [customMidiNames,setCustomMidiNames]=useState<Record<number,string>>({});
 const [trackVstiMap,setTrackVstiMap]=useState<Record<number,string>>({});
 const [adoptMidiTempo,setAdoptMidiTempo]=useState<boolean>(true);
 const [vstiCatalog,setVstiCatalog]=useState<{uid:string;name:string;path:string;index?:number;vendor?:string;category?:string}[]>([]);
 useEffect(()=>{
  fetch('/api/vst/catalog',{headers}).then(r=>r.ok?r.json():null).then(data=>{
   const plugins=Array.isArray(data?.plugins)?data.plugins:[];
   const insts=plugins.filter((p:{isInstrument?:boolean;instrument?:boolean;category?:string})=>p.isInstrument||p.instrument||/instrument|synth/i.test(String(p.category||'')));
   setVstiCatalog(insts);
  }).catch(()=>{});
 },[]);
 useEffect(()=>{setTempo(String(tempoTrack?.referenceInfo?.grid?.bpm??bpm));},[tempoTrack?.referenceInfo?.grid?.bpm,bpm]);
 async function run(task:()=>Promise<string>){if(gate.current||locked)return;gate.current=true;onBusy(true);setBusy(true);try{setMessage(await task());}catch(e){setMessage(e instanceof Error?e.message:'Ocurrió un error al importar.');}finally{gate.current=false;setBusy(false);onBusy(false);}}
 async function separate(){
  if(!guide?.audioBuffer)throw Error('Primero carga una canción como referencia.');
  if(heavy&&!consent)throw Error('Confirma el consumo de recursos del modelo Mega.');
  setMessage('Preparando el audio de la referencia…');
  const audio=guide.audioBuffer;
  if(audio.duration>300||audio.length*Math.min(audio.numberOfChannels,2)*2+44>176*1024*1024)throw Error('Para esta beta usa una canción de hasta 5 minutos.');
  const res=await request('/api/stems?profile='+encodeURIComponent(profile),{method:'POST',headers:{'Content-Type':'audio/wav'},body:wavBlob(audio)});
  const {id}=await res.json();const url='/api/stems/'+encodeURIComponent(id);setCancelUrl(url);
  try{
   let parts:string[]=[];
   for(;;){await new Promise(r=>setTimeout(r,1400));const data=await(await request(url)).json();setMessage(data.message+(data.detail?' · '+data.detail:''));if(data.state==='error')throw Error(data.message);if(data.state==='done'){setCancelUrl(null);parts=data.parts;break;}}
   if(parts.length!==selected.count||parts.some(k=>!Object.hasOwn(names,k)))throw Error('El servidor devolvió pistas inesperadas.');
   if(destination==='zip'){
    const blob=await(await request(url+'/zip')).blob();const objectUrl=URL.createObjectURL(blob);const a=document.createElement('a');a.href=objectUrl;a.download='JMC_Stems_'+profile+'.zip';document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(objectUrl),60000);return 'ZIP de stems descargado. Tu sesión no fue modificada.';
   }
   setMessage('Importando stems al mezclador…');
   const files:File[]=[];for(const key of parts){const b=await(await request(url+'/'+key)).blob();files.push(new File([b],names[key]+'.wav',{type:'audio/wav'}));}
   return await onImport(files,false,setMessage,neural);
  }finally{setCancelUrl(null);await request(url,{method:'DELETE'}).catch(()=>{});}
 }
 const activeMidiList=parsedMidi?(midiImportMode==='expand_lanes'?parsedMidi.expandedLaneTracks:parsedMidi.tracks):[];
 const choose=(files:File[],guideMode:boolean)=>run(async()=>{
  const first=files[0];
  if(guideMode&&first&&/\.midi?$/i.test(first.name)&&onImportNativeMidi){
   setMessage('Analizando pistas físicas MIDI y carriles internos (sin conversión a WAV)…');
   const bytes=new Uint8Array(await first.arrayBuffer());
   const parsed=parseMidiFileToNativeTracks(bytes,first.name);
   setPendingMidiFile(first);
   setParsedMidi(parsed);
   setMidiImportMode('preserve_physical');
   const sel:Record<number,boolean>={};
   const namesMap:Record<number,string>={};
   for(const tr of parsed.tracks){sel[tr.index]=true;namesMap[tr.index]=tr.name;}
   setSelectedMidiTracks(sel);
   setCustomMidiNames(namesMap);
   // Never silently assign the first catalog VSTi to all tracks (Section 29.3)
   setTrackVstiMap({});
   setAdoptMidiTempo(true);
   return `MIDI "${first.name}" analizado: ${parsed.tracks.length} pista(s) musical(es) (${parsed.activeLaneCount} carriles internos · ${parsed.totalNoteOn} notas · PPQ ${parsed.ppq} · ${parsed.grid.bpm.toFixed(1)} BPM).`;
  }
  setMessage('Leyendo las pistas…');
  return onImport(files,guideMode,setMessage,neural);
 });
 const confirmNativeMidiImport=()=>run(async()=>{
  if(!parsedMidi||!onImportNativeMidi)return '';
  const selections:NativeMidiTrackSelection[]=activeMidiList
   .filter(tr=>selectedMidiTracks[tr.index]!==false)
   .map(tr=>({parsedTrack:tr,customName:(customMidiNames[tr.index]??tr.name).trim()||tr.name,vstiPlugin:vstiCatalog.find(v=>v.uid===trackVstiMap[tr.index])??null}));
  if(selections.length===0)throw Error('Selecciona al menos una pista MIDI para importar.');
  const res=await onImportNativeMidi(parsedMidi,selections,adoptMidiTempo);
  setParsedMidi(null);
  setPendingMidiFile(null);
  return res;
 });
 const confirmSynthMidiWav=()=>run(async()=>{
  if(!pendingMidiFile)return '';
  const f=pendingMidiFile;
  setParsedMidi(null);
  setPendingMidiFile(null);
  setMessage('Sintetizando copia opcional a audio (WAV)…');
  return onImport([f],true,setMessage,neural);
 });
 const apply=(section:boolean)=>{const t=Number(start),v=Number(tempo);if(!tempoTrack||start.trim()===''||!Number.isFinite(t)||t<0||t>=tempoTrack.durationSec||!Number.isFinite(v)||v<40||v>240){setMessage('Usa un punto dentro de la canción y un BPM entre 40 y 240.');return;}onGrid(t,v,section);setMessage('Cuadrícula actualizada en esta sesión.');};
 return <section className="jmc-reference jmc-smart-workspace" aria-labelledby="ref-heading" aria-busy={busy}>
  <header><div><small>JMC STUDIO · ATLAS PRECISION WORKSPACE</small><h2 id="ref-heading">Smart Session</h2></div><button type="button" disabled={busy} onClick={onClose} aria-label="Volver a grabación">Volver a grabación</button></header>
  <div className="atlas-smart-steps atlas-smart-steps-4" data-testid="smart-session-steps" aria-label="Etapas de Smart Session">
   <div data-current={!parsedMidi&&!tempoTrack&&!backing.length&&!busy}><b>01</b><span>Importar<small>Canción, MIDI o stems</small></span></div>
   <div data-current={busy}><b>02</b><span>Analizar<small>{busy?'Proceso activo':'BPM, pulsos y estructura'}</small></span></div>
   <div data-current={!busy&&(Boolean(parsedMidi)||Boolean(tempoTrack&&backing.length===0))}><b>03</b><span>Revisar<small>Mapa de tempo y pistas</small></span></div>
   <div data-current={!busy&&!parsedMidi&&backing.length>0}><b>04</b><span>Integrar<small>Pistas independientes</small></span></div>
  </div>
  <p>El acompañamiento vive en el mezclador; no ocupa cámaras. Cámaras libres en la cuadrícula: {free}. Canales de acompañamiento: {backing.length}.</p>
  {musicCancelable&&<button type="button" onClick={()=>void cancelCurrentMusicRequest().then(()=>setMessage('Cancelando cálculo musical…')).catch(e=>setMessage(String(e.message||e)))}>Cancelar cálculo MIDI / tempo</button>}
  {cancelUrl&&<button type="button" onClick={()=>void request(cancelUrl,{method:"DELETE"}).then(()=>setMessage("Cancelando…")).catch(e=>setMessage(String(e.message||e)))}>Cancelar separación</button>}
  {locked&&<p className="jmc-smart-lock">Pausa o detén el transporte para importar audio o modificar el mapa de tempo.</p>}
  <fieldset disabled={busy||locked}><legend>Guía de grabación y MIDI Nativo</legend>
   <label className="file-pick">Cargar canción o MIDI<input aria-label="Cargar canción o MIDI" data-testid="smart-file-input" type="file" accept="audio/*,.mid,.midi" onChange={e=>{const f=e.target.files?.[0];e.target.value='';if(f)void choose([f],true);}}/></label>
   {parsedMidi&&<div className="rounded-lg border border-purple-500/40 bg-purple-950/20 p-3 my-2 space-y-2.5" data-testid="native-midi-import-dialog">
    <div className="flex items-center justify-between gap-2 flex-wrap">
     <div>
      <strong className="text-sm text-purple-200">Asistente MIDI Inteligente · {parsedMidi.fileName}</strong>
      <p className="text-xs text-zinc-400" data-testid="midi-analysis-summary">
       SMF Formato {parsedMidi.format} · {parsedMidi.musicalTrackCount} pista(s) física(s) musical(es) · {parsedMidi.activeLaneCount} carriles internos · {parsedMidi.totalNoteOn} notas · {parsedMidi.grid.bpm.toFixed(1)} BPM · {parsedMidi.timeSignatures.map(ts=>`${ts.numerator}/${ts.denominator}`).join(' → ')} · PPQ {parsedMidi.ppq}
      </p>
     </div>
     <button type="button" onClick={()=>{setParsedMidi(null);setPendingMidiFile(null);}} className="text-xs px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700">Cancelar</button>
    </div>
    {parsedMidi.warnings.length>0&&<div className="text-xs text-amber-300 bg-amber-950/40 border border-amber-500/40 rounded px-2.5 py-1.5">{parsedMidi.warnings.join(' ')}</div>}
    <div className="flex items-center gap-2 flex-wrap text-xs">
     <span className="text-zinc-400 font-semibold">Organización:</span>
     <button type="button" data-testid="midi-mode-physical" onClick={()=>{setMidiImportMode('preserve_physical');const s:Record<number,boolean>={};for(const t of parsedMidi.tracks)s[t.index]=true;setSelectedMidiTracks(s);}} className={`px-2 py-1 rounded border ${midiImportMode==='preserve_physical'?'bg-purple-600 text-white border-purple-400':'bg-zinc-900 text-zinc-300 border-zinc-700'}`}>Preservar estructura física ({parsedMidi.tracks.length} pistas · Recomendado)</button>
     <button type="button" data-testid="midi-mode-lanes" onClick={()=>{setMidiImportMode('expand_lanes');const s:Record<number,boolean>={};for(const t of parsedMidi.expandedLaneTracks)s[t.index]=true;setSelectedMidiTracks(s);}} className={`px-2 py-1 rounded border ${midiImportMode==='expand_lanes'?'bg-purple-600 text-white border-purple-400':'bg-zinc-900 text-zinc-300 border-zinc-700'}`}>Expandir por carril/voz ({parsedMidi.expandedLaneTracks.length} carriles)</button>
    </div>
    <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1" data-testid="midi-import-track-list">
     {activeMidiList.map(tr=><div key={`${midiImportMode}-${tr.index}`} className="flex items-center justify-between gap-2 text-xs bg-zinc-900/80 border border-zinc-800 rounded px-2 py-1.5 flex-wrap">
      <div className="flex items-center gap-2 flex-wrap min-w-0">
       <input type="checkbox" checked={selectedMidiTracks[tr.index]!==false} onChange={e=>setSelectedMidiTracks(prev=>({...prev,[tr.index]:e.target.checked}))}/>
       <input type="text" aria-label={`Nombre de pista ${tr.index+1}`} value={customMidiNames[tr.index]??tr.name} onChange={e=>setCustomMidiNames(prev=>({...prev,[tr.index]:e.target.value}))} className="bg-zinc-950 border border-zinc-700 rounded px-1.5 py-0.5 text-xs font-semibold text-zinc-100 w-36"/>
       <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300">
        {tr.isPercussion?'Ch 10 Percusión':`Ch ${tr.channelsUsed.join(',')}`} · {tr.activeLanes.length} carril(es) · {tr.noteCount} notas · {tr.suggestedFamily}
       </span>
      </div>
      <select aria-label={`Instrumento VSTi para ${tr.name}`} value={trackVstiMap[tr.index]??''} onChange={e=>setTrackVstiMap(prev=>({...prev,[tr.index]:e.target.value}))} className="bg-zinc-950 border border-zinc-700 rounded px-2 py-1 text-[11px] text-zinc-200 max-w-[220px]">
       <option value="">Sin asignar (elegir VSTi luego · {tr.suggestedFamily})</option>
       {vstiCatalog.map(v=><option key={v.uid} value={v.uid}>{v.name}{v.vendor?` (${v.vendor})`:''}</option>)}
      </select>
     </div>)}
    </div>
    <label className="flex items-center gap-2 text-xs text-zinc-300">
     <input type="checkbox" checked={adoptMidiTempo} onChange={e=>setAdoptMidiTempo(e.target.checked)}/>
     Adoptar mapa de tempo y compás del archivo MIDI ({parsedMidi.grid.bpm.toFixed(1)} BPM · {parsedMidi.timeSignatures.map(ts=>`${ts.numerator}/${ts.denominator}`).join(' → ')})
    </label>
    <div className="flex items-center gap-2 flex-wrap pt-1">
     <button type="button" data-testid="import-midi-native-btn" onClick={()=>void confirmNativeMidiImport()} className="jmc-smart-action">Importar {activeMidiList.filter(t=>selectedMidiTracks[t.index]!==false).length} pista(s) MIDI editables (sin WAV)</button>
     <button type="button" onClick={()=>void confirmSynthMidiWav()} className="text-xs px-2.5 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-300">Sintetizar copia opcional a audio (WAV · FluidSynth)</button>
    </div>
   </div>}
   <p>Los archivos MIDI se importan por defecto como pistas editables multipista listas para tus VSTi. Las tomas de cámara siempre se conservan.</p><details className="reset-help"><summary>Formatos, límites y dependencias</summary><p>MIDI nativo multipista (.mid/.midi) funciona localmente sin Python ni FluidSynth y conserva notas, CC, pitch bend, tempo y compases editables. Si prefieres sintetizar un WAV guía opcional, puedes usar el botón secundario (FluidSynth/GeneralUser GS). Hasta 64 grupos, 32 MB y 15 min de audio.</p></details>
   {backing.length>0&&<><div className="atlas-stem-list" aria-label="Canales de acompañamiento">{backing.map(t=><div key={t.id}><i style={{background:t.accentColor}}/><strong>{t.name}</strong><small>{t.isInstrumentTrack&&t.midiClip?`MIDI · ${t.midiClip.notes.length} notas${t.mix.vstiInstrument?` · ${t.mix.vstiInstrument.pluginName}`:''}`:`${Math.floor(t.durationSec/60)}:${String(Math.floor(t.durationSec%60)).padStart(2,'0')}`} · {t.mix.muted?'Silenciado':'Disponible'}</small></div>)}</div><button type="button" onClick={()=>{if(window.confirm('¿Quitar todo el acompañamiento? Las cámaras se conservan.'))onClear();}}>Quitar acompañamiento</button></>}
   {tempoTrack&&<><strong className="guide-name">{tempoTrack.name}</strong><span className="jmc-smart-tag">{tempoTrack.referenceInfo?.midi?'MIDI':tempoTrack.referenceInfo?.source==='neural'?'Beat This! · comprobar pulso':'AUDIO / estimación'} · GUÍA DE TEMPO</span>
    <div className="jmc-smart-info"><div><small>Tempo inicial / estimado</small><strong>{tempoTrack.referenceInfo?.grid?.bpm.toFixed(1)??'—'}</strong><small>BPM</small></div><div><small>Duración</small><strong>{Math.floor(tempoTrack.durationSec/60)}:{String(Math.floor(tempoTrack.durationSec%60)).padStart(2,'0')}</strong></div><div><small>Pulsos del mapa</small><strong>{tempoTrack.referenceInfo?.grid?.beatTimesSec.length??0}</strong><small>{tempoTrack.referenceInfo?.midi?'Del archivo MIDI':'Estimación / ajuste'}</small></div></div>
    {tempoTrack.referenceInfo?.grid&&<svg className="jmc-smart-grid" viewBox="0 0 1000 36" preserveAspectRatio="none" aria-label="Mapa de pulsos de la referencia"><path d={tempoTrack.referenceInfo.grid.beatTimesSec.filter((_,i,a)=>i%Math.max(1,Math.ceil(a.length/300))===0).map(t=>`M${(t/Math.max(.001,tempoTrack.durationSec)*1000).toFixed(2)} 3v30`).join(' ')} stroke="var(--jmc-accent)" fill="none" strokeWidth="1.4"/></svg>}
    <p className="jmc-smart-guide">{tempoTrack.mix.muted?'Guía silenciada; el mapa de tempo sigue disponible.':'Guía audible en el mezclador.'} El clic AUTO sigue este mapa. Graba en una pista libre.</p><button className="jmc-smart-action" type="button" onClick={onEdit}>Ir a edición y preparar toma</button><p>{tempoTrack.referenceInfo?.grid ? 'Tempo de la guía: '+tempoTrack.referenceInfo.grid.bpm.toFixed(1)+' BPM' : 'Pulso incierto. Puedes fijar el BPM manualmente.'}</p>
    <p>El mapa sigue la batería si está disponible, incluso silenciada. El análisis neuronal es una estimación; escucha el clic antes de grabar.</p>
    {!guide?.referenceInfo?.midi&&<button type="button" onClick={()=>void run(()=>onAnalyze(setMessage))}>Reanalizar tempo · Beat This!</button>}
    {tempoTrack.referenceInfo?.grid?.meterBeats?.length ? <div className="atlas-meter-map"><strong>Mapa de compases MIDI</strong><div>{meterChanges.map((m,i)=><span key={i}>Compás {m.bar} · {m.numerator}/{m.denominator}</span>)}</div><p>El mapa original se conserva; usa MANUAL, TAP o Clic ms para ajustes.</p></div> : <><button type="button" onClick={()=>onScale(.5)} disabled={!tempoTrack.referenceInfo?.grid||tempoTrack.referenceInfo.grid.bpm<80}>½ BPM</button> <button type="button" onClick={()=>onScale(2)} disabled={!tempoTrack.referenceInfo?.grid||tempoTrack.referenceInfo.grid.bpm>120}>×2 BPM</button>
    <div className="ref-fields"><label>Pulso inicial (s)<input type="number" step=".001" min="0" value={start} onChange={e=>setStart(e.target.value)}/></label>
    <label>BPM<input type="number" step=".1" min="40" max="240" placeholder={String(bpm)} value={tempo} onChange={e=>setTempo(e.target.value)}/></label></div>
    <button type="button" onClick={()=>setStart(Math.min(time,Math.max(0,tempoTrack.durationSec-.001)).toFixed(3))}>Usar posición del cursor</button> <button onClick={()=>apply(false)}>Fijar primer pulso</button> <button onClick={()=>apply(true)}>Cambiar tempo desde aquí</button></>}</>}
  </fieldset>
  <fieldset disabled={busy||locked}><legend>Stems</legend>
   <label><input type="checkbox" checked={neural} onChange={e=>setNeural(e.target.checked)}/> Analizar batería automáticamente (Beat This!)</label>
   <label className="file-pick">Importar stems WAV<input type="file" multiple aria-label="Importar stems WAV" accept=".wav,audio/wav" onChange={e=>{const f=Array.from(e.target.files??[]);e.target.value='';if(f.length)void choose(f,false);}}/></label>
   {guide&&!guide.referenceInfo?.midi && guide.referenceInfo?.role!=='rhythm' && <>
    <div className="ref-setup jmc-browser-stems"><strong>Separación local · Python</strong><p>Instala Python 3.11 de 64 bits con el lanzador py. Usa el entorno CPU local existente o prepara paquetes verificados. Internet puede ser necesario en la primera ejecución; no se sube el audio.</p>
    <label>Motor de extracción<select aria-label="Motor de extracción" value={profile} onChange={e=>{setProfile(e.target.value);setConsent(false);}}>{profiles.map(p=><option key={p.key} value={p.key}>{p.label}</option>)}</select></label>
    <p>{profile==='roformer6'?'Modelo ~700 MB; descarga e inferencia experimentales.':heavy?'Modelo ~1,4 GB. El autor recomienda 16 GB VRAM. Esta beta usa CPU: puede consumir mucha RAM, tardar bastante y necesitar varios GB temporales.':'Demucs gratuito, procesamiento CPU. Guitarra y piano en el modelo de seis pistas.'}</p>
    {heavy&&<label><input type="checkbox" checked={consent} onChange={e=>setConsent(e.target.checked)}/> Entiendo que Mega puede agotar memoria o espacio.</label>}
    <label>Resultado<select aria-label="Destino de stems" value={destination} onChange={e=>setDestination(e.target.value)}><option value="mix">Enviar al mezclador</option><option value="zip">Descargar WAV en ZIP</option></select></label>
    {destination==='mix'&&<p>Los stems reemplazan los stems anteriores del acompañamiento. Las cámaras quedan intactas. La mezcla original se silencia.</p>}
    <button className="jmc-smart-action" disabled={(heavy&&!consent)||guide.durationSec>300} onClick={()=>void run(separate)}>Iniciar separación local · {selected.count} pistas</button>
    {guide.durationSec>300&&<p>Usa una canción de hasta cinco minutos.</p>}</div></>}
  </fieldset>
  <SmartEnginePanel
    guide={guide}
    bpm={bpm}
    disabled={busy||locked}
    onApplyMidiToSession={onApplyMidiToSession}
    onApplyDenoisedToSession={onApplyDenoisedToSession}
    onApplyStructureMarkers={onApplyStructureMarkers}
  />
  <p role="status" aria-live="polite">{message}</p>
 </section>;
}
