// Minimal non-fragmented ISO BMFF writer for AVC (AVCC) + AAC-LC. One chunk per track,
// no B frames; reject invalid encoder order rather than silently mislabel timestamps.
export type EncodedSample={data:Uint8Array;timestamp:number;duration:number;key:boolean};
const bytes=(...n:number[])=>new Uint8Array(n);
const text=(s:string)=>new TextEncoder().encode(s);
const u16=(n:number)=>bytes(n>>>8,n);
const u32=(n:number)=>bytes(n>>>24,n>>>16,n>>>8,n);
const zeros=(n:number)=>new Uint8Array(n);
function join(...a:Uint8Array[]){const b=new Uint8Array(a.reduce((s,x)=>s+x.length,0));let p=0;for(const x of a){b.set(x,p);p+=x.length;}return b;}
const box=(name:string,...a:Uint8Array[])=>{const b=join(...a);return join(u32(b.length+8),text(name),b);};
const full=(name:string,flags:number,...a:Uint8Array[])=>box(name,u32(flags),...a);
const matrix=join(u32(65536),u32(0),u32(0),u32(0),u32(65536),u32(0),u32(0),u32(0),u32(0x40000000));
function descriptor(tag:number,b:Uint8Array){if(b.length>=128)throw Error('Descriptor AAC demasiado grande.');return join(bytes(tag,b.length),b);}
function sampleEntry(video:boolean,description:Uint8Array,w:number,h:number,sr:number){
 if(video)return box('avc1',zeros(6),u16(1),zeros(16),u16(w),u16(h),u32(0x00480000),u32(0x00480000),u32(0),u16(1),zeros(32),u16(24),u16(0xffff),box('avcC',description));
 const d=descriptor(0x04,join(bytes(0x40,0x15,0,0,0),u32(320000),u32(192000),descriptor(0x05,description)));
 return box('mp4a',zeros(6),u16(1),zeros(8),u16(2),u16(16),zeros(4),u32(sr*65536),full('esds',0,descriptor(0x03,join(u16(1),bytes(0),d,descriptor(0x06,bytes(2))))));
}
export function frameClock(i:number,fps:number){return Math.round(i*1e6/fps);}
function track(samples:EncodedSample[],description:Uint8Array,video:boolean,offset:number,w:number,h:number,rate:number,durationMs:number,step:number){
 if(!samples.length||!description.length)throw Error('El codificador no produjo datos de configuración.');
 const id=video?1:2;const durations=samples.map((s,i)=>{if(i&&s.timestamp<=samples[i-1].timestamp)throw Error('El codificador devolvió muestras fuera de orden.');return step;});
 const mediaDuration=durations.reduce((a,b)=>a+b,0),skip=Math.max(0,Math.round(-samples[0].timestamp*rate/1e6)),movieDuration=Math.min(durationMs,Math.floor((mediaDuration-skip)/rate*1000));
 const tkhd=full('tkhd',7,zeros(8),u32(id),u32(0),u32(movieDuration),zeros(8),u16(0),u16(0),u16(video?0:256),u16(0),matrix,u32(video?w*65536:0),u32(video?h*65536:0));
 const mdhd=full('mdhd',0,zeros(8),u32(rate),u32(mediaDuration),u16(0x55c4),u16(0));
 const hdlr=full('hdlr',0,u32(0),text(video?'vide':'soun'),zeros(12),text(video?'Video\0':'Audio\0'));
 const stbl=box('stbl',full('stsd',0,u32(1),sampleEntry(video,description,w,h,rate)),full('stts',0,u32(1),u32(samples.length),u32(step)),full('stsc',0,u32(1),u32(1),u32(samples.length),u32(1)),full('stsz',0,u32(0),u32(samples.length),...samples.map(s=>u32(s.data.length))),full('stco',0,u32(1),u32(offset)),...(video?[full('stss',0,u32(samples.filter(s=>s.key).length),...samples.flatMap((s,i)=>s.key?[u32(i+1)]:[]))]:[]));
 const minf=box('minf',video?full('vmhd',1,zeros(8)):full('smhd',0,zeros(4)),box('dinf',full('dref',0,u32(1),full('url ',1))),stbl);
 // AAC encoder may report negative priming timestamp. Skip that priming with an edit list.
 const edit=box('edts',full('elst',0,u32(1),u32(movieDuration),u32(skip),u16(1),u16(0)));
 return box('trak',tkhd,edit,box('mdia',mdhd,hdlr,minf));
}
export function muxMp4(video:EncodedSample[],audio:EncodedSample[],avcc:Uint8Array,asc:Uint8Array,width:number,height:number,fps:number,sr:number){
 if(!video.length||!audio.length||!video[0].key||avcc[0]!==1)throw Error('Flujo AVC/AAC incompleto.');
 const total=(s:EncodedSample[])=>s.reduce((n,x)=>n+x.data.length,0);const vsize=total(video),asize=total(audio);
 if(vsize+asize>0x70000000)throw Error('Exportación supera el límite seguro de 1,75 GiB.');
 const ftyp=box('ftyp',text('isom'),u32(512),text('isomiso2avc1mp41'));
 const duration=Math.round(video.length/fps*1000),vOff=ftyp.length+8,aOff=vOff+vsize;
 const mvhd=full('mvhd',0,zeros(8),u32(1000),u32(duration),u32(65536),u16(256),zeros(10),matrix,zeros(24),u32(3));
 const moov=box('moov',mvhd,track(video,avcc,true,vOff,width,height,fps*1000,duration,1000),track(audio,asc,false,aOff,0,0,sr,duration,1024));
 return new Blob([ftyp,join(u32(vsize+asize+8),text('mdat')),...video.map(s=>s.data),...audio.map(s=>s.data),moov] as BlobPart[],{type:'video/mp4'});
}

