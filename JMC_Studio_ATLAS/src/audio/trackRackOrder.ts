import type { ChannelMixSettings, ChannelInsertItem, SignalDspSlot, VstPluginSlot } from '../types/studio';

type RackSource = Pick<ChannelMixSettings, 'inserts' | 'dspChain' | 'vstInserts'>;

function ordered(mix: RackSource): ChannelInsertItem[] {
  return mix.inserts ?? [
    ...(mix.dspChain ?? []).map(dsp => ({ id: dsp.id, kind: 'dsp' as const, dsp })),
    ...(mix.vstInserts ?? []).map(vst => ({ id: vst.instanceId, kind: 'vst3' as const, vst })),
  ];
}

function ownsVstSlot(vst: VstPluginSlot): boolean {
  // Bypassed effects still own their slot; disabled effects do not.
  return !vst.isInstrument && Boolean(vst.enabled && vst.pluginPath);
}

export function activeTrackVstFx(mix: RackSource): VstPluginSlot[] {
  return ordered(mix).flatMap(item => item.kind === 'vst3' && ownsVstSlot(item.vst) ? [item.vst] : []);
}

export function buildTrackDspRackPayload(mix: RackSource) {
  let beforeVstSlot = 0;
  const payload: Array<{id: string; dspType: string; wet: number; params: SignalDspSlot['params']; beforeVstSlot: number}> = [];
  for (const item of ordered(mix)) {
    if (item.kind === 'vst3') {
      if (ownsVstSlot(item.vst)) beforeVstSlot++;
    } else if (item.dsp.enabled) {
      payload.push({ id: item.dsp.id, dspType: item.dsp.type, wet: (item.dsp.dryWet ?? 100) / 100,
        params: item.dsp.params, beforeVstSlot });
    }
  }
  return payload;
}
