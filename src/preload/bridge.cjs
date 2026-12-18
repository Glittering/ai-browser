// preload/bridge.cjs — AI Browser entry (CommonJS, loaded by Electron preload)
// v6.9, split into modules: extractor.cjs / actions.cjs / watcher.cjs
// Responsible only for: IPC wiring + module orchestration.
// Requires local .cjs modules — the tab view MUST set sandbox:false
// (see page_manager.newTab) since a sandboxed preload can only require
// Electron's whitelist, not arbitrary local files.
const { contextBridge, ipcRenderer } = require("electron");
const { extractTree, extractPageContext } = require("./extractor.cjs");
const { executeAction } = require("./actions.cjs");
const { startTracking, flushTracking } = require("./watcher.cjs");
const imeGuard = require("../shared/ime_guard.cjs");

// 站点页面自己写的 Enter/Escape 处理器大多不检查 isComposing：中文输入法按回车
// 确认候选词时，会被它们当成"发送/提交/关闭"。在捕获阶段把组合态的这两个键吞掉，
// 不改默认动作（输入法上屏/取消照常完成），页面其余键盘行为完全不变。
try { imeGuard.installPageImeGuard(window); } catch (e) { /* 不影响桥本身 */ }

// 空白新标签页（about:blank）：BFace 标志 + 一句极简欢迎语，底色亮/暗跟随系统。
// 只在没有被页面脚本写入内容、且仍是 about:blank 时注入，避免污染 window.open("") 的页面。
try {
  if (window.location.href === 'about:blank') {
    var mountBlankWelcome = function () {
      try {
        var doc = document;
        if (!doc || !doc.documentElement) return;
        if (window.location.href !== 'about:blank') return;
        if (doc.getElementById('__ai_blank_style__')) return;
        // 页面脚本已经写过内容（document.write 等）：不要抢它的页面
        if (doc.body && doc.body.children && doc.body.children.length > 0) return;
        var style = doc.createElement('style');
        style.id = '__ai_blank_style__';
        style.textContent = [
          'html,body{height:100%;margin:0}',
          'body{background:#FAF8F4 !important;color:#1C1C1E;display:flex;align-items:center;justify-content:center;',
          'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;',
          'user-select:none;cursor:default;overflow:hidden}',
          '.bf-blank{display:flex;flex-direction:column;align-items:center;gap:12px;transform:translateY(-6px)}',
          '.bf-logo{width:88px;height:88px;padding:6px;border:1px solid #FF7A45;border-radius:24px;display:flex;align-items:center;justify-content:center;box-sizing:border-box}',
          '.bf-logo svg{width:100%;height:100%;display:block;border-radius:17px}',
          '.bf-name{font-family:"Songti SC","Noto Serif SC",Georgia,serif;font-style:italic;font-weight:600;font-size:30px;line-height:1.2;letter-spacing:.01em}',
          '.bf-line{font-size:14px;line-height:1.4;letter-spacing:.08em;color:rgba(28,28,30,.52)}',
          '@media (prefers-color-scheme: dark){',
          'body{background:#0F0F13 !important;color:#F3EFE6}',
          '.bf-line{color:rgba(243,239,230,.5)}',
          '}'
        ].join('');
        (doc.head || doc.documentElement).appendChild(style);
        var wrap = doc.createElement('div');
        wrap.className = 'bf-blank';
        wrap.setAttribute('role', 'presentation');
        wrap.innerHTML = '<div class="bf-logo">'
          + '<svg viewBox="0 0 1024 1024" aria-hidden="true">'
          + '<defs>'
          + '<clipPath id="bfw-body"><path d="M 611.12 0 c 144.52 0 216.78 0 271.98 28.13 a 258.05 258.05 0 0 1 112.77 112.77 c 28.13 55.2 28.13 127.46 28.13 271.98 L 1024 611.12 c 0 144.52 0 216.78 -28.13 271.98 a 258.05 258.05 0 0 1 -112.77 112.77 c -55.2 28.13 -127.46 28.13 -271.98 28.13 L 412.88 1024 c -144.52 0 -216.78 0 -271.98 -28.13 a 258.05 258.05 0 0 1 -112.77 -112.77 c -28.13 -55.2 -28.13 -127.46 -28.13 -271.98 L 0 412.88 c 0 -144.52 0 -216.78 28.13 -271.98 a 258.05 258.05 0 0 1 112.77 -112.77 c 55.2 -28.13 127.46 -28.13 271.98 -28.13 Z"/></clipPath>'
          + '<linearGradient id="bfw-plate" x1="0" y1="0" x2="0" y2="1024" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#F78643"/><stop offset=".45" stop-color="#EF6F34"/><stop offset=".8" stop-color="#E55E2A"/><stop offset="1" stop-color="#D44E1E"/></linearGradient>'
          + '<radialGradient id="bfw-sheen" cx=".32" cy=".10" r=".85"><stop offset="0" stop-color="#FFEBD6" stop-opacity=".13"/><stop offset=".45" stop-color="#FFEBD6" stop-opacity=".03"/><stop offset="1" stop-color="#FFEBD6" stop-opacity="0"/></radialGradient>'
          + '<linearGradient id="bfw-glyph" x1="0" y1="204" x2="0" y2="820" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FFF"/><stop offset=".35" stop-color="#FFFBF5"/><stop offset=".75" stop-color="#F7E9D8"/><stop offset="1" stop-color="#E8D2B8"/></linearGradient>'
          + '<filter id="bfw-lift" filterUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024" color-interpolation-filters="sRGB"><feDropShadow dx="0" dy="26" stdDeviation="20" flood-color="#5E1904" flood-opacity=".48"/></filter>'
          + '</defs>'
          + '<g transform="translate(64 64) scale(.875)">'
          + '<g clip-path="url(#bfw-body)">'
          + '<path fill="url(#bfw-plate)" d="M 611.12 0 c 144.52 0 216.78 0 271.98 28.13 a 258.05 258.05 0 0 1 112.77 112.77 c 28.13 55.2 28.13 127.46 28.13 271.98 L 1024 611.12 c 0 144.52 0 216.78 -28.13 271.98 a 258.05 258.05 0 0 1 -112.77 112.77 c -55.2 28.13 -127.46 28.13 -271.98 28.13 L 412.88 1024 c -144.52 0 -216.78 0 -271.98 -28.13 a 258.05 258.05 0 0 1 -112.77 -112.77 c -28.13 -55.2 -28.13 -127.46 -28.13 -271.98 L 0 412.88 c 0 -144.52 0 -216.78 28.13 -271.98 a 258.05 258.05 0 0 1 112.77 -112.77 c 55.2 -28.13 127.46 -28.13 271.98 -28.13 Z"/>'
          + '<path fill="url(#bfw-sheen)" d="M 611.12 0 c 144.52 0 216.78 0 271.98 28.13 a 258.05 258.05 0 0 1 112.77 112.77 c 28.13 55.2 28.13 127.46 28.13 271.98 L 1024 611.12 c 0 144.52 0 216.78 -28.13 271.98 a 258.05 258.05 0 0 1 -112.77 112.77 c -55.2 28.13 -127.46 28.13 -271.98 28.13 L 412.88 1024 c -144.52 0 -216.78 0 -271.98 -28.13 a 258.05 258.05 0 0 1 -112.77 -112.77 c -28.13 -55.2 -28.13 -127.46 -28.13 -271.98 L 0 412.88 c 0 -144.52 0 -216.78 28.13 -271.98 a 258.05 258.05 0 0 1 112.77 -112.77 c 55.2 -28.13 127.46 -28.13 271.98 -28.13 Z"/>'
          + '</g>'
          + '<g filter="url(#bfw-lift)"><g transform="translate(65.6 44) scale(14.4)">'
          + '<path fill="url(#bfw-glyph)" d="M15 8H19A5 5 0 0 1 24 13V51A5 5 0 0 1 19 56H15A5 5 0 0 1 10 51V13A5 5 0 0 1 15 8ZM34 8H38A11 11 0 0 1 38 30H34A5 5 0 0 1 29 25V13A5 5 0 0 1 34 8ZM34 35H41A11 11 0 0 1 41 57H34A5 5 0 0 1 29 52V40A5 5 0 0 1 34 35Z"/>'
          + '</g></g></g></svg></div>'
          + '<div class="bf-name">BFace</div>'
          + '<div class="bf-line">人和 AI，双面共用</div>';
        (doc.body || doc.documentElement).appendChild(wrap);
      } catch (e) { /* 不影响桥本身 */ }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mountBlankWelcome, { once: true });
    } else {
      mountBlankWelcome();
    }
  }
} catch (e) { /* 不影响桥本身 */ }

