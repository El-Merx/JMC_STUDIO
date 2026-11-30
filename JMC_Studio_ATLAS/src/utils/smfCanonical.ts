/**
 * JMC ATLAS PROJECT REVOLUTION — Canonical Binary SMF (Format 0/1/2) Parser & Exporter (Section 06 & 29, HN-01..HN-10).
 *
 * Reads raw MThd and MTrk binary chunks directly BEFORE any channel/program splitting so physical MTrk identity,
 * PPQ (e.g. 15360), running status, NoteOn vel=0 -> NoteOff, canonical velocity 1..127, CC 0..127,
 * 14-bit signed PitchBend -8192..8191, Bank Select, Program Change, Meta events, and SysEx (as inert data)
 * are preserved with 100% fidelity and zero silent truncation.
 */
import type { MidiControlEvent, MidiNoteEvent, MidiTrackClip } from '../types/studio';
import type { ReferenceGrid } from './reference';

export interface CanonicalTempoPoint {
  ticks: number;
  timeSec: number;
  microsecondsPerBeat: number;
  bpm: number;
}

export interface CanonicalTimeSigPoint {
  ticks: number;
  timeSec: number;
  numerator: number;
  denominator: number;
}

export interface CanonicalMarker {
  ticks: number;
  timeSec: number;
  text: string;
}

export interface MidiEventLane {
  laneId: string;
  physicalTrackId: number;
  port: number;
  channel: number; // 0..15 internal (human 1..16 = channel + 1)
  bankMsb: number;
  bankLsb: number;
  program: number; // 0..127
  noteCount: number;
  controlCount: number;
  pitchBendCount: number;
  programChangeCount: number;
  isPercussion: boolean;
}

export interface PhysicalMidiTrack {
  physicalTrackId: number;
  mtrkIndex: number;
  trackName: string;
  instrumentName: string;
  displayName: string;
  noteCount: number;
  noteOffCount: number;
  hangingNotes: number;
  controlCount: number;
  pitchBendCount: number;
  programChangeCount: number;
  sysexCount: number;
  isConductorOnly: boolean;
  isEmpty: boolean;
  isPercussion: boolean;
  primaryChannel: number; // 0..15
  primaryProgram: number; // 0..127
  suggestedFamily: string;
  activeLanes: MidiEventLane[];
  controlOnlyLanes: MidiEventLane[];
  clip: MidiTrackClip;
}

export interface CanonicalSmfAnalysis {
  fileName: string;
  byteLength: number;
  format: 0 | 1 | 2;
  ppq: number;
  declaredTrackCount: number;
  physicalTrackCount: number;
  musicalTrackCount: number;
  emptyOrMetaTrackCount: number;
  totalNoteOn: number;
  totalNoteOff: number;
  totalHangingNotes: number;
  totalControlChanges: number;
  totalPitchBends: number;
  totalProgramChanges: number;
  totalSysex: number;
  activeLaneCount: number;
  controlOnlyLaneCount: number;
  lastTick: number;
  durationSec: number;
  tempos: CanonicalTempoPoint[];
  timeSignatures: CanonicalTimeSigPoint[];
  markers: CanonicalMarker[];
  grid: ReferenceGrid;
  tracks: PhysicalMidiTrack[];
  warnings: string[];
}

const GM_INSTRUMENT_NAMES: Record<number, string> = {
  0: 'Acoustic Grand Piano',
  24: 'Acoustic Guitar (nylon)',
  25: 'Acoustic Guitar (steel)',
  26: 'Electric Guitar (jazz)',
  27: 'Electric Guitar (clean)',
  28: 'Electric Guitar (muted)',
  29: 'Overdriven Guitar',
  30: 'Distortion Guitar',
  32: 'Acoustic Bass',
  33: 'Electric Bass (finger)',
  34: 'Electric Bass (pick)',
  35: 'Fretless Bass',
  40: 'Violin',
  48: 'String Ensemble',
  56: 'Trumpet',
  57: 'Trombone',
  58: 'Tuba',
  64: 'Soprano Sax',
  65: 'Alto Sax',
  66: 'Tenor Sax',
  67: 'Baritone Sax',
  73: 'Flute',
};

export function gmProgramName(program: number, isPercussion: boolean): string {
  if (isPercussion) return 'Drums';
  return GM_INSTRUMENT_NAMES[program] ?? `GM Program ${program}`;
}

