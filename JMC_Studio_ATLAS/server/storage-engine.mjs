import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';

export const STORAGE_SCHEMA_VERSION = 2;

const MAX_BUNDLE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB safety limit
const MAX_BUNDLE_ENTRIES = 4096;
const DEFAULT_PEAKS_PER_CHUNK = 64;

// Precomputed CRC32 fallback in case zlib.crc32 is unavailable on an older minor runtime
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256FileSync(filePath) {
  const fd = fs.openSync(filePath, 'r');
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(64 * 1024);
  try {
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      hash.update(read === chunk.length ? chunk : chunk.subarray(0, read));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

export function defaultLibraryDir() {
  if (process.env.JMC_LIBRARY_DIR && process.env.JMC_LIBRARY_DIR.trim()) {
    return path.resolve(process.env.JMC_LIBRARY_DIR.trim());
  }
  const base = process.env.LOCALAPPDATA || os.homedir();
  return path.resolve(path.join(base, 'JMCStudioAtlas', 'Library'));
}

export function assertSafeLibraryPath(libraryDir) {
  const resolved = path.resolve(libraryDir);
  const normalized = resolved.replace(/\\/g, '/').toLowerCase();
  if (
    normalized.endsWith('/jmcstudioatlas/profile') ||
    normalized.includes('/jmcstudioatlas/profile/') ||
    normalized.includes('/indexeddb')
  ) {
    throw new Error(
      'Ruta prohibida: Storage Engine nunca modifica ni escribe dentro de JMCStudioAtlas/Profile ni IndexedDB.'
    );
  }
  return resolved;
}

export function atomicWriteFileSync(targetPath, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

function safeExtension(filename = '', mimeType = '') {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  const map = {
    'audio/wav': '.wav',
    'audio/x-wav': '.wav',
    'audio/flac': '.flac',
    'audio/midi': '.mid',
    'audio/mid': '.mid',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'image/png': '.png',
    'application/json': '.json',
  };
  return map[String(mimeType).toLowerCase()] || '.bin';
}

function sanitizeZipEntryName(entryName) {
  if (typeof entryName !== 'string' || !entryName.length || entryName.length > 512) {
    throw new Error('Nombre de archivo inválido en paquete .jmcp.');
  }
  if (entryName.includes('\0') || entryName.includes('\\')) {
    throw new Error(`Ruta insegura rechazada en paquete .jmcp: ${entryName}`);
  }
  if (entryName.startsWith('/') || /^[a-zA-Z]:/.test(entryName)) {
    throw new Error(`Ruta absoluta rechazada en paquete .jmcp: ${entryName}`);
  }
  const parts = entryName.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`Intento de zip-slip rechazado en paquete .jmcp: ${entryName}`);
  }
  return parts.join('/');
}

/**
 * Deterministic PKZIP writer using fixed MS-DOS timestamp (1980-01-01 00:00:00)
 * and sorted entries so identical project contents yield deterministic archives.
 */
export function buildDeterministicZip(entries) {
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const localChunks = [];
  const centralChunks = [];
  let localOffset = 0;

  const dosTime = 0x0000;
  const dosDate = 0x0021; // 1980-01-01

  for (const item of sorted) {
    const cleanPath = sanitizeZipEntryName(item.path);
    const nameBuf = Buffer.from(cleanPath, 'utf8');
    const rawBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data);
    const crc = computeCrc32(rawBuf);

    // Compress JSON/text; store already compressed or small binary cleanly or deflate deterministically
    const deflated = item.storeOnly
      ? rawBuf
      : zlib.deflateRawSync(rawBuf, { level: 6 });
    const useDeflate = !item.storeOnly && deflated.length < rawBuf.length;
    const bodyBuf = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4);         // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(bodyBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);         // Extra field length

    localChunks.push(localHeader, nameBuf, bodyBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(20, 4);         // Version made by
    centralHeader.writeUInt16LE(20, 6);         // Version needed
    centralHeader.writeUInt16LE(0x0800, 8);     // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(bodyBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);         // Extra len
    centralHeader.writeUInt16LE(0, 32);         // Comment len
    centralHeader.writeUInt16LE(0, 34);         // Disk number
    centralHeader.writeUInt16LE(0, 36);         // Internal attrs
    centralHeader.writeUInt32LE(0, 38);         // External attrs
    centralHeader.writeUInt32LE(localOffset, 42);

    centralChunks.push(centralHeader, nameBuf);
    localOffset += localHeader.length + nameBuf.length + bodyBuf.length;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

/**
 * Safe PKZIP reader that validates Central Directory + Local Headers, CRC32,
 * uncompressed byte limits, and strictly rejects zip-slip paths.
 */
export function parseSafeZip(zipBuffer, maxUncompressedBytes = MAX_BUNDLE_BYTES) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  if (buf.length < 22) {
    throw new Error('Archivo .jmcp demasiado pequeño o corrupto.');
  }

  let eocdOffset = -1;
  const minSearch = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minSearch; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Firma EOCD ZIP no encontrada en paquete .jmcp.');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralSize = buf.readUInt32LE(eocdOffset + 12);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_BUNDLE_ENTRIES) {
    throw new Error(`El paquete .jmcp excede el límite de entradas (${MAX_BUNDLE_ENTRIES}).`);
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('Directorio central ZIP truncado o adulterado.');
  }

  const files = new Map();
  let ptr = centralOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (ptr + 46 > eocdOffset || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('Entrada del directorio central ZIP inválida.');
    }
    const flags = buf.readUInt16LE(ptr + 8);
    if ((flags & 0x0001) !== 0) {
      throw new Error('Archivos ZIP cifrados no están permitidos en .jmcp.');
    }
    const method = buf.readUInt16LE(ptr + 10);
    const expectedCrc = buf.readUInt32LE(ptr + 16);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);

    if (ptr + 46 + nameLen + extraLen + commentLen > eocdOffset) {
      throw new Error('Metadatos de entrada ZIP truncados.');
    }
    const rawName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    const cleanName = sanitizeZipEntryName(rawName);
    if (files.has(cleanName)) {
      throw new Error(`Entrada duplicada en paquete .jmcp: ${cleanName}`);
    }

    totalUncompressed += uncompSize;
    if (totalUncompressed > maxUncompressedBytes) {
      throw new Error('El paquete .jmcp excede el presupuesto máximo descomprimido.');
    }

    if (localHeaderOffset + 30 > centralOffset || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Cabecera local ZIP inválida para ${cleanName}.`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > centralOffset) {
      throw new Error(`Datos comprimidos fuera de rango para ${cleanName}.`);
    }

    const compSlice = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(compSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compSlice, { maxOutputLength: uncompSize + 1024 });
    } else {
      throw new Error(`Método de compresión ZIP no soportado (${method}) en ${cleanName}.`);
    }

    if (data.length !== uncompSize) {
      throw new Error(`Tamaño descomprimido no coincide en ${cleanName}.`);
    }
    const actualCrc = computeCrc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(`CRC32 inválido o archivo corrupto en ${cleanName}.`);
    }

    files.set(cleanName, data);
    ptr += 46 + nameLen + extraLen + commentLen;
  }

  return files;
}

function defaultMix(overrides = {}) {
  return {
    volume: 80,
    pan: 0,
    stereoInput: false,
    muted: false,
    solo: false,
    eqLow: 0,
    eqMid: 0,
    eqHigh: 0,
    reverbSend: 12,
    syncOffsetMs: 0,
    gateEnabled: false,
    compEnabled: false,
    busId: 'master',
    ...overrides,
  };
}

function makeTemplateTrack(id, name, accentColor, extra = {}) {
  return {
    id,
    name,
    accentColor,
    mirrored: !extra.audioOnly,
    fitMode: 'cover',
    zoom: 1,
    durationSec: 0,
    trimStartSec: 0,
    source: 'empty',
    recordedAtMs: null,
    audioOnly: Boolean(extra.audioOnly),
    isInstrumentTrack: Boolean(extra.isInstrumentTrack),
    inputRoute: extra.inputRoute ?? null,
    midiClip: extra.midiClip ?? undefined,
    mix: defaultMix(extra.mix || {}),
  };
}

export const BUILTIN_SESSION_TEMPLATES = [
  {
    id: 'builtin-banda-umc1820',
    name: 'Banda Completa · 8 Entradas (UMC1820)',
    category: 'band',
    builtin: true,
    description:
      '8 entradas físicas mono UMC1820 (Voz Principal, Segunda Voz, Guitarra, Bajo, Saxofón, Trompeta, Percusión, Teclado) + subgrupos y envíos Aux.',
    bpm: 120,
    timeSignature: '4/4',
    aspectRatio: '16:9',
    gridTemplate: 4,
    config: {
      sampleRate: 48000,
      durationMode: 'reference',
      fixedDurationSec: 240,
      metronome: {
        enabled: true,
        bpm: 120,
        timeSignature: '4/4',
        volume: 75,
        countInBars: 1,
        countInMode: '1_bar',
        countInSound: true,
        followReferenceTempo: true,
      },
      master: {
        volume: 80,
        reverbRoom: 'hall',
        compressorEnabled: true,
        buses: [
          {
            id: 'bus-vocals',
            name: 'Bus Voces',
            kind: 'group',
            color: '#67C9BE',
            volume: 80,
            pan: 0,
            muted: false,
            solo: false,
            targetBusId: 'master',
          },
          {
            id: 'bus-rhythm',
            name: 'Bus Base Rítmica',
            kind: 'group',
            color: '#A8C779',
            volume: 80,
            pan: 0,
            muted: false,
            solo: false,
            targetBusId: 'master',
          },
          {
            id: 'bus-brass',
            name: 'Bus Vientos',
            kind: 'group',
            color: '#E5BD75',
            volume: 80,
            pan: 0,
            muted: false,
            solo: false,
            targetBusId: 'master',
          },
          {
            id: 'aux-reverb-hall',
            name: 'Aux Reverb Sala',
            kind: 'aux_return',
            color: '#82A9ED',
            volume: 70,
            pan: 0,
            muted: false,
            solo: false,
            targetBusId: 'master',
            returnEffect: 'reverb',
          },
        ],
      },
      tracks: [
        makeTemplateTrack(0, 'Voz Principal', '#67C9BE', {
          inputRoute: { deviceId: 'umc1820', leftChannel: 0, rightChannel: 0, mono: true },
          mix: { busId: 'bus-vocals', gateEnabled: true, compEnabled: true, reverbSend: 20 },
        }),
        makeTemplateTrack(1, 'Segunda Voz', '#7DBDB0', {
          inputRoute: { deviceId: 'umc1820', leftChannel: 1, rightChannel: 1, mono: true },
          mix: { busId: 'bus-vocals', pan: -0.15, gateEnabled: true, compEnabled: true, reverbSend: 22 },
        }),
        makeTemplateTrack(2, 'Guitarra', '#E99B80', {
          inputRoute: { deviceId: 'umc1820', leftChannel: 2, rightChannel: 2, mono: true },
          mix: { busId: 'bus-rhythm', pan: -0.35, reverbSend: 14 },
        }),
        makeTemplateTrack(3, 'Bajo', '#A8C779', {
          inputRoute: { deviceId: 'umc1820', leftChannel: 3, rightChannel: 3, mono: true },
          mix: { busId: 'bus-rhythm', pan: 0, compEnabled: true, reverbSend: 0 },
        }),
        makeTemplateTrack(8, 'Saxofón', '#E5BD75', {
          audioOnly: true,
          inputRoute: { deviceId: 'umc1820', leftChannel: 4, rightChannel: 4, mono: true },
          mix: { busId: 'bus-brass', pan: 0.25, compEnabled: true, reverbSend: 18 },
        }),
        makeTemplateTrack(9, 'Trompeta', '#F59E0B', {
          audioOnly: true,
          inputRoute: { deviceId: 'umc1820', leftChannel: 5, rightChannel: 5, mono: true },
          mix: { busId: 'bus-brass', pan: -0.25, compEnabled: true, reverbSend: 18 },
        }),
        makeTemplateTrack(10, 'Percusión', '#82A9ED', {
          audioOnly: true,
          inputRoute: { deviceId: 'umc1820', leftChannel: 6, rightChannel: 6, mono: true },
          mix: { busId: 'bus-rhythm', pan: 0.15, reverbSend: 10 },
        }),
        makeTemplateTrack(11, 'Teclado', '#C8A4E7', {
          audioOnly: true,
          inputRoute: { deviceId: 'umc1820', leftChannel: 7, rightChannel: 7, mono: true },
          mix: { busId: 'bus-rhythm', pan: 0.35, reverbSend: 16 },
        }),
      ],
    },
  },
  {
    id: 'builtin-cuarteto-multicamara',
    name: 'Cuarteto Multicámara (4 cámaras)',
    category: 'multicam',
    builtin: true,
    description: 'Cuadrícula equilibrada 2×2 en 16:9 para 4 músicos en cámara con mezcla dedicada.',
    bpm: 116,
    timeSignature: '4/4',
    aspectRatio: '16:9',
    gridTemplate: 4,
    config: {
      sampleRate: 48000,
      durationMode: 'reference',
      fixedDurationSec: 210,
      tracks: [
        makeTemplateTrack(0, 'Voz / Guitarra', '#67C9BE', { mix: { compEnabled: true } }),
        makeTemplateTrack(1, 'Guitarra Líder', '#E99B80', { mix: { pan: -0.3 } }),
        makeTemplateTrack(2, 'Bajo', '#A8C779', { mix: { compEnabled: true, reverbSend: 0 } }),
        makeTemplateTrack(3, 'Batería', '#82A9ED', { mix: { stereoInput: true, reverbSend: 10 } }),
      ],
    },
  },
  {
    id: 'builtin-duo-acustico-2cam',
    name: 'Dúo Acústico / Entrevista (2 cámaras)',
    category: 'acoustic',
    builtin: true,
    description: '2 cámaras lado a lado con filtro paso-alto, puerta suave y compresión vocal lista.',
    bpm: 98,
    timeSignature: '4/4',
    aspectRatio: '16:9',
    gridTemplate: 2,
    config: {
      sampleRate: 48000,
      durationMode: 'reference',
      fixedDurationSec: 300,
      tracks: [
        makeTemplateTrack(0, 'Cámara A · Voz / Acústica', '#67C9BE', {
          mix: { pan: -0.15, gateEnabled: true, compEnabled: true, reverbSend: 12 },
        }),
        makeTemplateTrack(1, 'Cámara B · Invitado / Segunda Guitarra', '#E99B80', {
          mix: { pan: 0.15, gateEnabled: true, compEnabled: true, reverbSend: 12 },
        }),
      ],
    },
  },
  {
    id: 'builtin-vocal-stems-ia',
    name: 'Producción Vocal + Stems IA',
    category: 'stems',
    builtin: true,
    description: '1 cámara principal para voz solista acompañada por 6 canales independientes de Stems IA.',
    bpm: 110,
    timeSignature: '4/4',
    aspectRatio: '16:9',
    gridTemplate: 1,
    config: {
      sampleRate: 48000,
      durationMode: 'reference',
      fixedDurationSec: 240,
      tracks: [
        makeTemplateTrack(0, 'Voz Solista (Cámara)', '#67C9BE', {
          mix: { gateEnabled: true, compEnabled: true, reverbSend: 24 },
        }),
        makeTemplateTrack(8, 'Stem Batería (Guía Rítmica)', '#82A9ED', { audioOnly: true, mix: { stereoInput: true } }),
        makeTemplateTrack(9, 'Stem Bajo', '#A8C779', { audioOnly: true, mix: { reverbSend: 0 } }),
        makeTemplateTrack(10, 'Stem Guitarra', '#E99B80', { audioOnly: true, mix: { pan: -0.3 } }),
        makeTemplateTrack(11, 'Stem Piano / Teclado', '#C8A4E7', { audioOnly: true, mix: { pan: 0.3 } }),
        makeTemplateTrack(12, 'Stem Coros / Referencia', '#C2CBD4', { audioOnly: true, mix: { muted: true } }),
        makeTemplateTrack(13, 'Stem Otros', '#7DBDB0', { audioOnly: true }),
      ],
    },
  },
  {
    id: 'builtin-midi-vsti',
    name: 'Estudio MIDI + Instrumentos VSTi',
    category: 'midi',
    builtin: true,
    description: 'Canales MIDI/VSTi preconfigurados (Piano, Bajo Synth, Metales GM y Batería Canal 10) listos para Piano Roll.',
    bpm: 124,
    timeSignature: '4/4',
    aspectRatio: '16:9',
    gridTemplate: 2,
    config: {
      sampleRate: 48000,
      durationMode: 'fixed',
      fixedDurationSec: 180,
      tracks: [
        makeTemplateTrack(0, 'Cámara Performance', '#67C9BE', {}),
        makeTemplateTrack(8, 'Piano Acústico MIDI', '#C8A4E7', {
          audioOnly: true,
          isInstrumentTrack: true,
          midiClip: { name: 'Piano Acústico', ppq: 480, notes: [], controls: [], soundfontProgram: 0, isPercussion: false },
        }),
        makeTemplateTrack(9, 'Bajo Eléctrico MIDI', '#A8C779', {
          audioOnly: true,
          isInstrumentTrack: true,
          midiClip: { name: 'Bajo Eléctrico', ppq: 480, notes: [], controls: [], soundfontProgram: 33, isPercussion: false },
        }),
        makeTemplateTrack(10, 'Sección Metales MIDI', '#E5BD75', {
          audioOnly: true,
          isInstrumentTrack: true,
          midiClip: { name: 'Metales GM', ppq: 480, notes: [], controls: [], soundfontProgram: 61, isPercussion: false },
        }),
        makeTemplateTrack(11, 'Batería Estudio (Canal 10)', '#82A9ED', {
          audioOnly: true,
          isInstrumentTrack: true,
          midiClip: { name: 'Batería GM', ppq: 480, notes: [], controls: [], soundfontProgram: 0, isPercussion: true },
        }),
      ],
    },
  },
  {
    id: 'builtin-vertical-reels-9x16',
    name: 'Formato Vertical Reels/Shorts 9:16',
    category: 'vertical',
    builtin: true,
    description: 'Lienzo vertical 9:16 optimizado para Reels, Shorts y TikTok con 3 cuadros apilados y audio de estudio.',
    bpm: 128,
    timeSignature: '4/4',
    aspectRatio: '9:16',
    gridTemplate: 3,
    config: {
      sampleRate: 48000,
      durationMode: 'fixed',
      fixedDurationSec: 60,
      exportVisual: {
        gapPx: 6,
        borderRadiusPx: 10,
        borderColor: '#090A0C',
        frameStyle: 'clean',
        watermarkTitle: '',
        layout: 'strip',
        hideEmpty: true,
        outputAspect: '9:16',
        showTrackNames: false,
        showLogo: true,
        titlePosition: 'bottom',
        fit: 'cover',
      },
      tracks: [
        makeTemplateTrack(0, 'Voz Principal 9:16', '#67C9BE', { mix: { compEnabled: true, reverbSend: 18 } }),
        makeTemplateTrack(1, 'Instrumento A 9:16', '#E99B80', { mix: { pan: -0.2 } }),
        makeTemplateTrack(2, 'Instrumento B 9:16', '#A8C779', { mix: { pan: 0.2 } }),
      ],
    },
  },
];

export function encodeFloat32Interleaved(channels) {
  const chCount = channels.length;
  const frames = channels[0]?.length || 0;
  const out = Buffer.allocUnsafe(frames * chCount * 4);
  let offset = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < chCount; c++) {
      out.writeFloatLE(channels[c][i] || 0, offset);
      offset += 4;
    }
  }
  return out;
}

export function decodeFloat32Interleaved(buf, chCount) {
  const bytesPerFrame = chCount * 4;
  const frames = Math.floor(buf.length / bytesPerFrame);
  const channels = Array.from({ length: chCount }, () => new Float32Array(frames));
  let offset = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < chCount; c++) {
      channels[c][i] = buf.readFloatLE(offset);
      offset += 4;
    }
  }
  return channels;
}

export function encodePcm24Interleaved(channels) {
  const chCount = channels.length;
  const frames = channels[0]?.length || 0;
  const out = Buffer.allocUnsafe(frames * chCount * 3);
  let offset = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < chCount; c++) {
      const clamped = Math.max(-1, Math.min(1, channels[c][i] || 0));
      let intVal = Math.round(clamped * (clamped < 0 ? 8388608 : 8388607));
      if (intVal < 0) intVal += 0x1000000;
      out[offset] = intVal & 0xff;
      out[offset + 1] = (intVal >>> 8) & 0xff;
      out[offset + 2] = (intVal >>> 16) & 0xff;
      offset += 3;
    }
  }
  return out;
}

export function decodePcm24Interleaved(buf, chCount) {
  const bytesPerFrame = chCount * 3;
  const frames = Math.floor(buf.length / bytesPerFrame);
  const channels = Array.from({ length: chCount }, () => new Float32Array(frames));
  let offset = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < chCount; c++) {
      let intVal = buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16);
      if (intVal & 0x800000) intVal -= 0x1000000;
      channels[c][i] = intVal < 0 ? intVal / 8388608 : intVal / 8388607;
      offset += 3;
    }
  }
  return channels;
}

function computeChunkPeaksFromBuffer(buf, chCount, format, bucketCount = DEFAULT_PEAKS_PER_CHUNK) {
  const channels = format === 'pcm24le'
    ? decodePcm24Interleaved(buf, chCount)
    : decodeFloat32Interleaved(buf, chCount);
  const frames = channels[0]?.length || 0;
  const buckets = Math.max(1, Math.min(bucketCount, Math.max(1, frames)));
  const minArr = new Array(buckets).fill(0);
  const maxArr = new Array(buckets).fill(0);
  const rmsArr = new Array(buckets).fill(0);
  if (frames === 0) {
    return { frames: 0, min: minArr, max: maxArr, rms: rmsArr };
  }
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor((b * frames) / buckets);
    const end = Math.max(start + 1, Math.floor(((b + 1) * frames) / buckets));
    let lo = 1;
    let hi = -1;
    let sumSq = 0;
    let count = 0;
    for (let i = start; i < end && i < frames; i++) {
      let mono = 0;
      for (let c = 0; c < chCount; c++) mono += channels[c][i];
      mono /= chCount;
      if (mono < lo) lo = mono;
      if (mono > hi) hi = mono;
      sumSq += mono * mono;
      count++;
    }
    minArr[b] = Number(lo.toFixed(5));
    maxArr[b] = Number(hi.toFixed(5));
    rmsArr[b] = Number(Math.sqrt(sumSq / Math.max(1, count)).toFixed(5));
  }
  return { frames, min: minArr, max: maxArr, rms: rmsArr };
}

export class StorageEngine {
  constructor(options = {}) {
    this.libraryDir = assertSafeLibraryPath(options.libraryDir || defaultLibraryDir());
    this.mediaDir = path.join(this.libraryDir, 'Media');
    this.streamsDir = path.join(this.libraryDir, 'Streams');
    this.backupsDir = path.join(this.libraryDir, 'Backups');
    this.dbPath = path.join(this.libraryDir, 'library.sqlite');

    fs.mkdirSync(this.libraryDir, { recursive: true });
    fs.mkdirSync(this.mediaDir, { recursive: true });
    fs.mkdirSync(this.streamsDir, { recursive: true });
    fs.mkdirSync(this.backupsDir, { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    this._configurePragmas();
    this._migrateSchema();
    this._recoverInterruptedJournals();
    this._seedBuiltinTemplates();
    this._streamPeakCache = new Map();
  }

  _configurePragmas() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
  }

  getPragmas() {
    const journalMode = this.db.prepare('PRAGMA journal_mode').get()?.journal_mode;
    const synchronous = this.db.prepare('PRAGMA synchronous').get()?.synchronous;
    const foreignKeys = this.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys;
    return { journalMode, synchronous, foreignKeys };
  }

  _migrateSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        folder TEXT NOT NULL DEFAULT '',
        favorite INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        bpm REAL NOT NULL DEFAULT 120,
        time_signature TEXT NOT NULL DEFAULT '4/4',
        duration_sec REAL NOT NULL DEFAULT 0,
        track_count INTEGER NOT NULL DEFAULT 0,
        recorded_count INTEGER NOT NULL DEFAULT 0,
        sample_rate INTEGER NOT NULL DEFAULT 48000,
        template INTEGER NOT NULL DEFAULT 4,
        aspect_ratio TEXT NOT NULL DEFAULT '16:9',
        schema_version INTEGER NOT NULL DEFAULT 2,
        notes TEXT NOT NULL DEFAULT '',
        thumbnail_png TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_opened_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_projects_updated ON projects(archived, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_projects_folder ON projects(folder);
      CREATE INDEX IF NOT EXISTS idx_projects_favorite ON projects(favorite, updated_at DESC);

      CREATE TABLE IF NOT EXISTS project_tags (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        PRIMARY KEY (project_id, tag)
      );
      CREATE INDEX IF NOT EXISTS idx_project_tags_tag ON project_tags(tag);

      CREATE TABLE IF NOT EXISTS media_assets (
        id TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        original_name TEXT NOT NULL DEFAULT '',
        mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        byte_size INTEGER NOT NULL,
        duration_sec REAL,
        sample_rate INTEGER,
        channels INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_media_assets_sha256 ON media_assets(sha256);

      CREATE TABLE IF NOT EXISTS project_media_links (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
        track_id INTEGER NOT NULL DEFAULT -1,
        role TEXT NOT NULL DEFAULT 'track_media',
        PRIMARY KEY (project_id, asset_id, role, track_id)
      );

      CREATE TABLE IF NOT EXISTS project_versions (
        version_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        version_number INTEGER NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL,
        media_manifest_json TEXT NOT NULL DEFAULT '[]',
        payload_sha256 TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (project_id, version_number)
      );

      CREATE TABLE IF NOT EXISTS journal_entries (
        entry_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        status TEXT NOT NULL,
        snapshot_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_journal_status ON journal_entries(status, created_at DESC);

      CREATE TABLE IF NOT EXISTS templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        builtin INTEGER NOT NULL DEFAULT 0,
        description TEXT NOT NULL DEFAULT '',
        bpm REAL NOT NULL DEFAULT 120,
        time_signature TEXT NOT NULL DEFAULT '4/4',
        aspect_ratio TEXT NOT NULL DEFAULT '16:9',
        grid_template INTEGER NOT NULL DEFAULT 4,
        config_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pcm_streams (
        stream_id TEXT PRIMARY KEY,
        project_id TEXT,
        track_id INTEGER,
        sample_rate INTEGER NOT NULL,
        channels INTEGER NOT NULL,
        format TEXT NOT NULL DEFAULT 'f32le',
        block_frames INTEGER NOT NULL,
        total_frames INTEGER NOT NULL DEFAULT 0,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        duration_sec REAL NOT NULL DEFAULT 0,
        byte_size INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    this.db
      .prepare(
        `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(String(STORAGE_SCHEMA_VERSION));
  }

  _recoverInterruptedJournals() {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE journal_entries
         SET status = 'interrupted_pending_recovery', updated_at = ?
         WHERE status = 'pending'`
      )
      .run(now);
  }

  _seedBuiltinTemplates() {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO templates (
        id, name, category, builtin, description, bpm, time_signature,
        aspect_ratio, grid_template, config_json, created_at, updated_at
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        category = excluded.category,
        description = excluded.description,
        bpm = excluded.bpm,
        time_signature = excluded.time_signature,
        aspect_ratio = excluded.aspect_ratio,
        grid_template = excluded.grid_template,
        config_json = excluded.config_json,
        updated_at = excluded.updated_at
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const tpl of BUILTIN_SESSION_TEMPLATES) {
        stmt.run(
          tpl.id,
          tpl.name,
          tpl.category,
          tpl.description,
          tpl.bpm,
          tpl.timeSignature,
          tpl.aspectRatio,
          tpl.gridTemplate,
          JSON.stringify(tpl.config),
          now,
          now
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  _beginJournal(projectId, operation, snapshotObj) {
    const entryId = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO journal_entries (entry_id, project_id, operation, status, snapshot_json, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', ?, ?, ?)`
      )
      .run(entryId, projectId, operation, snapshotObj ? JSON.stringify(snapshotObj) : null, now, now);
    return entryId;
  }

  _finishJournal(entryId, status) {
    this.db
      .prepare(`UPDATE journal_entries SET status = ?, updated_at = ? WHERE entry_id = ?`)
      .run(status, Date.now(), entryId);
  }

  listJournalEntries(statusFilter = null) {
    const rows = statusFilter
      ? this.db
          .prepare(`SELECT * FROM journal_entries WHERE status = ? ORDER BY created_at DESC`)
          .all(statusFilter)
      : this.db.prepare(`SELECT * FROM journal_entries ORDER BY created_at DESC LIMIT 200`).all();
    return rows.map((r) => ({
      entryId: r.entry_id,
      projectId: r.project_id,
      operation: r.operation,
      status: r.status,
      hasSnapshot: Boolean(r.snapshot_json),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  recoverFromJournal(entryId) {
    const row = this.db.prepare(`SELECT * FROM journal_entries WHERE entry_id = ?`).get(entryId);
    if (!row || !row.snapshot_json) {
      throw new Error('Entrada de diario de recuperación no encontrada o sin instantánea.');
    }
    const snapshot = JSON.parse(row.snapshot_json);
    const saved = this.saveProject(snapshot, { versionLabel: 'Recuperación desde diario tras fallo' });
    this._finishJournal(entryId, 'recovered');
    return saved;
  }

  // -------------------- SESSION TEMPLATES --------------------

  listTemplates(category = null) {
    const rows = category
      ? this.db
          .prepare(`SELECT * FROM templates WHERE category = ? ORDER BY builtin DESC, name ASC`)
          .all(category)
      : this.db.prepare(`SELECT * FROM templates ORDER BY builtin DESC, created_at ASC`).all();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      category: r.category,
      builtin: Boolean(r.builtin),
      description: r.description,
      bpm: r.bpm,
      timeSignature: r.time_signature,
      aspectRatio: r.aspect_ratio,
      gridTemplate: r.grid_template,
      config: JSON.parse(r.config_json),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  saveCustomTemplate(input) {
    if (!input || typeof input.name !== 'string' || !input.name.trim()) {
      throw new Error('La plantilla necesita un nombre válido.');
    }
    const id = input.id && !String(input.id).startsWith('builtin-')
      ? String(input.id)
      : `tpl-${randomUUID()}`;
    const existing = this.db.prepare(`SELECT builtin FROM templates WHERE id = ?`).get(id);
    if (existing?.builtin) {
      throw new Error('No se puede sobrescribir una plantilla integrada del estudio.');
    }
    const now = Date.now();
    const bpm = Number(input.bpm) || 120;
    const timeSignature = input.timeSignature || '4/4';
    const aspectRatio = input.aspectRatio === '9:16' ? '9:16' : '16:9';
    const gridTemplate = Number(input.gridTemplate) || 4;
    this.db
      .prepare(
        `INSERT INTO templates (
           id, name, category, builtin, description, bpm, time_signature,
           aspect_ratio, grid_template, config_json, created_at, updated_at
         ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           category = excluded.category,
           description = excluded.description,
           bpm = excluded.bpm,
           time_signature = excluded.time_signature,
           aspect_ratio = excluded.aspect_ratio,
           grid_template = excluded.grid_template,
           config_json = excluded.config_json,
           updated_at = excluded.updated_at`
      )
      .run(
        id,
        input.name.trim(),
        input.category || 'custom',
        input.description || '',
        bpm,
        timeSignature,
        aspectRatio,
        gridTemplate,
        JSON.stringify(input.config || {}),
        now,
        now
      );
    return this.listTemplates().find((t) => t.id === id);
  }

  deleteTemplate(templateId) {
    const row = this.db.prepare(`SELECT builtin FROM templates WHERE id = ?`).get(templateId);
    if (!row) return false;
    if (row.builtin) {
      throw new Error('Las plantillas integradas de JMC Studio ATLAS están protegidas.');
    }
    this.db.prepare(`DELETE FROM templates WHERE id = ?`).run(templateId);
    return true;
  }

  instantiateTemplate(templateId, overrides = {}) {
    const tpl = this.listTemplates().find((t) => t.id === templateId);
    if (!tpl) throw new Error(`Plantilla no encontrada: ${templateId}`);
    const projectId = overrides.id || randomUUID();
    const projectName = (overrides.name || tpl.name).trim();
    const payload = {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      id: projectId,
      name: projectName,
      template: tpl.gridTemplate,
      aspectRatio: tpl.aspectRatio,
      durationMode: tpl.config.durationMode || 'reference',
      fixedDurationSec: tpl.config.fixedDurationSec || 240,
      sampleRate: tpl.config.sampleRate || 48000,
      metronome: tpl.config.metronome || {
        enabled: true,
        bpm: tpl.bpm,
        timeSignature: tpl.timeSignature,
        volume: 75,
        countInBars: 1,
        countInMode: '1_bar',
        countInSound: true,
        followReferenceTempo: true,
      },
      master: tpl.config.master || {
        volume: 80,
        reverbRoom: 'hall',
        compressorEnabled: true,
      },
      exportVisual: tpl.config.exportVisual || {
        gapPx: 8,
        borderRadiusPx: 8,
        borderColor: '#090A0C',
        frameStyle: 'clean',
        watermarkTitle: '',
        layout: 'balanced',
        hideEmpty: true,
        outputAspect: 'session',
      },
      tracks: structuredClone(tpl.config.tracks || []),
    };
    return this.saveProject(
      {
        id: projectId,
        name: projectName,
        folder: overrides.folder || '',
        tags: overrides.tags || [tpl.category],
        bpm: tpl.bpm,
        timeSignature: tpl.timeSignature,
        sampleRate: payload.sampleRate,
        template: tpl.gridTemplate,
        aspectRatio: tpl.aspectRatio,
        notes: overrides.notes || `Creado desde plantilla: ${tpl.name}`,
        payload,
      },
      { versionLabel: `Plantilla inicial: ${tpl.name}` }
    );
  }

  // -------------------- CONTENT-ADDRESSED MEDIA STORE --------------------

  ingestMediaAsset({
    buffer,
    filePath,
    originalName = '',
    mimeType = 'application/octet-stream',
    durationSec = null,
    sampleRate = null,
    channels = null,
    assetId = null,
  }) {
    let rawBuffer;
    if (Buffer.isBuffer(buffer) || buffer instanceof Uint8Array) {
      rawBuffer = Buffer.from(buffer);
    } else if (typeof filePath === 'string' && filePath) {
      rawBuffer = fs.readFileSync(filePath);
    } else {
      throw new Error('Se requiere un buffer o ruta de archivo para registrar el medio.');
    }

    const digest = sha256Hex(rawBuffer);
    const ext = safeExtension(originalName || filePath || '', mimeType);
    const relPath = path.posix.join(digest.slice(0, 2), `${digest}${ext}`);
    const absPath = path.join(this.mediaDir, ...relPath.split('/'));

    let alreadyValidOnDisk = false;
    if (fs.existsSync(absPath)) {
      try {
        const st = fs.statSync(absPath);
        if (st.size === rawBuffer.length && sha256FileSync(absPath) === digest) {
          alreadyValidOnDisk = true;
        }
      } catch {
        alreadyValidOnDisk = false;
      }
    }

    if (!alreadyValidOnDisk) {
      atomicWriteFileSync(absPath, rawBuffer);
    }

    // Reuse existing asset row if no explicit assetId was requested and same sha256 exists
    if (!assetId) {
      const existingByHash = this.db
        .prepare(`SELECT * FROM media_assets WHERE sha256 = ? AND rel_path = ? LIMIT 1`)
        .get(digest, relPath);
      if (existingByHash) {
        return {
          assetId: existingByHash.id,
          sha256: existingByHash.sha256,
          relPath: existingByHash.rel_path,
          byteSize: existingByHash.byte_size,
          mimeType: existingByHash.mime_type,
          originalName: existingByHash.original_name || originalName,
          deduplicated: true,
        };
      }
    }

    const id = assetId || `asset-${randomUUID()}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO media_assets (
           id, sha256, rel_path, original_name, mime_type, byte_size,
           duration_sec, sample_rate, channels, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           sha256 = excluded.sha256,
           rel_path = excluded.rel_path,
           original_name = excluded.original_name,
           mime_type = excluded.mime_type,
           byte_size = excluded.byte_size,
           duration_sec = excluded.duration_sec,
           sample_rate = excluded.sample_rate,
           channels = excluded.channels`
      )
      .run(
        id,
        digest,
        relPath,
        originalName,
        mimeType,
        rawBuffer.length,
        durationSec,
        sampleRate,
        channels,
        now
      );

    return {
      assetId: id,
      sha256: digest,
      relPath,
      byteSize: rawBuffer.length,
      mimeType,
      originalName,
      deduplicated: alreadyValidOnDisk,
    };
  }

  readMediaAssetBuffer(assetId) {
    const row = this.db.prepare(`SELECT * FROM media_assets WHERE id = ?`).get(assetId);
    if (!row) throw new Error(`Medio no registrado: ${assetId}`);
    const absPath = path.join(this.mediaDir, ...row.rel_path.split('/'));
    if (!fs.existsSync(absPath)) {
      throw new Error(`Archivo multimedia faltante en disco: ${row.rel_path}`);
    }
    return fs.readFileSync(absPath);
  }

  // -------------------- PROJECTS LIBRARY & VERSIONS --------------------

  saveProject(input, options = {}) {
    if (!input || typeof input !== 'object') {
      throw new Error('Datos de proyecto inválidos.');
    }
    const now = Date.now();
    const id = String(input.id || input.payload?.id || randomUUID());
    const existing = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id);

    const payload = structuredClone(input.payload || input);
    payload.id = id;
    payload.schemaVersion = STORAGE_SCHEMA_VERSION;

    // Ingest any inline media buffers passed via options.mediaFiles
    const linkedAssets = Array.isArray(input.mediaLinks) ? [...input.mediaLinks] : [];
    if (Array.isArray(options.mediaFiles)) {
      for (const mf of options.mediaFiles) {
        const ingested = this.ingestMediaAsset(mf);
        linkedAssets.push({
          assetId: ingested.assetId,
          trackId: Number.isInteger(mf.trackId) ? mf.trackId : -1,
          role: mf.role || 'track_media',
        });
        if (Number.isInteger(mf.trackId) && Array.isArray(payload.tracks)) {
          const targetTrack = payload.tracks.find((t) => t.id === mf.trackId);
          if (targetTrack) {
            targetTrack.mediaAssetId = ingested.assetId;
            targetTrack.mediaSha256 = ingested.sha256;
          }
        }
      }
    }

    // Also auto-discover track.mediaAssetId references inside payload.tracks
    if (Array.isArray(payload.tracks)) {
      for (const tr of payload.tracks) {
        if (tr && typeof tr.mediaAssetId === 'string' && tr.mediaAssetId) {
          if (!linkedAssets.some((l) => l.assetId === tr.mediaAssetId && l.trackId === (tr.id ?? -1))) {
            linkedAssets.push({
              assetId: tr.mediaAssetId,
              trackId: Number.isInteger(tr.id) ? tr.id : -1,
              role: 'track_media',
            });
          }
        }
      }
    }

    const name = String(input.name || payload.name || existing?.name || 'Sesión sin título').trim();
    payload.name = name;

    const folder = input.folder !== undefined ? String(input.folder).trim() : (existing?.folder ?? '');
    const favorite = input.favorite !== undefined ? (input.favorite ? 1 : 0) : (existing?.favorite ?? 0);
    const archived = input.archived !== undefined ? (input.archived ? 1 : 0) : (existing?.archived ?? 0);
    const tags = Array.isArray(input.tags)
      ? [...new Set(input.tags.map((t) => String(t).trim()).filter(Boolean))]
      : existing
        ? JSON.parse(existing.tags_json || '[]')
        : [];

    const tracks = Array.isArray(payload.tracks) ? payload.tracks : [];
    const bpm = Number(input.bpm ?? payload.metronome?.bpm ?? existing?.bpm ?? 120);
    const timeSignature = String(
      input.timeSignature ?? payload.metronome?.timeSignature ?? existing?.time_signature ?? '4/4'
    );
    const durationSec = Number(
      input.durationSec ??
        Math.max(
          0,
          Number(payload.fixedDurationSec) || 0,
          ...tracks.map((t) => Number(t?.durationSec) || 0)
        )
    );
    const trackCount = Number(input.trackCount ?? tracks.length);
    const recordedCount = Number(
      input.recordedCount ??
        tracks.filter(
          (t) =>
            t &&
            (t.source === 'recorded' ||
              t.source === 'uploaded' ||
              Boolean(t.mediaAssetId || t.pagedPcmSessionId || t.midiClip?.notes?.length))
        ).length
    );
    const sampleRate = Number(input.sampleRate ?? payload.sampleRate ?? existing?.sample_rate ?? 48000);
    const template = Number(input.template ?? payload.template ?? existing?.template ?? 4);
    const aspectRatio = (input.aspectRatio ?? payload.aspectRatio ?? existing?.aspect_ratio) === '9:16' ? '9:16' : '16:9';
    const notes = input.notes !== undefined ? String(input.notes) : (existing?.notes ?? '');
    const thumbnailPng = input.thumbnailPng !== undefined
      ? input.thumbnailPng
      : (existing?.thumbnail_png ?? null);

    const payloadJson = JSON.stringify(payload);
    const payloadSha = sha256Hex(Buffer.from(payloadJson, 'utf8'));

    const journalId = this._beginJournal(id, 'save_project', {
      id,
      name,
      folder,
      favorite: Boolean(favorite),
      archived: Boolean(archived),
      tags,
      bpm,
      timeSignature,
      durationSec,
      trackCount,
      recordedCount,
      sampleRate,
      template,
      aspectRatio,
      notes,
      thumbnailPng,
      payload,
      mediaLinks: linkedAssets,
    });

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const createdAt = existing?.created_at ?? now;
      const lastOpenedAt = existing?.last_opened_at ?? now;

      this.db
        .prepare(
          `INSERT INTO projects (
             id, name, folder, favorite, archived, bpm, time_signature,
             duration_sec, track_count, recorded_count, sample_rate, template,
             aspect_ratio, schema_version, notes, thumbnail_png, tags_json,
             payload_json, created_at, updated_at, last_opened_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             folder = excluded.folder,
             favorite = excluded.favorite,
             archived = excluded.archived,
             bpm = excluded.bpm,
             time_signature = excluded.time_signature,
             duration_sec = excluded.duration_sec,
             track_count = excluded.track_count,
             recorded_count = excluded.recorded_count,
             sample_rate = excluded.sample_rate,
             template = excluded.template,
             aspect_ratio = excluded.aspect_ratio,
             schema_version = excluded.schema_version,
             notes = excluded.notes,
             thumbnail_png = excluded.thumbnail_png,
             tags_json = excluded.tags_json,
             payload_json = excluded.payload_json,
             updated_at = excluded.updated_at`
        )
        .run(
          id,
          name,
          folder,
          favorite,
          archived,
          bpm,
          timeSignature,
          durationSec,
          trackCount,
          recordedCount,
          sampleRate,
          template,
          aspectRatio,
          STORAGE_SCHEMA_VERSION,
          notes,
          thumbnailPng,
          JSON.stringify(tags),
          payloadJson,
          createdAt,
          now,
          lastOpenedAt
        );

      this.db.prepare(`DELETE FROM project_tags WHERE project_id = ?`).run(id);
      const insertTag = this.db.prepare(`INSERT INTO project_tags (project_id, tag) VALUES (?, ?)`);
      for (const tag of tags) {
        insertTag.run(id, tag);
      }

      if (options.replaceMediaLinks !== false && (linkedAssets.length > 0 || !existing)) {
        this.db.prepare(`DELETE FROM project_media_links WHERE project_id = ?`).run(id);
        const insertLink = this.db.prepare(
          `INSERT OR IGNORE INTO project_media_links (project_id, asset_id, track_id, role)
           VALUES (?, ?, ?, ?)`
        );
        for (const link of linkedAssets) {
          insertLink.run(id, link.assetId, link.trackId ?? -1, link.role || 'track_media');
        }
      }

      const currentLinks = this.db
        .prepare(`SELECT asset_id, track_id, role FROM project_media_links WHERE project_id = ?`)
        .all(id);

      const maxVerRow = this.db
        .prepare(`SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM project_versions WHERE project_id = ?`)
        .get(id);
      const nextVersion = Number(maxVerRow?.max_ver || 0) + 1;
      const versionId = `ver-${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO project_versions (
             version_id, project_id, version_number, label, payload_json,
             media_manifest_json, payload_sha256, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          versionId,
          id,
          nextVersion,
          options.versionLabel || (nextVersion === 1 ? 'Versión inicial' : `Guardado #${nextVersion}`),
          payloadJson,
          JSON.stringify(currentLinks),
          payloadSha,
          now
        );

      this.db.exec('COMMIT');
      this._finishJournal(journalId, 'committed');
      return this.getProject(id, { touchOpened: false });
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      this._finishJournal(journalId, 'rolled_back');
      throw err;
    }
  }

  _rowToSummary(r) {
    return {
      id: r.id,
      name: r.name,
      folder: r.folder,
      favorite: Boolean(r.favorite),
      archived: Boolean(r.archived),
      bpm: r.bpm,
      timeSignature: r.time_signature,
      durationSec: r.duration_sec,
      trackCount: r.track_count,
      recordedCount: r.recorded_count,
      sampleRate: r.sample_rate,
      template: r.template,
      aspectRatio: r.aspect_ratio,
      schemaVersion: r.schema_version,
      notes: r.notes,
      thumbnailPng: r.thumbnail_png,
      tags: JSON.parse(r.tags_json || '[]'),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      lastOpenedAt: r.last_opened_at,
    };
  }

  getProject(projectId, { touchOpened = true } = {}) {
    const row = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId);
    if (!row) return null;
    if (touchOpened) {
      const now = Date.now();
      this.db.prepare(`UPDATE projects SET last_opened_at = ? WHERE id = ?`).run(now, projectId);
      row.last_opened_at = now;
    }
    const mediaRows = this.db
      .prepare(
        `SELECT l.asset_id, l.track_id, l.role, m.sha256, m.rel_path, m.original_name,
                m.mime_type, m.byte_size, m.duration_sec, m.sample_rate, m.channels
         FROM project_media_links l
         JOIN media_assets m ON m.id = l.asset_id
         WHERE l.project_id = ?
         ORDER BY l.track_id ASC, l.asset_id ASC`
      )
      .all(projectId);

    return {
      ...this._rowToSummary(row),
      payload: JSON.parse(row.payload_json),
      mediaAssets: mediaRows.map((m) => ({
        assetId: m.asset_id,
        trackId: m.track_id,
        role: m.role,
        sha256: m.sha256,
        relPath: m.rel_path,
        originalName: m.original_name,
        mimeType: m.mime_type,
        byteSize: m.byte_size,
        durationSec: m.duration_sec,
        sampleRate: m.sample_rate,
        channels: m.channels,
      })),
    };
  }

  listProjects(filter = {}) {
    const clauses = [];
    const params = [];

    if (!filter.includeArchived) {
      clauses.push('p.archived = 0');
    } else if (filter.archivedOnly) {
      clauses.push('p.archived = 1');
    }
    if (filter.favoriteOnly) {
      clauses.push('p.favorite = 1');
    }
    if (typeof filter.folder === 'string' && filter.folder !== '') {
      clauses.push('p.folder = ?');
      params.push(filter.folder);
    }
    if (typeof filter.tag === 'string' && filter.tag.trim()) {
      clauses.push('EXISTS (SELECT 1 FROM project_tags pt WHERE pt.project_id = p.id AND pt.tag = ?)');
      params.push(filter.tag.trim());
    }
    if (typeof filter.search === 'string' && filter.search.trim()) {
      const q = `%${filter.search.trim().toLowerCase()}%`;
      clauses.push(
        '(LOWER(p.name) LIKE ? OR LOWER(p.notes) LIKE ? OR LOWER(p.folder) LIKE ? OR LOWER(p.tags_json) LIKE ?)'
      );
      params.push(q, q, q, q);
    }

    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const orderMap = {
      updatedAt: 'p.updated_at DESC',
      lastOpenedAt: 'p.last_opened_at DESC',
      name: 'p.name COLLATE NOCASE ASC',
      bpm: 'p.bpm DESC',
      durationSec: 'p.duration_sec DESC',
    };
    const orderSql = orderMap[filter.sortBy] || orderMap.updatedAt;
    const limitSql = Number.isInteger(filter.limit) && filter.limit > 0 ? `LIMIT ${Number(filter.limit)}` : '';

    const rows = this.db
      .prepare(`SELECT p.* FROM projects p ${whereSql} ORDER BY ${orderSql} ${limitSql}`)
      .all(...params);
    return rows.map((r) => this._rowToSummary(r));
  }

  listFolders() {
    const rows = this.db
      .prepare(`SELECT folder, COUNT(*) AS count FROM projects WHERE archived = 0 AND folder != '' GROUP BY folder ORDER BY folder ASC`)
      .all();
    return rows.map((r) => ({ folder: r.folder, count: Number(r.count) }));
  }

  listTags() {
    const rows = this.db
      .prepare(
        `SELECT pt.tag, COUNT(*) AS count
         FROM project_tags pt
         JOIN projects p ON p.id = pt.project_id
         WHERE p.archived = 0
         GROUP BY pt.tag
         ORDER BY count DESC, pt.tag ASC`
      )
      .all();
    return rows.map((r) => ({ tag: r.tag, count: Number(r.count) }));
  }

  updateProjectMetadata(projectId, patch = {}) {
    const current = this.getProject(projectId, { touchOpened: false });
    if (!current) throw new Error(`Proyecto no encontrado: ${projectId}`);

    const now = Date.now();
    const name = patch.name !== undefined ? String(patch.name).trim() || current.name : current.name;
    const folder = patch.folder !== undefined ? String(patch.folder).trim() : current.folder;
    const favorite = patch.favorite !== undefined ? (patch.favorite ? 1 : 0) : (current.favorite ? 1 : 0);
    const archived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : (current.archived ? 1 : 0);
    const notes = patch.notes !== undefined ? String(patch.notes) : current.notes;
    const thumbnailPng = patch.thumbnailPng !== undefined ? patch.thumbnailPng : current.thumbnailPng;
    const tags = Array.isArray(patch.tags)
      ? [...new Set(patch.tags.map((t) => String(t).trim()).filter(Boolean))]
      : current.tags;

    const payload = { ...current.payload, name };

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `UPDATE projects
           SET name = ?, folder = ?, favorite = ?, archived = ?, notes = ?,
               thumbnail_png = ?, tags_json = ?, payload_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          name,
          folder,
          favorite,
          archived,
          notes,
          thumbnailPng,
          JSON.stringify(tags),
          JSON.stringify(payload),
          now,
          projectId
        );
      this.db.prepare(`DELETE FROM project_tags WHERE project_id = ?`).run(projectId);
      const insertTag = this.db.prepare(`INSERT INTO project_tags (project_id, tag) VALUES (?, ?)`);
      for (const tag of tags) insertTag.run(projectId, tag);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getProject(projectId, { touchOpened: false });
  }

  duplicateProject(projectId, newName = null) {
    const source = this.getProject(projectId, { touchOpened: false });
    if (!source) throw new Error(`Proyecto origen no encontrado: ${projectId}`);
    const copyId = randomUUID();
    const copyName = (newName || `${source.name} (Copia)`).trim();
    const clonedPayload = structuredClone(source.payload);
    clonedPayload.id = copyId;
    clonedPayload.name = copyName;

    return this.saveProject(
      {
        id: copyId,
        name: copyName,
        folder: source.folder,
        favorite: false,
        archived: false,
        tags: [...source.tags],
        bpm: source.bpm,
        timeSignature: source.timeSignature,
        durationSec: source.durationSec,
        trackCount: source.trackCount,
        recordedCount: source.recordedCount,
        sampleRate: source.sampleRate,
        template: source.template,
        aspectRatio: source.aspectRatio,
        notes: source.notes,
        thumbnailPng: source.thumbnailPng,
        payload: clonedPayload,
        mediaLinks: source.mediaAssets.map((m) => ({
          assetId: m.assetId,
          trackId: m.trackId,
          role: m.role,
        })),
      },
      { versionLabel: `Duplicado de ${source.name}` }
    );
  }

  listProjectVersions(projectId) {
    const rows = this.db
      .prepare(
        `SELECT version_id, project_id, version_number, label, payload_sha256, created_at
         FROM project_versions
         WHERE project_id = ?
         ORDER BY version_number DESC`
      )
      .all(projectId);
    return rows.map((r) => ({
      versionId: r.version_id,
      projectId: r.project_id,
      versionNumber: r.version_number,
      label: r.label,
      payloadSha256: r.payload_sha256,
      createdAt: r.created_at,
    }));
  }

  restoreProjectVersion(projectId, versionIdOrNumber) {
    const row = typeof versionIdOrNumber === 'number'
      ? this.db
          .prepare(`SELECT * FROM project_versions WHERE project_id = ? AND version_number = ?`)
          .get(projectId, versionIdOrNumber)
      : this.db
          .prepare(`SELECT * FROM project_versions WHERE project_id = ? AND version_id = ?`)
          .get(projectId, String(versionIdOrNumber));
    if (!row) {
      throw new Error(`Versión solicitada no encontrada para el proyecto ${projectId}.`);
    }
    const payload = JSON.parse(row.payload_json);
    const mediaLinks = JSON.parse(row.media_manifest_json || '[]').map((m) => ({
      assetId: m.asset_id || m.assetId,
      trackId: m.track_id ?? m.trackId ?? -1,
      role: m.role || 'track_media',
    }));
    return this.saveProject(
      {
        id: projectId,
        name: payload.name,
        payload,
        mediaLinks,
      },
      {
        replaceMediaLinks: true,
        versionLabel: `Restaurado desde versión #${row.version_number}`,
      }
    );
  }

  deleteProject(projectId, { gcOrphanMedia = false } = {}) {
    const existing = this.db.prepare(`SELECT id FROM projects WHERE id = ?`).get(projectId);
    if (!existing) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`DELETE FROM project_media_links WHERE project_id = ?`).run(projectId);
      this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(projectId);
      if (gcOrphanMedia) {
        const orphans = this.db
          .prepare(
            `SELECT m.* FROM media_assets m
             WHERE NOT EXISTS (SELECT 1 FROM project_media_links l WHERE l.asset_id = m.id)`
          )
          .all();
        for (const orphan of orphans) {
          this.db.prepare(`DELETE FROM media_assets WHERE id = ?`).run(orphan.id);
          const sharedHash = this.db
            .prepare(`SELECT 1 FROM media_assets WHERE rel_path = ? LIMIT 1`)
            .get(orphan.rel_path);
          if (!sharedHash) {
            try {
              fs.rmSync(path.join(this.mediaDir, ...orphan.rel_path.split('/')), { force: true });
            } catch {}
          }
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return true;
  }

  // -------------------- BACKUP-VERIFIED INDEXEDDB MIGRATION --------------------

  migrateIndexedDbProject(idbPayload, mediaEntries = []) {
    if (!idbPayload || !idbPayload.id) {
      throw new Error('Registro IndexedDB inválido para migración.');
    }
    const safeId = String(idbPayload.id).replace(/[^a-zA-Z0-9_-]/g, '_');
    const backupEnvelope = {
      backupFormat: 'jmc-indexeddb-verified-backup-v1',
      backedUpAt: Date.now(),
      originalRecord: idbPayload,
      mediaEntries: mediaEntries.map((m) => ({
        trackId: m.trackId,
        originalName: m.originalName || `track-${m.trackId}.webm`,
        mimeType: m.mimeType || 'application/octet-stream',
        base64: Buffer.from(m.buffer).toString('base64'),
        sha256: sha256Hex(Buffer.from(m.buffer)),
      })),
    };

    const serializedBackup = Buffer.from(JSON.stringify(backupEnvelope), 'utf8');
    const expectedBackupSha = sha256Hex(serializedBackup);
    const backupFileName = `idb-backup-${safeId}-${Date.now()}.json`;
    const backupPath = path.join(this.backupsDir, backupFileName);

    // Step 1: Atomic write + fsync of backup BEFORE any migration write
    atomicWriteFileSync(backupPath, serializedBackup);

    // Step 2: Re-read backup from disk and verify SHA-256
    const verifiedDiskSha = sha256FileSync(backupPath);
    if (verifiedDiskSha !== expectedBackupSha) {
      throw new Error('Fallo de verificación SHA-256 del respaldo previo a migración. Migración abortada.');
    }

    // Step 3: Migrate into SQLite Library v2 without modifying or deleting IndexedDB
    const migrated = this.saveProject(
      {
        id: String(idbPayload.id),
        name: idbPayload.name || 'Sesión migrada',
        bpm: idbPayload.metronome?.bpm ?? 110,
        timeSignature: idbPayload.metronome?.timeSignature ?? '4/4',
        template: idbPayload.template ?? 4,
        aspectRatio: idbPayload.aspectRatio ?? '16:9',
        tags: ['migrado-indexeddb'],
        payload: structuredClone(idbPayload),
      },
      {
        mediaFiles: mediaEntries,
        versionLabel: 'Migración verificada desde IndexedDB (original conservado)',
      }
    );

    return {
      projectId: migrated.id,
      backupPath,
      backupSha256: verifiedDiskSha,
      verified: true,
      preservedOriginalIndexedDb: true,
      project: migrated,
    };
  }

  // -------------------- INTEGRITY VERIFICATION & MISSING MEDIA RELOCATOR --------------------

  verifyProjectIntegrity(projectId) {
    const proj = this.getProject(projectId, { touchOpened: false });
    if (!proj) throw new Error(`Proyecto no encontrado: ${projectId}`);

    const missing = [];
    const corrupted = [];
    let okCount = 0;

    for (const asset of proj.mediaAssets) {
      const absPath = path.join(this.mediaDir, ...asset.relPath.split('/'));
      if (!fs.existsSync(absPath)) {
        missing.push({
          assetId: asset.assetId,
          trackId: asset.trackId,
          originalName: asset.originalName,
          expectedRelPath: asset.relPath,
          expectedSha256: asset.sha256,
        });
        continue;
      }
      const stat = fs.statSync(absPath);
      const actualSha256 = sha256FileSync(absPath);
      if (stat.size !== asset.byteSize || actualSha256 !== asset.sha256) {
        corrupted.push({
          assetId: asset.assetId,
          trackId: asset.trackId,
          originalName: asset.originalName,
          expectedRelPath: asset.relPath,
          expectedSha256: asset.sha256,
          actualSha256,
          expectedBytes: asset.byteSize,
          actualBytes: stat.size,
        });
      } else {
        okCount++;
      }
    }

    return {
      projectId,
      healthy: missing.length === 0 && corrupted.length === 0,
      checkedCount: proj.mediaAssets.length,
      okCount,
      missing,
      corrupted,
    };
  }

  relocateMissingMedia(projectId, assetId, newFileBufferOrPath, options = {}) {
    const proj = this.getProject(projectId, { touchOpened: false });
    if (!proj) throw new Error(`Proyecto no encontrado: ${projectId}`);

    const link = proj.mediaAssets.find((a) => a.assetId === assetId);
    if (!link) {
      throw new Error(`El medio ${assetId} no pertenece al proyecto ${projectId}.`);
    }

    let rawBuffer;
    if (Buffer.isBuffer(newFileBufferOrPath) || newFileBufferOrPath instanceof Uint8Array) {
      rawBuffer = Buffer.from(newFileBufferOrPath);
    } else if (typeof newFileBufferOrPath === 'string' && newFileBufferOrPath) {
      rawBuffer = fs.readFileSync(newFileBufferOrPath);
    } else {
      throw new Error('Proporciona un archivo o buffer válido para relocalizar el medio.');
    }

    const newSha = sha256Hex(rawBuffer);
    if (options.strictHash && newSha !== link.sha256) {
      throw new Error(
        `El archivo seleccionado no coincide con el SHA-256 original (${link.sha256.slice(0, 12)}…).`
      );
    }

    if (newSha === link.sha256) {
      // Exact match: restore directly into expected content-addressed location!
      const absPath = path.join(this.mediaDir, ...link.relPath.split('/'));
      atomicWriteFileSync(absPath, rawBuffer);
      return {
        relocated: true,
        exactHashMatch: true,
        assetId,
        sha256: newSha,
        integrity: this.verifyProjectIntegrity(projectId),
      };
    }

    // Updated replacement file: store in content-addressed Media/ and relink cleanly for this project
    const ext = safeExtension(options.originalName || link.originalName, link.mimeType);
    const newRelPath = path.posix.join(newSha.slice(0, 2), `${newSha}${ext}`);
    const newAbsPath = path.join(this.mediaDir, ...newRelPath.split('/'));
    atomicWriteFileSync(newAbsPath, rawBuffer);

    const otherRefs = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM project_media_links WHERE asset_id = ? AND project_id != ?`)
      .get(assetId, projectId);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      let finalAssetId = assetId;
      if (Number(otherRefs?.cnt || 0) === 0) {
        this.db
          .prepare(
            `UPDATE media_assets
             SET sha256 = ?, rel_path = ?, byte_size = ?, original_name = ?
             WHERE id = ?`
          )
          .run(newSha, newRelPath, rawBuffer.length, options.originalName || link.originalName, assetId);
      } else {
        finalAssetId = `asset-${randomUUID()}`;
        this.db
          .prepare(
            `INSERT INTO media_assets (id, sha256, rel_path, original_name, mime_type, byte_size, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            finalAssetId,
            newSha,
            newRelPath,
            options.originalName || link.originalName,
            link.mimeType,
            rawBuffer.length,
            Date.now()
          );
        this.db
          .prepare(`UPDATE project_media_links SET asset_id = ? WHERE project_id = ? AND asset_id = ?`)
          .run(finalAssetId, projectId, assetId);
      }

      const updatedPayload = structuredClone(proj.payload);
      if (Array.isArray(updatedPayload.tracks)) {
        for (const tr of updatedPayload.tracks) {
          if (tr && (tr.mediaAssetId === assetId || tr.id === link.trackId)) {
            tr.mediaAssetId = finalAssetId;
            tr.mediaSha256 = newSha;
          }
        }
      }
      this.db
        .prepare(`UPDATE projects SET payload_json = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(updatedPayload), Date.now(), projectId);

      this.db.exec('COMMIT');
      return {
        relocated: true,
        exactHashMatch: false,
        assetId: finalAssetId,
        sha256: newSha,
        integrity: this.verifyProjectIntegrity(projectId),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // -------------------- PORTABLE PROJECT BUNDLES (.jmcp) --------------------

  exportPortableBundle(projectId) {
    const integrity = this.verifyProjectIntegrity(projectId);
    if (!integrity.healthy) {
      throw new Error(
        `No se puede exportar paquete portable (.jmcp): medios faltantes (${integrity.missing.length}) o corruptos (${integrity.corrupted.length}).`
      );
    }
    const proj = this.getProject(projectId, { touchOpened: false });
    const zipEntries = [];
    const manifestFiles = [];

    // Deduplicate physical bundle entries per assetId while preserving links in project.json
    const seenAssets = new Set();
    const bundledAssetsMeta = [];
    for (const asset of proj.mediaAssets) {
      const ext = safeExtension(asset.originalName || asset.relPath, asset.mimeType);
      const bundlePath = `media/${asset.assetId}${ext}`;
      if (!seenAssets.has(asset.assetId)) {
        seenAssets.add(asset.assetId);
        const bytes = this.readMediaAssetBuffer(asset.assetId);
        const digest = sha256Hex(bytes);
        zipEntries.push({ path: bundlePath, data: bytes, storeOnly: false });
        manifestFiles.push({
          path: bundlePath,
          sha256: digest,
          size: bytes.length,
          assetId: asset.assetId,
          mimeType: asset.mimeType,
          originalName: asset.originalName,
        });
      }
      bundledAssetsMeta.push({
        assetId: asset.assetId,
        bundlePath,
        trackId: asset.trackId,
        role: asset.role,
        mimeType: asset.mimeType,
        originalName: asset.originalName,
        sha256: asset.sha256,
      });
    }

    const projectDoc = {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      project: {
        id: proj.id,
        name: proj.name,
        folder: proj.folder,
        favorite: proj.favorite,
        archived: proj.archived,
        bpm: proj.bpm,
        timeSignature: proj.timeSignature,
        durationSec: proj.durationSec,
        trackCount: proj.trackCount,
        recordedCount: proj.recordedCount,
        sampleRate: proj.sampleRate,
        template: proj.template,
        aspectRatio: proj.aspectRatio,
        notes: proj.notes,
        thumbnailPng: proj.thumbnailPng,
        tags: proj.tags,
        payload: proj.payload,
      },
      mediaLinks: bundledAssetsMeta,
    };
    const projectBytes = Buffer.from(JSON.stringify(projectDoc, null, 2), 'utf8');
    zipEntries.push({ path: 'project.json', data: projectBytes, storeOnly: false });
    manifestFiles.push({
      path: 'project.json',
      sha256: sha256Hex(projectBytes),
      size: projectBytes.length,
    });

    manifestFiles.sort((a, b) => a.path.localeCompare(b.path, 'en'));

    const manifestDoc = {
      format: 'jmc-portable-bundle',
      extension: '.jmcp',
      schemaVersion: STORAGE_SCHEMA_VERSION,
      projectId: proj.id,
      projectName: proj.name,
      files: manifestFiles,
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifestDoc, null, 2), 'utf8');
    zipEntries.push({ path: 'manifest.json', data: manifestBytes, storeOnly: false });

    return buildDeterministicZip(zipEntries);
  }

  importPortableBundle(zipBuffer, options = {}) {
    const entries = parseSafeZip(zipBuffer);
    if (!entries.has('manifest.json') || !entries.has('project.json')) {
      throw new Error('Paquete .jmcp incompleto: faltan manifest.json o project.json.');
    }

    let manifest;
    try {
      manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
    } catch {
      throw new Error('manifest.json inválido en paquete .jmcp.');
    }

    if (
      !manifest ||
      manifest.format !== 'jmc-portable-bundle' ||
      manifest.schemaVersion !== STORAGE_SCHEMA_VERSION ||
      !Array.isArray(manifest.files)
    ) {
      throw new Error('Esquema o formato de manifest.json incompatible en .jmcp.');
    }

    // Reject any unexpected extra files in ZIP not covered by manifest.json
    const expectedPaths = new Set(['manifest.json', ...manifest.files.map((f) => sanitizeZipEntryName(f.path))]);
    for (const zipPath of entries.keys()) {
      if (!expectedPaths.has(zipPath)) {
        throw new Error(`Archivo no declarado rechazado en paquete .jmcp: ${zipPath}`);
      }
    }

    // Verify every SHA-256 & byte length before importing anything!
    for (const item of manifest.files) {
      const cleanPath = sanitizeZipEntryName(item.path);
      const data = entries.get(cleanPath);
      if (!data) {
        throw new Error(`Archivo declarado en manifest faltante en .jmcp: ${cleanPath}`);
      }
      if (data.length !== item.size) {
        throw new Error(`Tamaño adulterado en ${cleanPath} (esperado ${item.size}, recibido ${data.length}).`);
      }
      const actualSha = sha256Hex(data);
      if (actualSha !== String(item.sha256).toLowerCase()) {
        throw new Error(`SHA-256 inválido o archivo adulterado en paquete .jmcp: ${cleanPath}`);
      }
    }

    const projectDoc = JSON.parse(entries.get('project.json').toString('utf8'));
    const incomingProj = projectDoc.project;
    if (!incomingProj || !incomingProj.payload) {
      throw new Error('project.json no contiene una estructura de proyecto válida.');
    }

    let targetProjectId = String(options.newProjectId || incomingProj.id || randomUUID());
    if (options.conflictMode !== 'overwrite' && this.getProject(targetProjectId, { touchOpened: false })) {
      targetProjectId = randomUUID();
    }

    // Ingest verified media assets and remap assetIds cleanly if needed
    const assetRemap = new Map();
    for (const item of manifest.files) {
      if (!item.path.startsWith('media/')) continue;
      const bytes = entries.get(item.path);
      const ingested = this.ingestMediaAsset({
        buffer: bytes,
        originalName: item.originalName || path.basename(item.path),
        mimeType: item.mimeType || 'application/octet-stream',
      });
      if (item.assetId) {
        assetRemap.set(item.assetId, ingested);
      }
    }

    const payload = structuredClone(incomingProj.payload);
    payload.id = targetProjectId;
    if (Array.isArray(payload.tracks)) {
      for (const tr of payload.tracks) {
        if (tr && tr.mediaAssetId && assetRemap.has(tr.mediaAssetId)) {
          const mapped = assetRemap.get(tr.mediaAssetId);
          tr.mediaAssetId = mapped.assetId;
          tr.mediaSha256 = mapped.sha256;
        }
      }
    }

    const mediaLinks = (projectDoc.mediaLinks || []).map((ml) => ({
      assetId: assetRemap.get(ml.assetId)?.assetId || ml.assetId,
      trackId: ml.trackId ?? -1,
      role: ml.role || 'track_media',
    }));

    return this.saveProject(
      {
        ...incomingProj,
        id: targetProjectId,
        name: options.name || incomingProj.name,
        payload,
        mediaLinks,
      },
      { versionLabel: 'Importado desde paquete portable (.jmcp)' }
    );
  }

  // -------------------- LONG-SESSION SEGMENTED PCM STREAMING --------------------

  createPcmStream({
    streamId = null,
    projectId = null,
    trackId = null,
    sampleRate = 48000,
    channels = 2,
    format = 'f32le',
    blockDurationSec = 4,
  } = {}) {
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
      throw new Error('Frecuencia de muestreo inválida para stream PCM.');
    }
    if (!Number.isInteger(channels) || channels < 1 || channels > 16) {
      throw new Error('Número de canales inválido para stream PCM.');
    }
    if (!['f32le', 'pcm24le'].includes(format)) {
      throw new Error('Formato de stream PCM inválido (usa f32le o pcm24le).');
    }
    const id = streamId && /^[a-zA-Z0-9_-]{4,80}$/.test(streamId) ? streamId : `pcm-${randomUUID()}`;
    const blockFrames = Math.round(sampleRate * blockDurationSec);
    const streamDir = path.join(this.streamsDir, id);
    fs.mkdirSync(streamDir, { recursive: true });

    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO pcm_streams (
           stream_id, project_id, track_id, sample_rate, channels, format,
           block_frames, total_frames, chunk_count, duration_sec, byte_size,
           status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 'open', ?, ?)`
      )
      .run(id, projectId, trackId, sampleRate, channels, format, blockFrames, now, now);

    const meta = {
      streamId: id,
      projectId,
      trackId,
      sampleRate,
      channels,
      format,
      blockFrames,
      blockDurationSec,
      peaksPerChunk: DEFAULT_PEAKS_PER_CHUNK,
      createdAt: now,
    };
    atomicWriteFileSync(path.join(streamDir, 'meta.json'), Buffer.from(JSON.stringify(meta, null, 2)));
    const initialPeaks = { streamId: id, peaksPerChunk: DEFAULT_PEAKS_PER_CHUNK, chunks: {} };
    this._streamPeakCache.set(id, initialPeaks);
    atomicWriteFileSync(path.join(streamDir, 'peaks.json'), Buffer.from(JSON.stringify(initialPeaks)));

    return this.getPcmStreamInfo(id);
  }

  getPcmStreamInfo(streamId) {
    const row = this.db.prepare(`SELECT * FROM pcm_streams WHERE stream_id = ?`).get(streamId);
    if (!row) return null;
    return {
      streamId: row.stream_id,
      projectId: row.project_id,
      trackId: row.track_id,
      sampleRate: row.sample_rate,
      channels: row.channels,
      format: row.format,
      blockFrames: row.block_frames,
      totalFrames: row.total_frames,
      chunkCount: row.chunk_count,
      durationSec: row.duration_sec,
      byteSize: row.byte_size,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  _chunkFilePath(streamId, chunkIndex) {
    const padded = String(chunkIndex).padStart(4, '0');
    return path.join(this.streamsDir, streamId, `chunk-${padded}.pcm`);
  }

  writePcmStreamChunk(streamId, chunkIndex, dataOrChannels, { flushPeaksToDisk = false } = {}) {
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 100000) {
      throw new Error('Índice de bloque PCM inválido.');
    }
    const info = this.getPcmStreamInfo(streamId);
    if (!info) throw new Error(`Stream PCM no encontrado: ${streamId}`);

    const bytesPerSample = info.format === 'pcm24le' ? 3 : 4;
    const bytesPerFrame = info.channels * bytesPerSample;

    let rawBuf;
    if (Array.isArray(dataOrChannels)) {
      rawBuf = info.format === 'pcm24le'
        ? encodePcm24Interleaved(dataOrChannels)
        : encodeFloat32Interleaved(dataOrChannels);
    } else if (Buffer.isBuffer(dataOrChannels) || dataOrChannels instanceof Uint8Array) {
      rawBuf = Buffer.from(dataOrChannels);
    } else {
      throw new Error('Datos de bloque PCM inválidos.');
    }

    if (rawBuf.length % bytesPerFrame !== 0) {
      throw new Error('Longitud de bloque PCM desalineada respecto al tamaño de cuadro.');
    }
    const framesInChunk = rawBuf.length / bytesPerFrame;
    if (framesInChunk > info.blockFrames) {
      throw new Error(`El bloque excede blockFrames (${framesInChunk} > ${info.blockFrames}).`);
    }

    const chunkPath = this._chunkFilePath(streamId, chunkIndex);
    const prevSize = fs.existsSync(chunkPath) ? fs.statSync(chunkPath).size : 0;
    atomicWriteFileSync(chunkPath, rawBuf);

    // Update incremental peak mipmap
    let peaksDoc = this._streamPeakCache.get(streamId);
    if (!peaksDoc) {
      const peaksPath = path.join(this.streamsDir, streamId, 'peaks.json');
      peaksDoc = fs.existsSync(peaksPath)
        ? JSON.parse(fs.readFileSync(peaksPath, 'utf8'))
        : { streamId, peaksPerChunk: DEFAULT_PEAKS_PER_CHUNK, chunks: {} };
      this._streamPeakCache.set(streamId, peaksDoc);
    }
    peaksDoc.chunks[String(chunkIndex)] = computeChunkPeaksFromBuffer(
      rawBuf,
      info.channels,
      info.format,
      peaksDoc.peaksPerChunk
    );
    if (flushPeaksToDisk) {
      atomicWriteFileSync(
        path.join(this.streamsDir, streamId, 'peaks.json'),
        Buffer.from(JSON.stringify(peaksDoc))
      );
    }

    const newChunkCount = Math.max(info.chunkCount, chunkIndex + 1);
    const candidateTotalFrames = Math.max(info.totalFrames, chunkIndex * info.blockFrames + framesInChunk);
    const newByteSize = Math.max(0, info.byteSize - prevSize + rawBuf.length);
    const durationSec = candidateTotalFrames / info.sampleRate;

    this.db
      .prepare(
        `UPDATE pcm_streams
         SET chunk_count = ?, total_frames = ?, duration_sec = ?, byte_size = ?, updated_at = ?
         WHERE stream_id = ?`
      )
      .run(newChunkCount, candidateTotalFrames, durationSec, newByteSize, Date.now(), streamId);

    return {
      streamId,
      chunkIndex,
      frames: framesInChunk,
      totalFrames: candidateTotalFrames,
      durationSec,
      byteSize: newByteSize,
    };
  }

  readPcmStreamChunk(streamId, chunkIndex, { asChannels = false } = {}) {
    const info = this.getPcmStreamInfo(streamId);
    if (!info) throw new Error(`Stream PCM no encontrado: ${streamId}`);
    const chunkPath = this._chunkFilePath(streamId, chunkIndex);
    if (!fs.existsSync(chunkPath)) {
      return null;
    }
    const buf = fs.readFileSync(chunkPath);
    if (!asChannels) return buf;
    return info.format === 'pcm24le'
      ? decodePcm24Interleaved(buf, info.channels)
      : decodeFloat32Interleaved(buf, info.channels);
  }

  readPcmStreamRange(streamId, startFrame, frameCount) {
    const info = this.getPcmStreamInfo(streamId);
    if (!info) throw new Error(`Stream PCM no encontrado: ${streamId}`);
    const safeStart = Math.max(0, Math.floor(startFrame));
    const safeCount = Math.max(0, Math.floor(frameCount));
    const out = Array.from({ length: info.channels }, () => new Float32Array(safeCount));
    if (safeCount === 0) return out;

    const firstChunk = Math.floor(safeStart / info.blockFrames);
    const lastChunk = Math.floor((safeStart + safeCount - 1) / info.blockFrames);

    for (let ci = firstChunk; ci <= lastChunk; ci++) {
      const chunkChannels = this.readPcmStreamChunk(streamId, ci, { asChannels: true });
      if (!chunkChannels) continue;
      const chunkGlobalStart = ci * info.blockFrames;
      const chunkFrames = chunkChannels[0].length;
      const copyGlobalStart = Math.max(safeStart, chunkGlobalStart);
      const copyGlobalEnd = Math.min(safeStart + safeCount, chunkGlobalStart + chunkFrames);
      if (copyGlobalEnd <= copyGlobalStart) continue;
      const srcOffset = copyGlobalStart - chunkGlobalStart;
      const dstOffset = copyGlobalStart - safeStart;
      const len = copyGlobalEnd - copyGlobalStart;
      for (let c = 0; c < info.channels; c++) {
        out[c].set(chunkChannels[c].subarray(srcOffset, srcOffset + len), dstOffset);
      }
    }
    return out;
  }

  getPcmStreamPeaks(streamId, targetBuckets = null) {
    const info = this.getPcmStreamInfo(streamId);
    if (!info) throw new Error(`Stream PCM no encontrado: ${streamId}`);
    let peaksDoc = this._streamPeakCache.get(streamId);
    if (!peaksDoc) {
      const peaksPath = path.join(this.streamsDir, streamId, 'peaks.json');
      peaksDoc = fs.existsSync(peaksPath)
        ? JSON.parse(fs.readFileSync(peaksPath, 'utf8'))
        : { streamId, peaksPerChunk: DEFAULT_PEAKS_PER_CHUNK, chunks: {} };
      this._streamPeakCache.set(streamId, peaksDoc);
    }

    const rawMin = [];
    const rawMax = [];
    const rawRms = [];
    for (let ci = 0; ci < info.chunkCount; ci++) {
      const entry = peaksDoc.chunks[String(ci)];
      if (entry) {
        rawMin.push(...entry.min);
        rawMax.push(...entry.max);
        rawRms.push(...entry.rms);
      } else {
        for (let k = 0; k < peaksDoc.peaksPerChunk; k++) {
          rawMin.push(0);
          rawMax.push(0);
          rawRms.push(0);
        }
      }
    }

    if (!targetBuckets || targetBuckets <= 0 || rawMax.length <= targetBuckets) {
      return {
        streamId,
        durationSec: info.durationSec,
        totalFrames: info.totalFrames,
        buckets: rawMax.length,
        min: rawMin,
        max: rawMax,
        rms: rawRms,
      };
    }

    const outMin = new Array(targetBuckets).fill(0);
    const outMax = new Array(targetBuckets).fill(0);
    const outRms = new Array(targetBuckets).fill(0);
    for (let b = 0; b < targetBuckets; b++) {
      const s = Math.floor((b * rawMax.length) / targetBuckets);
      const e = Math.max(s + 1, Math.floor(((b + 1) * rawMax.length) / targetBuckets));
      let lo = 1;
      let hi = -1;
      let sumSq = 0;
      for (let i = s; i < e; i++) {
        if (rawMin[i] < lo) lo = rawMin[i];
        if (rawMax[i] > hi) hi = rawMax[i];
        sumSq += rawRms[i] * rawRms[i];
      }
      outMin[b] = Number(lo.toFixed(5));
      outMax[b] = Number(hi.toFixed(5));
      outRms[b] = Number(Math.sqrt(sumSq / Math.max(1, e - s)).toFixed(5));
    }
    return {
      streamId,
      durationSec: info.durationSec,
      totalFrames: info.totalFrames,
      buckets: targetBuckets,
      min: outMin,
      max: outMax,
      rms: outRms,
    };
  }

  finalizePcmStream(streamId) {
    const info = this.getPcmStreamInfo(streamId);
    if (!info) throw new Error(`Stream PCM no encontrado: ${streamId}`);
    const peaksDoc = this._streamPeakCache.get(streamId);
    if (peaksDoc) {
      atomicWriteFileSync(
        path.join(this.streamsDir, streamId, 'peaks.json'),
        Buffer.from(JSON.stringify(peaksDoc))
      );
    }
    this.db
      .prepare(`UPDATE pcm_streams SET status = 'finalized', updated_at = ? WHERE stream_id = ?`)
      .run(Date.now(), streamId);
    return this.getPcmStreamInfo(streamId);
  }

  close() {
    if (this.db) {
      try {
        this.db.close();
      } catch {}
      this.db = null;
    }
  }
}

