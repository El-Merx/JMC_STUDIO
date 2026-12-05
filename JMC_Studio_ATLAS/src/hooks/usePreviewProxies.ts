import { useEffect, useRef, useState } from 'react';
import type { TrackState } from '../types/studio';

type Proxy = { source: string; url: string; size: number };
const MAX_CACHE = 256 * 1024 * 1024;
const eligible = (t: TrackState) => Boolean(t.videoUrl && t.blob && t.audioBuffer && !t.audioOnly);

/** Only prepare silent video proxies when stopped. Playback never switches a live source. */
export function usePreviewProxies(tracks: TrackState[], status: string, enabled: boolean) {
  const cache = useRef(new Map<number, Proxy>());
  const failed = useRef(new Map<number, string>());
  const latest = useRef(tracks);
  latest.current = tracks;
  const [, refresh] = useState(0);
  const [busy,setBusy] = useState(false);
  const key = JSON.stringify(tracks.filter(eligible).map(t=>[t.id,t.videoUrl]));
  useEffect(() => {
    if (status !== 'stopped') { setBusy(false); return; }
    const sources = latest.current.filter(eligible);
    for (const [id,p] of cache.current) {
      if (!enabled || !sources.some(t=>t.id===id&&t.videoUrl===p.source)) {
        URL.revokeObjectURL(p.url);
        cache.current.delete(id);
      }
    }
    for (const [id,source] of failed.current) {
      if (!enabled || !sources.some(t=>t.id===id&&t.videoUrl===source)) failed.current.delete(id);
    }
    refresh(v=>v+1);
    if (!enabled || sources.length < 4) { setBusy(false); return; }
    const controller = new AbortController();
    const pending = sources.filter(t=>!cache.current.has(t.id)&&failed.current.get(t.id)!==t.videoUrl);
    if (!pending.length) { setBusy(false); return; }
    setBusy(true);
    const timer = window.setTimeout(async () => {
      try {
        for (const t of pending) {
          if (controller.signal.aborted) return;
          const source=t.videoUrl!;
          try {
            const response = await fetch('/api/native-render/proxy',{
              method:'POST',
              headers:{'Content-Type':'application/octet-stream','x-jmc-studio':'1'},
              body:t.blob!, signal:controller.signal,
            });
            if (!response.ok) throw Error('Proxy HTTP '+response.status);
            const blob=await response.blob();
            if (controller.signal.aborted || !latest.current.some(x=>x.id===t.id&&x.videoUrl===source)) return;
            const used=Array.from(cache.current.values()).reduce((sum,p)=>sum+p.size,0);
            if (!blob.size || blob.size+used>MAX_CACHE) throw Error('Presupuesto de memoria de proxies agotado');
            cache.current.set(t.id,{source,url:URL.createObjectURL(blob),size:blob.size});
          } catch (error) {
            if (controller.signal.aborted) return;
            console.warn('Vista previa original conservada:',error);
            failed.current.set(t.id,source);
          }
          refresh(v=>v+1);
        }
      } finally { if(!controller.signal.aborted)setBusy(false); }
    },500);
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[enabled,status,key]);
  useEffect(()=>()=>{for(const p of cache.current.values())URL.revokeObjectURL(p.url);cache.current.clear();},[]);
  return {
    busy, ready:enabled?cache.current.size:0, failed:enabled?failed.current.size:0,
    urlFor(t: TrackState) {
      const p=cache.current.get(t.id);
      return enabled&&t.audioBuffer&&p&&p.source===t.videoUrl?p.url:undefined;
    },
  };
}