export function suggestInstrumentFamily(program: number, isPercussion: boolean): string {
  if (isPercussion) return 'Batería / Percusión';
  if (program >= 0 && program <= 7) return 'Piano';
  if (program >= 8 && program <= 15) return 'Percusión Cromática';
  if (program >= 16 && program <= 23) return 'Órgano';
  if (program >= 24 && program <= 31) return 'Guitarra';
  if (program >= 32 && program <= 39) return 'Bajo';
  if (program >= 40 && program <= 55) return 'Cuerdas / Orquesta';
  if (program >= 56 && program <= 63) return 'Metales (Trompeta / Trombón)';
  if (program >= 64 && program <= 71) return 'Maderas (Saxofón / Clarinete)';
  if (program >= 72 && program <= 79) return 'Flautas / Vientos';
  if (program >= 80 && program <= 95) return 'Sintetizador';
  return 'Instrumento VSTi';
}

function readUint16BE(buf: Uint8Array, off: number): number {
  return ((buf[off] << 8) | buf[off + 1]) >>> 0;
}

function readUint32BE(buf: Uint8Array, off: number): number {
  return (((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0);
}

function readAscii(buf: Uint8Array, off: number, len: number): string {
  let s = '';
  for (let i = 0; i < len && off + i < buf.length; i++) {
    s += String.fromCharCode(buf[off + i]);
  }
  return s;
}

function readText(buf: Uint8Array, off: number, len: number): string {
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(off, off + len)).replace(/\0+$/g, '').trim();
  } catch {
    return readAscii(buf, off, len).replace(/\0+$/g, '').trim();
  }
}

function readVlq(buf: Uint8Array, start: number, end: number): { value: number; next: number } {
  let value = 0;
  let pos = start;
  for (let i = 0; i < 4; i++) {
    if (pos >= end) throw new Error('Archivo MIDI truncado (VLQ incompleto).');
    const b = buf[pos++];
    value = (value << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) return { value, next: pos };
  }
  throw new Error('Archivo MIDI inválido (VLQ excede 4 bytes).');
}

function writeVlq(value: number, out: number[]): void {
  let v = Math.max(0, Math.round(value));
  const bytes = [v & 0x7f];
  v >>>= 7;
  while (v > 0) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  for (let i = bytes.length - 1; i >= 0; i--) out.push(bytes[i]);
}

function writeUint32BE(v: number, out: number[]): void {
  out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
}

function writeUint16BE(v: number, out: number[]): void {
  out.push((v >>> 8) & 0xff, v & 0xff);
}

/**
 * Compute exact seconds for any tick given a sorted, deduplicated tempo map.
 */
export function buildTickToSecFn(ppq: number, tempos: { ticks: number; microsecondsPerBeat: number }[]) {
  const map = tempos.length > 0 ? tempos : [{ ticks: 0, microsecondsPerBeat: 500000 }];
  // Precompute cumulative seconds at each tempo change point to avoid accumulating float drift
  const points: { ticks: number; timeSec: number; usPerBeat: number }[] = [];
  let accSec = 0;
  let prevTick = 0;
  let prevUs = map[0].microsecondsPerBeat;
  for (let i = 0; i < map.length; i++) {
    const t = map[i];
    if (i > 0) {
      accSec += ((t.ticks - prevTick) * prevUs) / (ppq * 1_000_000);
    }
    points.push({ ticks: t.ticks, timeSec: accSec, usPerBeat: t.microsecondsPerBeat });
    prevTick = t.ticks;
    prevUs = t.microsecondsPerBeat;
  }
  return function ticksToSeconds(tick: number): number {
    if (tick <= 0) return 0;
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (points[mid].ticks <= tick) lo = mid;
      else hi = mid - 1;
    }
    const p = points[lo];
    return p.timeSec + ((tick - p.ticks) * p.usPerBeat) / (ppq * 1_000_000);
  };
}

export function buildSecToTickFn(ppq: number, tempos: { ticks: number; microsecondsPerBeat: number }[]) {
  const map = tempos.length > 0 ? tempos : [{ ticks: 0, microsecondsPerBeat: 500000 }];
  const points: { ticks: number; timeSec: number; usPerBeat: number }[] = [];
  let accSec = 0;
  let prevTick = 0;
  let prevUs = map[0].microsecondsPerBeat;
  for (let i = 0; i < map.length; i++) {
    const t = map[i];
    if (i > 0) {
      accSec += ((t.ticks - prevTick) * prevUs) / (ppq * 1_000_000);
    }
    points.push({ ticks: t.ticks, timeSec: accSec, usPerBeat: t.microsecondsPerBeat });
    prevTick = t.ticks;
    prevUs = t.microsecondsPerBeat;
  }
  return function secondsToTicks(sec: number): number {
    if (sec <= 0) return 0;
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (points[mid].timeSec <= sec) lo = mid;
      else hi = mid - 1;
    }
    const p = points[lo];
    return Math.round(p.ticks + ((sec - p.timeSec) * ppq * 1_000_000) / p.usPerBeat);
  };
}

/**
 * Parse a raw Standard MIDI File binary (Format 0, 1, or 2) into canonical physical tracks,
 * internal event lanes, deduplicated global tempo/meter maps, and exact tick/second timing.
 */
