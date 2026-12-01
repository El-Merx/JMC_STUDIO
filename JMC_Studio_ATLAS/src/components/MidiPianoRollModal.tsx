import React, { useMemo, useRef, useState } from 'react';
import { Download, Music2, Plus, Redo2, Sliders, Trash2, Undo2, Wand2, X } from 'lucide-react';
import type { MidiControlEvent, MidiNoteEvent, MidiTrackClip, TrackState } from '../types/studio';
import { exportClipsToSmf } from '../utils/midiNative';

interface MidiPianoRollModalProps {
  track: TrackState;
  bpm: number;
  onUpdateClip: (trackId: number, nextClip: MidiTrackClip) => void;
  onOpenVstiGui?: (trackId: number) => void;
  onClose: () => void;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
function midiNoteName(pitch: number): string {
  const oct = Math.floor(pitch / 12) - 1;
  return `${NOTE_NAMES[pitch % 12]}${oct}`;
}

type LaneMode = 'velocity' | 'cc11' | 'cc64' | 'pitch_bend';

export function MidiPianoRollModal({
  track,
  bpm,
  onUpdateClip,
  onOpenVstiGui,
  onClose,
}: MidiPianoRollModalProps) {
  const clip: MidiTrackClip = track.midiClip ?? {
    name: track.name,
    ppq: 480,
    notes: [],
    controls: [],
    isPercussion: false,
  };
  const clipRef = useRef<MidiTrackClip>(clip);
  clipRef.current = clip;

  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(clip.notes[0]?.id ?? null);
  const [quantizeDiv, setQuantizeDiv] = useState<number>(4); // 1=1/4, 2=1/8, 4=1/16
  const [laneMode, setLaneMode] = useState<LaneMode>('velocity');
  const [undoStack, setUndoStack] = useState<MidiTrackClip[]>([]);
  const [redoStack, setRedoStack] = useState<MidiTrackClip[]>([]);
  const [statusMsg, setStatusMsg] = useState<string>('');

  const commitClip = (next: MidiTrackClip, notice?: string) => {
    const prevClip = clipRef.current;
    clipRef.current = next;
    setUndoStack((prev) => [...prev.slice(-29), prevClip]);
    setRedoStack([]);
    onUpdateClip(track.id, next);
    if (notice) setStatusMsg(notice);
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    setRedoStack((r) => [...r, clipRef.current]);
    clipRef.current = prev;
    onUpdateClip(track.id, prev);
    setStatusMsg('Cambio deshecho.');
  };

  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((r) => r.slice(0, -1));
    setUndoStack((u) => [...u, clipRef.current]);
    clipRef.current = next;
    onUpdateClip(track.id, next);
    setStatusMsg('Cambio rehecho.');
  };

  const selectedNote = useMemo(
    () => clip.notes.find((n) => n.id === selectedNoteId) ?? null,
    [clip.notes, selectedNoteId]
  );

  const pitchBounds = useMemo(() => {
    if (clip.notes.length === 0) return { min: 48, max: 72 };
    let min = 127;
    let max = 0;
    for (const n of clip.notes) {
      if (n.pitch < min) min = n.pitch;
      if (n.pitch > max) max = n.pitch;
    }
    return {
      min: Math.max(0, Math.min(min - 2, max - 16)),
      max: Math.min(127, Math.max(max + 2, min + 16)),
    };
  }, [clip.notes]);

  const totalSec = useMemo(() => {
    const maxEnd = clip.notes.reduce((m, n) => Math.max(m, n.startSec + n.durationSec), 4);
    return Math.max(4, Math.ceil(maxEnd + 0.5));
  }, [clip.notes]);

  const pitches = useMemo(() => {
    const arr: number[] = [];
    for (let p = pitchBounds.max; p >= pitchBounds.min; p--) arr.push(p);
    return arr;
  }, [pitchBounds]);

