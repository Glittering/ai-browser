// shared/group_panel.cjs — 预览浮层（竖列表 / 缩略图宫格 / 侧栏竖向预览 / 单页悬浮预览）的纯判据。
//
// 为什么这段要单独成文件、而且不碰 electron：
// 它决定"浮层贴在哪、多宽多高、被窗口边缘裁到时怎么夹、什么时候该开什么时候该关"。
// 这些判据挂在界面上时只能靠人把鼠标移来移去看一眼 —— 那种验证不会进 CI，
// 也不会在别人改布局时提醒你它坏了。所以几何与开关决策全部提成纯函数，
// 由 tests/test_group_panel.js 钉死；主进程只负责按结论 setBounds。
//
// 坐标口径：面板视图的 bounds 与标签栏 / 侧栏视图同坐标系（相对窗口内容区左上角）。
// anchorLeft 是触发元素左沿（标签栏 pill 的 left，或侧栏卡片右沿 + gap），
// anchorTop 是面板顶边（标签栏浮层固定 TOP；侧栏预览跟侧栏顶对齐 / 跟悬停行对齐）。
'use strict';

const HUMAN = 'human';

// 面板顶边 = 标签行下沿。**不是** 84（工具栏下沿）：从 pill 往下移鼠标的路径
// 必须直接落进面板，中间隔一条 44px 的工具栏就会出现"鼠标一过就关了"的死区。
// 代价是面板展开时盖住地址栏 —— 菜单盖住工具栏是常规行为，收回即恢复。
const TOP = 40;

const EDGE = 8;            // 与窗口左右边缘的最小留白
const PREF_W = 484;        // 宫格的**首选**宽度（两列 226 + 间距/内边距/边框/滚动条槽）
const LIST_W = 320;        // 竖列表的首选宽度
const SIDEBAR_W = 300;     // 侧栏右侧竖向预览栏 / 单页悬浮预览的首选宽度
const MIN_W = 160;
const MIN_H = 120;
// 抓缩略图时的像素宽度：只决定"图多清晰"，不参与任何布局。
const THUMB_CAPTURE_W = 460;

// ── 为什么这里**没有**格子尺寸常量 ──────────────────────────────────────
// 2026-12-05 之前，这份文件里藏着整套"第二份布局"：
//   列宽 230 / 缩略图高 132 / 标题 20 / 内边距 8 / 间距 8 / 边框 2 / 滚动条 6 …
// 主进程按它算面板多高，渲染层再按 CSS 画一遍，然后靠"扣 2px 边框""预留 6px
// 滚动条""按整行截断"这些补丁让两边勉强对上。任何一处没对上 —— 高 DPI、
// Windows 的滚动条、字体行高、或者只是改了某个 CSS 值 —— 就是"缩略图乱了 /
// 显示不全"，而且只在某些机器上出现（2026-12-05 用户 Windows 反馈）。
//
// 第一性原理：**布局只有一个权威，就是浏览器**。CSS 会给出一张图，主进程不需要
// 猜它长什么样，只需要问它。所以：
//   · 主进程只管策略：贴在哪、多宽、最高多少；
//   · 列数 / 格子尺寸 / 行高 / 内容高度，全部由 CSS 决定（渲染层）；
//   · 渲染完，渲染层把量到的 head/row/content 报回来，主进程据此定最终高度。
// 这里剩下的常量**只影响第一帧的估算高度**：估错了也只错一帧，下一帧就被测量值
// 纠正 —— 错误的常量不再能变成布局 bug。这是"让错的值无害"，而不是"要求值必须对"。

/** 一页标签 → 浮层条目（字段缺失时的兜底统一在这里，别在调用方各写一份）。 */
function itemOfTab(t) {
  const src = t || {};
  return {
    id: src.id,
    title: String(src.title || src.url || 'New Tab'),
    url: String(src.url || ''),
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
 * 面板该占的矩形 —— **只**回答"贴在哪、多宽、多高（估算）"。
 *
 * `width` 是策略（设计选择，按窗口夹取），渲染层用 `auto-fill` 自己决定列数，
 * 所以宽度差几像素不会压扁任何格子。
 * `height` 只是**估算**：最终高度等渲染层把量到的内容高度报回来再定（fitHeight）。
 * 因此 est 传错也只会让第一帧高一点/矮一点，不会造成裁剪或错乱。
 */
function normalizeMode(mode) {
  return mode === 'grid' || mode === 'rail' || mode === 'tab' ? mode : 'list';
}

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
  const want = mode === 'list' ? LIST_W : (mode === 'rail' || mode === 'tab') ? SIDEBAR_W : PREF_W;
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
 * 就这一行，为什么够了：
 *   · 不再"按整行截断" —— 那需要知道行步进、内边距、间距，再用它们反推高度，
 *     而反推公式一定会差一项（2026-12-05 实测：算 569、内容要 577，底部内边距
 *     漏了 8px，最后一行标题被切掉一条）。补上这一项就还得再管滚动条、再管
 *     DPR —— 那就是"屎上雕花"。
 *   · 露出一部分末行是**滚动容器本来的样子**（Chrome 自己的列表也这样），
 *     配合可见的滚动条与"可滚动"提示，用户不会以为少了页。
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
 * 收到一次"打开请求"（hover 或 click）时该干什么。
 *
 * current: 面板当前状态 { visible, group, mode }（没有面板时传空对象）
 * req:     请求 { group, mode }
 * 返回 'show' | 'ignore' | 'hide'
 *
 * 三条规则：
 *   1. 悬停到一个**已经开着**的同组面板：什么都不做。否则用户把鼠标在 pill 上
 *      挪一下（触发 hover）就会把刚点开的宫格打回竖列表。
 *   2. 点同一组的同一个形态：收起（点击是开关）。
 *   3. 其余（换组、列表升级成宫格、面板没开）：开。
 */
function resolveAction(current, req) {
  const cur = current || {};
  const r = req || {};
  const mode = normalizeMode(r.mode);
  // 单页悬浮预览：同一页重复悬停不算新动作；换到另一页则替换内容。
  if (mode === 'tab') {
    const tab = r.tab === undefined || r.tab === null ? null : String(r.tab);
    if (!tab) return 'ignore';
    if (!cur.visible) return 'show';
    if (normalizeMode(cur.mode) === 'tab' && String(cur.tab) === tab) return 'ignore';
    return 'show';
  }
  const group = r.group || null;
  if (!group || group === HUMAN) return 'ignore';
  if (!cur.visible) return 'show';
  if (cur.group !== group) return 'show';
  const curMode = normalizeMode(cur.mode);
  // 同一组：请求的形态和开着的形态一样 → 宫格/预览栏点击是收起，竖列表悬停是没动
  if (curMode === mode) return mode === 'grid' || mode === 'rail' ? 'hide' : 'ignore';
  // 形态不同：悬停（list）绝不能把宫格/预览栏打掉，只有点击（grid/rail）才是切换
  return mode === 'list' ? 'ignore' : 'show';
}

module.exports = {
  HUMAN,
  TOP,
  EDGE,
  PREF_W,
  LIST_W,
  SIDEBAR_W,
  MIN_W,
  MIN_H,
  THUMB_CAPTURE_W,
  itemOfTab,
  itemsForGroup,
  groupMeta,
  normalizeMode,
  panelSize,
  fitHeight,
  resolveAction,
};
