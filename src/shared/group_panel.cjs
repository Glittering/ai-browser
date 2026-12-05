// shared/group_panel.cjs — 标签组浮层（竖列表 / 缩略图宫格）的纯判据。
//
// 为什么这段要单独成文件、而且不碰 electron：
// 它决定"浮层贴在哪、多宽多高、被窗口边缘裁到时怎么夹、什么时候该开什么时候该关"。
// 这些判据挂在界面上时只能靠人把鼠标移来移去看一眼 —— 那种验证不会进 CI，
// 也不会在别人改布局时提醒你它坏了。所以几何与开关决策全部提成纯函数，
// 由 tests/test_group_panel.js 钉死；主进程只负责按结论 setBounds。
//
// 坐标口径：面板视图的 bounds 与标签栏视图同坐标系（相对窗口内容区左上角），
// 因为标签栏视图就贴在 (0,0)。anchorLeft 是 pill 的 getBoundingClientRect().left，
// 也就是同一套坐标，不需要任何换算。
'use strict';

const HUMAN = 'human';

// 面板顶边 = 标签行下沿。**不是** 74（工具栏下沿）：从 pill 往下移鼠标的路径
// 必须直接落进面板，中间隔一条 38px 的工具栏就会出现"鼠标一过就关了"的死区。
// 代价是面板展开时盖住地址栏 —— 菜单盖住工具栏是常规行为，收回即恢复。
const TOP = 36;

const EDGE = 8;            // 与窗口左右边缘的最小留白
const HEADER_H = 36;       // 标题行（组名 + 页数 + 提示）
// 面板的 <body> 有一圈 1px 边框（圆角靠它收边）。`box-sizing: border-box` 下
// 这 2px 是从**面板总高**里扣掉的，而 #body 的内容区只有 height-2。
// 不把它算进来，每一档高度都会多算 2px —— 最后一行标题被削掉一条
// （2026-12-05 在 1x/1.25x 实测：内容 648、可用 646）。
const BODY_BORDER = 2;
const PAD = 8;             // 面板内边距
const LIST_ROW_H = 30;     // 竖列表每行高度
const LIST_W = 320;
const GRID_COLS = 2;
const GRID_COL_W = 230;    // 宫格单列宽度（CSS 像素）
const GRID_THUMB_H = 132;  // 缩略图高度（16:9.2，贴近常见网页视口比）
const GRID_TITLE_H = 20;   // 缩略图下方的标题行
const GAP = 8;

// 缩略图按 2 倍像素抓（Retina 上 230 CSS px 的格子需要 460 设备像素才不糊）。
const THUMB_CAPTURE_W = 460;

/** 这一组里的页面，按标签栏顺序。groupId 省略时按人的标签页处理。 */
function itemsForGroup(tabs, groupId) {
  const want = groupId || HUMAN;
  const list = Array.isArray(tabs) ? tabs : [];
  const out = [];
  for (const t of list) {
    if ((t.group || HUMAN) !== want) continue;
    out.push({
      id: t.id,
      title: String(t.title || t.url || 'New Tab'),
      url: String(t.url || ''),
      active: t.active === true,
    });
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
 * 面板该占的矩形。返回值直接喂给 view.setBounds。
 *
 * 夹取规则：
 *   - x 先按 pill 左沿对齐，再往回收进窗口（右端 pill 上展开时不能把面板顶出窗外）；
 *   - 高度按内容算，超过可用高度就截断并标记 scrolls（由面板自己滚）。
 */
function panelSize(opts) {
  const o = opts || {};
  const mode = o.mode === 'grid' ? 'grid' : 'list';
  const count = Math.max(0, Number(o.count) || 0);
  const windowWidth = Math.max(200, Number(o.windowWidth) || 1200);
  const windowHeight = Math.max(200, Number(o.windowHeight) || 800);
  const anchorLeft = Number(o.anchorLeft) || 0;

  const usableW = Math.max(160, windowWidth - EDGE * 2);
  // 先按两列算；窗口放不下两列就退回**一列**。
  // 不退回的话，宽度被夹到 <484 时列宽被压扁，而格子高度还是 132 ——
  // 缩略图变成竖长条、只能看到中间一条（"缩略图乱了"最像的一种）。
  // 判据只看窗口宽度，不看 DPI：CSS 像素 = DIP，两端一致。
  let cols = mode === 'grid' ? GRID_COLS : 1;
  let width = mode === 'grid'
    ? PAD * 2 + GRID_COL_W * cols + GAP * (cols - 1)
    : LIST_W;
  if (mode === 'grid' && width > usableW) {
    cols = 1;
    width = PAD * 2 + GRID_COL_W;
  }

  const pitch = GRID_THUMB_H + GRID_TITLE_H + GAP;
  let contentH;
  if (mode === 'grid') {
    const rows = Math.max(1, Math.ceil(count / cols));
    contentH = BODY_BORDER + HEADER_H + PAD * 2 + rows * pitch - GAP;
  } else {
    contentH = BODY_BORDER + HEADER_H + PAD * 2 + Math.max(1, count) * LIST_ROW_H;
  }

  const maxH = Math.max(120, windowHeight - TOP - EDGE);
  let height = Math.min(contentH, maxH);
  const scrolls = contentH > maxH;

  // 超高处**按整行截**，不要留半行。
  // 为什么：10 页一组的宫格是 6 行、需要滚动，直接 min() 会在第 5 行中间切断 ——
  // 一排缩略图只有上半截，标题留在下面看不见，用起来就是"显示不全 / 错乱"
  // （2026-12-05 用户报的现象）。截到整行以后，画面每块都是完整的，剩下的靠滚。
  if (scrolls) {
    const per = mode === 'grid' ? pitch : LIST_ROW_H;
    const usable = maxH - HEADER_H - PAD * 2 - BODY_BORDER;
    const fit = Math.max(1, Math.floor(usable / per));
    // 宫格的最后一行后面没有 gap，所以减一个 GAP。
    height = BODY_BORDER + HEADER_H + PAD * 2 + fit * per - (mode === 'grid' ? GAP : 0);
  }
  const x = Math.max(EDGE, Math.min(Math.round(anchorLeft), windowWidth - width - EDGE));

  return {
    x,
    y: TOP,
    width: Math.min(width, Math.max(160, windowWidth - EDGE * 2)),
    height,
    cols,
    mode,
    scrolls,
  };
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
  const group = r.group || null;
  const mode = r.mode === 'grid' ? 'grid' : 'list';
  if (!group || group === HUMAN) return 'ignore';
  if (!cur.visible) return 'show';
  if (cur.group !== group) return 'show';
  // 同一组：请求的形态和开着的形态一样 → 点它等于收起 / 悬停它等于没动
  if (cur.mode === mode) return mode === 'grid' ? 'hide' : 'ignore';
  // 形态不同：悬停（list）绝不能把宫格打掉，只有点击（grid）才是升级
  return mode === 'list' ? 'ignore' : 'show';
}

module.exports = {
  HUMAN,
  TOP,
  EDGE,
  HEADER_H,
  BODY_BORDER,
  PAD,
  LIST_ROW_H,
  LIST_W,
  GRID_COLS,
  GRID_COL_W,
  GRID_THUMB_H,
  GRID_TITLE_H,
  GAP,
  THUMB_CAPTURE_W,
  itemsForGroup,
  groupMeta,
  panelSize,
  resolveAction,
};
