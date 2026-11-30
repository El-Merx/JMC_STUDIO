/**
 * Frontend HTTP client for JMC SIGNAL HOST (out-of-process VST3/VSTi supervisor).
 */

export interface ScannedVstClass {
  index: number;
  name: string;
  vendor: string;
  version: string;
  subCategories: string;
  cid: string;
  instrument: boolean;
}

export interface ScannedVstPlugin {
  path: string;
  ok: boolean;
  error?: string;
  classes?: ScannedVstClass[];
}

export interface VstParamDescriptor {
  id: number;
  title: string;
  units: string;
  stepCount: number;
  defaultNormalized: number;
  normalized: number;
  plain: number;
  automatable: boolean;
}

export interface HostedVstInstance {
  instanceId: string;
  pluginPath: string;
  classIndex: number;
  name: string;
  vendor: string;
  instrument: boolean;
  latencySamples: number;
  hasEditor: boolean;
  parameters: VstParamDescriptor[];
  params: Record<string, number>;
  bypassed: boolean;
  dryWet: number;
  stateBase64: string | null;
  trackId: number | string | null;
}

const H = { 'x-jmc-studio': '1' };

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { ...H, ...(init?.headers || {}) } });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data as T;
}

export function scanVst3Plugins(folder?: string) {
  const q = folder ? `?folder=${encodeURIComponent(folder)}` : '';
  return jsonFetch<{ ok: boolean; roots: string[]; plugins: ScannedVstPlugin[] }>(`/api/vst3/scan${q}`);
}

export function listVst3Instances() {
  return jsonFetch<{ ok: boolean; instances: HostedVstInstance[] }>('/api/vst3/instances');
}

export function createVst3Instance(opts: {
  instanceId?: string;
  pluginPath: string;
  classIndex?: number;
  sampleRate?: number;
  trackId?: number | string | null;
  params?: Record<string, number>;
  stateBase64?: string | null;
  bypassed?: boolean;
  dryWet?: number;
}) {
  return jsonFetch<{ ok: boolean; instance: HostedVstInstance }>('/api/vst3/instances', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  });
}

export function updateVst3Instance(
  instanceId: string,
  patch: { params?: Record<string, number>; bypassed?: boolean; dryWet?: number; stateBase64?: string }
) {
  return jsonFetch<{ ok: boolean; instance: HostedVstInstance }>(
    `/api/vst3/instances/${encodeURIComponent(instanceId)}/params`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }
  );
}

export function deleteVst3Instance(instanceId: string) {
  return jsonFetch<{ ok: boolean; deleted: string }>(`/api/vst3/instances/${encodeURIComponent(instanceId)}`, {
    method: 'DELETE',
  });
}

export async function renderVst3Audio(
  instanceId: string,
  wavBytes: ArrayBuffer | Uint8Array,
  sampleRate = 48000,
  compensate = true,
  signal?: AbortSignal
): Promise<{ wav: ArrayBuffer; latencySamples: number; bypassed: boolean; peak: number }> {
  const body = wavBytes instanceof Uint8Array ? wavBytes.slice().buffer : wavBytes;
  const res = await fetch(
    `/api/vst3/instances/${encodeURIComponent(instanceId)}/render?sr=${sampleRate}&compensate=${compensate ? '1' : '0'}`,
    { method: 'POST', headers: { ...H, 'Content-Type': 'audio/wav' }, body, signal }
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
    throw new Error(err.message || err.error || `HTTP ${res.status}`);
  }
  return {
    wav: await res.arrayBuffer(),
    latencySamples: Number(res.headers.get('X-JMC-VST3-Latency') || 0),
    bypassed: res.headers.get('X-JMC-VST3-Bypassed') === '1',
    peak: Number(res.headers.get('X-JMC-VST3-Peak') || 0),
  };
}

export async function renderVst3Midi(
  instanceId: string,
  midiNotes: { startSec: number; durationSec: number; pitch: number; velocity: number }[],
  durationSec: number,
  sampleRate = 48000,
  signal?: AbortSignal
): Promise<{ wav: ArrayBuffer; peak: number }> {
  const res = await fetch(`/api/vst3/instances/${encodeURIComponent(instanceId)}/render`, {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'application/json' },
    body: JSON.stringify({ midiNotes, durationSec, sampleRate }),
    signal,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
    throw new Error(err.message || err.error || `HTTP ${res.status}`);
  }
  return { wav: await res.arrayBuffer(), peak: Number(res.headers.get('X-JMC-VST3-Peak') || 0) };
}

export function openVst3NativeGui(instanceId: string) {
  return jsonFetch<{ ok: boolean; launched?: boolean; pid?: number }>(
    `/api/vst3/instances/${encodeURIComponent(instanceId)}/gui`,
    { method: 'POST' }
  );
}
