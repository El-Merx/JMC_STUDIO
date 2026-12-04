import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Music2, Plus, Redo2, Sliders, Trash2, Undo2, Wand2, X } from 'lucide-react';
import type { MidiControlEvent, MidiNoteEvent, MidiTrackClip, TrackState } from '../types/studio';
import { exportClipsToSmf } from '../utils/midiNative';
import { transposeMidiNotes } from '../utils/midiTranspose';

interface MidiPianoRollModalProps {
  track: TrackState;
  bpm: number;
  showInspector: boolean;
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

interface MarqueeRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export function MidiPianoRollModal({
  track,
  bpm,
  showInspector,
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

  const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(() =>
    clip.notes[0]?.id ? new Set([clip.notes[0].id]) : new Set()
  );
  const [quantizeDiv, setQuantizeDiv] = useState<number>(4); // 1=1/4, 2=1/8, 4=1/16
  const [laneMode, setLaneMode] = useState<LaneMode>('velocity');
  const [undoStack, setUndoStack] = useState<MidiTrackClip[]>([]);
  const [redoStack, setRedoStack] = useState<MidiTrackClip[]>([]);
  const [statusMsg, setStatusMsg] = useState<string>('');
  const [customSemitones, setCustomSemitones] = useState<number>(0);
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);
  const gridContainerRef = useRef<HTMLDivElement | null>(null);
  const marqueeAdditiveRef = useRef<boolean>(false);

  const commitClip = useCallback(
    (next: MidiTrackClip, notice?: string) => {
      const prevClip = clipRef.current;
      clipRef.current = next;
      setUndoStack((prev) => [...prev.slice(-29), prevClip]);
      setRedoStack([]);
      onUpdateClip(track.id, next);
      if (notice) setStatusMsg(notice);
    },
    [onUpdateClip, track.id]
  );

  const handleUndo = useCallback(() => {
    setUndoStack((s) => {
      if (s.length === 0) return s;
      const prev = s[s.length - 1];
      setRedoStack((r) => [...r, clipRef.current]);
      clipRef.current = prev;
      onUpdateClip(track.id, prev);
      setStatusMsg('Cambio deshecho.');
      return s.slice(0, -1);
    });
  }, [onUpdateClip, track.id]);

  const handleRedo = useCallback(() => {
    setRedoStack((r) => {
      if (r.length === 0) return r;
      const next = r[r.length - 1];
      setUndoStack((u) => [...u, clipRef.current]);
      clipRef.current = next;
      onUpdateClip(track.id, next);
      setStatusMsg('Cambio rehecho.');
      return r.slice(0, -1);
    });
  }, [onUpdateClip, track.id]);

  const selectedNoteId = useMemo(() => {
    for (const id of selectedNoteIds) return id;
    return null;
  }, [selectedNoteIds]);

  const selectedNote = useMemo(
    () => (selectedNoteId ? clip.notes.find((n) => n.id === selectedNoteId) ?? null : null),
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

  const handleSelectAll = useCallback(() => {
    const cur = clipRef.current;
    const allIds = new Set(cur.notes.map((n) => n.id));
    setSelectedNoteIds(allIds);
    setStatusMsg(`${allIds.size} notas seleccionadas.`);
  }, []);

  const handleTranspose = useCallback(
    (semitones: number) => {
      const delta = Math.trunc(semitones);
      if (delta === 0) return;
      const cur = clipRef.current;
      if (cur.notes.length === 0) return;

      // Protect percussion drum-map tracks from accidental collective transposition
      if (cur.isPercussion && selectedNoteIds.size === 0) {
        setStatusMsg('Pista de percusión: selecciona notas específicas antes de transponer para no alterar el mapa de batería.');
        return;
      }

      const targets =
        selectedNoteIds.size > 0
          ? selectedNoteIds
          : new Set(cur.notes.map((n) => n.id));

      const res = transposeMidiNotes(cur.notes, targets, delta);
      if (res.changedCount === 0) {
        setStatusMsg(
          res.clampedByRange
            ? 'Límite MIDI (0–127) alcanzado: se conservaron los intervalos sin deformar el acorde.'
            : 'No hay notas seleccionadas para transponer.'
        );
        return;
      }

      const sign = res.appliedDelta > 0 ? '+' : '';
      const clampNote = res.clampedByRange ? ` (ajustado desde ${delta > 0 ? '+' : ''}${delta} por límite 0–127)` : '';
      commitClip(
        { ...cur, notes: res.notes },
        `Transpuestas ${res.changedCount} nota${res.changedCount === 1 ? '' : 's'} (${sign}${res.appliedDelta} st)${clampNote}.`
      );
    },
    [commitClip, selectedNoteIds]
  );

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
    setSelectedNoteIds(new Set([id]));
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

  const handleDeleteSelected = useCallback(() => {
    if (selectedNoteIds.size === 0) return;
    const cur = clipRef.current;
    const count = selectedNoteIds.size;
    const nextNotes = cur.notes.filter((n) => !selectedNoteIds.has(n.id));
    commitClip(
      { ...cur, notes: nextNotes },
      count === 1 ? 'Nota eliminada.' : `${count} notas eliminadas.`
    );
    setSelectedNoteIds(nextNotes[0]?.id ? new Set([nextNotes[0].id]) : new Set());
  }, [commitClip, selectedNoteIds]);

  const handleQuantize = () => {
    const cur = clipRef.current;
    const beatSec = 60 / Math.max(40, bpm || 120);
    const stepSec = beatSec / quantizeDiv;
    const targetIds = selectedNoteIds.size > 0 ? selectedNoteIds : null;
    const nextNotes = cur.notes
      .map((n) =>
        !targetIds || targetIds.has(n.id)
          ? {
              ...n,
              startSec: Math.max(0, Number((Math.round(n.startSec / stepSec) * stepSec).toFixed(4))),
              durationSec: Math.max(
                stepSec * 0.5,
                Number((Math.max(1, Math.round(n.durationSec / stepSec)) * stepSec).toFixed(4))
              ),
            }
          : n
      )
      .sort((a, b) => a.startSec - b.startSec);
    commitClip({ ...cur, notes: nextNotes }, `Cuantizado a 1/${quantizeDiv * 4} (${bpm.toFixed(0)} BPM).`);
  };

  // Keyboard shortcuts: Ctrl+A, Ctrl+Z, Ctrl+Y / Ctrl+Shift+Z, ArrowUp/Down (+Shift), Delete/Backspace
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');
      const mod = e.ctrlKey || e.metaKey;

      if (mod && e.key.toLowerCase() === 'a' && !isInput) {
        e.preventDefault();
        handleSelectAll();
        return;
      }
      if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey && !isInput) {
        e.preventDefault();
        handleUndo();
        return;
      }
      if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey)) && !isInput) {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (!isInput && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const step = e.shiftKey ? 12 : 1;
        handleTranspose(e.key === 'ArrowUp' ? step : -step);
        return;
      }
      if (!isInput && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault();
        handleDeleteSelected();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleDeleteSelected, handleRedo, handleSelectAll, handleTranspose, handleUndo]);

  const handleGridPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button[data-note-id]')) return;
    const container = gridContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    marqueeAdditiveRef.current = e.shiftKey || e.ctrlKey || e.metaKey;
    setMarquee({ x0: x, y0: y, x1: x, y1: y });
  };

  const handleGridPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!marquee || !gridContainerRef.current) return;
    const rect = gridContainerRef.current.getBoundingClientRect();
    setMarquee((prev) => (prev ? { ...prev, x1: e.clientX - rect.left, y1: e.clientY - rect.top } : null));
  };

  const handleGridPointerUp = () => {
    if (!marquee || !gridContainerRef.current) return;
    const minX = Math.min(marquee.x0, marquee.x1);
    const maxX = Math.max(marquee.x0, marquee.x1);
    const minY = Math.min(marquee.y0, marquee.y1);
    const maxY = Math.max(marquee.y0, marquee.y1);
    setMarquee(null);

    if (maxX - minX < 4 && maxY - minY < 4) {
      if (!marqueeAdditiveRef.current) setSelectedNoteIds(new Set());
      return;
    }

    const containerRect = gridContainerRef.current.getBoundingClientRect();
    const hitIds = new Set<string>(marqueeAdditiveRef.current ? selectedNoteIds : []);
    const buttons = gridContainerRef.current.querySelectorAll<HTMLButtonElement>('button[data-note-id]');
    buttons.forEach((btn) => {
      const bRect = btn.getBoundingClientRect();
      const bx0 = bRect.left - containerRect.left;
      const bx1 = bRect.right - containerRect.left;
      const by0 = bRect.top - containerRect.top;
      const by1 = bRect.bottom - containerRect.top;
      if (bx1 >= minX && bx0 <= maxX && by1 >= minY && by0 <= maxY) {
        const id = btn.dataset.noteId;
        if (id) hitIds.add(id);
      }
    });
    setSelectedNoteIds(hitIds);
    setStatusMsg(`${hitIds.size} nota${hitIds.size === 1 ? '' : 's'} seleccionada${hitIds.size === 1 ? '' : 's'}.`);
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
  const selCount = selectedNoteIds.size;

  return (
    <div
      className="canvas-piano flex min-h-0 flex-1"
      data-testid="midi-piano-roll-modal"
      role="region"
      aria-label={`Piano Roll MIDI de ${track.name}`}
    >
      <div className="w-full min-h-0 flex flex-col rounded-xl bg-zinc-950 border border-zinc-800 shadow-2xl overflow-hidden text-zinc-100">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-2.5 bg-zinc-900 border-b border-zinc-800 gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <Music2 className="w-4 h-4 text-purple-400" />
            <div>
              <h2 className="text-sm font-bold leading-tight">
                Piano Roll MIDI · {track.name}
              </h2>
              <p className="text-[11px] text-zinc-400">
                {clip.notes.length} notas ({selCount} sel.) · {(clip.controls ?? []).length} eventos CC/Bend ·{' '}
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
              onClick={handleSelectAll}
              disabled={clip.notes.length === 0}
              title="Seleccionar todas las notas (Ctrl+A)"
              data-testid="piano-roll-select-all"
              className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 border border-zinc-700 text-zinc-200 font-semibold"
            >
              Todo (Ctrl+A)
            </button>
            <button
              type="button"
              disabled={selCount === 0}
              onClick={handleDeleteSelected}
              className="px-2 py-1 rounded bg-red-600/20 hover:bg-red-600/35 disabled:opacity-40 border border-red-500/40 text-red-200 flex items-center gap-1"
            >
              <Trash2 className="w-3.5 h-3.5" /> Borrar
            </button>
            <span className="h-4 w-px bg-zinc-700 mx-0.5" />

            {/* Collective Transposition Controls */}
            <div className="flex items-center gap-1 bg-zinc-900 border border-zinc-800 rounded px-1.5 py-0.5" aria-label="Transposición MIDI">
              <span className="text-[10px] text-zinc-400 font-semibold mr-0.5">Transponer:</span>
              <button
                type="button"
                disabled={clip.notes.length === 0}
                onClick={() => handleTranspose(-12)}
                data-testid="piano-roll-transpose-oct-down"
                title="Bajar una octava (-12 semitonos · Shift+↓)"
                className="px-1.5 py-0.5 rounded bg-purple-600/25 hover:bg-purple-600/45 disabled:opacity-40 border border-purple-500/40 text-purple-200 font-mono font-bold"
              >
                -12
              </button>
              <button
                type="button"
                disabled={clip.notes.length === 0}
                onClick={() => handleTranspose(-1)}
                data-testid="piano-roll-transpose-semi-down"
                title="Bajar un semitono (-1 · ↓)"
                className="px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 border border-zinc-700 text-zinc-200 font-mono font-bold"
              >
                -1
              </button>
              <button
                type="button"
                disabled={clip.notes.length === 0}
                onClick={() => handleTranspose(1)}
                data-testid="piano-roll-transpose-semi-up"
                title="Subir un semitono (+1 · ↑)"
                className="px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 border border-zinc-700 text-zinc-200 font-mono font-bold"
              >
                +1
              </button>
              <button
                type="button"
                disabled={clip.notes.length === 0}
                onClick={() => handleTranspose(12)}
                data-testid="piano-roll-transpose-oct-up"
                title="Subir una octava (+12 semitonos · Shift+↑)"
                className="px-1.5 py-0.5 rounded bg-purple-600/25 hover:bg-purple-600/45 disabled:opacity-40 border border-purple-500/40 text-purple-200 font-mono font-bold"
              >
                +12
              </button>
              <input
                type="number"
                aria-label="Semitonos personalizados"
                data-testid="piano-roll-transpose-custom-input"
                min={-48}
                max={48}
                value={customSemitones}
                onChange={(e) => setCustomSemitones(Number(e.target.value))}
                className="w-12 bg-zinc-950 border border-zinc-700 rounded px-1 py-0.5 text-center font-mono text-[11px]"
              />
              <button
                type="button"
                disabled={clip.notes.length === 0 || customSemitones === 0}
                onClick={() => handleTranspose(customSemitones)}
                data-testid="piano-roll-transpose-custom-apply"
                className="px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 border border-zinc-700 text-zinc-200 text-[11px]"
              >
                Aplicar
              </button>
            </div>

            <span className="h-4 w-px bg-zinc-700 mx-0.5" />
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
              title="Deshacer (Ctrl+Z)"
              data-testid="piano-roll-undo"
              className="p-1 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-35"
            >
              <Undo2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={redoStack.length === 0}
              onClick={handleRedo}
              title="Rehacer (Ctrl+Y / Ctrl+Shift+Z)"
              data-testid="piano-roll-redo"
              className="p-1 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-35"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </button>
          </div>

        </div>
        {showInspector && <aside className="canvas-note-inspector" aria-label="Inspector de notas">
          <strong>{selCount > 1 ? `${selCount} notas seleccionadas` : 'Nota MIDI'}</strong>
          {selectedNote && selCount === 1 ? (
            <div className="canvas-note-fields">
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
          ) : <span>{selCount ? 'Usa las herramientas de edición para modificar la selección.' : 'Selecciona una nota para editar sus valores.'}</span>}
        </aside>}

        {/* Piano Roll Grid (supports click, Shift/Ctrl multi-select, and drag marquee rectangle) */}
        <div className="flex-1 overflow-auto bg-zinc-950 p-2 min-h-[260px]">
          <div
            ref={gridContainerRef}
            onPointerDown={handleGridPointerDown}
            onPointerMove={handleGridPointerMove}
            onPointerUp={handleGridPointerUp}
            className="relative border border-zinc-800 rounded bg-zinc-900/40 select-none"
            style={{ minWidth: '720px' }}
          >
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
                      const isSel = selectedNoteIds.has(n.id);
                      return (
                        <button
                          key={n.id}
                          type="button"
                          data-note-id={n.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (e.shiftKey || e.ctrlKey || e.metaKey) {
                              setSelectedNoteIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(n.id)) next.delete(n.id);
                                else next.add(n.id);
                                return next;
                              });
                            } else {
                              setSelectedNoteIds(new Set([n.id]));
                            }
                          }}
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
            {marquee && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute z-20 border border-amber-400 bg-amber-400/15"
                style={{
                  left: Math.min(marquee.x0, marquee.x1),
                  top: Math.min(marquee.y0, marquee.y1),
                  width: Math.abs(marquee.x1 - marquee.x0),
                  height: Math.abs(marquee.y1 - marquee.y0),
                }}
              />
            )}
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
                      selectedNoteIds.has(n.id) ? 'bg-amber-400' : 'bg-purple-400/80'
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
