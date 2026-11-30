import {useEffect,useState,type MouseEvent} from 'react';
import type {TrackState} from '../types/studio';
import {clipRegions,regionStart,regionEnd} from '../utils/clipEditing';
import {formatTimecode} from '../utils/audioMath';
import {viewWindow,timeAtPosition} from '../utils/editorMath';
import {Film} from 'lucide-react';

// One representative frame from the already mounted preview, never a new decoder or seek.
const thumbs=new WeakMap<HTMLVideoElement,{url:string;image:string}>();
function Thumbnail({video,url}:{video?:HTMLVideoElement;url:string}){
 const [image,setImage]=useState<string|null>(null);
 useEffect(()=>{setImage(null);if(!video)return;let done=false;const cached=thumbs.get(video);if(cached?.url===url){setImage(cached.image);return;}const capture=()=>{if(done||video.readyState<2||!video.videoWidth||video.seeking)return;const existing=thumbs.get(video);if(existing?.url===url){done=true;setImage(existing.image);return;}try{const c=document.createElement('canvas');c.width=96;c.height=54;const ctx=c.getContext('2d');if(!ctx)return;ctx.drawImage(video,0,0,96,54);const data=c.toDataURL('image/jpeg',.72);thumbs.set(video,{url,image:data});done=true;setImage(data);}catch{}};capture();video.addEventListener('loadeddata',capture);video.addEventListener('seeked',capture);video.addEventListener('playing',capture);return()=>{video.removeEventListener('loadeddata',capture);video.removeEventListener('seeked',capture);video.removeEventListener('playing',capture);};},[video,url]);
 return image?<img alt="" src={image} draggable={false}/>:<Film size={12} aria-hidden="true"/>;
}
interface Props{tracks:TrackState[];duration:number;time:number;selected?:number;videos:Map<number,HTMLVideoElement>;disabled:boolean;onSelect:(id:number)=>void;onSeek:(sec:number)=>void;}
export function VideoStrip({tracks,duration,time,selected,videos,disabled,onSelect,onSeek}:Props){
 const [zoom,setZoom]=useState(1),[left,setLeft]=useState(0);
 const {start,span}=viewWindow(duration,zoom,left),end=start+span;
 useEffect(()=>{if(zoom>1&&(time<start||time>end))setLeft(viewWindow(duration,zoom,time-span*.15).start);},[duration,zoom,time,start,end,span]);
 const seek=(e:MouseEvent<HTMLElement>)=>{if(disabled||!duration)return;const b=e.currentTarget.getBoundingClientRect();onSeek(Math.max(0,Math.min(duration,timeAtPosition(e.clientX-b.left,b.width,start,span))));};
 const recorded=tracks.filter(t=>t.videoUrl&&!t.audioOnly);
 return <section className="editor-video-strip" aria-label="Línea de tiempo de video"><header><strong>Clips de video</strong><span>{formatTimecode(time)} / {formatTimecode(duration)}</span><label>Zoom <select value={zoom} onChange={e=>{const z=+e.target.value;setZoom(z);setLeft(viewWindow(duration,z,time-duration/z/2).start);}}>{[1,2,4,8,16,32,64].map(z=><option key={z} value={z}>{z===1?'Completo':`${z}×`}</option>)}</select></label></header><div className="editor-video-scroll"><div className="editor-video-grid"><span>Toma</span><button type="button" className="editor-video-ruler" onClick={seek} disabled={disabled||!duration}>{Array.from({length:5},(_,i)=><span key={i}>{formatTimecode(Math.min(duration,start+span*i/4))}</span>)}</button>{recorded.map(t=>{const offset=(t.startSec??0)+t.mix.syncOffsetMs/1000;return <div className="editor-video-row" key={t.id}><button type="button" className="editor-video-label" style={{borderLeftColor:t.accentColor}} aria-pressed={selected===t.id} onClick={()=>onSelect(t.id)} title={t.name}>{t.name}</button><button type="button" className="editor-video-lane" aria-label={`Seleccionar ${t.name}; doble clic para buscar`} disabled={disabled||!duration} onClick={()=>onSelect(t.id)} onDoubleClick={seek}>{clipRegions(t.durationSec,t.clipRegions).map((region,i)=>{const a=Math.max(start,offset+regionStart(region)),b=Math.min(end,offset+regionEnd(region));return b>a?<span key={i} className="editor-video-region" style={{left:`${(a-start)/span*100}%`,width:`${(b-a)/span*100}%`,borderColor:t.accentColor}}><Thumbnail video={videos.get(t.id)} url={t.videoUrl!}/><span>{t.name}</span></span>:null;})}{time>=start&&time<=end&&<i className="jmc-playhead" style={{left:`${(time-start)/span*100}%`}}/>}</button></div>;})}</div>{!recorded.length&&<p className="editor-empty-video">Graba o importa una toma para editar su imagen.</p>}</div><input aria-label="Desplazar vista de video" type="range" min={0} max={Math.max(0,duration-span)} step="any" value={start} disabled={zoom===1||!duration} onChange={e=>setLeft(+e.target.value)}/></section>;
}
