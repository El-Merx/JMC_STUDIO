/**
 * JMC SMART ENGINE — Node HTTP & process bridge for local AI analysis, Audio-to-MIDI, Denoising, and Model Manager.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ModelManager, selectStemHardwarePolicy } from './model-manager.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const aiScript = path.join(here, 'ai_analysis.py');
const cleanEnv = () => ({ ...process.env, JMC_DESKTOP_TOKEN: '' });

export function resolvePythonExe() {
  if (process.env.JMC_PYTHON && fs.existsSync(process.env.JMC_PYTHON)) return process.env.JMC_PYTHON;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const venvPy = path.join(process.env.LOCALAPPDATA, 'JMCStudioAtlas', 'PythonVenv', 'Scripts', 'python.exe');
    if (fs.existsSync(venvPy)) return venvPy;
    return 'python';
  }
  return 'python3';
}

function runPython(args, { timeoutMs = 120000 } = {}) {
  const py = resolvePythonExe();
  return new Promise((resolve, reject) => {
    const child = spawn(py, [aiScript, ...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnv(),
    });
    let out = '';
    let err = '';
    let timed = false;
    const t = setTimeout(() => { timed = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', (e) => { clearTimeout(t); reject(e); });
    child.on('close', (code) => {
      clearTimeout(t);
      if (timed) return reject(new Error('SMART ENGINE Python timeout.'));
      const lines = out.trim().split(/\r?\n/).filter((l) => l.startsWith('{'));
      if (lines.length) {
        try {
          const parsed = JSON.parse(lines[lines.length - 1]);
          if (parsed.ok) return resolve(parsed);
          return reject(new Error(parsed.error || `SMART ENGINE error (code ${code})`));
        } catch { /* fallback */ }
      }
      reject(new Error(err.trim() || `SMART ENGINE exit ${code}`));
    });
  });
}

export async function analyzeAudioWav(wavPath) {
  return runPython(['analyze', '--in', wavPath]);
}

export async function convertAudioToMidi(wavPath, { mode = 'mono', bpm = 120, outMidiPath = null } = {}) {
  const args = ['audio-to-midi', '--in', wavPath, '--mode', mode, '--bpm', String(bpm)];
  if (outMidiPath) args.push('--out-midi', outMidiPath);
  return runPython(args);
}

export async function denoiseAudioWav(wavPath, outPath, { strength = 0.85 } = {}) {
  return runPython(['denoise', '--in', wavPath, '--out', outPath, '--strength', String(strength)]);
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req, maxBytes = 128 * 1024 * 1024) {
  let total = 0;
  const chunks = [];
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) {
      req.destroy();
      throw Object.assign(new Error('Archivo demasiado grande para SMART ENGINE.'), { statusCode: 413 });
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks, total);
}

export function smartEngineApi(options = {}) {
  const manager = new ModelManager(options.modelsDir);
  let active = 0;

  async function handle(req, res, url) {
    active++;
    try {
      const p = url.pathname;
      if (p === '/api/models' && req.method === 'GET') {
        return sendJson(res, 200, {
          modelsDir: manager.modelsDir,
          models: manager.listModels(),
          vramPolicyExample: selectStemHardwarePolicy({ vramMb: 3072, cudaAvailable: true }),
        });
      }
      if (p.startsWith('/api/models/') && p.endsWith('/verify') && req.method === 'POST') {
        const id = decodeURIComponent(p.slice('/api/models/'.length, -'/verify'.length));
        return sendJson(res, 200, manager.verifyModel(id));
      }
      if (p.startsWith('/api/models/') && req.method === 'DELETE') {
        const id = decodeURIComponent(p.slice('/api/models/'.length));
        return sendJson(res, 200, manager.removeModel(id));
      }
      if (p === '/api/smart/analyze' && req.method === 'POST') {
        const buf = await readBody(req);
        const dir = await mkdtemp(path.join(os.tmpdir(), 'jmc-smart-'));
        try {
          const wav = path.join(dir, 'in.wav');
          await writeFile(wav, buf);
          const result = await analyzeAudioWav(wav);
          return sendJson(res, 200, result);
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      }
      if (p === '/api/smart/audio-to-midi' && req.method === 'POST') {
        const mode = ['mono', 'poly', 'drums'].includes(url.searchParams.get('mode') || '') ? url.searchParams.get('mode') : 'mono';
        const bpm = Math.max(30, Math.min(300, Number(url.searchParams.get('bpm')) || 120));
        const wantMid = url.searchParams.get('format') === 'mid';
        const buf = await readBody(req);
        const dir = await mkdtemp(path.join(os.tmpdir(), 'jmc-midi-'));
        try {
          const wav = path.join(dir, 'in.wav');
          const mid = path.join(dir, 'out.mid');
          await writeFile(wav, buf);
          const result = await convertAudioToMidi(wav, { mode, bpm, outMidiPath: wantMid ? mid : null });
          if (wantMid) {
            const rawMid = await readFile(mid);
            res.writeHead(200, { 'Content-Type': 'audio/midi', 'Content-Length': rawMid.length, 'Cache-Control': 'no-store' });
            res.end(rawMid);
            return;
          }
          return sendJson(res, 200, result);
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      }
      if (p === '/api/smart/denoise' && req.method === 'POST') {
        const strength = Math.max(0, Math.min(1, Number(url.searchParams.get('strength')) || 0.85));
        const buf = await readBody(req);
        const dir = await mkdtemp(path.join(os.tmpdir(), 'jmc-denoise-'));
        try {
          const inp = path.join(dir, 'in.wav');
          const out = path.join(dir, 'out.wav');
          await writeFile(inp, buf);
          await denoiseAudioWav(inp, out, { strength });
          const cleanBuf = await readFile(out);
          res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': cleanBuf.length, 'Cache-Control': 'no-store' });
          res.end(cleanBuf);
          return;
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      }
      return sendJson(res, 404, { message: 'Ruta SMART ENGINE no disponible.' });
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { ok: false, message: String(e.message || e) });
    } finally {
      active--;
    }
  }

  return { handle, active: () => active > 0, manager };
}
