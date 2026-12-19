// main/index.js — Electron entry v5 (multi-tab, real UI)
// One process, one WS server, multiple tabs with real tab bar.
import { app, BrowserWindow, View, ipcMain, net, session, dialog, screen, powerMonitor, shell, nativeImage, Menu, clipboard, nativeTheme } from 'electron';
import { createView, attach, detach, raise, setContentRoot } from './view_layer.js';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import v8 from 'node:v8';
import { fileURLToPath } from 'node:url';
import { startWSServer } from './ws_server.js';
import { PageManager } from './page_manager.js';
import { handleTabNew } from './tab_new_action.js';
import { SessionPool } from './session_pool.js';
import profileUtil from '../shared/profile.cjs';
// 标签组浮层（悬停竖列表 / 点击缩略图宫格）。视图按需创建，不占启动开销；
// 几何与开关判据在 shared/group_panel.cjs（纯函数），这里只接线。
import { createGroupPanel } from './group_panel.js';
import { config } from '../shared/config.js';
import { VERSION } from '../shared/version.js';
import updateUtil from '../shared/update_check.cjs';
import { createUpdateChecker, UPDATE_START_DELAY_MS } from './update_checker.js';
import mediaDoc from '../shared/media_doc.cjs';
import bookmarksUtil from '../shared/bookmarks.cjs';
import { createBookmarkStore } from './bookmark_store.js';
import aiProviders from '../shared/ai_providers.cjs';
import { createAiStore } from './ai_store.js';
import { createThemeStore } from './theme_store.js';
import { askAi } from './ai_ask.js';
import { parseWatchdogTargets, isWatchdogEnabled, decideWatchdogAction, pruneRestartLog, WATCHDOG_FAIL_LIMIT } from '../shared/watchdog.js';
import { wrapSetActive } from '../shared/tab_hooks.js';
import addressInput from '../shared/address_input.cjs';
const { normalizeUrlInput } = addressInput;
// 卡片布局的唯一公式（顶栏 / 固定侧栏 / 页面卡片的矩形都在这里算）。
import panelLayout from '../shared/panel_layout.cjs';
const { computePanels, SIDEBAR_LEAVE_X, PANEL_GAP } = panelLayout;
import { initErrorLog, recordError, markShutdown, getLogPath, recordDiag, flightBegin, flightEnd } from './error_log.js';
import errorBanner from '../shared/error_banner.cjs';
// .cjs 一律默认导入：ESM 从 .cjs 做具名导入依赖 cjs-module-lexer 静态识别，
// 而 tests/test_imports.js 只认 ESM `export` 语法，会误报"没有导出它"。全项目约定
// 用默认导入（见 blank_page.cjs / error_banner.cjs），这里保持一致。
import viewLiveness from '../shared/view_liveness.cjs';
const { isAlive, liveness, frameAlive } = viewLiveness;
import { classifyShowReason, describeShowUrl } from '../shared/window_show.js';
// 地址栏跟随的挂载状态机（幂等 wire）。抽成模块是因为它原来写在闭包里，
// 判据只能 grep 源码 —— 实测监听累到 3 个时测试照样全绿。
import navFollow from '../shared/nav_follow.cjs';
const { createNavFollower } = navFollow;
import { createApplicationMenuTemplate, bindTextEditingContextMenu, bindPageContextMenu, createBrowserShortcutActions, toggleWebContentsDevTools, setWebContentsDevToolsMode } from './desktop_menu.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 窗口标题用的产品名。
// 不能靠 Electron 默认值：主窗口自己没有加载任何 document，Electron 会退回
// `app.getName()`，而它读的是 package.json 的 name —— 用户在标题栏、Mission
// Control、窗口切换器里看到的是 `@glittering0717/bface`（npm 包名；旧包名 `@glittering0717/ai-browser` 仍兼容）。
// 产品名必须是我们自己声明的常量。
const APP_DISPLAY_NAME = 'BFace';
const IS_MAC = process.platform === 'darwin';
// 自绘标签栏第一行高 42px；原生三色键 12px，居中需要 trafficLightPosition.y=14
// （Electron/AppKit 该值是按钮 frame 左上角，圆点在 +6px 处；实测 x=18→首点中心 23.75px）。
// 原生全屏时不做任何系统标题栏带的屏蔽/让位：头部两行始终固定显示，悬停屏幕顶系统
// 滑出自己的标题栏带（带原生三色键）也无所谓，不去管它。
const MAC_TRAFFIC_LIGHT_POS = { x: 18, y: 14 };

// CRITICAL: set userData BEFORE app.whenReady — session/cookie storage
// is initialized during ready, so setting it after loses persistence.
app.setPath('userData', config.userDataDir);

// === 错误日志：必须在 ready 之前就绪 ===
// 早期异常（模块初始化、窗口创建）恰恰是最常见的一类，等 ready 再初始化就等于
// 漏掉最关键的那一段。目录放在 userData 下（可写、可预期）：~/.ai-browser/logs/
const LOG_DIR = path.join(config.userDataDir, 'logs');
initErrorLog({ dir: LOG_DIR, meta: { port: config.wsPort, userData: config.userDataDir } });

// === 运行轨迹记录（只记录，不干预）===
// 2026-11-08 实测：一个从源码起的实例连跑约 3 天后在主进程 V8 层 SIGABRT
// （node::OnFatalError → abort），error.jsonl 里只有一条 boot、没有 shutdown。
// 这种 native fatal 绕过所有 JS 处理器，唯一的证据是 C 层写入 fd 2 的
// "FATAL ERROR: ..."（由启动器重定向到 logs/stderr.log 捕获，见 scripts/start.cjs）。
// 这里补另一半：崩之前的运行轨迹 —— 内存 / 堆上限 / 标签数，每 5 分钟一条。
// 明确**不做阈值判断、不自动重启**：只记录，是否处置交给看日志的人。
let heartbeatTimer = null;
function memSnapshot() {
  try {
    const m = process.memoryUsage();
    const mb = (n) => Math.round(n / 1048576);
    const out = {
      rss_mb: mb(m.rss),
      heap_used_mb: mb(m.heapUsed),
      heap_total_mb: mb(m.heapTotal),
      external_mb: mb(m.external),
      arraybuf_mb: mb(m.arrayBuffers),
    };
    try { out.heap_limit_mb = Math.round(v8.getHeapStatistics().heap_size_limit / 1048576); } catch {}
    return out;
  } catch { return {}; }
}
function startRuntimeHeartbeat(everyMs = 5 * 60 * 1000) {
  if (heartbeatTimer) return;
  const tick = () => {
    const info = { uptime_s: Math.round(process.uptime()), ...memSnapshot() };
    try {
      if (pageManager) {
        info.tabs = pageManager.tabs.size;
        info.active_tab = pageManager.activeTab == null ? null : pageManager.activeTab;
      }
    } catch { /* PageManager 正在拆 */ }
    try { recordDiag('heartbeat', info); } catch {}
  };
  tick();
  heartbeatTimer = setInterval(tick, everyMs);
  if (heartbeatTimer.unref) heartbeatTimer.unref();
}
// 启动即记一条环境快照：物理内存、堆上限、CPU 数。崩溃报告里只有虚拟内存，
// 这里回答的是"当时机器还有多少可用内存"这个前提。
try {
  recordDiag('runtime', {
    phase: 'boot',
    ...memSnapshot(),
    total_mem_mb: Math.round(os.totalmem() / 1048576),
    free_mem_mb: Math.round(os.freemem() / 1048576),
    cpus: os.cpus().length,
  });
} catch {}

// === 主进程兜底 ===
// 注册 uncaughtException 就等于接管 Electron 的默认行为 —— 而那个默认行为正是
// "弹一个只有栈的原生框，栈不进任何文件"。用户看到的是「弹了个框说 js 崩溃」，
// 点掉之后**没有任何地方能查到它崩在哪**（2026-10-17 实测）。
//
// 修法两步：① 先同步落盘（appendFileSync，崩之前一定写完）；
//          ② 提示改成**窗口底部的非阻塞红色横幅**，不再用原生模态框。
//
// 为什么不能用原生框（实测，不是推测）：dialog.showMessageBox 虽然返回 Promise，
// macOS 底层仍是 NSAlert 模态循环，**会阻塞主进程**。对照实验：不弹框时 WS 4ms
// 返回，弹框期间 8 秒无响应。一次"能自愈的异常"就这样被放大成"所有 RPC 超时"，
// agent 那边看到的是满屏 timed_out，与真实原因（一个无关的 JS 异常）完全对不上。
// 横幅是窗口里的一个独立视图：主进程照常跑，RPC 不受影响。
//
// 原生框仍作为调试开关保留（AI_BROWSER_ERROR_DIALOG=1），但只在需要"停下来盯着看"
// 时用；默认路径绝不允许阻塞。
const ERROR_BANNER_HEIGHT = 34;
// 连续异常时横幅不重开、只刷新内容；2 秒内的抖动直接合并（异常循环里每帧都发一次
// 会白烧 IPC，而人眼也看不出差别）。日志那条照旧一条不漏。
const BANNER_REFRESH_MS = 2000;

let errorBannerView = null;
let lastBannerAt = 0;
let bannerCount = 0;
// 启动阶段崩溃时窗口还不存在：先排队，等窗口建好再挂上去。
let pendingBanner = null;
let pendingBannerTimer = null;
// 连窗口都等不到（启动即死）时，多久后退回一次原生框 —— 这是唯一"什么都不显示"
// 的场景，否则用户会看到应用静默不动、也没有任何提示。
const BANNER_GIVE_UP_MS = 8000;
// 横幅自动收敛（2026-10-30）：以前横幅一旦挂上就只能靠人点 × 收起，异常明明已经
// 过去却会一直占着底部 34px —— 用户截图里那条深红横幅就是挂了 3 小时没消失。
// 现在：距最后一次 fatal 静默 BANNER_AUTO_HIDE_MS 后自动收起（日志里的 stack 永久保留，
// 收横幅不影响查证）。有新异常会重置计时器。
const BANNER_AUTO_HIDE_MS = (() => {
  const n = Number(process.env.AI_BROWSER_BANNER_AUTOHIDE_MS);
  return Number.isFinite(n) && n >= 500 ? n : 15000;   // 允许 e2e 调短；下限 500ms 防误配
})();
let bannerAutoHideTimer = null;

function scheduleBannerAutoHide() {
  if (bannerAutoHideTimer) { clearTimeout(bannerAutoHideTimer); bannerAutoHideTimer = null; }
  bannerAutoHideTimer = setTimeout(() => {
    bannerAutoHideTimer = null;
    // 只收起横幅视图，不动日志、不动计数；人仍可从 ui.errors 查到完整 stack。
    // 记一条：横幅自动收敛这件事必须可观测，否则"横幅是不是又挂死了"无从查证。
    if (errorBannerView) {
      try { recordError('error_banner_autohide', { after_ms: BANNER_AUTO_HIDE_MS }); } catch {}
      try { hideErrorBanner(); } catch (_) {}
    }
  }, BANNER_AUTO_HIDE_MS);
  if (bannerAutoHideTimer.unref) bannerAutoHideTimer.unref();
}

function bannerEnabled() {
  // e2e / 无人值守可以关掉（日志照记）：横幅虽不阻塞，但会改变窗口布局，
  // 截图对比类断言会因此漂移。
  return String(process.env.AI_BROWSER_ERROR_BANNER || '') !== '0';
}
function nativeDialogForced() {
  return String(process.env.AI_BROWSER_ERROR_DIALOG || '') === '1';
}

// 原生模态框：只走 AI_BROWSER_ERROR_DIALOG=1。保留它是因为排查启动阶段崩溃时
// "让窗口停在那儿"仍然有用，但它不能是默认路径。
function showNativeFatalDialog(detail) {
  const body = 'A JavaScript error occurred in the main process.\n\n'
    + detail
    + '\n\n已写入日志：\n' + (getLogPath() || '(日志未就绪)');
  if (!app.isReady()) {
    try { dialog.showErrorBox('BFace 主进程异常（启动阶段）', body); } catch {}
    return;
  }
  setTimeout(() => {
    recordError('error_dialog', {
      note: 'modal dialog opened — main-process event loop is blocked until dismissed',
      detail: String(detail || '').slice(0, 500),
    });
    try {
      const p = dialog.showMessageBox({
        type: 'error',
        title: 'BFace 主进程异常',
        message: 'BFace 主进程异常',
        detail: body,
        buttons: ['好'],
        noLink: true,
      });
      if (p && typeof p.then === 'function') p.then(() => {}).catch(() => {});
    } catch {
      /* 无 GUI / 弹框失败：日志已经在盘上，这不影响记录 */
    }
  }, 800);
}

// === 标签栏视图的生命周期治理（2026-10-30 白屏事故的根治）=================
//
// 事故形态：标题栏还在、页面区全白、底部一条深红横幅 —— 也就是 tabBarView 的
// webContents 失效（close/destroy 后变 undefined，或渲染进程被 GPU 崩溃连带走），
// 而 setInterval(pushNavState, 1500) 每 1.5s 无条件访问它 → 抛
// "Cannot read properties of undefined (reading 'isDestroyed')" → uncaughtException
// → reportFatal → showErrorBanner → layoutWithBanner 又碰悬空视图 → 二次崩溃 →
// 进程半死（端口 listen 但 WS 握不上手）。日志里这个异常反复出现 22 次。
//
// 治理三要点（底层通用，不是逐个补丁）：
//   1. 所有"这视图还活着吗"的判断走 shared/view_liveness.cjs 的 isAlive，绝不裸写
//      .webContents.isDestroyed()；
//   2. tabBarView 每次被 pushNavState 摸到时顺手体检一次，死了就重建 —— 把原来的
//      "崩溃点"变成"自愈点"；
//   3. 重建有节流与上限：GPU 连续崩溃时不能无限 new WebContentsView（那就是另一种死循环）。
let tabBarRebuildAt = 0;
let tabBarRebuildCount = 0;
const TAB_BAR_REBUILD_MIN_GAP = 1500;   // 两次重建至少隔 1.5s
const TAB_BAR_REBUILD_MAX = 8;          // 单进程生命周期内最多重建 8 次

/** 造一个全新的标签栏视图并挂进窗口。交互靠主进程全局 IPC，不用逐 view 重绑。 */
function createTabBarView() {
  const view = createView({
    webPreferences: { contextIsolation: false, nodeIntegration: true },
  });
  // 菜单展开时标签栏视图会临时变高，气泡之外的区域需要透明露出页面。
  try { view.setBackgroundColor('#00000000'); } catch {}
  bindTextEditingContextMenu({ webContents: view.webContents, Menu, window: mainWindow });
  attach(mainWindow, view);
  try {
    const cb = innerContentBounds();
    view.setBounds({ x: 0, y: 0, width: cb.width, height: TAB_BAR_HEIGHT });
  } catch {
    view.setBounds({ x: 0, y: 0, width: 1280, height: TAB_BAR_HEIGHT });
  }
  view.webContents.loadFile(path.join(__dirname, '../renderer/tab_bar.html'));
  view.webContents.on('did-finish-load', () => {
    sendChromeFullscreenState();
    try {
      view.webContents.send('window:focus', !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()));
    } catch (_) { /* 窗口正在销毁 */ }
  });

  // 渲染进程真的死了（killed/crashed）时主动报一声并触发自愈，而不是等 1.5s 轮询。
  // clean-exit 也要管：标签栏是常驻视图，"正常退出"对它就是不该发生的丢失。
  view.webContents.on('render-process-gone', (_e, details) => {
    const reason = (details && details.reason) || 'unknown';
    try { recordError('tabbar_renderer_gone', { reason }); } catch {}
    // 让出当前回调栈再重建，避免在 Electron 的事件派发过程中拆自己的 view。
    setTimeout(() => {
      try { ensureTabBarAlive(true); } catch (e) {
        try { recordError('tabbar_rebuild_failed', { error: String(e && e.message || e) }); } catch {}
      }
    }, 120);
  });
  return view;
}

/**
 * 保证标签栏活着。死了就重建（带节流与上限），返回当前可用的 view 或 null。
 * @param {boolean} force 渲染进程刚死时为 true，跳过"最小间隔"节流（但仍受上限约束）。
 */
function ensureTabBarAlive(force = false) {
  // isAlive 只管"对象还在"，管不了"这一帧还能不能收脚本"：渲染进程崩过之后
  // webContents 仍在（isDestroyed=false）但 mainFrame 已 detached，此时标签栏
  // 是一片空白却永远不会被重建 —— 两个定时器每 1.5s/2s 往里撞一次，实测刷出
  // 3482 条 "Render frame was disposed"。两种形态都要判死才会自愈。
  if (isAlive(tabBarView) && frameAlive(tabBarView)) return tabBarView;
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const now = Date.now();
  if (!force && now - tabBarRebuildAt < TAB_BAR_REBUILD_MIN_GAP) return null;
  if (tabBarRebuildCount >= TAB_BAR_REBUILD_MAX) {
    // 到顶了就不再重建，避免 GPU 反复崩溃时的无限循环。日志留一次，让人能查到。
    if (tabBarRebuildCount === TAB_BAR_REBUILD_MAX) {
      tabBarRebuildCount++;   // 只记一次，之后静默
      try { recordError('tabbar_rebuild_exhausted', { max: TAB_BAR_REBUILD_MAX }); } catch {}
    }
    return null;
  }
  // 摘掉悬空的旧对象（try 包裹：它可能已经被 Electron 内部拆掉了）。
  if (tabBarView) {
    try { detach(mainWindow, tabBarView); } catch {}
  }
  try {
    tabBarMenuHeight = 0;
    tabBarView = createTabBarView();
    tabBarRebuildAt = now;
    tabBarRebuildCount++;
    try { recordError('tabbar_rebuilt', { count: tabBarRebuildCount, prev: 'dead' }); } catch {}
    // 新视图的 renderer 会自己拉一次 nav:state；这里再手动补一帧布局，避免它暂时
    // 用了默认 1280 宽而窗口其实更宽/更窄。
    layoutWithBanner();
    return tabBarView;
  } catch (e) {
    tabBarView = null;
    try { recordError('tabbar_rebuild_failed', { error: String(e && e.message || e) }); } catch {}
    return null;
  }
}

/** 顶栏实际占掉的内容高度：全屏浮层（头部悬浮）或全屏手动收起头部时为 0。 */
function chromeHeaderHeight() {
  if (isChromeOverlay()) return 0;
  if (nativeChromeHidden()) return 0;
  return TAB_BAR_HEIGHT;
}

/** 当前这一帧的卡片布局（唯一公式在 shared/panel_layout.cjs）。 */
function currentPanels(b) {
  return computePanels(b, {
    headerHeight: chromeHeaderHeight(),
    overlay: isChromeOverlay(),
    sidebarPinned,
    bottomInset: errorBannerView ? ERROR_BANNER_HEIGHT : 0,
  });
}

/** 把布局结果推给 PageManager：insets 是页面盒子唯一输入，圆角同步到所有页面视图/背板。 */
function applyPageBox(b, panels) {
  if (!pageManager) return;
  const p = panels.page;
  pageManager._pageInsets = {
    left: p.x,
    top: p.y,
    right: Math.max(0, b.width - p.x - p.width),
    bottom: Math.max(0, b.height - p.y - p.height),
  };
  try { pageManager.setFrameRadius(panels.radius); } catch (_) {}
  try { pageManager._layoutAllViews(b); } catch (_) {}
}

