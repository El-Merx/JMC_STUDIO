/**
 * Sequential stereo WAV writer. Keeps one bounded scratch chunk; final Blob
 * owns immutable pieces. No full-length AudioBuffer or interleaved ArrayBuffer.
 * This is chunked Blob output, not a promise of physical disk-backed storage.
 */
export class MasterWavWriter {
  private readonly chunkFrames=16384;
  private readonly parts:Blob[]=[];
  private chunk:ArrayBuffer;
  private used=0;
  private written=0;
  private finished=false;
  constructor(private readonly sampleRate:number,private readonly frames:number,private readonly float32:boolean) {
    const bytes=frames*(float32?8:4);
    if(!Number.isSafeInteger(frames)||frames<1||!Number.isInteger(sampleRate)||sampleRate<8000||sampleRate>384000||bytes>0xffffffff-36)
      throw Error('Tamaño o frecuencia WAV fuera de límites RIFF.');
    this.chunk=new ArrayBuffer(this.chunkFrames*this.bytesPerFrame);
  }
  private get bytesPerFrame(){return this.float32?8:4;}
  private flush(){
    if(!this.used)return;
    this.parts.push(new Blob([new Uint8Array(this.chunk,0,this.used*this.bytesPerFrame)]));
    this.used=0;
  }
  write(l:Float32Array,r:Float32Array,offset:number){
    if(this.finished||offset!==this.written||l.length!==r.length||offset+l.length>this.frames)
      throw Error('Bloques PCM incompletos o fuera de orden.');
    const v=new DataView(this.chunk);
    const pcm16=(s:number)=>{const x=Math.min(1,Math.max(-1,s));return Math.round(x*(x<0?32768:32767));};
    for(let i=0;i<l.length;i++){
      const p=this.used*this.bytesPerFrame;
      if(!Number.isFinite(l[i])||!Number.isFinite(r[i]))throw Error('PCM no finito en el máster.');
      if(this.float32){v.setFloat32(p,l[i],true);v.setFloat32(p+4,r[i],true);}
      else{v.setInt16(p,pcm16(l[i]),true);v.setInt16(p+2,pcm16(r[i]),true);}
      this.used++;this.written++;
      if(this.used===this.chunkFrames)this.flush();
    }
  }
  finish():Blob{
    if(this.finished||this.written!==this.frames)throw Error('Exportación WAV incompleta.');
    this.finished=true;this.flush();
    const dataBytes=this.frames*this.bytesPerFrame,v=new DataView(new ArrayBuffer(44));
    const label=(p:number,s:string)=>{for(let i=0;i<s.length;i++)v.setUint8(p+i,s.charCodeAt(i));};
    label(0,'RIFF');v.setUint32(4,dataBytes+36,true);label(8,'WAVE');label(12,'fmt ');
    v.setUint32(16,16,true);v.setUint16(20,this.float32?3:1,true);v.setUint16(22,2,true);
    v.setUint32(24,this.sampleRate,true);v.setUint32(28,this.sampleRate*this.bytesPerFrame,true);
    v.setUint16(32,this.bytesPerFrame,true);v.setUint16(34,this.float32?32:16,true);
    label(36,'data');v.setUint32(40,dataBytes,true);
    return new Blob([v.buffer,...this.parts],{type:'audio/wav'});
  }
}
