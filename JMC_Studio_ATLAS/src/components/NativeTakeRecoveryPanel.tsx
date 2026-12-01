import {useEffect,useRef,useState} from 'react';
import {listNativeRecoveredTakes,discardRecoveredNativeTake,fetchRecoveredNativeWav,type NativeRecoveredTake} from '../utils/signalCoreClient';
export function NativeTakeRecoveryPanel({idle,onImport}:{idle:boolean;onImport:(take:NativeRecoveredTake,channels:number[])=>Promise<void>}){
  const [takes,setTakes]=useState<NativeRecoveredTake[]>([]),[enabled,setEnabled]=useState(false);
  const [busy,setBusy]=useState(false),[message,setMessage]=useState('Consultando tomas…');
  const busyRef=useRef(false),alive=useRef(true);
  async function refresh(){
    const result=await listNativeRecoveredTakes();
    if(alive.current){setEnabled(result.enabled);setTakes(result.takes);setMessage(result.enabled?(result.takes.length?'Copias conservadas en disco.':'No hay tomas guardadas.'):'Recuperación nativa no habilitada.');}
  }
  async function run(fn:()=>Promise<void>){
    if(busyRef.current)return;
    busyRef.current=true;setBusy(true);
    try{await fn();}catch(e){if(alive.current)setMessage(e instanceof Error?e.message:String(e));}
    finally{busyRef.current=false;if(alive.current)setBusy(false);}
  }
  useEffect(()=>{alive.current=true;void run(refresh);return()=>{alive.current=false;};},[]);
  async function download(take:NativeRecoveredTake,ch:number){
    // Keep large source files intact; do not exhaust renderer memory on download.
    if(take.frames*(take.format==='pcm24'?3:4)>192*1024*1024)throw Error('Archivo demasiado grande para descargar en memoria. La copia original sigue en la carpeta native-takes-v1 del perfil de ATLAS.');
    const bytes=await fetchRecoveredNativeWav(take.id,ch);
    const url=URL.createObjectURL(new Blob([bytes],{type:'audio/wav'}));
    const a=document.createElement('a');a.href=url;a.download=take.id+'-in'+(ch+1)+'.wav';
    document.body.appendChild(a);a.click();a.remove();window.setTimeout(()=>URL.revokeObjectURL(url),60000);
    setMessage('Descarga solicitada. El respaldo permanece intacto.');
  }
  return <section className="grid gap-3" aria-label="Recuperación de tomas nativas">
    <div className="flex items-center justify-between gap-2"><strong>Recuperación de tomas nativas</strong><button type="button" disabled={busy} onClick={()=>void run(refresh)}>Actualizar</button></div>
    <p className="text-xs opacity-80">Las tomas completas y los tramos confirmados de tomas interrumpidas se guardan fuera del proyecto. Importar crea pistas nuevas; no reemplaza grabaciones existentes. La copia no se elimina al importar.</p>
    <span role="status" className="text-xs">{busy?'Procesando…':message}</span>
    {enabled&&takes.map(t=><article key={t.id} className="rounded border border-[#2B303B] p-3 grid gap-2">
      <div className="flex flex-wrap justify-between gap-2"><strong>{new Date(t.startedAt).toLocaleString()} · {t.backend}</strong><span>{t.state==='done'?'Completa':'Interrumpida'}</span></div>
      <span className="text-xs">{t.recoverable?(t.frames/t.sampleRate).toFixed(2)+' s confirmados · '+t.sampleRate+' Hz · '+t.arm.length+' canales':'Sin tramo confirmado; archivos originales retenidos.'}</span>
      {t.projectPositionSec!==null&&<span className="text-xs">Posición original: {t.projectPositionSec.toFixed(3)} s</span>}
      {t.reason&&<span className="text-xs opacity-75">{t.reason}</span>}
      <div className="flex flex-wrap gap-2">
        {t.recoverable&&<button type="button" disabled={busy||!idle} onClick={()=>void run(async()=>{await onImport(t,t.arm);setMessage('Toma incorporada como pistas nuevas. Guarda el proyecto.');})}>Importar toma</button>}
        {t.recoverable&&t.arm.map(ch=><button type="button" disabled={busy||!idle} key={ch} onClick={()=>void run(async()=>{await onImport(t,[ch]);setMessage('Entrada incorporada. Guarda el proyecto.');})}>Importar In {ch+1}</button>)}
        {t.recoverable&&t.arm.map(ch=><button type="button" disabled={busy} key={'download-'+ch} onClick={()=>void run(()=>download(t,ch))}>WAV In {ch+1}</button>)}
        <button type="button" disabled={busy||!idle} onClick={()=>{if(window.confirm('¿Eliminar permanentemente esta copia de recuperación? Esta acción no borra las pistas ya guardadas en un proyecto.'))void run(async()=>{await discardRecoveredNativeTake(t.id);await refresh();});}}>Eliminar respaldo</button>
      </div>
    </article>)}
  </section>;
}