// 布局集中在一处算：横幅要占掉底部 34px，页面视图必须相应让出来，
// 否则横幅会被页面盖住（或反过来压住页面最后一行）。
function layoutWithBanner() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // 几何变了：悬停浮层按触发元素当时的坐标定位，位置失效就该收起；
  // page 层是内容区里的一页，跟着页面盒子重摆即可，不能因为窗口缩放被收掉。
  let keepPage = false;
  try {
    if (groupPanel) {
      groupPanel.hidePreview();
      keepPage = !!(groupPanel.isPageMode && groupPanel.isPageMode());
      if (!keepPage) groupPanel.hide();
    }
  } catch (_) { /* 面板正在销毁 */ }
  applyFrameLayout();
  let b;
  try { b = innerContentBounds(); } catch { return; }
  const fsActive = isChromeOverlay();
  const hideNative = nativeChromeHidden() && !fsActive;
  const panels = computePanels(b, {
    headerHeight: chromeHeaderHeight(),
    overlay: fsActive,
    sidebarPinned,
    bottomInset: errorBannerView ? ERROR_BANNER_HEIGHT : 0,
  });
  // ⚠️ 不能裸写 tabBarView.webContents.isDestroyed()：webContents 在 close/destroy
  // 后会变成 undefined，那样会抛 "Cannot read properties of undefined" 击穿主进程
  // （2026-10-30 白屏事故的 22 次崩溃，全在这条链上）。统一走 isAlive。
  if (isAlive(tabBarView)) {
    if (fsActive) {
      if (fsHeaderShown) {
        try { tabBarView.setVisible(true); } catch (_) {}
        try { tabBarView.setBounds(fsHeaderBounds(b)); } catch (_) {}
      } else if (!fsHideTimer) {
        try { tabBarView.setVisible(false); } catch (_) {}
      } else {
        // 滑出动画正在进行：视图还得可见，但只占标签栏高度（菜单气泡不能留在全屏里）
        try { tabBarView.setBounds(fsHeaderBounds(b)); } catch (_) {}
      }
    } else if (hideNative) {
      // macOS 原生全屏头部收起：视图隐藏，页面卡片顶到上边缝；恢复圆钮另行置顶。
      try { tabBarView.setVisible(false); } catch (_) {}
      try {
        tabBarView.setBounds({
          x: 0, y: 0, width: b.width,
          height: Math.min(b.height, TAB_BAR_HEIGHT),
        });
      } catch (_) {}
    } else {
      try { tabBarView.setVisible(true); } catch (_) {}
      tabBarView.setBounds({
        x: 0, y: 0, width: b.width,
        height: Math.min(b.height, TAB_BAR_HEIGHT + (tabBarMenuHeight || 0)),
      });
    }
  }
  layoutSidebar(panels.sidebar);
  layoutNotices();
  if (isAlive(errorBannerView)) {
    errorBannerView.setBounds({
      x: 0,
      y: Math.max(0, b.height - ERROR_BANNER_HEIGHT),
      width: b.width,
      height: ERROR_BANNER_HEIGHT,
    });
  }
  applyPageBox(b, panels);
  if (keepPage && groupPanel) {
    try { groupPanel.relayoutPage(); } catch (_) { /* 面板正在销毁 */ }
    // page 形态在内容区置顶，但侧栏浮层 / 右上角通知仍应压在它之上。
    if (isAlive(sidebarView) && sidebarVisible()) { try { raise(mainWindow, sidebarView); } catch (_) {} }
    if (isAlive(noticesView) && noticesHeight) { try { raise(mainWindow, noticesView); } catch (_) {} }
  }
  layoutChromeHandle();
}

// ---- 全屏浮层（页面 HTML 全屏 / 非 macOS 窗口全屏）：头部自动隐藏 ----
// macOS 原生全屏（独立 Space）不走浮层：头部两行常驻固定在顶栏，页面卡片从顶栏下方开始，
// 不自动隐藏、不跳。浮层模式只剩两种来源：
//   · 页面 HTML 全屏（视频等）→ enterHtmlFullscreen
//   · 非 macOS 的窗口全屏 → enterWindowFullscreen
// 此模式下页面满铺整个内容区、无卡片圆角，标签栏浮在上面自动隐藏：
// 默认滑出去，鼠标移到顶部滑下来，移开再滑上去。
const HTML_FS_HOT_ZONE = 4;      // 顶部热区高度（px）
const HTML_FS_SLIDE_MS = 260;    // 与 tab_bar.html 的 #canopy transition 时长对齐
// macOS 原生全屏头部收起后右上角的恢复圆钮：视图 44×44（圆钮 36 居中）。
// 顶边从内容区 y=40 开始：圆钮落在 y=44..80，避开系统标题栏带（屏幕顶 0..33pt），
// 悬停/点击时系统带滑下来也不会盖住它。
const FS_HANDLE_SIZE = 44;
const FS_HANDLE_TOP = 40;
const FS_HANDLE_RIGHT = 8;
// 侧栏左缘热区（内容区 x ≤ 3px）停留 2 拍（40ms/拍）唤出悬浮侧栏；
// 光标右移到 SIDEBAR_LEAVE_X 以右（面板右边再留 20px）自动收起。
const SIDEBAR_EDGE_X = 3;
const SIDEBAR_EDGE_DWELL = 2;
const SIDEBAR_SLIDE_MS = 280;    // 与 sidebar.html 的 .sidebar transition 对齐

/** 当前是否处于全屏浮层态（头部自动隐藏、页面铺满）。macOS 原生全屏常驻头部，不算。 */
function isChromeOverlay() {
  return htmlFsTabId !== null || (windowFullscreen && !IS_MAC);
}

/** macOS 原生全屏里用户主动收起了顶部两行头部（页面铺满整个内容区）。 */
function nativeChromeHidden() {
  return !!(windowFullscreen && IS_MAC && fsChromeHidden);
}

