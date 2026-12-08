/** Shared VELOCITY II graph for production, experiments and isolated 8.1.2->8.0.1 NVENC piping. */
import { deflateSync } from 'node:zlib';
import { availableParallelism } from 'node:os';

const finite = (n, l, h) => Number.isFinite(n) && n >= l && n <= h;
const integer = (n, l, h) => Number.isInteger(n) && finite(n, l, h);
const ensure = (v, m) => { if (!v) throw Error(m); };
const num = (n) => Number(n).toFixed(9);

export const MAX_VELOCITY_DIM = 3840;
export const MAX_VELOCITY_SECONDS = 3600;

export function validateVelocity(s) {
  ensure(
    s && integer(s.width, 240, MAX_VELOCITY_DIM) && integer(s.height, 240, MAX_VELOCITY_DIM) && s.width % 2 === 0 && s.height % 2 === 0,
    'Invalid output dimensions'
  );
  ensure(
    [24, 30, 60].includes(s.fps) &&
      integer(s.count, 1, s.fps * MAX_VELOCITY_SECONDS) &&
      integer(s.videoRate, 100000, 120000000) &&
      integer(s.audioRate, 64000, 512000),
    'Invalid output timing/rates'
  );
  ensure(
    ['nvenc', 'qsv', 'amf', 'cpu'].includes(s.encoder) &&
      /^#[0-9a-f]{6}$/i.test(s.background) &&
      finite(s.radius ?? 0, 0, 40),
    'Invalid codec/background/radius'
  );
  ensure(
    Array.isArray(s.tiles) &&
      s.tiles.length >= 1 &&
      s.tiles.length <= 8 &&
      typeof s.audio === 'string' &&
      (!s.logo || typeof s.logo === 'string') &&
      (!s.overlayPng || typeof s.overlayPng === 'string'),
    'Missing sources'
  );
  for (const [i, t] of s.tiles.entries()) {
    ensure(
      typeof t.file === 'string' &&
        integer(t.x, 0, s.width - 1) &&
        integer(t.y, 0, s.height - 1) &&
        integer(t.width, 2, s.width) &&
        integer(t.height, 2, s.height) &&
        t.x + t.width <= s.width &&
        t.y + t.height <= s.height,
      'Invalid tile'
    );
    ensure(
      finite(t.offset, -MAX_VELOCITY_SECONDS, MAX_VELOCITY_SECONDS) &&
        finite(t.zoom, 1, 3) &&
        ['cover', 'contain'].includes(t.fit) &&
        typeof t.mirrored === 'boolean',
      'Invalid tile transform'
    );
    ensure(
      !s.tiles.slice(0, i).some((q) => q.x < t.x + t.width && t.x < q.x + q.width && q.y < t.y + t.height && t.y < q.y + q.height),
      'Overlapping tiles'
    );
  }
  return s;
}

// Static rounded-corner mask PNG generated once; zero frame transfer between processes.
const table = Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function chunk(name, bytes) {
  const n = Buffer.from(name);
  const b = Buffer.concat([n, bytes]);
  let c = 0xffffffff;
  for (const v of b) c = table[(c ^ v) & 255] ^ (c >>> 8);
  const l = Buffer.alloc(4);
  const r = Buffer.alloc(4);
  l.writeUInt32BE(bytes.length);
  r.writeUInt32BE((c ^ 0xffffffff) >>> 0);
  return Buffer.concat([l, b, r]);
}

