// shared/group_panel.cjs — 标签组视图（悬停竖列表 / 单页悬浮预览 / 标签组大页面）的纯判据。
//
// 三种形态，两个层（main/group_panel.js）：
//   list —— 悬停标签栏 pill：竖着列出这一组的页面（轻量速览）
//   tab  —— 悬停标签栏/侧栏某一页：一张单页预览卡
//   page —— 点击标签组：在内容区打开一整页的标签组页面（卡片宫格）
//
// page 是常驻内容区的页面层；list/tab 是临时悬停浮层，浮在 page 之上。
// 两者可以同时存在：页面开着时，悬停预览照常工作，不能被页面挡掉或顶掉。
//
// 为什么这段要单独成文件、而且不碰 electron：
// 它决定"浮层贴在哪、多宽多高、被窗口边缘裁到时怎么夹、什么时候该开什么时候该关"。
// 这些判据挂在界面上时只能靠人把鼠标移来移去看一眼 —— 那种验证不会进 CI，
// 也不会在别人改布局时提醒你它坏了。所以几何与开关决策全部提成纯函数，
// 由 tests/test_group_panel.js 钉死；主进程只负责按结论 setBounds。
//
// 坐标口径：面板视图的 bounds 与标签栏 / 侧栏视图同坐标系（相对窗口内容区左上角）。
// anchorLeft 是触发元素左沿（标签栏 pill 的 left，或侧栏卡片右沿 + gap），
// anchorTop 是面板顶边（标签栏浮层固定 TOP；侧栏预览跟悬停行对齐）。
'use strict';

const HUMAN = 'human';

// 面板顶边 = 标签行下沿。**不是** 84（工具栏下沿）：从 pill 往下移鼠标的路径
// 必须直接落进面板，中间隔一条 44px 的工具栏就会出现"鼠标一过就关了"的死区。
// 代价是面板展开时盖住地址栏 —— 菜单盖住工具栏是常规行为，收回即恢复。
const TOP = 40;

const EDGE = 8;            // 与窗口左右边缘的最小留白
const LIST_W = 320;        // 悬停竖列表的首选宽度
const PREVIEW_W = 300;     // 侧栏悬停单页预览的首选宽度
const MIN_W = 160;
const MIN_H = 120;
// 抓缩略图时的像素宽度：只决定"图多清晰"，不参与任何布局。
const THUMB_CAPTURE_W = 460;

// ── 为什么这里**没有**格子尺寸常量 ──────────────────────────────────────
// 布局只有一个权威，就是浏览器。CSS 会给出一张图，主进程不需要猜它长什么样，
// 只需要问它：
//   · 主进程只管策略：贴在哪、多宽、最高多少（page 模式连这些都交给页面盒子）；
//   · 列数 / 格子尺寸 / 行高 / 内容高度，全部由 CSS 决定（渲染层）；
//   · 悬停面板渲染完，渲染层把量到的 head/content 报回来，主进程据此定最终高度。
// 这里剩下的常量**只影响第一帧的估算高度**：估错了也只错一帧，下一帧就被测量值
// 纠正 —— 错误的常量不再能变成布局 bug。

/** 一页标签 → 视图条目（字段缺失时的兜底统一在这里，别在调用方各写一份）。 */
function itemOfTab(t) {
  const src = t || {};
  return {
    id: src.id,
    title: String(src.title || src.url || 'New Tab'),
    url: String(src.url || ''),
    favicon: String(src.favicon || ''),
    active: src.active === true,
  };
}

/** 这一组里的页面，按标签栏顺序。groupId 省略时按人的标签页处理。 */
function itemsForGroup(tabs, groupId) {
  const want = groupId || HUMAN;
  const list = Array.isArray(tabs) ? tabs : [];
  const out = [];
  for (const t of list) {
    if ((t.group || HUMAN) !== want) continue;
    out.push(itemOfTab(t));
  }
  return out;
}

/** 组的展示信息（名字/颜色/上限）——取组内第一页上的那几份副本。 */
function groupMeta(tabs, groupId) {
  const want = groupId || HUMAN;
  const list = Array.isArray(tabs) ? tabs : [];
  for (const t of list) {
    if ((t.group || HUMAN) !== want) continue;
    return {
      id: want,
      label: String(t.group_label || want),
      color: t.group_color || null,
      limit: t.group_limit || null,
    };
  }
  return { id: want, label: want, color: null, limit: null };
}

/**
 * 形态归一。只认三种形态：page / tab / list；其余一律按 list。
 */
function normalizeMode(mode) {
  return mode === 'page' || mode === 'tab' ? mode : 'list';
}