  const handleAddNote = (pitch = 60, startSec?: number) => {
    const cur = clipRef.current;
    const beatSec = 60 / Math.max(40, bpm || 120);
    const stepSec = beatSec / quantizeDiv;
    const nextStart =
      startSec ??
      (cur.notes.length > 0
        ? Math.max(...cur.notes.map((n) => n.startSec + n.durationSec))
        : 0);
    const id = `mn-edit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const newNote: MidiNoteEvent = {
      id,
      pitch: Math.max(0, Math.min(127, pitch)),
      startSec: Number(nextStart.toFixed(4)),
      durationSec: Number(Math.max(0.1, stepSec).toFixed(4)),
      velocity: 100,
      channel: cur.isPercussion ? 9 : 0,
    };
    const nextNotes = [...cur.notes, newNote].sort((a, b) => a.startSec - b.startSec);
    commitClip({ ...cur, notes: nextNotes }, `Nota ${midiNoteName(newNote.pitch)} añadida.`);
    setSelectedNoteId(id);
  };

  const handleUpdateSelected = (patch: Partial<MidiNoteEvent>) => {
    if (!selectedNote) return;
    const cur = clipRef.current;
    const nextNotes = cur.notes
      .map((n) =>
        n.id === selectedNote.id
          ? {
              ...n,
              ...patch,
              pitch: Math.max(0, Math.min(127, Math.round(patch.pitch ?? n.pitch))),
              startSec: Math.max(0, Number((patch.startSec ?? n.startSec).toFixed(4))),
              durationSec: Math.max(0.02, Number((patch.durationSec ?? n.durationSec).toFixed(4))),
              velocity: Math.max(1, Math.min(127, Math.round(patch.velocity ?? n.velocity))),
            }
          : n
      )
      .sort((a, b) => a.startSec - b.startSec);
    commitClip({ ...cur, notes: nextNotes });
  };

  const handleDeleteSelected = () => {
    if (!selectedNote) return;
    const cur = clipRef.current;
    const nextNotes = cur.notes.filter((n) => n.id !== selectedNote.id);
    commitClip({ ...cur, notes: nextNotes }, `Nota ${midiNoteName(selectedNote.pitch)} eliminada.`);
    setSelectedNoteId(nextNotes[0]?.id ?? null);
  };

  const handleQuantize = () => {
    const cur = clipRef.current;
    const beatSec = 60 / Math.max(40, bpm || 120);
    const stepSec = beatSec / quantizeDiv;
    const nextNotes = cur.notes
      .map((n) => ({
        ...n,
        startSec: Math.max(0, Number((Math.round(n.startSec / stepSec) * stepSec).toFixed(4))),
        durationSec: Math.max(stepSec * 0.5, Number((Math.max(1, Math.round(n.durationSec / stepSec)) * stepSec).toFixed(4))),
      }))
      .sort((a, b) => a.startSec - b.startSec);
    commitClip({ ...cur, notes: nextNotes }, `Cuantizado a 1/${quantizeDiv * 4} (${bpm.toFixed(0)} BPM).`);
  };

  const handleAddControlPoint = () => {
    const t = selectedNote ? selectedNote.startSec : 0;
    const id = `mc-edit-${Date.now()}`;
    const ev: MidiControlEvent =
      laneMode === 'pitch_bend'
        ? { id, type: 'pitch_bend', timeSec: t, value: 0, channel: clip.isPercussion ? 9 : 0 }
        : {
            id,
            type: 'cc',
            timeSec: t,
            controller: laneMode === 'cc64' ? 64 : 11,
            value: laneMode === 'cc64' ? 127 : 100,
            channel: clip.isPercussion ? 9 : 0,
          };
    commitClip(
      { ...clip, controls: [...(clip.controls ?? []), ev].sort((a, b) => a.timeSec - b.timeSec) },
      `Evento ${laneMode.toUpperCase()} añadido en ${t.toFixed(2)} s.`
    );
  };

  const handleExportMid = () => {
    const bytes = exportClipsToSmf([{ name: track.name, channel: clip.isPercussion ? 9 : 0, clip }], { bpm });
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/midi' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${track.name.replace(/[^\w.-]+/g, '_')}.mid`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    setStatusMsg('Archivo .mid exportado.');
  };

  const visibleControls = useMemo(() => {
    const all = clip.controls ?? [];
    if (laneMode === 'cc11') return all.filter((c) => c.type === 'cc' && c.controller === 11);
    if (laneMode === 'cc64') return all.filter((c) => c.type === 'cc' && c.controller === 64);
    if (laneMode === 'pitch_bend') return all.filter((c) => c.type === 'pitch_bend');
    return [];
  }, [clip.controls, laneMode]);

