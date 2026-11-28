// preload/bridge.cjs — AI Browser entry (CommonJS, loaded by Electron preload)
// v6.9, split into modules: extractor.cjs / actions.cjs / watcher.cjs
// Responsible only for: IPC wiring + module orchestration.
// Requires local .cjs modules — the tab BrowserView MUST set sandbox:false
// (see page_manager.newTab) since a sandboxed preload can only require
// Electron's whitelist, not arbitrary local files.
const { contextBridge, ipcRenderer } = require("electron");
const { extractTree, extractPageContext } = require("./extractor.cjs");
const { executeAction } = require("./actions.cjs");
const { startTracking } = require("./watcher.cjs");
const identityUtil = require("../shared/browser_identity.cjs");

// Watch event → push to main via IPC
function sendEvent(event, data) {
  ipcRenderer.send("ai:event", { event: event, data: data || {} });
}

// ============================================================
// IPC EXPOSURE
// ============================================================

// **这个桥只对自家的 document 打开。**
//
// exposeInMainWorld 把属性写进页面的 main world —— 之前它挂在每一个标签页上，
// 百度、Google 的 window 上就都多了一个 `__ai_browser__`。任何想识别"这不是
// 正常浏览器"的脚本，扫一遍 window 就能拿到（实测 2026-11-01 百度页面可见）。
// 我们的界面页需要它（下载结果页查进度、window.open 垫片发导航），
// 站点页面不需要，就一律不给。
//
// file: 协议覆盖 loading / error / download 这些我们自己的页面；站点侧只有当
// 这个 host 显式开了 window.open 垫片（AI_BROWSER_POPUP_SHIM）才给，因为垫片
// 本体在主 world，只能经这个桥把消息送出来。
function shouldExposeBridge() {
  var href = '';
  try { href = window.location.href || ''; } catch (e) { return false; }
  if (href.indexOf('file:') === 0) return true;
  var host = '';
  try { host = new URL(href).hostname; } catch (e) { return false; }
  var policy = identityUtil.parseHostSwitch(process.env.AI_BROWSER_POPUP_SHIM);
  if (policy.mode === 'all') return true;
  if (policy.mode === 'hosts') return identityUtil.hostMatches(host, policy.hosts);
  return false;
}

const BRIDGE_SURFACE = {
  // ⚠️ 这里曾经有 `sendTree` / `sendDiff`（直通 `ai:tree` / `ai:diff`）。
  // 它们把"往主进程灌数据"的出口交给了页面主世界：页面脚本循环 id=1..N 就能
  // 撞上在途的 getTree，让 agent 读到一棵伪造的树（把"确认支付"换成"取消"这类）。
  // 生产代码里没有任何调用方 —— 我们自己回树走的是本文件内部的 `ipcRenderer.send`，
  // 页面不需要这个能力。2026-10-31 删除，并由 tests/test_bridge_surface.js 钉住白名单。
  //
  // window.open 垫片的桥（主 world 侧脚本见 main/window_open_shim_source.js）。
  // contextIsolation 下 preload 改不了页面的 window.open（那是 isolated
  // world 的 window），所以垫片本体由 CDP 注入进主 world，只把这一个
  // 出口经 contextBridge 暴露给它。
  // ⚠️ arity 必须固定为 5：contextBridge 两岸参数数量不一致时调用会抛错
  // （实测：垫片少传一个参数 → 抛错被 catch 吞掉 → window.open 静默返回
  // null，站点拿到的还是"弹窗被拦"的老症状）。垫片侧所有调用都传满 5 个。
  // 第 5 个是站点写的窗口特性串（window.open 第三参数）—— 主进程据此判断
  // 这一发是不是浮层（width/height）；丢掉它弹窗会长成整号标签页（2026-11-02）。
  windowOpenBridge: function(op, token, url, name, features) {
    if (op === 'open') ipcRenderer.send('ai:window_open', { token: token, url: url, name: name || '', features: features || '' });
    else if (op === 'nav') ipcRenderer.send('ai:window_open_nav', { token: token, url: url });
    else if (op === 'close') ipcRenderer.send('ai:window_open_close', { token: token });
  },
  // 我们自己的界面页（renderer/download.html）用的最小通道：
  // 查这条下载的进度、打开文件、在 Finder 中显示。
  // 站点页面既拿不到这个桥（shouldExposeBridge），主进程侧也仍然校验 sender
  // 的 URL 是不是自家 renderer 页面 —— 见 index.js 的 isChromeSender，两层各自独立。
  dl: {
    record: function() { return ipcRenderer.invoke('dl:record'); },
    open: function(p) { ipcRenderer.send('dl:open', p); },
    reveal: function(p) { ipcRenderer.send('dl:reveal', p); }
  },
  // 错误页的「返回」。
  //
  // 为什么不能让它自己 history.back()：历史里躺在"失败的那一发"（url 就是
  // 打不开的地址）和错误页本身，回退正好落在前者上 → 重新请求 → 又失败
  // （2026-11-29 实测）。主进程的 back() 会跳过这些垃圾条目。
  //
  // 安全性：这个桥只对 file:// 页面暴露（shouldExposeBridge），站点页面根本
  // 拿不到；主进程侧还会再校验 sender 是不是 error_page.html ——
  // 就算哪天暴露面改了，站点也调不动浏览器的返回。
  navBack: function() { ipcRenderer.send('ai:nav_back'); }
};

