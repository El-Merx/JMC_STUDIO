import type { ReferenceGrid } from './reference';
let activeCancel:(()=>Promise<void>)|null=null;
const observers=new Set<(active:boolean)=>void>();
function notifyMusic(){for(const observer of observers)observer(!!activeCancel);}
export function subscribeMusicCancellation(observer:(active:boolean)=>void){observers.add(observer);observer(!!activeCancel);return ()=>{observers.delete(observer);};}
export async function cancelCurrentMusicRequest(){await activeCancel?.();}

export async function musicRequest(mode:'midi'|'tempo',body:Blob,progress:(s:string)=>void=()=>{}){
 const request=async(url:string,init:RequestInit={})=>{const res=await fetch(url,{...init,headers:{'X-JMC-Studio':'1',...init.headers}});if(!res.ok)throw Error((await res.json().catch(()=>({}))).message||'Error del motor local.');return res;};
 const {id}=await (await request('/api/music?mode='+mode,{method:'POST',body})).json();const base='/api/music/'+encodeURIComponent(id);
 const cancel=async()=>{await request(base,{method:'DELETE'});};activeCancel=cancel;notifyMusic();
 try{
  for(;;){await new Promise(r=>setTimeout(r,1000));const data=await (await request(base)).json();progress(data.message+(data.detail?' · '+data.detail:''));if(data.state==='error'){throw Error(data.message);}if(data.state==='done'){if(activeCancel===cancel){activeCancel=null;notifyMusic();}const result=data.result as {grid:ReferenceGrid;memoryMode?:'stereo'|'compact-mono';estimatedBytes?:number;parts?:{key:string;name:string;drums:boolean}[]};const files:File[]=[];if(mode==='midi'){for(const part of [{key:'guide',name:'MIDI · mezcla original'},...(result.parts??[])])files.push(new File([await (await request(base+'/'+part.key)).blob()],part.name+'.wav',{type:'audio/wav'}));}return {grid:result.grid,files,memoryMode:result.memoryMode,estimatedBytes:result.estimatedBytes};}}
 }finally{if(activeCancel===cancel){activeCancel=null;notifyMusic();}await request(base,{method:'DELETE'}).catch(()=>{});}
}
export function scaleGrid(grid:ReferenceGrid,factor:number):ReferenceGrid {
 if(grid.meterBeats?.length)return grid; // Preserve explicit MIDI metric/tempo map.
 const times=grid.beatTimesSec;const beatTimesSec:number[]=[];
 if(factor===.5){for(let i=0;i<times.length;i+=2)beatTimesSec.push(times[i]);}
 else if(factor===2){for(let i=0;i<times.length;i++){beatTimesSec.push(times[i]);if(i+1<times.length)beatTimesSec.push((times[i]+times[i+1])/2);}}
 else return grid;
 return {...grid,bpm:grid.bpm*factor,beatIntervalSec:grid.beatIntervalSec/factor,beatTimesSec};
}

/** Tap timestamps in milliseconds; only valid human-tempo intervals enter the estimate. */
export function tapTempo(previous:number[],now:number):{taps:number[];bpm:number|null} {
 const last=previous.at(-1);const gap=last===undefined?Infinity:now-last;
 if(!Number.isFinite(now))return {taps:[],bpm:null};
 if(gap<180)return {taps:previous,bpm:null};
 const taps=(gap>1600||last===undefined?[now]:[...previous,now]).slice(-7);
 if(taps.length<4)return {taps,bpm:null};
 const intervals=taps.slice(1).map((t,i)=>t-taps[i]).sort((a,b)=>a-b);
 const mid=Math.floor(intervals.length/2),median=intervals.length%2?intervals[mid]:(intervals[mid-1]+intervals[mid])/2;
 const valid=intervals.filter(x=>Math.abs(x-median)<=median*.25);
 if(valid.length<2)return {taps,bpm:null};
 const bpm=Math.round(600000/ (valid.reduce((a,b)=>a+b,0)/valid.length))/10;
 return {taps,bpm:bpm>=40&&bpm<=240?bpm:null};
}
