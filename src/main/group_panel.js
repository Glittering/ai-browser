// main/group_panel.js — 标签组浮层的生命周期。
//
// 为什么是独立视图而不是标签栏里的一段 DOM：
// 标签栏视图固定 86px 高（42 标签行 + 44 工具栏），往下弹的内容会被视图自己的
// 边界裁掉；要让标签栏"长高"就得把页面视图往下推 —— 那正是本项目历史上闪烁/
// 几何脱节的来源（见 SPEC 渲染三宗罪）。所以浮层单独占一块矩形，压在页面之上，
// 收起来时 setVisible(false)，全程不碰页面视图的几何。
//
// 三种状态：
//   list  —— 悬停 pill：竖着列出这一组的页面（标题完整，不靠 tooltip 猜）
//   grid  —— 点击 pill：缩略图宫格，一眼看到每页长什么样，点谁切谁
//   hidden
//
// 放在主进程的理由：缩略图要用 webContents.capturePage()，那是主进程才有的东西。
// 几何/开关这类判据全部走 shared/group_panel.cjs（纯函数，可单测），这里只做边。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createView, attach, detach, raise, childrenOf } from './view_layer.js';
import groupPanel from '../shared/group_panel.cjs';
import viewLiveness from '../shared/view_liveness.cjs';

const { isAlive, frameAlive } = viewLiveness;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 鼠标离开面板后等一小会儿再收。不加这段，从 pill 移到面板、或从面板移回 pill
// 时中间那一瞬的 mouseleave 会把面板闪掉（两个视图之间的过界必然产生一次 leave）。
const LEAVE_GRACE_MS = 220;
const PANEL_BORDER_RADIUS = 12;

/**
 * @param {object} deps
 *   getWindow()      -> BrowserWindow
 *   getPageManager() -> PageManager
 *   onState(state)   -> 通知标签栏（门铃：哪个组的面板开着）
 */
