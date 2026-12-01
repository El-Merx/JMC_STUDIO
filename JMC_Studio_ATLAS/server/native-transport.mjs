// Native PCM timeline. Positions are integer frames at the negotiated hardware rate.
// Sources must be prepared before playback; no decoding, resampling or filesystem I/O on render.
const MAX_BYTES=64*1024*1024, MAX_TRACKS=64, MAX_BEATS=100000;
const integer=(v,min,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const finite=(v,min,max)=>typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max;
const invalid=message=>Object.assign(new Error(message),{statusCode:400});
export function createNativeTransport(profile){
  const rate=profile.sampleRate, frames=profile.blockFrames;
  let tracks=new Map(),bytes=0,beats=[],clickGain=0,position=0,anchor=null,loop=null,running=false,lastSequence=-1;
  let skippedBlocks=0,renderedBlocks=0;
  const clickLength=Math.max(1,Math.round(rate*.025));
  const click=[900,1600].map(hz=>Float32Array.from({length:clickLength},(_,i)=>Math.sin(2*Math.PI*hz*i/rate)*Math.sin(Math.PI*Math.min(1,i/(rate*.002))/2)*Math.exp(-6*i/clickLength)));
  function setTrack(spec){
    if(running)throw Object.assign(new Error('Stop native playback before replacing source PCM'),{statusCode:409});
    const {trackId,startFrame=0,channels,sampleRate,pcmBase64,gain=1,pan=0,muted=false,solo=false,busId='master'}=spec||{};
    if(!integer(trackId,0)||!integer(startFrame,0)||![1,2].includes(channels)||sampleRate!==rate||
      !finite(gain,0,4)||!finite(pan,-1,1)||typeof busId!=='string'||busId.length>128||
      typeof pcmBase64!=='string'||!pcmBase64.length||pcmBase64.length>Math.ceil(MAX_BYTES/3)*4||pcmBase64.length%4||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(pcmBase64)||spec.hasUnrenderedFx)throw invalid('Invalid PCM source, format or unrendered effects');
    const raw=Buffer.from(pcmBase64,'base64');
    if(!raw.length||raw.length%(channels*4)||bytes-(tracks.get(trackId)?.pcm.byteLength||0)+raw.length>MAX_BYTES||
       (!tracks.has(trackId)&&tracks.size>=MAX_TRACKS)||!integer(startFrame+raw.length/(channels*4),0))throw invalid('PCM source exceeds timeline limits');
    const pcm=new Float32Array(raw.length/4);
    for(let i=0;i<pcm.length;i++){
      const v=raw.readFloatLE(i*4);if(!finite(v,-16,16))throw invalid('Invalid PCM sample');pcm[i]=v;
    }
    bytes+=pcm.byteLength-(tracks.get(trackId)?.pcm.byteLength||0);
    tracks.set(trackId,{trackId,startFrame,channels,pcm,gain,pan,muted:Boolean(muted),solo:Boolean(solo),busId});
    return status();
  }
  function updateMix(trackId,patch={}){
    const t=tracks.get(trackId);if(!t)return false;
    if(finite(patch.gain,0,4))t.gain=patch.gain;
    if(finite(patch.pan,-1,1))t.pan=patch.pan;
    if(typeof patch.muted==='boolean')t.muted=patch.muted;
    if(typeof patch.solo==='boolean')t.solo=patch.solo;
    if(typeof patch.busId==='string'&&patch.busId.length<=128)t.busId=patch.busId||'master';
    return true;
  }
  function configure({beatFrames=[],gain=0,loopRange=null}={}){
    if(running)throw Object.assign(new Error('Stop native playback before changing timeline'),{statusCode:409});
    if(!Array.isArray(beatFrames)||beatFrames.length>MAX_BEATS||!finite(gain,0,1))throw invalid('Invalid click configuration');
    let previous=-1;
    const next=beatFrames.map(b=>{
      if(!integer(b?.frame,0)||b.frame<=previous)throw invalid('Beat frames must be strictly increasing');
      previous=b.frame;return {frame:b.frame,accent:Boolean(b.accent)};
    });
    if(loopRange&&(!integer(loopRange.start,0)||!integer(loopRange.end,loopRange.start+1)))throw invalid('Invalid loop frames');
    beats=next;clickGain=gain;loop=loopRange?{...loopRange}:null;return status();
  }
  function start({frame=0,sequence}={}){
    if(!integer(frame,0)|| (sequence!==undefined&&!integer(sequence,lastSequence+1)))throw invalid('Invalid native transport start');
    if(loop&&frame>=loop.end)throw invalid('Start position outside loop');
    position=frame;anchor={frame,sequence:sequence??null};running=true;skippedBlocks=0;renderedBlocks=0;return status();
  }
  function stop(){running=false;anchor=null;return status();}
  function clear(){stop();tracks.clear();bytes=0;beats=[];clickGain=0;loop=null;position=0;return status();}
  function status(){return {ok:true,running,positionFrames:position,sampleRate:rate,tracks:tracks.size,pcmBytes:bytes,skippedBlocks,renderedBlocks};}
  function projectFrame(absolute){
    if(loop&&absolute>=loop.end)return loop.start+(absolute-loop.start)%(loop.end-loop.start);
    return absolute;
  }
  function render(sequence,mixL,mixR,busAccum,anySolo,anyBusSolo){
    const previous=lastSequence;lastSequence=sequence;
    if(!running)return;
    if(anchor.sequence===null)anchor.sequence=sequence;
    if(sequence<anchor.sequence)return;
    if(previous>=anchor.sequence&&sequence>previous+1)skippedBlocks+=sequence-previous-1;
    const base=anchor.frame+(sequence-anchor.sequence)*frames;
    if(!Number.isSafeInteger(base+frames)){stop();return;}
    const anyPcmSolo=[...tracks.values()].some(t=>t.solo);
    for(const t of tracks.values()){
      const bus=busAccum.get(t.busId);
      if(t.muted||((anySolo||anyPcmSolo)&&!t.solo&&!bus?.bus.solo))continue;
      // Unknown group is not an implicit master fallback.
      if(t.busId!=='master'&&!bus)continue;
      const l=bus?.L||mixL,r=bus?.R||mixR;
      const gl=t.gain*(t.pan>0?Math.cos(t.pan*Math.PI/2):1),gr=t.gain*(t.pan<0?Math.cos(t.pan*Math.PI/2):1);
      for(let i=0;i<frames;i++){
        const f=projectFrame(base+i)-t.startFrame;
        if(f<0||f>=t.pcm.length/t.channels)continue;
        l[i]+=t.pcm[f*t.channels]*gl;r[i]+=t.pcm[f*t.channels+(t.channels-1)]*gr;
      }
    }
    // Click follows explicit beat-map frames, including irregular meter/tempo. It is not a
    // track recording source. Independent click level, master mute/level still apply.
    if(clickGain&&beats.length){
      for(let i=0;i<frames;i++){
        const f=projectFrame(base+i);let lo=0,hi=beats.length;
        while(lo<hi){const mid=(lo+hi)>>1;if(beats[mid].frame<=f)lo=mid+1;else hi=mid;}
        if(!lo)continue;const b=beats[lo-1],offset=f-b.frame;
        if(offset<clickLength){const x=click[b.accent?1:0][offset]*clickGain;mixL[i]+=x;mixR[i]+=x;}
      }
    }
    position=projectFrame(base+frames);renderedBlocks++;
  }
  return {setTrack,updateMix,configure,start,stop,clear,status,render,hasSolo:()=>running&&[...tracks.values()].some(t=>t.solo)};
}
