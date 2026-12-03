import { assertProjectSchema, PROJECT_SCHEMA_VERSION, type SavedProjectRecord, type SavedTrackRecord } from './projectStorage';
import type { TrackState } from '../types/studio';
export interface PcmSnapshot { sampleRate:number; channels:Float32Array[]; }
export const MAX_RECOVERY_PCM_BYTES = 192 * 1024 * 1024; // 192 MiB cap to protect IndexedDB from multi-GiB clones

const pcmCache=new WeakMap<AudioBuffer,PcmSnapshot>();

export function estimateAudioBufferPcmBytes(b: Pick<AudioBuffer, 'numberOfChannels' | 'length'> | null | undefined): number {
  if (!b || !Number.isFinite(b.numberOfChannels) || !Number.isFinite(b.length) || b.numberOfChannels <= 0 || b.length <= 0) {
    return 0;
  }
  return b.numberOfChannels * b.length * 4;
}

function buildOrGetCachedPcm(b: AudioBuffer): PcmSnapshot {
  let pcm = pcmCache.get(b);
  if (!pcm) {
    pcm = {
      sampleRate: b.sampleRate,
      channels: Array.from({ length: b.numberOfChannels }, (_, c) => new Float32Array(b.getChannelData(c))),
    };
    pcmCache.set(b, pcm);
  }
  return pcm;
}

export function snapshotTrack(
  t: TrackState,
  index?: number,
  allTracks?: readonly TrackState[],
  maxPcmBytes: number = MAX_RECOVERY_PCM_BYTES
): SavedTrackRecord {
  let pcm: PcmSnapshot | undefined;
  if (t.source === 'recorded' && t.audioBuffer && !t.pagedPcmSessionId && !t.nativeVstiWav) {
    const thisBytes = estimateAudioBufferPcmBytes(t.audioBuffer);
    let includedPriorBytes = 0;
    if (Array.isArray(allTracks) && typeof index === 'number' && index > 0) {
      for (let i = 0; i < index && i < allTracks.length; i++) {
        const prev = allTracks[i];
        if (prev && prev.source === 'recorded' && prev.audioBuffer && !prev.pagedPcmSessionId && !prev.nativeVstiWav) {
          const prevBytes = estimateAudioBufferPcmBytes(prev.audioBuffer);
          if (prevBytes > 0 && includedPriorBytes + prevBytes <= maxPcmBytes) {
            includedPriorBytes += prevBytes;
          }
        }
      }
    }
    if (thisBytes > 0 && includedPriorBytes + thisBytes <= maxPcmBytes) {
      pcm = buildOrGetCachedPcm(t.audioBuffer);
    }
  }
  return {
    visualFx: t.visualFx,
    clipRegions: t.clipRegions,
    id: t.id,
    name: t.name,
    accentColor: t.accentColor,
    mirrored: t.mirrored,
    zoom: t.zoom ?? 1,
    fitMode: t.fitMode ?? 'cover',
    blob: t.blob,
    nativeVstiWav: t.blob ? t.nativeVstiWav : undefined,
    durationSec: t.durationSec,
    trimStartSec: t.trimStartSec,
    source: t.source,
    referenceInfo: t.referenceInfo,
    automationLanes: t.automationLanes,
    midiClip: t.midiClip,
    pagedPcmSessionId: t.pagedPcmSessionId ?? undefined,
    proxyVideoUrl: t.proxyVideoUrl ?? undefined,
    isFrozen: t.isFrozen,
    linkedCameraSlot: t.linkedCameraSlot ?? undefined,
    inputRoute: t.inputRoute ?? undefined,
    audioOnly: t.audioOnly,
    isInstrumentTrack: t.isInstrumentTrack,
    startSec: t.startSec,
    recordedAtMs: t.recordedAtMs,
    mix: { ...t.mix },
    pcm,
  };
}

export function snapshotTracks(
  tracks: readonly TrackState[],
  maxPcmBytes: number = MAX_RECOVERY_PCM_BYTES
): SavedTrackRecord[] {
  return tracks.map((t, idx, arr) => snapshotTrack(t, idx, arr, maxPcmBytes));
}
export function restorePcm(pcm:PcmSnapshot|undefined,ctx:BaseAudioContext):AudioBuffer|null {
  if(!pcm)return null;
  const {sampleRate,channels}=pcm;
  if(!Number.isFinite(sampleRate)||sampleRate<8000||sampleRate>192000||!channels.length||channels.length>32||!channels[0].length||channels.some(c=>!(c instanceof Float32Array)||c.length!==channels[0].length))throw Error('PCM de recuperación inválido. La sesión original se conserva.');
  const b=ctx.createBuffer(channels.length,channels[0].length,sampleRate);channels.forEach((c,i)=>b.getChannelData(i).set(c));return b;
}
export type RecoverySlot='latest'|'previous';
export interface RecoveryEntry {slot:RecoverySlot;record:SavedProjectRecord;}
export interface RecoverySummary {slot:RecoverySlot;name:string;updatedAt:number;}
function recoveryDb():Promise<IDBDatabase>{return new Promise((resolve,reject)=>{const req=indexedDB.open('jmc_recovery_v1',1);req.onupgradeneeded=()=>req.result.createObjectStore('snapshots',{keyPath:'slot'});req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);req.onblocked=()=>reject(Error('Cierra otras pestañas de JMC Studio.'));});}
export async function listRecovery():Promise<RecoverySummary[]>{const db=await recoveryDb();try{return await new Promise((resolve,reject)=>{const tx=db.transaction('snapshots','readonly');const req=tx.objectStore('snapshots').get('metadata');req.onsuccess=()=>resolve(req.result?.items??[]);req.onerror=()=>reject(req.error);tx.onabort=()=>reject(tx.error??Error('Lectura cancelada'));});}finally{db.close();}}
export async function readRecovery(slot:RecoverySlot):Promise<SavedProjectRecord|null>{const db=await recoveryDb();try{return await new Promise((resolve,reject)=>{const tx=db.transaction('snapshots','readonly');const req=tx.objectStore('snapshots').get(slot);req.onsuccess=()=>{try{const record=req.result?.record??null;if(record)assertProjectSchema(record);resolve(record);}catch(e){reject(e);}};req.onerror=()=>reject(req.error);tx.onabort=()=>reject(tx.error??Error('Lectura cancelada'));});}finally{db.close();}}
export async function writeRecovery(record:SavedProjectRecord):Promise<void>{assertProjectSchema(record);record={...record,schemaVersion:PROJECT_SCHEMA_VERSION};const db=await recoveryDb();try{await new Promise<void>((resolve,reject)=>{const tx=db.transaction('snapshots','readwrite',{durability:'strict'}),store=tx.objectStore('snapshots'),req=store.get('metadata');req.onsuccess=()=>{const old:RecoverySummary[]=req.result?.items??[];const latest=old.find(i=>i.slot==='latest'), previous=old.find(i=>i.slot==='previous');const items:RecoverySummary[]=[{slot:'latest',name:record.name,updatedAt:record.updatedAt}];const commit=()=>{store.put({slot:'latest',record});store.put({slot:'metadata',items});};if(latest&&(!previous||record.updatedAt-previous.updatedAt>=300000)){const q=store.get('latest');q.onsuccess=()=>{const value=q.result?.record;if(value){store.put({slot:'previous',record:value});items.push({slot:'previous',name:value.name,updatedAt:value.updatedAt});}commit();};}else{if(previous)items.push(previous);commit();}};tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error??Error('No se pudo guardar el respaldo'));tx.onabort=()=>reject(tx.error??Error('Guardado cancelado'));});}finally{db.close();}}
