/**
 * JMC SIGNAL MIXER — Per-Channel Ordered Insert Rack (LIVE-01).
 * Embedded directly inside every Track, Bus, and Master channel strip in the main console.
 * Supports interleaving JMC SIGNAL DSP (20 FX) and VST3/VSTi plugins in exact processing order,
 * bypass, reorder (▲/▼), open Win32 GUI, and remove without leaving the main console.
 */
import { useState } from 'react';
import { SIGNAL_DSP_CATALOG, createDefaultDspSlot } from '../audio/signalDspRack';
import type {
  ChannelInsertItem,
  ChannelMixSettings,
  SignalDspProcessorType,
  SignalDspSlot,
  VstPluginSlot,
} from '../types/studio';
import {
  createVst3Instance,
  deleteVst3Instance,
  openVst3NativeGui,
  updateVst3Instance,
  type ScannedVstPlugin,
} from '../utils/vstHostClient';

export function resolveOrderedInserts(mix: {
  inserts?: ChannelInsertItem[];
  dspChain?: SignalDspSlot[];
  vstInserts?: VstPluginSlot[];
}): ChannelInsertItem[] {
  if (mix.inserts && mix.inserts.length > 0) return mix.inserts;
  const merged: ChannelInsertItem[] = [];
  for (const d of mix.dspChain ?? []) merged.push({ id: d.id, kind: 'dsp', dsp: d });
  for (const v of mix.vstInserts ?? []) merged.push({ id: v.instanceId, kind: 'vst3', vst: v });
  return merged;
}

export function splitInsertsToLegacy(items: ChannelInsertItem[]): {
  inserts: ChannelInsertItem[];
  dspChain: SignalDspSlot[];
  vstInserts: VstPluginSlot[];
  vstiInstrument: VstPluginSlot | null;
} {
  const dspChain: SignalDspSlot[] = [];
  const vstInserts: VstPluginSlot[] = [];
  let vstiInstrument: VstPluginSlot | null = null;
  for (const it of items) {
    if (it.kind === 'dsp') dspChain.push(it.dsp);
    else {
      vstInserts.push(it.vst);
      if (it.vst.isInstrument && !vstiInstrument) vstiInstrument = it.vst;
    }
  }
  return { inserts: items, dspChain, vstInserts, vstiInstrument };
}

interface ChannelInsertRackProps {
  scopeKey: string; // e.g. 'track:0', 'bus:b1', 'master'
  scopeLabel: string;
  mix: {
    inserts?: ChannelInsertItem[];
    dspChain?: SignalDspSlot[];
    vstInserts?: VstPluginSlot[];
  };
  scannedVst: ScannedVstPlugin[];
  locked?: boolean;
  selectedInsertId?: string | null;
  onSelectInsert?: (scopeKey: string, item: ChannelInsertItem) => void;
  onFocusBrowser?: (scopeKey: string) => void;
  onChange: (patch: Partial<ChannelMixSettings>) => void;
}

const DSP_LIST = Object.values(SIGNAL_DSP_CATALOG);

