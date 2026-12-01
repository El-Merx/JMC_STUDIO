/**
 * Frontend HTTP client for JMC SIGNAL CORE (WASAPI / ASIO / Synthetic multichannel recording).
 */

export interface NativeAudioDevice {
  backend: string;
  id?: string;
  name: string;
  flow?: string;
  physical: boolean;
  inputChannels?: number;
  mixChannels?: number;
  mixSampleRate?: number;
  exclusive48k24in32?: boolean;
}

export interface SignalDevicesResponse {
  ok: boolean;
  platform: string;
  devices: NativeAudioDevice[];
  midi?: { direction: string; index: number; name: string }[];
  cameras?: { name: string; modes?: { width: number; height: number; fps: number }[] }[];
}

export interface NativeStartedInfo {
  backend: string;
  sampleRate: number;
  blockFrames: number;
  inputLatencyFrames: number;
  deviceChannels: number;
  outputChannels: number;
  requestedSampleRate: number;
  requestedBlockFrames: number;
}

export interface SignalRecordResult {
  ok: boolean;
  backend: string;
  sampleRate: number;
  capturedFrames: number;
  writtenFrames: number;
  overrunFrames: number;
  deviceXruns: number;
  interrupted?: boolean;
  format: string;
  files: { channel: number; path: string; frames: number; peak: number; rms: number }[];
}

const H = { 'x-jmc-studio': '1' };

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { ...H, ...(init?.headers || {}) } });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data as T;
}

export const getSignalDevices = () => jsonFetch<SignalDevicesResponse>('/api/signal/devices');
export interface NativeWorkspaceStatus {
  state: 'closed'|'opening'|'active'|'closing';
  enabled: boolean;
  profile: {backend:string;sampleRate:number;blockFrames:number;inputChannels:number;outputChannels:number;inputLatencyFrames:number;outputLatencyFrames:number}|null;
  owner: {kind:string;id:string;since:number}|null;
  recording: boolean;
  lastError: string;
}
export const getNativeWorkspaceStatus = () => jsonFetch<NativeWorkspaceStatus>('/api/live/native-workspace');
export type NativeMonitorProfile = {backend:'asio'|'synthetic';device?:string;sampleRate:number;blockFrames:number;outputFirst?:number;inputChannels?:number};
export function setNativeWorkspace(action:'start'|'stop',profile?:NativeMonitorProfile) {
  return jsonFetch<NativeWorkspaceStatus>('/api/live/native-workspace',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,profile})});
}

/** UI channels are 1-based; SIGNAL CORE and WAV channel IDs are 0-based. */
export function toNativeChannelIndices(channels: readonly number[]): number[] {
  if (!channels.length || channels.some(ch => !Number.isInteger(ch) || ch < 1 || ch > 32)) {
    throw new Error('Selecciona entradas físicas válidas (1–32).');
  }
  return [...new Set(channels)].map(ch => ch - 1);
}

export function startNativeRecording(opts: {
  backend: 'synthetic' | 'wasapi-shared' | 'wasapi-exclusive' | 'asio';
  device?: string;
  arm: number[];
  sampleRate?: number;
  /** Requested hardware block size; actual size is negotiated by the driver. */
  block?: number;
  format?: 'float32' | 'pcm24';
  durationSec?: number;
  projectPositionSec?: number;
  realtime?: boolean;
}) {
  return jsonFetch<{ ok: boolean; sessionId: string; state: string; backend: string; sampleRate: number; blockFrames: number | null; requestedSampleRate: number; requestedBlockFrames: number; startedInfo: NativeStartedInfo; arm: number[] }>(
    '/api/signal/record/start',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(opts) }
  );
}

export function getNativeRecordingStatus(sessionId: string) {
  return jsonFetch<{ ok: boolean; sessionId: string; state: string; progress: { elapsedSec: number; capturedFrames: number; overrunFrames: number }; result: SignalRecordResult | null }>(
    `/api/signal/record/${encodeURIComponent(sessionId)}/status`
  );
}

export function stopNativeRecording(sessionId: string) {
  return jsonFetch<{ ok: boolean; sessionId: string; state: string; result: SignalRecordResult }>(
    `/api/signal/record/${encodeURIComponent(sessionId)}/stop`,
    { method: 'POST' }
  );
}

export async function fetchNativeChannelWav(sessionId: string, channel: number): Promise<ArrayBuffer> {
  const res = await fetch(`/api/signal/record/${encodeURIComponent(sessionId)}/channel/${channel}`, { headers: H });
  if (!res.ok) throw new Error(`No se pudo descargar el canal ${channel}`);
  return res.arrayBuffer();
}

export function discardNativeRecording(sessionId: string) {
  return jsonFetch<{ ok: boolean }>(`/api/signal/record/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
}

export interface NativeRecoveredTake {
  id:string;state:'done'|'interrupted';recoverable:boolean;frames:number;sampleRate:number;
  format:'pcm24'|'float32';arm:number[];backend:string;device:string;startedAt:number;updatedAt:number;
  projectPositionSec:number|null;reason:string;
}
export const listNativeRecoveredTakes=()=>jsonFetch<{ok:boolean;enabled:boolean;takes:NativeRecoveredTake[]}>('/api/signal/recovery');
export async function fetchRecoveredNativeWav(id:string,channel:number):Promise<ArrayBuffer>{
  const res=await fetch('/api/signal/recovery/'+encodeURIComponent(id)+'/channel/'+channel,{headers:H});
  if(!res.ok)throw Error('No se pudo recuperar la entrada '+(channel+1)+'.');
  return res.arrayBuffer();
}
export const discardRecoveredNativeTake=(id:string)=>jsonFetch<{ok:boolean}>('/api/signal/recovery/'+encodeURIComponent(id),{method:'DELETE'});
