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

export class VstHostRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'VstHostRequestError';
  }
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { ...H, ...(init?.headers || {}) } });
  const data = await res.json();
  if (!res.ok) throw new VstHostRequestError(data.message || data.error || `HTTP ${res.status}`, res.status);
  return data as T;
}

export interface VstCatalogEntry {
  path: string;
  format: 'VST3' | 'VST2_OR_DLL';
  arch: 'x64' | 'x86' | 'arm64' | 'unknown';
  size: number;
  mtimeMs: number;
  status: 'usable' | 'unsupported_format' | 'rejected_arch' | 'invalid_bundle' | 'timeout' | 'crashed' | 'load_failed' | 'rejected_no_classes';
  reason: string;
  scannedAt: number;
  classes: (ScannedVstClass & { uid?: string })[];
}

export interface VstScanSummary {
  foundModules: number;
  usableModules: number;
  usableClasses: number;
  rejectedModules: number;
  unsupportedModules: number;
  skippedCached: number;
  cancelled: boolean;
}

export interface VstCatalogResponse {
  ok: boolean;
  roots: string[];
  customRoots?: string[];
  disabledRoots?: string[];
  favorites?: string[];
  plugins: ScannedVstPlugin[];
  catalog?: VstCatalogEntry[];
  summary?: VstScanSummary;
}

export function scanVst3Plugins(folder?: string, full = false) {
  const params = new URLSearchParams();
  if (folder) params.set('folder', folder);
  if (full) params.set('full', '1');
  const q = params.toString() ? `?${params.toString()}` : '';
  return jsonFetch<VstCatalogResponse>(`/api/vst3/scan${q}`);
}

export function getVst3Catalog() {
  return jsonFetch<VstCatalogResponse>('/api/vst3/catalog');
}

export function addVst3Root(folder: string) {
  return jsonFetch<{ ok: boolean; added: string; roots: string[] }>('/api/vst3/roots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder }),
  });
}

export function setVst3RootEnabled(folder: string, enabled: boolean) {
  return jsonFetch<VstCatalogResponse>('/api/vst3/roots/enabled', {
    method: 'POST',
    body: JSON.stringify({ folder, enabled }),
  });
}

export function removeVst3Root(folder: string) {
  return jsonFetch<{ ok: boolean; customRoots: string[]; roots: string[] }>('/api/vst3/roots', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder }),
  });
}

export function toggleVst3Favorite(uid: string) {
  return jsonFetch<{ ok: boolean; favorites: string[] }>('/api/vst3/catalog/favorite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uid }),
  });
}

export function retryVst3Module(modulePath: string) {
  return jsonFetch<{ ok: boolean; entry: VstCatalogEntry; catalog: VstCatalogResponse }>('/api/vst3/catalog/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: modulePath }),
  });
}

export function cancelVst3Scan() {
  return jsonFetch<{ ok: boolean; cancelled: boolean }>('/api/vst3/scan/cancel', { method: 'POST' });
}

export function getVst3CatalogReport() {
  return jsonFetch<Record<string, unknown>>('/api/vst3/catalog/report');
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
  slotIndex?: number;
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

export interface VstRenderTransport {tempo:number;sigNum:number;sigDen:number;startSec:number}
function transportQuery(t?:VstRenderTransport){return t?`&tempo=${encodeURIComponent(t.tempo)}&sigNum=${encodeURIComponent(t.sigNum)}&sigDen=${encodeURIComponent(t.sigDen)}&projectStartSec=${encodeURIComponent(t.startSec)}`:'';}
export async function renderVst3Audio(
  instanceId: string,
  wavBytes: ArrayBuffer | Uint8Array,
  sampleRate = 48000,
  compensate = true,
  signal?: AbortSignal,
  snapshot = false,
  transport?:VstRenderTransport
): Promise<{ wav: ArrayBuffer; latencySamples: number; bypassed: boolean; peak: number }> {
  const body = wavBytes instanceof Uint8Array ? wavBytes.slice().buffer : wavBytes;
  const res = await fetch(
    `/api/vst3/instances/${encodeURIComponent(instanceId)}/render?sr=${sampleRate}&compensate=${compensate ? '1' : '0'}&snapshot=${snapshot ? '1' : '0'}${transportQuery(transport)}`,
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

export interface VstRenderMidiControl {
  timeSec: number;
  channel: number;
  controller: number;
  value: number;
}

export async function renderVst3Midi(
  instanceId: string,
  midiNotes: { startSec: number; durationSec: number; pitch: number; velocity: number; channel?: number }[],
  durationSec: number,
  sampleRate = 48000,
  signal?: AbortSignal,
  snapshot = false,
  midiControls?: VstRenderMidiControl[],
  outputBusMask = 1,
  transport?:VstRenderTransport
): Promise<{ wav: ArrayBuffer; peak: number }> {
  const res = await fetch(`/api/vst3/instances/${encodeURIComponent(instanceId)}/render?snapshot=${snapshot ? '1' : '0'}${transportQuery(transport)}`, {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'application/json' },
    body: JSON.stringify({ midiNotes, midiControls, durationSec, sampleRate, outputBusMask }),
    signal,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
    throw new Error(err.message || err.error || `HTTP ${res.status}`);
  }
  return { wav: await res.arrayBuffer(), peak: Number(res.headers.get('X-JMC-VST3-Peak') || 0) };
}

export interface VstGuiResponse {
  ok: boolean;
  status?: 'open' | 'closed' | 'error' | 'opening';
  launched?: boolean;
  focused?: boolean;
  pid?: number | null;
  hwnd?: string | null;
  width?: number;
  height?: number;
  error?: string;
  message?: string;
  logs?: string[];
}

export function openVst3NativeGui(instanceId: string) {
  return jsonFetch<VstGuiResponse>(
    `/api/vst3/instances/${encodeURIComponent(instanceId)}/gui`,
    { method: 'POST' }
  );
}

export function getVst3GuiStatus(instanceId: string) {
  return jsonFetch<VstGuiResponse>(
    `/api/vst3/instances/${encodeURIComponent(instanceId)}/gui`
  );
}

export function closeVst3NativeGui(instanceId: string) {
  return jsonFetch<{ ok: boolean; closed: boolean; stateSaved?: boolean }>(
    `/api/vst3/instances/${encodeURIComponent(instanceId)}/gui`,
    { method: 'DELETE' }
  );
}

export function getVst3Instance(instanceId: string) {
  return jsonFetch<{ ok: boolean; instance: HostedVstInstance }>(
    `/api/vst3/instances/${encodeURIComponent(instanceId)}`
  );
}


export function getVst3RackState(instanceId: string) {
  return jsonFetch<{ ok: boolean; stateBase64: string | null }>(
    `/api/vst3/instances/${encodeURIComponent(instanceId)}/rack-state`
  );
}