function ensureFsHandleView() {
  if (isAlive(fsHandleView)) return fsHandleView;
  if (fsHandleView) {
    try { detach(mainWindow, fsHandleView); } catch {}
    fsHandleView = null;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const view = createView({
    webPreferences: { contextIsolation: false, nodeIntegration: true },
  });
  fsHandleView = view;
  try { view.setBackgroundColor('#00000000'); } catch {}
  view.webContents.loadFile(path.join(__dirname, '../renderer/fs_handle.html'));
  return view;
}

/** 隐藏头部后右上角的恢复圆钮：只在"原生全屏且头部已收起"时存在且可见。 */
function layoutChromeHandle() {
  const show = nativeChromeHidden() && !isChromeOverlay()
    && mainWindow && !mainWindow.isDestroyed();
  if (!show) {
    if (isAlive(fsHandleView)) { try { fsHandleView.setVisible(false); } catch {} }
    return;
  }
  let b;
  try { b = innerContentBounds(); } catch { return; }
  const view = ensureFsHandleView();
  if (!isAlive(view)) return;
  try { attach(mainWindow, view); } catch {}
  try {
    view.setBounds({
      x: Math.max(0, b.width - FS_HANDLE_SIZE - FS_HANDLE_RIGHT),
      y: FS_HANDLE_TOP,
      width: FS_HANDLE_SIZE,
      height: FS_HANDLE_SIZE,
    });
    view.setVisible(true);
    raise(mainWindow, view);
  } catch {}
}

/**
 * macOS 原生全屏里收起/恢复顶部两行头部。
 * 为什么不用悬停唤出：全屏时鼠标贴屏幕顶会先把系统标题栏带唤出来，悬停显示头部会
 * 跟系统带抢触发时机（实测跳、闪）。所以只走显式按钮：头部里的按钮收起，收起后
 * 右上角的圆钮恢复，点击之外没有任何东西会自动把头部弹出来。
 */
function setNativeChromeHidden(hidden) {
  const next = !!hidden && windowFullscreen && IS_MAC;
  if (fsChromeHidden === next) return;
  fsChromeHidden = next;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { if (groupPanel) groupPanel.hide(); } catch (_) {}
  layoutWithBanner();
  try { if (pageManager) pageManager.afterGeometryChange(); } catch (_) {}
  sendChromeFullscreenState();
}

/** 浮层头部视图几何：贴内容区顶部、只占标签栏高度。 */
function fsHeaderBounds(b) {
  return {
    x: 0, y: 0, width: b.width,
    height: Math.min(b.height, TAB_BAR_HEIGHT),
  };
}

function fsChromeState() {
  return {
    active: isChromeOverlay(),
    shown: fsHeaderShown,
    nativeFullscreen: windowFullscreen && IS_MAC,
    hidden: nativeChromeHidden(),
  };
}

function sendChromeFullscreenState() {
  if (!isAlive(tabBarView) || !frameAlive(tabBarView)) return;
  try {
    tabBarView.webContents.send('chrome:fullscreen', fsChromeState());
  } catch (_) { /* 标签栏正在重建 */ }
}

function stopUiPoll() {
  if (uiPoll) { clearInterval(uiPoll); uiPoll = null; }
}

function showFsHeader() {
  if (!isChromeOverlay() || fsHeaderShown) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  fsHeaderShown = true;
  if (fsHideTimer) { clearTimeout(fsHideTimer); fsHideTimer = null; }
  let b;
  try { b = innerContentBounds(); } catch { return; }
  const view = ensureTabBarAlive(false);
  if (isAlive(view)) {
    try { view.setVisible(true); } catch (_) {}
    try { view.setBounds(fsHeaderBounds(b)); } catch (_) {}
    try { raise(mainWindow, view); } catch (_) {}
  }
  sendChromeFullscreenState();
}

function hideFsHeader() {
  if (!isChromeOverlay() || !fsHeaderShown) return;
  fsHeaderShown = false;
  sendChromeFullscreenState();
  if (fsHideTimer) clearTimeout(fsHideTimer);
  fsHideTimer = setTimeout(() => {
    fsHideTimer = null;
    if (!isChromeOverlay() || fsHeaderShown) return;
    if (isAlive(tabBarView)) {
      try { tabBarView.setVisible(false); } catch (_) {}
    }
  }, HTML_FS_SLIDE_MS);
  if (fsHideTimer && typeof fsHideTimer.unref === 'function') fsHideTimer.unref();
}

function uiPollTick() {
  if (!mainWindow || mainWindow.isDestroyed()) { stopUiPoll(); return; }
  let shown = true;
  try { shown = mainWindow.isVisible() && !mainWindow.isMinimized(); } catch {}
  if (!shown) return; // 隐藏/最小化时不判光标，避免后台被别的窗口边缘误开
  let b, p, d;
  try {
    b = innerScreenBounds();
    p = screen.getCursorScreenPoint();
    d = screen.getDisplayNearestPoint(p);
  } catch { return; }
  const x = p.x - b.x;
  const y = p.y - b.y;

  // 左缘悬浮侧栏（窗口态 / 全屏态都生效）：光标贴内容区左缘停留两拍即滑出浮层；
  // 只有窗口聚焦时响应，避免操作别的窗口误触；光标离开面板范围自动收起。
  let focused = false;
  try { focused = mainWindow.isFocused(); } catch {}
  if (sidebarPinned) {
    sidebarEdgeDwell = 0;
  } else if (!sidebarPeek) {
    const edgeTop = chromeHeaderHeight();
    const atEdge = focused && x >= -2 && x <= SIDEBAR_EDGE_X
      && y >= edgeTop - 2 && y <= b.height + 2;
    if (!atEdge) {
      sidebarEdgeArmed = true;
      sidebarEdgeDwell = 0;
    } else if (sidebarEdgeArmed) {
      sidebarEdgeDwell += 1;
      if (sidebarEdgeDwell >= SIDEBAR_EDGE_DWELL) {
        sidebarEdgeDwell = 0;
        try { setSidebarState({ peek: true }); } catch (_) {}
      }
    }
  } else {
    sidebarEdgeDwell = 0;
    // 鼠标从侧栏行右移进单页预览面板时仍在"看侧栏"，不能把侧栏收掉
    // （收掉会触发布局重排，顺带把正在看的预览也关了）。
    let keepForPreview = false;
    try { keepForPreview = !!(groupPanel && groupPanel.previewContainsPoint(p)); } catch (_) {}
    if (!keepForPreview && (x > SIDEBAR_LEAVE_X || y < -80 || y > b.height + 80)) {
      try { setSidebarState({ peek: false }); } catch (_) {}
    }
  }

  if (!isChromeOverlay()) return;
  const inX = x >= 0 && x < b.width;
  // 全屏（如原生全屏里的视频 HTML 全屏）内容区从屏幕顶下方安全区开始，光标贴屏幕最顶时
  // 相对内容区 y 是负数：那里同样算顶部热区，否则鼠标甩到顶边反而不出头部。
  const above = windowFullscreen ? Math.max(0, b.y - (d && d.bounds ? d.bounds.y : 0)) : 0;
  if (!fsHeaderShown) {
    // 进浮层先“上膛”：必须离开热区一次，之后再到顶边才算用户主动唤出。
    const inHot = inX && y >= -above && y <= HTML_FS_HOT_ZONE;
    if (!inHot) fsRevealArmed = true;
    else if (fsRevealArmed) showFsHeader();
  } else if (!inX || y > TAB_BAR_HEIGHT) {
    hideFsHeader();
  }
}

function startUiPoll() {
  if (uiPoll) return;
  uiPoll = setInterval(uiPollTick, 40);
  if (uiPoll && typeof uiPoll.unref === 'function') uiPoll.unref();
}

/** 进入全屏浮层布局：页面铺满（无卡片圆角），头部滑出并交给鼠标热区唤醒。 */
function enterFsOverlay() {
  if (!mainWindow || mainWindow.isDestroyed() || !pageManager) return;
  fsHeaderShown = false;
  fsRevealArmed = false;
  if (fsHideTimer) { clearTimeout(fsHideTimer); fsHideTimer = null; }
  try { if (groupPanel) groupPanel.hide(); } catch (_) {}
  // 只收起临时悬浮侧栏；固定侧栏是用户显式打开的，保留并继续占一列
  if (sidebarPeek) { try { setSidebarState({ peek: false }); } catch (_) {} }
  let b;
  try { b = innerContentBounds(); } catch { return; }
  // 先把页面铺满整个窗口，再把头部放到最上层做滑出动画。
  if (isAlive(tabBarView)) {
    try { tabBarView.setVisible(true); } catch (_) {}
    try { tabBarView.setBounds(fsHeaderBounds(b)); } catch (_) {}
  }
  const panels = currentPanels(b); // isChromeOverlay() 已为 true → 浮层几何
  layoutSidebar(panels.sidebar);
  applyPageBox(b, panels);
  try { pageManager.afterGeometryChange(); } catch (_) {}
  if (isAlive(tabBarView)) { try { raise(mainWindow, tabBarView); } catch (_) {} }
  if (sidebarVisible() && isAlive(sidebarView)) { try { raise(mainWindow, sidebarView); } catch (_) {} }
  layoutChromeHandle();
  sendChromeFullscreenState();
  // 滑出动画结束后隐藏视图，鼠标事件重新落回全屏页面
  fsHideTimer = setTimeout(() => {
    fsHideTimer = null;
    if (!isChromeOverlay() || fsHeaderShown) return;
    if (isAlive(tabBarView)) { try { tabBarView.setVisible(false); } catch (_) {} }
  }, HTML_FS_SLIDE_MS);
  if (fsHideTimer && typeof fsHideTimer.unref === 'function') fsHideTimer.unref();
}

/** 退出全屏浮层布局（所有全屏来源都已结束时才调用）。 */
function leaveFsOverlay() {
  fsHeaderShown = false;
  fsRevealArmed = false;
  if (fsHideTimer) { clearTimeout(fsHideTimer); fsHideTimer = null; }
  if (isAlive(tabBarView)) {
    try { tabBarView.setVisible(!nativeChromeHidden()); } catch (_) {}
  }
  sendChromeFullscreenState();
  layoutWithBanner();
  try { if (pageManager) pageManager.afterGeometryChange(); } catch (_) {}
  if (sidebarVisible() && isAlive(sidebarView)) {
    try { raise(mainWindow, sidebarView); } catch (_) {}
  }
}

function enterHtmlFullscreen(tabId) {
  if (!mainWindow || mainWindow.isDestroyed() || !pageManager) return;
  if (htmlFsTabId === tabId) return;
  htmlFsTabId = tabId;
  enterFsOverlay();
}

function leaveHtmlFullscreen() {
  if (htmlFsTabId === null) return;
  htmlFsTabId = null;
  // 非 macOS 仍在窗口全屏里：页面继续铺满，头部保持自动隐藏。
  // macOS 原生全屏里退出视频全屏：回到常驻头部 + 页面从头部下方开始（nativeFullscreen 仍在）。
  if (windowFullscreen && !IS_MAC) return;
  leaveFsOverlay();
}

function enterWindowFullscreen() {
  if (windowFullscreen) return;
  windowFullscreen = true;
  sidebarEdgeDwell = 0;
  if (sidebarPeek) { try { setSidebarState({ peek: false }); } catch (_) {} }
  sidebarEdgeArmed = true;
  if (IS_MAC) {
    // 头部两行常驻固定（不隐藏、不走浮层）：全屏时左侧没有常驻三色键，标签行左移；
    // 系统标题栏带悬停顶部时照常自己滑出，不去屏蔽、不让位。
    // 头部收起状态只在本次全屏里有效，每次进全屏都从"显示"开始。
    fsChromeHidden = false;
    sendChromeFullscreenState();
    layoutWithBanner();
    try { if (pageManager) pageManager.afterGeometryChange(); } catch (_) {}
    return;
  }
  enterFsOverlay();
}

function leaveWindowFullscreen() {
  if (!windowFullscreen) return;
  windowFullscreen = false;
  sidebarEdgeDwell = 0;
  if (sidebarPeek) { try { setSidebarState({ peek: false }); } catch (_) {} }
  sidebarEdgeArmed = true;
  if (IS_MAC) {
    fsChromeHidden = false;
    sendChromeFullscreenState();
    layoutWithBanner();
    try { if (pageManager) pageManager.afterGeometryChange(); } catch (_) {}
    return;
  }
  if (htmlFsTabId !== null) {
    // 页面 HTML 全屏还在（视频）：保持浮层态，只把来源从窗口全屏换成页面全屏
    sendChromeFullscreenState();
    return;
  }
  leaveFsOverlay();
}

function onHtmlFullscreenChange(tabId, entering) {
  if (entering) {
    if (pageManager && tabId !== pageManager.activeTab) return;
    enterHtmlFullscreen(tabId);
  } else if (htmlFsTabId === tabId) {
    leaveHtmlFullscreen();
  }
}

// ---- 左侧收藏夹 / 侧栏视图 ----
// 视图矩形就是侧栏卡片本身（唯一公式在 shared/panel_layout.cjs），不再是整窗透明层：
//   固定侧栏 —— 与页面卡片并列占位，页面卡片让宽；
//   悬浮侧栏 —— 同一块矩形盖在页面上，不进入页面布局公式。
// 因为不再有整窗命中层，"点侧栏外关闭"随之消失：固定侧栏只由按钮/× 关，
// 悬浮侧栏由光标离开面板范围自动收。
function layoutSidebar(rect) {
  if (!isAlive(sidebarView) || !mainWindow || mainWindow.isDestroyed()) return;
  let r = rect;
  if (!r) {
    let b;
    try { b = innerContentBounds(); } catch { return; }
    r = currentPanels(b).sidebar;
  }
  try { sidebarView.setBounds(r); } catch {}
}

function clearSidebarReclaim() {
  if (sidebarReclaimTimer) { clearTimeout(sidebarReclaimTimer); sidebarReclaimTimer = null; }
}

function scheduleSidebarReclaim() {
  clearSidebarReclaim();
  sidebarReclaimTimer = setTimeout(() => {
    sidebarReclaimTimer = null;
    if (sidebarVisible() || !isAlive(sidebarView)) return;
    try { detach(mainWindow, sidebarView); } catch {}
    try { sidebarView.webContents.close(); } catch {}
    sidebarView = null;
  }, VIEW_RECLAIM_MS);
  if (typeof sidebarReclaimTimer.unref === 'function') sidebarReclaimTimer.unref();
}

function clearGroupReclaim() {
  if (groupReclaimTimer) { clearTimeout(groupReclaimTimer); groupReclaimTimer = null; }
}

function scheduleGroupReclaim() {
  clearGroupReclaim();
  if (!groupPanel || groupPanel.isVisible()) return;
  groupReclaimTimer = setTimeout(() => {
    groupReclaimTimer = null;
    try {
      if (!groupPanel || groupPanel.isVisible()) return;
      groupPanel.destroy();
    } catch (_) {}
  }, VIEW_RECLAIM_MS);
  if (typeof groupReclaimTimer.unref === 'function') groupReclaimTimer.unref();
}

function sidebarVisible() {
  return sidebarPinned || sidebarPeek;
}

function ensureSidebarView() {
  if (isAlive(sidebarView)) return sidebarView;
  if (sidebarView) {
    try { detach(mainWindow, sidebarView); } catch {}
    sidebarView = null;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const view = createView({
    webPreferences: { contextIsolation: false, nodeIntegration: true },
  });
  sidebarView = view;
  try { view.setBackgroundColor('#00000000'); } catch {}
  view.webContents.on('did-finish-load', () => {
    if (!isAlive(view)) return;
    try { view.webContents.send('sidebar:state', sidebarViewState()); } catch {}
    try { view.webContents.send('sidebar:panel-state', panelStateSnapshot()); } catch {}
    // 边沿唤出的悬浮侧栏直接落在「标签页」分段：新视图加载完时补发一次选段指令
    try { if (sidebarPeek) view.webContents.send('sidebar:open-tabs'); } catch {}
    try { view.webContents.send('sidebar:refresh'); } catch {}
  });
  view.webContents.loadFile(path.join(__dirname, '../renderer/sidebar.html'));
  return view;
}

/** 侧栏状态快照：tab_bar 看 pinned 显示按钮激活态；sidebar 看 open 播滑入滑出。 */
function sidebarViewState() {
  return { open: sidebarVisible(), pinned: sidebarPinned, peek: sidebarPeek };
}

function notifySidebarView(opts = {}) {
  if (!isAlive(sidebarView)) return;
  try {
    if (sidebarView.webContents.isLoading()) return;
    sidebarView.webContents.send('sidebar:state', sidebarViewState());
    if (opts.tabs) sidebarView.webContents.send('sidebar:open-tabs');
    sidebarView.webContents.send('sidebar:refresh');
  } catch {}
}

/** 鼠标移到侧栏按钮上时提前建好并隐藏挂载：首次点击就直接滑出，不闪空档。 */
function prepareSidebar() {
  if (sidebarVisible()) return sidebarView; // 已显示（固定/悬浮）时绝不能被预热重新隐藏
  clearSidebarReclaim();
  const view = ensureSidebarView();
  if (!view || !mainWindow || mainWindow.isDestroyed()) return view;
  try { attach(mainWindow, view); } catch {}
  try { view.setVisible(false); } catch {}
  scheduleSidebarReclaim();
  return view;
}

function pushSidebarStateToTabBar() {
  if (!isAlive(tabBarView) || !frameAlive(tabBarView)) return;
  try { tabBarView.webContents.send('sidebar:state', sidebarViewState()); } catch {}
}

/**
 * 侧栏状态的唯一入口。
 *   pinned —— 固定：占走一列、页面卡片让宽；只由按钮再点或侧栏 × 关闭。
 *   peek   —— 悬浮：同一块面板盖在页面上、不占位；光标离开自动收。
 * 固定优先：两者同时为真时只保留 pinned。可见性变化才重排布局 / 播滑出动画。
 */
function setSidebarState(next = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const wasVisible = sidebarVisible();
  const wasPeek = sidebarPeek;
  const pinned = next.pinned !== undefined ? !!next.pinned : sidebarPinned;
  let peek = next.peek !== undefined ? !!next.peek : sidebarPeek;
  if (pinned) peek = false; // 固定时不需要悬浮层
  sidebarPinned = pinned;
  sidebarPeek = peek;
  if (!peek) {
    sidebarEdgeDwell = 0;
    if (wasPeek) sidebarEdgeArmed = false; // 先离开左缘热区一次，才允许下一次唤出
  }
  const visible = sidebarVisible();

  if (visible) {
    if (sidebarHideTimer) { clearTimeout(sidebarHideTimer); sidebarHideTimer = null; }
    clearSidebarReclaim();
    const view = ensureSidebarView();
    if (view) { try { attach(mainWindow, view); } catch {} }
  }

  // 唯一重排入口：固定 -> 页面卡片让宽；悬浮 -> 页面几何不变（只重摆侧栏矩形）
  layoutWithBanner();

  if (visible) {
    if (isAlive(sidebarView)) {
      try { sidebarView.setVisible(true); } catch {}
      try { raise(mainWindow, sidebarView); } catch {}
    }
    notifySidebarView({ tabs: sidebarPeek && !wasPeek });
  } else if (wasVisible) {
    notifySidebarView();
    if (isAlive(sidebarView)) {
      if (sidebarHideTimer) clearTimeout(sidebarHideTimer);
      sidebarHideTimer = setTimeout(() => {
        sidebarHideTimer = null;
        if (sidebarVisible() || !isAlive(sidebarView)) return;
        try { sidebarView.setVisible(false); } catch {}
        scheduleSidebarReclaim();
      }, SIDEBAR_SLIDE_MS);
      if (typeof sidebarHideTimer.unref === 'function') sidebarHideTimer.unref();
    }
  }
  pushSidebarStateToTabBar();
}

// ---- 下载完成通知（browser-art .notices：右上角浮层，带进出动画）----
function humanFileSize(n) {
  const v0 = Number(n);
  if (!Number.isFinite(v0) || v0 <= 0) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = v0, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return (i === 0 ? Math.round(v) : (v >= 100 ? v.toFixed(0) : v.toFixed(1))) + u[i];
}

function formatDownloadNotice(dl, dir) {
  let folder = '';
  try { folder = path.basename(String(dir || (pageManager && pageManager.downloadMonitor.baseDir) || '')); } catch { folder = ''; }
  if (!folder || /^(downloads?|下载)$/i.test(folder)) folder = '下载';
  const name = String(dl && dl.filename || '文件');
  const size = humanFileSize(dl && dl.total_bytes);
  return {
    title: '下载完成',
    desc: name + (size ? ' · ' + size : '') + ' · 已保存到「' + folder + '」',
    path: String(dl && dl.path || ''),
  };
}

function layoutNotices() {
  if (!isAlive(noticesView) || !mainWindow || mainWindow.isDestroyed()) return;
  if (!noticesHeight) {
    try { noticesView.setVisible(false); } catch {}
    return;
  }
  let b;
  try { b = innerContentBounds(); } catch { return; }
  const w = Math.max(0, Math.min(300, b.width - 28));
  noticesView.setBounds({ x: b.width - 14 - w, y: 88, width: w, height: noticesHeight });
  try { noticesView.setVisible(true); } catch {}
}

function ensureNoticesView() {
  if (isAlive(noticesView)) return noticesView;
  if (noticesView) {
    try { detach(mainWindow, noticesView); } catch {}
    noticesView = null;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const view = createView({
    webPreferences: { contextIsolation: false, nodeIntegration: true },
  });
  noticesView = view;
  noticesReady = false;
  try { view.setBackgroundColor('#00000000'); } catch {}
  view.webContents.on('did-finish-load', () => {
    if (!isAlive(view)) return;
    noticesReady = true;
    const queue = pendingNotices;
    pendingNotices = [];
    for (const item of queue) {
      if (!item || !item.channel) continue;
      try { view.webContents.send(item.channel, item.payload); } catch {}
    }
    layoutNotices();
  });
  view.webContents.loadFile(path.join(__dirname, '../renderer/notices.html'));
  try { attach(mainWindow, view); } catch {}
  return view;
}

function pushNotice(channel, payload) {
  if (!payload) return;
  const view = ensureNoticesView();
  if (!view) return;
  try { raise(mainWindow, view); } catch {}
  if (noticesReady) {
    try { view.webContents.send(channel, payload); } catch {}
  } else {
    pendingNotices.push({ channel, payload });
  }
}

function showDownloadNotice(payload) {
  pushNotice('notice:download', payload);
}

function showToast(payload) {
  if (!payload) return;
  pushNotice('notice:show', { kind: 'info', duration: 6000, ...payload });
}

// ---- 收藏夹（主进程唯一真相）----
function currentBookmarkPage() {
  if (!pageManager) return null;
  const wc = activeWebContents();
  if (!wc) return null;
  let committed = '';
  try { committed = wc.getURL(); } catch {}
  let pending = '';
  try { pending = pageManager.pendingNavUrl ? (pageManager.pendingNavUrl(pageManager.activeTab) || '') : ''; } catch {}
  const url = pending || committed;
  const canonical = bookmarksUtil.canonicalUrl(url);
  if (!canonical) return null;
  let title = '';
  if (!pending || pending === committed) {
    try { title = wc.getTitle(); } catch {}
  }
  let favicon = '';
  try { favicon = pageManager.faviconOf(pageManager.activeTab); } catch {}
  return { url: canonical, title: bookmarksUtil.normalizeTitle(title, canonical), favicon };
}

function bookmarksPayload() {
  const page = currentBookmarkPage();
  const activeUrl = page ? page.url : '';
  const list = bookmarkStore ? bookmarkStore.list() : [];
  return {
    bookmarks: list,
    activeUrl,
    bookmarked: !!(bookmarkStore && activeUrl && bookmarkStore.has(activeUrl)),
  };
}

function pushBookmarksState(force = false) {
  const payload = bookmarksPayload();
  const sig = payload.activeUrl + '|' + (payload.bookmarked ? '1' : '0') + '|' +
    payload.bookmarks.map((b) => b.url + '\n' + b.title).join('\n');
  if (!force && sig === lastBookmarksSig) return;
  lastBookmarksSig = sig;
  if (isAlive(tabBarView) && frameAlive(tabBarView)) {
    try { tabBarView.webContents.send('bookmarks:state', payload); } catch {}
  }
  if (isAlive(sidebarView) && frameAlive(sidebarView)) {
    try { sidebarView.webContents.send('bookmarks:state', payload); } catch {}
  }
}

// ---- 地址栏 AI 搜索：默认平台的主进程唯一真相 ----
function aiStatePayload() {
  return { default: aiStore ? aiStore.getDefault() : aiProviders.DEFAULT_AI_ID };
}

function pushAiState() {
  if (!isAlive(tabBarView) || !frameAlive(tabBarView)) return;
  try { tabBarView.webContents.send('ai:state', aiStatePayload()); } catch (_) { /* 标签栏正在重建 */ }
}

// ---- 界面主题：亮/暗切换，主进程持有唯一真相（nativeTheme.themeSource 统管所有界面页）----
function themeStatePayload() {
  return { theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light' };
}

/**
 * 窗口底 / 顶栏 / 卡片之间缝隙共用的底色 = ui_tokens.css 的 --chrome
 * （dark: 4% tint over #141418 → #1D181A；light: → #FAF4EF）。
 * 必须与 CSS 一致：顶栏和卡片缝共面，页面/侧栏两块圆角卡片才像落在同一张底上。
 */
function chromeBgColor() {
  return nativeTheme.shouldUseDarkColors ? '#1D181A' : '#FAF4EF';
}

/** 页面画布兜底底色（背板 / 无背景文档）：跟随主题的 --page。 */
function pageSurfaceColor() {
  return nativeTheme.shouldUseDarkColors ? '#0F0F13' : '#FAF8F4';
}

// 窗口底与顶栏/卡片缝同色；窗口边界/焦点/圆角由系统原生绘制，不再自绘外圈描边。
function applyWindowBackdrop() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.setBackgroundColor(chromeBgColor()); } catch (_) {}
  if (pageManager && typeof pageManager.setBackdropBackground === 'function') {
    try { pageManager.setBackdropBackground(pageSurfaceColor()); } catch (_) {}
  }
}

function pushThemeState() {
  applyWindowBackdrop();
  if (!isAlive(tabBarView) || !frameAlive(tabBarView)) return;
  try { tabBarView.webContents.send('theme:state', themeStatePayload()); } catch (_) { /* 标签栏正在重建 */ }
}

function ensureErrorBanner() {
  if (isAlive(errorBannerView)) return errorBannerView;
  // 悬空的旧横幅：先从窗口摘掉，再重建。否则旧对象会一直占着 z 序位置。
  if (errorBannerView) {
    try { detach(mainWindow, errorBannerView); } catch {}
    errorBannerView = null;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  // 与标签栏同样的配置（nodeIntegration + 非隔离）：横幅是我们自己的本地页面，
  // 需要 ipcRenderer 才能把「×」传回主进程。页面里没有任何远程内容。
  errorBannerView = createView({
    webPreferences: { contextIsolation: false, nodeIntegration: true },
  });
  try { errorBannerView.setBackgroundColor('#7f1d1d'); } catch {}
  attach(mainWindow, errorBannerView);
  // 新开 tab 会往窗口里再加一个视图；显式置顶一次，避免"横幅被后来的页面盖住"
  // 这种只在特定时序下出现的 bug。
  try { raise(mainWindow, errorBannerView); } catch {}
  errorBannerView.webContents.loadFile(path.join(__dirname, '../renderer/error_banner.html'));
  return errorBannerView;
}

function showErrorBanner(payload) {
  const view = ensureErrorBanner();
  if (!view) return false;
  const deliver = () => {
    try { if (isAlive(view)) view.webContents.send('error-banner:show', payload); } catch { /* 帧已销毁就放弃，日志已有 */ }
  };
  // 首次创建时 listener 还没注册，直接 send 会静默丢失 —— 等 load 完再发。
  let loading = false;
  try { loading = isAlive(view) && view.webContents.isLoading(); } catch { loading = false; }
  if (loading) { try { view.webContents.once('did-finish-load', deliver); } catch { deliver(); } }
  else deliver();
  layoutWithBanner();
  return true;
}

function hideErrorBanner() {
  if (!errorBannerView) return;
  const view = errorBannerView;
  errorBannerView = null;
  try {
    if (mainWindow && !mainWindow.isDestroyed()) detach(mainWindow, view);
  } catch {}
  try { view.webContents.close(); } catch {}
  layoutWithBanner();
}

function flushPendingBanner() {
  if (!pendingBanner) return;
  const payload = pendingBanner;
  pendingBanner = null;
  if (pendingBannerTimer) { clearTimeout(pendingBannerTimer); pendingBannerTimer = null; }
  showErrorBanner(payload);
}

function reportFatal(detail) {
  // reportFatal 本身跑在 process.on('uncaughtException') 里 —— 它是兜底处理器，
  // 自己**绝不能**再抛异常（否则就是"处理器内部二次崩溃 → 进程半死"，2026-10-30
  // 白屏事故里端口还 listen 但 WS 握不上手，正是这么来的）。整段包死。
  try {
    reportFatalInner(detail);
  } catch (e) {
    try { console.error('[reportFatal] self-guarded:', e && e.message); } catch {}
  }
}

function reportFatalInner(detail) {
  const text = String(detail === undefined || detail === null ? '' : detail);
  if (nativeDialogForced()) { showNativeFatalDialog(text); return; }
  if (!bannerEnabled()) return;
  const logPath = getLogPath() || '';
  const now = Date.now();
  bannerCount = now - lastBannerAt < BANNER_REFRESH_MS ? bannerCount + 1 : 1;
  lastBannerAt = now;
  const payload = errorBanner.buildBannerPayload({ detail: text, logPath, count: bannerCount });
  recordError('error_banner', {
    detail: text.slice(0, 500),
    log_path: logPath,
    note: 'shown in-window (non-blocking); no modal dialog opened',
  });
  scheduleBannerAutoHide();
  if (app.isReady() && mainWindow && !mainWindow.isDestroyed()) {
    showErrorBanner(payload);
    return;
  }
  // 窗口还没建好：排队。等 createWindow 完成后 flushPendingBanner() 挂上去。
  pendingBanner = payload;
  if (pendingBannerTimer) clearTimeout(pendingBannerTimer);
  pendingBannerTimer = setTimeout(() => {
    pendingBannerTimer = null;
    if (!pendingBanner) return;
    const p = pendingBanner;
    pendingBanner = null;
    // 这里退回原生框是**有意的例外**：没有窗口 = 没有别的地方能显示任何东西，
    // 静默死掉比阻塞更糟。日志里记一笔，避免以后把它当成"又弹框了"的回归。
    recordError('error_dialog_fallback', {
      note: 'no window to host the banner — native box used once so the failure is visible',
      detail: p.detail,
    });
    try {
      dialog.showErrorBox(
        'BFace 主进程异常（启动阶段）',
        p.detail + '\n\n已写入日志：\n' + (p.log_path || '(日志未就绪)')
      );
    } catch {}
  }, BANNER_GIVE_UP_MS);
}

process.on('uncaughtException', (err, origin) => {
  const e = err instanceof Error ? err : new Error(String(err));
  try {
    recordError('uncaught_exception', {
      origin: origin || null,
      message: e.message,
      stack: String(e.stack || '').slice(0, 8000),
    });
  } catch (_) {}
  try { console.error('[fatal] uncaughtException:', (e && e.stack) || e); } catch (_) {}

  // 纵深自愈：如果这次异常本身就是"某个视图失效"引起的（例如别的路径仍存在的
  // 裸访问，或第三方代码碰了我们的 view），立刻体检并重建标签栏，别把白屏留给
  // 用户。识别信号用错误文本 —— 这类崩溃的典型文案就是 reading 'isDestroyed'。
  // 这一步只重建 chrome 视图，不 reload 用户页面，代价可控。
  try {
    if (/isDestroyed|webContents|Object has been destroyed/i.test(String(e.message || ''))) {
      ensureTabBarAlive(true);
    }
  } catch (_) {}

  try { reportFatal((e && e.message) || String(e)); } catch (_) {}
});

process.on('unhandledRejection', (reason) => {
  const e = reason instanceof Error ? reason : new Error(String(reason));
  recordError('unhandled_rejection', {
    message: e.message,
    stack: String(e.stack || '').slice(0, 8000),
  });
  // 这里**不弹框**：没接住 Promise 属于实现疏漏，噪音大但多数不影响用户当下的
  // 操作。弹框只会把真正需要人介入的致命异常淹掉 —— 记下来就够。
  console.error('[warn] unhandledRejection:', (e && e.stack) || e);
});

// 网页渲染进程崩溃（"Aw, Snap!"）与 Chromium 子进程崩溃（网络服务/GPU）。
// 2026-10-17 实测见过 `Network service crashed, restarting service`：网络服务
// 挂了之后所有页面都打不开，但主进程还活着 —— 没有这层记录就完全无从判断。
app.on('render-process-gone', (_event, webContents, details) => {
  let url = null;
  try { url = webContents && webContents.getURL(); } catch {}
  recordError('render_process_gone', {
    reason: details && details.reason,
    exit_code: details && details.exitCode,
    url,
  });
});

app.on('child-process-gone', (_event, details) => {
  recordError('child_process_gone', {
    type: details && details.type,
    reason: details && details.reason,
    exit_code: details && details.exitCode,
    service: details && details.serviceName,
  });
  // GPU 崩溃自动降级（见下面 disableHardwareAcceleration 的说明）。
  // 只在"开着硬件加速"时计数；已经降级过就不再折腾。
  const type = details && details.type;
  const reason = details && details.reason;
  if (!gpuDisabled && type === 'GPU' && reason && reason !== 'clean-exit') {
    const now = Date.now();
    gpuCrashes = gpuCrashes.filter((t) => now - t < 120000).concat(now);
    if (gpuCrashes.length >= 2) {
      try { fs.writeFileSync(gpuOffMarker, new Date().toISOString() + ' gpu crash fallback\n'); } catch (e) {}
      recordError('gpu_fallback', { crashes: gpuCrashes.length, reason });
      try { app.relaunch(); } catch (e) {}
      try { app.exit(0); } catch (e) {}
    }
  }
});
let gpuCrashes = [];

// === 硬件加速：默认开，GPU 连续崩溃自动退回软件合成 ===
//
// 历史：2026-10 为了让某些机器上的 GPU 崩溃（exit_code=6）别把整个 app 拖死，
// 这里无条件 disableHardwareAcceleration()。代价是**所有页面都走软件合成**，
// 而"整窗内容被缩放一帧""刷新时先缩成一小块再恢复""内容缩在左上角"这类绘制异常
// 几乎都长在软件合成上 —— 合成器手里的 surface 尺寸和图层几何脱节时，软件路径会
// 把那张图**缩放**着贴出来，GPU 路径则按图层几何重新栅格化。
//
// 现在的策略：
//   - 默认开硬件加速（Apple Silicon 上更快，也不出这类缩放异常）
//   - 连续两次 GPU 进程崩溃（2 分钟内）→ 写标记 + 自动重启到软件合成，
//     之后一直用软的（删掉 ~/.ai-browser/.gpu-off 可恢复）。绝不因为一次偶发崩溃
//     就把所有人降级到软件渲染。
//   - AI_BROWSER_GPU=on|off 可强制；off 等价于旧行为。
const gpuOffMarker = path.join(config.userDataDir, '.gpu-off');
const gpuPref = String(process.env.AI_BROWSER_GPU || 'auto').toLowerCase();
let gpuDisabled = gpuPref === 'off';
if (!gpuDisabled && gpuPref !== 'on') {
  try { gpuDisabled = fs.existsSync(gpuOffMarker); } catch (e) { gpuDisabled = false; }
}
if (gpuDisabled) app.disableHardwareAcceleration();

// Chromium 的 OS 级沙箱**默认关闭**：受限环境（例如 IDE 的集成终端 / TRAE 的
// shell）里 sandbox helper 拿不到它需要的权限，表现为 "sandbox initialization
// failed: Operation not permitted" 后立刻退出 —— 那是一个"装上就打不开"的
// 故障，比沙箱带来的纵深防御更急。
//
// 但它不再是**无法打开**的：`AI_BROWSER_SANDBOX=1` 就不加这个开关，让
// Chromium 用自己的沙箱。前提是启动环境允许 helper 工作（否则启动即退），
// 所以默认仍然关着 —— 这是权衡，不是"忘了"。
//
// 注：渲染器侧无论如何都没有 Node（contextIsolation:true + nodeIntegration:false），
// 这一位管的是"渲染进程被攻破之后还能不能碰到系统"。
const wantOsSandbox = process.env.AI_BROWSER_SANDBOX === '1';
if (!wantOsSandbox) app.commandLine.appendSwitch('no-sandbox');

// Keep renderers fully active even when the window is occluded (e.g. an IDE
// fullscreen window sits on top of the browser). By default Chromium
// backgroundses occluded windows: the page goes visibilityState=hidden and
// the renderer drops CDP-injected mouse/keyboard events — clicks report
// success (elementFromPoint check passes) yet never reach the page, and
// typing inserts nothing. These switches stop that backgrounding so the
// agent's input pipeline works regardless of window stacking.
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

const PORT = config.wsPort;
const TAB_BAR_HEIGHT = config.tabBarHeight;
// 不透明无边框窗口：去掉原生标题栏，圆角/外阴影/窗口边界全部交给系统绘制
// （Win10 方角 + 系统外框阴影，Win11 由 roundedCorners 拿到系统圆角，macOS 系统圆角与阴影，
// Linux 交给 WM/合成器）。不再使用透明窗口、自绘圆角/阴影，也不在窗口外圈留人工描边：
// 省掉整窗 alpha 合成、整窗阴影层与页面圆角裁剪，内容区永远铺满窗口（无 1px 内缩）。
let contentRoot = null;

/** 子视图坐标系下的内容区。 */
function innerContentBounds() {
  let raw;
  try { raw = mainWindow.getContentBounds(); } catch { return { x: 0, y: 0, width: 1280, height: 800 }; }
  return { x: 0, y: 0, width: Math.max(0, raw.width), height: Math.max(0, raw.height) };
}

/** 屏幕坐标系下的内容区（用于光标位置判定、标签屏幕坐标）。 */
function innerScreenBounds() {
  let raw;
  try { raw = mainWindow.getContentBounds(); } catch { return { x: 0, y: 0, width: 1280, height: 800 }; }
  return {
    x: raw.x, y: raw.y,
    width: Math.max(0, raw.width),
    height: Math.max(0, raw.height),
  };
}

/** 内容根容器铺满内容区（子视图坐标与窗口内容区一致）。 */
function applyFrameLayout() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  let raw;
  try { raw = mainWindow.getContentBounds(); } catch { return; }
  if (contentRoot) {
    try {
      contentRoot.setBounds({
        x: 0, y: 0,
        width: Math.max(0, raw.width),
        height: Math.max(0, raw.height),
      });
    } catch (_) {}
  }
}

// Network watchdog tuning (#5). We only need the NetworkService to round-trip,
// not any specific host — so we probe MULTIPLE hosts concurrently and treat the
// network as alive if ANY answers. A single hardcoded host (example.com) is
// unreliable from mainland China and caused false "wedged" verdicts → reboot
// loops. Override with AI_BROWSER_WATCHDOG_URLS (comma-separated, no spaces
// required) or turn the whole watchdog off with AI_BROWSER_WATCHDOG=0.
const WATCHDOG_TARGETS = parseWatchdogTargets(process.env.AI_BROWSER_WATCHDOG_URLS);
const WATCHDOG_INTERVAL = 30000; // probe cadence
const WATCHDOG_TIMEOUT = 5000;   // per-target per-probe deadline
// WATCHDOG_FAIL_LIMIT 单源在 shared/watchdog.js（测试断言其真实值；不得低于 5）
// 重拉账本（跨进程）：relaunch 是**新进程**，进程内计数会归零，于是"断网 →
// 每 2 分钟重拉一次"能无限循环（2026-12-05 实测一天 121 次）。把它落盘。
const WATCHDOG_RESTART_LIMIT = 3;         // 这个窗口内最多重拉 3 次
const WATCHDOG_RESTART_WINDOW = 60 * 60 * 1000;

let mainWindow = null;
let wsServer = null;
let tabBarView = null;
let groupPanel = null;
let sidebarView = null;
// 侧栏的两种展示是两个独立状态（互斥，实际可见 = pinned || peek）：
//   pinned —— 点侧栏按钮固定：占走一列，页面卡片让宽；只有再点按钮或点 × 才关。
//   peek   —— 光标贴内容区左缘唤出的浮层：盖在页面上不占位，光标离开自动收起。
let sidebarPinned = false;
let sidebarPeek = false;
let sidebarEdgeArmed = true;   // 主动关闭后须先离开左缘热区，才允许下一次唤起
let sidebarEdgeDwell = 0;      // 光标在左缘热区已停留的轮询拍数（防误触）
let sidebarHideTimer = null;
let sidebarReclaimTimer = null;
let groupReclaimTimer = null;
const VIEW_RECLAIM_MS = 30000; // 隐藏/仅预热的浮层闲置 30s 后回收渲染进程，下次悬停再建
let tabBarMenuHeight = 0;
let htmlFsTabId = null;       // 页面自己进入 HTML 全屏（视频等）的 tab
let windowFullscreen = false; // 窗口在系统原生全屏 Space 里（macOS 绿钮 / F11）
let fsHeaderShown = false;    // 全屏浮层头部当前是否滑下来
let fsRevealArmed = false;    // 进入全屏后光标已离开顶部热区，到顶边才允许唤出头部
let fsChromeHidden = false;   // macOS 原生全屏里用户点了"隐藏顶部工具栏"（页面铺满）
let fsHandleView = null;      // 头部收起后右上角的恢复圆钮（小视图）
let uiPoll = null;            // 统一轮询：左缘唤侧栏（所有模式）+ 浮层头部热区
let fsHideTimer = null;
let bookmarkStore = null;
let lastBookmarksSig = '';
let aiStore = null;
let aiAskRun = 0;
let themeStore = null;
let noticesView = null;
let noticesReady = false;
let noticesHeight = 0;
let pendingNotices = [];
const notifiedDownloads = new Set();
let pageManager = null;
let profilePool = null;
let tabRefreshInterval = null;
let navStateInterval = null;
let networkWatchdog = null;
let isQuitting = false;
// 退出时固化会话 cookie 的一次性开关：cleanupAndQuit 分流用（见其注释），
// 固化期间的其他重入调用被忽略，固化完成后经 _finishCleanup 继续退出。
let cookiePersistDone = false;
// 退出流程总开关：第一条退出路径（ui.quit / 关窗 / before-quit）置位后，
// 其余路径全部忽略；固化完成回来时走 _finishCleanup 而不是再进这里。
let cleanupStarted = false;

// === Single instance lock — second launch just focuses the existing window ===
const gotLock = app.requestSingleInstanceLock();
if (gotLock) {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  // Dock 图标被点击（macOS 上"再点一次已运行的应用"、或窗口被隐藏后想找回它）。
  //
  // 后台模式（AI_BROWSER_START_HIDDEN / ui.window{visible:false}）下窗口默认是隐藏的，
  // 这是人把它叫回来的**唯一**约定入口 —— 没有它，"随时可以点开使用"就成了空话，
  // 用户只能去活动监视器里杀进程。
  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      if (pageManager && pageManager.setWindowVisible) {
        pageManager.setWindowVisible(true, { focus: true });
      } else {
        mainWindow.show();
      }
    } catch (_) { /* 窗口正在销毁 */ }
  });
} else {
  // A real second instance would fight the first one over the :9223 WS port
  // and share one Chromium profile / userDataDir with the first — the duplicate
  // must exit and let the existing window handle the request.
  // gotLock===false already means "another instance owns the lock", on EVERY
  // platform (including macOS packaged builds); the previous platform-conditional
  // exemption silently skipped this quit, which let two ai-browser instances run
  // side by side — closing one of them then crashed (Bug 6).
  // 落了盘才有"事后可查"：从 Finder/双击启动时 stderr 是黑洞，只 console.error
  // 等于什么都没留下（用户只会说"我点了没反应"）。
  recordError('second_instance_exit', {
    port: PORT,
    user_data: config.userDataDir,
    note: '另一个实例持有单实例锁，本进程退出（避免两个进程共享同一 Chromium profile 并抢同一端口）',
  });
  console.error('[index] another BFace instance is already running — quitting');
  app.quit();
}

