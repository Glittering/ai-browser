// tests/test_group_panel.js — 标签组浮层的判据（几何 / 条目 / 开关决策）。
//
// 为什么这些必须是纯函数单测：浮层的毛病全是"看起来没问题、用起来很别扭"那种 ——
// 贴出窗口外、鼠标一过路就弹、点一下反而收起了宫格。人肉验证一次就过去了，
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

  it('GP-2 没有标题就退回 URL，都没有才叫 New Tab（浮层里不能出现空白行）', () => {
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

describe('GP 几何：贴在哪、多大、被窗口边缘挡住时怎么夹', () => {
  it('GP-4 竖列表：宽度固定，高度随页数长；顶边紧贴标签行下沿（不留死区）', () => {
    const a = GP.panelSize({ mode: 'list', count: 2, anchorLeft: 100, windowWidth: 1200, windowHeight: 800 });
    const b = GP.panelSize({ mode: 'list', count: 5, anchorLeft: 100, windowWidth: 1200, windowHeight: 800 });
    expect(a.width).toBe(GP.LIST_W);
    expect(a.y).toBe(GP.TOP);
    expect(a.y).toBe(36);                       // 不是 74：中间不能隔一条工具栏
    expect(b.height).toBeGreaterThan(a.height);
    expect(b.height - a.height).toBe(3 * GP.LIST_ROW_H);
    expect(a.x).toBe(100);
    expect(a.scrolls).toBe(false);
  });

  it('GP-5 宫格：两列，宽度 = 内边距 + 两列 + 间距；高度按行数', () => {
    const s = GP.panelSize({ mode: 'grid', count: 4, anchorLeft: 0, windowWidth: 1200, windowHeight: 800 });
    expect(s.cols).toBe(2);
    expect(s.width).toBe(GP.PAD * 2 + GP.GRID_COL_W * 2 + GP.GAP);
    const one = GP.panelSize({ mode: 'grid', count: 1, anchorLeft: 0, windowWidth: 1200, windowHeight: 800 });
    const three = GP.panelSize({ mode: 'grid', count: 3, anchorLeft: 0, windowWidth: 1200, windowHeight: 800 });
    expect(three.height).toBeGreaterThan(one.height);   // 3 张 = 两行
  });

  it('GP-6 贴右边的 pill：面板往左收进来，不能顶出窗口', () => {
    const s = GP.panelSize({ mode: 'list', count: 3, anchorLeft: 1100, windowWidth: 1200, windowHeight: 800 });
    expect(s.x).toBe(1200 - GP.LIST_W - GP.EDGE);
    expect(s.x + s.width).toBeLessThanOrEqual(1200 - GP.EDGE);
  });

  it('GP-7 负坐标（滚动区里的 pill）夹到左留白', () => {
    const s = GP.panelSize({ mode: 'list', count: 3, anchorLeft: -40, windowWidth: 1200, windowHeight: 800 });
    expect(s.x).toBe(GP.EDGE);
  });

  it('GP-8 页数很多时高度截断到窗口内，并标记要滚', () => {
    const s = GP.panelSize({ mode: 'list', count: 30, anchorLeft: 10, windowWidth: 1200, windowHeight: 400 });
    expect(s.height).toBeLessThanOrEqual(400 - GP.TOP - GP.EDGE);
    expect(s.scrolls).toBe(true);
  });

  it('GP-9 窄窗口里宽度也不能超过窗口（否则右边一截点了等于没点）', () => {
    const s = GP.panelSize({ mode: 'grid', count: 2, anchorLeft: 0, windowWidth: 300, windowHeight: 800 });
    expect(s.width).toBeLessThanOrEqual(300 - GP.EDGE * 2);
  });
  it('GP-13 窄窗口放不下两列 → 退回**一列**（格子不被压扁成竖条）', () => {
    const s = GP.panelSize({ mode: 'grid', count: 6, anchorLeft: 0, windowWidth: 420, windowHeight: 800 });
    expect(s.cols).toBe(1);
    expect(s.width).toBe(GP.PAD * 2 + GP.GRID_COL_W);
    expect(s.width).toBeLessThanOrEqual(420 - GP.EDGE * 2);
    // 432（两列 + 留白）刚好放得下；419 放不下 → 一列
    const ok = GP.panelSize({ mode: 'grid', count: 6, anchorLeft: 0, windowWidth: 500, windowHeight: 800 });
    expect(ok.cols).toBe(2);
  });

  it('GP-14 高度把 <body> 的 2px 边框算进去（否则每档削掉最后一行一条）', () => {
    const oneRow = GP.panelSize({ mode: 'grid', count: 2, anchorLeft: 0, windowWidth: 1200, windowHeight: 2000 });
    expect(oneRow.scrolls).toBe(false);
    // 缩略图高度不再是个常量：由**实际列宽**按比例推（见 GP-16/17）
    expect(oneRow.thumb_h).toBe(Math.round(oneRow.col_w * (GP.THUMB_AR_H / GP.THUMB_AR_W)));
    expect(oneRow.height).toBe(GP.BODY_BORDER + GP.HEADER_H + GP.PAD * 2 + (oneRow.thumb_h + GP.GRID_TITLE_H));
    // 列表同理：n 行 = 2px 边框 + 标题 + 上下内边距 + n 行
    const list = GP.panelSize({ mode: 'list', count: 3, anchorLeft: 0, windowWidth: 1200, windowHeight: 2000 });
    expect(list.height).toBe(GP.BODY_BORDER + GP.HEADER_H + GP.PAD * 2 + 3 * GP.LIST_ROW_H);
  });

  it('GP-15 截断后的高度放得下**正好整数行**：可用区减掉边框与内边距，再整除', () => {
    const maxH = 684;
    const s = GP.panelSize({ mode: 'grid', count: 11, anchorLeft: 0, windowWidth: 1200, windowHeight: maxH + GP.TOP + GP.EDGE });
    expect(s.scrolls).toBe(true);
    const pitch = s.thumb_h + GP.GRID_TITLE_H + GP.GAP;
    const bodyArea = s.height - GP.BODY_BORDER - GP.HEADER_H;
    const rows = (bodyArea - GP.PAD * 2 + GP.GAP) / pitch;
    expect(Number.isInteger(rows), '必须是整数行，不能留半行').toBe(true);
    expect(rows).toBeGreaterThanOrEqual(1);
  });

  it('GP-16 缩略图高度由列宽推：面板被夹窄 → 格子等比缩小，而不是压扁', () => {
    const wide = GP.panelSize({ mode: 'grid', count: 4, anchorLeft: 0, windowWidth: 1200, windowHeight: 2000 });
    // 窗口 200：放不下一列目标宽 → 面板被夹到 184，列宽 166（= 184 − 2px 边框 − 16 内边距）
    const narrow = GP.panelSize({ mode: 'grid', count: 4, anchorLeft: 0, windowWidth: 200, windowHeight: 2000 });
    const ratio = GP.THUMB_AR_H / GP.THUMB_AR_W;
    for (const s of [wide, narrow]) {
      expect(s.thumb_h).toBe(Math.round(s.col_w * ratio));
      // 比例必须贴着 16:10：差 1px 是取整，差多了就是"竖长条"
      expect(Math.abs(s.thumb_h / s.col_w - ratio)).toBeLessThan(0.01);
    }
    // 面板夹窄时格子确实更窄，高度跟着缩（而不是原来的 132 硬撑着）
    expect(narrow.col_w).toBeLessThan(wide.col_w);
    expect(narrow.thumb_h).toBeLessThan(wide.thumb_h);
    // 列宽 + 边框 + 左右内边距 + 滚动条槽 = 面板宽度（一列时没有列间距）
    expect(narrow.col_w + GP.PAD * 2 + GP.BODY_BORDER + GP.SCROLLBAR_W).toBe(narrow.width);
  });

  it('GP-17 列宽的来源是**最终宽度**：夹窄后不再按目标 230 算', () => {
    // windowWidth 300 → 可用 284；一列目标 246 放得下 → 宽度 246（不是硬夹到 284）
    const s = GP.panelSize({ mode: 'grid', count: 4, anchorLeft: 0, windowWidth: 300, windowHeight: 2000 });
    expect(s.width).toBe(GP.PAD * 2 + GP.GRID_COL_W);
    expect(s.col_w).toBe(s.width - GP.BODY_BORDER - GP.PAD * 2 - GP.SCROLLBAR_W);
    // 窗口再窄到 200：宽度被夹到 184，列宽跟着变成 166，比例不变
    const tiny = GP.panelSize({ mode: 'grid', count: 4, anchorLeft: 0, windowWidth: 200, windowHeight: 2000 });
    expect(tiny.width).toBe(200 - GP.EDGE * 2);
    expect(tiny.col_w).toBe(tiny.width - GP.BODY_BORDER - GP.PAD * 2 - GP.SCROLLBAR_W);
    expect(Math.abs(tiny.thumb_h / tiny.col_w - GP.THUMB_AR_H / GP.THUMB_AR_W)).toBeLessThan(0.01);
  });

  it('GP-18b 滚动条槽固定预留：滚与不滚，列宽必须一样', () => {
    const tall = GP.panelSize({ mode: 'grid', count: 2, anchorLeft: 0, windowWidth: 1200, windowHeight: 2000 });
    const many = GP.panelSize({ mode: 'grid', count: 40, anchorLeft: 0, windowWidth: 1200, windowHeight: 2000 });
    expect(tall.scrolls, '2 页不该滚').toBe(false);
    expect(many.scrolls, '40 页该滚').toBe(true);
    expect(many.col_w, '滚动条不能把列宽挤窄 —— 那会让整块格子抖一下').toBe(tall.col_w);
  });

  it('GP-18 渲染层不写死格子尺寸：高度走 aspect-ratio，列数走 --cols', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'group_panel.html'), 'utf8');
    // 这一条钉的是"别再有人把 132px 抄回来"：两侧只共享 shared 里的比例常量
    expect(html).toContain('aspect-ratio: var(--tw-ar');
    expect(html).toContain('repeat(var(--cols');
    expect(html, '缩略图高度不许再写死像素').not.toMatch(/\.thumb\s*\{[^}]*height:\s*1[0-9][0-9]px/);
  });
});

