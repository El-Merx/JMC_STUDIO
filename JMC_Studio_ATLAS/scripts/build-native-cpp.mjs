// Builds the C++17 native components (jmc-audio-engine + jmc-vst3-scanner via MSVC x64 on Windows, plus reference VST3 bundles).
// Usage: node scripts/build-native-cpp.mjs [--if-missing] [--cross-win]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nativeDir = path.join(root, 'native');
const isWin = process.platform === 'win32';
const ifMissing = process.argv.includes('--if-missing');
const crossWin = process.argv.includes('--cross-win');
const exe = (n) => (isWin || crossWin ? `${n}.exe` : n);

if (ifMissing && !crossWin && fs.existsSync(path.join(nativeDir, 'bin', exe('jmc-vst3-host')))
  && fs.existsSync(path.join(nativeDir, 'vst3', 'bundles', 'JMC_Reference_ChannelFX.vst3'))
  && fs.existsSync(path.join(nativeDir, 'vst3', 'test-bundles', 'JMC_Latency_Test_Plugin.vst3'))
  && fs.existsSync(path.join(nativeDir, 'bin', exe('jmc-signal-engine')))
  && fs.existsSync(path.join(nativeDir, 'bin', exe('jmc-vst3-scanner')))
  && fs.existsSync(path.join(nativeDir, 'bin', exe('jmc-audio-engine')))
  && (!isWin || fs.existsSync(path.join(nativeDir, 'bin', exe('jmc-video-compositor'))))) {
  process.exit(0);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.status !== 0) { console.error(`[build-native-cpp] fallo: ${cmd} ${args.join(' ')}`); process.exit(r.status || 1); }
}

const jobs = String(Math.max(1, Math.min(8, (await import('node:os')).availableParallelism())));
for (const comp of ['vst3', 'signal', 'engine']) {
  const src = path.join(nativeDir, comp);
  if (!fs.existsSync(path.join(src, 'CMakeLists.txt'))) continue;
  const build = path.join(src, crossWin ? 'build-win' : 'build');
  const cfg = ['-S', src, '-B', build];
  if (crossWin) {
    cfg.push('-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_SYSTEM_NAME=Windows',
      '-DCMAKE_C_COMPILER=x86_64-w64-mingw32-gcc',
      '-DCMAKE_CXX_COMPILER=x86_64-w64-mingw32-g++',
      `-DJMC_OUT=${path.join(nativeDir, 'bin-win')}`);
  } else if (isWin) {
    if (comp === 'engine') {
      // ATLAS 4.0 Phase 10: Compile unified audio engine + VST3 scanner with MSVC x64
      // Let CMake auto-detect the installed Visual Studio MSVC x64 instance (VS 2022/2025/2026)
      const gen = process.env.JMC_ENGINE_GENERATOR || '';
      if (gen) {
        cfg.push('-G', gen);
        if (gen.includes('Visual Studio')) cfg.push('-A', 'x64');
        else cfg.push('-DCMAKE_BUILD_TYPE=Release');
      } else {
        cfg.push('-A', 'x64');
      }
    } else {
      cfg.push('-DCMAKE_BUILD_TYPE=Release', '-G', process.env.JMC_CMAKE_GENERATOR || 'MinGW Makefiles');
    }
  } else {
    cfg.push('-DCMAKE_BUILD_TYPE=Release');
  }
  run('cmake', cfg);
  const buildArgs = ['--build', build, '--config', 'Release', '-j', jobs];
  if (comp === 'engine') {
    buildArgs.push('--target', 'jmc-vst3-scanner', 'jmc-vst3-unified-test', 'jmc-audio-engine');
    if(isWin&&!crossWin)buildArgs.push('jmc-video-compositor');
  }
  run('cmake', buildArgs);
}
console.log('[build-native-cpp] OK');