// === 应用图标（2026-10-20）===
//
// macOS 上从源码启动时 Dock 图标是 Electron 的默认火箭 —— 因为进程本体就是
// node_modules/electron/dist/Electron.app，**Dock 跟的是可执行文件，不是我们的
// 代码**。打包版没有这个问题（Info.plist 里已经是自定义 icns），但 `npm start`
// / `npx` 启动占日常使用的大头；图标错了，用户的判断就是"这不是 AI Browser"。
// （2026-10-20 原话："我看现在系统里运行的 ai-browser 都是默认图标了"。）
//
// app.dock.setIcon 是 Electron 提供的运行时入口，不影响签名与打包。
// Windows/Linux 走 BrowserWindow 的 icon 选项（见 createWindow）。
//
// ⚠️ 这里必须用 build/icon-dock.png，不能用 build/icon.png。
//    macOS 应用图标网格：1024 画布内 824×824 主体居中、四边 100px（80.5%）。
//    bundle 的 icns 源图自带这层留白，系统不再补；而 dock.setIcon 的裸图系统
//    完全不处理 —— 直接塞满出血的 icon.png，Dock 里就会比旁边所有图标大一圈。
//    所以 icns 与 icon-dock.png 由 render_icon.cjs 从同一张 80.5% 网格画布生成，
//    "从 /Applications 启动"和"npm start"落到同一个尺寸（契约见
//    tests/test_icon_geometry.js）。icon.png 满出血图只给 Windows/Linux 用。
function appIconPath(kind = 'window') {
  const base = path.join(__dirname, '..', '..', 'build');
  const pick = (f) => {
    const p = path.join(base, f);
    try { return fs.existsSync(p) ? p : null; } catch (_) { return null; }
  };
  if (kind === 'dock') {
    // 先要按网格缩过的；退而求其次用满出血那张（会偏大，但总比 Electron 火箭强），
    // 并把 fallback 记进 appIconState —— 让"为什么偏大"能一眼看出来。
    const dock = pick('icon-dock.png');
    if (dock) return { file: dock, fallback: false };
    const plain = pick('icon.png');
    return plain ? { file: plain, fallback: true } : null;
  }
  return { file: pick('icon.png'), fallback: false };
}

// 把"实际设进去的图有多大"量出来报给外部（ui.server_info.icon）。
// 只要这个数字偏离系统网格，"图标大小不对"就能被直接判定，而不是靠肉眼比。
function measureIcon(file) {
  try {
    const img = nativeImage.createFromPath(file);
    if (img.isEmpty()) return null;
    // 不缩放：缩放会让边缘抗锯齿多出一两像素，量出来的占比偏高。这里要的是
    // "这张图本身"的数字，1024² 全扫一遍也就几毫秒。
    const { width, height } = img.getSize();
    const bmp = img.toBitmap();            // BGRA，alpha 在第 4 字节
    let minX = width, minY = height, maxX = -1, maxY = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (bmp[(y * width + x) * 4 + 3] > 2) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return { content_ratio: 0 };
    return {
      pixels: `${width}x${height}`,
      content_ratio: +((maxX - minX + 1) / width).toFixed(3),
    };
  } catch (e) {
    return { error: e.message };
  }
}

let appIconState = null;

