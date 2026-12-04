/**
 * Frontend HTTP client for JMC SIGNAL CORE (WASAPI / ASIO / Synthetic multichannel recording).
 */

import { decodeWavToStereoFloat32 } from '../audio/vstGraphBridge';

export function decodeNativeVstiTake(wav: ArrayBuffer): AudioBuffer {
  const { sampleRate, left, right } = decodeWavToStereoFloat32(wav);
  if (!left.length) throw new Error('La toma VSTi no contiene muestras PCM.');
  const pcm = new AudioBuffer({ sampleRate, numberOfChannels: 2, length: left.length });
  pcm.getChannelData(0).set(left);
  pcm.getChannelData(1).set(right);
  return pcm;
}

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

export interface SignalRecordResult {
  ok: boolean;
  backend: string;
  sampleRate: number;
  vstiTrackId?: number;
  capturedFrames: number;
  writtenFrames: number;
  overrunFrames: number;
  deviceXruns: number;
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

export function startNativeRecording(opts: {
  backend: 'synthetic' | 'wasapi-shared' | 'wasapi-exclusive' | 'asio';
  device?: string;
  arm: number[];
  vstiTrackId?: number;
  projectStartSec?: number;
  excludePlaybackTrackId?: number;
  sampleRate?: number;
  block?: number;
  format?: 'float32' | 'pcm24';
  durationSec?: number;
  realtime?: boolean;
}) {
  return jsonFetch<{ ok: boolean; sessionId: string; state: string; backend: string; sampleRate: number; arm: number[]; viaDuplex?: boolean }>(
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