export function roundedMask(s) {
  validateVelocity(s);
  const { width: w, height: h } = s;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  const rgb = Buffer.from(s.background.slice(1), 'hex');
  for (const t of s.tiles) {
    const r = Math.min(s.radius ?? 0, t.width / 2, t.height / 2);
    if (!r) continue;
    for (let yy = 0; yy < t.height; yy++) {
      for (let xx = 0; xx < t.width; xx++) {
        const cx = xx < r ? r : xx >= t.width - r ? t.width - r : null;
        const cy = yy < r ? r : yy >= t.height - r ? t.height - r : null;
        if (cx === null || cy === null) continue;
        let outside = 0;
        for (const sy of [0.125, 0.375, 0.625, 0.875]) {
          for (const sx of [0.125, 0.375, 0.625, 0.875]) {
            if ((xx + sx - cx) ** 2 + (yy + sy - cy) ** 2 > r * r) outside++;
          }
        }
        if (outside) {
          const k = (t.y + yy) * (w * 4 + 1) + 1 + (t.x + xx) * 4;
          raw[k] = rgb[0];
          raw[k + 1] = rgb[1];
          raw[k + 2] = rgb[2];
          raw[k + 3] = Math.round((outside * 255) / 16);
        }
      }
    }
  }
  const ih = Buffer.alloc(13);
  ih.writeUInt32BE(w);
  ih.writeUInt32BE(h, 4);
  ih[8] = 8;
  ih[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ih),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Build deterministic FFmpeg filter chain for optional per-tile Visual FX. */
export function tileVisualFxFilters(fx, tileHeight = 720) {
  if (!fx || fx.enabled === false) return [];
  const disabled = new Set(Array.isArray(fx.disabledEffects) ? fx.disabledEffects : []);
  const val = (k, def) => (disabled.has(k) || typeof fx[k] !== 'number' || !Number.isFinite(fx[k]) ? def : fx[k]);
  const out = [];
  const brightness = (val('brightness', 100) / 100) * 2 ** val('exposure', 0) - 1;
  const contrast = val('contrast', 100) / 100;
  const saturation = (val('saturation', 100) / 100) * (1 - val('mono', 0) / 100);
  if (Math.abs(brightness) > 1e-4 || Math.abs(contrast - 1) > 1e-4 || Math.abs(saturation - 1) > 1e-4) {
    out.push(
      `eq=brightness=${Math.max(-1, Math.min(1, brightness)).toFixed(4)}:contrast=${Math.max(0, Math.min(3, contrast)).toFixed(4)}:saturation=${Math.max(0, Math.min(3, saturation)).toFixed(4)}`
    );
  }
  const hue = val('hue', 0);
  if (Math.abs(hue) > 1e-3) out.push(`hue=h=${hue.toFixed(2)}`);
  const warmth = val('warmth', 0);
  const tint = val('tint', 0);
  if (Math.abs(warmth) > 1e-3 || Math.abs(tint) > 1e-3) {
    const w = (warmth / 100) * 0.28;
    const t = (tint / 100) * 0.2;
    const rr = Math.max(0, Math.min(2, 1 + w + t * 0.4)).toFixed(4);
    const gg = Math.max(0, Math.min(2, 1 - t)).toFixed(4);
    const bb = Math.max(0, Math.min(2, 1 - w + t * 0.4)).toFixed(4);
    out.push(`colorchannelmixer=rr=${rr}:gg=${gg}:bb=${bb}`);
  }
  const sepia = val('sepia', 0) / 100;
  if (sepia > 1e-3) {
    const inv = 1 - sepia;
    out.push(
      `colorchannelmixer=rr=${(inv + sepia * 0.393).toFixed(4)}:rg=${(sepia * 0.769).toFixed(4)}:rb=${(sepia * 0.189).toFixed(4)}:gr=${(sepia * 0.349).toFixed(4)}:gg=${(inv + sepia * 0.686).toFixed(4)}:gb=${(sepia * 0.168).toFixed(4)}:br=${(sepia * 0.272).toFixed(4)}:bg=${(sepia * 0.534).toFixed(4)}:bb=${(inv + sepia * 0.131).toFixed(4)}`
    );
  }
  const sharpness = val('sharpness', 0);
  if (sharpness > 0) {
    const amt = ((sharpness / 100) * 1.5).toFixed(3);
    out.push(`unsharp=5:5:${amt}:5:5:0`);
  }
  const blur = val('blur', 0);
  if (blur > 0) {
    const sigma = Math.max(0.1, blur * Math.max(0.05, tileHeight / 720)).toFixed(3);
    out.push(`gblur=sigma=${sigma}`);
  }
  if (typeof fx.lutPath === 'string' && fx.lutPath.endsWith('.cube')) {
    const escaped = fx.lutPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
    out.push(`lut3d=file='${escaped}'`);
  }
  return out;
}

export function ffmpegThreadBudget(cores = availableParallelism()) {
  return Math.max(1, Math.min(8, cores - (cores >= 6 ? 2 : 1)));
}

const codecs = { nvenc: 'h264_nvenc', qsv: 'h264_qsv', amf: 'h264_amf', cpu: 'libx264' };

export function velocityCodecArgs(s) {
  return [
    '-c:v',
    codecs[s.encoder],
    ...(s.encoder === 'nvenc'
      ? ['-preset', 'p4', '-rc', 'vbr']
      : s.encoder === 'qsv'
        ? ['-preset', 'veryfast']
        : s.encoder === 'amf'
          ? []
          : ['-preset', 'veryfast', '-threads', String(Math.min(4, ffmpegThreadBudget()))]),
    '-b:v',
    String(s.videoRate),
    '-maxrate',
    String(s.videoRate * 2),
    '-bufsize',
    String(s.videoRate * 2),
    '-g',
    String(s.fps * 2),
    '-pix_fmt',
    s.encoder === 'qsv' || s.encoder === 'amf' ? 'nv12' : 'yuv420p',
  ];
}

function buildCompositeGraph(s, mask, includeAudio) {
  validateVelocity(s);
  const { width, height, fps, count, tiles } = s;
  const duration = count / fps;
  const bg = '0x' + s.background.slice(1);
  const threadBudget = ffmpegThreadBudget();
  const args = [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    '-y',
    '-filter_complex_threads',
    String(Math.min(2, threadBudget)),
  ];
  const inputThreads = String(Math.max(1, Math.min(2, Math.floor(threadBudget / Math.max(1, tiles.length)))));
  const filters = [];

  for (const [i, t] of tiles.entries()) {
    args.push(
      '-threads',
      inputThreads,
      '-protocol_whitelist',
      'file,pipe',
      '-format_whitelist',
      'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg,flv,ogg',
      '-i',
      t.file
    );
    const tw = t.width;
    const th = t.height;
    const zoom = num(t.zoom);
    const ratio = num(tw / th);
    let transform;
    if (t.fit === 'cover') {
      transform = `crop=w='max(1,trunc(min(iw,ih*${ratio})/${zoom}))':h='max(1,trunc(min(ih,iw/${ratio})/${zoom}))':x='(iw-ow)/2':y='(ih-oh)/2':exact=1,scale=${tw}:${th}:flags=bicubic`;
    } else {
      transform = `scale=w='max(1,round(iw*min(${tw}/iw,${th}/ih)*${zoom}))':h='max(1,round(ih*min(${tw}/iw,${th}/ih)*${zoom}))':flags=bicubic,crop=w='min(iw,${tw})':h='min(ih,${th})':x='(iw-ow)/2':y='(ih-oh)/2':exact=1,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=0x161b21`;
    }
    const fxChain = tileVisualFxFilters(t.visualFx, th);
    const fxPart = fxChain.length ? `,${fxChain.join(',')}` : '';
    filters.push(
      `[${i}:v:0]setpts=PTS-STARTPTS-(${num(t.offset)})/TB,fps=fps=${fps}:start_time=0:round=up,tpad=stop_mode=clone:stop=-1,trim=end_frame=${count},settb=expr=1/${fps},setpts=N,format=rgb24,${transform}${t.mirrored ? ',hflip' : ''}${fxPart},setsar=1,format=rgb24[v${i}]`
    );
  }

  let composed = 'grid';
  if (tiles.length === 1) {
    const t = tiles[0];
    filters.push(`[v0]pad=${width}:${height}:${t.x}:${t.y}:color=${bg}[grid]`);
  } else {
    filters.push(
      `${tiles.map((_, i) => `[v${i}]`).join('')}xstack=inputs=${tiles.length}:layout=${tiles.map((t) => `${t.x}_${t.y}`).join('|')}:fill=${bg}:shortest=1[stack]`,
      `[stack]pad=${width}:${height}:0:0:color=${bg}[grid]`
    );
  }

  let index = tiles.length;
  if (includeAudio) {
    args.push('-protocol_whitelist', 'file,pipe', '-f', 'wav', '-i', s.audio);
    filters.push(`[${index++}:a:0]apad,atrim=duration=${num(duration)},asetpts=PTS-STARTPTS[a]`);
  }
  if (mask) {
    args.push('-loop', '1', '-framerate', String(fps), '-i', mask);
    filters.push(`[${index++}:v:0]format=rgba[mask]`, `[${composed}][mask]overlay=0:0:format=rgb:shortest=1[rounded]`);
    composed = 'rounded';
  }
  if (s.overlayPng) {
    args.push('-loop', '1', '-framerate', String(fps), '-i', s.overlayPng);
    filters.push(`[${index++}:v:0]format=rgba[ovl]`, `[${composed}][ovl]overlay=0:0:format=rgb:shortest=1[overlaid]`);
    composed = 'overlaid';
  }
  if (s.logo) {
    const z = Math.min(width, height) * 0.14;
    const pad = 12 * Math.max(0.65, Math.min(2.2, Math.min(width, height) / 720));
    args.push('-loop', '1', '-framerate', String(fps), '-i', s.logo);
    filters.push(
      `[${index++}:v:0]scale=${Math.round(z)}:-1:flags=bicubic,format=rgba,colorchannelmixer=aa=0.95[logo]`,
      `[${composed}][logo]overlay=${Math.round(width - z - pad)}:${Math.round(pad)}:format=rgb:shortest=1[branded]`
    );
    composed = 'branded';
  }
  return { args, filters, composed, duration };
}

/** Single-process VELOCITY arguments (primary FFmpeg does decode + compose + encode). */
export function velocityArgs(s, out, mask) {
  const { args, filters, composed, duration } = buildCompositeGraph(s, mask, true);
  args.push(
    '-filter_complex',
    filters.join(';'),
    '-map',
    `[${composed}]`,
    '-map',
    '[a]',
    '-r',
    String(s.fps),
    '-fps_mode',
    'cfr',
    ...velocityCodecArgs(s),
    '-c:a',
    'aac',
    '-b:a',
    String(s.audioRate),
    '-t',
    num(duration),
    '-movflags',
    '+faststart',
    out
  );
  return args;
}

/**
 * Isolated decode+compose stage for NVENC compatibility mode:
 * Primary FFmpeg (8.1.2) decodes all uploaded user media and outputs raw yuv420p to pipe:1.
 * The alternate FFmpeg (8.0.1 compat) NEVER parses untrusted user containers.
 */
export function velocityDecodeArgs(s, mask) {
  const { args, filters, composed } = buildCompositeGraph(s, mask, false);
  args.push(
    '-filter_complex',
    filters.join(';'),
    '-map',
    `[${composed}]`,
    '-an',
    '-r',
    String(s.fps),
    '-fps_mode',
    'cfr',
    '-pix_fmt',
    'yuv420p',
    '-frames:v',
    String(s.count),
    '-f',
    'rawvideo',
    'pipe:1'
  );
  return args;
}

/** Isolated encode+mux stage for NVENC compatibility mode (reads raw yuv420p from pipe:0 + local WAV). */
export function velocityEncodePipeArgs(s, out, pixelFormat='yuv420p') {
  if(!['rgba','yuv420p'].includes(pixelFormat))throw Error('Formato de entrada inválido.');
  validateVelocity(s);
  const duration = s.count / s.fps;
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'rawvideo',
    '-pixel_format',
    pixelFormat,
    '-video_size',
    `${s.width}x${s.height}`,
    '-framerate',
    String(s.fps),
    '-i',
    'pipe:0',
    '-protocol_whitelist',
    'file,pipe',
    '-f',
    'wav',
    '-i',
    s.audio,
    '-filter_complex',
    `[1:a:0]apad,atrim=duration=${num(duration)},asetpts=PTS-STARTPTS[a]`,
    '-map',
    '0:v:0',
    '-map',
    '[a]',
    '-r',
    String(s.fps),
    '-fps_mode',
    'cfr',
    ...velocityCodecArgs(s),
    '-c:a',
    'aac',
    '-b:a',
    String(s.audioRate),
    '-frames:v',
    String(s.count),
    '-t',
    num(duration),
    '-movflags',
    '+faststart',
    out,
  ];
}