export function ChannelInsertRack({
  scopeKey,
  scopeLabel,
  mix,
  scannedVst,
  locked,
  selectedInsertId,
  onSelectInsert,
  onFocusBrowser,
  onChange,
}: ChannelInsertRackProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [guiBusyId, setGuiBusyId] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');

  const items = resolveOrderedInserts(mix);

  function commit(next: ChannelInsertItem[]) {
    onChange(splitInsertsToLegacy(next));
  }

  function addDsp(type: SignalDspProcessorType) {
    const slot = createDefaultDspSlot(type);
    const item: ChannelInsertItem = { id: slot.id, kind: 'dsp', dsp: slot };
    commit([...items, item]);
    onSelectInsert?.(scopeKey, item);
    setPickerOpen(false);
  }

  async function addVst(pluginPath: string, classIndex: number) {
    setBusy(true);
    setErr('');
    setNotice('');
    try {
      const res = await createVst3Instance({ pluginPath, classIndex, trackId: scopeKey });
      const i = res.instance;
      if (scopeKey === 'master' && i.instrument) {
        await deleteVst3Instance(i.instanceId).catch(() => {});
        setErr('Los instrumentos VSTi solo se insertan en pistas de instrumento/MIDI, no en el bus Master.');
        return;
      }
      const slot: VstPluginSlot = {
        instanceId: i.instanceId,
        pluginUid: `${i.pluginPath}#${i.classIndex}`,
        pluginPath: i.pluginPath,
        pluginName: i.name,
        vendor: i.vendor,
        isInstrument: i.instrument,
        enabled: true,
        bypassed: i.bypassed,
        dryWet: i.dryWet,
        latencySamples: i.latencySamples,
        parameters: i.params,
        stateChunkBase64: i.stateBase64 ?? undefined,
      };
      const item: ChannelInsertItem = { id: slot.instanceId, kind: 'vst3', vst: slot };
      commit([...items, item]);
      onSelectInsert?.(scopeKey, item);
      setPickerOpen(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Error insertando VST3.');
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenGui(item: ChannelInsertItem) {
    if (item.kind !== 'vst3') {
      onSelectInsert?.(scopeKey, item);
      return;
    }
    setGuiBusyId(item.vst.instanceId);
    setErr('');
    setNotice('');
    try {
      const res = await openVst3NativeGui(item.vst.instanceId);
      setNotice(
        res.focused
          ? `Editor enfocado (${item.vst.pluginName})`
          : `Editor abierto (${item.vst.pluginName}${res.hwnd ? ` · ${res.hwnd}` : ''})`
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'No se pudo abrir la interfaz nativa VST3.';
      setErr(msg);
      // Honest fallback: open contextual inspector so user can still adjust generic parameters
      onSelectInsert?.(scopeKey, item);
    } finally {
      setGuiBusyId(null);
    }
  }

  async function toggleBypass(idx: number) {
    const target = items[idx];
    if (!target) return;
    if (target.kind === 'dsp') {
      const next = items.map((it, i) =>
        i === idx && it.kind === 'dsp' ? { ...it, dsp: { ...it.dsp, enabled: !it.dsp.enabled } } : it
      );
      commit(next);
    } else {
      const nextByp = !target.vst.bypassed;
      try {
        await updateVst3Instance(target.vst.instanceId, { bypassed: nextByp });
      } catch (e) {
        setErr(e instanceof Error ? e.message : 'No se pudo sincronizar bypass VST3.');
      }
      const next = items.map((it, i) =>
        i === idx && it.kind === 'vst3' ? { ...it, vst: { ...it.vst, bypassed: nextByp } } : it
      );
      commit(next);
    }
  }

  function moveItem(idx: number, delta: -1 | 1) {
    const to = idx + delta;
    if (to < 0 || to >= items.length) return;
    const next = [...items];
    const [m] = next.splice(idx, 1);
    next.splice(to, 0, m);
    commit(next);
  }

  async function removeItem(idx: number) {
    const target = items[idx];
    if (!target) return;
    if (target.kind === 'vst3') {
      await deleteVst3Instance(target.vst.instanceId).catch(() => {});
    }
    commit(items.filter((_, i) => i !== idx));
  }

  const q = query.trim().toLowerCase();
  const matchingDsp = DSP_LIST.filter(
    (d) => !q || d.label.toLowerCase().includes(q) || d.category.toLowerCase().includes(q)
  );
  const matchingVst = scannedVst.flatMap((p) =>
    (p.classes || [])
      .filter((c) => !q || c.name.toLowerCase().includes(q) || (c.vendor || '').toLowerCase().includes(q))
      .map((c) => ({ path: p.path, ...c }))
  );

  return (
    <div
      className="jmc-channel-inserts mb-1.5 rounded bg-[#0A0C10] border border-[#222630] p-1"
      aria-label={`Insertos de ${scopeLabel}`}
    >
      <div className="flex items-center justify-between mb-1">
        <span className="text-[9px] font-display uppercase tracking-wider text-[#9CA3AF]">
          Insertos ({items.length})
        </span>
        <button
          type="button"
          disabled={locked || busy}
          aria-label={`Añadir inserto en ${scopeLabel}`}
          title="Añadir efecto JMC DSP o VST3 / VSTi en este canal"
          onClick={() => {
            if (onFocusBrowser) onFocusBrowser(scopeKey);
            else setPickerOpen((v) => !v);
          }}
          className="px-1.5 h-4 text-[10px] font-bold rounded bg-[#1E222B] hover:bg-jmc-accent hover:text-[#090A0C] text-[#E4E4E7] border border-[#303540]"
        >
          +
        </button>
      </div>

      {err && <p role="alert" className="text-[9px] text-[#F87171] mb-1 leading-tight break-words" title={err}>{err}</p>}
      {!err && notice && <p role="status" className="text-[9px] text-[#38BDF8] mb-1 truncate" title={notice}>{notice}</p>}

      {items.length > 0 && (
        <ul className="space-y-0.5 mb-1 max-h-[108px] overflow-y-auto pr-0.5">
          {items.map((it, idx) => {
            const active = it.kind === 'dsp' ? it.dsp.enabled : it.vst.enabled && !it.vst.bypassed;
            const label = it.kind === 'dsp' ? SIGNAL_DSP_CATALOG[it.dsp.type]?.label || it.dsp.type : it.vst.pluginName;
            const isInst = it.kind === 'vst3' && Boolean(it.vst.isInstrument);
            const selected = selectedInsertId === it.id;
            const isGuiBusy = it.kind === 'vst3' && guiBusyId === it.vst.instanceId;
            return (
              <li
                key={it.id}
                className={`flex items-center justify-between gap-0.5 px-1 py-0.5 rounded text-[9px] border ${
                  selected ? 'ring-1 ring-jmc-accent ' : ''
                }${
                  active
                    ? isInst
                      ? 'bg-[#2B1638] border-[#C084FC]/60 text-[#F3E8FF]'
                      : it.kind === 'vst3'
                      ? 'bg-[#1D162C] border-[#7C3AED]/50 text-[#EDE9FE]'
                      : 'bg-[#111E26] border-[#0EA5E9]/45 text-[#E0F2FE]'
                    : 'bg-[#14161B] border-[#262932] text-[#71717A] line-through'
                }`}
              >
                <button
                  type="button"
                  disabled={locked}
                  onClick={() => onSelectInsert?.(scopeKey, it)}
                  onDoubleClick={() => void handleOpenGui(it)}
                  title={
                    it.kind === 'vst3'
                      ? `${label} (${isInst ? 'Instrumento VSTi' : 'Efecto VST3'}) · Clic: inspector · Doble clic: abrir editor original`
                      : `${label} (JMC DSP) · Clic: abrir controles en inspector`
                  }
                  className="truncate text-left flex-1 min-w-0"
                >
                  {isInst ? '🎹 ' : ''}{label}
                </button>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    disabled={locked}
                    aria-pressed={!active}
                    aria-label={`Bypass ${label}`}
                    title={active ? `Desactivar (Bypass) ${label}` : `Activar ${label}`}
                    onClick={() => void toggleBypass(idx)}
                    className={`px-0.5 text-[8px] font-bold rounded ${
                      active ? 'text-[#84CC16] hover:text-white' : 'text-[#F59E0B] bg-[#292110]'
                    }`}
                  >
                    B
                  </button>
                  {it.kind === 'vst3' && (
                    <button
                      type="button"
                      disabled={locked || isGuiBusy}
                      aria-label={`Abrir editor nativo ${label}`}
                      title="Abrir/enfocar interfaz original del fabricante (IPlugView)"
                      onClick={() => void handleOpenGui(it)}
                      className="px-0.5 text-[8px] text-[#C4B5FD] hover:text-white"
                    >
                      {isGuiBusy ? '…' : 'UI'}
                    </button>
                  )}
                  <button type="button" disabled={locked || idx === 0} onClick={() => moveItem(idx, -1)} title="Subir orden" className="text-[8px] opacity-75 hover:opacity-100">▲</button>
                  <button type="button" disabled={locked || idx === items.length - 1} onClick={() => moveItem(idx, 1)} title="Bajar orden" className="text-[8px] opacity-75 hover:opacity-100">▼</button>
                  <button type="button" disabled={locked} onClick={() => void removeItem(idx)} title="Quitar inserto" className="text-[9px] text-[#F87171] hover:text-white">×</button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {pickerOpen && (
        <div className="p-1.5 rounded bg-[#14171F] border border-[#384152] space-y-1 text-[10px]">
          <input
            type="text"
            aria-label={`Buscar efecto para ${scopeLabel}`}
            placeholder="Buscar DSP o VST3…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full px-1.5 py-0.5 rounded bg-[#0A0C10] border border-[#2B303B] text-[10px] text-white"
          />
          <div className="max-h-[130px] overflow-y-auto space-y-0.5">
            {matchingVst.length > 0 && (
              <>
                <div className="text-[8px] uppercase text-[#A78BFA] font-bold">VST3 / VSTi</div>
                {matchingVst.map((v) => (
                  <button
                    key={`${v.path}:${v.index}`}
                    type="button"
                    disabled={busy}
                    onClick={() => void addVst(v.path, v.index)}
                    className="w-full text-left px-1 py-0.5 rounded hover:bg-[#261E3B] text-[#EDE9FE] truncate block"
                  >
                    {v.instrument ? '🎹 ' : '🔌 '}{v.name}
                  </button>
                ))}
              </>
            )}
            <div className="text-[8px] uppercase text-[#38BDF8] font-bold mt-1">JMC SIGNAL DSP</div>
            {matchingDsp.map((d) => (
              <button
                key={d.type}
                type="button"
                onClick={() => addDsp(d.type)}
                className="w-full text-left px-1 py-0.5 rounded hover:bg-[#162733] text-[#E0F2FE] truncate block"
              >
                {d.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