function applyAppIcon() {
  // 打包版：Info.plist 里已经是自定义 icns，系统会按图标网格渲染 —— 不要再动它。
  // 反过来，源码启动时进程本体是 Electron.app，Dock 跟的是可执行文件，不设就是火箭。
  if (process.platform !== 'darwin') {
    appIconState = { source: 'none', reason: 'non-darwin' };
    return false;
  }
  if (app.isPackaged) {
    appIconState = { source: 'bundle', reason: 'packaged: Info.plist icns' };
    return false;
  }
  const icon = appIconPath('dock');
  if (!icon) {   // 装的是精简包（没带 build/）→ 静默跳过，不值得启动失败
    appIconState = { source: 'none', reason: 'build/icon-dock.png missing' };
    return false;
  }
  try {
    if (app.dock && typeof app.dock.setIcon === 'function') {
      app.dock.setIcon(icon.file);
      appIconState = {
        source: 'dock.setIcon',
        file: path.basename(icon.file),
        ...(icon.fallback ? { fallback: true, note: 'icon-dock.png 缺失，退回满出血图（会比系统图标大）' } : {}),
        ...(measureIcon(icon.file) || {}),
      };
      return true;
    }
  } catch (e) {
    console.error('[icon] dock.setIcon failed:', e && e.message);
    appIconState = { source: 'error', error: e.message };
  }
  return false;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    // 见文件头 APP_DISPLAY_NAME：不显式给 title 会显示成 npm 包名。
    // 真实显示值由 updateWindowTitle() 按当前标签页覆盖。
    title: APP_DISPLAY_NAME,
    // Windows/Linux 的任务栏图标来自这里（macOS 走 app.dock.setIcon，
    // 见 applyAppIcon：Dock 跟的是进程可执行文件，不是窗口选项）。
    icon: (appIconPath('window') || {}).file || undefined,
    // 先不显示：如何显示由 showInitialWindow() 按焦点策略决定 —— 窗口必须真实可见
    // （产品承诺人可随时介入），但被 agent 拉起时不该把用户正在做的事打断。
    show: false,
    // 窗口装饰：
    //   macOS 保留原生窗口框架，只把标题栏隐藏为 hiddenInset —— 三色键由系统画和维护
    //   （悬停/点击/失焦/⌥ 缩放），我们只把按钮对进自绘 tabs-row 左侧留白。原生全屏时
    //   系统会自滑标题栏带，不去屏蔽也不让位：我们的两行头部照常固定显示。
    //   Windows/Linux 仍是无边框 + tab_bar 自绘 caption 三键。
    // 不透明窗口：系统外框阴影与圆角由系统画，应用不自绘圆角/阴影/描边。
    ...(IS_MAC
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: MAC_TRAFFIC_LIGHT_POS }
      : { frame: false }),
    roundedCorners: true,
    transparent: false,
    hasShadow: true,
    backgroundColor: chromeBgColor(),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // 窗口标题统一由 updateWindowTitle() 控制（当前标签页标题 + 产品名）。
  mainWindow.webContents.on('page-title-updated', (e) => { e.preventDefault(); });

  // 界面视图根容器：铺满整个窗口，子视图坐标仍从 0 开始
  contentRoot = new View();
  setContentRoot(mainWindow, contentRoot);
  try { mainWindow.contentView.addChildView(contentRoot); } catch (_) {}

  // Tab bar — needs nodeIntegration for ipcRenderer
  tabBarView = createTabBarView();
  applyFrameLayout();

  // Init PageManager
  pageManager = PageManager.getInstance(mainWindow);
  applyFrameLayout();
  // 先把卡片布局算好推给 PageManager，再创建首个标签页，避免首帧按默认几何（整窗）绘制。
  layoutWithBanner();
  // 收藏夹：JSON 持久化在 userData 下，主进程持有唯一真相。
  bookmarkStore = createBookmarkStore(path.join(config.userDataDir, 'bookmarks.json'));
  lastBookmarksSig = '';
  aiStore = createAiStore(path.join(config.userDataDir, 'ai_default.json'));
  // 进度明细只推给下载管理页；工具栏徽标只在活动任务数量变化时刷新。
  let activeDownloadCount = pageManager.downloadMonitor.activeCount();
  pageManager.onDownloadChange = (change) => {
    const nextCount = pageManager.downloadMonitor.activeCount();
    if (nextCount !== activeDownloadCount) {
      activeDownloadCount = nextCount;
      pushNavState();
    }
    try {
      const dl = change && change.type === 'download' ? change.download : null;
      if (dl && dl.state === 'completed' && dl.id && !notifiedDownloads.has(dl.id)) {
        notifiedDownloads.add(dl.id);
        if (notifiedDownloads.size > 500) notifiedDownloads.delete(notifiedDownloads.values().next().value);
        showDownloadNotice(formatDownloadNotice(dl, change.dir));
      }
    } catch (_) { /* 通知失败不影响下载本身 */ }
  };
  // Chrome UI 只订阅两个浏览器交互边界：页面重新获得键盘焦点、真实标签创建完成。
  // 不等轮询发现新 tab；页面 focus 也负责把地址栏编辑态交还给页面。
  pageManager.onPageFocus = (tabId) => {
    if (!pageManager || tabId !== pageManager.activeTab) return;
    try {
      if (isAlive(tabBarView)) tabBarView.webContents.send('nav:page-focused', tabId);
    } catch (_) { /* tab bar 正在重建 */ }
    pushNavState();
  };
  pageManager.onTabCreated = (tabId) => {
    const view = pageManager.tabs.get(tabId);
    if (view && view.webContents) {
      const wc = view.webContents;
      wc.on('enter-html-full-screen', () => onHtmlFullscreenChange(tabId, true));
      wc.on('leave-html-full-screen', () => onHtmlFullscreenChange(tabId, false));
      wc.once('destroyed', () => { if (htmlFsTabId === tabId) leaveHtmlFullscreen(); });
      // 标签栏右侧的加载圈 / 音频标记：主进程事件一到就立刻刷新，不等 1.5s 轮询。
      const refreshTabChrome = () => { try { refreshTabBar(); } catch (_) {} };
      wc.on('did-start-loading', refreshTabChrome);
      wc.on('did-stop-loading', refreshTabChrome);
      wc.on('audio-state-changed', refreshTabChrome);
      bindPageContextMenu({
        webContents: wc,
        Menu,
        window: mainWindow,
        actions: {
          canGoBack: () => !wc.isDestroyed() && (wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack()),
          canGoForward: () => !wc.isDestroyed() && (wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward()),
          onBack: () => pageManager.back(tabId),
          onForward: () => {
            if (wc.isDestroyed()) return false;
            const history = wc.navigationHistory;
            if (history && history.canGoForward()) { history.goForward(); return true; }
            if (wc.canGoForward()) { wc.goForward(); return true; }
            return false;
          },
          onReload: () => { if (!wc.isDestroyed()) wc.reload(); },
          onCopyLink: (url) => clipboard.writeText(String(url || '')),
          onOpenLink: (url) => {
            let target;
            try { target = new URL(String(url || '')); } catch { return false; }
            if (!['http:', 'https:'].includes(target.protocol)) return false;
            const group = pageManager.groupOfTab(tabId);
            const capacity = pageManager.canOpenInGroup(group);
            if (!capacity.allowed) {
              notifyTabBar('无法打开链接：', `标签组已满（${capacity.count}/${capacity.limit}）`);
              return false;
            }
            const meta = pageManager.groupMeta(group);
            const created = pageManager.newTab(target.href, {
              group,
              profile: meta && meta.profile ? meta.profile : undefined,
              show: false,
              insertAfterTabId: tabId,
            });
            refreshTabBar();
            return created;
          },
        },
      });
    }
    refreshTabBar();
  };

  // Browser shortcuts are application-menu accelerators. This keeps them
  // working while focus is inside either the page view or the address bar.
  const browserShortcutActions = createBrowserShortcutActions({
    pageManager,
    getActiveWebContents: activeWebContents,
    newTab: () => {
      const result = handleTabNew({
        pageManager,
        startUrl: START_URL,
        notify: (msg) => notifyTabBar('无法新建标签页：', msg),
      }, undefined);
      refreshTabBar();
      return result;
    },
    newPrivateTab: () => {
      try {
        const tabId = pageManager.newPrivateTab(START_URL);
        refreshTabBar();
        return tabId;
      } catch (error) {
        notifyTabBar('无法新建无痕标签页：', String((error && error.message) || error));
        return false;
      }
    },
    refreshTabBar,
    focusAddressBar: () => {
      const chrome = ensureTabBarAlive(false);
      if (!isAlive(chrome)) return false;
      try {
        chrome.webContents.focus();
        chrome.webContents.send('nav:focus-address');
        return true;
      } catch { return false; }
    },
    closeWindow: () => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      mainWindow.close();
      return true;
    },
    openDownloads: () => pageManager.openDownloadsManager(),
    hideGroupPanel: () => { if (groupPanel) groupPanel.hide(); },
  });

  // Native application menu: these accelerators override Electron's generic
  // window-close behavior so Command+W closes a tab, not the whole browser.
  try {
    Menu.setApplicationMenu(Menu.buildFromTemplate(createApplicationMenuTemplate({
      platform: process.platform,
      appName: APP_DISPLAY_NAME,
      onToggleDevTools: toggleActiveDevTools,
      onSetDevToolsMode: setActiveDevToolsMode,
      actions: browserShortcutActions,
    })));
  } catch (error) {
    recordError('application_menu_setup_failed', {
      error: String((error && error.message) || error).slice(0, 240),
    });
  }
  // 页面背板：一层不透明 View，z 序固定在后台标签页之上、活动页之下。
  //
  // 为什么是结构性的：所有标签页视图都挂在同一块 bounds 上，靠 z 序决定谁可见。
  // 导航刚开始时活动视图可能一帧都不给，合成器就拿**紧下面那张视图**的像素来填 ——
  // 用户看到的是"地址已经是 toutiao，画面还是点之前的百度"。
  // 给活动页垫一张白板，"谁可见"就只有 activeTab 一个真相；不需要在每条导航
  // 路径上补重绘/占位页（那些都只是让两份真相勉强对上）。
  try {
    // 必须是**会画帧**的视图：裸 View 的 setBackgroundColor 在 Electron 45 上
    // 不产生合成帧（实测：背板在 z 序里、bounds 也对，加载期照样露出上一页）。
    // 一张只画白的 data URL，一次加载、永不导航，代价约等于零。
    const backdropColor = pageSurfaceColor();
    const backdrop = createView({ webPreferences: { nodeIntegration: false, contextIsolation: true } });
    backdrop.setBackgroundColor(backdropColor);
    backdrop.webContents.loadURL('data:text/html,<html><body style="margin:0;background:' + encodeURIComponent(backdropColor) + '"></body></html>').catch(() => {});
    pageManager.setBackdropView(backdrop, { color: backdropColor });
  } catch (e) {
    // 背板只是兜底画布：造不出来就退回旧行为，绝不能因此让窗口开不起来。
    recordError('page_backdrop_failed', { error: String((e && e.message) || e) });
  }
  // 渲染路径是"硬件合成"还是"软件合成"，直接决定绘制异常的面貌（见
  // disableHardwareAcceleration 一段）。让外部能查到这一位：ui.server_info 会带出来，
  // 否则"页面上这一帧的问题"和"这条路的问题"永远分不开。
  pageManager.renderPath = { gpu: !gpuDisabled, reason: gpuPref === 'off' ? 'env' : (gpuDisabled ? 'fallback' : 'default') };
  pageManager._preloadPath = path.join(__dirname, '../preload/bridge.cjs');

  // 身份池。base 的钩子稍后由 app.whenReady 里那次 installSessionHooks 装；
  // 这里先把 base 登记进池（popup 继承要能反查到 public），再清上次删除的目录。
  profilePool = new SessionPool({
    fromPartition: (partition) => session.fromPartition(partition),
    basePartition: config.viewPartition,
    limit: profileUtil.limitFromEnv(process.env),
    // 无痕组不设数量上限（2026-12-17）。
    userDataDir: config.userDataDir,
    // 新池建好立刻装钩子：下载/权限/client-hint 都必须按 session 各一套。
    onSession: (ses, name) => {
      pageManager.installSessionHooks(ses);
      // 记一条轨迹：事后要能回答"这个账号什么时候出现的、partition 是哪个"。
      // 只记名字与 partition 尾号 —— cookie 值永不进日志（AC-SEC-02）。
      try {
        recordDiag('profile_created', {
          profile: name,
          partition_tail: String(profilePool.partitionOf(name)).slice(-8),
        });
      } catch (_) { /* 日志失败不影响建池 */ }
    },
  });
  pageManager.setSessionPool(profilePool);
  profilePool.base();
  try {
    const swept = profilePool.sweepDeleted();
    if (swept.removed || swept.kept) {
      console.log('[index] profile dir sweep:', JSON.stringify(swept));
    }
  } catch (_) { /* 清理失败不阻塞启动 */ }

  // 标签组浮层。挂在 pageManager 之后：它的"开/关"要读 listTabs，"宫格"要抓缩略图。
  groupPanel = createGroupPanel({
    getWindow: () => mainWindow,
    getPageManager: () => pageManager,
    getCursorScreenPoint: () => screen.getCursorScreenPoint(),
    // page 形态铺满页面盒子：几何唯一来源是主进程统一的卡片布局。
    getPageBox: () => {
      const b = innerContentBounds();
      return currentPanels(b).page;
    },
    // 原生表面底色跟主题走，避免浅色主题下首次/重开时闪黑
    getPanelBackground: () => (nativeTheme.shouldUseDarkColors ? '#1A1A20' : '#FDFCFA'),
    // 状态回推给标签栏 —— pill 的高亮必须跟着**真实**状态走
    // （Esc、鼠标移出、组被回收都会改它，标签栏自己是猜不到这些的）。
    onState: () => {
      pushPanelState();
      scheduleGroupReclaim();
      // 悬浮侧栏与页面盒子重叠：视图刚打开/重摆置顶后，侧栏仍必须浮在它上面
      // （否则点击侧栏组头打开页面，页面会把侧栏盖住）。
      try {
        if (sidebarVisible() && isAlive(sidebarView)) raise(mainWindow, sidebarView);
      } catch (_) {}
    },
  });
  // 标签组面板与侧栏都改为按需创建（见 group:prepare / sidebar:prepare）：
  // 启动时不再常驻 2 个隐藏渲染进程，首次悬停到 pill / 侧栏按钮时再预热。
  // 调试口（ui.panel_debug）。浮层挂在悬停上，e2e 没法"把鼠标移过去" ——
  // 没有这个口就永远只能靠人手点，等于这块 UI 没有自动化验证。
  // 它不是 MCP 工具，agent 的工具表里看不到它。
  pageManager._panelHooks = {
    open: (req) => groupPanel.show(req || {}),
    hide: () => groupPanel.hide(),
    state: () => groupPanel.state(),
    // 只给 ui.panel_debug 的只读探针：在浮层自己的渲染进程里跑一段 JS。
    eval: (js) => groupPanel.inspect(js),
    // 自检：把面板真实渲染出来的几何量一遍（跨平台排查用，见 group_panel.check）。
    check: () => groupPanel.check(),
    // 标签栏上每个 pill 的矩形（含屏幕坐标）：悬停/点击都是鼠标事件，
    // 自动化拿不到这个坐标就只能靠人手点，这块 UI 也就没法自动验证。
    rects: async () => {
      if (!isAlive(tabBarView) || !frameAlive(tabBarView)) return { ok: false, error: 'tabbar not alive' };
      const src = "(function(){var o=[];var ps=document.querySelectorAll('.group-pill');"
        + "for(var i=0;i<ps.length;i++){var r=ps[i].getBoundingClientRect();"
        + "o.push({group:ps[i].dataset.group,x:r.left,y:r.top,w:r.width,h:r.height,open:ps[i].classList.contains('open')});}"
        + "return JSON.stringify(o);})()";
      let pills = [];
      try { pills = JSON.parse(await tabBarView.webContents.executeJavaScript(src)); } catch { pills = []; }
      let c = { x: 0, y: 0, width: 0, height: 0 };
      try { c = innerScreenBounds(); } catch { /* 窗口正在销毁 */ }
      return {
        ok: true,
        content: c,
        pills: pills.map((p) => ({ ...p, screen_x: c.x + p.x, screen_y: c.y + p.y })),
      };
    },
  };

  // 从这里起才有 pageManager，心跳开始带标签数（第一条在 pageManager 就绪后立刻写）。
  startRuntimeHeartbeat();

  // Create first tab.
  //
  // 默认页用空白页：底色按系统亮/暗切换（见 preload/bridge.cjs 的空白页样式），
  // 比固定首页更安静自然；需要默认首页时用 AI_BROWSER_START_URL 覆盖。
  const START_URL = process.env.AI_BROWSER_START_URL !== undefined
    ? (process.env.AI_BROWSER_START_URL || null)
    : null;
  // 关掉最后一页时补出来的那一页开在哪（判据见 page_manager._ensureOneTab）。
  // 与启动页同一个地址：人在"全关完了"的时候预期看到的是浏览器默认首页。
  pageManager.homeUrl = START_URL;
  pageManager.startupTab = pageManager.newTab(START_URL);

  // 启动阶段崩溃排的队到这里兑现：窗口、标签栏、页面视图都已就绪，横幅才挂得上。
  flushPendingBanner();

  // 在线更新检测：只查询 + 提示 + 打开官方 Releases，不下载/不安装任何东西。
  // net.fetch 走 Chromium 网络栈（跟随系统代理）；结果缓存在 userData 下，
  // 24h 内不重复请求（离线也不反复超时）。状态变化时才推送 UI/提示。
  const updateChecker = createUpdateChecker({
    userDataDir: config.userDataDir,
    fetchImpl: (url, init) => net.fetch(url, init),
    onStateChange: (snap) => {
      try {
        if (tabBarView && !tabBarView.webContents.isDestroyed()) {
          tabBarView.webContents.send('update:state', { version: VERSION, update: snap });
          if (snap && snap.update_available && snap.latest) {
            tabBarView.webContents.send('tabbar:notice', `发现新版本 v${snap.latest}，点击右侧版本号查看`);
          }
        }
      } catch (_) { /* 更新提示失败不影响主流程 */ }
    },
  });

  // Start WS server — pass cleanupAndQuit so ui.quit can shut down the app
  wsServer = startWSServer(pageManager, PORT, cleanupAndQuit, { updateChecker });
  // 监听失败必须让人看见。此前 ws_server 把错误 `.catch(() => {})` 吞了，
  // 实测端口被占时窗口照常起来、却没有任何 WS，用户与 agent 都不知道为什么。
  wsServer.ready.catch(() => {
    const err = wsServer.listenError;
    const code = (err && err.code) || 'unknown';
    reportFatal(
      `WS 端口 ${PORT} 监听失败（${code}）。本实例收不到任何指令 —— `
      + (code === 'EADDRINUSE'
        ? '端口已被占用：先关掉另一个 BFace 实例，或用 AI_BROWSER_PORT 换一个端口。'
        : '详见 error.jsonl 的 ws_listen_error 条目。')
    );
  });

  // === Tab bar IPC ===
  // 状态栏提示：不能借 nav:state —— 那是个**完整状态快照**，缺字段会把地址栏
  // 清空、前进后退变灰。IPC 回调里出任何错都只能走这条通道告诉人。
  const notifyTabBar = (prefix, msg) => {
    try {
      if (tabBarView && !tabBarView.webContents.isDestroyed()) {
        tabBarView.webContents.send('tabbar:notice', prefix + msg);
      }
    } catch (_) { /* 提示失败不影响主流程 */ }
  };

  // 站点只有 http 时（https 连不上）：page_manager 已经在同一个 tab 里重试了
  // http，这里只负责**告诉人一声** —— 地址栏悄悄变 scheme 会让人以为是别的问题。
  pageManager._onHttpsFallback = (info) => {
    notifyTabBar('', '该站点不支持 HTTPS，已用 HTTP 打开：' + String((info && info.to) || ''));
  };

  // { private: true } = 人点的是「+无痕」。判据与失败回执在
  // main/tab_new_action.js（那里能被单测覆盖），这里只做接线。
  // 往已有组里加页走 `{ group }` 那一条（pill 上的「＋」与浮层底部的「＋」），
  // **不**从"当前页在哪组"推 —— 那个状态在标签栏上不直观，推出来就是误操作
  // （2026-12-05 用户要求：「+」只加普通网页）。
  ipcMain.on('tab:new', (_e, opts) => {
    handleTabNew({
      pageManager,
      startUrl: START_URL,
      notify: (msg) => notifyTabBar('无法新建标签页：', msg),
    }, opts);
    try { if (groupPanel) groupPanel.hide(); } catch (_) {}
    refreshTabBar();
  });
  // 侧栏「新建标签组」：建一个 user 组并开一页。与「新建标签」并列的人侧入口。
  ipcMain.on('group:new', () => {
    if (!pageManager) return;
    try {
      pageManager.createUserGroup(START_URL);
      try { if (groupPanel) groupPanel.hide(); } catch (_) {}
    } catch (e) {
      notifyTabBar('无法新建标签组：', String((e && e.message) || e));
    }
    refreshTabBar();
  });
  ipcMain.on('tab:close', (_e, tabId) => {
    pageManager.closeTab(tabId);
    refreshTabBar();
  });
  ipcMain.on('tab:activate', (_e, tabId) => {
    // 人从标签条上直接点了某一页：浮层该收了。不收的话它会在下一次 refresh
    // 里被重新置顶，压在刚切过去的页面上面 —— 看起来像"点了没反应"。
    if (groupPanel) groupPanel.hide();
    pageManager.setActive(tabId);
    refreshTabBar();
  });
  ipcMain.handle('tab:list', () => pageManager.listTabs());
  // 点标签上的音频标记：静音 / 取消静音这一页。
  ipcMain.on('tab:toggle-mute', (_e, tabId) => {
    if (!pageManager || !Number.isInteger(tabId)) return;
    const r = pageManager.toggleTabMute(tabId);
    if (r && r.ok) refreshTabBar();
  });
  // 长按拖拽调整标签/标签组位置：顺序写回主进程，标签栏与侧栏共用同一份排序
  ipcMain.on('tab:reorder', (_e, spec) => {
    if (!pageManager) return;
    const r = pageManager.reorderBlocks(spec);
    if (r && r.ok) refreshTabBar();
  });

  // === 版本号与在线更新 ===
  // 版本号唯一来源是 shared/version.js；标签栏只展示主进程给的值。
  // update:check 是用户点击版本号的手动检查（force 绕过 24h 限频，失败如实回执）。
  const versionState = () => ({ version: VERSION, update: updateChecker.snapshot() });
  ipcMain.handle('app:version-info', () => versionState());
  ipcMain.handle('update:state', () => versionState());
  ipcMain.handle('update:check', async () => {
    const r = await updateChecker.check({ force: true });
    try {
      if (tabBarView && !tabBarView.webContents.isDestroyed()) {
        tabBarView.webContents.send('update:state', versionState());
      }
    } catch (_) { /* 推送失败时 renderer 仍会用 invoke 结果渲染 */ }
    return r;
  });
  ipcMain.on('update:open-release', () => {
    try {
      shell.openExternal(updateUtil.RELEASES_URL);
    } catch (e) {
      try { recordError('open_release_failed', { error: String((e && e.message) || e) }); } catch (_) {}
    }
  });
  // 首次在线检查延迟启动：不抢首屏加载；失败静默（尝试时间已落缓存）。
  const updateTimer = setTimeout(() => {
    updateChecker.check({ force: false }).catch(() => {});
  }, UPDATE_START_DELAY_MS);
  if (updateTimer && typeof updateTimer.unref === 'function') updateTimer.unref();

  // === 标签组视图 ===
  // 标签栏只说"哪一组、什么形态、贴在哪"，开不开由 groupPanel 自己按
  // resolveAction 判（悬停同组不重置、点击同一组是大页面开关）。判据在
  // shared/group_panel.cjs 里，单测钉住 —— 别在这里再写一份。
  ipcMain.on('group:panel', (_event, req) => {
    if (!groupPanel) return;
    groupPanel.show(req || {});
  });
  // 点击标签组（标签栏 pill 或侧栏组头）：打开/收起这一组的整页视图。
  // 两个入口共用同一条通道：不再维护"宫格浮层"和"侧栏预览栏"两套。
  ipcMain.on('group:page', (_event, req) => {
    if (!groupPanel) return;
    const r = req || {};
    groupPanel.show({ group: r.group, mode: 'page' });
  });
  // 侧栏标签悬停预览（单页）：挂在悬停行旁边；tab 为空表示收起。
  ipcMain.on('sidebar:tab-preview', (event, req) => {
    if (!groupPanel || !isAlive(sidebarView)) return;
    if (event && event.sender && event.sender !== sidebarView.webContents) return;
    const r = req || {};
    if (r.tab === null || r.tab === undefined) {
      groupPanel.hidePreviewTab();
      return;
    }
    let sb;
    try { sb = sidebarView.getBounds(); } catch { return; }
    const rowTop = Math.max(0, Number(r.anchorTop) || 0);
    groupPanel.show({
      mode: 'tab',
      tab: Number(r.tab),
      anchorLeft: sb.x + sb.width + PANEL_GAP,
      anchorTop: Math.max(0, sb.y + rowTop - 6),
    });
  });
  // 顶部标签栏的普通标签悬停预览：与侧栏共用同一套单页预览，只是锚点由标签栏给。
  ipcMain.on('tab:preview', (event, req) => {
    if (!groupPanel) return;
    if (event && event.sender && isAlive(tabBarView) && event.sender !== tabBarView.webContents) return;
    const r = req || {};
    if (r.tab === null || r.tab === undefined) {
      groupPanel.hidePreviewTab();
      return;
    }
    groupPanel.show({
      mode: 'tab',
      tab: Number(r.tab),
      anchorLeft: Number(r.anchorLeft) || 0,
      anchorTop: Number(r.anchorTop) || 0,
    });
  });
  // 组名属于主进程元数据：标签栏、悬停列表和缩略图宫格都从这里读取同一个值。
  ipcMain.handle('gp:rename-group', (_e, req) => {
    const r = req || {};
    const result = pageManager.renameGroup(String(r.group || ''), r.label);
    if (!result || result.ok !== true) {
      notifyTabBar('无法修改标签组名称：', (result && result.message) || '操作失败');
      return result || { ok: false, error: 'rename_failed' };
    }
    refreshTabBar();
    return result;
  });
  // 标签栏报「鼠标离开 pill」：延时收起，不是立刻 —— 面板自己的 enter 能取消。
  // 这样"pill → 面板""pill A → pill B"两路都不会闪。
  ipcMain.on('group:panel-hide', () => { if (groupPanel) groupPanel.scheduleHide(); });
  // 面板自己的进出：离开时给一段宽限期，期间 enter 能取消。
  ipcMain.on('gp:enter', () => { if (groupPanel) groupPanel.cancelHide(); });
  ipcMain.on('gp:leave', () => { if (groupPanel) groupPanel.scheduleHide(); });
  // 大页面自己的关闭入口（Esc / 右上角 ×）：页面不随鼠标离开收起，只走显式关闭。
  ipcMain.on('gp:page-close', () => { if (groupPanel) groupPanel.hidePage(); });
  ipcMain.on('gp:activate', (_e, tabId) => {
    if (groupPanel) groupPanel.hide();
    pageManager.setActive(tabId);
    refreshTabBar();
  });
  ipcMain.on('gp:close-tab', (_e, tabId) => {
    pageManager.closeTab(tabId);
    refreshTabBar();
    if (groupPanel) groupPanel.refresh();
  });
  // pill 左侧那个「×」：关掉**整组**（macOS 那种"关掉一个窗口"的直觉）。
  // 逐页 closeTab 已经负责组空后删组、无痕组释放内存 session —— 这里只做接线，
  // 判据在 page_manager.closeGroup（有单测）。
  ipcMain.on('group:close', (_e, groupId) => {
    const gid = String(groupId || '');
    if (!gid) return;
    // 浮层正开在这一组上就先收起来：否则它会在下一帧被重新置顶，压在已经没有
    // 页面的组上（看着像"关不掉"）。
    try {
      const hooks = pageManager && pageManager._panelHooks;
      const st = hooks && typeof hooks.state === 'function' ? hooks.state() : null;
      if (st && (st.page === gid || st.open === gid) && typeof hooks.hide === 'function') hooks.hide();
    } catch (_) { /* 浮层状态读不到也要把页关掉 */ }
    let res = { closed: 0, tabs: [] };
    try {
      res = pageManager.closeGroup(gid) || res;
    } catch (e) {
      notifyTabBar('无法关闭这一组：', String((e && e.message) || e));
      console.error('[index] close group failed:', (e && e.message) || e);
    }
    if (res.closed) recordError('group_closed_by_user', { group: gid, tabs: res.closed });
    refreshTabBar();
  });

  // 组上的「＋」：pill 上那个小加号与浮层底部的「＋新建一页」都发这条。
  // 两条入口共用同一个判据（tab_new_action 的显式 group 分支），失败时同样有
  // 状态栏回执 —— 不在这里再写一份"组不存在/组满了"的判断。
  ipcMain.on('gp:new-tab', async (_e, groupId) => {
    const r = handleTabNew({
      pageManager,
      startUrl: START_URL,
      notify: (msg) => notifyTabBar('无法在这一组新建页面：', msg),
    }, { group: String(groupId || '') });
    if (!r || !r.ok) {
      // handleTabNew 已经发过提示，这里只补日志（IPC 里抛错会变成 uncaught）。
      if (r && r.error === 'group_not_supported') {
        console.error('[index] new tab in group failed: group_not_supported');
      }
      refreshTabBar();
      return;
    }
    // 人点这个按钮就是想看新页：收起浮层、切过去。留在浮层上会盖住刚开的那页。
    try { if (groupPanel) groupPanel.hide(); } catch (_) { /* 没有浮层也要把页切过去 */ }
    if (typeof r.tab === 'number') {
      try { pageManager.setActive(r.tab); } catch (_) { /* 切不过去也已经开出来了 */ }
    }
    refreshTabBar();
  });

  // 浮层渲染层量完自己的几何报回来（head / row / content），主进程据此定面板高度。
  // 为什么需要这条：布局权威是浏览器（CSS），主进程按常量算必然会在某些机器上对
  // 不上（DPI / 滚动条 / 字体行高）。报回来的数只用来定高度，格子尺寸仍是 CSS 说了算。
  ipcMain.on('gp:measure', (_e, m) => {
    try { if (groupPanel) groupPanel.applyMeasure(m); } catch (e) {
      console.error('[index] gp:measure failed:', (e && e.message) || e);
    }
  });

  // 错误横幅上的「×」：连关闭动作也走 IPC —— 横幅是独立视图，
  // 它没有别的通道能告诉主进程"把我收起来"。
  // setImmediate：不要在渲染进程自己派发的事件里销毁它所属的 frame（先让这条
  // IPC 走完，再拆视图）。
  ipcMain.on('error-banner:close', () => { setImmediate(hideErrorBanner); });

  // === 地址栏 / 导航按钮 ===
  ipcMain.handle('nav:state', () => buildNavState());
  ipcMain.on('nav:go', (_e, input) => {
    const url = normalizeUrlInput(input);
    if (!url) return;
    // 地址栏输入就是要看这一页：标签组大页面先收起，别盖住刚导航的结果。
    try { if (groupPanel) groupPanel.hide(); } catch (_) {}
    // 走 pageManager.navigate 而不是裸 loadURL：裸的这条路上没有导航状态机
    // （list_tabs 会一直报 ready）、没有失败错误页、也没有导航完成后的重绘。
    // 地址栏是最常用的一条路，缺这三样的代价就是"有时白屏、说不清在干嘛"。
    pageManager.navigate(url, pageManager.activeTab).catch(() => {});
  });
  // 返回走 PageManager.back()：它按历史条目逐个退，只跳过我们自己加载的
  // 错误页（那是展示层临时文档，不该成为"返回目标"）。
  // 裸 goBack() 会落到错误页或那条打不开的失败条目上，看起来"点了没反应"。
  ipcMain.on('nav:back', () => { try { if (groupPanel) groupPanel.hide(); } catch (_) {} if (pageManager) pageManager.back(pageManager.activeTab); });
  ipcMain.on('nav:forward', () => { try { if (groupPanel) groupPanel.hide(); } catch (_) {} const wc = activeWebContents(); if (wc && wc.navigationHistory) wc.navigationHistory.goForward(); });
  ipcMain.on('nav:reload', () => { try { if (groupPanel) groupPanel.hide(); } catch (_) {} const wc = activeWebContents(); if (wc) wc.reload(); });
  ipcMain.on('nav:stop', () => { const wc = activeWebContents(); if (wc) wc.stop(); });
  // 工具条上的「下载」：当前页是一份被救回来的图片/视频/PDF 时，存进下载目录。
  // 为什么不在页面里放按钮：站点页面的 DOM 我们不该改（会被 CSS 打架、被 CSP 拦、
  // 也会让"页面内容"不再可信）；按钮挂在自家 chrome 上，任何站点都一致。
  ipcMain.on('nav:download', () => {
    if (!pageManager) return;
    pageManager.downloadCurrent(pageManager.activeTab);
  });
  ipcMain.on('nav:downloads', () => {
    if (!pageManager) return;
    pageManager.openDownloadsManager();
    refreshTabBar();
  });

  // 无边框窗口的窗口三键（由 tab_bar 的 .caption / .traffic 发出）。
  // 只受理标签栏自己的 renderer，站点页面调不动窗口控制。
  const isTabBarSender = (event) => {
    try { return isAlive(tabBarView) && event.sender === tabBarView.webContents; } catch { return false; }
  };
  ipcMain.on('window:minimize', (event) => {
    if (!isTabBarSender(event) || !mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.minimize();
  });
  ipcMain.on('window:toggle-maximize', (event) => {
    if (!isTabBarSender(event) || !mainWindow || mainWindow.isDestroyed()) return;
    // 原生全屏 Space 里没有"最大化"可切：先退回窗口态。
    if (mainWindow.isFullScreen()) { mainWindow.setFullScreen(false); return; }
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('window:close', (event) => {
    if (!isTabBarSender(event) || !mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.close();
  });

  // 左侧收藏夹/侧栏（状态只有 pinned / peek 两种，见 setSidebarState）
  ipcMain.on('sidebar:toggle', (event) => {
    if (!isTabBarSender(event)) return;
    setSidebarState({ pinned: !sidebarPinned });
  });
  ipcMain.on('sidebar:close', (event) => {
    try {
      if (isAlive(sidebarView) && event.sender === sidebarView.webContents) {
        setSidebarState({ pinned: false, peek: false });
      }
    } catch {}
  });
  // 悬停预热：不打开，只提前把视图建好挂好，点击时直接滑出。
  ipcMain.on('sidebar:prepare', (event) => {
    if (!isTabBarSender(event)) return;
    try { prepareSidebar(); } catch (_) {}
  });
  ipcMain.on('group:prepare', (event) => {
    if (!isTabBarSender(event)) return;
    try {
      if (groupPanel) { groupPanel.preload(); scheduleGroupReclaim(); }
    } catch (_) {}
  });
  ipcMain.handle('sidebar:get-state', () => sidebarViewState());
  ipcMain.handle('chrome:fullscreen-state', () => fsChromeState());
  // macOS 原生全屏：头部工具栏里的按钮收起头部；收起的只有右上角恢复圆钮能把头部叫回来。
  ipcMain.on('chrome:hide', (event) => {
    if (!isTabBarSender(event) || !windowFullscreen || !IS_MAC) return;
    try { setNativeChromeHidden(true); } catch (_) {}
  });
  ipcMain.on('chrome:restore', (event) => {
    try {
      if (!isAlive(fsHandleView) || event.sender !== fsHandleView.webContents) return;
    } catch { return; }
    if (!windowFullscreen || !IS_MAC) return;
    try { setNativeChromeHidden(false); } catch (_) {}
  });

  // 收藏夹
  ipcMain.handle('bookmarks:list', () => bookmarksPayload());
  ipcMain.on('bookmarks:toggle', (event) => {
    if (!isTabBarSender(event) || !bookmarkStore) return;
    const page = currentBookmarkPage();
    if (!page) return;
    bookmarkStore.toggle(page);
    lastBookmarksSig = '';
    pushBookmarksState(true);
  });
  ipcMain.on('bookmarks:remove', (event, url) => {
    try {
      if (!bookmarkStore || !isAlive(sidebarView) || event.sender !== sidebarView.webContents) return;
    } catch { return; }
    bookmarkStore.remove(url);
    lastBookmarksSig = '';
    pushBookmarksState(true);
  });
  ipcMain.on('bookmarks:open', (event, url) => {
    try {
      if (!isAlive(sidebarView) || event.sender !== sidebarView.webContents) return;
    } catch { return; }
    const target = bookmarksUtil.canonicalUrl(url);
    if (!target || !pageManager) return;
    pageManager.navigate(target, pageManager.activeTab).catch(() => {});
  });

  // === 地址栏 AI 搜索 ===
  ipcMain.handle('ai:state', () => aiStatePayload());
  ipcMain.on('ai:set-default', (event, id) => {
    if (!isTabBarSender(event) || !aiStore) return;
    aiStore.setDefault(String(id || ''));
    pushAiState();
  });
  ipcMain.handle('theme:state', () => themeStatePayload());
  ipcMain.on('theme:set', (event, next) => {
    if (!isTabBarSender(event) || !themeStore) return;
    const saved = themeStore.setTheme(next);
    try { nativeTheme.themeSource = saved || 'system'; } catch (_) { /* 系统不支持时忽略 */ }
    pushThemeState();
  });
  ipcMain.on('ai:ask', (event, payload) => {
    if (!isTabBarSender(event) || !pageManager || !aiStore) return;
    const provider = aiProviders.getAiProvider(aiStore.getDefault());
    if (!provider) return;
    const text = payload && typeof payload === 'object' ? payload.text : payload;
    const run = ++aiAskRun;
    askAi({
      pageManager,
      provider,
      text,
      tabId: pageManager.activeTab,
      notify: (msg) => {
        notifyTabBar('', msg);
        showToast({ title: 'AI 搜索', desc: msg });
      },
      shouldContinue: () => run === aiAskRun,
    }).catch((e) => {
      try { console.error('[index] ai ask failed:', (e && e.message) || e); } catch (_) { /* 日志失败不影响主流程 */ }
    });
  });
  ipcMain.on('tabbar:menu', (event, payload) => {
    if (!isTabBarSender(event) || !mainWindow || mainWindow.isDestroyed()) return;
    const open = !!(payload && payload.open);
    tabBarMenuHeight = open ? Math.max(0, Math.min(360, Number(payload && payload.height) || 230)) : 0;
    let b;
    try { b = innerContentBounds(); } catch { return; }
    if (isAlive(tabBarView)) {
      // 加高后的视图会盖到页面上，必须同时置顶，否则气泡被页面视图压住看不见。
      if (open) { try { raise(mainWindow, tabBarView); } catch {} }
      tabBarView.setBounds({
        x: 0, y: 0, width: b.width,
        height: Math.min(b.height, TAB_BAR_HEIGHT + tabBarMenuHeight),
      });
    }
  });

  // === 下载结果页（renderer/download.html）===
  //
  // ⚠️ `__ai_browser__.dl` 挂在每个标签页的 window 上（含站点页面），所以这里
  // 必须自己把门：只受理我们自己的界面页，并且路径必须出现在下载历史里。
  // 少了这道门，任意站点都能让浏览器打开或定位任意本地文件。
  const isChromeSender = (event) => {
    try { return mediaDoc.isChromePageUrl(event.sender.getURL()); } catch (_) { return false; }
  };
  const isDownloadManager = (event) => {
    try { return (event.sender.getURL() || '').includes('/renderer/downloads_manager.html'); }
    catch (_) { return false; }
  };
  const knownDownload = (p) => {
    try { return pageManager.downloadMonitor.hasPath(p); } catch (_) { return false; }
  };
  ipcMain.handle('dl:record', (event) => {
    if (!isChromeSender(event)) return { found: false };
    const tab = pageManager._tabIdOfWebContents(event.sender);
    if (tab === undefined) return { found: false };
    const list = pageManager.downloadMonitor.list(tab).downloads || [];
    const rec = list[0]; // DownloadMonitor.list() is newest-first.
    if (!rec) return { found: false };
    const out = {
      found: true,
      state: rec.state,
      received: rec.received_bytes,
      total: rec.total_bytes,
      path: rec.path,
      filename: rec.filename,
      mime: rec.mime,
    };
    if (rec.state === 'completed' && mediaDoc.kindOf(rec.mime) === 'image') {
      out.thumb = thumbDataUrl(rec.path);
    }
    return out;
  });
  ipcMain.handle('dl:list', (event) => {
    if (!isDownloadManager(event)) return { ok: false, error: 'forbidden' };
    return pageManager.downloadMonitor.list();
  });
  ipcMain.handle('dl:cancel', (event, id) => {
    if (!isDownloadManager(event)) return { ok: false, error: 'forbidden' };
    return pageManager.downloadMonitor.cancel(id);
  });
  ipcMain.handle('dl:choose-directory', async (event) => {
    if (!isDownloadManager(event)) return { ok: false, error: 'forbidden' };
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择下载保存位置',
      defaultPath: pageManager.downloadMonitor.baseDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths || !result.filePaths[0]) {
      return { ok: false, cancelled: true };
    }
    return pageManager.downloadMonitor.setDirectory(result.filePaths[0]);
  });
  ipcMain.handle('dl:open-directory', async (event) => {
    if (!isDownloadManager(event)) return { ok: false, error: 'forbidden' };
    try {
      const dir = pageManager.downloadMonitor.baseDir;
      fs.mkdirSync(dir, { recursive: true });
      const error = await shell.openPath(dir);
      return error ? { ok: false, error } : { ok: true, dir };
    } catch (error) {
      return { ok: false, error: String(error && error.message || error) };
    }
  });
  ipcMain.on('dl:open', (event, p) => {
    if (!isChromeSender(event) || !knownDownload(p)) return;
    try { if (fs.existsSync(p)) shell.openPath(p).catch(() => {}); } catch (_) { /* ignore */ }
  });
  ipcMain.on('notices:height', (event, h) => {
    let ok = false;
    try { ok = isAlive(noticesView) && event.sender === noticesView.webContents; } catch (_) { ok = false; }
    if (!ok) return;
    noticesHeight = Math.max(0, Math.min(600, Math.round(Number(h) || 0)));
    layoutNotices();
  });
  ipcMain.on('dl:reveal', (event, p) => {
    let fromNotices = false;
    try { fromNotices = isAlive(noticesView) && event.sender === noticesView.webContents; } catch (_) { fromNotices = false; }
    if (!(isChromeSender(event) || fromNotices) || !knownDownload(p)) return;
    try { if (fs.existsSync(p)) shell.showItemInFolder(p); } catch (_) { /* ignore */ }
  });

  // 错误页的「返回」：页面自己 history.back() 会正好落回那条打不开的失败条目
  // （url 就是打不开的地址）→ 重新请求 → 又失败。所以交给 PageManager.back()，
  // 它按历史条目退、跳过垃圾条目。
  // 两道门：桥只对 file:// 页面暴露（preload 的 shouldExposeBridge）；这里再校验
  // sender 是不是我们自己的错误页 —— 站点页面调不动浏览器的返回。
  ipcMain.on('ai:nav_back', (event) => {
    let from = '';
    try { from = String(event.sender.getURL() || ''); } catch (_) { from = ''; }
    if (!/\/renderer\/error_page\.html/.test(from)) return;
    if (pageManager) pageManager.back(pageManager.activeTab);
  });

  // Intercept new-window / window.open → new tab instead of new window
  ipcMain.on('tab:new-url', (_e, url) => {
    pageManager.newTab(url);
    refreshTabBar();
  });

  // Resize handler —— 走 layoutWithBanner：横幅在的时候页面视图要让出底部 34px，
  // 各算各的迟早会出现"横幅被页面盖住"或"页面最后一行被横幅压住"。
  mainWindow.on('resize', () => {
    layoutWithBanner();
  });
  mainWindow.on('maximize', () => layoutWithBanner());
  mainWindow.on('unmaximize', () => layoutWithBanner());
  // 注：resize 的重绘（repaintActiveSoon）在下面"几何变化"一段里统一绑定 ——
  // 那里能看到 repaintActive 的定义。

  // === Window becoming visible again → force a compositor repaint ===
  //
  // The switches above keep renderers *running* while occluded, but they do
  // not guarantee the *compositor* produces a fresh frame when the window comes
  // back: macOS/Chromium can keep showing the last composited surface. The
  // switches also only apply from process start, so they cannot fix a window
  // that was hidden/occluded by other means.
  //
  // Why this matters here specifically: the product invariant is "never steal
  // focus", so this window routinely sits behind the user's editor for minutes
  // while the agent works. When the user finally looks at it, they may be
  // looking at a stale frame. Repainting on show/restore/focus means the view
  // catches up the moment it becomes visible — no clicking tabs required.
  // 档位由 pageManager 的同一个判据给：默认 soft（只 invalidate，不改几何），
  // AI_BROWSER_HOT_REPAINT=hard 时才用 1px 微调。把它无条件写成 hard 试过，
  // 结果是"窗口每回到前台就大一下小一下" —— 判据与代价见 PageManager._hotRepaintHard。
  const repaintActive = () => { try { pageManager.repaint(pageManager.activeTab, pageManager.hotRepaintOpts()); } catch (e) {} };
  // 拖动窗口边缘时会连发几十个 resize；逐个重绘会抖成幻灯片。150ms 去抖：松手就补一帧。
  let repaintTimer = null;
  const repaintActiveSoon = (ms = 150) => {
    if (repaintTimer) clearTimeout(repaintTimer);
    repaintTimer = setTimeout(repaintActive, ms);
  };
  mainWindow.on('show', repaintActive);
  mainWindow.on('restore', repaintActive);
  mainWindow.on('focus', repaintActive);
  // 窗口焦点态同步给标签栏：失焦时 chrome 收敛，当前选中窗口更直观。
  const pushWindowFocus = (focused) => {
    if (isAlive(tabBarView) && frameAlive(tabBarView)) {
      try { tabBarView.webContents.send('window:focus', focused); } catch (_) { /* 标签栏正在重建 */ }
    }
  };
  mainWindow.on('focus', () => pushWindowFocus(true));
  mainWindow.on('blur', () => pushWindowFocus(false));
  // 窗口失去焦点（人切去别的 app）：浮层是"临时看一眼"的东西，留着只会挡住
  // 回来时的页面。它不影响 agent —— agent 从不让这个浮层打开。
  mainWindow.on('blur', () => {
    try { if (groupPanel) groupPanel.hide(); } catch (_) {}
    // 悬浮侧栏是临时浮层：失焦即收起；固定侧栏不因失焦关闭（只由按钮/× 关）
    if (sidebarPeek) { try { setSidebarState({ peek: false }); } catch (_) {} }
    scheduleGroupReclaim();
  });

  // === 几何变化 → 必须让 surface 重新栅格化 ===
  //
  // 只重排（setBounds）不够：如果 surface 还是旧尺寸，合成器会把那张大图缩进新的
  // bounds —— 用户看到"页面缩成左上角一小块、其余全白"，而 DOM、evaluate、截图
  // 全都正常（2026-10-25 用户截图就是这个形态）。所以要连 invalidate 一起做。
  //
  // 触发点选这几个：窗口缩放、进出全屏（macOS 全屏会换 display）、显示器参数变化
  // （分辨率/缩放/插拔外接屏）、系统从睡眠唤醒 —— 这四类都会让"窗口几何"和
  // "合成器手里的 surface 尺寸"脱节，是最常见的来源。
  // 几何变化后不能只重画：还要确认"渲染视口真的跟上了新尺寸"（见 afterGeometryChange
  // 的注释 —— 视图 800 而页面还按 1280 排版，就是用户看到的"大一下小一下"）。
  const afterGeometry = () => { try { pageManager.afterGeometryChange(); } catch (e) {} };
  let geomTimer = null;
  const afterGeometrySoon = (ms = 150) => {
    if (geomTimer) clearTimeout(geomTimer);
    geomTimer = setTimeout(afterGeometry, ms);
  };
  mainWindow.on('resize', () => afterGeometrySoon(150));
  // 窗口原生全屏（macOS 绿钮 / 菜单全屏 / 系统手势）：macOS 常驻固定两行头部（隐藏系统三色键），
  // 非 macOS 仍用浮层（头部自动隐藏，鼠标到顶部滑下）。
  mainWindow.on('enter-full-screen', () => { enterWindowFullscreen(); afterGeometrySoon(120); });
  mainWindow.on('leave-full-screen', () => { leaveWindowFullscreen(); afterGeometrySoon(120); });
  const onDisplayChange = () => { try { layoutWithBanner(); } catch (e) {} afterGeometrySoon(80); };
  try {
    screen.on('display-metrics-changed', onDisplayChange);
    screen.on('display-added', onDisplayChange);
    screen.on('display-removed', onDisplayChange);
  } catch (e) { /* 无 screen 模块（极老版本） */ }
  try {
    powerMonitor.on('resume', () => { onDisplayChange(); afterGeometrySoon(400); });
  } catch (e) { /* 无 powerMonitor */ }
  mainWindow.on('app-command-added', (_e, cmd) => {
    // macOS window-management commands (zoom / minimize / fullscreen).
    if (cmd === 'togglefullscreen' || cmd === 'zoom' || cmd === 'minimize') repaintActive();
  });
  mainWindow.on('browser-window-focus', repaintActive);

  // === Renderer crash handling — log only, don't kill the app ===
  // The main BrowserWindow has no real content (it hosts WebContentsViews), so a
  // renderer-gone event here is usually a transient GPU/sandbox hiccup.
  // Quitting on it makes the whole app flash-exit on startup. Just log.
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('[index] mainWindow render-process-gone:', details.reason);
  });
  app.on('web-contents-created', (_event, webContents) => {
    webContents.on('render-process-gone', (_e, details) => {
      console.error('[index] tab render-process-gone:', details.reason);
    });
  });

  // Ensure the app actually exits when the main window is closed.
  mainWindow.on('close', cleanupAndQuit);

  // Refresh tab bar periodically
  tabRefreshInterval = setInterval(refreshTabBar, 2000);

  // === 地址栏状态跟随 ===
  // 导航可能来自三方：人在地址栏输入、agent 调 ui.navigate、页面自己跳转。
  // 地址栏必须反映**真实**状态，所以这里订阅激活 tab 的 webContents 事件主动推，
  // 而不是靠定时轮询（轮询有最多 2s 的滞后，人会以为按钮坏了）。
  // 挂载规则收敛到 shared/nav_follow.cjs：同一个 webContents **幂等**
  // （WeakSet 记账），修掉"切回旧 tab 又挂一遍"的累加；webContents 被销毁时
  // 顺手清掉我们持有的引用。这段原来写在闭包里，判据只能 grep 源码 ——
  // 实测 A→B→A×5 后监听数是 3，而回归全绿（见 tests/test_nav_follow.js）。
  const navFollower = createNavFollower({ push: pushNavState });
  const wireNavState = () => navFollower.wire(activeWebContents());
  // 包一层只为了挂「地址栏跟随」这块副作用，返回值必须原样透传 ——
  // ws_server 的 ui.set_active_tab 靠它回 { ok }（2026-10-19 测到过包装吞掉
  // 返回值导致 agent 收到空回执的事故，见 shared/tab_hooks.js 注释）。
  wrapSetActive(pageManager, () => {
    wireNavState();
    pushNavState();
  });
  wireNavState();
  // 兜底轮询：只覆盖上面事件没抓到的情况（低频，成本可忽略）
  navStateInterval = setInterval(pushNavState, 1500);

  // === #5: NetworkService self-heal watchdog ===
  // The Electron NetworkService can wedge as a whole (port stays listening but
  // every ui.navigate fails ERR_FAILED while curl works fine). A clean relaunch
  // restores it. Probe via the MAIN process net.request (shares the same
  // NetworkService as all renderers) every ~30s; after ≥5 consecutive failures,
  // broadcast the event then relaunch — the MCP WS client auto-reconnects.
  // Relaunch is skipped while a human appears to be actively using the window.
  StartNetworkWatchdog();

  // 统一轮询：左缘唤侧栏（所有模式窗口态/全屏态都可用）+ 全屏浮层头部热区
  startUiPoll();
  showInitialWindow();
}

