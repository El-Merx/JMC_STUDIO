/** Drain control-plane writes before reusing a project's numeric track IDs. */
export class SessionCommandBarrier {
 private pending=new Set<Promise<unknown>>();
 private closing=false;
 get transitioning(){return this.closing;}
 begin(){if(this.closing)return false;this.closing=true;return true;}
 end(){this.closing=false;}
 track<T>(p:Promise<T>):Promise<T>{
  this.pending.add(p);
  void p.then(()=>this.pending.delete(p),()=>this.pending.delete(p));
  return p;
 }
 async drain(){while(this.pending.size)await Promise.allSettled([...this.pending]);}
}
export interface ProjectTrackCleanup {
 stopTransport:()=>Promise<unknown>;
 readNativeTrackIds:()=>Promise<number[]>;
 retireRoute:(id:number)=>Promise<unknown>;
 retireInstances:()=>Promise<unknown>;
 removeNativeTrack:(id:number)=>Promise<unknown>;
 releaseMedia:()=>Promise<unknown>;
}
/** Never close or reconfigure the hardware device to switch projects. */
export async function retireProjectTracks(previousIds:number[],ops:ProjectTrackCleanup){
 await ops.stopTransport();
 const nativeIds=await ops.readNativeTrackIds();
 for(const id of new Set([...previousIds,...nativeIds]))await ops.retireRoute(id);
 await ops.retireInstances();
 for(const id of nativeIds)await ops.removeNativeTrack(id);
 const remaining=await ops.readNativeTrackIds();
 if(remaining.length)throw Error('El motor conserva pistas de la sesión anterior: '+remaining.join(', '));
 await ops.releaseMedia();
}
