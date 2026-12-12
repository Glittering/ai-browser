// Modal detection regression tests — regression for the B站 cover-crop modal
// that was silently dropped because it is position:fixed (offsetParent === null).
// @vitest-environment jsdom
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const htmlPath = resolve(__dirname, 'test_pages/basic_controls.html');
document.documentElement.innerHTML = readFileSync(htmlPath, 'utf-8');

let ns;
beforeAll(async () => {
  ns = (await import('../src/preload/extractor.cjs'))?.default;
});

// jsdom does not run real layout: getClientRects/getBoundingClientRect all return 0.
// Emulate a genuinely rendered (position:fixed) overlay/button by stubbing geometry,
// which fixes the case that regressed: a visible fixed overlay must NOT be skipped.
function stubRendered(el) {
  const rect = { width: 400, height: 300 };
  el.getClientRects = () => [rect];
  el.getBoundingClientRect = () => Object.assign({ x: 0, y: 0, left: 0, top: 0, right: 400, bottom: 300 }, rect);
  return el;
}

describe('extractPageContext() modal detection', () => {
  it('ME-001: detects a visible position:fixed modal with a confirm button', async () => {
    document.querySelectorAll('#repro-modal').forEach(e => e.remove());
    const m = document.createElement('div');
    m.id = 'repro-modal';
    // NOTE: class deliberately carries NO modal/dialog/popup/mask keyword except "mask"
    m.className = 'cover-crop-mask';
    m.style.position = 'fixed';
    m.style.left = '0'; m.style.top = '0'; m.style.width = '400px'; m.style.height = '300px';
    m.innerHTML = '<button type="button">确 定</button>';
    document.body.appendChild(m);
    stubRendered(m);

    const ctx = ns.extractPageContext();
    const btnText = JSON.stringify((ctx.modals || []).map(x => x.buttons));
    expect(btnText.replace(/\s/g, '')).toContain('确定');
    // ER-008 扩展（同一用例）：header 只认权威 DOM 来源 —— 无 aria-label /
    // aria-labelledby 时如实给 null，不从按钮文案猜。
    const rec = (ctx.modals || [])[0];
    expect(rec).toBeTruthy();
    expect(rec.header).toBeNull();
    // 有 aria-label 时如实透传（含空白裁剪）。
    m.setAttribute('aria-label', '  确认裁剪  ');
    const ctx2 = ns.extractPageContext();
    expect(ctx2.modals[0].header).toBe('确认裁剪');
    // aria-labelledby 解析到非空可访问名时同样有效。
    const lbl = document.createElement('span');
    lbl.id = 'repro-modal-lbl';
    lbl.textContent = '封面裁剪';
    document.body.appendChild(lbl);
    m.removeAttribute('aria-label');
    m.setAttribute('aria-labelledby', 'repro-modal-lbl');
    const ctx3 = ns.extractPageContext();
    expect(ctx3.modals[0].header).toBe('封面裁剪');
  });

  it('ME-002: does not report a hidden (display:none) modal', async () => {
    document.querySelectorAll('#repro-modal').forEach(e => e.remove());
    const m = document.createElement('div');
    m.id = 'repro-modal';
    m.className = 'modal';
    m.style.display = 'none';
    m.innerHTML = '<button>hidden confirm</button>';
    document.body.appendChild(m);
    m.setAttribute('aria-label', '隐藏弹窗');
    // do NOT stub geometry: it should be treated as hidden

    const ctx = ns.extractPageContext();
    const hasModal = (ctx.modals || []).some(x =>
      JSON.stringify(x.buttons).indexOf('hidden confirm') >= 0);
    expect(hasModal).toBe(false);
    // ER-008 扩展（同一用例）：隐藏的 modal 根本不出现在列表里 —— header
    // 字段的存在不改变可见性判据。
    expect((ctx.modals || []).some(x => x.header === '隐藏弹窗')).toBe(false);
  });
});