import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP_DIR = path.resolve(import.meta.dirname, '..');

test('Canvas preserves contextual inspectors and legacy Rack destination compatibility', () => {
  const src = fs.readFileSync(path.join(APP_DIR, 'src/utils/workspaceLayout.ts'), 'utf8');
  assert.match(src, /jmc\.atlas\.workspaceLayouts\.v351/);
  assert.match(src, /record:\s*\{[^}]*inspector:\s*false/);
  assert.match(src, /piano:\s*\{[\s\S]*?allowInspector:\s*true/);
  assert.match(src, /rack:\s*\{[\s\S]*?allowDock:\s*false/);
  assert.match(src, /mix:\s*\{[\s\S]*?allowBrowser:\s*true[\s\S]*?allowInspector:\s*true/);
  assert.match(src, /system:\s*\{[\s\S]*?defaults:\s*\{\s*browser:\s*false,\s*inspector:\s*false,\s*dock:\s*false\s*\}/);
  assert.match(src, /home:\s*\{[\s\S]*?defaults:\s*\{\s*browser:\s*false,\s*inspector:\s*false,\s*dock:\s*false\s*\}/);
});

test('3.5.0 CSS enforces Precision Shell grid, exact 36/52/56/184/28px metrics, and horizontal atlas-shell-body', () => {
  const css = fs.readFileSync(path.join(APP_DIR, 'src/index.css'), 'utf8');
  assert.match(css, /@import\s+"\.\/styles\/atlas-tokens\.css";/);
  assert.match(css, /\.atlas-title-bar\{height:36px;/);
  assert.match(css, /\.atlas-transport-bar\{height:52px;/);
  assert.match(css, /\[data-sidebar="expanded"\]\{--atlas-sidebar-w:184px;\}/);
  assert.match(css, /\[data-sidebar="collapsed"\]\{--atlas-sidebar-w:56px;\}/);
  assert.match(css, /\.atlas-status-bar\{[^}]*height:28px;/);
  assert.match(css, /\.atlas-shell-body\{grid-column:2!important;grid-row:2!important;display:flex!important;flex-direction:row!important/);
});

test('3.5.0 Design System tokens define all 15 mandatory Precision Workspace hex colors', () => {
  const tokens = fs.readFileSync(path.join(APP_DIR, 'src/styles/atlas-tokens.css'), 'utf8');
  const required = [
    '#101319', '#161A21', '#1C212A', '#242B35', '#2B3440', '#303742',
    '#52D9C7', '#EDF1F7', '#A7B2C2', '#788596', '#EF535F', '#70A5F5',
    '#63C68C', '#E9B75B', '#AB91E8',
  ];
  for (const hex of required) {
    assert.ok(tokens.includes(hex), `Missing mandatory Precision Workspace token ${hex}`);
  }
});

test('3.5.0 SIGNAL CONSOLE enforces 96px standard, 76px compact, 116px Master, 4-stage Smart Session, and 10-section System Center', () => {
  const css = fs.readFileSync(path.join(APP_DIR, 'src/index.css'), 'utf8');
  assert.match(css, /\[data-console-density="standard"\][^{]*\{width:96px!important/);
  assert.match(css, /\[data-console-density="compact"\][^{]*\{width:76px!important/);
  assert.match(css, /\.signal-master-strip\{[^}]*width:116px!important/);

  const refPanel = fs.readFileSync(path.join(APP_DIR, 'src/components/ReferencePanel.tsx'), 'utf8');
  assert.match(refPanel, /Importar[\s\S]*?Analizar[\s\S]*?Revisar[\s\S]*?Integrar/);

  const sysWs = fs.readFileSync(path.join(APP_DIR, 'src/components/SystemWorkspace.tsx'), 'utf8');
  for (const id of ['audio', 'midi', 'video', 'plugins', 'storage', 'performance', 'diagnostics', 'appearance', 'updates', 'version']) {
    assert.ok(sysWs.includes(`id: '${id}'`), `SystemWorkspace missing section ${id}`);
  }
});

test('3.5.0 closed docks return null (0px reserved) and bottom dock uses adaptive clamp height', () => {
  const browser = fs.readFileSync(path.join(APP_DIR, 'src/components/AtlasBrowserDock.tsx'), 'utf8');
  const inspector = fs.readFileSync(path.join(APP_DIR, 'src/components/AtlasSmartInspector.tsx'), 'utf8');
  const bottom = fs.readFileSync(path.join(APP_DIR, 'src/components/AtlasBottomDock.tsx'), 'utf8');
  assert.match(browser, /if\s*\(!open\)\s*return\s+null;/);
  assert.match(inspector, /if\s*\(!open\)\s*return\s+null;/);
  assert.match(bottom, /if\s*\(!open\)\s*return\s+null;/);
  assert.match(bottom, /clamp\(160px,28vh,260px\)/);
});

test('Approved Canvas reference has no dedicated Rack or Export page in the sidebar', () => {
  const src=fs.readFileSync(path.join(APP_DIR,'src/components/TopTransportBar.tsx'),'utf8');
  const html=fs.readFileSync(path.resolve(APP_DIR,'../docs/canvas-v5/reference/ATLAS_Canvas_V5.html'),'utf8');
  const nav=html.match(/<nav class="rail" id="rail">([\s\S]*?)<\/nav>/)[1];
  const ref=[...nav.matchAll(/data-go="([^"]+)"/g)].map(m=>({canvas:'record',arrange:'edit'}[m[1]]??m[1]));
  const actual=[...src.match(/const WORKSPACE_NAV:[\s\S]*?= \[([\s\S]*?)\];/)[1].matchAll(/id: '([^']+)'/g)].map(m=>m[1]);
  assert.deepEqual(actual,ref);
  assert.ok(!actual.includes('rack')&&!actual.includes('export'));
  const app=fs.readFileSync(path.join(APP_DIR,'src/App.tsx'),'utf8');
  assert.ok(app.includes('onOpenRack={openContextRack}'));
  assert.ok(!app.includes("rackOnly={workspace==='rack'}"));
});