export function createGroupPanel(deps) {
  const getWindow = deps.getWindow;
  const getPageManager = deps.getPageManager;
  const onState = deps.onState || (() => {});
  const getCursorScreenPoint = deps.getCursorScreenPoint || null;

  let view = null;
  let nativeBorderRadiusApplied = false;
  let visible = false;
  let group = null;
  let mode = 'list';
  let tabId = null;        // mode='tab' 时正在预览的那一页
  let anchorLeft = 0;
  let anchorTop = null;    // null → 用默认 TOP（标签栏浮层）；侧栏预览传侧栏顶 / 悬停行位置
  let sig = '';
  let hideTimer = null;
  let thumbToken = 0;
  let lastPayload = null;   // 视图还在加载时 push 会落空，加载完补一次
  let lastScrolls = false;  // 这一屏放不下（要滚）—— 由测量结果决定，不是算的
  // 渲染层报回来的**真实**几何（head/row/content，单位 CSS px）与据此定下的高度。
  // 这是主进程对布局唯一的信息来源：它不再自己算格子、行高、滚动条。
  let lastMeasure = null;
  let lastFit = null;
  // 每次 push 递增，渲量测量回执带上它 —— 旧载荷的测量（比如刚换了组）不能拿来
  // 决定新面板的高度。
  let pushSeq = 0;
  // 缩略图这一路的计数：宫格里只有"加载中 / 图"两种外部现象，抓不到时分不清
  // 是"这一页没画过"还是"这条路坏了"。这些数字经 ui.panel_debug 暴露出来。
  const thumbStats = { requested: 0, got: 0, pushed: 0, failed: 0, last_error: null, reuses: 0 };
  // 已经抓到的缩略图（tab id → data URL / null=抓不到）。为什么必须有：
  // 页面标题一变（agent 正在导航时每 2s 都会变），refresh 就会重推一份 payload，
  // 面板整块重画 —— 没有缓存的话，已经显示好的图会被占位符替换，然后重新抓，
  // 而重新抓的途中标题可能又变了……用户看到的就是"一直加载中"。
  // 缓存按 id 存，重推时直接带回去；只在 id 集合变化时才需要新抓。
  const thumbCache = new Map();
  let thumbKey = '';

  /**
   * 这一组能不能再加一页（无痕组 / 人自己新建的标签组有「+」）。判据是 pageManager 的
   * kind —— 不从 group id 的前缀反推（那会造出第二个真相源）。
   */
  function canAddIn(groupId) {
    const pm = getPageManager();
    if (!pm || typeof pm.groupMeta !== 'function') return false;
    try {
      const kind = (pm.groupMeta(groupId) || {}).kind;
      return kind === 'private' || kind === 'user';
    } catch (_) { return false; }
  }

  function wantsThumbs(m) {
    return m === 'grid' || m === 'rail' || m === 'tab';
  }

  function windowUsable() {
    const win = getWindow();
    return win && !win.isDestroyed() ? win : null;
  }

  function ensureView() {
    const win = windowUsable();
    if (!win) return null;
    if (isAlive(view) && frameAlive(view)) return view;
    if (view) { try { detach(win, view); } catch { /* 已销毁 */ } }
    try {
      view = createView({
        webPreferences: { contextIsolation: false, nodeIntegration: true },
      });
      // 圆角必须施加在原生 View 上，而不只是 HTML body。
      // WebContentsView 继承 Electron.View；setBorderRadius 会裁剪原生表面本身。
      // 只用 CSS border-radius 会留下矩形 native surface，透明背景也不能代替原生裁剪。
      // 背景色跟随当前主题（不能写死暗色）：首帧/重新显示时原生表面会先露出来，
      // 写死深色会在浅色主题里闪一下黑块。
      const bg = typeof deps.getPanelBackground === 'function' ? deps.getPanelBackground() : '#FDFCFA';
      view.setBackgroundColor(bg);
      view.setBorderRadius(PANEL_BORDER_RADIUS);
      nativeBorderRadiusApplied = true;
      attach(win, view);
      // 预创建时保持隐藏，等 show() 排好 bounds 再显示
      try { if (typeof view.setVisible === 'function') view.setVisible(false); } catch { /* 旧内核忽略 */ }
      view.webContents.loadFile(path.join(__dirname, '../renderer/group_panel.html'));
      // 第一次打开时视图还在加载，push() 必然落空 —— 加载完补一次，
      // 否则用户看到的是一个"空的深色方块"，且要等下一次内容变化才会有东西。
      view.webContents.on('did-finish-load', () => {
        if (visible && lastPayload) execRender(lastPayload);
      });
      view.webContents.on('render-process-gone', () => {
        // 面板崩了就安静地放弃这一块，下次打开重建。不需要自愈循环：
        // 它是按需出现的装饰视图，不是承载页面内容的那个。
        try { detach(win, view); } catch { /* 已销毁 */ }
        view = null;
        visible = false;
        onState({ open: null, mode: 'list' });
      });
      return view;
    } catch {
      view = null;
      return null;
    }
  }

  function setShown(on) {
    if (!view) return;
    try {
      if (typeof view.setVisible === 'function') view.setVisible(on);
      // 双保险：万一本版 Electron 的 setVisible 只是"不画"但仍在收鼠标事件，
      // 一块隐形的面板会把下面页面的点击全吃掉 —— 那是很难查的那种 bug。
      // 收起来时顺手把矩形清零，下次打开一定会先 setBounds，不会残留。
      if (!on) view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    } catch { /* 视图正在销毁 */ }
  }

  function payload(items) {
    const pm = getPageManager();
    const tabs = (pm && pm.listTabs()) || [];
    const single = mode === 'rail' || mode === 'tab';
    const meta = mode === 'tab'
      ? { label: (items[0] && items[0].title) || '', color: null, limit: null }
      : groupPanel.groupMeta(tabs, group);
    // 能不能在这一组里再加一页：无痕组 / 人新建的标签组有「+」。agent 的组归它自己管
    // （人的页跑进去会打乱它的页数与清理）。
    return {
      // 布局参数一个都不下发：列数、格子尺寸、行高全由 CSS 决定；"可滚动"
      // 提示由渲染层按自己的溢出情况写。这里只给数据（哪几页、什么标题、哪张图）。
      seq: ++pushSeq,
      mode,
      group,
      can_add: mode !== 'tab' && canAddIn(group),
      label: meta.label,
      color: meta.color,
      limit: meta.limit,
      items: items.map((it) => {
        const cached = thumbCache.has(it.id) ? thumbCache.get(it.id) : undefined;
        return {
          id: it.id,
          title: it.title,
          url: it.url,
          active: it.active,
          // thumb_done 区分"还没抓"和"抓不到"：前者显示"加载中"，后者"暂无预览"。
          // 少了这一位，两者都会停在"加载中"，看的人会以为面板卡住了。
          thumb: cached || null,
          thumb_done: thumbCache.has(it.id),
        };
      }),
    };
  }

  function signatureOf(items) {
    const pm = getPageManager();
    const label = mode === 'tab'
      ? (items[0] && items[0].title) || ''
      : (pm && typeof pm.groupMeta === 'function' ? (pm.groupMeta(group) || {}).label || '' : '');
    return group + '|' + mode + '|' + (mode === 'tab' ? tabId : '') + '|' + label + '|' +
      items.map((i) => i.id + ':' + (i.active ? 1 : 0) + ':' + i.title).join(',');
  }

  function execRender(data) {
    if (!isAlive(view) || !frameAlive(view)) return;
    try {
      view.webContents.executeJavaScript(
        'window.__render && window.__render(' + JSON.stringify(data) + ')'
      ).catch(() => {});
    } catch { /* 页面还没加载完：did-finish-load 会补 */ }
  }

  function push(items) {
    lastPayload = payload(items);
    execRender(lastPayload);
  }

  /**
   * 缩略图逐张补。2 路并发：8 张全并发会让主进程和 GPU 同时忙一阵，而这是
   * "人正在看"的交互；全串行又在"全是没画过的后台页"时要等 8×1.2s。
   * 2 路是这两者之间的折中，图还是一张张出现（谁先抓到先给谁）。
   */
  async function loadThumbs(items, token) {
    const pm = getPageManager();
    if (!pm || typeof pm.thumb !== 'function') return;
    const queue = items.slice();
    const worker = async () => {
      while (queue.length) {
        if (token !== thumbToken) return;
        const it = queue.shift();
        if (thumbCache.has(it.id)) { thumbStats.reuses++; continue; }
        let url = null;
        thumbStats.requested++;
        try {
          url = await pm.thumb(it.id, { width: groupPanel.THUMB_CAPTURE_W, timeoutMs: 1200 });
        } catch (e) {
          url = null;
          thumbStats.last_error = String((e && e.message) || e);
        }
        if (url) thumbStats.got++; else thumbStats.failed++;
        thumbCache.set(it.id, url || null);
        if (token !== thumbToken) return;
        if (!isAlive(view) || !frameAlive(view)) { thumbStats.last_error = 'panel not alive'; continue; }
        // 抓不到也要回一个 null：面板会把"加载中"换成"暂无预览"。
        // 静默跳过的话，那一格会永远停在"加载中"，看的人以为卡住了。
        try {
          view.webContents.executeJavaScript(
            'window.__thumb && window.__thumb(' + it.id + ',' + JSON.stringify(url || null) + ')'
          ).then(() => { thumbStats.pushed++; })
            .catch((e) => { thumbStats.last_error = 'exec: ' + String((e && e.message) || e); });
        } catch (e) {
          thumbStats.last_error = 'exec-sync: ' + String((e && e.message) || e);
        }
      }
    };
    await Promise.all([worker(), worker()]);
  }

  /** 内容区（屏幕坐标系，与窗口内容区完全重合）。 */
  function contentBoundsOf(win) {
    const raw = win.getContentBounds();
    return {
      x: raw.x || 0,
      y: raw.y || 0,
      width: Math.max(0, raw.width),
      height: Math.max(0, raw.height),
    };
  }

  function place(size) {
    if (!view) return;
    const next = { x: size.x, y: size.y, width: size.width, height: size.height };
    // setBounds 即使给出相同矩形也会进入原生 view 层。refresh() 可能由导航、
    // 标题更新等频繁触发；无变化时不碰原生层，避免无意义的命中区/合成层抖动。
    try {
      const current = view.getBounds();
      if (!current || current.x !== next.x || current.y !== next.y ||
          current.width !== next.width || current.height !== next.height) {
        view.setBounds(next);
      }
    } catch {
      try { view.setBounds(next); } catch { /* 视图正在销毁 */ }
    }
    const win = windowUsable();
    // 只在确实被别的视图盖住时才置顶。重复 addChildView 会重排原生视图树，
    // 没有必要每次 refresh 都做一遍（鼠标正在面板上时尤其不应该）。
    if (win) {
      let alreadyTop = false;
      try {
        const children = childrenOf(win);
        alreadyTop = Array.isArray(children) && children.length > 0 &&
          children[children.length - 1] === view;
      } catch { /* 旧内核或窗口销毁中：按未置顶处理 */ }
      if (!alreadyTop) { try { raise(win, view); } catch { /* 已销毁 */ } }
    }
  }

  /**
   * 渲染层报回的内容高度 → 定最终高度。
   *
   * 这是整套几何唯一的收敛点：面板先在"估算高度"上画出来（可能高一帧矮一帧，
   * 没人看得见），渲染完把 content_h 报回来，这里夹进窗口、setBounds 一次；
   * 之后再测量得到同样的数（差 <1px 就不再 setBounds），不会来回抖。
   *
   * @param {{seq:number, head_h:number, content_h:number}} m
   * @returns {{height:number, scrolls:boolean}|null}
   */
  function applyMeasure(m) {
    if (!visible || !view || !m) return null;
    if (Number(m.seq) !== pushSeq) return null;   // 旧载荷的量测，丢掉
    const win = windowUsable();
    if (!win) return null;
    let bounds = null;
    try { bounds = view.getBounds(); } catch { return null; }
    const content = contentBoundsOf(win);
    const fit = groupPanel.fitHeight({
      content_h: m.content_h,
      max_h: content.height - (Number(bounds.y) || 0) - groupPanel.EDGE,
    });
    lastMeasure = m;
    lastFit = fit;
    lastScrolls = fit.scrolls === true;
    if (Math.abs(bounds.height - fit.height) >= 1) {
      place({ x: bounds.x, y: bounds.y, width: bounds.width, height: fit.height });
    }
    return fit;
  }

  /** 打开（或按 resolveAction 的结论收起/忽略）。返回最终是否可见。 */
  function show(req) {
    const r = req || {};
    const reqMode = groupPanel.normalizeMode(r.mode);
    const action = groupPanel.resolveAction(
      { visible, group, mode, tab: tabId },
      { group: r.group, mode: reqMode, tab: r.tab }
    );
    if (action === 'ignore') return visible;
    if (action === 'hide') { hide(); return false; }
    const prevKey = visible ? mode + '|' + (mode === 'tab' ? tabId : group) : '';

    const win = windowUsable();
    const pm = getPageManager();
    if (!win || !pm) return false;

    const tabs = pm.listTabs();
    let items;
    if (reqMode === 'tab') {
      const tid = Number(r.tab);
      const target = tabs.find((t) => t.id === tid);
      if (!target) { hide(); return false; }
      items = [groupPanel.itemOfTab(target)];
    } else {
      items = groupPanel.itemsForGroup(tabs, r.group);
      if (!items.length) { hide(); return false; }
    }

    group = reqMode === 'tab' ? null : r.group;
    tabId = reqMode === 'tab' ? Number(r.tab) : null;
    mode = reqMode;
    if (typeof r.anchorLeft === 'number') anchorLeft = r.anchorLeft;
    anchorTop = Number.isFinite(Number(r.anchorTop)) ? Number(r.anchorTop) : null;

    const v = ensureView();
    if (!v) return false;

    const bounds = contentBoundsOf(win);
    const nextKey = mode + '|' + (mode === 'tab' ? tabId : group);
    // 换形态/换对象时不沿用上一块面板的高度估算：单页预览接在竖向预览栏后面
    // 会先画出一整屏空白再缩回去；用默认估算起步，下一帧由渲染层测量纠正。
    const est = prevKey === nextKey && lastFit ? lastFit.height : undefined;
    place(groupPanel.panelSize({
      mode,
      anchorLeft,
      anchorTop: anchorTop === null ? undefined : anchorTop,
      windowWidth: bounds.width,
      windowHeight: bounds.height,
      est,
    }));
    setShown(true);
    visible = true;
    cancelHide();
    push(items);
    sig = signatureOf(items);
    const key = mode + '|' + items.map((i) => i.id).join(',');
    if (key !== thumbKey) {
      thumbKey = key;
      thumbToken++;
      if (wantsThumbs(mode)) loadThumbs(items, thumbToken);
    }
    onState({ open: group, mode, tab: tabId });
    return true;
  }

  function hide(silent) {
    cancelHide();
    thumbToken++;
    // 收起就丢缓存：页在后台可能已经换过内容，下次打开重抓一遍才是真相。
    // （重推 payload 时的复用只针对"面板开着期间"的那几秒。）
    thumbCache.clear();
    thumbKey = '';
    const was = visible;
    visible = false;
    group = null;
    tabId = null;
    mode = 'list';
    anchorTop = null;
    setShown(false);
    if (was && silent !== true) onState({ open: null, mode: 'list', tab: null });
  }

  function cancelHide() {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
  }

  /**
   * 鼠标离开面板：给一小段宽限，期间 enter() 可以取消。
   *
   * 标签栏与面板属于两个独立 WebContents；它们发出的 enter/leave IPC 之间
   * 没有跨发送方的全局顺序保证。迟到的 leave 可能排在 enter 后面到达。
   * 所以定时器到期不能只相信历史事件，必须检查此刻的真实鼠标位置。
   */
  function cursorKeepsPanelOpen() {
    if (typeof getCursorScreenPoint !== 'function' || !view) return false;
    const win = windowUsable();
    if (!win) return false;
    try {
      const point = getCursorScreenPoint();
      const content = contentBoundsOf(win);
      const bounds = view.getBounds();
      if (!point || !content || !bounds) return false;
      const x = Number(point.x) - Number(content.x || 0);
      const y = Number(point.y) - Number(content.y || 0);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false;

      const overPanel =
        x >= bounds.x && x < bounds.x + bounds.width &&
        y >= bounds.y && y < bounds.y + bounds.height;
      // 标签栏与面板是两个原生视图。面板离开后回到标签行时也必须保留；
      // TOP 正是面板顶边（标签行下沿），因此 [0, TOP) 是触发区的稳定几何边界。
      const overTriggerRow =
        x >= 0 && x < content.width &&
        y >= 0 && y < groupPanel.TOP;
      return overPanel || overTriggerRow;
    } catch {
      return false;
    }
  }

  function scheduleHide() {
    if (!visible) return;
    // 侧栏预览栏是点击开关的：鼠标离开不清，由再次点击 / 切换页面 / 关闭侧栏 / Esc 收。
    if (mode === 'rail') return;
    // 单页悬浮预览只在悬停那一行时存在：离开即收。
    if (mode === 'tab') { hide(); return; }
    cancelHide();
    hideTimer = setTimeout(() => {
      hideTimer = null;
      // 迟到/乱序的 leave 不得关闭鼠标当前仍处于面板或标签行触发区。
      if (cursorKeepsPanelOpen()) return;
      hide();
    }, LEAVE_GRACE_MS);
  }

  /**
   * 定时对齐（跟标签栏那 2s 刷新同一条链）。做三件事：
   *   1. 组没了 / 页全关了 → 收起；
   *   2. 内容变了（新开了一页、标题变了、换了活跃页）→ 重推一份；
   *   3. 重新置顶 —— 有页面被 setActive 提上来时它会盖住面板。
   */
  function refresh() {
    if (!visible) return;
    const win = windowUsable();
    const pm = getPageManager();
    if (!win || !pm) { hide(); return; }
    const tabs = pm.listTabs();
    let items;
    if (mode === 'tab') {
      const target = tabs.find((t) => t.id === tabId);
      if (!target) { hide(); return; }
      items = [groupPanel.itemOfTab(target)];
    } else {
      items = groupPanel.itemsForGroup(tabs, group);
      if (!items.length) { hide(); return; }
    }
    // 每轮都重摆一次：位置/宽度可能因为窗口变化而不同（宽度是策略，不是布局），
    // 顺手 raise 一下（有页面被 setActive 提上来时会盖住面板）。高度仍用上次
    // 拟合结果，渲染层测量后会自己纠正。
    const bounds = contentBoundsOf(win);
    place(groupPanel.panelSize({
      mode,
      anchorLeft,
      anchorTop: anchorTop === null ? undefined : anchorTop,
      windowWidth: bounds.width,
      windowHeight: bounds.height,
      est: lastFit && lastFit.height,
    }));
    const next = signatureOf(items);
    if (next !== sig) {
      sig = next;
      push(items);
      const key = mode + '|' + items.map((i) => i.id).join(',');
      if (wantsThumbs(mode) && key !== thumbKey) { thumbKey = key; thumbToken++; loadThumbs(items, thumbToken); }
    }
  }

  function destroy() {
    cancelHide();
    thumbToken++;
    const win = windowUsable();
    if (view && win) { try { detach(win, view); } catch { /* 已销毁 */ } }
    view = null;
    visible = false;
  }

  /**
   * 在浮层自己的渲染进程里跑一段 JS，把结果带回来（**只给 ui.panel_debug 用**）。
   *
   * 为什么需要：图抓到了、也 time 到了，可格子还停在"加载中" —— 这种"主进程认为
   * 推成功、界面却没变"的裂缝，从外面只能看到结果，看不到 `body` 里到底有几个
   * `.cell`、`__thumb` 有没有找到它。宁可开一个只读的探针，也别靠猜。
   */
  /**
   * 自检：这一块面板**实际画出来的**样子有没有毛病。
   *
   * 存在的理由：主进程按常量算几何，渲染层按 CSS 排版 —— 两边的字体、滚动条、
   * 边框、缩放只要有一处不同，就会出现"最后一行被削掉一条""格子里只剩半个缩略图"
   * 这类只在某些机器上出现的问题（2026-12-05 用户在 Windows 上反馈）。靠人描述
   * 很难定位，所以在渲染进程里把真实几何量出来，连平台/DPR 一起回执。
   *
   * @returns {Promise<object>} { ok, platform, dpr, bounds, dom, thumbs, problems }
   */
  async function check() {
    let bounds = null;
    try { bounds = view && view.getBounds ? view.getBounds() : null; } catch { bounds = null; }
    if (!visible) return { ok: false, error: 'panel not visible', platform: process.platform };
    const js = `(()=>{
      const bodyEl=document.getElementById('body'), head=document.getElementById('head'), grid=document.getElementById('grid');
      if(!bodyEl||!head) return null;
      const br=bodyEl.getBoundingClientRect();
      const cells=[...document.querySelectorAll('.cell')].map(c=>{const r=c.getBoundingClientRect();
        return {top:r.top-br.top, bottom:r.bottom-br.top, left:r.left-br.left, w:r.width, h:r.height,
                img:!!c.querySelector('img'), ph:!!c.querySelector('.ph')};});
      return {
        dpr: window.devicePixelRatio,
        innerW: window.innerWidth, innerH: window.innerHeight,
        headH: head.getBoundingClientRect().height,
        bodyClientH: bodyEl.clientHeight, bodyScrollH: bodyEl.scrollHeight,
        bodyClientW: bodyEl.clientWidth, bodyScrollW: bodyEl.scrollWidth,
        cols: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 1,
        cells: cells.length,
        imgs: cells.filter(c=>c.img).length,
        halfRow: cells.filter(c=>c.top < br.height-1 && c.bottom > br.height+1).length,
        outOfView: cells.filter(c=>c.bottom > br.height+1).length,
        cellW: cells.length ? Math.round(cells[0].w) : 0,
        cellH: cells.length ? Math.round(cells[0].h) : 0,
        cellMinW: cells.length ? Math.round(Math.min.apply(null, cells.map(c=>c.w))) : 0,
        cellMaxW: cells.length ? Math.round(Math.max.apply(null, cells.map(c=>c.w))) : 0,
        cellMinH: cells.length ? Math.round(Math.min.apply(null, cells.map(c=>c.h))) : 0,
        cellMaxH: cells.length ? Math.round(Math.max.apply(null, cells.map(c=>c.h))) : 0,
        // 缩略图框本身的宽高：宽度必须等于格子宽度（铺满），比例由 CSS 的
        // aspect-ratio 决定 —— 只要这两条成立，图就不可能被拉伸或裁切。
        thumbW: (function(){var t=document.querySelector('.cell .thumb');return t?Math.round(t.getBoundingClientRect().width):0;})(),
        thumbH: (function(){var t=document.querySelector('.cell .thumb');return t?Math.round(t.getBoundingClientRect().height):0;})(),
        twAr: grid ? getComputedStyle(grid).getPropertyValue('--tw-ar').trim() : '',
      };
    })()`;
    const dom = await inspect(js);
    if (!dom || dom.ok !== true || !dom.value) {
      return { ok: false, error: 'panel dom not readable', platform: process.platform, bounds, thumbs: { ...thumbStats } };
    }
    const d = dom.value;
    const problems = [];
    // 末行露出一部分：滚动容器本来就这样（内容放得下却还越界才是问题，见下一条）。
    if (d.halfRow > 0 && lastScrolls !== true) problems.push('half-row-clipped');
    if (lastScrolls !== true && d.outOfView > 0) problems.push('overflow-without-scroll');
    // 主进程定的高度必须已经落到实际视图上（测量→setBounds 没生效就是这里）
    if (lastFit && Math.abs((bounds ? bounds.height : 0) - lastFit.height) > 1) {
      problems.push('height-not-applied');
    }
    if (mode === 'grid' && d.cellW > 0) {
      // 所有格子必须一样大。不一样说明列宽被压扁/换行了 —— "缩略图乱"最直接的样子。
      if (d.cellMinW && d.cellMaxW - d.cellMinW > 1) problems.push('cells-not-uniform');
      if (d.cellH && d.cellMaxH - d.cellMinH > 1) problems.push('cells-not-uniform');
      // 缩略图必须铺满格子（width:100%）：没铺满 = 图被拉伸或按原尺寸画
      if (d.thumbW > 0 && Math.abs(d.thumbW - d.cellW) > 1) problems.push('thumb-not-filled');
      if (d.cellW < 140) problems.push('cells-too-narrow');
    }
    if (mode === 'grid' && thumbStats.requested > 0 && d.imgs + 0 < d.cells - (canAddIn(group) ? 1 : 0) - thumbStats.failed) {
      problems.push('thumbs-missing');
    }
    return {
      ok: problems.length === 0,
      platform: process.platform,
      electron: process.versions && process.versions.electron,
      bounds, mode, group, group_label: null,
      native_border_radius: nativeBorderRadiusApplied ? PANEL_BORDER_RADIUS : null,
      dom: d,
      // 渲染层报回来的量测 + 据此拟合的高度：出问题时先看这两项
      measured: lastMeasure,
      fit: lastFit,
      thumbs: { ...thumbStats },
      problems,
    };
  }

  function inspect(js) {
    if (!isAlive(view) || !frameAlive(view)) return Promise.resolve({ ok: false, error: 'panel not alive' });
    try {
      return Promise.resolve(view.webContents.executeJavaScript(String(js)))
        .then((v) => ({ ok: true, value: v }))
        .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
    } catch (e) {
      return Promise.resolve({ ok: false, error: String((e && e.message) || e) });
    }
  }

  /** 启动后提前把面板视图和 HTML 载好，第一次悬停/点击时不再等加载。 */
  function preload() {
    try { ensureView(); } catch { /* 预热失败等 show() 再建 */ }
  }

  return {
    preload,
    show,
    hide,
    refresh,
    inspect,
    check,
    applyMeasure,
    scheduleHide,
    cancelHide,
    destroy,
    isVisible: () => visible,
    state: () => {
      let bounds = null;
      try { bounds = view && view.getBounds ? view.getBounds() : null; } catch { bounds = null; }
      return {
        open: visible ? group : null, mode: visible ? mode : 'list',
        tab: visible && mode === 'tab' ? tabId : null, bounds,
        native_border_radius: nativeBorderRadiusApplied ? PANEL_BORDER_RADIUS : null,
        measured: lastMeasure, fit: lastFit, scrolls: lastScrolls,
        thumbs: { ...thumbStats },
      };
    },
  };
}
