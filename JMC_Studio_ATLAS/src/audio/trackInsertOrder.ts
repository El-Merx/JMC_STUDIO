import type { ChannelInsertItem, SignalDspSlot, VstPluginSlot } from '../types/studio';

/** Resolve canonical order against current slot state, including legacy slots missing from the order list. */
export function resolveTrackInsertOrder(
  dspSlots: readonly SignalDspSlot[],
  vstSlots: readonly VstPluginSlot[],
  explicit?: readonly ChannelInsertItem[],
): ChannelInsertItem[] {
  const dsp = new Map(dspSlots.map(slot => [slot.id, slot]));
  const vst = new Map(vstSlots.map(slot => [slot.instanceId, slot]));
  const result: ChannelInsertItem[] = [];
  for (const item of explicit ?? []) {
    if (item.kind === 'dsp') {
      const slot = dsp.get(item.dsp.id);
      if (!slot) continue;
      result.push({ id: slot.id, kind: 'dsp', dsp: slot });
      dsp.delete(slot.id);
    } else {
      const slot = vst.get(item.vst.instanceId);
      if (!slot) continue;
      result.push({ id: slot.instanceId, kind: 'vst3', vst: slot });
      vst.delete(slot.instanceId);
    }
  }
  for (const slot of dsp.values()) result.push({ id: slot.id, kind: 'dsp', dsp: slot });
  for (const slot of vst.values()) result.push({ id: slot.instanceId, kind: 'vst3', vst: slot });
  return result;
}
