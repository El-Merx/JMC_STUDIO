import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP_DIR = path.resolve(import.meta.dirname, '..');

test('3.4.0 WorkspaceLayoutManager defines clean defaults and prevents duplicate inspectors', () => {
  const src = fs.readFileSync(path.join(APP_DIR, 'src/utils/workspaceLayout.ts'), 'utf8');
  assert.match(src, /jmc\.atlas\.workspaceLayouts\.v340/);
  assert.match(src, /record:\s*\{[\s\S]*?allowInspector:\s*false/);
  assert.match(src, /mix:\s*\{[\s\S]*?allowBrowser:\s*false[\s\S]*?allowInspector:\s*false[\s\S]*?allowDock:\s*false/);
  assert.match(src, /export:\s*\{[\s\S]*?allowBrowser:\s*false[\s\S]*?allowInspector:\s*false[\s\S]*?allowDock:\s*false/);
  assert.match(src, /home:\s*\{[\s\S]*?defaults:\s*\{\s*browser:\s*false,\s*inspector:\s*false,\s*dock:\s*false\s*\}/);
});

test('3.4.0 CSS enforces horizontal flex-direction:row on atlas-shell-body and preserves .jmc-workarea inside atlas-shell-main', () => {
  const css = fs.readFileSync(path.join(APP_DIR, 'src/index.css'), 'utf8');
  assert.match(css, /\.jmc-workspace-layout\s+\.atlas-shell-body\{[^}]*display:flex!important;flex-direction:row!important/);
  assert.match(css, /\.jmc-workspace-layout\s+\.atlas-shell-main>+\.jmc-workarea/);
});

test('3.4.0 closed docks return null (0px reserved) and bottom dock uses adaptive clamp height', () => {
  const browser = fs.readFileSync(path.join(APP_DIR, 'src/components/AtlasBrowserDock.tsx'), 'utf8');
  const inspector = fs.readFileSync(path.join(APP_DIR, 'src/components/AtlasSmartInspector.tsx'), 'utf8');
  const bottom = fs.readFileSync(path.join(APP_DIR, 'src/components/AtlasBottomDock.tsx'), 'utf8');
  assert.match(browser, /if\s*\(!open\)\s*return\s+null;/);
  assert.match(inspector, /if\s*\(!open\)\s*return\s+null;/);
  assert.match(bottom, /if\s*\(!open\)\s*return\s+null;/);
  assert.match(bottom, /clamp\(160px,28vh,260px\)/);
  assert.doesNotMatch(bottom, /\bh-\[220px\]/);
});
