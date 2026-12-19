// main/group_panel.js — 标签组视图的生命周期（两层：常驻页面层 + 悬停预览层）。
//
// 为什么是独立视图而不是标签栏里的一段 DOM：
// 标签栏视图固定 86px 高（42 标签行 + 44 工具栏），往下弹的内容会被视图自己的
// 边界裁掉；要让标签栏"长高"就得把页面视图往下推 —— 那正是本项目历史上闪烁/
// 几何脱节的来源（见 SPEC 渲染三宗罪）。所以视图单独占一块矩形，不碰标签栏几何。
//
// 两个 WebContentsView，对应两种生命周期完全不同的东西：
//   page    —— 点击标签组：铺满页面盒子的常驻大页面（卡片网格）。它像页面一样
//              待着，不随鼠标离开消失；鼠标在它上面时，悬停预览还要浮在它上面。
//   preview —— 悬停浮层：list（悬停 pill 的竖列表）/ tab（悬停任一标签的单页卡）。
//              它是一次性的，鼠标离开就收；锚在触发元素旁边，按测量定高。
//
// 为什么必须分成两层：同一个 WebContentsView 不可能同时"铺满整页"又"只在标签
// 旁边弹一小块"。把两者塞进一个视图，结果是页面开着时悬停预览要么失效、要么
// 把页面顶掉 —— 这就是 2026-12-19 用户报的那个 bug。视图分开后，两者共用同一份
// 渲染 HTML（group_panel.html）、同一份缩略图缓存和同一套数据判据，只是各管各的
// 矩形与显示周期。
//
// 放在主进程的理由：缩略图要用调试器/捕获接口，那是主进程才有的东西。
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
 *   getPageBox()     -> {x,y,width,height} 页面盒子（page 形态铺满的矩形）
 *   onState(state)   -> 通知标签栏（门铃：哪一组的预览/页面开着）
 */