// Matroska/WebM: finite Segment, explicit frame clock, Opus codec delay, cluster
// offsets and video cue points. Keep payloads as Blob parts (no giant media copy).
const id=(n:number)=>{const arr:number[]=[];while(n){arr.unshift(n&255);n>>>=8;}return bytes(...arr);};
function ebSize(n:number){for(let len=1;len<=7;len++){if(n<2**(7*len)-1){const a=new Uint8Array(len);let v=n;for(let i=len-1;i>=0;i--){a[i]=v%256;v=Math.floor(v/256);}a[0]|=1<<(8-len);return a;}}throw Error('Elemento WebM demasiado grande.');}
function ebUint(n:number){const a:number[]=[];do{a.unshift(n%256);n=Math.floor(n/256);}while(n>0);return bytes(...a);}
const eb=(i:number,...p:Uint8Array[])=>{const data=join(...p);return join(id(i),ebSize(data.length),data);};
const eu=(i:number,v:number)=>eb(i,ebUint(v));const es=(i:number,v:string)=>eb(i,text(v));
const eFloat=(i:number,v:number)=>{const a=new Uint8Array(8);new DataView(a.buffer).setFloat64(0,v);return eb(i,a);};
const eInt64=(i:number,v:number)=>{const a=new Uint8Array(8);new DataView(a.buffer).setBigInt64(0,BigInt(Math.round(v)));return eb(i,a);};
export function muxWebm(video:EncodedSample[],audio:EncodedSample[],opus:Uint8Array,width:number,height:number,fps:number,codec:'vp8'|'vp9'){
 if(!video.length||!audio.length||!video[0].key||opus.length<19||new TextDecoder().decode(opus.subarray(0,8))!=='OpusHead')throw Error('Flujo VP8/VP9 + Opus incompleto.');
 const scale=100000,delay=new DataView(opus.buffer,opus.byteOffset,opus.byteLength).getUint16(10,true)/48000*1e6,duration=video.length/fps*1e6;
 const header=eb(0x1a45dfa3,eu(0x4286,1),eu(0x42f7,1),eu(0x42f2,4),eu(0x42f3,8),es(0x4282,'webm'),eu(0x4287,4),eu(0x4285,2));
 const info=eb(0x1549a966,eu(0x2ad7b1,scale),eFloat(0x4489,duration*1000/scale),es(0x4d80,'JMC ATLAS P2'),es(0x5741,'JMC ATLAS P2'));
 const tracks=eb(0x1654ae6b,eb(0xae,eu(0xd7,1),eu(0x73c5,1),eu(0x83,1),eu(0x9c,0),es(0x86,codec==='vp8'?'V_VP8':'V_VP9'),eu(0x23e383,Math.round(1e9/fps)),eb(0xe0,eu(0xb0,width),eu(0xba,height))),eb(0xae,eu(0xd7,2),eu(0x73c5,2),eu(0x83,2),eu(0x9c,0),es(0x86,'A_OPUS'),eb(0x63a2,opus),eu(0x56aa,Math.round(delay*1000)),eu(0x56bb,80000000),eb(0xe1,eFloat(0xb5,48000),eu(0x9f,2))));
 const items=[...video.map(s=>({s,track:1,t:Math.round(s.timestamp*1000/scale)})),...audio.map(s=>({s,track:2,t:Math.max(0,Math.round((s.timestamp-audio[0].timestamp)*1000/scale))}))].sort((a,b)=>a.t-b.t||a.track-b.track);
 const clusters:Blob[]=[],cues:Uint8Array[]=[];let base=-1,parts:BlobPart[]=[],size=0,position=info.length+tracks.length;
 const close=()=>{if(base<0)return;const prefix=join(id(0x1f43b675),ebSize(size));const c=new Blob([prefix,...parts]);clusters.push(c);position+=c.size;parts=[];size=0;};
 const append=(p:Uint8Array|Blob)=>{parts.push(p as BlobPart);size+=p instanceof Blob?p.size:p.length;};
 for(const {s,track,t} of items){if(base<0||t-base>20000||(track===1&&s.key&&t>base)){close();base=t;append(eu(0xe7,base));}
  if(track===1&&s.key)cues.push(eb(0xbb,eu(0xb3,t),eb(0xb7,eu(0xf7,1),eu(0xf1,position))));
  const relative=t-base,head=join(bytes(0x80|track),u16(relative),bytes(track===1&&s.key?0x80:0));
  if(track===2&&s===audio.at(-1)){
   const end=s.timestamp-audio[0].timestamp-delay+(s.duration||20000),padding=Math.max(0,(end-duration)*1000);
   const block=join(id(0xa1),ebSize(head.length+s.data.length),head),discard=eInt64(0x75a2,padding),group=join(id(0xa0),ebSize(block.length+s.data.length+discard.length));append(group);append(block);append(s.data);append(discard);
  }else{append(join(id(0xa3),ebSize(head.length+s.data.length),head));append(s.data);}
 }
 close();const cueBox=eb(0x1c53bb6b,...cues);const segmentLength=info.length+tracks.length+clusters.reduce((n,b)=>n+b.size,0)+cueBox.length;
 return new Blob([header,join(id(0x18538067),ebSize(segmentLength)),info,tracks,...clusters,cueBox] as BlobPart[],{type:'video/webm'});
}