async function readRequestBuffer(req, maxBytes = 64 * 1024 * 1024) {
  const parts = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Carga demasiado grande.');
      err.statusCode = 413;
      throw err;
    }
    parts.push(chunk);
  }
  return Buffer.concat(parts, total);
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

export function storageEngineApi(options = {}) {
  const engine = new StorageEngine(options);
  let activeRequests = 0;

  async function handle(req, res, url) {
    activeRequests++;
    try {
      const p = url.pathname;

      // Templates
      if (p === '/api/storage/templates' && req.method === 'GET') {
        return sendJson(res, 200, { templates: engine.listTemplates(url.searchParams.get('category')) });
      }
      if (p === '/api/storage/templates' && req.method === 'POST') {
        const body = JSON.parse((await readRequestBuffer(req, 2 * 1024 * 1024)).toString('utf8'));
        if (body.instantiateTemplateId) {
          const project = engine.instantiateTemplate(body.instantiateTemplateId, body.overrides || {});
          return sendJson(res, 201, { project });
        }
        const template = engine.saveCustomTemplate(body);
        return sendJson(res, 201, { template });
      }
      if (p.startsWith('/api/storage/templates/') && req.method === 'DELETE') {
        const templateId = decodeURIComponent(p.slice('/api/storage/templates/'.length));
        engine.deleteTemplate(templateId);
        return sendJson(res, 200, { ok: true });
      }

      // Projects collection
      if (p === '/api/storage/projects' && req.method === 'GET') {
        const projects = engine.listProjects({
          search: url.searchParams.get('search') || '',
          folder: url.searchParams.get('folder') || '',
          tag: url.searchParams.get('tag') || '',
          favoriteOnly: url.searchParams.get('favorite') === '1',
          includeArchived: url.searchParams.get('includeArchived') === '1',
          sortBy: url.searchParams.get('sortBy') || 'updatedAt',
          limit: Number(url.searchParams.get('limit')) || 0,
        });
        return sendJson(res, 200, {
          projects,
          folders: engine.listFolders(),
          tags: engine.listTags(),
        });
      }
      if (p === '/api/storage/projects' && req.method === 'POST') {
        const body = JSON.parse((await readRequestBuffer(req, 64 * 1024 * 1024)).toString('utf8'));
        const mediaFiles = Array.isArray(body.mediaFiles)
          ? body.mediaFiles.map((m) => ({
              ...m,
              buffer: Buffer.from(m.base64, 'base64'),
            }))
          : [];
        const project = engine.saveProject(body.project || body, {
          mediaFiles,
          versionLabel: body.versionLabel,
        });
        return sendJson(res, 201, { project });
      }

      // IndexedDB Backup-Verified Migration
      if (p === '/api/storage/migrate-idb' && req.method === 'POST') {
        const body = JSON.parse((await readRequestBuffer(req, 256 * 1024 * 1024)).toString('utf8'));
        const mediaEntries = (body.mediaEntries || []).map((m) => ({
          ...m,
          buffer: Buffer.from(m.base64, 'base64'),
        }));
        const result = engine.migrateIndexedDbProject(body.record, mediaEntries);
        return sendJson(res, 201, result);
      }

      // Portable Bundle Import
      if (p === '/api/storage/bundle/import' && req.method === 'POST') {
        const zipBuf = await readRequestBuffer(req, 512 * 1024 * 1024);
        const project = engine.importPortableBundle(zipBuf, {
          conflictMode: url.searchParams.get('conflict') || 'copy',
        });
        return sendJson(res, 201, { project });
      }

      // Long-session segmented PCM streaming endpoints
      if (p === '/api/storage/pcm-stream' && req.method === 'POST') {
        const body = JSON.parse((await readRequestBuffer(req, 64 * 1024)).toString('utf8'));
        const stream = engine.createPcmStream(body);
        return sendJson(res, 201, { stream });
      }
      if (p.startsWith('/api/storage/pcm-stream/')) {
        const rest = p.slice('/api/storage/pcm-stream/'.length).split('/');
        const streamId = decodeURIComponent(rest[0] || '');
        const sub = rest[1] || '';

        if (!sub && req.method === 'GET') {
          const stream = engine.getPcmStreamInfo(streamId);
          if (!stream) return sendJson(res, 404, { message: 'Stream no encontrado.' });
          return sendJson(res, 200, { stream });
        }
        if (sub === 'chunk' && req.method === 'PUT') {
          const chunkIndex = Number(rest[2]);
          const pcmBuf = await readRequestBuffer(req, 32 * 1024 * 1024);
          const result = engine.writePcmStreamChunk(streamId, chunkIndex, pcmBuf);
          return sendJson(res, 200, result);
        }
        if (sub === 'chunk' && req.method === 'GET') {
          const chunkIndex = Number(rest[2]);
          const chunkBuf = engine.readPcmStreamChunk(streamId, chunkIndex);
          if (!chunkBuf) return sendJson(res, 404, { message: 'Bloque PCM vacío o no escrito.' });
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': chunkBuf.length,
            'Cache-Control': 'no-store',
          });
          res.end(chunkBuf);
          return;
        }
        if (sub === 'peaks' && req.method === 'GET') {
          const buckets = Number(url.searchParams.get('buckets')) || null;
          return sendJson(res, 200, engine.getPcmStreamPeaks(streamId, buckets));
        }
        if (sub === 'finalize' && req.method === 'POST') {
          return sendJson(res, 200, { stream: engine.finalizePcmStream(streamId) });
        }
      }

      // Single project operations: /api/storage/projects/:id(/...)
      if (p.startsWith('/api/storage/projects/')) {
        const parts = p.slice('/api/storage/projects/'.length).split('/');
        const projectId = decodeURIComponent(parts[0] || '');
        const action = parts[1] || '';

        if (!action && req.method === 'GET') {
          const project = engine.getProject(projectId);
          if (!project) return sendJson(res, 404, { message: 'Proyecto no encontrado.' });
          return sendJson(res, 200, { project });
        }
        if (!action && req.method === 'PATCH') {
          const patch = JSON.parse((await readRequestBuffer(req, 4 * 1024 * 1024)).toString('utf8'));
          return sendJson(res, 200, { project: engine.updateProjectMetadata(projectId, patch) });
        }
        if (!action && req.method === 'DELETE') {
          engine.deleteProject(projectId, { gcOrphanMedia: url.searchParams.get('gc') === '1' });
          return sendJson(res, 200, { ok: true });
        }
        if (action === 'duplicate' && req.method === 'POST') {
          const body = JSON.parse((await readRequestBuffer(req, 64 * 1024)).toString('utf8') || '{}');
          return sendJson(res, 201, { project: engine.duplicateProject(projectId, body.name) });
        }
        if (action === 'versions' && req.method === 'GET') {
          return sendJson(res, 200, { versions: engine.listProjectVersions(projectId) });
        }
        if (action === 'restore' && req.method === 'POST') {
          const body = JSON.parse((await readRequestBuffer(req, 64 * 1024)).toString('utf8'));
          return sendJson(res, 200, {
            project: engine.restoreProjectVersion(projectId, body.versionId ?? body.versionNumber),
          });
        }
        if (action === 'integrity' && req.method === 'GET') {
          return sendJson(res, 200, engine.verifyProjectIntegrity(projectId));
        }
        if (action === 'relocate' && req.method === 'POST') {
          const assetId = url.searchParams.get('assetId') || '';
          const buf = await readRequestBuffer(req, 512 * 1024 * 1024);
          return sendJson(
            res,
            200,
            engine.relocateMissingMedia(projectId, assetId, buf, {
              strictHash: url.searchParams.get('strictHash') === '1',
              originalName: url.searchParams.get('name') || '',
            })
          );
        }
        if (action === 'bundle' && req.method === 'GET') {
          const zip = engine.exportPortableBundle(projectId);
          const safeProjectId = String(projectId || 'project').replace(/[^a-zA-Z0-9_-]/g, '_');
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${safeProjectId}.jmcp"`,
            'Content-Length': zip.length,
            'Cache-Control': 'no-store',
          });
          res.end(zip);
          return;
        }
      }

      return sendJson(res, 404, { message: 'Ruta de almacenamiento no encontrada.' });
    } catch (err) {
      const status = err.statusCode || 400;
      return sendJson(res, status, { message: err.message || 'Error de almacenamiento.' });
    } finally {
      activeRequests = Math.max(0, activeRequests - 1);
    }
  }

  return {
    engine,
    handle,
    active: () => activeRequests > 0,
    close: async () => engine.close(),
  };
}
