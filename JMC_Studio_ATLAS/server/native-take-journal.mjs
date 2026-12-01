// Persistent recovery for native takes. Only an acknowledged prefix is downloadable.
// Never rewrite or truncate source recordings during recovery.
import {randomUUID} from 'node:crypto';
import {mkdir,open,rename,readFile,readdir,lstat,rm} from 'node:fs/promises';
import path from 'node:path';
import {createReadStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';

const validId=id=>typeof id==='string'&&/^rec-[0-9a-f-]{12,36}$/.test(id);
const validChannel=c=>Number.isInteger(c)&&c>=0&&c<32;
const error=(message,statusCode=400)=>Object.assign(new Error(message),{statusCode});
const bytesFor=format=>format==='pcm24'?3:4;
const maxFrames=format=>Math.floor((0xffffffff-37)/bytesFor(format));
function waveHeader(rate,frames,format){
  const bytes=bytesFor(format),n=frames*bytes,b=Buffer.alloc(44);
  b.write('RIFF',0);b.writeUInt32LE(36+n+n%2,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
  b.writeUInt16LE(format==='pcm24'?1:3,20);b.writeUInt16LE(1,22);b.writeUInt32LE(rate,24);
  b.writeUInt32LE(rate*bytes,28);b.writeUInt16LE(bytes,32);b.writeUInt16LE(bytes*8,34);
  b.write('data',36);b.writeUInt32LE(n,40);return b;
}
async function atomicManifest(dir,data){
  const temp=path.join(dir,'manifest-'+randomUUID()+'.tmp');
  const f=await open(temp,'wx',0o600);
  try{await f.writeFile(JSON.stringify(data));await f.sync();}finally{await f.close();}
  try{await rename(temp,path.join(dir,'manifest.json'));}
  catch(e){await rm(temp,{force:true}).catch(()=>{});throw e;}
  // On POSIX, also persist the directory entry. Windows does not generally allow fsync on directories.
  if(process.platform!=='win32'){const d=await open(dir,'r');try{await d.sync();}finally{await d.close();}}
}
export function createNativeTakeJournal(root){
  const base=path.resolve(root);
  const dirFor=id=>{if(!validId(id))throw error('Invalid recording ID');return path.join(base,id);};
  function fileName(m,c){return m.attached?'take-ch'+c+'.wav':'take_ch'+String(c+1).padStart(2,'0')+'.wav';}
  async function read(id){
    const dir=dirFor(id),st=await lstat(dir);
    if(!st.isDirectory()||st.isSymbolicLink())throw error('Invalid recording directory');
    const manifest=path.join(dir,'manifest.json'),ms=await lstat(manifest);
    if(!ms.isFile()||ms.isSymbolicLink()||ms.size>64*1024)throw error('Invalid take manifest');
    const m=JSON.parse(await readFile(manifest,'utf8'));
    if(m.version!==1||m.id!==id||!Array.isArray(m.arm)||!m.arm.length||m.arm.length>32||!m.arm.every(validChannel)||new Set(m.arm).size!==m.arm.length||
      !['float32','pcm24'].includes(m.format)||!['starting','recording','done','interrupted'].includes(m.state)||
      !Number.isSafeInteger(m.frames)||m.frames<0||m.frames>maxFrames(m.format)||!Number.isInteger(m.sampleRate)||m.sampleRate<8000||m.sampleRate>384000)throw error('Invalid take manifest');
    return {m,dir};
  }
  async function verifiedFiles(m,dir){
    const bytes=m.frames*bytesFor(m.format),files=[];
    if(!bytes)return files;
    for(const c of m.arm){
      const file=path.join(dir,fileName(m,c));
      try{
        const st=await lstat(file);
        if(!st.isFile()||st.isSymbolicLink()||st.size<44+bytes)continue;
        // A legacy worker has no prefix checkpoints, but its final manifest is only written
        // after the real result. Verify the ordinary WAV header before exposing that data.
        const f=await open(file,'r');
        try{
          const h=Buffer.alloc(44),{bytesRead}=await f.read(h,0,44,0);
          if(bytesRead!==44||h.toString('ascii',0,4)!=='RIFF'||h.toString('ascii',8,16)!=='WAVEfmt '||
            h.toString('ascii',36,40)!=='data'||h.readUInt16LE(22)!==1||
            h.readUInt16LE(20)!==(m.format==='pcm24'?1:3)||h.readUInt32LE(24)!==m.sampleRate||
            h.readUInt16LE(34)!==bytesFor(m.format)*8)continue;
          if(!m.attached&&h.readUInt32LE(40)<bytes)continue;
          files.push({channel:c,file,frames:m.frames});
        }finally{await f.close();}
      }catch{/* Missing or damaged channel is not exposed. Keep original bytes. */}
    }
    // Recovery is aligned across every armed channel. Do not silently drop a channel.
    return files.length===m.arm.length?files:[];
  }
  async function begin(meta){
    const dir=dirFor(meta.id);
    await mkdir(base,{recursive:true,mode:0o700});
    await mkdir(dir,{mode:0o700});
    let m={version:1,id:meta.id,state:'starting',frames:0,sampleRate:meta.sampleRate,format:meta.format,arm:[...meta.arm],
      attached:Boolean(meta.attached),backend:meta.backend,device:meta.device||'',startedAt:Date.now(),updatedAt:Date.now(),
      projectPositionSec:Number.isFinite(meta.projectPositionSec)&&meta.projectPositionSec>=0?meta.projectPositionSec:null};
    await atomicManifest(dir,m);
    let chain=Promise.resolve();
    function update(patch){
      // Updates are serialized: an older checkpoint cannot overwrite final metadata.
      const next=chain.then(async()=>{const data={...m,...patch,updatedAt:Date.now()};await atomicManifest(dir,data);m=data;});
      chain=next.catch(()=>{});return next;
    }
    return {dir,
      checkpoint:({frames,sampleRate})=>update({state:'recording',frames,sampleRate}),
      async finish(result){
        await chain;
        const rate=result?.sampleRate??m.sampleRate;
        const frames=Number.isSafeInteger(result?.writtenFrames)&&result.writtenFrames>=0&&result.writtenFrames<=maxFrames(m.format)?result.writtenFrames:m.frames;
        // Only publish a larger final prefix after all channel files are present and synced.
        let confirmed=m.frames,ok=false;
        if(Number.isInteger(rate)&&rate>=8000&&rate<=384000&&frames>0){
          const candidate={...m,frames,sampleRate:rate};
          const files=await verifiedFiles(candidate,dir);
          if(files.length===m.arm.length){
            for(const entry of files){const f=await open(entry.file,'r+');try{await f.sync();}finally{await f.close();}}
            confirmed=frames;ok=Boolean(result?.ok&&!result.interrupted&&!result.overrunFrames&&!result.deviceXruns);
          }
        }
        await update({state:ok?'done':'interrupted',sampleRate:confirmed===frames?rate:m.sampleRate,frames:confirmed,
          reason:ok?'':String(result?.error||'Take interrupted or not fully verified').slice(0,1024)});
        return {ok,frames:confirmed};
      }
    };
  }
  async function list(exclude=new Set()){
    let names;
    try{names=await readdir(base);}catch(e){if(e.code==='ENOENT')return [];throw e;}
    const items=[];
    for(const id of names.filter(validId)){
      if(exclude.has(id))continue;
      try{
        const {m,dir}=await read(id),files=await verifiedFiles(m,dir);
        items.push({id,state:m.state==='done'&&files.length?'done':'interrupted',recoverable:files.length>0,
          frames:files.length?m.frames:0,sampleRate:m.sampleRate,format:m.format,arm:m.arm,backend:m.backend,device:m.device,
          startedAt:m.startedAt,updatedAt:m.updatedAt,projectPositionSec:m.projectPositionSec,
          reason:files.length?m.reason||'': 'No verified audio prefix; original files retained.'});
      }catch{/* Ignore foreign/corrupt manifests, never delete files. */}
    }
    return items.sort((a,b)=>b.startedAt-a.startedAt);
  }
  async function download(id,channel,res){
    const {m,dir}=await read(id),files=await verifiedFiles(m,dir),f=files.find(x=>x.channel===channel);
    if(!f)throw error('No verified channel available',404);
    const n=m.frames*bytesFor(m.format),header=waveHeader(m.sampleRate,m.frames,m.format);
    res.writeHead(200,{'Content-Type':'audio/wav','Content-Length':44+n+n%2,'Cache-Control':'no-store',
      'Content-Disposition':'attachment; filename="'+m.id+'-in'+(channel+1)+'.wav"'});
    // Stream only the acknowledged PCM bytes, adding a fresh header and RIFF pad.
    // Source may contain additional unacknowledged data after the recoverable prefix.
    async function* chunks(){yield header;for await(const chunk of createReadStream(f.file,{start:44,end:43+n}))yield chunk;if(n%2)yield Buffer.alloc(1);}
    await pipeline(chunks(),res);
  }
  async function discard(id){const {dir}=await read(id);await rm(dir,{recursive:true,force:true});}
  return {begin,list,download,discard};
}
