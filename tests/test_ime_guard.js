// tests/test_ime_guard.js — 输入法组合态按键归属判据（src/shared/ime_guard.cjs）
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ImeGuard = require('../src/shared/ime_guard.cjs');

function fakeTarget() {
  const listeners = {};
  return {
    listeners,
    addEventListener(type, fn, capture) {
      (listeners[type] || (listeners[type] = [])).push({ fn, capture: !!capture });
    },
    fire(type, ev) {
      for (const l of listeners[type] || []) l.fn(ev);
    },
  };
}

function keyEvent(init = {}) {
  return {
    key: 'Enter',
    keyCode: 13,
    isComposing: false,
    defaultPrevented: false,
    stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { this.stopped = true; },
    ...init,
  };
}

describe('IME 组合态判据（IME-1..5）', () => {
  it('IME-1: 事件自身标记 isComposing 或 keyCode 229 都算输入法按键', () => {
    expect(ImeGuard.isImeKeyEvent({ isComposing: true })).toBe(true);
    expect(ImeGuard.isImeKeyEvent({ keyCode: 229 })).toBe(true);
    expect(ImeGuard.isImeKeyEvent({ key: 'Enter', keyCode: 13, isComposing: false })).toBe(false);
    expect(ImeGuard.isImeKeyEvent(null)).toBe(false);
  });

  it('IME-2: 组合态从 start 到 end 后 50ms 内都算组合中，之后恢复普通按键', () => {
    let t = 1000;
    const g = ImeGuard.createImeGuard({ now: () => t });
    expect(g.isComposing(keyEvent())).toBe(false);
    g.start();
    expect(g.isComposing(keyEvent())).toBe(true);
    expect(g.isComposing(keyEvent({ isComposing: true }))).toBe(true);
    t = 1100;
    g.end();
    t = 1110;
    expect(g.isComposing(keyEvent()), 'compositionend 紧跟的 keydown 仍属同一次按键').toBe(true);
    t = 1100 + ImeGuard.COMPOSITION_END_GRACE_MS + 1;
    expect(g.isComposing(keyEvent())).toBe(false);
  });

  it('IME-3: 页面保护只吞组合态的 Enter/Escape，不改默认动作，也不碰其它键', () => {
    let t = 5000;
    const target = fakeTarget();
    const guard = ImeGuard.installPageImeGuard(target, { now: () => t });
    expect(guard).toBeTruthy();
    expect(target.listeners.keydown.every((l) => l.capture)).toBe(true);

    target.fire('compositionstart', {});
    const enter = keyEvent({ isComposing: true });
    target.fire('keydown', enter);
    expect(enter.stopped).toBe(true);
    expect(enter.defaultPrevented, '不能 preventDefault —— 输入法上屏要靠默认动作').toBe(false);

    const esc = keyEvent({ key: 'Escape', isComposing: true });
    target.fire('keydown', esc);
    expect(esc.stopped).toBe(true);

    const letter = keyEvent({ key: 'a', isComposing: true });
    target.fire('keydown', letter);
    expect(letter.stopped, '非 Enter/Escape 的组合态按键不归这里管').toBe(false);

    target.fire('compositionend', {});
    t += ImeGuard.COMPOSITION_END_GRACE_MS + 1;
    const normal = keyEvent();
    target.fire('keydown', normal);
    expect(normal.stopped, '组合结束后的普通回车必须放行').toBe(false);
  });

  it('IME-4: keyup/keypress 也按同一判据吞掉（避免站点在 keyup 上二次提交）', () => {
    let t = 9000;
    const target = fakeTarget();
    ImeGuard.installPageImeGuard(target, { now: () => t });
    target.fire('compositionstart', {});
    const up = keyEvent({ isComposing: true });
    target.fire('keyup', up);
    expect(up.stopped).toBe(true);
    const press = keyEvent({ isComposing: true });
    target.fire('keypress', press);
    expect(press.stopped).toBe(true);
  });

  it('IME-5: 没有 addEventListener 的环境安全返回 null', () => {
    expect(ImeGuard.installPageImeGuard(null)).toBe(null);
    expect(ImeGuard.installPageImeGuard({})).toBe(null);
  });
});
