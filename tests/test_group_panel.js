// tests/test_group_panel.js — 标签组视图的判据（几何 / 条目 / 开关决策）。
//
// 为什么这些必须是纯函数单测：浮层的毛病全是"看起来没问题、用起来很别扭"那种 ——
// 贴出窗口外、鼠标一过路就弹、点一下反而收起了页面。人肉验证一次就过去了，
// 之后谁改布局都不会知道它坏了。
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const GP = require('../src/shared/group_panel.cjs');

const t = (id, group, extra = {}) => ({
  id, group, title: 'T' + id, url: 'https://example.com/' + id, active: false, ...extra,
});

describe('GP 条目：这一组到底有哪几页', () => {
  it('GP-1 只取该组的页，保持标签栏顺序，带出 active', () => {
    const tabs = [t(1, 'human', { active: true }), t(2, 'agent:a'), t(3, 'agent:a', { active: true }), t(4, 'agent:b')];
    const items = GP.itemsForGroup(tabs, 'agent:a');
    expect(items.map((i) => i.id)).toEqual([2, 3]);
    expect(items[1].active).toBe(true);
    expect(items[0].active).toBe(false);
  });

  it('GP-2 没有标题就退回 URL，都没有才叫 New Tab（视图里不能出现空白行）', () => {
    const items = GP.itemsForGroup([
      { id: 1, group: 'agent:a', title: '', url: 'https://example.com/x' },
      { id: 2, group: 'agent:a', title: '', url: '' },
    ], 'agent:a');
    expect(items[0].title).toBe('https://example.com/x');
    expect(items[1].title).toBe('New Tab');
  });

  it('GP-3 组的元信息取自组内第一页；组不存在时给出安全默认', () => {
    const tabs = [t(1, 'agent:a', { group_label: 'Claude', group_color: '#7c6cf0', group_limit: 8 })];
    expect(GP.groupMeta(tabs, 'agent:a')).toMatchObject({ label: 'Claude', color: '#7c6cf0', limit: 8 });
    expect(GP.groupMeta(tabs, 'agent:zzz')).toMatchObject({ id: 'agent:zzz', color: null, limit: null });
  });
});

describe('GP 几何：悬停面板只决定贴在哪、多宽、最高多少', () => {
  it('GP-4 竖列表：宽度是首选值（放得下就用它），顶边紧贴标签行下沿', () => {
    const a = GP.panelSize({ mode: 'list', anchorLeft: 100, windowWidth: 1200, windowHeight: 800 });
    expect(a.width).toBe(GP.LIST_W);
    expect(a.y).toBe(GP.TOP);
    expect(a.y).toBe(40);                 // 不是 84：中间不能隔一条工具栏
    expect(a.x).toBe(100);
    expect(a.max_h).toBe(800 - GP.TOP - GP.EDGE);
  });

  it('GP-5 单页预览：宽度是预览宽；高度只是估算，夹在窗口内', () => {
    const s = GP.panelSize({ mode: 'tab', anchorLeft: 0, anchorTop: 120, windowWidth: 1200, windowHeight: 800, est: 600 });
    expect(s.width).toBe(GP.PREVIEW_W);
    expect(s.y).toBe(120);
    expect(s.height).toBe(600);           // 估算值直接采用
    const huge = GP.panelSize({ mode: 'tab', anchorLeft: 0, windowWidth: 1200, windowHeight: 400, est: 5000 });
    expect(huge.height).toBe(huge.max_h); // 估算值再大也不许超出窗口
    const none = GP.panelSize({ mode: 'tab', anchorLeft: 0, windowWidth: 1200, windowHeight: 800 });
    expect(none.height).toBe(200);        // 没有估算（第一次打开）给个保守值
  });

  it('GP-6 贴右边的 pill：面板往左收进来，不能顶出窗口', () => {
    const s = GP.panelSize({ mode: 'list', anchorLeft: 1100, windowWidth: 1200, windowHeight: 800 });
    expect(s.x).toBe(1200 - GP.LIST_W - GP.EDGE);
    expect(s.x + s.width).toBeLessThanOrEqual(1200 - GP.EDGE);
  });

  it('GP-7 负坐标（滚动区里的 pill）夹到左留白', () => {
    const s = GP.panelSize({ mode: 'list', anchorLeft: -40, windowWidth: 1200, windowHeight: 800 });
    expect(s.x).toBe(GP.EDGE);
  });

  it('GP-8 窄窗口：宽度夹进可用区（列数由 CSS 自己决定，主进程不管）', () => {
    const s = GP.panelSize({ mode: 'tab', anchorLeft: 0, windowWidth: 300, windowHeight: 800 });
    expect(s.width).toBe(300 - GP.EDGE * 2);
    expect(s.width).toBeLessThanOrEqual(GP.PREVIEW_W);
    expect(s.x + s.width).toBeLessThanOrEqual(300 - GP.EDGE);
  });

  it('GP-9 面板矩形只由 anchor / 窗口 / 估算决定，与页数无关', () => {
    const two = GP.panelSize({ mode: 'tab', anchorLeft: 8, windowWidth: 1200, windowHeight: 800, est: 300 });
    const many = GP.panelSize({ mode: 'tab', anchorLeft: 8, windowWidth: 1200, windowHeight: 800, count: 40, est: 300 });
    expect(many).toEqual(two);
  });

  it('GP-9b 单页预览 y 跟随 anchorTop 并夹在窗口里；page 形态是独立形态', () => {
    const tab = GP.panelSize({ mode: 'tab', anchorLeft: 280, anchorTop: 20, windowWidth: 1280, windowHeight: 800 });
    expect(tab.width).toBe(GP.PREVIEW_W);
    expect(tab.y).toBe(20);
    const low = GP.panelSize({ mode: 'tab', anchorLeft: 280, anchorTop: 790, windowWidth: 1280, windowHeight: 800 });
    expect(low.y).toBeLessThanOrEqual(800 - GP.MIN_H - GP.EDGE);
    expect(low.max_h).toBeGreaterThanOrEqual(GP.MIN_H);
    expect(GP.normalizeMode('page')).toBe('page');
    expect(GP.normalizeMode('unknown')).toBe('list');
  });
});