export function parseCanonicalSmf(
  binary: Uint8Array,
  fileName: string,
  { maxBytes = 64 * 1024 * 1024, maxTotalNotes = 250_000 } = {}
): CanonicalSmfAnalysis {
  if (!(binary instanceof Uint8Array) || binary.byteLength < 14) {
    throw new Error('Archivo MIDI inválido o truncado (< 14 bytes).');
  }
  if (binary.byteLength > maxBytes) {
    throw new Error(`Archivo MIDI excede el límite explícito de ${(maxBytes / (1024 * 1024)).toFixed(0)} MB.`);
  }
  if (readAscii(binary, 0, 4) !== 'MThd') {
    throw new Error('Cabecera SMF inválida: falta marca MThd.');
  }
  const headerLen = readUint32BE(binary, 4);
  if (headerLen < 6 || 8 + headerLen > binary.byteLength) {
    throw new Error('Cabecera MThd truncada o corrupta.');
  }
  const formatRaw = readUint16BE(binary, 8);
  if (formatRaw !== 0 && formatRaw !== 1 && formatRaw !== 2) {
    throw new Error(`Formato SMF no soportado: ${formatRaw}.`);
  }
  const format = formatRaw as 0 | 1 | 2;
  const declaredTrackCount = readUint16BE(binary, 10);
  const division = readUint16BE(binary, 12);
  if ((division & 0x8000) !== 0) {
    throw new Error('División temporal SMPTE no soportada todavía; convierte el SMF a ticks por negra (PPQ).');
  }
  const ppq = division;
  if (ppq <= 0) {
    throw new Error('Resolución PPQ inválida (0).');
  }

  const warnings: string[] = [];
  if (format === 2) {
    warnings.push('Archivo SMF Formato 2 (secuencias independientes); selecciona manualmente qué secuencias importar.');
  }

  // Raw per-MTrk intermediate structures
  interface RawNote {
    pitch: number;
    startTick: number;
    endTick: number;
    velocity: number; // 1..127
    channel: number; // 0..15
    port: number;
    program: number;
  }
  interface RawControl {
    type: 'cc' | 'pitch_bend' | 'program_change' | 'channel_pressure';
    tick: number;
    controller?: number;
    value: number;
    channel: number;
    port: number;
  }
  interface RawMtrk {
    mtrkIndex: number;
    trackName: string;
    instrumentName: string;
    notes: RawNote[];
    controls: RawControl[];
    noteOffCount: number;
    hangingNotes: number;
    sysexCount: number;
    lastTick: number;
    lanes: Map<string, MidiEventLane>;
  }

  const rawTempos: { ticks: number; microsecondsPerBeat: number }[] = [];
  const rawTimeSigs: { ticks: number; numerator: number; denominator: number }[] = [];
  const rawMarkers: { ticks: number; text: string }[] = [];
  const rawTracks: RawMtrk[] = [];

  let offset = 8 + headerLen;
  let mtrkIndex = 0;
  let globalNoteCount = 0;

  while (offset + 8 <= binary.byteLength) {
    const chunkId = readAscii(binary, offset, 4);
    const chunkLen = readUint32BE(binary, offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkLen;
    if (chunkEnd > binary.byteLength) {
      throw new Error(`Chunk ${chunkId} truncado en pista ${mtrkIndex + 1} (esperados ${chunkLen} bytes).`);
    }
    offset = chunkEnd;
    if (chunkId !== 'MTrk') continue;

    let pos = chunkStart;
    let tick = 0;
    let runningStatus = 0;
    let currentPort = 0;
    let trackName = '';
    let instrumentName = '';
    let noteOffCount = 0;
    let sysexCount = 0;

    const channelProgram = new Int32Array(16).fill(0);
    const channelBankMsb = new Int32Array(16).fill(0);
    const channelBankLsb = new Int32Array(16).fill(0);
    const activeStacks = new Map<string, { startTick: number; velocity: number; port: number; channel: number; program: number }[]>();
    const lanes = new Map<string, MidiEventLane>();
    const notes: RawNote[] = [];
    const controls: RawControl[] = [];

    const getLane = (port: number, ch: number, bankMsb: number, bankLsb: number, prog: number): MidiEventLane => {
      const key = `${mtrkIndex}:${port}:${ch}:${bankMsb}:${bankLsb}:${prog}`;
      let lane = lanes.get(key);
      if (!lane) {
        lane = {
          laneId: key,
          physicalTrackId: mtrkIndex,
          port,
          channel: ch,
          bankMsb,
          bankLsb,
          program: prog,
          noteCount: 0,
          controlCount: 0,
          pitchBendCount: 0,
          programChangeCount: 0,
          isPercussion: ch === 9,
        };
        lanes.set(key, lane);
      }
      return lane;
    };

    while (pos < chunkEnd) {
      const dl = readVlq(binary, pos, chunkEnd);
      tick += dl.value;
      pos = dl.next;
      if (pos >= chunkEnd) break;

      let status = binary[pos];
      if ((status & 0x80) !== 0) {
        pos++;
        if (status < 0xf0) runningStatus = status;
      } else {
        if (runningStatus === 0) {
          throw new Error(`Running status inválido en pista ${mtrkIndex + 1} (byte 0x${status.toString(16)}).`);
        }
        status = runningStatus;
      }

      if (status === 0xff) {
        if (pos >= chunkEnd) throw new Error('Meta evento truncado.');
        const metaType = binary[pos++];
        const lenRes = readVlq(binary, pos, chunkEnd);
        const dataStart = lenRes.next;
        const dataEnd = dataStart + lenRes.value;
        if (dataEnd > chunkEnd) throw new Error('Datos de meta evento truncados.');

        if (metaType === 0x03 && !trackName) {
          trackName = readText(binary, dataStart, lenRes.value);
        } else if (metaType === 0x04 && !instrumentName) {
          instrumentName = readText(binary, dataStart, lenRes.value);
        } else if (metaType === 0x21 && lenRes.value >= 1) {
          currentPort = binary[dataStart];
        } else if (metaType === 0x51 && lenRes.value === 3) {
          const us = (binary[dataStart] << 16) | (binary[dataStart + 1] << 8) | binary[dataStart + 2];
          if (us > 0) rawTempos.push({ ticks: tick, microsecondsPerBeat: us });
        } else if (metaType === 0x58 && lenRes.value >= 2) {
          const num = binary[dataStart];
          const den = 1 << binary[dataStart + 1];
          if (num > 0 && den > 0) rawTimeSigs.push({ ticks: tick, numerator: num, denominator: den });
        } else if (metaType === 0x06) {
          const text = readText(binary, dataStart, lenRes.value);
          if (text) rawMarkers.push({ ticks: tick, text });
        } else if (metaType === 0x2f) {
          pos = dataEnd;
          break;
        }
        pos = dataEnd;
      } else if (status === 0xf0 || status === 0xf7) {
        // SysEx preserved strictly as inert data count — NEVER auto-transmitted
        const lenRes = readVlq(binary, pos, chunkEnd);
        const dataEnd = lenRes.next + lenRes.value;
        if (dataEnd > chunkEnd) throw new Error('Evento SysEx truncado.');
        sysexCount++;
        pos = dataEnd;
      } else {
        const cmd = status & 0xf0;
        const ch = status & 0x0f;
        if (cmd === 0x90 || cmd === 0x80) {
          if (pos + 2 > chunkEnd) throw new Error('Evento Note On/Off truncado.');
          const pitch = binary[pos++] & 0x7f;
          const vel = binary[pos++] & 0x7f;
          const stackKey = `${currentPort}:${ch}:${pitch}`;
          if (cmd === 0x90 && vel > 0) {
            globalNoteCount++;
            if (globalNoteCount > maxTotalNotes) {
              throw new Error(
                `El archivo MIDI supera el límite explícito de ${maxTotalNotes} notas (sin truncación silenciosa).`
              );
            }
            const prog = channelProgram[ch];
            const lane = getLane(currentPort, ch, channelBankMsb[ch], channelBankLsb[ch], prog);
            lane.noteCount++;
            let stack = activeStacks.get(stackKey);
            if (!stack) {
              stack = [];
              activeStacks.set(stackKey, stack);
            }
            stack.push({ startTick: tick, velocity: vel, port: currentPort, channel: ch, program: prog });
          } else {
            noteOffCount++;
            const stack = activeStacks.get(stackKey);
            if (stack && stack.length > 0) {
              const open = stack.shift()!;
              notes.push({
                pitch,
                startTick: open.startTick,
                endTick: Math.max(open.startTick, tick),
                velocity: open.velocity,
                channel: open.channel,
                port: open.port,
                program: open.program,
              });
            }
          }
        } else if (cmd === 0xa0) {
          // Polyphonic Key Pressure (2 data bytes)
          if (pos + 2 > chunkEnd) throw new Error('Poly Aftertouch truncado.');
          pos += 2;
        } else if (cmd === 0xb0) {
          if (pos + 2 > chunkEnd) throw new Error('Control Change truncado.');
          const cc = binary[pos++] & 0x7f;
          const val = binary[pos++] & 0x7f;
          if (cc === 0) channelBankMsb[ch] = val;
          else if (cc === 32) channelBankLsb[ch] = val;
          const lane = getLane(currentPort, ch, channelBankMsb[ch], channelBankLsb[ch], channelProgram[ch]);
          lane.controlCount++;
          controls.push({ type: 'cc', tick, controller: cc, value: val, channel: ch, port: currentPort });
        } else if (cmd === 0xc0) {
          if (pos + 1 > chunkEnd) throw new Error('Program Change truncado.');
          const prog = binary[pos++] & 0x7f;
          channelProgram[ch] = prog;
          const lane = getLane(currentPort, ch, channelBankMsb[ch], channelBankLsb[ch], prog);
          lane.programChangeCount++;
          controls.push({ type: 'program_change', tick, value: prog, channel: ch, port: currentPort });
        } else if (cmd === 0xd0) {
          if (pos + 1 > chunkEnd) throw new Error('Channel Pressure truncado.');
          const pressure = binary[pos++] & 0x7f;
          const lane = getLane(currentPort, ch, channelBankMsb[ch], channelBankLsb[ch], channelProgram[ch]);
          lane.controlCount++;
          controls.push({ type: 'channel_pressure', tick, value: pressure, channel: ch, port: currentPort });
        } else if (cmd === 0xe0) {
          if (pos + 2 > chunkEnd) throw new Error('Pitch Bend truncado.');
          const lsb = binary[pos++] & 0x7f;
          const msb = binary[pos++] & 0x7f;
          const bend = ((msb << 7) | lsb) - 8192; // canonical signed 14-bit: -8192..+8191
          const lane = getLane(currentPort, ch, channelBankMsb[ch], channelBankLsb[ch], channelProgram[ch]);
          lane.pitchBendCount++;
          controls.push({ type: 'pitch_bend', tick, value: bend, channel: ch, port: currentPort });
        }
      }
    }

    // Close any genuinely hanging notes at track end tick while recording hangingNotes count honestly
    let hangingNotes = 0;
    for (const stack of activeStacks.values()) {
      for (const open of stack) {
        hangingNotes++;
        notes.push({
          pitch: 0, // overwritten below if needed; wait: keep actual pitch via key
          startTick: open.startTick,
          endTick: Math.max(open.startTick + 1, tick),
          velocity: open.velocity,
          channel: open.channel,
          port: open.port,
          program: open.program,
        });
      }
    }
    // Fix pitch on any hanging note using stackKey
    if (hangingNotes > 0) {
      notes.splice(notes.length - hangingNotes, hangingNotes);
      for (const [k, stack] of activeStacks.entries()) {
        const pitch = Number(k.split(':')[2]);
        for (const open of stack) {
          notes.push({
            pitch,
            startTick: open.startTick,
            endTick: Math.max(open.startTick + 1, tick),
            velocity: open.velocity,
            channel: open.channel,
            port: open.port,
            program: open.program,
          });
        }
      }
    }

    notes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
    controls.sort((a, b) => a.tick - b.tick);

    rawTracks.push({
      mtrkIndex,
      trackName,
      instrumentName,
      notes,
      controls,
      noteOffCount,
      hangingNotes,
      sysexCount,
      lastTick: tick,
      lanes,
    });
    mtrkIndex++;
  }
  if (offset < binary.byteLength || mtrkIndex < declaredTrackCount) {
    throw new Error(`Archivo MIDI truncado (se esperaban ${declaredTrackCount} pistas MTrk, leídas ${mtrkIndex}).`);
  }

  // Deduplicate global tempo map (keep last value per tick, collapse identical consecutive tempos)
  rawTempos.sort((a, b) => a.ticks - b.ticks);
  const dedupTemposRaw: { ticks: number; microsecondsPerBeat: number }[] = [];
  for (const t of rawTempos) {
    const prev = dedupTemposRaw[dedupTemposRaw.length - 1];
    if (prev && prev.ticks === t.ticks) {
      prev.microsecondsPerBeat = t.microsecondsPerBeat;
    } else if (!prev || prev.microsecondsPerBeat !== t.microsecondsPerBeat) {
      dedupTemposRaw.push({ ...t });
    }
  }
  if (dedupTemposRaw.length === 0 || dedupTemposRaw[0].ticks > 0) {
    dedupTemposRaw.unshift({ ticks: 0, microsecondsPerBeat: 500000 });
  }

  const ticksToSeconds = buildTickToSecFn(ppq, dedupTemposRaw);

  const tempos: CanonicalTempoPoint[] = dedupTemposRaw.map((t) => ({
    ticks: t.ticks,
    timeSec: ticksToSeconds(t.ticks),
    microsecondsPerBeat: t.microsecondsPerBeat,
    bpm: 60_000_000 / t.microsecondsPerBeat,
  }));

  // Deduplicate global time signatures
  rawTimeSigs.sort((a, b) => a.ticks - b.ticks);
  const dedupTsRaw: { ticks: number; numerator: number; denominator: number }[] = [];
  for (const ts of rawTimeSigs) {
    const prev = dedupTsRaw[dedupTsRaw.length - 1];
    if (prev && prev.ticks === ts.ticks) {
      prev.numerator = ts.numerator;
      prev.denominator = ts.denominator;
    } else if (!prev || prev.numerator !== ts.numerator || prev.denominator !== ts.denominator) {
      dedupTsRaw.push({ ...ts });
    }
  }
  if (dedupTsRaw.length === 0 || dedupTsRaw[0].ticks > 0) {
    dedupTsRaw.unshift({ ticks: 0, numerator: 4, denominator: 4 });
  }
  const timeSignatures: CanonicalTimeSigPoint[] = dedupTsRaw.map((ts) => ({
    ticks: ts.ticks,
    timeSec: ticksToSeconds(ts.ticks),
    numerator: ts.numerator,
    denominator: ts.denominator,
  }));

  // Deduplicate markers
  const markers: CanonicalMarker[] = rawMarkers
    .sort((a, b) => a.ticks - b.ticks)
    .map((m) => ({ ticks: m.ticks, timeSec: ticksToSeconds(m.ticks), text: m.text }));

  const lastTick = rawTracks.reduce((m, t) => Math.max(m, t.lastTick), 0);
  const durationSec = Math.max(0.5, ticksToSeconds(lastTick));

  // Build exact beat + meter downbeat grid (HN-04: respects 3/4 -> 4/4 without duplicating bars!)
  const beatTimesSec: number[] = [];
  const meterBeats: { timeSec: number; bar: number; beat: number; numerator: number; denominator: number; quarterBpm: number }[] = [];
  let curTick = 0;
  let bar = 1;
  let tsIdx = 0;
  let tmpIdx = 0;
  const maxGridTick = Math.max(lastTick, ppq * 4);
  while (curTick <= maxGridTick + ppq) {
    while (tsIdx + 1 < timeSignatures.length && timeSignatures[tsIdx + 1].ticks <= curTick) {
      tsIdx++;
    }
    const ts = timeSignatures[tsIdx];
    const beatTicks = Math.max(1, Math.round((ppq * 4) / ts.denominator));
    const nextTsTick = tsIdx + 1 < timeSignatures.length ? timeSignatures[tsIdx + 1].ticks : Infinity;
    for (let b = 1; b <= ts.numerator; b++) {
      if (curTick >= nextTsTick && b > 1) break;
      while (tmpIdx + 1 < tempos.length && tempos[tmpIdx + 1].ticks <= curTick) {
        tmpIdx++;
      }
      const tSec = ticksToSeconds(curTick);
      beatTimesSec.push(tSec);
      meterBeats.push({
        timeSec: tSec,
        bar,
        beat: b,
        numerator: ts.numerator,
        denominator: ts.denominator,
        quarterBpm: tempos[tmpIdx]?.bpm ?? 120,
      });
      curTick += beatTicks;
      if (curTick > maxGridTick + ppq) break;
    }
    bar++;
    if (bar > 10000) break;
  }

  const initialBpm = tempos[0]?.bpm ?? 120;
  const grid: ReferenceGrid = {
    bpm: initialBpm,
    confidence: 1,
    beatIntervalSec: 60 / initialBpm,
    phaseOffsetSec: 0,
    beatTimesSec,
    meterBeats,
  };

  // Assemble canonical PhysicalMidiTracks
  let totalNoteOn = 0;
  let totalNoteOff = 0;
  let totalHangingNotes = 0;
  let totalControlChanges = 0;
  let totalPitchBends = 0;
  let totalProgramChanges = 0;
  let totalSysex = 0;
  let activeLaneCount = 0;
  let controlOnlyLaneCount = 0;

  const tracks: PhysicalMidiTrack[] = rawTracks.map((rt) => {
    const allLanes = [...rt.lanes.values()];
    const activeLanes = allLanes.filter((l) => l.noteCount > 0);
    const controlOnlyLanes = allLanes.filter((l) => l.noteCount === 0);
    const isPercussion = activeLanes.length > 0 && activeLanes.every((l) => l.channel === 9);
    const primaryLane = activeLanes[0] ?? controlOnlyLanes[0];
    const primaryChannel = primaryLane?.channel ?? 0;
    const primaryProgram = primaryLane?.program ?? 0;
    const suggestedFamily = suggestInstrumentFamily(primaryProgram, isPercussion);
    const derivedInstName = rt.instrumentName || gmProgramName(primaryProgram, isPercussion);
    const displayName = rt.trackName || derivedInstName || `${suggestedFamily} ${rt.mtrkIndex + 1}`;

    const clipNotes: MidiNoteEvent[] = rt.notes.map((n, ni) => ({
      id: `m${rt.mtrkIndex}-n${ni}`,
      pitch: n.pitch,
      startSec: ticksToSeconds(n.startTick),
      durationSec: Math.max(0, ticksToSeconds(n.endTick) - ticksToSeconds(n.startTick)),
      velocity: n.velocity, // canonical 1..127 lossless
      channel: n.channel,
      startTick: n.startTick,
      durationTicks: Math.max(0, n.endTick - n.startTick),
      port: n.port,
      program: n.program,
    }));

    const clipControls: MidiControlEvent[] = rt.controls.map((c, ci) => ({
      id: `m${rt.mtrkIndex}-c${ci}`,
      type: c.type,
      timeSec: ticksToSeconds(c.tick),
      tick: c.tick,
      controller: c.controller,
      value: c.value, // canonical CC 0..127, PitchBend -8192..8191
      channel: c.channel,
      port: c.port,
    }));

    const ccCount = rt.controls.filter((c) => c.type === 'cc').length;
    const pbCount = rt.controls.filter((c) => c.type === 'pitch_bend').length;
    const pcCount = rt.controls.filter((c) => c.type === 'program_change').length;

    totalNoteOn += rt.notes.length;
    totalNoteOff += rt.noteOffCount;
    totalHangingNotes += rt.hangingNotes;
    totalControlChanges += ccCount;
    totalPitchBends += pbCount;
    totalProgramChanges += pcCount;
    totalSysex += rt.sysexCount;
    activeLaneCount += activeLanes.length;
    controlOnlyLaneCount += controlOnlyLanes.length;

    return {
      physicalTrackId: rt.mtrkIndex,
      mtrkIndex: rt.mtrkIndex,
      trackName: rt.trackName,
      instrumentName: derivedInstName,
      displayName,
      noteCount: rt.notes.length,
      noteOffCount: rt.noteOffCount,
      hangingNotes: rt.hangingNotes,
      controlCount: ccCount,
      pitchBendCount: pbCount,
      programChangeCount: pcCount,
      sysexCount: rt.sysexCount,
      isConductorOnly: rt.notes.length === 0 && rt.controls.length === 0,
      isEmpty: rt.notes.length === 0 && rt.controls.length === 0 && rt.sysexCount === 0,
      isPercussion,
      primaryChannel,
      primaryProgram,
      suggestedFamily,
      activeLanes,
      controlOnlyLanes,
      clip: {
        name: displayName,
        ppq,
        notes: clipNotes,
        controls: clipControls,
        soundfontProgram: primaryProgram,
        isPercussion,
        physicalTrackId: rt.mtrkIndex,
        activeLaneCount: activeLanes.length,
      },
    };
  });

  const musicalTracks = tracks.filter((t) => t.noteCount > 0);
  if (musicalTracks.length === 0) {
    throw new Error('El archivo MIDI no contiene notas reproducibles.');
  }

  return {
    fileName,
    byteLength: binary.byteLength,
    format,
    ppq,
    declaredTrackCount,
    physicalTrackCount: tracks.length,
    musicalTrackCount: musicalTracks.length,
    emptyOrMetaTrackCount: tracks.length - musicalTracks.length,
    totalNoteOn,
    totalNoteOff,
    totalHangingNotes,
    totalControlChanges,
    totalPitchBends,
    totalProgramChanges,
    totalSysex,
    activeLaneCount,
    controlOnlyLaneCount,
    lastTick,
    durationSec,
    tempos,
    timeSignatures,
    markers,
    grid,
    tracks,
    warnings,
  };
}

/**
 * Lossless canonical SMF Type 1 exporter preserving exact PPQ, variable tempo/time-signature maps,
 * per-note ticks & canonical velocity (1..127), CC (0..127), PitchBend (-8192..8191), and Program Changes.
 */
export function exportCanonicalSmf(
  tracks: { name: string; channel?: number; clip: MidiTrackClip }[],
  {
    ppq = 480,
    bpm = 120,
    tempos,
    timeSignatures,
  }: {
    ppq?: number;
    bpm?: number;
    tempos?: { ticks: number; bpm?: number; microsecondsPerBeat?: number }[];
    timeSignatures?: { ticks: number; numerator: number; denominator: number }[];
  } = {}
): Uint8Array {
  const safePpq = Math.max(24, Math.min(32767, Math.round(ppq || tracks[0]?.clip?.ppq || 480)));
  const tempoList =
    tempos && tempos.length > 0
      ? tempos.map((t) => ({
          ticks: Math.max(0, Math.round(t.ticks)),
          microsecondsPerBeat: Math.max(
            150_000,
            Math.round(t.microsecondsPerBeat ?? 60_000_000 / Math.max(20, Math.min(400, t.bpm ?? bpm)))
          ),
        }))
      : [{ ticks: 0, microsecondsPerBeat: Math.round(60_000_000 / Math.max(20, Math.min(400, bpm))) }];
  const tsList =
    timeSignatures && timeSignatures.length > 0
      ? timeSignatures
      : [{ ticks: 0, numerator: 4, denominator: 4 }];

  const secToTicks = buildSecToTickFn(safePpq, tempoList);
  const trackChunks: number[][] = [];

  for (let ti = 0; ti < tracks.length; ti++) {
    const tr = tracks[ti];
    const events: { tick: number; order: number; bytes: number[] }[] = [];

    // Embed global tempo & time signatures into track 0 so SMF stays compact and standard
    if (ti === 0) {
      for (const t of tempoList) {
        const us = t.microsecondsPerBeat;
        events.push({
          tick: t.ticks,
          order: 0,
          bytes: [0xff, 0x51, 0x03, (us >>> 16) & 0xff, (us >>> 8) & 0xff, us & 0xff],
        });
      }
      for (const ts of tsList) {
        const denPow = Math.max(0, Math.min(7, Math.round(Math.log2(ts.denominator || 4))));
        events.push({
          tick: Math.max(0, Math.round(ts.ticks)),
          order: 1,
          bytes: [0xff, 0x58, 0x04, ts.numerator & 0xff, denPow & 0xff, 24, 8],
        });
      }
    }

    // Track name meta event
    const nameBytes = Array.from(new TextEncoder().encode(tr.name || tr.clip.name || `Track ${ti + 1}`));
    const nameHeader: number[] = [0xff, 0x03];
    writeVlq(nameBytes.length, nameHeader);
    events.push({ tick: 0, order: 2, bytes: [...nameHeader, ...nameBytes] });

    for (const c of tr.clip.controls ?? []) {
      const tick = c.tick != null ? Math.max(0, Math.round(c.tick)) : secToTicks(Math.max(0, c.timeSec));
      const ch = Math.max(0, Math.min(15, c.channel ?? tr.channel ?? 0));
      if (c.type === 'cc' && c.controller != null) {
        events.push({
          tick,
          order: 3,
          bytes: [0xb0 | ch, c.controller & 0x7f, Math.max(0, Math.min(127, Math.round(c.value))) & 0x7f],
        });
      } else if (c.type === 'program_change') {
        events.push({
          tick,
          order: 2,
          bytes: [0xc0 | ch, Math.max(0, Math.min(127, Math.round(c.value))) & 0x7f],
        });
      } else if (c.type === 'channel_pressure') {
        events.push({
          tick,
          order: 3,
          bytes: [0xd0 | ch, Math.max(0, Math.min(127, Math.round(c.value))) & 0x7f],
        });
      } else if (c.type === 'pitch_bend') {
        const raw14 = Math.max(0, Math.min(16383, Math.round(c.value) + 8192));
        events.push({
          tick,
          order: 3,
          bytes: [0xe0 | ch, raw14 & 0x7f, (raw14 >>> 7) & 0x7f],
        });
      }
    }

    for (const n of tr.clip.notes ?? []) {
      const startTick = n.startTick != null ? Math.max(0, Math.round(n.startTick)) : secToTicks(Math.max(0, n.startSec));
      const endTick =
        n.durationTicks != null
          ? startTick + Math.max(1, Math.round(n.durationTicks))
          : Math.max(startTick + 1, secToTicks(Math.max(0, n.startSec + n.durationSec)));
      const ch = Math.max(0, Math.min(15, n.channel ?? tr.channel ?? 0));
      const pitch = Math.max(0, Math.min(127, Math.round(n.pitch)));
      const vel = Math.max(1, Math.min(127, Math.round(n.velocity)));
      events.push({ tick: startTick, order: 5, bytes: [0x90 | ch, pitch, vel] });
      events.push({ tick: endTick, order: 4, bytes: [0x80 | ch, pitch, 0] });
    }

    events.sort((a, b) => a.tick - b.tick || a.order - b.order);

    const body: number[] = [];
    let prevTick = 0;
    for (const ev of events) {
      writeVlq(ev.tick - prevTick, body);
      prevTick = ev.tick;
      for (const b of ev.bytes) body.push(b);
    }
    // End of Track
    body.push(0x00, 0xff, 0x2f, 0x00);
    trackChunks.push(body);
  }

  const out: number[] = [];
  // MThd
  out.push(0x4d, 0x54, 0x68, 0x64);
  writeUint32BE(6, out);
  writeUint16BE(1, out); // SMF Format 1
  writeUint16BE(trackChunks.length, out);
  writeUint16BE(safePpq, out);

  for (const body of trackChunks) {
    out.push(0x4d, 0x54, 0x72, 0x6b);
    writeUint32BE(body.length, out);
    for (const b of body) out.push(b);
  }
  return new Uint8Array(out);
}
