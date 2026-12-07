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

export function updateRackDspSlot(items: ChannelInsertItem[], dsp: SignalDspSlot): ChannelInsertItem[] {
  const index = items.findIndex(item => item.kind === 'dsp' && item.dsp.id === dsp.id);
  const next = [...items];
  if (index >= 0) {
    next[index] = { ...next[index], kind: 'dsp', dsp };
  } else {
    next.push({ id: dsp.id, kind: 'dsp', dsp });
  }
  return next;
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
  isInstrumentTrack?: boolean;
  mix: {
    inserts?: ChannelInsertItem[];
    dspChain?: SignalDspSlot[];
    vstInserts?: VstPluginSlot[];
    vstiInstrument?: VstPluginSlot | null;
  };
  scannedVst: ScannedVstPlugin[];
  locked?: boolean;
  selectedInsertId?: string | null;
  onSelectInsert?: (scopeKey: string, item: ChannelInsertItem) => void;
  onFocusBrowser?: (scopeKey: string, slotLabel?: string) => void;
  onChange: (patch: Partial<ChannelMixSettings>) => void;
}

const DSP_LIST = Object.values(SIGNAL_DSP_CATALOG);

export function ChannelInsertRack({
  scopeKey,
  scopeLabel,
  isInstrumentTrack = false,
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

  const foundVsti = items.find(
    (it): it is Extract<ChannelInsertItem, { kind: 'vst3' }> => it.kind === 'vst3' && Boolean(it.vst.isInstrument)
  );
  const vstiSlot = mix.vstiInstrument ?? foundVsti?.vst ?? null;

  async function handleOpenVstiGui(vsti: VstPluginSlot) {
    setGuiBusyId(vsti.instanceId);
    setErr('');
    setNotice('');
    try {
      const res = await openVst3NativeGui(vsti.instanceId);
      setNotice(
        res.focused
          ? `Editor enfocado (${vsti.pluginName})`
          : `Editor abierto (${vsti.pluginName}${res.hwnd ? ` · ${res.hwnd}` : ''})`
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'No se pudo abrir la interfaz nativa VSTi.';
      setErr(msg);
    } finally {
      setGuiBusyId(null);
    }
  }

  return (
    <div
      className="jmc-channel-inserts rounded bg-[#101319] border border-[#303742] p-1"
      aria-label={`Insertos de ${scopeLabel}`}
    >
      {(isInstrumentTrack || Boolean(vstiSlot)) && (
        <div className="mb-1 pb-1 border-b border-[#303742] flex items-center gap-0.5">
          <button
            type="button"
            disabled={locked || busy}
            data-testid={`channel-vsti-slot-${scopeKey}`}
            onClick={() => {
              if (!vstiSlot) onFocusBrowser?.(scopeKey, 'Instrumento VSTi');
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (vstiSlot) void handleOpenVstiGui(vstiSlot);
            }}
            title={
              vstiSlot
                ? `Instrumento VSTi: ${vstiSlot.pluginName} · Doble clic: abrir editor original`
                : 'Asignar instrumento virtual VSTi'
            }
            className={`flex-1 min-w-0 px-1 py-0.5 rounded text-[9px] font-semibold truncate border text-left flex items-center justify-between gap-1 ${
              vstiSlot
                ? 'bg-[#2A203E] border-[#AB91E8]/70 text-[#EDF1F7]'
                : 'bg-[#161A21] border-dashed border-[#AB91E8]/50 text-[#AB91E8]'
            }`}
          >
            <span className="truncate">{vstiSlot ? `🎹 ${vstiSlot.pluginName}` : '+ VSTi'}</span>
          </button>
          {vstiSlot && (
            <button
              type="button"
              disabled={locked || guiBusyId === vstiSlot.instanceId}
              aria-label={`Abrir editor nativo ${vstiSlot.pluginName}`}
              title="Abrir/enfocar interfaz original del instrumento VSTi"
              onClick={(e) => {
                e.stopPropagation();
                void handleOpenVstiGui(vstiSlot);
              }}
              className="px-1 py-0.5 rounded text-[8px] font-mono bg-[#242B35] hover:bg-[#AB91E8] hover:text-[#101319] text-[#AB91E8] border border-[#303742] shrink-0"
            >
              {guiBusyId === vstiSlot.instanceId ? '…' : 'UI'}
            </button>
          )}
        </div>
      )}

      <div className="flex items-center justify-between mb-1 gap-0.5">
        <span className="text-[8px] font-mono uppercase tracking-wider text-[#A7B2C2] truncate">
          Insertos ({items.length})
        </span>
        <button
          type="button"
          disabled={locked || busy}
          aria-label={`Añadir inserto en ${scopeLabel}`}
          title="Añadir efecto JMC DSP o VST3 / VSTi en este canal"
          onClick={() => {
            if (onFocusBrowser) onFocusBrowser(scopeKey, `Inserto ${items.length + 1}`);
            else setPickerOpen((v) => !v);
          }}
          className="px-1 h-4 text-[10px] font-bold rounded bg-[#242B35] hover:bg-[#52D9C7] hover:text-[#101319] text-[#EDF1F7] border border-[#303742] shrink-0"
        >
          +
        </button>
      </div>

      {err && <p role="alert" className="text-[8px] text-[#EF535F] mb-1 leading-tight break-words" title={err}>{err}</p>}
      {!err && notice && <p role="status" className="text-[8px] text-[#52D9C7] mb-1 truncate" title={notice}>{notice}</p>}

      {items.length > 0 && (
        <ul className="space-y-0.5 mb-0.5 max-h-[84px] overflow-y-auto">
          {items.map((it, idx) => {
            const active = it.kind === 'dsp' ? it.dsp.enabled : it.vst.enabled && !it.vst.bypassed;
            const label = it.kind === 'dsp' ? SIGNAL_DSP_CATALOG[it.dsp.type]?.label || it.dsp.type : it.vst.pluginName;
            const isInst = it.kind === 'vst3' && Boolean(it.vst.isInstrument);
            const selected = selectedInsertId === it.id;
            const isGuiBusy = it.kind === 'vst3' && guiBusyId === it.vst.instanceId;
            return (
              <li
                key={it.id}
                className={`flex items-center justify-between gap-0.5 px-1 py-0.5 rounded text-[8px] border ${
                  selected ? 'ring-1 ring-[#52D9C7] ' : ''
                }${
                  active
                    ? isInst
                      ? 'bg-[#2A203E] border-[#AB91E8]/60 text-[#EDF1F7]'
                      : it.kind === 'vst3'
                      ? 'bg-[#201D33] border-[#AB91E8]/45 text-[#EDF1F7]'
                      : 'bg-[#16272B] border-[#52D9C7]/45 text-[#EDF1F7]'
                    : 'bg-[#161A21] border-[#303742] text-[#788596] line-through'
                }`}
              >
                <button
                  type="button"
                  disabled={locked}
                  onClick={() => onSelectInsert?.(scopeKey, it)}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    void handleOpenGui(it);
                  }}
                  title={
                    it.kind === 'vst3'
                      ? `${label} (${isInst ? 'Instrumento VSTi' : 'Efecto VST3'}) · Clic: inspector · Doble clic: abrir editor original`
                      : `${label} (JMC DSP) · Clic: abrir controles en inspector`
                  }
                  className="truncate text-left flex-1 min-w-0"
                >
                  {label}
                </button>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    disabled={locked}
                    aria-pressed={!active}
                    aria-label={`Bypass ${label}`}
                    title={active ? `Desactivar (Bypass) ${label}` : `Activar ${label}`}
                    onClick={() => void toggleBypass(idx)}
                    className={`text-[8px] font-bold ${
                      active ? 'text-[#63C68C] hover:text-white' : 'text-[#E9B75B]'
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
                      className="text-[8px] text-[#AB91E8] hover:text-white"
                    >
                      {isGuiBusy ? '…' : 'UI'}
                    </button>
                  )}
                  <button type="button" disabled={locked || idx === 0} onClick={() => moveItem(idx, -1)} title="Subir orden" className="text-[7px] opacity-70 hover:opacity-100">▲</button>
                  <button type="button" disabled={locked || idx === items.length - 1} onClick={() => moveItem(idx, 1)} title="Bajar orden" className="text-[7px] opacity-70 hover:opacity-100">▼</button>
                  <button type="button" disabled={locked} onClick={() => void removeItem(idx)} title="Quitar inserto" className="text-[8px] text-[#EF535F] hover:text-white">×</button>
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
