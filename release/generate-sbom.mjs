#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const appDir = path.join(root, 'JMC_Studio_ATLAS');

const pkgLock = JSON.parse(fs.readFileSync(path.join(appDir, 'package-lock.json'), 'utf8'));
const runtimeLock = JSON.parse(fs.readFileSync(path.join(here, 'runtime-lock.json'), 'utf8'));

function convertIntegrityToHashes(integrity) {
  if (!integrity || typeof integrity !== 'string') return [];
  const out = [];
  for (const token of integrity.trim().split(/\s+/)) {
    const idx = token.indexOf('-');
    if (idx <= 0) continue;
    const alg = token.slice(0, idx).toUpperCase().replace('SHA', 'SHA-');
    const hex = Buffer.from(token.slice(idx + 1), 'base64').toString('hex');
    if (['SHA-256', 'SHA-384', 'SHA-512'].includes(alg) && hex.length > 0) {
      out.push({ alg, content: hex });
    }
  }
  return out;
}

const components = [];

// 1. Native & Bundled Runtimes
components.push({
  type: 'application',
  'bom-ref': `pkg:generic/electron@${runtimeLock.electron}?arch=x64&os=win32`,
  name: 'electron',
  version: runtimeLock.electron,
  purl: `pkg:generic/electron@${runtimeLock.electron}?arch=x64&os=win32`,
  hashes: runtimeLock.electronSha256 ? [{ alg: 'SHA-256', content: runtimeLock.electronSha256 }] : [],
  licenses: [{ license: { id: 'MIT' } }],
});

for (const ff of runtimeLock.ffmpeg || []) {
  components.push({
    type: 'application',
    'bom-ref': `pkg:generic/ffmpeg-gyan-full@${ff.version}?arch=x64&os=win32`,
    name: 'ffmpeg-gyan-full_build',
    version: ff.version,
    purl: `pkg:generic/ffmpeg-gyan-full@${ff.version}?arch=x64&os=win32`,
    hashes: ff.sha256 ? [{ alg: 'SHA-256', content: ff.sha256 }] : [],
    licenses: [{ license: { id: ff.license || 'GPL-3.0-or-later' } }],
    description: 'Out-of-process CLI media decoder/encoder (separate executable, no static/dynamic linking).',
  });
}

if (runtimeLock.vst3Pluginterfaces) {
  const v = runtimeLock.vst3Pluginterfaces;
  components.push({
    type: 'library',
    'bom-ref': `pkg:github/steinbergmedia/vst3_pluginterfaces@${v.version}`,
    name: 'vst3_pluginterfaces',
    version: v.version,
    purl: `pkg:github/steinbergmedia/vst3_pluginterfaces@${v.version}`,
    licenses: [{ license: { id: v.license || 'MIT' } }],
    properties: [{ name: 'git:commit', value: v.commit }],
  });
}

components.push({
  type: 'framework',
  'bom-ref': `pkg:golang/stdlib@${runtimeLock.go}`,
  name: 'go-stdlib-runtime',
  version: runtimeLock.go,
  purl: `pkg:golang/stdlib@${runtimeLock.go}`,
  licenses: [{ license: { id: 'BSD-3-Clause' } }],
});

// 2. Optional Smart Engine Runtimes (loaded on-demand with user consent)
for (const opt of [
  { name: 'fluidsynth', version: '2.6.3', license: 'LGPL-2.1-or-later', scope: 'optional' },
  { name: 'torch-cpu', version: '2.6.0', license: 'BSD-3-Clause', scope: 'optional' },
  { name: 'mido', version: '1.3.3', license: 'MIT', scope: 'optional' },
  { name: 'soundfile', version: '0.12.1', license: 'BSD-3-Clause', scope: 'optional' },
  { name: 'beat-this', version: '1.1.0', license: 'MIT', scope: 'optional' },
]) {
  components.push({
    type: 'library',
    scope: opt.scope,
    'bom-ref': `pkg:pypi/${opt.name}@${opt.version}`,
    name: opt.name,
    version: opt.version,
    purl: `pkg:pypi/${opt.name}@${opt.version}`,
    licenses: [{ license: { id: opt.license } }],
  });
}

// 3. Locked npm packages from package-lock.json
const packages = pkgLock.packages || {};
for (const [pkgPath, info] of Object.entries(packages)) {
  if (!pkgPath || !pkgPath.startsWith('node_modules/') || !info.version) continue;
  const name = pkgPath.replace(/^.*node_modules\//, '');
  const scope = info.dev ? 'excluded' : 'required';
  const purl = name.startsWith('@')
    ? `pkg:npm/${encodeURIComponent(name.split('/')[0])}/${name.split('/')[1]}@${info.version}`
    : `pkg:npm/${name}@${info.version}`;
  components.push({
    type: 'library',
    scope,
    'bom-ref': `${purl}#${pkgPath}`,
    name,
    version: info.version,
    purl,
    hashes: convertIntegrityToHashes(info.integrity),
    licenses: info.license ? [{ license: { expression: String(info.license) } }] : [],
  });
}

components.sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref']));

const serialSeed = createHash('sha256')
  .update(JSON.stringify({ version: '3.2.1', components: components.map((c) => c['bom-ref']) }))
  .digest('hex');
const deterministicUuid = `${serialSeed.slice(0, 8)}-${serialSeed.slice(8, 12)}-4${serialSeed.slice(13, 16)}-a${serialSeed.slice(17, 20)}-${serialSeed.slice(20, 32)}`;

const sbom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  serialNumber: `urn:uuid:${deterministicUuid}`,
  version: 1,
  metadata: {
    component: {
      type: 'application',
      'bom-ref': 'pkg:generic/jmc-studio-atlas@3.2.1',
      name: 'JMC Studio ATLAS',
      version: '3.2.1',
    },
    tools: [{ vendor: 'JMC Studio', name: 'atlas-sbom-generator', version: '3.2.1' }],
  },
  components,
};

const outArg = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'SBOM.cdx.json');
fs.mkdirSync(path.dirname(outArg), { recursive: true });
fs.writeFileSync(outArg, JSON.stringify(sbom, null, 2) + '\n', 'utf8');
console.log(`SBOM CycloneDX 1.5 generado: ${outArg} (${components.length} componentes)`);