/**
 * 首次显示窗口。
 *
 * 窗口必须在屏幕上真实可见 —— 这是产品承诺（人可以随时手动介入，例如扫码登录）。
 * 但"可见"不等于"抢焦点"：如果是 agent 通过 MCP 拉起的（mcp_server 会传
 * AI_BROWSER_LAUNCHED_BY_AGENT=1），用 showInactive() 让窗口出现但**不**夺走键盘
 * 焦点，人可以继续在原来的窗口里做事；人手动 `npm start` 时窗口照常显示在前台。
 *
 * AI_BROWSER_FOCUS=always / never 可整体覆盖（见 page_manager._focusWindow）。
 *
 * 另外：**等首屏 DOM 就绪再 show**。2026-10-14 实测偶发（12 次启动里 1 次）
 * 窗口已显示但 document.body 还是 null、页面整个是白的 —— 用户报的"打开
 * ai-browser 白屏"其中一类就是这个：不是连接错（网络是通的，DNS 也解析了），
 * 是窗口在渲染器还没画出第一帧时就显示了。等到 dom-ready（或最多 3s 兜底）
 * 再显示，窗口一出现就是有内容的。
 */
function showInitialWindow() {
  if (!mainWindow) return;
  const policy = String(process.env.AI_BROWSER_FOCUS || 'auto').toLowerCase();
  const byAgent = process.env.AI_BROWSER_LAUNCHED_BY_AGENT === '1';
  // 后台模式：进程起来但**不出窗口**。这是"跟无头浏览器一样无感知运行"的入口 ——
  // agent 无人值守跑任务时，不该在用户桌面上开一个窗口。
  // 与"人可随时介入"不矛盾：Dock 图标一点（app 'activate'）就显示出来，
  // 也可以 ui.window{visible:true} 显式打开。
  if (/^(1|true|yes|on)$/i.test(String(process.env.AI_BROWSER_START_HIDDEN || ''))) {
    console.log('[window] AI_BROWSER_START_HIDDEN=1 — 后台运行，窗口不显示（Dock 点击可打开）');
    pageManager.windowShownAt = null;
    return;
  }
  // 默认（非后台模式）：窗口**一定**要显示出来 —— 人可随时手动介入（登录、扫码、
  // 过验证码、纠正 agent 的操作）。策略只决定**显示时抢不抢焦点**：只有人手动启动、
  // 或显式 always，才显示并激活；agent 拉起走 showInactive —— 窗口出现，但键盘焦点
  // 留在用户那边。
  const shouldActivate = policy === 'always' || (policy !== 'never' && !byAgent);

  const doShow = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      if (shouldActivate) {
        // macOS 上 BrowserWindow.show() 只保证窗口可见，不保证把整个 app 从
        // 另一个前台应用手中激活。Electron 明确提供 app.focus({steal:true})
        // 表达这个意图；仅用于人工启动或显式 AI_BROWSER_FOCUS=always，
        // agent 默认 auto 仍走 showInactive，不能打断用户。
        if (process.platform === 'darwin') app.focus({ steal: true });
        mainWindow.show();
        mainWindow.focus();
      } else {
        mainWindow.showInactive();
      }
    } catch (e) {
      try { mainWindow.show(); } catch (e2) { /* 窗口已销毁 */ }
    }
    // Windows：show() 之后原生标题栏/边框才真正应用，content 高度会比"隐藏时"少
    // 几十像素（实测 800 外框：隐藏时 content≈761，显示后 735）。但外框尺寸没变 →
    // **不触发 resize** → 页面视图仍按显示前的 content 高度布局，底部溢出约 26px
    // （页面最后一截被窗口底边裁掉）。这里在显示后补一次重排，并再延迟兜底两次，
    // 确保边框真正应用后视图收敛到"视图几何 == 内容区"（layout 套件 G1 断言）。
    const relayoutAfterShow = () => { try { layoutWithBanner(); } catch (_) { /* 窗口已销毁 */ } };
    relayoutAfterShow();
    setTimeout(relayoutAfterShow, 150);
    setTimeout(relayoutAfterShow, 450);
  };

  // 等首屏内容就绪。上限 3s：网络再慢也不该让窗口迟迟不出现（人看不到窗口
  // 比看到白屏更糟），超时就先显示，剩下的交给 did-fail-load 错误页兜底。
  const firstView = pageManager && pageManager.tabs.get(pageManager.activeTab);
  const wc = firstView && firstView.webContents;
  if (!wc || wc.isDestroyed()) { doShow(); return; }
  let shown = false;
  // reason: 为什么在这个时刻显示。必须如实记录 —— 之前 waited_for_dom 恒为
  // true（3s 兜底显示时也报 true），于是"到底等到了 dom-ready 没有"看不出来，
  // 白屏缺陷和"我们主动选择先显示"被混成同一种结果。
  const showOnce = (reason) => {
    if (shown) return;
    shown = true;
    // 同步先落一条记录：哪怕 renderer 还没就绪（executeJavaScript 会 reject），
    // "窗口在这一刻显示了、而页面是空的"这个事实本身也必须留下 —— 那正是要抓的
    // 白屏形态。若等 Promise 成功才记，renderer 起不来时记录永远是 null，
    // 观测口在最需要它的时候失灵。
    // 那一刻 webContents 上到底是哪一页 —— 这决定了 show_reason 能不能说实话。
    //
    // 2026-10-24 起新标签页先加载 loading.html 占位页（把白屏换成"正在打开 <url>"），
    // 而占位页**自己也会发 dom-ready**。于是"等到 dom-ready 才显示"这条承诺被它
    // 架空了：记录里写着 dom-ready + waited_for_dom:true，而此刻页面是我们的占位页，
    // 目标文档一个字节都没到（实测：外网不通时 body 恒为 578 字符）。
    // 口径交给 shared/window_show.js 折算，那里有完整的来由与反例。
    let curUrl = '';
    try { curUrl = (wc && !wc.isDestroyed() && wc.getURL) ? String(wc.getURL() || '') : ''; } catch (_e) { curUrl = ''; }
    const cls = classifyShowReason(reason, curUrl);
    const rec = {
      tab: pageManager.activeTab,
      body_len: null,
      ready_state: null,
      // 'dom-ready' | 'renderer-ready' | 'fail-load' | 'timeout' | 'placeholder'
      show_reason: cls.show_reason,
      // 真话：只有**目标文档**就绪才算等到了。占位页就绪不算（那是我们自己的页面）。
      waited_for_dom: cls.waited_for_dom,
      // 当时挂在 webContents 上的地址（占位页 URL 里带着目标地址，最有用的一半）。
      show_url: describeShowUrl(curUrl),
      renderer_ready: false,
    };
    pageManager.windowShownAt = rec;
    // 再把"窗口在这一刻显示、且此刻页面是什么状态"广播出去。
    // 为什么值得多这一个事件：白屏类缺陷的根因是"窗口显示了但渲染器还没画出
    // 第一帧"，而这只能从窗口侧观测 —— WS 端口就绪不等于窗口已显示（端口在
    // createWindow 里就开了，比 showInitialWindow 早），所以从 agent 侧 polling
    // 永远测不到这个时序。有了这个事件，e2e 才能断言"显示的瞬间页面已有内容"。
    // 读数走 pageManager.evaluate（CDP Runtime.evaluate），不用
    // webContents.executeJavaScript：高层 API 在 renderer 尚未完全就绪时会 reject
    // （实测禁硬件加速 + 首次创建 GL context 失败时，dom-ready 已到但
    // executeJavaScript 仍失败，而页面随后照常加载、CDP 读数正常）。
    // 观测口必须能在最需要它的时候读数，否则等于没有。
    const readReady = () => pageManager.evaluate(
      '(function(){var b=document.body;return JSON.stringify({body:b?b.innerHTML.length:-1,ready:document.readyState});})()',
      pageManager.activeTab
    );
    Promise.resolve()
      .then(() => readReady())
      .then((v) => {
        rec.renderer_ready = true;
        try {
          const p = JSON.parse(v);
          rec.body_len = p.body;
          rec.ready_state = p.ready;
        } catch (e) { /* 非预期返回，留 null */ }
        try { pageManager._broadcast('window_shown', rec); } catch (e) { /* 无订阅者 */ }
      })
      .catch(() => {
        // 真的读不到（renderer 始终没起来）—— 这本身就是要抓的白屏形态，
        // 记录里 renderer_ready 保持 false，让 e2e 看得见。
      });
    doShow();
  };
  wc.once('dom-ready', () => showOnce('dom-ready'));
  wc.once('did-fail-load', () => showOnce('fail-load'));   // 失败也要显示（错误页会接手）
  setTimeout(() => showOnce('timeout'), 3000);
  // dom-ready 可能在上面注册**之前**就已经触发过（缓存命中时 baidu 首屏
  // 一到就 ready，而 showInitialWindow 是 createWindow 的最后一步）——
  // once() 收不到已经过去的事件，那就只能干等 3s 兜底。先主动查一次
  // readyState（走 CDP，见 showOnce 里的说明），已经就绪就立刻显示。
  pageManager.evaluate('(function(){return document.readyState;})()', pageManager.activeTab)
    .then((rs) => { if (rs && rs !== 'loading') showOnce('renderer-ready'); })
    .catch(() => { /* renderer 未就绪，等事件 */ });
}

