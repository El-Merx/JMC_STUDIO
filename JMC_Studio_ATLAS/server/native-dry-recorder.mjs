// Asynchronous mono WAV capture from the shared native session. No disk I/O on the
// device callback. Bounded queue, exact sequence checking, no fabricated missing audio.
import { EventEmitter } from 'node:events';
import { open } from 'node:fs/promises';
import path from 'node:path';

function header(rate,frames,format) {
  const bytes=format==='pcm24'?3:4, n=frames*bytes;
  const b=Buffer.alloc(44);
  b.write('RIFF',0);b.writeUInt32LE(36+n+(n%2),4);b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16);b.writeUInt16LE(format==='pcm24'?1:3,20);b.writeUInt16LE(1,22);
  b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*bytes,28);b.writeUInt16LE(bytes,32);b.writeUInt16LE(bytes*8,34);
  b.write('data',36);b.writeUInt32LE(n,40);return b;
}
async function writeAll(file,buffer,position) {
  let off=0;
  while(off<buffer.length) {
    const {bytesWritten}=await file.write(buffer,off,buffer.length-off,position+off);
    if(!bytesWritten)throw new Error('Incomplete WAV write');
    off+=bytesWritten;
  }
}
export function createNativeDryRecorder(profile, {arm, outDir, prefix='take',format='float32',durationSec, queueBlocks=128, onCheckpoint=null}) {
  if(!Array.isArray(arm)||!arm.length||new Set(arm).size!==arm.length||arm.some(c=>!Number.isInteger(c)||c<0||c>=profile.inputChannels))throw new Error('Invalid native recording channels');
  if(!['float32','pcm24'].includes(format)||!Number.isInteger(queueBlocks)||queueBlocks<1||queueBlocks>512||!/^[a-zA-Z0-9_-]+$/.test(prefix))throw new Error('Invalid native recording format');
  const ev=new EventEmitter(),bytes=format==='pcm24'?3:4;
  const queue=[],files=[];
  const maxFrames=Math.floor((0xffffffff-37)/bytes);
  queueBlocks=Math.min(queueBlocks,Math.max(1,Math.floor(32*1024*1024/(profile.blockFrames*profile.inputChannels*4))));
  const limit=durationSec>0?Math.min(maxFrames,Math.ceil(durationSec*profile.sampleRate)):maxFrames;
  let checkpointFrames=0;
  let accepted=0,written=0,firstSequence=null,lastSequence=null,fault='',running=false,stopping=false,pending=null,finalizing=false,initialized=false,resolveDone;
  ev.done=new Promise(resolve=>{resolveDone=resolve;});
  function fail(reason){fault ||= String(reason?.message||reason);stopping=true;running=false;drain();}
  async function finalize(){
    if(finalizing)return;finalizing=true;
    for(const f of files){
      try{await f.handle.truncate(44+written*bytes+(written*bytes%2));await writeAll(f.handle,header(profile.sampleRate,written,format),0);await f.handle.sync();}
      catch(e){fault ||= e.message;}
      finally{try{await f.handle.close();}catch(e){fault ||= e.message;}}
    }
    const ok=!fault&&written>0&&written===accepted;
    resolveDone({ok,backend:profile.backend,sampleRate:profile.sampleRate,format,capturedFrames:accepted,writtenFrames:written,
      overrunFrames:accepted-written,deviceXruns:0,interrupted:Boolean(fault),error:fault||(!written?'No audio captured':undefined),
      firstSequence,lastSequence,files:files.map(f=>({channel:f.channel,path:f.path,frames:written,peak:f.peak,rms:written?Math.sqrt(f.squares/written):0}))});
  }
  function drain(){
    if(pending||(!running&&!stopping)||finalizing||!initialized)return;
    pending=Promise.resolve().then(async()=>{
      while(queue.length){
        const block=queue.shift();
        const stats=[];
        for(const f of files){
          const b=Buffer.allocUnsafe(block.frames*bytes);
          let peak=0,squares=0;
          for(let i=0;i<block.frames;i++){
            const sample=block.samples[i*profile.inputChannels+f.channel];
            if(!Number.isFinite(sample))throw new Error('Non-finite native input');
            if(format==='float32')b.writeFloatLE(sample,i*4);
            else b.writeIntLE(Math.max(-8388608,Math.min(8388607,Math.round(sample*8388608))),i*3,3);
            peak=Math.max(peak,Math.abs(sample));squares+=sample*sample;
          }
          await writeAll(f.handle,b,44+written*bytes);stats.push({f,peak,squares});
        }
        written+=block.frames;
        for(const {f,peak,squares} of stats){f.peak=Math.max(f.peak,peak);f.squares+=squares;}
        ev.emit('progress',{elapsedSec:written/profile.sampleRate,capturedFrames:accepted,overrunFrames:0,ringFill:queue.length/queueBlocks});
        // Commit only complete, aligned prefixes of every channel. A crash after this
        // checkpoint can lose the tail, never manufacture missing samples.
        if(onCheckpoint && written-checkpointFrames>=profile.sampleRate){
          for(const f of files)await f.handle.sync();
          await onCheckpoint({frames:written,sampleRate:profile.sampleRate});
          checkpointFrames=written;
        }
      }
    }).catch(e=>{fault ||= e.message;stopping=true;running=false;queue.length=0;}).finally(()=>{
      pending=null;if(queue.length)drain();else if(stopping)void finalize();
    });
  }
  ev.push=block=>{
    if(!running||stopping)return;
    if(block.frames!==profile.blockFrames||block.channels!==profile.inputChannels||!(block.samples instanceof Float32Array)||block.samples.length!==block.frames*block.channels||!Number.isSafeInteger(block.sequence)){
      fail('Native capture format changed');return;
    }
    if(lastSequence!==null&&block.sequence!==lastSequence+1){fail('Native capture sequence gap');return;}
    if(queue.length>=queueBlocks){fail('Native dry recorder queue overflow');return;}
    const frames=Math.min(block.frames,limit-accepted);
    if(frames<=0){ev.stop();return;}
    firstSequence ??= block.sequence;lastSequence=block.sequence;
    queue.push({...block,frames});accepted+=frames;
    if(accepted>=limit){running=false;stopping=true;}
    drain();
  };
  ev.stop=()=>{stopping=true;running=false;drain();return ev.done;};
  ev.kill=()=>fail('Native capture interrupted');
  ev.interrupt=reason=>fail(reason||'Native device disconnected');
  // Start asynchronously so consumers can install listeners before readiness is emitted.
  void (async()=>{
    try{
      for(const channel of arm){
        const p=path.join(outDir,prefix+'-ch'+channel+'.wav');
        const handle=await open(p,'wx');files.push({channel,path:p,handle,peak:0,squares:0});
        await writeAll(handle,header(profile.sampleRate,0,format),0);
      }
      initialized=true;
      if(stopping){await finalize();return;}
      running=true;
      ev.emit('started',{event:'started',ok:true,backend:profile.backend,sampleRate:profile.sampleRate,blockFrames:profile.blockFrames,
        deviceChannels:profile.inputChannels,outputChannels:profile.outputChannels,inputLatencyFrames:profile.inputLatencyFrames,
        requestedSampleRate:profile.requestedSampleRate,requestedBlockFrames:profile.requestedBlockFrames});
    }catch(e){fault ||= e.message;stopping=true;running=false;await finalize();}
  })();
  return ev;
}