/**
 * 悬停面板该占的矩形 —— **只**回答"贴在哪、多宽、多高（估算）"。
 *
 * 只用于 list / tab 两种悬浮形态；page 模式的矩形是页面盒子本身（由主进程的
 * 卡片布局直接给出），不经过这里，也不需要任何高度估算。
 *
 * `width` 是策略（设计选择，按窗口夹取），渲染层用 `auto-fill` 自己决定列数，
 * 所以宽度差几像素不会压扁任何格子。
 * `height` 只是**估算**：最终高度等渲染层把量到的内容高度报回来再定（fitHeight）。
 * 因此 est 传错也只会让第一帧高一点/矮一点，不会造成裁剪或错乱。
 */
function panelSize(opts) {
  const o = opts || {};
  const windowWidth = Math.max(200, Number(o.windowWidth) || 1200);
  const windowHeight = Math.max(200, Number(o.windowHeight) || 800);
  const anchorLeft = Number(o.anchorLeft) || 0;
  const mode = normalizeMode(o.mode);
  const rawTop = Number(o.anchorTop);
  const top = Number.isFinite(rawTop) && rawTop >= 0
    ? Math.min(Math.round(rawTop), Math.max(0, windowHeight - MIN_H - EDGE))
    : TOP;

  const usableW = Math.max(MIN_W, windowWidth - EDGE * 2);
  const want = mode === 'tab' ? PREVIEW_W : LIST_W;
  const width = Math.min(want, usableW);

  const maxH = Math.max(MIN_H, windowHeight - top - EDGE);
  const est = Number(o.est);
  const height = Math.min(maxH, Number.isFinite(est) && est > 0 ? est : 200);

  const x = Math.max(EDGE, Math.min(Math.round(anchorLeft), windowWidth - width - EDGE));
  return { x, y: top, width, height, max_h: maxH };
}

/**
 * 由**量到的**内容高度决定面板高度：内容放得下就用内容高，放不下就用可用高度。
 *
 * @param {{content_h:number, max_h:number, min_h?:number}} o
 * @returns {{height:number, scrolls:boolean}}
 */
function fitHeight(o) {
  const o2 = o || {};
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
  const content = num(o2.content_h, MIN_H);
  const maxH = Math.max(MIN_H, num(o2.max_h, 10000));
  const minH = Math.max(0, num(o2.min_h, MIN_H));
  const height = Math.max(minH, Math.min(content, maxH));
  return { height, scrolls: content > height + 0.5 };
}

/**
 * 悬停预览层（list / tab）收到一次打开请求时该干什么。
 *
 * current: 当前预览状态 { visible, group, mode, tab }（不含页面层）
 * req:     请求 { group, mode, tab }
 * 返回 'show' | 'ignore'
 *
 * 规则：悬停预览和页面层互不感知 —— 标签组页面开着时，悬停预览照常开；
 * 悬停只在自己的层里去重：同组竖列表重复请求忽略；同页预览重复忽略、换页替换。
 */
function resolvePreviewAction(current, req) {
  const cur = current || {};
  const r = req || {};
  const mode = normalizeMode(r.mode) === 'tab' ? 'tab' : 'list';
  const visible = cur.visible === true;
  const curMode = visible ? normalizeMode(cur.mode) : 'list';

  if (mode === 'tab') {
    const tab = r.tab === undefined || r.tab === null ? null : String(r.tab);
    if (!tab) return 'ignore';
    if (!visible) return 'show';
    if (curMode === 'tab' && String(cur.tab) === tab) return 'ignore';
    return 'show';
  }

  const group = r.group || null;
  if (!group || group === HUMAN) return 'ignore';
  if (!visible) return 'show';
  if (cur.group !== group) return 'show';
  if (curMode === 'list') return 'ignore';
  return 'show';
}

/**
 * 标签组大页面层（page）收到一次点击时该干什么。
 *
 * @param {string|null} currentPage 当前打开的组 id（没开为 null）
 * @param {string|null} group       请求打开的组 id
 * @returns {'show'|'hide'|'ignore'}
 *   同一组再点一次 = 收起（开关）；换组直接换页；人的标签/空组忽略。
 */
function resolvePageAction(currentPage, group) {
  const g = group || null;
  if (!g || g === HUMAN) return 'ignore';
  if (currentPage && currentPage === g) return 'hide';
  return 'show';
}

module.exports = {
  HUMAN,
  TOP,
  EDGE,
  LIST_W,
  PREVIEW_W,
  MIN_W,
  MIN_H,
  THUMB_CAPTURE_W,
  itemOfTab,
  itemsForGroup,
  groupMeta,
  normalizeMode,
  panelSize,
  fitHeight,
  resolvePreviewAction,
  resolvePageAction,
};
