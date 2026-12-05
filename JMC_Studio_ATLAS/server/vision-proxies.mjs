// JMC VISION NATIVE: FFmpeg proxy generation (fast scrubbing/editing) + thumbnail extraction.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const win = process.platform === 'win32';
const cleanEnv = () => ({ ...process.env, JMC_DESKTOP_TOKEN: '' });

async function resolveFfmpeg() {
  if (process.env.JMC_FFMPEG) return process.env.JMC_FFMPEG;
  if (win && process.env.LOCALAPPDATA) {
    try {
      const cfg = JSON.parse(
        (await readFile(path.join(process.env.LOCALAPPDATA, 'JMCStudioAtlas', 'ffmpeg-config.json'), 'utf8')).replace(/^\uFEFF/, '')
      );
      if (cfg.ffmpeg) return cfg.ffmpeg;
    } catch { /* fallback */ }
  }
  return 'ffmpeg';
}

function runFf(exe, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: cleanEnv() });
    let err = '';
    let timed = false;
    const t = setTimeout(() => { timed = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', (e) => { clearTimeout(t); reject(e); });
    child.on('close', (code) => {
      clearTimeout(t);
      if (code === 0 && !timed) resolve();
      else reject(new Error(timed ? 'Proxy FFmpeg timeout.' : err.trim() || `FFmpeg exit ${code}`));
    });
  });
}

export function defaultProxyCacheDir() {
  if (process.env.JMC_PROXY_DIR) return process.env.JMC_PROXY_DIR;
  if (win && process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'JMCStudioAtlas', 'Proxies');
  return path.join(os.homedir(), '.jmc-studio-atlas', 'proxies');
}

/** Keep proxy cache within storage budget using oldest-mtime-first eviction. */
export async function pruneProxyCache(cacheDir = defaultProxyCacheDir(), maxBytes = 1024 * 1024 * 1024) {
  try {
    const names = await fs.promises.readdir(cacheDir);
    const entries = [];
    let total = 0;
    for (const name of names) {
      if (!name.startsWith('proxy-') && !name.startsWith('thumb-')) continue;
      const full = path.join(cacheDir, name);
      try {
        const s = await stat(full);
        if (s.isFile()) {
          total += s.size;
          entries.push({ full, size: s.size, mtimeMs: s.mtimeMs });
        }
      } catch { /* ignore transient */ }
    }
    if (total <= maxBytes) return { evicted: 0, totalBytes: total };
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let evicted = 0;
    for (const e of entries) {
      if (total <= maxBytes) break;
      await rm(e.full, { force: true }).catch(() => {});
      total -= e.size;
      evicted++;
    }
    return { evicted, totalBytes: total };
  } catch {
    return { evicted: 0, totalBytes: 0 };
  }
}

/** Generate a lightweight edit proxy (MP4 H.264 ultrafast, keyframe every 15 frames, max height 480 or 720). */
export async function generateVideoProxy(inputPath, { cacheDir = defaultProxyCacheDir(), maxHeight = 480, fps = 30, maxCacheBytes = 1024 * 1024 * 1024 } = {}) {
  const height = maxHeight === 720 ? 720 : 480;
  const st = await stat(inputPath);
  const key = createHash('sha256')
    .update(`${path.resolve(inputPath)}:${st.size}:${st.mtimeMs}:${height}:${fps}`)
    .digest('hex')
    .slice(0, 24);
  await mkdir(cacheDir, { recursive: true });
  const outPath = path.join(cacheDir, `proxy-${key}-${height}p.mp4`);
  if (fs.existsSync(outPath) && (await stat(outPath)).size > 100) {
    return { path: outPath, cached: true, maxHeight: height, fps };
  }
  const ff = await resolveFfmpeg();
  const tmpOut = `${outPath}.${randomUUID()}.tmp.mp4`;
  const threads = String(Math.max(2, Math.min(6, (os.cpus()?.length || 4) - 2)));
  try {
    await runFf(ff, [
      '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
      '-protocol_whitelist', 'file,pipe',
      '-i', inputPath,
      '-map', '0:v:0', '-an', '-sn', '-dn',
      '-vf', `scale=-2:'min(ih,${height})':flags=bilinear,fps=${fps}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-threads', threads,
      '-g', '15', '-bf', '0', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      tmpOut,
    ]);
    fs.renameSync(tmpOut, outPath);
    void pruneProxyCache(cacheDir, maxCacheBytes);
    return { path: outPath, cached: false, maxHeight: height, fps, bytes: (await stat(outPath)).size };
  } catch (e) {
    await rm(tmpOut, { force: true }).catch(() => {});
    throw e;
  }
}

/** Extract a JPEG thumbnail strip or single poster frame at `atSec`. */
export async function generateThumbnail(inputPath, { cacheDir = defaultProxyCacheDir(), atSec = 0.5, width = 320 } = {}) {
  const st = await stat(inputPath);
  const w = Math.max(64, Math.min(1280, Math.round(width)));
  const sec = Math.max(0, Number.isFinite(atSec) ? atSec : 0);
  const key = createHash('sha256')
    .update(`${path.resolve(inputPath)}:${st.size}:${st.mtimeMs}:${sec.toFixed(2)}:${w}`)
    .digest('hex')
    .slice(0, 24);
  await mkdir(cacheDir, { recursive: true });
  const outPath = path.join(cacheDir, `thumb-${key}.jpg`);
  if (fs.existsSync(outPath) && (await stat(outPath)).size > 100) {
    return { path: outPath, cached: true, width: w };
  }
  const ff = await resolveFfmpeg();
  const tmpOut = `${outPath}.${randomUUID()}.tmp.jpg`;
  try {
    await runFf(ff, [
      '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
      '-ss', sec.toFixed(3),
      '-protocol_whitelist', 'file,pipe',
      '-i', inputPath,
      '-frames:v', '1',
      '-vf', `scale=${w}:-2:flags=bicubic`,
      '-q:v', '4',
      tmpOut,
    ], 30000);
    fs.renameSync(tmpOut, outPath);
    return { path: outPath, cached: false, width: w, bytes: (await stat(outPath)).size };
  } finally {
    await rm(tmpOut, { force: true }).catch(() => {});
  }
}
