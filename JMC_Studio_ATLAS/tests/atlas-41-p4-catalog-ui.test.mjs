import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVstCatalogManager, inventoryCandidates } from '../server/vst-catalog.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, '..');
const polySynthPath = path.join(rootDir, 'native', 'vst3', 'bundles', 'JMC_Reference_PolySynth.vst3');

test('Phase 4 CATALOG: Deep folders (>6), symlinks with loop guard, CLAP/DLL classification, and CSV/JSON inventory report', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'atlas-41-p4-cat-'));
  const catDir = await fs.mkdtemp(path.join(os.tmpdir(), 'atlas-41-p4-store-'));
  try {
    // Create nested folder at depth 9 (> old maxDepth=6!)
    const deepDir = path.join(tmpDir, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i');
    await fs.mkdir(deepDir, { recursive: true });
    const linkedVst3 = path.join(deepDir, 'Linked_PolySynth.vst3');
    await fs.symlink(polySynthPath, linkedVst3);

    // Create symlink loop to prove visitedDirs guard prevents infinite recursion
    const loopLink = path.join(deepDir, 'loop_to_root');
    await fs.symlink(tmpDir, loopLink);

    // Create diagnostic .clap and .dll files
    await fs.writeFile(path.join(tmpDir, 'SynthDemo.clap'), Buffer.from('CLAP_MOCK'));
    await fs.writeFile(path.join(tmpDir, 'LegacyVst2.dll'), Buffer.from('MZ\x90\x00'));

    const errors = [];
    const cands = inventoryCandidates([tmpDir], { includeDllDiagnostic: true, errorsOut: errors });
    assert.ok(cands.some((c) => c.format === 'VST3'), 'Deep symlinked VST3 beyond depth 6 MUST be discovered');
    assert.ok(cands.some((c) => c.format === 'CLAP'), 'CLAP plugin MUST be classified as CLAP');
    assert.ok(cands.some((c) => c.format === 'VST2_OR_DLL'), 'DLL plugin MUST be classified as VST2_OR_DLL');

    const mgr = createVstCatalogManager(catDir);
    mgr.addCustomRoot(tmpDir);
    const res = await mgr.scanAll({ roots: [tmpDir], forceFull: true });
    assert.equal(res.ok, true);
    assert.ok(res.summary.usableModules >= 1, 'Expected at least 1 usable VST3 module from jmc-vst3-scanner');
    assert.ok(res.summary.unsupportedModules >= 2, 'Expected CLAP + DLL classified as unsupported_format');

    const rep = mgr.getReport();
    assert.equal(rep.scanner, 'jmc-vst3-scanner');
    assert.ok(rep.formatBreakdown.VST3 >= 1);
    assert.ok(rep.formatBreakdown.CLAP >= 1);
    assert.ok(rep.formatBreakdown.VST2_OR_DLL >= 1);

    const csv = mgr.getReportCsv();
    assert.ok(csv.startsWith('name,format,arch,status,classCount,classes,reason\n'));
    assert.ok(csv.includes('CLAP'));
    assert.ok(csv.includes('VST2_OR_DLL'));
    assert.ok(csv.includes('VST3'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(catDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Phase 4 UI: MixerPanel has ZERO duplicate PluginBrowserDrawer mount (single JMC Browser in AtlasBrowserDock)', async () => {
  const mixerSrc = await fs.readFile(path.join(rootDir, 'src', 'components', 'MixerPanel.tsx'), 'utf8');
  assert.equal(mixerSrc.includes('<PluginBrowserDrawer'), false, 'MixerPanel MUST NOT render a duplicate PluginBrowserDrawer');
  assert.equal(mixerSrc.includes("from './PluginBrowserDrawer'"), false, 'MixerPanel MUST NOT import PluginBrowserDrawer');
});
