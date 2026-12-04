/**
 * LIVE-02 Acceptance Test — Isolated Per-Module VST3 Scanner & Persistent Multi-Folder Catalog.
 * Tests 100+ mixed candidates (legitimate reference bundles, Unicode/space subfolders, duplicates,
 * fake x86 PE32, .dll VST2 diagnostic, invalid bundle, and QA fault-plugin exclusion).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVstCatalogManager, inspectBinaryArch } from '../server/vst-catalog.mjs';
import { bundledPluginDir } from '../server/vst-host.mjs';

function writeFakePe(filePath, machineCode) {
  const buf = Buffer.alloc(128, 0);
  buf[0] = 0x4d; buf[1] = 0x5a; // MZ
  buf.writeUInt32LE(0x40, 0x3c); // PE offset
  buf[0x40] = 0x50; buf[0x41] = 0x45; // PE\0\0
  buf.writeUInt16LE(machineCode, 0x44);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

test('LIVE-02: 100+ mixed candidates scan isolates bad modules, classifies x86/VST2/invalid, caches incrementally, and persists across restart', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-vst-100-'));
  const scanRoot = path.join(tmp, 'Unidad D - VST Plugins Español');
  const catalogDir = path.join(tmp, 'catalog-state');
  fs.mkdirSync(scanRoot, { recursive: true });

  try {
    // 1. Copy legitimate reference VST3 bundles into subfolders with spaces & Unicode
    const bundlesDir = bundledPluginDir();
    const realBundles = fs
      .readdirSync(bundlesDir)
      .filter((f) => f.endsWith('.vst3') && !f.toLowerCase().includes('fault'));
    assert.ok(realBundles.length >= 2, 'Reference VST3 bundles must be compiled');
    for (const b of realBundles) {
      fs.cpSync(path.join(bundlesDir, b), path.join(scanRoot, 'Subcarpeta Vocal', b), { recursive: true });
    }

    // 2. Add 40 fake x86 (32-bit) .vst3 files (rejected_arch without spawning host!)
    for (let i = 0; i < 40; i++) {
      writeFakePe(path.join(scanRoot, 'Legacy32', `Plugin32_${i}.vst3`), 0x014c);
    }

    // 3. Add 40 fake VST2 .dll files (x64 & x86 — classified unsupported_format without loading!)
    for (let i = 0; i < 40; i++) {
      writeFakePe(path.join(scanRoot, 'VST2_Folder', `SynthVST2_${i}.dll`), i % 2 === 0 ? 0x8664 : 0x014c);
    }

    // 4. Add 20 invalid/empty .vst3 folders + corrupted x64 .vst3 (must NOT abort scan!)
    for (let i = 0; i < 18; i++) {
      fs.mkdirSync(path.join(scanRoot, 'Broken', `Empty_${i}.vst3`), { recursive: true });
    }
    writeFakePe(path.join(scanRoot, 'Broken', 'CorruptX64_0.vst3'), 0x8664);
    writeFakePe(path.join(scanRoot, 'Broken', 'CorruptX64_1.vst3'), 0x8664);

    // 5. Verify inspectBinaryArch directly
    assert.equal(inspectBinaryArch(path.join(scanRoot, 'Legacy32', 'Plugin32_0.vst3')), 'x86');
    assert.equal(inspectBinaryArch(path.join(scanRoot, 'VST2_Folder', 'SynthVST2_0.dll')), 'x64');

    // 6. Run first isolated scan over 102+ mixed candidates
    const prevAllow = process.env.JMC_ALLOW_FAULT_PLUGIN;
    process.env.JMC_ALLOW_FAULT_PLUGIN = '0';
    try {
      const mgr1 = createVstCatalogManager(catalogDir);
      mgr1.addCustomRoot(scanRoot);
      const res1 = await mgr1.scanAll({ roots: [scanRoot], forceFull: true, timeoutMs: 6000 });

      assert.ok(res1.summary.foundModules >= 102, `Expected >=102 modules, got ${res1.summary.foundModules}`);
      assert.equal(res1.summary.usableModules, realBundles.length, 'All legitimate VST3 bundles must succeed despite 100 broken/x86/VST2 neighbors');
      assert.equal(res1.summary.unsupportedModules, 40, 'All 40 .dll VST2 candidates must be explicitly classified as unsupported_format');
      assert.equal(res1.summary.rejectedModules, 60, '40 x86 + 18 invalid + 2 corrupt = 60 rejected modules');
      assert.ok(!res1.catalog.some((m) => m.path.toLowerCase().includes('fault_test_plugin')), 'QA fault plugin must stay hidden');

      // 7. Incremental rescan must hit cache for unchanged modules
      const res2 = await mgr1.scanAll({ roots: [scanRoot], forceFull: false, timeoutMs: 6000 });
      assert.ok(res2.summary.skippedCached >= 100, `Expected incremental cache hits >=100, got ${res2.summary.skippedCached}`);

      // 8. Favorite + Persistence across manager restart
      const firstClass = res1.plugins[0].classes[0];
      mgr1.toggleFavorite(firstClass.uid || firstClass.name);
      const mgr2 = createVstCatalogManager(catalogDir);
      const reloaded = mgr2.getCatalog();
      assert.ok(reloaded.customRoots.includes(fs.realpathSync(scanRoot)), 'Custom root must persist across restart');
      assert.ok(reloaded.favorites.includes(firstClass.uid || firstClass.name), 'Favorite must persist across restart');
      assert.ok(reloaded.summary.usableModules >= realBundles.length, 'Usable catalog must persist across restart');

      // 9. Sanitized audit report contains no personal root directory leakage
      const rep = mgr2.getReport();
      assert.ok(rep.modules.length >= 102);
      assert.ok(!JSON.stringify(rep).includes(tmp), 'Audit report must not leak absolute personal paths');
    } finally {
      if (prevAllow === undefined) delete process.env.JMC_ALLOW_FAULT_PLUGIN;
      else process.env.JMC_ALLOW_FAULT_PLUGIN = prevAllow;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Disabled recursive VST roots survive restart and can be removed without deleting plugins', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jmc-vst-root-'));
  const scanRoot = path.join(tmp, 'plugins');
  const plugin = path.join(scanRoot, 'Nested', 'Legacy32.vst3');
  const catalogDir = path.join(tmp, 'catalog');
  try {
    writeFakePe(plugin, 0x014c);
    let catalog = createVstCatalogManager(catalogDir);
    const root = catalog.addCustomRoot(scanRoot);
    const first = await catalog.scanAll({ roots: [root] });
    assert.equal(first.catalog.filter(module => module.path === plugin).length, 1);
    catalog.setCustomRootEnabled(root, false);
    catalog = createVstCatalogManager(catalogDir);
    assert.ok(catalog.getCatalog().disabledRoots.includes(root));
    assert.ok(!catalog.allRoots().includes(root));
    assert.ok(catalog.allRoots({ includeDisabled: true }).includes(root));
    assert.ok(!catalog.getCatalog().catalog.some(module => module.path === plugin));
    catalog.setCustomRootEnabled(root, true);
    assert.ok(catalog.getCatalog().catalog.some(module => module.path === plugin));
    catalog.removeCustomRoot(root);
    assert.ok(!catalog.getCatalog().catalog.some(module => module.path === plugin));
    assert.ok(fs.existsSync(plugin));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