export function createGroupPanel(deps) {
  const getWindow = deps.getWindow;
  const getPageManager = deps.getPageManager;
  const onState = deps.onState || (() => {});
  const getCursorScreenPoint = deps.getCursorScreenPoint || null;

  // ── 缩略图：两层共用一份缓存 ───────────────────────────────────────────
  // 页面层和预览层经常在看同一页（悬停的正是页面里某张卡片）。共用缓存才能避免
  // 同一张缩略图在同一天内被抓两遍，也能让"页面先抓到、预览后打开"直接命中。
  const thumbStats = { requested: 0, got: 0, pushed: 0, failed: 0, last_error: null, reuses: 0 };
  const thumbCache = new Map();     // tab id → data URL / null=抓不到
  const thumbPending = new Map();   // tab id → 进行中的抓取 Promise
  let thumbGen = 0;

  function clearThumbCache() {
    thumbGen++;
    thumbCache.clear();
    thumbPending.clear();
  }

  function maybeClearThumbCache() {
    if (page.visible || preview.visible) return;
    clearThumbCache();
  }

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
    return m === 'page' || m === 'tab';
  }

  function windowUsable() {
    const win = getWindow();
    return win && !win.isDestroyed() ? win : null;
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

  /** 页面盒子（内容区里属于网页卡片的那块矩形）：page 层直接铺在这里。 */
  function pageBox() {
    let box = null;
    try {
      if (typeof deps.getPageBox === 'function') box = deps.getPageBox();
    } catch (_) { box = null; }
    if (box && Number(box.width) > 0 && Number(box.height) > 0) {
      return {
        x: Math.max(0, Math.round(Number(box.x) || 0)),
        y: Math.max(0, Math.round(Number(box.y) || 0)),
        width: Math.max(0, Math.round(Number(box.width) || 0)),
        height: Math.max(0, Math.round(Number(box.height) || 0)),
      };
    }
    const win = windowUsable();
    const b = win ? contentBoundsOf(win) : { x: 0, y: 0, width: 1280, height: 800 };
    return { x: 0, y: 0, width: b.width, height: b.height };
  }

  // ── 一个 WebContentsView 的通用壳：建/挂/摆/置顶/销毁 ─────────────────
  function createSurface(name, hooks) {
    let view = null;
    let radiusApplied = false;

    function ensure() {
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
        try { view.setBackgroundColor(bg); } catch { /* 旧内核忽略 */ }
        try { view.setBorderRadius(PANEL_BORDER_RADIUS); radiusApplied = true; } catch { /* 旧内核忽略 */ }
        attach(win, view);
        // 预创建时保持隐藏，等 show() 排好 bounds 再显示
        try { if (typeof view.setVisible === 'function') view.setVisible(false); } catch { /* 旧内核忽略 */ }
        view.webContents.loadFile(path.join(__dirname, '../renderer/group_panel.html'));
        // 第一次打开时视图还在加载，push() 必然落空 —— 加载完补一次，
        // 否则用户看到的是一个"空的方块"，且要等下一次内容变化才会有东西。
        view.webContents.on('did-finish-load', () => {
          if (view && isAlive(view) && hooks && typeof hooks.onReady === 'function') hooks.onReady();
        });
        view.webContents.on('render-process-gone', () => {
          // 这一层崩了就安静地放弃它，下次需要时重建。按需出现的视图，
          // 不是承载页面内容的那个，不需要自愈循环。
          try { detach(win, view); } catch { /* 已销毁 */ }
          view = null;
          if (hooks && typeof hooks.onGone === 'function') hooks.onGone();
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
        // 一块隐形的面板会把下面页面的点击全吃掉。收起来时顺手把矩形清零。
        if (!on) view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      } catch { /* 视图正在销毁 */ }
    }

    function isTop() {
      const win = windowUsable();
      if (!win) return false;
      try {
        const children = childrenOf(win);
        return Array.isArray(children) && children.length > 0 && children[children.length - 1] === view;
      } catch { return false; }
    }

    function raiseTop() {
      if (!view) return;
      const win = windowUsable();
      if (!win) return;
      if (isTop()) return;
      try { raise(win, view); } catch { /* 已销毁 */ }
    }

    function place(size, opts) {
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
      if (!opts || opts.raise !== false) raiseTop();
    }

    function exec(js) {
      if (!view || !isAlive(view) || !frameAlive(view)) return Promise.resolve(false);
      try {
        return Promise.resolve(view.webContents.executeJavaScript(String(js)))
          .then(() => true)
          .catch(() => false);
      } catch { return Promise.resolve(false); }
    }

    function inspect(js) {
      if (!view || !isAlive(view) || !frameAlive(view)) return Promise.resolve({ ok: false, error: 'panel not alive' });
      try {
        return Promise.resolve(view.webContents.executeJavaScript(String(js)))
          .then((v) => ({ ok: true, value: v }))
          .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
      } catch (e) {
        return Promise.resolve({ ok: false, error: String((e && e.message) || e) });
      }
    }

    function destroy() {
      const win = windowUsable();
      if (view && win) { try { detach(win, view); } catch { /* 已销毁 */ } }
      view = null;
    }

    return {
      name,
      ensure,
      setShown,
      place,
      raiseTop,
      isTop,
      exec,
      inspect,
      destroy,
      hasView: () => !!view,
      getView: () => view,
      radiusApplied: () => radiusApplied,
    };
  }

  // ── 两层状态 ─────────────────────────────────────────────────────────────
  const page = {
    kind: 'page',
    surface: null,
    visible: false,
    group: null,
    lastPayload: null,
    pushSeq: 0,
    sig: '',
    thumbKey: '',
    thumbToken: 0,
  };
  const preview = {
    kind: 'preview',
    surface: null,
    visible: false,
    group: null,
    mode: 'list',
    tab: null,
    anchorLeft: 0,
    anchorTop: null,   // null → 用默认 TOP（标签栏竖列表）；单页预览传锚点
    lastPayload: null,
    pushSeq: 0,
    sig: '',
    thumbKey: '',
    thumbToken: 0,
    hideTimer: null,
    lastMeasure: null,
    lastFit: null,
    lastScrolls: false,
  };

  page.surface = createSurface('page', {
    onReady: () => { if (page.visible && page.lastPayload) renderLane(page, page.lastPayload); },
    onGone: () => {
      const was = page.visible;
      page.visible = false;
      page.group = null;
      page.lastPayload = null;
      page.sig = '';
      page.thumbToken++;
      maybeClearThumbCache();
      if (was) onState();
    },
  });
  preview.surface = createSurface('preview', {
    onReady: () => { if (preview.visible && preview.lastPayload) renderLane(preview, preview.lastPayload); },
    onGone: () => {
      const was = preview.visible;
      preview.visible = false;
      preview.group = null;
      preview.mode = 'list';
      preview.tab = null;
      preview.lastPayload = null;
      preview.sig = '';
      preview.thumbToken++;
      maybeClearThumbCache();
      if (was) onState();
    },
  });

  function laneMode(lane) {
    return lane.kind === 'page' ? 'page' : preview.mode;
  }

  function payloadFor(lane, items) {
    const pm = getPageManager();
    const tabs = (pm && pm.listTabs()) || [];
    const mode = laneMode(lane);
    const group = lane.kind === 'page' ? page.group : preview.group;
    const meta = mode === 'tab'
      ? { label: (items[0] && items[0].title) || '', color: null, limit: null }
      : groupPanel.groupMeta(tabs, group);
    // 能不能在这一组里再加一页：无痕组 / 人新建的标签组有「+」。agent 的组归它自己管
    // （人的页跑进去会打乱它的页数与清理）。
    return {
      // 布局参数一个都不下发：列数、格子尺寸、行高全由 CSS 决定；"可滚动"
      // 提示由渲染层按自己的溢出情况写。这里只给数据（哪几页、什么标题、哪张图）。
      seq: ++lane.pushSeq,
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
          favicon: it.favicon || '',
          active: it.active,
          // thumb_done 区分"还没抓"和"抓不到"：前者显示"加载中"，后者"暂无预览"。
          // 少了这一位，两者都会停在"加载中"，看的人会以为面板卡住了。
          thumb: cached || null,
          thumb_done: thumbCache.has(it.id),
        };
      }),
    };
  }

  function signatureFor(lane, items) {
    const pm = getPageManager();
    const mode = laneMode(lane);
    const group = lane.kind === 'page' ? page.group : preview.group;
    const meta = mode === 'tab'
      ? { label: (items[0] && items[0].title) || '', color: null }
      : (pm && typeof pm.groupMeta === 'function' ? (pm.groupMeta(group) || {}) : {});
    return group + '|' + mode + '|' + (mode === 'tab' ? preview.tab : '') + '|' +
      (meta.label || '') + '|' + (meta.color || '') + '|' +
      items.map((i) => i.id + ':' + (i.active ? 1 : 0) + ':' + i.title + ':' + i.url + ':' + (i.favicon || '')).join(',');
  }

  function renderLane(lane, data) {
    lane.surface.exec('window.__render && window.__render(' + JSON.stringify(data) + ')');
  }

  function pushLane(lane, items) {
    lane.lastPayload = payloadFor(lane, items);
    renderLane(lane, lane.lastPayload);
  }

  /** 按 tab id 抓一张缩略图；并发请求同一页时共用同一个 Promise。 */
  function captureThumb(id) {
    if (thumbCache.has(id)) { thumbStats.reuses++; return Promise.resolve(thumbCache.get(id)); }
    if (thumbPending.has(id)) return thumbPending.get(id);
    const pm = getPageManager();
    if (!pm || typeof pm.thumb !== 'function') return Promise.resolve(null);
    const gen = thumbGen;
    const p = (async () => {
      let url = null;
      thumbStats.requested++;
      try {
        url = await pm.thumb(id, { width: groupPanel.THUMB_CAPTURE_W, timeoutMs: 1200 });
      } catch (e) {
        url = null;
        thumbStats.last_error = String((e && e.message) || e);
      }
      if (url) thumbStats.got++; else thumbStats.failed++;
      if (gen === thumbGen) thumbCache.set(id, url || null);
      return url || null;
    })().finally(() => { if (gen === thumbGen) thumbPending.delete(id); });
    thumbPending.set(id, p);
    return p;
  }

  /**
   * 缩略图逐张补。2 路并发：8 张全并发会让主进程和 GPU 同时忙一阵，而这是
   * "人正在看"的交互；全串行又在"全是没画过的后台页"时要等 8×1.2s。
   * 每层各有一份 token：收起/换组后旧任务自动作废，不会把旧图推到新内容上。
   */
  async function loadThumbs(lane, items) {
    const token = lane.thumbToken;
    const queue = items.slice();
    const worker = async () => {
      while (queue.length) {
        if (lane.thumbToken !== token || !lane.visible) return;
        const it = queue.shift();
        let url;
        if (thumbCache.has(it.id)) {
          url = thumbCache.get(it.id);
        } else {
          url = await captureThumb(it.id);
        }
        if (lane.thumbToken !== token || !lane.visible) return;
        if (!lane.surface.hasView()) { thumbStats.last_error = 'panel not alive'; continue; }
        // 抓不到也要回一个 null：界面会把"加载中"换成"暂无预览"。
        const ok = await lane.surface.exec(
          'window.__thumb && window.__thumb(' + it.id + ',' + JSON.stringify(url || null) + ')'
        );
        if (ok) thumbStats.pushed++;
      }
    };
    await Promise.all([worker(), worker()]);
  }

  function maybeLoadThumbs(lane, items) {
    if (!wantsThumbs(laneMode(lane))) {
      lane.thumbKey = '';
      lane.thumbToken++;
      return;
    }
    const key = items.map((i) => i.id).join(',');
    if (key === lane.thumbKey) return;
    lane.thumbKey = key;
    lane.thumbToken++;
    loadThumbs(lane, items);
  }

  // ── page 层 ──────────────────────────────────────────────────────────────
  function showPage(rawGroup) {
    const action = groupPanel.resolvePageAction(page.visible ? page.group : null, rawGroup);
    if (action === 'ignore') return page.visible;
    if (action === 'hide') { hidePreview(true); hidePage(); return false; }

    const win = windowUsable();
    const pm = getPageManager();
    if (!win || !pm) return false;
    const tabs = pm.listTabs();
    const items = groupPanel.itemsForGroup(tabs, rawGroup);
    if (!items.length) { hidePage(); return false; }

    // 点开组页面时把悬停预览收起（同一次点击，别让两层叠在中间态里）。
    hidePreview(true);
    page.group = rawGroup;
    const v = page.surface.ensure();
    if (!v) return false;
    page.surface.place(pageBox(), { raise: true });
    page.surface.setShown(true);
    page.visible = true;
    page.sig = signatureFor(page, items);
    pushLane(page, items);
    maybeLoadThumbs(page, items);
    onState();
    return true;
  }

  function hidePage(silent) {
    const was = page.visible;
    page.thumbToken++;
    page.thumbKey = '';
    page.lastPayload = null;
    page.visible = false;
    page.group = null;
    page.sig = '';
    page.surface.setShown(false);
    maybeClearThumbCache();
    if (was && silent !== true) onState();
  }

  /**
   * 页面盒子变了（窗口缩放 / 侧栏固定切换 / 底部横幅）：page 层跟着重摆并置顶。
   * 悬停浮层不跟着挪（它锚定在触发元素上），由主进程直接收起。
   */
  function relayoutPage() {
    if (!page.visible) return false;
    page.surface.place(pageBox(), { raise: true });
    // 若预览层恰好还开着，保持它在页面之上。
    if (preview.visible) preview.surface.raiseTop();
    return true;
  }

  // ── preview 层（list / tab）───────────────────────────────────────────────
  function placePreview(est) {
    const win = windowUsable();
    if (!win) return;
    const bounds = contentBoundsOf(win);
    preview.surface.place(groupPanel.panelSize({
      mode: preview.mode,
      anchorLeft: preview.anchorLeft,
      anchorTop: preview.anchorTop === null ? undefined : preview.anchorTop,
      windowWidth: bounds.width,
      windowHeight: bounds.height,
      est,
    }));
  }

  function showPreview(req) {
    const r = req || {};
    const reqMode = groupPanel.normalizeMode(r.mode) === 'tab' ? 'tab' : 'list';
    const action = groupPanel.resolvePreviewAction(
      { visible: preview.visible, group: preview.group, mode: preview.mode, tab: preview.tab },
      { group: r.group, mode: reqMode, tab: r.tab }
    );
    if (action === 'ignore') return preview.visible;

    const prevKey = preview.visible
      ? preview.mode + '|' + (preview.mode === 'tab' ? preview.tab : preview.group)
      : '';
    const win = windowUsable();
    const pm = getPageManager();
    if (!win || !pm) return false;

    const tabs = pm.listTabs();
    let items;
    if (reqMode === 'tab') {
      const tid = Number(r.tab);
      const target = tabs.find((t) => t.id === tid);
      if (!target) {
        if (preview.visible && preview.mode === 'tab') hidePreview();
        return preview.visible;
      }
      items = [groupPanel.itemOfTab(target)];
    } else {
      items = groupPanel.itemsForGroup(tabs, r.group);
      if (!items.length) {
        if (preview.visible && preview.mode === 'list' && preview.group === r.group) hidePreview();
        return preview.visible;
      }
    }

    preview.group = reqMode === 'tab' ? null : r.group;
    preview.tab = reqMode === 'tab' ? Number(r.tab) : null;
    preview.mode = reqMode;
    if (typeof r.anchorLeft === 'number' && Number.isFinite(r.anchorLeft)) preview.anchorLeft = r.anchorLeft;
    preview.anchorTop = Number.isFinite(Number(r.anchorTop)) ? Number(r.anchorTop) : null;

    const v = preview.surface.ensure();
    if (!v) return false;

    const nextKey = preview.mode + '|' + (preview.mode === 'tab' ? preview.tab : preview.group);
    // 换形态/换对象时不沿用上一块面板的高度估算：单页预览接在竖列表后面
    // 会先画出一整屏空白再缩回去；用默认估算起步，下一帧由渲染层测量纠正。
    const est = prevKey === nextKey && preview.lastFit ? preview.lastFit.height : undefined;
    placePreview(est);
    preview.surface.setShown(true);
    preview.visible = true;
    cancelHide();
    pushLane(preview, items);
    preview.sig = signatureFor(preview, items);
    maybeLoadThumbs(preview, items);
    onState();
    return true;
  }

  function hidePreview(silent) {
    cancelHide();
    const was = preview.visible;
    preview.thumbToken++;
    preview.thumbKey = '';
    preview.lastPayload = null;
    preview.visible = false;
    preview.group = null;
    preview.tab = null;
    preview.mode = 'list';
    preview.anchorTop = null;
    preview.sig = '';
    preview.lastMeasure = null;
    preview.lastFit = null;
    preview.lastScrolls = false;
    preview.surface.setShown(false);
    maybeClearThumbCache();
    if (was && silent !== true) onState();
  }

  /** 只收起"单页悬停预览"：侧栏/标签栏移开时用，不误伤标签组竖列表。 */
  function hidePreviewTab() {
    if (!preview.visible || preview.mode !== 'tab') return;
    hidePreview();
  }

  /** 统一入口：按请求形态分发到页面层 / 预览层。 */
  function show(req) {
    const r = req || {};
    if (groupPanel.normalizeMode(r.mode) === 'page') return showPage(r.group);
    return showPreview(r);
  }

  function hide(silent) {
    const was = page.visible || preview.visible;
    hidePreview(true);
    hidePage(true);
    if (was && silent !== true) onState();
  }

  function cancelHide() {
    if (preview.hideTimer) { clearTimeout(preview.hideTimer); preview.hideTimer = null; }
  }

  /**
   * 鼠标离开预览浮层：给一小段宽限，期间 enter() 可以取消。
   *
   * 标签栏与浮层属于两个独立 WebContents；它们发出的 enter/leave IPC 之间
   * 没有跨发送方的全局顺序保证。迟到的 leave 可能排在 enter 后面到达。
   * 所以定时器到期不能只相信历史事件，必须检查此刻的真实鼠标位置。
   */
  function cursorKeepsPanelOpen() {
    if (typeof getCursorScreenPoint !== 'function' || !preview.surface.hasView()) return false;
    const win = windowUsable();
    if (!win) return false;
    try {
      const point = getCursorScreenPoint();
      const content = contentBoundsOf(win);
      const bounds = preview.surface.getView().getBounds();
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
    if (!preview.visible) return;
    // 单页悬浮预览只在悬停那一行时存在：离开即收。
    if (preview.mode === 'tab') { hidePreview(); return; }
    cancelHide();
    preview.hideTimer = setTimeout(() => {
      preview.hideTimer = null;
      // 迟到/乱序的 leave 不得关闭鼠标当前仍处于面板或标签行触发区。
      if (cursorKeepsPanelOpen()) return;
      hidePreview();
    }, LEAVE_GRACE_MS);
  }

  /**
   * 渲染层报回的内容高度 → 定最终高度（只作用于悬停预览层）。
   *
   * 这是整套悬停几何唯一的收敛点：面板先在"估算高度"上画出来（可能高一帧矮一帧，
   * 没人看得见），渲染完把 content_h 报回来，这里夹进窗口、setBounds 一次；
   * 之后再测量得到同样的数（差 <1px 就不再 setBounds），不会来回抖。
   *
   * @param {{seq:number, head_h:number, content_h:number}} m
   * @returns {{height:number, scrolls:boolean}|null}
   */
  function applyMeasure(m) {
    if (!preview.visible || !preview.surface.hasView() || !m) return null;
    if (Number(m.seq) !== preview.pushSeq) return null;   // 旧载荷的量测，丢掉
    const win = windowUsable();
    if (!win) return null;
    let bounds = null;
    try { bounds = preview.surface.getView().getBounds(); } catch { return null; }
    const content = contentBoundsOf(win);
    const fit = groupPanel.fitHeight({
      content_h: m.content_h,
      max_h: content.height - (Number(bounds.y) || 0) - groupPanel.EDGE,
    });
    preview.lastMeasure = m;
    preview.lastFit = fit;
    preview.lastScrolls = fit.scrolls === true;
    if (Math.abs(bounds.height - fit.height) >= 1) {
      preview.surface.place({ x: bounds.x, y: bounds.y, width: bounds.width, height: fit.height });
    }
    return fit;
  }

  /**
   * 定时对齐（跟标签栏那 2s 刷新同一条链）。两层各自独立：
   *   1. 组没了 / 页全关了 → 收起对应层；
   *   2. 内容变了（新开了一页、标题变了、换了活跃页）→ 重推一份；
   *   3. 预览层重新置顶（但不能把页面层顶到它上面去）。
   */
  function refresh() {
    if (!preview.visible && !page.visible) return;
    const win = windowUsable();
    const pm = getPageManager();
    if (!win || !pm) { hide(); return; }
    const tabs = pm.listTabs();

    if (preview.visible) {
      let items = null;
      if (preview.mode === 'tab') {
        const target = tabs.find((t) => t.id === preview.tab);
        if (target) items = [groupPanel.itemOfTab(target)];
      } else {
        const found = groupPanel.itemsForGroup(tabs, preview.group);
        if (found.length) items = found;
      }
      if (!items) {
        hidePreview();
      } else {
        placePreview(preview.lastFit && preview.lastFit.height);
        const next = signatureFor(preview, items);
        if (next !== preview.sig) {
          preview.sig = next;
          pushLane(preview, items);
          maybeLoadThumbs(preview, items);
        }
      }
    }

    if (page.visible) {
      const items = groupPanel.itemsForGroup(tabs, page.group);
      if (!items.length) {
        hidePage();
      } else {
        // 只同步几何，不置顶：预览浮层可能正浮在页面上面，刷新不能把它盖回页面下。
        page.surface.place(pageBox(), { raise: false });
        const next = signatureFor(page, items);
        if (next !== page.sig) {
          page.sig = next;
          pushLane(page, items);
          maybeLoadThumbs(page, items);
        }
      }
    }
  }

  function destroy() {
    cancelHide();
    page.thumbToken++;
    preview.thumbToken++;
    page.surface.destroy();
    preview.surface.destroy();
    page.visible = false;
    page.group = null;
    page.lastPayload = null;
    page.sig = '';
    page.thumbKey = '';
    preview.visible = false;
    preview.group = null;
    preview.mode = 'list';
    preview.tab = null;
    preview.lastPayload = null;
    preview.sig = '';
    preview.thumbKey = '';
    preview.lastMeasure = null;
    preview.lastFit = null;
    preview.lastScrolls = false;
    clearThumbCache();
  }

  function activeLane() {
    if (preview.visible) return { lane: preview, mode: preview.mode };
    if (page.visible) return { lane: page, mode: 'page' };
    return null;
  }

  /**
   * 自检：这一块面板**实际画出来的**样子有没有毛病（ui.panel_debug 用）。
   *
   * @returns {Promise<object>} { ok, platform, dpr, bounds, dom, thumbs, problems }
   */
  async function check() {
    const active = activeLane();
    if (!active) return { ok: false, error: 'panel not visible', platform: process.platform };
    const { lane, mode } = active;
    let bounds = null;
    try {
      const v = lane.surface.getView();
      bounds = v && v.getBounds ? v.getBounds() : null;
    } catch { bounds = null; }
    const js = `(()=>{
      const bodyEl=document.getElementById('body'), head=document.getElementById('head'), grid=document.getElementById('grid');
      if(!bodyEl||!head) return null;
      const br=bodyEl.getBoundingClientRect();
      const cells=[...document.querySelectorAll('.card:not(.new)')].map(c=>{const r=c.getBoundingClientRect();
        return {top:r.top-br.top, bottom:r.bottom-br.top, left:r.left-br.left, w:r.width, h:r.height,
                img:!!c.querySelector('.thumb img'), ph:!!c.querySelector('.ph')};});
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
        thumbW: (function(){var t=document.querySelector('.card .thumb');return t?Math.round(t.getBoundingClientRect().width):0;})(),
        thumbH: (function(){var t=document.querySelector('.card .thumb');return t?Math.round(t.getBoundingClientRect().height):0;})(),
      };
    })()`;
    const dom = await lane.surface.inspect(js);
    if (!dom || dom.ok !== true || !dom.value) {
      return { ok: false, error: 'panel dom not readable', platform: process.platform, bounds, thumbs: { ...thumbStats } };
    }
    const d = dom.value;
    const problems = [];
    if (mode !== 'page') {
      // 悬停面板按内容定高；末行露出一部分：内容放得下却还越界才是问题。
      if (d.halfRow > 0 && preview.lastScrolls !== true) problems.push('half-row-clipped');
      if (preview.lastScrolls !== true && d.outOfView > 0) problems.push('overflow-without-scroll');
      // 主进程定的高度必须已经落到实际视图上（测量→setBounds 没生效就是这里）
      if (preview.lastFit && Math.abs((bounds ? bounds.height : 0) - preview.lastFit.height) > 1) {
        problems.push('height-not-applied');
      }
    }
    if (mode === 'page' && d.cellW > 0) {
      // 所有卡片必须一样大。不一样说明列宽被压扁/换行了 —— "卡片乱"最直接的样子。
      if (d.cellMinW && d.cellMaxW - d.cellMinW > 1) problems.push('cells-not-uniform');
      if (d.cellH && d.cellMaxH - d.cellMinH > 1) problems.push('cells-not-uniform');
      // 缩略图必须铺满卡片内宽（width:100%）：没铺满 = 图被拉伸或按原尺寸画
      const innerW = Math.max(0, d.cellW - 22);   // 卡片左右内边距 10 + 边框 1
      if (d.thumbW > 0 && innerW > 0 && Math.abs(d.thumbW - innerW) > 2) problems.push('thumb-not-filled');
      if (d.cellW < 160) problems.push('cells-too-narrow');
    }
    if (wantsThumbs(mode) && thumbStats.requested > 0 && d.imgs < d.cells - thumbStats.failed) {
      problems.push('thumbs-missing');
    }
    return {
      ok: problems.length === 0,
      platform: process.platform,
      electron: process.versions && process.versions.electron,
      bounds, mode,
      group: lane.kind === 'page' ? page.group : preview.group,
      group_label: null,
      native_border_radius: lane.surface.radiusApplied() ? PANEL_BORDER_RADIUS : null,
      dom: d,
      measured: preview.lastMeasure,
      fit: preview.lastFit,
      thumbs: { ...thumbStats },
      problems,
    };
  }

  function inspect(js) {
    const active = activeLane();
    if (!active) return Promise.resolve({ ok: false, error: 'panel not alive' });
    return active.lane.surface.inspect(js);
  }

  /** 启动后提前把预览视图和 HTML 载好，第一次悬停/点击时不再等加载。 */
  function preload() {
    try { preview.surface.ensure(); } catch { /* 预热失败等 show() 再建 */ }
  }

  /** 屏幕坐标的鼠标点是否落在当前悬停预览面板里（侧栏悬浮态保持展开用）。 */
  function previewContainsPoint(point) {
    if (!preview.visible || !preview.surface.hasView() || !point) return false;
    const win = windowUsable();
    if (!win) return false;
    try {
      const content = contentBoundsOf(win);
      const b = preview.surface.getView().getBounds();
      const x = Number(point.x) - Number(content.x || 0);
      const y = Number(point.y) - Number(content.y || 0);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
      return x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height;
    } catch { return false; }
  }

  function visibleBoundsOf(surface) {
    try {
      const v = surface.getView();
      return v && v.getBounds ? v.getBounds() : null;
    } catch { return null; }
  }

  return {
    preload,
    show,
    hide,
    hidePreview,
    hidePreviewTab,
    hidePage,
    refresh,
    relayoutPage,
    inspect,
    check,
    applyMeasure,
    scheduleHide,
    cancelHide,
    destroy,
    isVisible: () => page.visible || preview.visible,
    isPageMode: () => page.visible,
    previewContainsPoint,
    state: () => {
      const previewBounds = preview.visible ? visibleBoundsOf(preview.surface) : null;
      const pageBounds = page.visible ? visibleBoundsOf(page.surface) : null;
      return {
        visible: page.visible || preview.visible,
        // 悬停预览层字段（旧调试口沿用 open/mode/tab）
        open: preview.visible ? preview.group : null,
        mode: preview.visible ? preview.mode : 'list',
        tab: preview.visible && preview.mode === 'tab' ? preview.tab : null,
        bounds: previewBounds || pageBounds,
        preview_bounds: previewBounds,
        // 常驻页面层字段
        page: page.visible ? page.group : null,
        page_bounds: pageBounds,
        native_border_radius: (page.surface.radiusApplied() || preview.surface.radiusApplied())
          ? PANEL_BORDER_RADIUS : null,
        measured: preview.lastMeasure,
        fit: preview.lastFit,
        scrolls: preview.lastScrolls,
        thumbs: { ...thumbStats },
      };
    },
  };
}
