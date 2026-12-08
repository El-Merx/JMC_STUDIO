/** Renderer-only protection, fed by the existing authoritative C++ clock poll.
 * Never changes ASIO, the sample clock, monitor routing, video time or export.
 * Hysteresis avoids switching UI cadence repeatedly near the deadline.
 */
export interface DeadlineTelemetry {
  sampleRate:number;blockSize:number;callbacksProcessed:number;
  xruns:number;lastBlockMs:number;p99BlockMs:number;
}
export function deadlineLoad(t:Partial<DeadlineTelemetry>|null|undefined):number|null{
  if(!t||!Number.isFinite(t.sampleRate)||!Number.isFinite(t.blockSize)||
    Number(t.sampleRate)<=0||Number(t.blockSize)<=0||
    !Number.isFinite(t.p99BlockMs)||!Number.isFinite(t.lastBlockMs)||
    Number(t.p99BlockMs)<0||Number(t.lastBlockMs)<0)return null;
  const period=Number(t.blockSize)*1000/Number(t.sampleRate);
  return Math.max(Number(t.p99BlockMs),Number(t.lastBlockMs))/period;
}
export class AudioPriorityGovernor {
  private key='';
  private callbacks=-1;
  private xruns=0;
  private high=0;
  private healthySince:number|null=null;
  private protectedMode=false;
  private lastSampleAt=-Infinity;
  reset(){
    this.key='';this.callbacks=-1;this.xruns=0;this.high=0;
    this.healthySince=null;this.protectedMode=false;this.lastSampleAt=-Infinity;
  }
  update(key:string,active:boolean,t:DeadlineTelemetry|null,now:number):void{
    if(!active||!t||!Number.isFinite(now)){this.reset();return;}
    if(key!==this.key||t.callbacksProcessed<this.callbacks||t.xruns<this.xruns){
      this.reset();this.key=key;this.xruns=t.xruns;
    }
    const load=deadlineLoad(t);
    if(load===null||!Number.isFinite(t.callbacksProcessed)||!Number.isFinite(t.xruns))return;
    if(t.callbacksProcessed===this.callbacks)return;
    this.callbacks=t.callbacksProcessed;
    this.lastSampleAt=now;
    const missed=t.xruns>this.xruns;
    this.xruns=t.xruns;
    if(missed||load>=.8){
      this.high++;this.healthySince=null;
      if(missed||this.high>=3)this.protectedMode=true;
    }else{
      this.high=0;
      if(load<=.55){
        if(this.healthySince===null)this.healthySince=now;
        if(now-this.healthySince>=5000)this.protectedMode=false;
      }else this.healthySince=null;
    }
  }
  uiInterval(normalMs:number,now:number):number{
    if(now-this.lastSampleAt>1500)return normalMs;
    return this.protectedMode?Math.max(100,normalMs):normalMs;
  }
  isProtecting(now:number){return this.protectedMode&&now-this.lastSampleAt<=1500;}
}