// Probe one target through the NetworkService from the main process. Reuses
// Electron's own stack, so a wedged service here means wedged for every tab.
// Resolves true on any HTTP response (even 4xx — network is alive), false on
// error/timeout.
function probeTarget(url) {
  return new Promise((resolve) => {
    let req;
    try {
      req = net.request({ url, method: 'HEAD' });
    } catch (e) {
      resolve(false); // malformed url in AI_BROWSER_WATCHDOG_URLS
      return;
    }
    let done = false;
    let timer = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(ok);
    };
    // Electron 的 net.ClientRequest 没有 setTimeout()（调用会抛
    // "req.setTimeout is not a function"），所以超时只能用外部定时器兜。
    // 之前正是这里每次探测都抛异常，导致看门狗从未真正工作过。
    timer = setTimeout(() => {
      try { req.abort(); } catch (e) {}
      finish(false);
    }, WATCHDOG_TIMEOUT);
    req.on('response', () => finish(true));
    req.on('error', () => finish(false));
    req.on('abort', () => finish(false));
    try {
      req.end();
    } catch (e) {
      finish(false);
    }
  });
}

// Probe every configured target concurrently. Any single success means the
// NetworkService is alive — only a full sweep of failures counts as one failure.
// This is what stops a flaky/geo-blocked host from looking like a dead stack.
async function probeNetwork() {
  const results = await Promise.all(WATCHDOG_TARGETS.map((url) => probeTarget(url)));
  return results.some(Boolean);
}

// 重拉账本：`<userData>/.watchdog-restarts.json`，存最近若干次 relaunch 的时间戳。
// 为什么要落盘：relaunch 起来的是**新进程**，内存里的计数每次归零，于是"网断了 →
// 每 2 分钟重启一次"可以无限循环（2026-12-05 实测 121 次/天，每次都清空标签页）。
const restartLedgerPath = path.join(config.userDataDir, '.watchdog-restarts.json');

function readRestartLedger() {
  try {
    const raw = fs.readFileSync(restartLedgerPath, 'utf8');
    const arr = JSON.parse(raw);
    return pruneRestartLog(arr, Date.now(), WATCHDOG_RESTART_WINDOW);
  } catch (_) {
    return [];
  }
}

function appendRestartLedger() {
  try {
    const list = readRestartLedger().concat(Date.now());
    fs.writeFileSync(restartLedgerPath, JSON.stringify(list));
    return list;
  } catch (_) {
    return [];
  }
}

function clearRestartLedger() {
  try { if (fs.existsSync(restartLedgerPath)) fs.unlinkSync(restartLedgerPath); } catch (_) { /* 清不掉不影响判据 */ }
}

function StartNetworkWatchdog() {
  if (!isWatchdogEnabled(process.env.AI_BROWSER_WATCHDOG)) {
    console.error('[index] watchdog disabled via AI_BROWSER_WATCHDOG');
    return;
  }
  if (networkWatchdog) clearInterval(networkWatchdog);
  let failStreak = 0;
  let gaveUp = false;
  const spin = async () => {
    if (isQuitting) return;
    let ok;
    try {
      ok = await probeNetwork();
    } catch (e) {
      // 探测本身抛异常不该变成 unhandled rejection，也不该计入 failStreak
      // （那是"探测坏了"，不是"网络坏了"）。
      console.error('[index] watchdog probe error:', (e && e.message) || e);
      return;
    }
    if (ok) {
      failStreak = 0;
      gaveUp = false;
      clearRestartLedger();   // 网好了：账本清空，下次真卡死还是能救三次
      return;
    }
    failStreak += 1;
    // 明确离线（OS 说没网）时**不要重拉**：外网不通，重启进程只会把标签页
    // 清空一遍又一遍。等探测自己恢复即可。
    let online = null;
    try { online = typeof net.isOnline === 'function' ? net.isOnline() : null; } catch (_) { online = null; }
    const action = decideWatchdogAction({
      online,
      failStreak,
      failLimit: WATCHDOG_FAIL_LIMIT,
      restartsInWindow: readRestartLedger().length,
      restartLimit: WATCHDOG_RESTART_LIMIT,
    });
    if (action === 'wait') {
      if (online === false && failStreak === WATCHDOG_FAIL_LIMIT) {
        recordError('watchdog_offline', { fail_streak: failStreak });
        console.error('[index] 网络处于离线状态 —— 看门狗等待恢复，不重启');
      }
      return;
    }
    if (action === 'give_up') {
      if (!gaveUp) {
        gaveUp = true;
        recordError('watchdog_give_up', {
          restarts: readRestartLedger().length, fail_streak: failStreak,
        });
        console.error('[index] 一小时内已重拉 ' + readRestartLedger().length +
          ' 次仍探测失败 —— 不再重启，等网络/人工处理');
        if (pageManager) {
          try { pageManager._broadcast('network_wedged', { reason: 'network service unreachable', gave_up: true }); } catch (e) {}
        }
      }
      return;
    }
    // relaunch：记账 + 写一条 shutdown（否则下次启动会记成 previous_run_no_shutdown，
    // 把"上次是崩溃"这条最关键的诊断线索污染掉）+ 广播。
    appendRestartLedger();
    recordError('watchdog_relaunch', { fail_streak: failStreak, restarts_in_window: readRestartLedger().length });
    console.error('[index] NetworkService wedged — relaunching BFace');
    failStreak = 0; // prevent double-relaunch in flight
    if (pageManager) { try { pageManager._broadcast('network_wedged', { reason: 'network service unreachable' }); } catch (e) {} }
    try { markShutdown('watchdog_relaunch'); } catch (_) { /* 写不下去也要重启 */ }
    app.relaunch();
    app.exit(0);
  };
  spin();
  networkWatchdog = setInterval(spin, WATCHDOG_INTERVAL);
}

function refreshTabBar() {
  // frameAlive 而不是 isAlive：渲染进程崩过之后 webContents 还在、mainFrame 已
  // detached，这时 executeJavaScript 必然失败（"Render frame was disposed"）。
  // 判死的活儿交给 ensureTabBarAlive 去重建，别在这儿每 2s 撞一次。
  if (!isAlive(tabBarView) || !frameAlive(tabBarView)) {
    ensureTabBarAlive(false);
    return;
  }
  const flight = flightBegin('timer:refreshTabBar');
  try {
    tabBarView.webContents.executeJavaScript('renderTabs && renderTabs()').catch(() => {});
  } catch (_) {
    /* 视图在这几毫秒内又失效：交给下一轮 ensureTabBarAlive */
  } finally {
    flightEnd(flight);
  }
  // 侧栏可见时保持在页面之上，并同步真实标签列表。
  if (sidebarVisible() && isAlive(sidebarView)) {
    try {
      raise(mainWindow, sidebarView);
      sidebarView.webContents.send('sidebar:refresh');
    } catch (_) { /* 侧栏正在销毁 */ }
  }
  // 浮层跟着同一条链对齐：组被回收要收起，新开一页要补进列表，被页面视图
  // 盖住了要重新置顶。它自己不会知道这些。
  try { if (groupPanel) groupPanel.refresh(); } catch (_) { /* 面板正在销毁 */ }
}

/**
 * 把浮层的真实状态推给标签栏（哪个组的 pill 该亮）。
 * 面板关掉时也要推 —— 否则会出现"面板没了、pill 还亮着"。
 */
/** 推给渲染层的面板状态瘦身：悬停预览（open/mode/tab）与常驻页面（page）可同时存在。 */
function panelStateSnapshot() {
  const s = groupPanel ? groupPanel.state() : { open: null, mode: 'list', tab: null, page: null };
  const mode = s.mode === 'tab' ? 'tab' : 'list';
  return {
    open: mode === 'list' ? (s.open || null) : null,
    mode,
    tab: s.tab === undefined ? null : s.tab,
    page: s.page || null,
  };
}

function pushPanelState() {
  const slim = panelStateSnapshot();
  if (isAlive(tabBarView) && frameAlive(tabBarView)) {
    try {
      tabBarView.webContents.executeJavaScript(
        'window.__panelState && window.__panelState(' + JSON.stringify(slim) + ')'
      ).catch(() => {});
    } catch (_) { /* 视图正在销毁 */ }
  }
  // 侧栏同样要知道哪个组正开着预览栏（高亮）以及是否该压住单页悬浮预览。
  if (isAlive(sidebarView) && frameAlive(sidebarView)) {
    try { sidebarView.webContents.send('sidebar:panel-state', slim); } catch (_) {}
  }
}

// === 地址栏 / 前进 / 后退 / 刷新 / 停止 ===
//
// 为什么必须有：窗口是真实可见的普通窗口，产品承诺人可以随时手动介入
// （登录、扫码、过滑块、纠正 agent 的操作）。但原先窗口里只有 tab 条，
// 没有地址栏也没有任何导航按钮 —— 人要介入时连"打开某个页面"都做不到，
// 只能干等 agent。用户原话："现在有时候需要我操作一下，比如登录验证码等，
// 页面都打不开，非常难受。"
//
// 这里的每一行都只操作 activeTab 的 webContents，不碰页面内容，也不引入
// 任何人机协作状态机 —— 就是普通浏览器的地址栏。

/** 当前激活 tab 的 webContents，没有则 null。 */
function activeWebContents() {
  if (!pageManager) return null;
  const view = pageManager.tabs.get(pageManager.activeTab);
  if (!isAlive(view)) return null;
  return view.webContents;
}

/** Toggle DevTools for the page the person is currently viewing. */
function toggleActiveDevTools(mode = 'right') {
  const wc = activeWebContents();
  try {
    return toggleWebContentsDevTools(wc, mode);
  } catch (error) {
    try {
      recordError('devtools_toggle_failed', {
        mode,
        error: String((error && error.message) || error).slice(0, 240),
      });
    } catch { /* diagnostics must never block browser controls */ }
    return false;
  }
}

function setActiveDevToolsMode(mode) {
  const wc = activeWebContents();
  try {
    return setWebContentsDevToolsMode(wc, mode);
  } catch (error) {
    try {
      recordError('devtools_layout_failed', {
        mode,
        error: String((error && error.message) || error).slice(0, 240),
      });
    } catch { /* diagnostics must never block browser controls */ }
    return false;
  }
}

/**
 * 窗口标题 = "当前页标题 — AI Browser"，没有页标题时只显示产品名。
 *
 * 为什么要有：多窗口/多桌面环境下，标题栏是用户唯一能识别"这个窗口在哪个页面"
 * 的地方；原先它是 npm 包名，既不是产品名也不带任何页面信息。
 * 只做「变了才设」——pushNavState 由事件 + 1.5s 轮询双重驱动，无条件 setTitle
 * 会让系统在每次轮询时都收到一次标题变更通知。
 */
