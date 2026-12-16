// tests/test_pm_paint_module.js — S3c：从 page_manager 拆出的重绘/白屏自检协作者
import { describe, it, expect } from 'vitest';
import { paintMethods, PAINT_DOM_JS } from '../src/main/pm_paint.js';

describe('S3c pm_paint', () => {
  it('_forceRepaint：soft 只 invalidate + 计数；hard 额外做 1px 微调；不在 tabs 里的 view 返回 false', () => {
    let invalidated = 0;
    const boundsCalls = [];
    const view = {
      getBounds: () => ({ x: 0, y: 0, width: 100, height: 50 }),
      setBounds: (b) => { boundsCalls.push(b.width); },
      webContents: { isDestroyed: () => false, invalidate: () => { invalidated += 1; } },
    };
    const ctx = { ...paintMethods, tabs: new Map([[3, view]]) };

    expect(paintMethods._forceRepaint.call(ctx, view)).toBe(true);
    expect(invalidated).toBe(1);
    expect(boundsCalls).toEqual([]);
    expect(ctx._repaintCount).toBe(1);

    expect(paintMethods._forceRepaint.call(ctx, { webContents: { invalidate() {} } })).toBe(false);

    expect(paintMethods._forceRepaint.call(ctx, view, { hard: true })).toBe(true);
    expect(boundsCalls).toEqual([101, 100]);
    expect(ctx._hardRepaintCount).toBe(1);
  });

  it('_tabIdOfView 按对象身份反查 tabId', () => {
    const v = { name: 'v' };
    const ctx = { tabs: new Map([[1, {}], [7, v]]) };
    expect(paintMethods._tabIdOfView.call(ctx, v)).toBe(7);
    expect(paintMethods._tabIdOfView.call(ctx, {})).toBeNull();
  });

  it('_paintProblem：正常/未就绪/没看到画面不进 list_tabs；真白屏只回摘要', () => {
    const ctx = {
      _paintState: new Map([
        [1, { verdict: 'ok', blank: false }],
        [2, { verdict: 'not-ready', blank: false }],
        [3, { verdict: 'no-frame', blank: false }],
        [4, { verdict: 'blank', blank: true, reason: 'white', action: 'reload' }],
      ]),
    };
    expect(paintMethods._paintProblem.call(ctx, 1)).toBeNull();
    expect(paintMethods._paintProblem.call(ctx, 2)).toBeNull();
    expect(paintMethods._paintProblem.call(ctx, 3)).toBeNull();
    expect(paintMethods._paintProblem.call(ctx, 4)).toEqual({ blank: true, verdict: 'blank', reason: 'white', action: 'reload' });
    expect(paintMethods._paintProblem.call(ctx, 9)).toBeNull();
  });

  it('PAINT_DOM_JS 是页面内自述事实的表达式（文字量/节点头数/视口/DPR）', () => {
    expect(typeof PAINT_DOM_JS).toBe('string');
    expect(PAINT_DOM_JS).toContain('window.innerWidth');
    expect(PAINT_DOM_JS).toContain('devicePixelRatio');
    expect(PAINT_DOM_JS).toContain('document.readyState');
  });
});