  const vsti = track.mix.vstiInstrument;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-3"
      data-testid="midi-piano-roll-modal"
      role="dialog"
      aria-modal="true"
      aria-label={`Piano Roll MIDI de ${track.name}`}
    >
      <div className="w-full max-w-5xl max-h-[90vh] flex flex-col rounded-xl bg-zinc-950 border border-zinc-800 shadow-2xl overflow-hidden text-zinc-100">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-2.5 bg-zinc-900 border-b border-zinc-800 gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <Music2 className="w-4 h-4 text-purple-400" />
            <div>
              <h2 className="text-sm font-bold leading-tight">
                Piano Roll MIDI · {track.name}
              </h2>
              <p className="text-[11px] text-zinc-400">
                {clip.notes.length} notas · {(clip.controls ?? []).length} eventos CC/Bend ·{' '}
                {vsti ? `VSTi: ${vsti.pluginName}` : 'Sin VSTi asignado (asígnalo en Mezcla)'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {vsti && onOpenVstiGui && (
              <button
                type="button"
                onClick={() => onOpenVstiGui(track.id)}
                className="px-2.5 py-1 rounded bg-purple-500/20 hover:bg-purple-500/30 border border-purple-500/40 text-purple-200 text-xs font-semibold flex items-center gap-1"
              >
                <Sliders className="w-3.5 h-3.5" /> Abrir GUI VSTi
              </button>
            )}
            <button
              type="button"
              onClick={handleExportMid}
              className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-xs font-semibold flex items-center gap-1"
              data-testid="piano-roll-export-mid"
            >
              <Download className="w-3.5 h-3.5" /> Exportar .mid
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Cerrar Piano Roll"
              className="p-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Toolbar */}
        <div className="flex items-center justify-between px-4 py-2 bg-zinc-900/60 border-b border-zinc-800 gap-2 flex-wrap text-xs">
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              onClick={() => handleAddNote(selectedNote?.pitch ?? 60)}
              className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-semibold flex items-center gap-1"
              data-testid="piano-roll-add-note"
            >
              <Plus className="w-3.5 h-3.5" /> Añadir nota
            </button>
            <button
              type="button"
              disabled={!selectedNote}
              onClick={handleDeleteSelected}
              className="px-2 py-1 rounded bg-red-600/20 hover:bg-red-600/35 disabled:opacity-40 border border-red-500/40 text-red-200 flex items-center gap-1"
            >
              <Trash2 className="w-3.5 h-3.5" /> Borrar
            </button>
            <span className="h-4 w-px bg-zinc-700 mx-1" />
            <label className="flex items-center gap-1 text-zinc-300">
              Rejilla:
              <select
                value={quantizeDiv}
                onChange={(e) => setQuantizeDiv(Number(e.target.value))}
                className="bg-zinc-800 border border-zinc-700 rounded px-1.5 py-0.5 text-xs"
              >
                <option value={1}>1/4</option>
                <option value={2}>1/8</option>
                <option value={4}>1/16</option>
              </select>
            </label>
            <button
              type="button"
              onClick={handleQuantize}
              className="px-2 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 flex items-center gap-1"
              data-testid="piano-roll-quantize"
            >
              <Wand2 className="w-3.5 h-3.5" /> Cuantizar
            </button>
            <button
              type="button"
              disabled={undoStack.length === 0}
              onClick={handleUndo}
              title="Deshacer"
              className="p-1 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-35"
            >
              <Undo2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={redoStack.length === 0}
              onClick={handleRedo}
              title="Rehacer"
              className="p-1 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-35"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </button>
          </div>

          {selectedNote && (
            <div className="flex items-center gap-2 bg-zinc-900 border border-zinc-800 rounded px-2 py-1">
              <span className="font-mono text-purple-300 font-bold">{midiNoteName(selectedNote.pitch)}</span>
              <label className="flex items-center gap-1">
                Pitch
                <input
                  type="number"
                  min={0}
                  max={127}
                  value={selectedNote.pitch}
                  onChange={(e) => handleUpdateSelected({ pitch: Number(e.target.value) })}
                  className="w-12 bg-zinc-800 border border-zinc-700 rounded px-1 text-center font-mono"
                />
              </label>
              <label className="flex items-center gap-1">
                Inicio(s)
                <input
                  type="number"
                  step={0.05}
                  min={0}
                  value={selectedNote.startSec}
                  onChange={(e) => handleUpdateSelected({ startSec: Number(e.target.value) })}
                  className="w-16 bg-zinc-800 border border-zinc-700 rounded px-1 text-center font-mono"
                />
              </label>
              <label className="flex items-center gap-1">
                Dur(s)
                <input
                  type="number"
                  step={0.05}
                  min={0.02}
                  value={selectedNote.durationSec}
                  onChange={(e) => handleUpdateSelected({ durationSec: Number(e.target.value) })}
                  className="w-16 bg-zinc-800 border border-zinc-700 rounded px-1 text-center font-mono"
                />
              </label>
              <label className="flex items-center gap-1">
                Vel
                <input
                  type="number"
                  min={1}
                  max={127}
                  value={selectedNote.velocity}
                  onChange={(e) => handleUpdateSelected({ velocity: Number(e.target.value) })}
                  className="w-12 bg-zinc-800 border border-zinc-700 rounded px-1 text-center font-mono"
                />
              </label>
            </div>
          )}
        </div>

        {/* Piano Roll Grid */}
        <div className="flex-1 overflow-auto bg-zinc-950 p-2 min-h-[260px]">
          <div className="relative border border-zinc-800 rounded bg-zinc-900/40" style={{ minWidth: '720px' }}>
            {pitches.map((p) => {
              const isBlack = [1, 3, 6, 8, 10].includes(p % 12);
              const rowNotes = clip.notes.filter((n) => n.pitch === p);
              return (
                <div
                  key={p}
                  className={`flex items-stretch h-5 border-b border-zinc-800/70 ${isBlack ? 'bg-zinc-950/70' : 'bg-zinc-900/30'}`}
                >
                  <button
                    type="button"
                    onClick={() => handleAddNote(p)}
                    title={`Añadir nota ${midiNoteName(p)}`}
                    className={`w-12 shrink-0 text-[10px] font-mono px-1 text-right border-r border-zinc-800 hover:bg-purple-500/20 ${
                      p % 12 === 0 ? 'text-purple-300 font-bold' : 'text-zinc-500'
                    }`}
                  >
                    {midiNoteName(p)}
                  </button>
                  <div
                    className="relative flex-1 cursor-crosshair"
                    onDoubleClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                      handleAddNote(p, ratio * totalSec);
                    }}
                  >
                    {rowNotes.map((n) => {
                      const leftPct = (n.startSec / totalSec) * 100;
                      const widthPct = Math.max(1.2, (n.durationSec / totalSec) * 100);
                      const isSel = n.id === selectedNoteId;
                      return (
                        <button
                          key={n.id}
                          type="button"
                          onClick={() => setSelectedNoteId(n.id)}
                          title={`${midiNoteName(n.pitch)} · ${n.startSec.toFixed(2)}s (${n.durationSec.toFixed(2)}s) · Vel ${n.velocity}`}
                          style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                          className={`absolute top-0.5 bottom-0.5 rounded-sm text-[9px] font-mono truncate px-1 transition-colors ${
                            isSel
                              ? 'bg-amber-400 text-zinc-950 ring-1 ring-white font-bold z-10'
                              : 'bg-purple-500/85 hover:bg-purple-400 text-white'
                          }`}
                        >
                          {midiNoteName(n.pitch)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Controller Lane (Velocity / CC11 / CC64 / PitchBend) */}
        <div className="px-4 py-2 bg-zinc-900/80 border-t border-zinc-800">
          <div className="flex items-center justify-between mb-1.5 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="text-zinc-400 font-semibold">Carril:</span>
              {(['velocity', 'cc11', 'cc64', 'pitch_bend'] as LaneMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setLaneMode(m)}
                  className={`px-2 py-0.5 rounded text-[11px] font-semibold ${
                    laneMode === m ? 'bg-purple-600 text-white' : 'bg-zinc-800 text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {m === 'velocity' ? 'Velocidad' : m === 'cc11' ? 'CC11 Expresión' : m === 'cc64' ? 'CC64 Sustain' : 'Pitch Bend'}
                </button>
              ))}
            </div>
            {laneMode !== 'velocity' && (
              <button
                type="button"
                onClick={handleAddControlPoint}
                className="px-2 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-[11px]"
              >
                + Añadir evento {laneMode.toUpperCase()}
              </button>
            )}
          </div>
          <div className="h-14 relative rounded bg-zinc-950 border border-zinc-800 overflow-hidden">
            {laneMode === 'velocity'
              ? clip.notes.map((n) => (
                  <div
                    key={n.id}
                    style={{
                      left: `${(n.startSec / totalSec) * 100}%`,
                      height: `${Math.max(8, (n.velocity / 127) * 100)}%`,
                    }}
                    className={`absolute bottom-0 w-1.5 rounded-t ${
                      n.id === selectedNoteId ? 'bg-amber-400' : 'bg-purple-400/80'
                    }`}
                    title={`Vel ${n.velocity}`}
                  />
                ))
              : visibleControls.map((c) => {
                  const pct =
                    c.type === 'pitch_bend'
                      ? Math.max(5, Math.min(100, ((c.value + 8192) / 16383) * 100))
                      : Math.max(8, (c.value / 127) * 100);
                  return (
                    <div
                      key={c.id}
                      style={{ left: `${(c.timeSec / totalSec) * 100}%`, height: `${pct}%` }}
                      className="absolute bottom-0 w-1.5 rounded-t bg-cyan-400/85"
                      title={`${c.type} ${c.controller ?? ''} = ${c.value} @ ${c.timeSec.toFixed(2)}s`}
                    />
                  );
                })}
          </div>
          {statusMsg && <p className="text-[11px] text-emerald-400 mt-1" role="status">{statusMsg}</p>}
        </div>
      </div>
    </div>
  );
}
