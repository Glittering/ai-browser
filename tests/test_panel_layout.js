// tests/test_panel_layout.js — 卡片布局唯一公式（src/shared/panel_layout.cjs）
//
// 锁住三件结构性约定：
//   1. 正常模式：顶栏下留 8px 外缝，侧栏与页面是两块带 8px 间距的卡片，底边留 8px；
//   2. 固定侧栏（sidebarPinned）只让页面卡片让宽，侧栏矩形本身不变；悬浮侧栏根本
//      不进入公式 —— "悬浮不抢位置"不靠调用方记得不传；
//   3. 顶栏隐藏（全屏收起头部）卡片顶到上边缝；浮层模式页面满铺、圆角 0。
import { describe, it, expect } from 'vitest';
import panelLayout from '../src/shared/panel_layout.cjs';

const { computePanels, PANEL_GAP, PANEL_RADIUS, SIDEBAR_WIDTH, SIDEBAR_LEAVE_X } = panelLayout;
const B = { width: 1280, height: 800 };

describe('卡片布局公式（panel_layout）', () => {
  it('PL-1 普通窗口：侧栏+页面两张独立圆角卡片，四周 8px 外缝，页面让开顶栏', () => {
    const p = computePanels(B, { headerHeight: 86 });
    expect(p.headerBottom).toBe(86);
    expect(p.radius).toBe(PANEL_RADIUS);
    expect(p.sidebar).toEqual({ x: PANEL_GAP, y: 86 + PANEL_GAP, width: SIDEBAR_WIDTH, height: 800 - 86 - 2 * PANEL_GAP });
    expect(p.page).toEqual({ x: PANEL_GAP, y: 86 + PANEL_GAP, width: 1280 - 2 * PANEL_GAP, height: 800 - 86 - 2 * PANEL_GAP });
    // 两块卡片不重叠（侧栏未固定时页面铺满，侧栏只是几何参照）
    expect(p.page.height).toBe(p.sidebar.height);
  });

  it('PL-2 固定侧栏：页面左移一列（侧栏宽+间距），侧栏矩形不变，右/底外缝保留', () => {
    const open = computePanels(B, { headerHeight: 86, sidebarPinned: true });
    expect(open.sidebar).toEqual({ x: 8, y: 94, width: 264, height: 698 });
    expect(open.page).toEqual({
      x: PANEL_GAP + SIDEBAR_WIDTH + PANEL_GAP,
      y: 94,
      width: 1280 - (PANEL_GAP + SIDEBAR_WIDTH + PANEL_GAP) - PANEL_GAP,
      height: 698,
    });
    // 卡片之间正好留 8px 缝
    expect(open.page.x - (open.sidebar.x + open.sidebar.width)).toBe(PANEL_GAP);
    // 悬浮侧栏不进入公式：同样的入参（无 sidebarPinned）页面宽度与 PL-1 完全一致
    const peekOnly = computePanels(B, { headerHeight: 86, sidebarPeek: true });
    expect(peekOnly.page).toEqual(computePanels(B, { headerHeight: 86 }).page);
    expect(peekOnly.sidebar).toEqual(open.sidebar);
  });

  it('PL-3 顶栏隐藏（全屏收起头部）：卡片顶到上边缝，仍保留四角外缝与圆角', () => {
    const p = computePanels(B, { headerHeight: 0 });
    expect(p.headerBottom).toBe(0);
    expect(p.page.y).toBe(PANEL_GAP);
    expect(p.sidebar.y).toBe(PANEL_GAP);
    expect(p.page.height).toBe(800 - 2 * PANEL_GAP);
    expect(p.radius).toBe(PANEL_RADIUS);
  });

  it('PL-4 底部异常横幅：卡片底边让开横幅再留 8px 缝', () => {
    const p = computePanels(B, { headerHeight: 86, bottomInset: 34 });
    expect(p.page.y + p.page.height).toBe(800 - 34 - PANEL_GAP);
    expect(p.sidebar.y + p.sidebar.height).toBe(p.page.y + p.page.height);
  });

  it('PL-5 全屏浮层（overlay）：页面满铺、圆角 0；固定侧栏仍占一列挤压页面', () => {
    const plain = computePanels(B, { overlay: true });
    expect(plain).toMatchObject({
      headerBottom: 0, radius: 0,
      page: { x: 0, y: 0, width: 1280, height: 800 },
    });
    const pinned = computePanels(B, { overlay: true, sidebarPinned: true });
    expect(pinned.page).toEqual({ x: SIDEBAR_WIDTH, y: 0, width: 1280 - SIDEBAR_WIDTH, height: 800 });
    expect(pinned.radius).toBe(0);
  });

  it('PL-6 小窗口/零尺寸不产生负宽高', () => {
    for (const b of [{ width: 0, height: 0 }, { width: 100, height: 50 }, { width: 300, height: 120 }]) {
      const p = computePanels(b, { headerHeight: 86, sidebarPinned: true, bottomInset: 34 });
      for (const r of [p.page, p.sidebar]) {
        expect(r.width).toBeGreaterThanOrEqual(0);
        expect(r.height).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(r.x)).toBe(true);
        expect(Number.isFinite(r.y)).toBe(true);
      }
    }
  });

  it('PL-7 左缘悬浮侧栏离开阈值在侧栏卡片右边之外', () => {
    expect(SIDEBAR_LEAVE_X).toBeGreaterThan(PANEL_GAP + SIDEBAR_WIDTH);
  });
});
