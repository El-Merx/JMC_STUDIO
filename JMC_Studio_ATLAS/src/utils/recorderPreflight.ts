/** Start and stop the encoder before the audible count-in. No data is retained.
 * This does not guarantee a subsequent start; the downbeat guard still applies. */
export function warmRecorder(recorder:MediaRecorder,timeoutMs=4000):Promise<void>{
 return new Promise((resolve,reject)=>{
  let settled=false;let timer:ReturnType<typeof setTimeout>;
  const finish=(error?:Error)=>{if(settled)return;settled=true;clearTimeout(timer);recorder.onstart=null;recorder.onstop=null;recorder.onerror=null;recorder.ondataavailable=null;if(error){try{if(recorder.state!=='inactive')recorder.stop();}catch{}reject(error);}else resolve();};
  recorder.ondataavailable=()=>{};
  recorder.onstart=()=>{try{if(recorder.state!=='inactive')recorder.stop();}catch{finish(Error('No se pudo finalizar la preparación de cámara.'));}};
  recorder.onstop=()=>finish();
  recorder.onerror=()=>finish(Error('No se pudo preparar el codificador de cámara.'));
  timer=setTimeout(()=>finish(Error('La cámara no confirmó su preparación. Reintenta antes del conteo.')),timeoutMs);
  try{recorder.start(100);}catch{finish(Error('No se pudo preparar la grabación de video.'));}
 });
}
