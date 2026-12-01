// Workspace native session owner. Recording attaches to the running hardware clock;
// it must never open another ASIO client. Keep this explicit until transport/AV parity is verified.
import {randomUUID} from 'node:crypto';
import {openNativeSignalSession} from './native-signal-session.mjs';
import {createNativeDryRecorder} from './native-dry-recorder.mjs';

export function createNativeWorkspace(engine,owner,{openSession=openNativeSignalSession,allowSynthetic=false}={}){
  let current=null,lastError='';
  function status(){
    return {ok:true,state:current?.state||'closed',profile:current?.session?.profile||null,requested:current?.profile||null,
      recording:Boolean(current?.recorder),owner:owner.status(),graph:current?.session?.stats()||null,lastError};
  }
  async function start(profile){
    if(current)throw Object.assign(new Error('Native workspace already active'),{statusCode:409});
    if(profile?.backend!=='asio'&&!(allowSynthetic&&profile?.backend==='synthetic'))throw Object.assign(new Error('Native workspace requires ASIO'),{statusCode:400});
    if(profile.backend==='asio'&&(typeof profile.device!=='string'||!profile.device.trim()))throw Object.assign(new Error('Select a specific ASIO driver'),{statusCode:400});
    const lease=owner.acquire('native-workspace',randomUUID());
    const entry={state:'opening',profile:{...profile},lease,session:null,recorder:null,opening:null,closing:null};
    current=entry;lastError='';
    entry.opening=(async()=>{
      try{
        entry.session=await openSession(engine,{profile:entry.profile,onDryInput:block=>entry.recorder?.push(block)});
        entry.state='active';
        void entry.session.done.then(result=>{
          if(current!==entry||entry.closing)return;
          lastError=result.error||'Native device closed unexpectedly';
          entry.recorder?.interrupt(lastError);
          void stop({force:true}).catch(e=>{lastError=e.message;});
        });
        return status();
      }catch(e){lastError=e.message;lease.release();if(current===entry)current=null;throw e;}
    })();
    return entry.opening;
  }
  function record(opts){
    const entry=current;
    if(!entry||entry.state!=='active'||!entry.session)throw Object.assign(new Error('Native workspace is not active'),{statusCode:409});
    if(entry.recorder)throw Object.assign(new Error('Native workspace is already recording'),{statusCode:409});
    if(opts.backend!==entry.profile.backend||(opts.device||'')!==(entry.profile.device||'')||opts.sampleRate!==entry.session.profile.requestedSampleRate||opts.block!==entry.session.profile.requestedBlockFrames)
      throw Object.assign(new Error('Recording configuration differs from the active hardware session. Close and reopen it explicitly.'),{statusCode:409});
    const handle=createNativeDryRecorder(entry.session.profile,opts);entry.recorder=handle;
    void handle.done.then(()=>{if(entry.recorder===handle)entry.recorder=null;});
    return handle;
  }
  async function stop({force=false}={}){
    const entry=current;if(!entry)return status();
    if(entry.closing)return entry.closing;
    if(entry.recorder&&!force)throw Object.assign(new Error('Stop recording before closing the native workspace'),{statusCode:409});
    entry.closing=(async()=>{
      try{
        await entry.opening;
        entry.state='closing';
        if(entry.recorder){
          entry.recorder.interrupt('Native workspace closed during recording');
          await entry.recorder.done;
        }
        const result=await entry.session.close();
        if(!result.ok)lastError ||= result.error||'Native device stopped with errors';
      }catch(e){lastError=e.message;throw e;}
      finally{entry.lease.release();if(current===entry)current=null;}
      return status();
    })();
    return entry.closing;
  }
  return {start,stop,record,status,active:()=>Boolean(current)};
}
