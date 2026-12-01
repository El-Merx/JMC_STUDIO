/**
 * ATLAS UNIFIED CORE — Frontend client for authoritative Audio Device Manager (`/api/audio/*`).
 */
const H = { 'x-jmc-studio': '1' };

export interface AtlasAudioDeviceStatus {
  ok: boolean;
  state: 'idle' | 'opening' | 'active' | 'webaudio_active' | 'error' | 'disconnected';
  nativeActive: boolean;
  pcmBridgeConnected: boolean;
  fallbackActive: boolean;
  lastError: string | null;
  requested: {
    backend: string;
    deviceId: string;
    outputDeviceId: string;
    sampleRate: number;
    bufferSize: number;
    mainOutputPairLeft: number;
    mainOutputPairRight: number;
    format: 'float32' | 'pcm24';
  };
  active: {
    running: boolean;
    backend: string;
    requestedDevice: string;
    openedDevice: string;
    openedOutputDevice: string;
    requestedSampleRate: number;
    effectiveSampleRate: number;
    requestedBuffer: number;
    effectiveBuffer: number;
    minBuffer: number;
    maxBuffer: number;
    preferredBuffer: number;
    inputChannels: number;
    outputChannels: number;
    inputChannelNames: string[];
    outputChannelNames: string[];
    mainOutputPairLeft: number;
    mainOutputPairRight: number;
    inputLatencyFrames: number;
    outputLatencyFrames: number;
    discrepancyReason: string;
    disconnected: boolean;
    callbackCount: number;
    lastCallbackUs: number;
    dspLoadPct: number;
    xruns: number;
    underruns: number;
    overruns: number;
    masterPeakL: number;
    masterPeakR: number;
    loopback?: {
      running: boolean;
      completed: boolean;
      measuredSamples: number;
      measuredMs: number;
      measuredPeak: number;
    };
  };
  latency: {
    calculatedRoundtripMs: number;
    driverReportedRoundtripMs: number | null;
    loopbackMeasuredSamples: number | null;
    loopbackMeasuredMs: number | null;
  };
}

export function normalizeBackendForServer(backend?: string): string {
  if (backend === 'wasapi_shared') return 'wasapi-shared';
  if (backend === 'wasapi_exclusive') return 'wasapi-exclusive';
  if (backend === 'asio' || backend === 'synthetic' || backend === 'webaudio') return backend;
  return 'webaudio';
}

export async function getAudioDeviceStatus(): Promise<AtlasAudioDeviceStatus | null> {
  try {
    const r = await fetch('/api/audio/device/status', { headers: H });
    if (!r.ok) return null;
    return (await r.json()) as AtlasAudioDeviceStatus;
  } catch {
    return null;
  }
}

export async function configureAudioDevice(payload: {
  backend: string;
  deviceId?: string;
  outputDeviceId?: string;
  sampleRate?: number;
  bufferSize?: number;
  mainOutputPairLeft?: number;
  mainOutputPairRight?: number;
  format?: 'float32' | 'pcm24';
}): Promise<{ ok: boolean; error?: string; status?: AtlasAudioDeviceStatus }> {
  const r = await fetch('/api/audio/device/configure', {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...payload,
      backend: normalizeBackendForServer(payload.backend),
    }),
  });
  return (await r.json()) as { ok: boolean; error?: string; status?: AtlasAudioDeviceStatus };
}

export async function syncNativeMonitorSlot(payload: {
  slot: number;
  enabled: boolean;
  stereo: boolean;
  monoSum?: boolean;
  inputChL: number;
  inputChR: number;
  gain: number;
  inputTrim?: number;
  pan: number;
  muted: boolean;
  solo: boolean;
  eqLow?: number;
  eqMid?: number;
  eqHigh?: number;
  comp?: boolean;
  reverb?: number;
}): Promise<void> {
  try {
    await fetch('/api/audio/device/monitor', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch { /* non-fatal */ }
}

export async function syncNativeMaster(payload: {
  gain?: number;
  muted?: boolean;
  outPairL?: number;
  outPairR?: number;
}): Promise<void> {
  try {
    await fetch('/api/audio/device/master', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch { /* non-fatal */ }
}

export async function runAudioLoopbackCalibration(inputCh = 0): Promise<{
  ok: boolean;
  measuredSamples?: number;
  measuredMs?: number | null;
  measuredPeak?: number;
  message?: string;
  error?: string;
}> {
  const r = await fetch('/api/audio/device/loopback', {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputCh }),
  });
  return (await r.json()) as {
    ok: boolean;
    measuredSamples?: number;
    measuredMs?: number | null;
    measuredPeak?: number;
    message?: string;
    error?: string;
  };
}

export async function downloadAudioDiagnosticReport(): Promise<boolean> {
  try {
    const r = await fetch('/api/audio/diagnostics/export', { headers: H });
    if (!r.ok) return false;
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `atlas-audio-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}
