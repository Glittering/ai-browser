// tests/test_pm_canvas_module.js — S3a：从 page_manager 拆出的 canvas 协作者
// 模块方法以 `this = PageManager 实例` 调用（经 Object.assign 挂到原型），
// 这里用最小 this 替身直接驱动，钉住从 page_manager 搬出来后的行为。
import { describe, it, expect, afterEach } from 'vitest';
import { canvasMethods } from '../src/main/pm_canvas.js';

function makeCtx(over = {}) {
  const calls = { list: [], read: [], clear: [], setMode: [] };
  return {
    // 生产里所有方法挂在同一个 PageManager 原型上；替身也沿用同一对象作为 this。
    ...canvasMethods,
    calls,
    _canvasHookForced: new Set(),
    activeTab: 7,
    canvasMonitor: {
      list(tid) { calls.list.push(tid); return { hook_installed: false, retention: {}, warnings: [] }; },
      read(tid, opts) { calls.read.push([tid, opts]); return { ok: true }; },
      setMode(tid, mode) { calls.setMode.push([tid, mode]); return mode || 'semantic'; },
      clear(tid) { calls.clear.push(tid); },
      markHook() {},
    },
    ...over,
  };
}

describe('S3a pm_canvas', () => {
  afterEach(() => { delete process.env.AI_BROWSER_CANVAS_HOOK; delete process.env.AI_BROWSER_FOCUS; });

  it('_canvasHookWanted：被 canvas_configure 点名的 tab 恒命中；否则按 AI_BROWSER_CANVAS_HOOK 的 host 列表', () => {
    const ctx = makeCtx();
    ctx._canvasHookForced.add(3);
    expect(canvasMethods._canvasHookWanted.call(ctx, 3, 'https://example.com/')).toBe(true);
    process.env.AI_BROWSER_CANVAS_HOOK = 'game.example.com';
    expect(canvasMethods._canvasHookWanted.call(ctx, 4, 'https://game.example.com/x')).toBe(true);
    expect(canvasMethods._canvasHookWanted.call(ctx, 4, 'https://other.example.com/')).toBe(false);
    expect(canvasMethods._canvasHookWanted.call(ctx, 4, 'not a url')).toBe(false);
  });

  it('canvasList / canvasRead 省略 tabId 时落到 activeTab；显式 tabId 不被覆盖', () => {
    const ctx = makeCtx();
    canvasMethods.canvasList.call(ctx);
    canvasMethods.canvasRead.call(ctx, 9, { mode: 'x' });
    canvasMethods.canvasList.call(ctx, 5);
    expect(ctx.calls.list).toEqual([7, 5]);
    expect(ctx.calls.read).toEqual([[9, { mode: 'x' }]]);
  });

  it('canvasConfigure：无 view 时仍设置 mode/clear 并如实回报未装 hook', async () => {
    const ctx = makeCtx({ _getView: () => null });
    const r = await canvasMethods.canvasConfigure.call(ctx, 4, { mode: 'semantic', clear: true });
    expect(ctx.calls.setMode).toEqual([[4, 'semantic']]);
    expect(ctx.calls.clear).toEqual([4]);
    expect(ctx.calls.list).toEqual([4]);
    expect(r).toMatchObject({
      mode: 'semantic',
      hook_installed: false,
      effective: 'immediate_future_calls',
      past_content_recovered: false,
      reload_required_for_complete_history: true,
    });
  });

  it('canvasConfigure：有 view 时把 tab 记进 _canvasHookForced 并调用 _ensureCanvasHook', async () => {
    const hooked = [];
    const ctx = makeCtx({
      _getView: () => ({ webContents: { reload() {} } }),
      _ensureCanvasHook: async (tid, view) => { hooked.push([tid, !!view]); return true; },
    });
    await canvasMethods.canvasConfigure.call(ctx, undefined, {});
    expect(ctx.calls.setMode).toEqual([[7, undefined]]);
    expect(hooked).toEqual([[7, true]]);
    expect(ctx._canvasHookForced.has(7)).toBe(true);
  });
});