// ER-013 故障注入闸门（三重 env 门，见 shared/test_faults.cjs 顶部）。
//
// 这个 require 允许失败并**降级为"闸门关闭"**：本文件在单测里由 `vm` + fake
// require 加载（tests/test_bridge_surface.js 的白名单沙箱），那份沙箱里没有这个
// 模块；真实 preload（sandbox:false，能 require 本地文件）里一定拿得到。
// 拿不到助手不等于要注入故障，更不能因此让整条桥断开 —— 关掉闸门是最安全的一侧。
var testFaults = null;
try { testFaults = require("../shared/test_faults.cjs"); } catch (e) { testFaults = null; }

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
// file: 协议覆盖 loading / error / download 这些我们自己的页面。站点页面一律不给：
// 以前为了让 window.open 垫片把消息送出来，对白名单站点暴露过；垫片已经删掉
// （window.open 改由 Electron 的 allow + did-create-window 接管），这条口子一起关。
function shouldExposeBridge() {
  var href = '';
  try { href = window.location.href || ''; } catch (e) { return false; }
  return href.indexOf('file:') === 0;
}

const BRIDGE_SURFACE = {
  // ⚠️ 这里曾经有 `sendTree` / `sendDiff`（直通 `ai:tree` / `ai:diff`）。
  // 它们把"往主进程灌数据"的出口交给了页面主世界：页面脚本循环 id=1..N 就能
  // 撞上在途的 getTree，让 agent 读到一棵伪造的树（把"确认支付"换成"取消"这类）。
  // 生产代码里没有任何调用方 —— 我们自己回树走的是本文件内部的 `ipcRenderer.send`，
  // 页面不需要这个能力。2026-10-31 删除，并由 tests/test_bridge_surface.js 钉住白名单。
  // 我们自己的界面页（renderer/download.html）用的最小通道：
  // 查这条下载的进度、打开文件、在文件夹中显示。
  // 站点页面既拿不到这个桥（shouldExposeBridge），主进程侧也仍然校验 sender
  // 的 URL 是不是自家 renderer 页面 —— 见 index.js 的 isChromeSender，两层各自独立。
  dl: {
    record: function() { return ipcRenderer.invoke('dl:record'); },
    list: function() { return ipcRenderer.invoke('dl:list'); },
    cancel: function(id) { return ipcRenderer.invoke('dl:cancel', id); },
    chooseDirectory: function() { return ipcRenderer.invoke('dl:choose-directory'); },
    openDirectory: function() { return ipcRenderer.invoke('dl:open-directory'); },
    open: function(p) { ipcRenderer.send('dl:open', p); },
    reveal: function(p) { ipcRenderer.send('dl:reveal', p); },
    onUpdate: function(callback) {
      if (typeof callback !== 'function') return function() {};
      var listener = function(_event, payload) { callback(payload); };
      ipcRenderer.on('dl:updated', listener);
      return function() { ipcRenderer.removeListener('dl:updated', listener); };
    }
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

// ============================================================
// ER-008 — 采集器独立失败边界 + 内部 read_observation DTO
// ============================================================
//
// extractTree() 和 extractPageContext() 是两个**独立的失败单元**：
// 上下文采集崩了不许拖垮已经到手的树（旧实现在一个 try 里，extractPageContext
// 一抛就把好树换成兜底占位 —— agent 明明读到了页面却被告知"页面读不了"）。
// 树崩了也照样独立尝试上下文，两路各报各的结局。
//
// 回执带上一个 **IPC-only** 的 read_observation DTO（tree / dom_context 两个
// status，reason_code 只可能是 null 或 'bridge_read_error'，绝不含异常原文）。
// 公开的 context.sources 由 main 侧的 PageManager 独家拥有和写入 —— 桥不做
// 任何 sources 材料。read_ok/read_error 也改由 PageManager 依 DTO 投影（有界
// 的 'tree-read-failed' / 'context-read-failed'），桥不再把 e.message 塞进
// 公开载荷。异常原文只留在本进程 console，供人排查。
var TREE_FALLBACK_LABEL = "[error: tree extraction failed]";
function failureContextEnvelope() {
  // 桥声明失败时的兼容壳。modals:[] 保留旧形状，但它的语义由 DTO 的
  // status=failed 说话 —— 调用方不许把这个数组当成"确认没有弹窗"。
  return { modals: [], forms: [], session: {}, auth_wall: null, auth_surface: null, stats: {} };
}
function fallbackTree() {
  // 兜底必须**声明自己是兜底**。
  // 旧实现把异常文本塞进节点 label：调用方无从判断"页面本来就空"还是
  // "我们没读成"，而且 e.message 可能带页面可影响的文本。ER-008 起公开
  // label 是固定字面量，页面内容一个字都不进。
  return { id: "root", role: "generic", label: TREE_FALLBACK_LABEL, states: ["visible"], actions: [], bounds: { x: 0, y: 0, width: 0, height: 0 } };
}
function collectOutcome(fn) {
  try { return { ok: true, value: fn() }; }
  catch (e) {
    console.error("[bridge] collector failed:", e && e.message, e && e.stack);
    return { ok: false, value: null };
  }
}

// ER-013 测试节点：**只**作用于 ai:extract 的 DOM 上下文采集器。
//
// 这是"主进程 env 配置、隔离 preload 里执行、经公开 API 观测"的测试 seams：
// 它证明真实桥的"树已成功、上下文失败"契约。它**不**模拟渲染器自身产生的
// DOM 失败 —— 那需要一个坏页面，而不是一个坏采集器。
//
// 只在 AI_BROWSER_TEST_FAIL_DOM_CONTEXT 三重门全开时抛固定私有错误；正常情况下
// 这一步就是原来的 extractPageContext()。抛出点**紧挨**真正采集之前，所以
// extractTree 已经跑完、context 直接失败，DTO 照旧报
// tree=complete / dom_context=failed + bridge_read_error。
//
// 刻意不注入 ai:context：AX 读法（getTreeViaAx → _readContext）靠那条
// context-only 通道补全 DOM 侧字段，双故障 E2E 里它必须保持健康。
function collectDomContextForExtract() {
  if (testFaults && testFaults.isTestFaultEnabled("AI_BROWSER_TEST_FAIL_DOM_CONTEXT")) {
    // 固定私有文案。collectOutcome 只把它写进本进程 console；公开载荷只有
    // DTO 的封闭理由码，这条字符串不会出现在回执里（E2E 断言其缺席）。
    throw new Error(testFaults.TEST_FAULT_MESSAGES.AI_BROWSER_TEST_FAIL_DOM_CONTEXT);
  }
  return extractPageContext();
}

// Extract tree request — echo back the request id so the main process can
// match this response to the caller (concurrent requests / multi-tab safe).
ipcRenderer.on("ai:extract", function(_event, params) {
  params = params || {};
  var id = params.id;
  var treeOut = collectOutcome(extractTree);
  // ER-013：树先完成，DOM 上下文采集器随后失败（仅测试故障开启时）。
  var ctxOut = collectOutcome(collectDomContextForExtract);
  ipcRenderer.send("ai:tree", {
    tree: treeOut.ok ? treeOut.value : fallbackTree(),
    context: ctxOut.ok ? ctxOut.value : failureContextEnvelope(),
    id: id,
    // 内部 DTO：PageManager 消费后在回给调用方之前剥掉（见 page_manager.getTree）。
    __read_observation: {
      tree: { status: treeOut.ok ? "complete" : "failed", reason_code: treeOut.ok ? null : "bridge_read_error" },
      dom_context: { status: ctxOut.ok ? "complete" : "failed", reason_code: ctxOut.ok ? null : "bridge_read_error" },
    },
  });
});

// Context-only request — 登录态 / 登录墙自查用（ui.auth_state）。
// 只回 context，不建整棵树：长任务里每个关键步骤前都要问一次，建树的成本
// （以及它带来的 token 成本）在这里纯属浪费。
ipcRenderer.on("ai:context", function(_event, params) {
  params = params || {};
  var id = params.id;
  var ctxOut = collectOutcome(extractPageContext);
  ipcRenderer.send("ai:tree", {
    tree: null,
    context: ctxOut.ok ? ctxOut.value : failureContextEnvelope(),
    id: id,
    __read_observation: {
      tree: { status: "not_requested", reason_code: null },
      dom_context: { status: ctxOut.ok ? "complete" : "failed", reason_code: ctxOut.ok ? null : "bridge_read_error" },
    },
  });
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

// Observation freshness: drain pending MutationObserver records before the
// main-process action guard runs. Events are sent before the ACK on this sender.
ipcRenderer.on("ai:observation_flush", function(_event, params) {
  params = params || {};
  var result = flushTracking();
  ipcRenderer.send("ai:observation_flush_result", {
    id: params.id,
    ready: result.ready === true,
    pending: Number(result.pending) || 0
  });
});

// Start after DOMContentLoaded rather than waiting for `load` (which can be
// held open by long-lived resources). The observer is lightweight; legacy
// captcha/message scans retain their existing 1s/5s cadence.
var watchersStarted = false;
function startWatchers() {
  if (watchersStarted) return;
  watchersStarted = true;
  startTracking({ onEvent: sendEvent });
}
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", function() { setTimeout(startWatchers, 100); }, { once: true });
} else {
  setTimeout(startWatchers, 100);
}