describe('fitHeight：高度只由"量到的内容高"决定', () => {
  const m = (o) => GP.fitHeight(o);

  it('GF-1 内容放得下 → 高度就是内容高，不滚', () => {
    const r = m({ content_h: 553, max_h: 716 });
    expect(r.height).toBe(553);
    expect(r.scrolls).toBe(false);
  });

  it('GF-2 放不下 → 撑到可用高度并标记要滚（末行露出一部分，这是滚动本来的样子）', () => {
    const r = m({ content_h: 2000, max_h: 716 });
    expect(r.height).toBe(716);
    expect(r.scrolls).toBe(true);
  });

  it('GF-3 量到的高度是垃圾（0 / NaN / 负 / 缺失）→ 兜底，不返回 NaN', () => {
    for (const bad of [{ content_h: NaN, max_h: 700 }, { content_h: -5, max_h: 0 }, {}]) {
      const r = m(bad);
      expect(Number.isFinite(r.height), JSON.stringify(bad)).toBe(true);
      expect(r.height).toBeGreaterThan(0);
    }
  });

  it('GF-4 不变式：高度永远在 [窗口可用高, 内容高] 之间（放得下时正好等于内容高）', () => {
    for (const content of [40, 100, 553, 716, 2000]) {
      const r = m({ content_h: content, max_h: 716 });
      expect(r.height).toBeLessThanOrEqual(Math.max(content, 716));
      expect(r.height).toBeLessThanOrEqual(716);
      if (content <= 716) {
        expect(r.height, `content ${content}`).toBe(Math.max(GP.MIN_H, content));
        expect(r.scrolls).toBe(false);
      }
    }
  });

  it('GF-5 只吃 content_h 与 max_h：多给的字段（row_h 等）一律不影响结果', () => {
    const a = m({ content_h: 800, max_h: 716 });
    const b = m({ content_h: 800, max_h: 716, row_h: 169, head_h: 38, rows: 3 });
    expect(b).toEqual(a);
  });
});

describe('GP 单一权威：布局常量只许存在于 CSS', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const shared = fs.readFileSync(path.join(__dirname, '..', 'src', 'shared', 'group_panel.cjs'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'group_panel.html'), 'utf8');

  it('GS-1 shared 不再导出任何格子/行高/边框常量（第二份布局的入口）', () => {
    for (const k of ['GRID_COLS', 'GRID_COL_W', 'GRID_THUMB_H', 'GRID_TITLE_H', 'GAP', 'PAD',
      'HEADER_H', 'BODY_BORDER', 'SCROLLBAR_W', 'THUMB_AR_W', 'THUMB_AR_H', 'LIST_ROW_H',
      'PREF_W', 'SIDEBAR_W']) {
      expect(GP[k], k + ' 又回到了 shared —— 布局会重新变成两份').toBeUndefined();
    }
  });

  it('GS-2 列数由 CSS 决定（auto-fill），不是主进程传下来的', () => {
    expect(html).toContain('repeat(auto-fill, minmax(');
    expect(html, '不许再按主进程的 --cols 排').not.toContain('repeat(var(--cols');
  });

  it('GS-3 缩略图高度只由 aspect-ratio 决定，不许写死像素', () => {
    expect(html).toContain('aspect-ratio: 16 / 10');
    expect(html).not.toMatch(/\.thumb\s*\{[^}]*height:\s*1[0-9][0-9]px/);
  });

  it('GS-4 渲染层会把量到的几何报回主进程（gp:measure），page 不测', () => {
    expect(html).toContain("'gp:measure'");
    expect(html).toContain('head_h:');
    expect(html).toContain('content_h:');
    expect(html).toContain("current.mode === 'page'");
    expect(html).not.toContain('row_h:');
  });
});