let lastWindowTitle = '';
function updateWindowTitle() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const wc = activeWebContents();
  let pageTitle = '';
  try {
    // 空白新标签页不把 "about:blank" 显示到窗口标题上
    const blank = wc && wc.getURL() === 'about:blank';
    pageTitle = wc && !blank ? String(wc.getTitle() || '').trim() : '';
  } catch (_) { pageTitle = ''; }
  const next = pageTitle && pageTitle !== APP_DISPLAY_NAME
    ? `${pageTitle} — ${APP_DISPLAY_NAME}`
    : APP_DISPLAY_NAME;
  if (next === lastWindowTitle) return;
  lastWindowTitle = next;
  try { mainWindow.setTitle(next); } catch (_) { /* 窗口在关闭竞态里 */ }
}

/**
 * 地址栏 + 工具条需要的一切状态。
 *
 * 单一实现：`nav:state`（初始化时自取）与 `pushNavState`（事件 + 1.5s 轮询）
 * 必须是同一份 —— 两处各写一遍的结果是"某些字段只在某条路上有"，表现为
 * 按钮有时出现有时不出现，而且极难复现。
 */
function buildNavState() {
  const wc = activeWebContents();
  if (!wc) {
    return { tab: null, url: '', canBack: false, canForward: false, loading: false, status: '', media_doc: null, download: null, pending_url: null, bookmarked: false, active_downloads: pageManager ? pageManager.downloadMonitor.activeCount() : 0 };
  }
  const tab = pageManager.activeTab;
  // 加载窗口期显示**请求中的地址**，避免地址栏闪回上一页（判据在
  // PageManager.pendingNavUrl：只在 state='loading' 期间返回，导航一落地就没了）。
  const pendingUrl = pageManager.pendingNavUrl(tab);
  const committedUrl = wc.getURL();
  const url = pendingUrl || committedUrl;
  let media = null;
  try { media = pageManager.mediaDocOf(tab); } catch (_) { media = null; }
  return {
    tab,
    url,
    pending_url: pendingUrl,
    canBack: wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack(),
    canForward: wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward(),
    loading: wc.isLoading(),
    status: wc.isLoading() ? '加载中…' : '',
    // 当前页是一份"本来会被下载、被救回来显示"的文档（图片/视频/音频/PDF）
    // → 工具条显示「下载」按钮。
    media_doc: media ? { url: media.url, mime: media.mime, kind: media.kind } : null,
    // 页面里发起的下载（导出 CSV、点附件…）完成后的回执。下载结果页本身就在
    // 展示文件，再弹一条是重复信息，所以那里不显示。
    download: recentDownloadOf(tab, url),
    bookmarked: !!(bookmarkStore && url && bookmarkStore.has(url)),
    active_downloads: pageManager.downloadMonitor.activeCount(),
  };
}

/** 8 秒内的"刚下载完"回执；超时就不再提示（不留一个永远挂着的角标）。 */
const RECENT_DOWNLOAD_MS = 8000;
function recentDownloadOf(tab, currentUrl) {
  if (mediaDoc.isChromePageUrl(currentUrl)) return null;
  try {
    const list = pageManager.downloadMonitor.list(tab).downloads || [];
    const last = list[list.length - 1];
    if (!last || last.state !== 'completed' || !last.finished_at) return null;
    const at = Date.parse(last.finished_at);
    if (!isFinite(at) || Date.now() - at > RECENT_DOWNLOAD_MS) return null;
    return { name: last.filename, path: last.path, size: last.total_bytes };
  } catch (_) {
    return null;
  }
}

/**
 * 图片缩略图（只在"这张图已经下载完"时生成）。
 *
 * 走 nativeImage 而不是让页面写 `<img src="file://…">`：file:// 页面对 file://
 * 子资源的访问在 Chromium 里并不保证，做成 data URL 则哪里都能显示。
 * 按路径缓存 —— 结果页每 500ms 轮询一次，不缓存就会反复解码同一张图。
 */
const thumbCache = new Map();
function thumbDataUrl(p) {
  if (!p) return null;
  if (thumbCache.has(p)) return thumbCache.get(p);
  let url = null;
  try {
    const img = nativeImage.createFromPath(p);
    if (img && !img.isEmpty()) {
      const size = img.getSize();
      const small = size.width > 480 ? img.resize({ width: 480, quality: 'good' }) : img;
      const jpg = small.toJPEG(72);
      if (jpg && jpg.length) url = 'data:image/jpeg;base64,' + jpg.toString('base64');
    }
  } catch (_) { url = null; }
  if (thumbCache.size > 16) thumbCache.clear();
  thumbCache.set(p, url);
  return url;
}

/** 把地址栏需要的一切状态推给 tab bar renderer。 */
function pushNavState() {
  // 标题先更新：它不依赖 tabBarView 是否存活（横幅/崩溃场景下 tabBarView
  // 可能已被销毁，但窗口标题仍应反映真实页面）。
  updateWindowTitle();
  pushBookmarksState(false);
  // 页面切导航时页面视图会被重新置顶；侧栏/全屏恢复圆钮开着时要保持压在最上面。
  if (sidebarVisible() && !tabBarMenuHeight && isAlive(sidebarView) && mainWindow && !mainWindow.isDestroyed()) {
    try { raise(mainWindow, sidebarView); } catch (_) {}
  }
  if (nativeChromeHidden() && isAlive(fsHandleView) && mainWindow && !mainWindow.isDestroyed()) {
    try { raise(mainWindow, fsHandleView); } catch (_) {}
  }
  // ⚠️ 这里曾经裸写 `tabBarView.webContents.isDestroyed()`：tabBarView 悬空时
  // （webContents 变 undefined）就抛异常，而本函数被 setInterval 每 1.5s 无条件
  // 调用 —— 于是每 1.5s 崩一次，累计 22 次 uncaught_exception（2026-10-30 白屏事故）。
  // 现在改为：先体检，死了就自愈重建，绝不裸访问。这次推送可以跳过（1.5s 后再来），
  // 重建完成后下一次自然会推到新视图上。
  const view = ensureTabBarAlive(false);
  if (!view) return;
  // 刚重建的视图 renderer 还在加载 tab_bar.html，此刻 executeJavaScript 会失败
  // （"Object has been destroyed" 或空上下文）—— 会被 .catch 接住不致命，但会往
  // stderr 刷一条没意义的错误。它加载完成后会自己 invoke('nav:state') 拉一次，
  // 所以加载中直接跳过本次推送即可，1.5s 后下一轮再推。
  try { if (view.webContents.isLoading()) return; } catch (_) { return; }
  // 同 refreshTabBar：帧已经 detach 时不要再往里发脚本。
  if (!frameAlive(view)) return;
  const state = buildNavState();
  const flight = flightBegin('timer:pushNavState');
  try {
    view.webContents.executeJavaScript(
      'window.__onNavState && window.__onNavState(' + JSON.stringify(state) + ')'
    ).catch(() => {});
  } catch (_) { /* 视图在这几毫秒内又失效：交给下一轮自愈 */ }
  finally { flightEnd(flight); }
}

app.whenReady().then(() => {
  // 界面主题必须在创建任何视图前生效，否则首帧会按系统主题闪一下
  themeStore = createThemeStore(path.join(config.userDataDir, 'theme.json'));
  try { nativeTheme.themeSource = themeStore.getTheme() || 'system'; } catch (_) { /* 个别平台不支持 */ }
  try { nativeTheme.on('updated', () => pushThemeState()); } catch (_) { /* 仅用于同步按钮标题 */ }
  applyAppIcon();
  // macOS 的"关于"面板默认可能显示 Electron 自己的版本；显式以 shared/version.js
  // 为准，并把运行时三件套一起展示，排查问题时一眼可见。
  try {
    app.setAboutPanelOptions({
      applicationName: `${APP_DISPLAY_NAME}（双面）`,
      applicationVersion: VERSION,
      version: VERSION,
      copyright: 'MIT License',
      credits: `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
    });
  } catch (_) { /* 仅影响"关于"面板，不影响启动 */ }
  createWindow();
  // 图标这条链的"实际状态"挂到 pageManager 上，由 ui.server_info 报出去 ——
  // "图标大小不对"否则只能靠肉眼比；有了 content_ratio 就能判定（期望 ≈0.805）。
  if (pageManager) pageManager.appIcon = appIconState;

  // === 自检钩子：AI_BROWSER_SELFTEST=crash ===
  // 主动制造一次主进程未捕获异常，用来验证"崩溃时的日志与横幅"这条链路真的通。
  // 没有它，这条链路只能等真事故发生才能验证 —— 而真事故发生的时候，恰恰是
  // 最不适合（也最没心情）做实验的时候。2026-10-17 就是因为这个空缺，用户看到
  // 一个"js 崩溃"框、事后却无从查证。
  //   AI_BROWSER_SELFTEST=crash node scripts/start.cjs
  //   AI_BROWSER_SELFTEST=crash-close node scripts/start.cjs   # 5 秒后自动收起
  // 默认走窗口内红色横幅（非阻塞）；要在崩溃处停下来用原生模态框，加
  // AI_BROWSER_ERROR_DIALOG=1（它阻塞主进程，只用于人工盯着看）。
  //
  // `crash-close` 存在的原因：收起横幅那条路（销毁视图 + 把让出去的 34px 还回去）
  // 没法从外面点 —— 它是个独立视图，没有 WS 入口，而 macOS 上模拟点击
  // 需要辅助功能权限（实测被拒，-10004）。不测就等于把"横幅关不掉 / 关了以后
  // 底部一直空一条"这类问题留给用户。
  const _selftest = String(process.env.AI_BROWSER_SELFTEST || '');
  if (_selftest === 'crash' || _selftest === 'crash-close') {
    setTimeout(() => { throw new Error('selftest: injected uncaught exception'); }, 2000);
    if (_selftest === 'crash-close') {
      setTimeout(() => {
        hideErrorBanner();
        console.log('[selftest] error banner hidden — bottom inset restored');
      }, 5000);
    }
  }
  // 诊断开关（默认关闭）：主动把 tabBarView 的 webContents 置为悬空，用来复现
  // "标签栏渲染进程丢失后，pushNavState 每 1.5s 抛 Cannot read ... isDestroyed" 这一类崩溃。
  // 修复后这个开关必须能证明：不再抛异常、标签栏自动重建、横幅不会挂死。
  if (_selftest === 'chrome-gone') {
    setTimeout(() => {
      try {
        if (tabBarView && tabBarView.webContents) {
          tabBarView.webContents.close();
          console.log('[selftest:chrome-gone] tabBarView.webContents closed (simulated renderer loss)');
        }
      } catch (e) { console.log('[selftest:chrome-gone] close threw:', e.message); }
    }, 2000);
    // 5.5s 后自报体检结果：修复后应当是 ok（已被 ensureTabBarAlive 重建），
    // 而不是崩溃/悬空。这条输出是 e2e/lifecycle_ws.cjs 的判据之一。
    setTimeout(() => {
      try {
        console.log('[selftest:chrome-gone] tabBar liveness after heal = ' + liveness(tabBarView)
          + ' | rebuildCount=' + tabBarRebuildCount);
      } catch (e) { console.log('[selftest:chrome-gone] verify threw:', e.message); }
    }, 5500);
  }
  // 下载与权限的 session 级钩子。必须装在 will-download 上，否则 Electron 默认
  // **取消**下载：agent 点"导出"只看到 success，然后什么都没有，连错误都没有
  // （2026-10-12 审计发现 src/ 里原先没有任何下载处理）。
  // 权限同理：不装 setPermissionRequestHandler 时每个请求被静默拒绝，站点要
  // pointerLock / clipboard 写入才能继续时，agent 完全看不出是被权限挡住。
  //
  // ⚠️ 必须是 tab 视图实际所在的那个 session。它们用的是
  // `partition: config.viewPartition`，不是 defaultSession —— 第一版传了
  // defaultSession，钩子装到了另一个 session 上，表现是"页面确实发出了下载请求
  // （服务端收到了 GET），但 will-download 从不触发、文件不落盘"。
  try {
    pageManager.installSessionHooks(session.fromPartition(config.viewPartition));
  } catch (e) {
    console.error('[index] failed to install session hooks:', e && e.message);
  }
});

// Chromium 默认在退出时**清除会话 cookie**（无过期时间的那些）。扫码/账密
// 登录产生的 JWT、SESSION 基本都是会话 cookie —— 于是 ai-browser 每次
// ui.quit / 关窗重启都掉登录态，agent 侧表现为"重启后站点又让我登录"。
// 退出前把它们逐个 set 成带远期过期时间的持久 cookie（值不变，只获得
// 落盘资格；服务端本来就认的是 value，本地过期时间不影响校验）。
// before-quit / window-all-closed / ui.quit 三条退出路径都经 cleanupAndQuit，
// 在那里先等这一步做完再真正 app.quit()。
/**
 * 退出前把"会话 cookie"改成长期持久 cookie（值不变，只获得落盘资格）。
 *
 * ⚠️ 多身份池之后这里有两个新约束：
 *   1. 必须覆盖**每一个**池 —— 只处理 base 的话，其他账号每次重启都掉登录；
 *   2. 不能串行逐个 set：5 个池 × 几百个 cookie 会把退出拖到十几秒，
 *      而 cleanupAndQuit 是等它跑完才真正退出的。改成按池并行 + 总预算，
 *      超时就带着"哪些池可能没存全"的日志退出，而不是静默卡死。
 */
async function persistOneSession(ses, budgetMs) {
  const started = Date.now();
  let n = 0;
  let total = 0;
  let timedOut = false;
  try {
    const all = await ses.cookies.get({});
    const nowSec = Math.floor(Date.now() / 1000);
    const horizon = nowSec + 400 * 24 * 3600; // ~13 个月，长于任何服务端会话
    const isDurable = (c) => !!(c.expirationDate && c.expirationDate > nowSec + 7 * 24 * 3600);
    const todo = all.filter((c) => !isDurable(c));
    total = todo.length;
    for (let i = 0; i < todo.length; i++) {
      if (Date.now() - started > budgetMs) { timedOut = true; break; }
      const c = todo[i];
      const host = (c.domain || '').replace(/^\./, '');
      if (!host) continue;
      const details = {
        url: (c.secure ? 'https://' : 'http://') + host + (c.path || '/'),
        name: c.name,
        value: c.value,
        path: c.path || '/',
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        expirationDate: horizon,
      };
      // 域 cookie（.example.com）要显式带 domain；host-only 的绝不能带，
      // 带了会从"仅本主机"放宽成"子域共享"，是安全隐患。
      if (c.domain && c.domain.startsWith('.')) details.domain = c.domain;
      if (c.sameSite && c.sameSite !== 'unspecified') details.sameSite = c.sameSite;
      try {
        await ses.cookies.set(details);
        n++;
      } catch (e) {
        console.error('[index] persist cookie failed:', c.name, e && e.message);
      }
      // 分批让出：Chromium 的 cookie store 是 grouped commit，一口气发完
      // 提交永远追不上（实测 86 个 set"成功"但磁盘只剩 2 个，2026-10-19）。
      if (i % 10 === 9) await new Promise((r) => setTimeout(r, 100));
    }
    if (n > 0) {
      let flushed = false;
      try {
        if (ses.cookies && typeof ses.cookies.flushStore === 'function') {
          await ses.cookies.flushStore();
          flushed = true;
        }
      } catch (e) {
        console.error('[index] cookie flushStore failed:', e && e.message);
      }
      if (!flushed) await new Promise((r) => setTimeout(r, 2000));
      await new Promise((r) => setTimeout(r, 300));
    }
  } catch (e) {
    console.error('[index] persistSessionCookies failed:', e && e.message);
  }
  return { persisted: n, total, ms: Date.now() - started, timedOut };
}

async function persistSessionCookies(sessions) {
  const list = (Array.isArray(sessions) ? sessions : []).filter(Boolean);
  if (!list.length) return;
  const budget = Math.max(1200, Number(process.env.AI_BROWSER_COOKIE_FLUSH_MS) || 4000);
  const started = Date.now();
  const work = Promise.allSettled(list.map((ses) => persistOneSession(ses, budget)));
  // 硬上限：即使某个池的 cookie 特别多，也不让退出无限期挂着。
  const results = await Promise.race([
    work,
    new Promise((resolve) => setTimeout(() => resolve(null), budget + 1000)),
  ]);
  const ms = Date.now() - started;
  if (results === null) {
    console.error(`[index] cookie persist deadline hit at ${ms}ms across ${list.length} pool(s) — some cookies may not be durable`);
    return;
  }
  let ok = 0;
  let n = 0;
  let partial = 0;
  for (const r of results) {
    if (r.status !== 'fulfilled') { console.error('[index] pool persist failed:', r.reason && r.reason.message); continue; }
    ok += 1;
    n += r.value.persisted;
    if (r.value.timedOut) partial += 1;
  }
  console.log(`[index] persisted ${n} session cookies across ${ok}/${list.length} pool(s) in ${ms}ms`
    + (partial ? ` (${partial} pool(s) hit the per-pool budget)` : ''));
}

function cleanupAndQuit() {
  // cleanupStarted 防的是"多条退出路径同时触发"（ui.quit + window close +
  // before-quit 可能叠着来），它必须在第一次进入时就置位；isQuitting 只被
  // watchdog 等查询用。
  if (cleanupStarted) return;
  cleanupStarted = true;
  isQuitting = true;
  // 先固化会话 cookie，再走原有收尾。异步等完成（通常几百毫秒到几秒）——
  // 直接 app.quit() 会把还没提交的 cookies.set 全部打断，等于没固化。
  // 注意：finally 回来的这次调用不能被 cleanupStarted 挡掉（第一版就是
  // 这么写成死锁的 —— app.quit() 永远执行不到，app 退不掉），所以分流：
  // 固化中的重入走 _finishCleanup，其他重入直接忽略。
  if (!cookiePersistDone) {
    cookiePersistDone = true;
    const cookieSessions = profilePool
      ? profilePool.list().map((row) => row.session)
      : [session.fromPartition(config.viewPartition)];
    persistSessionCookies(cookieSessions)
      .catch(() => {})
      .finally(() => { _finishCleanup(); });
    return;
  }
  _finishCleanup();
}

// 真正的收尾 + app.quit()。与 cleanupAndQuit 分开，避免防重入标志把
// "固化完成后回来继续退出"这条必经之路也挡掉。
function _finishCleanup() {
  // 收尾行：日志里**没有** shutdown 行，就说明上一次是硬退（崩溃 / 被 kill）——
  // 这是事后判断"到底有没有崩过"最直接的依据。
  try { markShutdown('cleanup'); } catch {}
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (tabRefreshInterval) {
    clearInterval(tabRefreshInterval);
    tabRefreshInterval = null;
  }
  if (networkWatchdog) {
    clearInterval(networkWatchdog);
    networkWatchdog = null;
  }
  // Close PageManager first — it rejects pending IPC requests and tears down
  // views cleanly. Otherwise pending requests hang the WS server close.
  if (groupPanel) {
    try { groupPanel.destroy(); } catch { /* 视图可能已随窗口销毁 */ }
    groupPanel = null;
  }
  if (sidebarHideTimer) { clearTimeout(sidebarHideTimer); sidebarHideTimer = null; }
  if (isAlive(sidebarView)) {
    try { sidebarView.webContents.close(); } catch { /* 视图可能已随窗口销毁 */ }
  }
  sidebarView = null;
  stopUiPoll();
  if (isAlive(fsHandleView)) {
    try { fsHandleView.webContents.close(); } catch { /* 视图可能已随窗口销毁 */ }
  }
  fsHandleView = null;
  if (isAlive(noticesView)) {
    try { noticesView.webContents.close(); } catch { /* 视图可能已随窗口销毁 */ }
  }
  noticesView = null;
  noticesReady = false;
  noticesHeight = 0;
  pendingNotices = [];
  if (pageManager) {
    try { pageManager.close(); } catch (e) { console.error('[index] pageManager.close error:', e.message); }
    pageManager = null;
  }
  if (wsServer) {
    wsServer.close();
    wsServer = null;
  }
  app.quit();
}

app.on('window-all-closed', cleanupAndQuit);
// before-quit 里 preventDefault：固化会话 cookie 是异步的（要等 cookies.set
// 分批提交完），不拦住默认退出流程的话窗口/视图先被拆，固化就写一半。
// cleanupStarted 之后的第二次 before-quit（我们自己 app.quit() 触发的）
// 不再拦截，直接放行。
app.on('before-quit', (e) => {
  if (cleanupStarted) return;
  e.preventDefault();
  cleanupAndQuit();
});
