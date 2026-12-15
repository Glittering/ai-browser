import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { patchKasmVncViewer } = require('../docker/patch-kasmvnc-viewer.cjs');

const CONNECT = 'o.rfb.addEventListener("connect",o.connectFinished)';
const CLIPBOARD = 'o.rfb.addEventListener("clipboard",o.clipboardReceive)';
const tmpDirs = [];
function fixture(source = `${CONNECT},${CLIPBOARD}`) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kasmvnc-patch-'));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'ui-test.js'), source);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('KasmVNC standalone Viewer compatibility patch', () => {
  it('syncs remote clipboard text to the local system clipboard when seamless downlink is enabled', () => {
    const dir = fixture();
    patchKasmVncViewer(dir);
    const patched = fs.readFileSync(path.join(dir, 'assets', 'ui-test.js'), 'utf8');
    expect(patched).toContain('AI_BROWSER_STANDALONE_CLIPBOARD_DOWNLINK_V1');
    expect(patched).toContain('navigator.clipboard.writeText(e.detail.text)');
    expect(patched).toContain('o.rfb.clipboardDown&&o.rfb.clipboardSeamless');
    expect(patched).toContain('!Qt()');
  });

  it('refreshes the local clipboard on every macOS Command+V / Ctrl+V before sending remote paste', () => {
    const dir = fixture();
    patchKasmVncViewer(dir);
    const patched = fs.readFileSync(path.join(dir, 'assets', 'ui-test.js'), 'utf8');
    expect(patched).toContain('AI_BROWSER_MAC_PASTE_BRIDGE_V1');
    expect(patched).toContain('navigator.clipboard.readText()');
    expect(patched).toContain('e.metaKey||e.ctrlKey');
    expect(patched).toContain('o.rfb.clipboardPasteFrom(t)');
    expect(patched).toContain('o.rfb.sendKey(65507,"ControlLeft",true)');
    expect(patched).toContain('o.rfb.sendKey(118,"KeyV",true)');
    expect(patched).toContain('e.stopImmediatePropagation()');
  });

  it('is idempotent and rejects an unexpected upstream asset instead of silently drifting', () => {
    const dir = fixture();
    expect(patchKasmVncViewer(dir)).toBe(true);
    expect(patchKasmVncViewer(dir)).toBe(false);
    const bad = fixture('upstream asset changed');
    expect(() => patchKasmVncViewer(bad)).toThrow(/expected exactly one/);
  });
});