describe('GP 开关决策：预览层与页面层各自独立，互不阻断', () => {
  it('GP-10 预览层没开 → 竖列表 / 单页预览都可以开', () => {
    expect(GP.resolvePreviewAction({}, { group: 'agent:a', mode: 'list' })).toBe('show');
    expect(GP.resolvePreviewAction({ visible: false }, { mode: 'tab', tab: 2 })).toBe('show');
  });

  it('GP-11 同组竖列表重复请求忽略；换组直接开；单页预览切竖列表直接开', () => {
    const list = { visible: true, group: 'agent:a', mode: 'list' };
    expect(GP.resolvePreviewAction(list, { group: 'agent:a', mode: 'list' })).toBe('ignore');
    expect(GP.resolvePreviewAction(list, { group: 'agent:b', mode: 'list' })).toBe('show');
    expect(GP.resolvePreviewAction({ visible: true, mode: 'tab', tab: 2 }, { group: 'user:1', mode: 'list' })).toBe('show');
  });

  it('GP-12 单页悬浮预览：同页重复忽略，换页替换；tab 为空忽略', () => {
    expect(GP.resolvePreviewAction({}, { mode: 'tab', tab: 2 })).toBe('show');
    expect(GP.resolvePreviewAction({ visible: true, mode: 'tab', tab: 2 }, { mode: 'tab', tab: 2 })).toBe('ignore');
    expect(GP.resolvePreviewAction({ visible: true, mode: 'tab', tab: 2 }, { mode: 'tab', tab: 3 })).toBe('show');
    expect(GP.resolvePreviewAction({ visible: true, mode: 'list', group: 'agent:a' }, { mode: 'tab', tab: 3 })).toBe('show');
    expect(GP.resolvePreviewAction({}, { mode: 'tab', tab: null })).toBe('ignore');
  });

  it('GP-13 人的标签 / 缺组：悬停预览不理会（没有可展开的东西）', () => {
    expect(GP.resolvePreviewAction({}, { group: 'human', mode: 'list' })).toBe('ignore');
    expect(GP.resolvePreviewAction({}, { group: null, mode: 'list' })).toBe('ignore');
  });

  it('GP-14 页面层：没开 → show；同组再点 → hide（开关）；换组 → show；人的 / 空组 → ignore', () => {
    expect(GP.resolvePageAction(null, 'agent:a')).toBe('show');
    expect(GP.resolvePageAction('agent:a', 'agent:a')).toBe('hide');
    expect(GP.resolvePageAction('agent:a', 'agent:b')).toBe('show');
    expect(GP.resolvePageAction('agent:a', 'human')).toBe('ignore');
    expect(GP.resolvePageAction('agent:a', null)).toBe('ignore');
  });

  it('GP-15 预览判据不看页面状态：标签组页面开着时悬停预览仍必须能开', () => {
    // resolvePreviewAction 的入参就是"预览层自己的状态"；页面不在这个状态里。
    // 页面开着时调用方只传 { visible:false }（预览层没开）→ 必须返回 show。
    expect(GP.resolvePreviewAction({ visible: false }, { group: 'agent:a', mode: 'list' })).toBe('show');
    expect(GP.resolvePreviewAction({ visible: false }, { mode: 'tab', tab: 2 })).toBe('show');
  });

  it('GP-17 条目字段兜底（含 favicon）与 active 归一', () => {
    expect(GP.itemOfTab({ id: 9, url: 'https://example.com/', active: 1 })).toEqual({
      id: 9, title: 'https://example.com/', url: 'https://example.com/', favicon: '', active: false,
    });
    expect(GP.itemOfTab({ id: 1, title: 'T', favicon: 'https://x/f.ico', active: true })).toMatchObject({
      favicon: 'https://x/f.ico', active: true,
    });
  });
});