describe('GP 开关决策：鼠标来回来去移动时到底该干什么', () => {
  it('GP-10 面板没开 → 开', () => {
    expect(GP.resolveAction({}, { group: 'agent:a', mode: 'list' })).toBe('show');
    expect(GP.resolveAction({ visible: false }, { group: 'agent:a', mode: 'grid' })).toBe('show');
  });

  it('GP-11 同组悬停：忽略（否则刚点开的宫格会被悬停打回列表）', () => {
    expect(GP.resolveAction({ visible: true, group: 'agent:a', mode: 'grid' }, { group: 'agent:a', mode: 'list' })).toBe('ignore');
    expect(GP.resolveAction({ visible: true, group: 'agent:a', mode: 'list' }, { group: 'agent:a', mode: 'list' })).toBe('ignore');
  });

  it('GP-12 点同一组的宫格 = 收起；从列表点一下 = 升级成宫格', () => {
    expect(GP.resolveAction({ visible: true, group: 'agent:a', mode: 'grid' }, { group: 'agent:a', mode: 'grid' })).toBe('hide');
    expect(GP.resolveAction({ visible: true, group: 'agent:a', mode: 'list' }, { group: 'agent:a', mode: 'grid' })).toBe('show');
  });

  it('GP-13 换一个组：直接开（带着请求的形态）', () => {
    expect(GP.resolveAction({ visible: true, group: 'agent:a', mode: 'grid' }, { group: 'agent:b', mode: 'list' })).toBe('show');
  });

  it('GP-14 人的标签 / 缺组：不理会（没有可展开的东西）', () => {
    expect(GP.resolveAction({}, { group: 'human', mode: 'list' })).toBe('ignore');
    expect(GP.resolveAction({}, { group: null, mode: 'list' })).toBe('ignore');
  });
});