if (shouldExposeBridge()) {
  contextBridge.exposeInMainWorld("__ai_browser__", BRIDGE_SURFACE);
}

// Extract tree request — echo back the request id so the main process can
// match this response to the caller (concurrent requests / multi-tab safe).
ipcRenderer.on("ai:extract", function(_event, params) {
  params = params || {};
  var id = params.id;
  try {
    var tree = extractTree();
    var ctx = extractPageContext();
    ipcRenderer.send("ai:tree", { tree: tree, context: ctx, id: id });
  } catch(e) {
    console.error("[bridge] extractTree crash:", e.message, e.stack);
    // 兜底必须**声明自己是兜底**。
    // 旧实现只把异常文本塞进一个节点的 label 就当树返回了：调用方看到一张
    // "只有一个节点、没有可操作元素"的页面，无从判断是"页面本来就空"还是
    // "我们没读成"。2026-10-19 实测在 about:blank 上就踩到了（document.cookie
    // 在 opaque origin 抛 SecurityError），而那一刻 page_coverage 也只能给
    // null —— 又一个"失败"和"没内容"长得一样的例子。
    // 现在 read_ok/read_error 显式写进 context，main 侧会保留它。
    ipcRenderer.send("ai:tree", {
      tree: { id: "root", role: "generic", label: "[error: " + e.message + "]", states: ["visible"], actions: [], bounds: { x: 0, y: 0, width: 0, height: 0 } },
      context: { modals: [], forms: [], session: {}, auth_wall: null, stats: {}, read_ok: false, read_error: String(e && e.message || e) },
      id: id
    });
  }
});

// Context-only request — 登录态 / 登录墙自查用（ui.auth_state）。
// 只回 context，不建整棵树：长任务里每个关键步骤前都要问一次，建树的成本
// （以及它带来的 token 成本）在这里纯属浪费。
ipcRenderer.on("ai:context", function(_event, params) {
  params = params || {};
  var id = params.id;
  try {
    var ctx = extractPageContext();
    ipcRenderer.send("ai:tree", { tree: null, context: ctx, id: id });
  } catch(e) {
    ipcRenderer.send("ai:tree", {
      tree: null,
      context: { modals: [], forms: [], session: {}, auth_wall: null, stats: {}, read_ok: false, read_error: String(e && e.message || e) },
      id: id
    });
  }
});

// Action request
ipcRenderer.on("ai:action", function(_event, data) {
  data = data || {};
  var result = executeAction(data.target, data.action, data.params);
  result.id = data.id;
  ipcRenderer.send("ai:action_result", result);
});

// ⚠️ 这里原来有一个 `ipcRenderer.on("ai:evaluate")`，里面直接 `eval(data.js)`。
//
// 它是本仓库最危险的一段代码：preload 有 Node（本 tab 是 sandbox:false），
// 于是 `eval` 的作用域里能摸到 `process` / 模块系统。主进程侧的回落逻辑
// （CDP 抛错就改走这条路）让**页面脚本的普通异常**都能触发它 —— 实测
// `Function('return globalThis["pro"+"cess"].version')()` 拿到了宿主 Node 版本。
//
// 2026-10-31 删除：evaluate 只走 CDP（页面主世界，无 Node），失败就如实报错。
// 判据见 src/shared/eval_route.cjs 与 tests/test_eval_route.js。

// Start watchers only after page is fully loaded.
// Observing during DOM construction causes massive mutation queues that block
// the renderer (each flush runs expensive querySelectorAll via scanCaptcha/scanMessages).
function startWatchers() {
  startTracking({ onEvent: sendEvent });
}
if (document.readyState === "complete") {
  setTimeout(startWatchers, 100);
} else {
  window.addEventListener("load", function() { setTimeout(startWatchers, 100); });
}