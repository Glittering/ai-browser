// shared/panel_layout.cjs — 窗口内容区的卡片布局（纯函数，唯一几何公式）。
//
// 布局模型（窗口内容区坐标，0,0 在窗口内容区左上角）：
//
//   ┌───────────────────────────────────────────────────────────┐
//   │ 顶栏（tab strip + toolbar，高 headerHeight；隐藏/浮层时为 0） │
//   ├───────────────────────────────────────────────────────────┤
//   │ 8 ┌───────────┐ 8 ┌─────────────────────────────────────┐  │
//   │   │ 侧栏卡片   │   │ 页面卡片（WebContentsView，圆角裁切）  │   │
//   │   │（固定时占位）│   │                                     │   │
//   │ 8 └───────────┘ 8 └─────────────────────────────────────┘  │
//   │                 8（底缝；异常横幅再往下占 bottomInset）         │
//   └───────────────────────────────────────────────────────────┘
//
// 两条结构约定：
//   1. 侧栏的两种展示共用同一块 sidebar 矩形：固定（pinned）与左缘悬浮（peek）样子相同，
//      区别**只在** pinned 会不会让 page 让出一列。所以这里 page 的 x 只看 sidebarPinned，
//      peek 根本不出现在参数里 —— "悬浮不抢网页位置"是结构保证，不靠调用方自觉。
//   2. 页面卡片底边先让开底部外缝，再让开 bottomInset（底部横幅），避免横幅盖住卡片。
//
// overlay=true 是页面铺满 / 自动隐藏头部的全屏浮层（HTML 视频全屏、非 macOS 窗口全屏）：
// 页面铺满内容区、无卡片圆角；固定侧栏若开着仍占一列（同样把页面挤窄）。
'use strict';

const PANEL_GAP = 8;            // 卡片与窗口边 / 卡片彼此之间的外缝
const PANEL_RADIUS = 12;        // 卡片圆角（与 ui_tokens.css 的 --radius 一致）
const SIDEBAR_WIDTH = 264;      // 侧栏卡片宽（与旧侧栏面板同宽）
const SIDEBAR_LEAVE_X = PANEL_GAP + SIDEBAR_WIDTH + 20; // 左缘悬浮侧栏：光标右移到此值外即收起

function size(n) {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * @param {{ width: number, height: number }} bounds 窗口内容区
 * @param {{
 *   headerHeight?: number,     // 顶栏实际占掉的高度（隐藏时为 0）
 *   overlay?: boolean,         // 全屏浮层：页面铺满、无卡片圆角
 *   sidebarPinned?: boolean,   // 固定侧栏占一列；悬浮侧栏不影响此函数结果
 *   bottomInset?: number,      // 窗口底部额外占掉的高度（异常横幅）
 * }} state
 * @returns {{
 *   headerBottom: number,
 *   radius: number,
 *   sidebar: { x: number, y: number, width: number, height: number },
 *   page: { x: number, y: number, width: number, height: number },
 * }}
 */
function computePanels(bounds, state) {
  const s = state || {};
  const width = size(bounds && bounds.width);
  const height = size(bounds && bounds.height);
  const bottomInset = size(s.bottomInset);
  const usableHeight = Math.max(0, height - bottomInset);
  const sideW = Math.min(SIDEBAR_WIDTH, width);

  if (s.overlay) {
    const pageX = s.sidebarPinned ? sideW : 0;
    return {
      headerBottom: 0,
      radius: 0,
      sidebar: { x: 0, y: 0, width: sideW, height: usableHeight },
      page: {
        x: pageX,
        y: 0,
        width: Math.max(0, width - pageX),
        height: usableHeight,
      },
    };
  }

  const headerHeight = size(s.headerHeight);
  const top = Math.min(height, headerHeight + PANEL_GAP);
  const bottom = Math.max(top, usableHeight - PANEL_GAP);
  const cardHeight = Math.max(0, bottom - top);
  const pageX = PANEL_GAP + (s.sidebarPinned ? sideW + PANEL_GAP : 0);

  return {
    headerBottom: headerHeight,
    radius: PANEL_RADIUS,
    sidebar: { x: PANEL_GAP, y: top, width: sideW, height: cardHeight },
    page: {
      x: pageX,
      y: top,
      width: Math.max(0, width - pageX - PANEL_GAP),
      height: cardHeight,
    },
  };
}

module.exports = {
  PANEL_GAP,
  PANEL_RADIUS,
  SIDEBAR_WIDTH,
  SIDEBAR_LEAVE_X,
  computePanels,
};
