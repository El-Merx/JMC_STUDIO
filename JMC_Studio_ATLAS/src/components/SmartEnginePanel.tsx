/**
 * JMC SMART ENGINE & MIDI STUDIO Panel inside ReferencePanel (Smart Session).
 * Connects directly to /api/smart/analyze, /api/smart/audio-to-midi, /api/smart/denoise, /api/models and midiStudio.ts.
 */
import { useState } from 'react';
import type { MidiNoteEvent, TrackState } from '../types/studio';
import { floatMasterWav } from '../utils/nativeVideo';
import {
  analyzeAudioWithSmartEngine,
  denoiseWavWithSmartEngine,
  extractMidiFromAudio,
  listSmartModels,
  type SmartAnalysisResult,
  type SmartModelEntry,
} from '../utils/smartEngineClient';
import { exportNotesToMidiBytes, midiPitchToLabel, quantizeMidiNotes } from '../utils/midiStudio';

interface SmartEnginePanelProps {
  guide: TrackState | undefined;
  bpm: number;
  disabled: boolean;
}

export function SmartEnginePanel({ guide, bpm, disabled }: SmartEnginePanelProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [analysis, setAnalysis] = useState<SmartAnalysisResult | null>(null);
  const [midiMode, setMidiMode] = useState<'mono' | 'poly' | 'drums'>('mono');
  const [notes, setNotes] = useState<MidiNoteEvent[]>([]);
  const [models, setModels] = useState<SmartModelEntry[] | null>(null);

  async function guideWavBytes(): Promise<ArrayBuffer> {
    if (!guide?.audioBuffer) throw new Error('Importa primero una canción o pista de audio para usar SMART ENGINE.');
    return floatMasterWav(guide.audioBuffer).arrayBuffer();
  }

  async function handleAnalyze() {
    setBusy(true); setError(''); setStatus('Analizando tonalidad, acordes y estructura localmente…');
    try {
      const res = await analyzeAudioWithSmartEngine(await guideWavBytes());
      setAnalysis(res);
      setStatus(`Detectado: ${res.key.label} (confianza ${(res.key.confidence * 100).toFixed(0)}%), ${res.chords.length} bloques de acordes, ${res.structure.length} secciones.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error analizando audio.');
    } finally {
      setBusy(false);
    }
  }

  async function handleAudioToMidi() {
    setBusy(true); setError(''); setStatus(`Extrayendo MIDI (${midiMode}) localmente…`);
    try {
      const res = await extractMidiFromAudio(await guideWavBytes(), midiMode, bpm);
      setNotes(res.notes);
      setStatus(`Audio-to-MIDI (${midiMode}): ${res.noteCount} notas detectadas.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error en Audio-to-MIDI.');
    } finally {
      setBusy(false);
    }
  }

  function handleQuantize() {
    if (!notes.length) return;
    setNotes((prev) => quantizeMidiNotes(prev, bpm, 0.25, 1.0));
    setStatus(`Cuantizadas ${notes.length} notas a semicorcheas (${bpm} BPM).`);
  }

  function handleDownloadMidi() {
    if (!notes.length) return;
    const bytes = exportNotesToMidiBytes(notes, bpm, guide?.name || 'JMC SMART MIDI');
    const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: 'audio/midi' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(guide?.name || 'atlas-smart').replace(/[^a-zA-Z0-9_-]/g, '_')}-${midiMode}.mid`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function handleDenoise() {
    setBusy(true); setError(''); setStatus('Aplicando reducción de ruido espectral Wiener…');
    try {
      const cleanBuf = await denoiseWavWithSmartEngine(await guideWavBytes(), 0.85);
      const url = URL.createObjectURL(new Blob([cleanBuf], { type: 'audio/wav' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(guide?.name || 'audio').replace(/[^a-zA-Z0-9_-]/g, '_')}-denoised.wav`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      setStatus('Audio limpiado con filtro espectral Wiener y descargado en WAV.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error en denoising.');
    } finally {
      setBusy(false);
    }
  }

  async function handleCheckModels() {
    setBusy(true); setError('');
    try {
      const res = await listSmartModels();
      setModels(res.models);
      setStatus(`Modelos locales consultados en ${res.modelsDir}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error consultando modelos.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset disabled={disabled || busy} style={{ marginTop: '10px' }}>
      <legend>SMART ENGINE · Análisis, Audio-to-MIDI y Denoise (Local)</legend>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '6px' }}>
        <button type="button" disabled={!guide?.audioBuffer} onClick={() => void handleAnalyze()}>
          Tonalidad / Acordes / Estructura
        </button>
        <select aria-label="Modo Audio-to-MIDI" value={midiMode} onChange={(e) => setMidiMode(e.target.value as 'mono' | 'poly' | 'drums')}>
          <option value="mono">Audio-to-MIDI: Monofónico</option>
          <option value="poly">Audio-to-MIDI: Polifónico</option>
          <option value="drums">Audio-to-MIDI: Batería</option>
        </select>
        <button type="button" disabled={!guide?.audioBuffer} onClick={() => void handleAudioToMidi()}>
          Extraer MIDI
        </button>
        <button type="button" disabled={!guide?.audioBuffer} onClick={() => void handleDenoise()}>
          Reducir ruido (Wiener)
        </button>
        <button type="button" onClick={() => void handleCheckModels()}>
          Modelos locales (SHA-256)
        </button>
      </div>

      {status && <p role="status" style={{ fontSize: '12px', margin: '4px 0' }}>{status}</p>}
      {error && <p role="alert" style={{ fontSize: '12px', color: '#f87171', margin: '4px 0' }}>{error}</p>}

      {analysis && (
        <div style={{ fontSize: '12px', padding: '6px', border: '1px solid var(--jmc-border)', borderRadius: '6px', marginBottom: '6px' }}>
          <div><strong>Tonalidad:</strong> {analysis.key.label} ({(analysis.key.confidence * 100).toFixed(0)}%)</div>
          <div><strong>Acordes:</strong> {analysis.chords.slice(0, 12).map((c) => `${c.chord} (${c.startSec.toFixed(1)}s)`).join(' · ')}</div>
          <div><strong>Secciones:</strong> {analysis.structure.map((s) => `${s.name} [${s.startSec.toFixed(1)}-${s.endSec.toFixed(1)}s]`).join(' · ')}</div>
        </div>
      )}

      {notes.length > 0 && (
        <div style={{ fontSize: '12px', padding: '6px', border: '1px solid var(--jmc-border)', borderRadius: '6px', marginBottom: '6px' }}>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', marginBottom: '4px' }}>
            <strong>{notes.length} notas MIDI:</strong>
            <button type="button" onClick={handleQuantize}>Cuantizar 1/16</button>
            <button type="button" onClick={handleDownloadMidi}>Exportar .mid</button>
          </div>
          <small>{notes.slice(0, 16).map((n) => `${midiPitchToLabel(n.pitch)}@${n.startSec.toFixed(2)}s`).join(', ')}{notes.length > 16 ? '…' : ''}</small>
        </div>
      )}

      {models && (
        <div style={{ fontSize: '11px', padding: '6px', border: '1px solid var(--jmc-border)', borderRadius: '6px' }}>
          {models.map((m) => (
            <div key={m.id}>
              <strong>{m.name}</strong> · {m.installed ? (m.verified ? 'Verificado SHA-256' : 'Instalado') : 'No instalado'} ({m.license})
            </div>
          ))}
        </div>
      )}
    </fieldset>
  );
}
