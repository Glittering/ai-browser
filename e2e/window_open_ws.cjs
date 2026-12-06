// e2e/window_open_ws.cjs — window.open("") + location 赋值 这条链路的回归套件
//
// 为什么单独建一个套件（2026-10-20 凌晨，用户第三次报"点进入学习不跳转"）：
//
// 这类老站的惯用法是
//     var w = window.open("", "_blank");
//     w.location = res.url;
// 历史上这条链路换过三种实现（页面里替换 window.open 的垫片、独立窗口、造壳
// 窗口冒充）。现在的契约是**Electron 原生那一条**：
//     handler 返回 allow → 内核建 guest → createWindow(options) 把
//     options.webContents 原样交回去 → 我们给它套一个 WebContentsView = 一页标签。
// 不再有第二份 window.open 实现、不造窗口、不扫描新建的 webContents。
//
// 这个套件守三条不变量：
//
//   1. 任意一层 window.open 打开的页面，都必须成为**我们的标签页**（不是窗口），
//      而且 agent 读得了树、点得动、拍得到帧（= preload 真跟到了这一页）。
//   2. 两个弹窗并发时各归各的，目标地址不许串台。
//   3. 站点在第三参数里请求的尺寸必须变成视图的几何（没请求的照旧整号）。
//
// 递归一层就够暴露结构性问题 —— 如果垫片只装在 agent 新建的 tab 上，
// 第二层必然红。几何同理：只测"缩小的那个"，缩错方向的修法也能绿，所以
// 每个几何断言都配一个同批跑的整号负对照。
//
// 自带 fixture、不依赖外网。Run: npm run winopen
//   AI_BROWSER_PORT=<port> npm run winopen     （run_all 会自动分配）

const { windowEnv } = require('./_window_mode.cjs');
const harness = require('./_harness.cjs');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const guard = require('./_spawn_guard.cjs');

const ROOT = path.resolve(__dirname, '..');
const { Browser } = require(path.join(ROOT, 'tools/browser.cjs'));
const WS_PORT = Number(process.env.AI_BROWSER_PORT) || 9223;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- fixtures
// 每一层都是同一个写法（href="#" + onclick，和真实站点一模一样），
// 因为要证明的是"这条路可以递归走通"，不是"某个特定按钮能点"。
const LAYER = (title, next, mark) => `<!doctype html><html><head><meta charset="utf-8">
<title>${title}</title></head><body>
<h1>${title}</h1>
<p>${mark}</p>
<a href="#" id="go" onclick="var w=window.open('', '_blank'); window.__diag='got:'+(!!w)+' loc:'+(w?typeof w.location:'-')+' err:none'; try{ w.location='${next}'; }catch(e){ window.__diag+=' THROW:'+e.message; } return false;">进入学习</a>
<script>
// 被打开的那一层要**自报到达**：只有 window.open 拿到对象还不够 —— 用户真正看到的
// bug 是"窗口开着但永远空白"。子页加载完成后往 opener 发一句话，opener 记下来，
// 套件就有"目标页真的渲染了"的正面证据（跨窗口读 DOM 是拿不到的）。
window.__arrived = '';
window.addEventListener('message', function (e) { window.__arrived = String(e.data); });
if (window.opener) { try { window.opener.postMessage('ARRIVED:${title}', '*'); } catch (e) {} }
</script>
</body></html>`;

let crossOriginRedirect = null;

const FIXTURES = {
  '/a.html': LAYER('第一层', '/l1.html', 'FIRST-LAYER'),
  '/l1.html': LAYER('第二层', '/l2.html', 'SECOND-LAYER'),
  '/l2.html': `<!doctype html><html><head><meta charset="utf-8"><title>第三层</title></head><body>
<h1>THIRD-LAYER-REACHED</h1></body></html>`,
  // 普通弹窗（带真实 url 的 window.open）：不该被垫片搞坏
  '/popup.html': `<!doctype html><html><head><meta charset="utf-8"><title>popup</title></head><body>
<h1>POPUP-SOURCE</h1>
<a href="#" onclick="window.open('/l2.html', '_blank'); return false;">打开真实弹窗</a>
</body></html>`,
  // 几何套件用：同一页里两种写法 —— 写尺寸（浮层）与不写尺寸（整号）。
  // 两个都在一页里是刻意的：只测前者，"把所有 window.open 都缩成小窗"这种
  // 过头的修法照样能绿（对照必须来自同一次运行、同一个窗口）。
  '/geo.html': `<!doctype html><html><head><meta charset="utf-8"><title>geo</title></head><body>
<h1>GEO-SOURCE</h1>
<a href="#" onclick="window.__diag='got:'+!!window.open('/small.html','_blank','width=420,height=520,left=60,top=40'); return false;">开浮层</a>
<a href="#" onclick="window.__diag2='got:'+!!window.open('/small.html','_blank'); return false;">开整号</a>
</body></html>`,
  '/small.html': `<!doctype html><html><head><meta charset="utf-8"><title>small</title></head><body>
<h1>POPUP-TARGET</h1></body></html>`,
  '/after-same.html': `<!doctype html><html><head><meta charset="utf-8"><title>AFTER-SAME</title></head><body>
<h1>AFTER-SAME-ORIGIN-NAVIGATION</h1><button>same-origin marker</button>
<a href="/login-redirect.html" id="login-continue">继续登录（跨站重定向）</a></body></html>`,
  '/after-cross.html': `<!doctype html><html><head><meta charset="utf-8"><title>AFTER-CROSS</title></head><body>
<h1>AFTER-CROSS-ORIGIN-NAVIGATION</h1><button>cross-origin marker</button></body></html>`,
  // 同一手势里连开两次：这是"点一下开两个一样的标签"的最小复现
  // （百度热搜那条：`<li onclick>` 里 window.open，里面还有 `<a target=_blank>`）。
  // 内核里首个 window.open 消费掉这次 transient activation，第二个因"没有用户手势"
  // 被弹窗策略丢掉 → 页面拿到 null。我们接管了这个决策点，就得把这条语义还回去。
  '/twice.html': `<!doctype html><html><head><meta charset="utf-8"><title>twice</title></head><body>
<h1>TWICE-SOURCE</h1>
<a href="#" id="go" onclick="var a=window.open('/small.html'); var b=window.open('/small.html'); window.__diag='a:'+!!a+' b:'+!!b; return false;">连开两次</a>
</body></html>`,
  // 与百度热搜组件保持同样的事件传播结构：父级 li 的 click handler
  // window.open(url)，内部 a[target=_blank] 同时执行默认导航。
  '/bubble-twice.html': `<!doctype html><html><head><meta charset="utf-8"><title>bubble-twice</title></head><body>
<h1>BAIDU-HOTLIST-SHAPE</h1>
<ul data-testid="top-list">
  <li id="hot-item" onclick="window.open('/small.html', '_blank')">
    <a href="/small.html" target="_blank" id="hot-link">模拟百度热搜项</a>
  </li>
</ul>
</body></html>`,
};

// ---------------------------------------------------------------- 断言计数
let PASS = 0;
let FAIL = 0;
const fails = [];
function check(name, cond, detail) {
  if (cond) { PASS++; console.log(`  PASS | ${name}`); }
  else { FAIL++; fails.push(name + (detail ? ' — ' + detail : '')); console.log(`  FAIL | ${name}${detail ? ' — ' + detail : ''}`); }
}

const unwrap = (r) => (r && r.result !== undefined ? r.result : r);

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = (req.url || '/').split('?')[0];
      if (url === '/login-redirect.html' && crossOriginRedirect) {
        res.writeHead(302, { Location: crossOriginRedirect, 'Cache-Control': 'no-store' });
        return res.end();
      }
      const body = FIXTURES[url];
      if (body === undefined) { res.writeHead(404); return res.end('nf'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function spawnElectron(port) {
  const electronPath = require('electron');
  // 垫片现在**默认关**（它替换页面可见的原生 window.open，站点一次 toString 就看得见，
  // 不能让全站付这个代价）。本套件测的正是"老站写法"那条路，所以显式全开：
  // `on` 同时打开注入侧的垫片和 preload 的桥（垫片本体在主 world，消息要经桥送出来）。
  const childEnv = { ...process.env, ...windowEnv('window_open'), AI_BROWSER_PORT: String(port), AI_BROWSER_WATCHDOG: '0' };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  if (!childEnv.AI_BROWSER_USER_DATA) childEnv.AI_BROWSER_USER_DATA = require('node:path').join(require('node:os').tmpdir(), `ai-browser-e2e-winopen-${port}`);
  // stderr 收下来不丢：这条链路的失败几乎都发生在主进程侧（IPC 有没有收到、
  // tab 建没建、nav 有没有被排队），stdio:ignore 等于把唯一线索扔掉。
  const child = spawn(electronPath, ['.'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'], detached: true, env: childEnv });
  const lines = [];
  child.stderr.on('data', (d) => {
    const s = String(d);
    for (const l of s.split('\n')) if (l.trim()) lines.push(l);
    if (lines.length > 200) lines.splice(0, lines.length - 200);
  });
  child.__stderrLines = lines;
  guard.track(child);
  await harness.waitPortOpen(port, 30000);
  return child;
}

/** 失败时把主进程最后几行日志打出来 —— 比"没有新 tab"有用得多。 */
function dumpChildLog(child, n = 12) {
  const lines = (child && child.__stderrLines) || [];
  if (!lines.length) { console.log('  (主进程 stderr 为空)'); return; }
  console.log('  主进程最后 ' + Math.min(n, lines.length) + ' 行：');
  for (const l of lines.slice(-n)) console.log('    | ' + l.slice(0, 200));
}

// ---------------------------------------------------------------- tab 工具
async function listTabs(b) {
  const r = unwrap(await b.call('ui.list_tabs', {}));
  return (r && r.tabs) || [];
}

/** 等一个"之前不存在"的 tab 出现。返回 tab 对象或 null。 */
async function waitNewTab(b, beforeIds, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const now = await listTabs(b);
    const fresh = now.filter((t) => beforeIds.indexOf(t.id) < 0);
    if (fresh.length) return fresh[0];
    await sleep(150);
  }
  return null;
}

/** 等某个 tab 的 URL 匹配（占位页先 about:blank，随后 nav 才载入真实地址）。 */
async function waitUrl(b, tabId, re, timeoutMs = 10000) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeoutMs) {
    const t = (await listTabs(b)).find((x) => x.id === tabId);
    last = (t && t.url) || '';
    if (re.test(last)) return last;
    await sleep(150);
  }
  return last;
}

/** 视图当前的实际矩形（ui.window_bounds 的 views 表）+ 窗口内容区。 */
async function viewBounds(b, tabId) {
  const r = unwrap(await b.call('ui.window_bounds', {}));
  const v = r && r.views && r.views[tabId];
  return v ? { v, content: r.content } : null;
}

/** 页面自己看到的视口 —— 站点按它排版，比我们的记账更接近"用户看到的"。 */
async function innerSize(b, tabId) {
  const r = unwrap(await b.call('ui.evaluate', { tab: tabId, js: 'JSON.stringify({w: window.innerWidth, h: window.innerHeight})' }));
  try { return JSON.parse(r && r.value) || {}; } catch { return {}; }
}

/**
 * 等被打开的那一页自报"到达"（见 fixture 里 LAYER 的 script）。
 *
 * 为什么需要它：窗口对象的真假只说明 WindowProxy 通了，不说明**里面有东西**。
 * 用户报的原始故障就是"窗口开着、永远空白"，所以判据必须是"目标页的 JS 真的跑了"
 * —— 这一句由目标页自己发出来，跨窗口读 DOM 是拿不到的。
 */
async function waitArrived(b, tabId, want, timeoutMs = 8000) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeoutMs) {
    const r = unwrap(await b.call('ui.evaluate', { tab: tabId, js: 'String(window.__arrived || "")' }));
    last = String(r && r.value);
    if (last.indexOf(want) >= 0) return last;
    await sleep(200);
  }
  return '';
}

/** 在一个 tab 里问：window.open 还是原生的吗？（不再有垫片替换它） */
async function shimState(b, tabId) {
  const expr = 'JSON.stringify({openNative: /native code/.test(String(window.open)),'
    + ' shim: !!window.__aiWindowOpenShimV2})';
  // ⚠️ 参数名是 js，不是 expr。UI/文档曾经写 expr，传错会静默返回 undefined
  // （evaluate 对空表达式就是 undefined），表现像"页面没东西"。
  const r = unwrap(await b.call('ui.evaluate', { tab: tabId, js: expr }));
  try { return JSON.parse(r && r.value) || {}; } catch { return { raw: r }; }
}

/**
 * 在树里找"能点的那个节点"。
 *
 * ⚠️ 只按 label 匹配会命中**祖先**（body/generic 的 label 是聚合文字，里面
 * 同样包含"进入学习"）—— 点到祖先上不会触发 <a> 的 onclick，诊断结果就是
 * "onclick 没跑"，很容易被误读成垫片的问题（第一次跑本套件就踩了这个坑）。
 * 所以优先 role=link/button，其次才退回到带 click 动作的最深节点。
 */
function findClickable(node, text) {
  let fallback = null;
  let hit = null;
  (function walk(n) {
    if (!n || hit) return;
    const lab = String(n.label || '');
    if (lab.indexOf(text) >= 0) {
      const role = String(n.role || '');
      const hasClick = (n.actions || []).indexOf('click') >= 0;
      if (role === 'link' || role === 'button') { hit = n.id; return; }
      if (hasClick && !fallback) fallback = n.id;
    }
    (n.children || []).forEach(walk);
  })(node);
  return hit || fallback;
}

/** 找到某个 tab 里那个"进入学习"链接的 data-ai-id 并点它。 */
async function clickGo(b, tabId, text = '进入学习') {
  const tree = unwrap(await b.call('ui.get_tree', { tab: tabId, subset: 'interactive' }));
  const id = findClickable(tree && tree.tree, text);
  if (!id) return { success: false, error: 'link_not_in_tree' };
  return unwrap(await b.call('ui.act', { tab: tabId, action: 'click', target: id }));
}

// ---------------------------------------------------------------- main
async function main() {
  // Two loopback-only listeners provide two distinct origins without exposing the
  // fixture server on the LAN (different ports are different origins).
  const crossServer = await startServer();
  const server = await startServer();
  const HOST = `http://127.0.0.1:${server.address().port}`;
  const CROSS_HOST = `http://127.0.0.1:${crossServer.address().port}`;
  crossOriginRedirect = `${CROSS_HOST}/after-cross.html`;
  console.log(`fixture @ ${HOST} (cross-origin @ ${CROSS_HOST})`);

  if (!(await harness.waitPortFree(WS_PORT, 15000))) {
    console.error('!! port ' + WS_PORT + ' 一直被占用 —— 换一个 AI_BROWSER_PORT，或先杀掉占用它的进程');
    process.exit(3);
  }

  console.log(`spawn electron port ${WS_PORT}`);
  const child = await spawnElectron(WS_PORT);
  const b = new Browser(WS_PORT);
  await b.ready();
  await harness.assertIdentity(b, child, 'window_open');

  // 清理第一层：agent 直接开的 tab 里必须也有垫片（这条以前是靠窗口手测的）
  console.log('\n[L0] agent 新建的 tab');
  {
    const tab = unwrap(await b.call('ui.new_tab', { url: `${HOST}/a.html` })).tab;
    await sleep(5000); // Windows: the window.open shim is injected via CDP after did-finish-load; needs more time
    const st = await shimState(b, tab);
    check('L0 window.open 是原生的（页面里不再有替换实现）', st.openNative === true, JSON.stringify(st));
    check('L0 没有任何垫片残留', st.shim === false, JSON.stringify(st));
    await b.call('ui.close_tab', { tab });
  }

  // 第一层：window.open("") + location
  //
  // 契约是**我们的标签页**（Chrome/Firefox/Edge 的语义，也是用户明确要求的）：
  //   页面拿到真 WindowProxy → 目标页真的渲染 → 它出现在 list_tabs 里
  //   → agent 能读树、能点、能取帧 → 从它身上再开一层还是标签页。
  // 最后两条是这条链路的真正难点：preload 有没有跟到这一页（读树/点击全依赖它）。
  console.log('\n[L1] window.open("") 打开的必须是标签页，而且 agent 用得了');
  {
    const src = unwrap(await b.call('ui.new_tab', { url: `${HOST}/a.html` })).tab;
    await sleep(3000);
    const before = (await listTabs(b)).map((t) => t.id);
    const act = await clickGo(b, src);
    check('L1 点击成功返回', act && act.success !== false, JSON.stringify(act));

    const diag = unwrap(await b.call('ui.evaluate', { tab: src, js: 'String(window.__diag || "(onclick 没跑)")' }));
    const text = String(diag && diag.value);
    console.log('  页面 diag: ' + text);
    check('L1 ★ window.open("") 返回了真 WindowProxy（不是 null）', /got:true/.test(text), text);
    check('L1 赋 location 没有抛异常', !/THROW:/.test(text), text);

    // ★ 关键判据：它是**一页**，不是第二个窗口
    const child = await waitNewTab(b, before);
    check('L1 ★ 它在标签列表里（不是独立窗口）', !!child, child ? ('tab ' + child.id) : '标签列表里没有新页');

    if (child) {
      const url = await waitUrl(b, child.id, /l1\.html/);
      check('L1 ★ 那一页载入的是目标地址', /l1\.html/.test(String(url)), String(url));

      // 出生到接管之间有没有断档：这一页刚出现就必须能读树。
      // 读不到树 = preload 没跟过来（在 about:blank 阶段挂载过就会这样，永久失效）。
      let tree = null;
      try { tree = unwrap(await b.call('ui.get_tree', { tab: child.id, subset: 'interactive' })); } catch (_) { tree = null; }
      const treeOk = !!(tree && tree.tree);
      check('L1 ★ 刚出现就能读树（preload 跟到了这一页）', treeOk, treeOk ? 'ok' : 'no tree');

      // 能在这一页上真点一次，并且再开一层 —— 递归说明接管不是"一次性的假象"
      const before2 = (await listTabs(b)).map((t) => t.id);
      const act2 = treeOk ? await clickGo(b, child.id) : { success: false, error: 'no-tree' };
      check('L1 ★ 能在这一页上真实点击', act2 && act2.success !== false, JSON.stringify(act2));
      const grand = treeOk ? await waitNewTab(b, before2) : null;
      check('L1 ★ 从这一页再开一层仍然是标签页', !!grand, grand ? ('tab ' + grand.id) : '没有新页');

      // 有自己的帧（挂进窗口、有合成表面）
      let paint = null;
      try { paint = unwrap(await b.call('ui.paint_check', { tab: child.id, heal: false })); } catch (_) { paint = null; }
      const hasFrame = !!(paint && paint.blank === false);
      check('L1 ★ 这一页有自己的帧（不是白背板）', hasFrame, JSON.stringify(paint || {}).slice(0, 140));

      // The adopted guest must retain its preload over every new document.
      // This covers agent-driven navigation, a page-initiated login redirect,
      // cross-origin destination, and a subsequent reload on the same guest.
      console.log('\n[PRELOAD-NAV] 收编后的同一 guest 连续导航/reload');
      const sameUrl = `${HOST}/after-same.html`;
      const sameNav = unwrap(await b.call('ui.navigate', { tab: child.id, url: sameUrl, wait_until: 'load' }));
      const sameSeen = await waitUrl(b, child.id, /after-same\.html/);
      check('PRELOAD-NAV same-origin 导航完成', !!sameNav && sameNav.ok !== false && /after-same\.html/.test(String(sameSeen)),
        JSON.stringify({nav: sameNav, url: sameSeen}));
      let sameTree = null;
      try { sameTree = unwrap(await b.call('ui.get_tree', { tab: child.id, subset: 'interactive' }, 9000)); } catch (_) {}
      check('PRELOAD-NAV same-origin 导航后 ai:tree 仍工作',
        !!(sameTree && sameTree.tree), JSON.stringify(sameTree && sameTree.error || 'no tree'));

      // A real link click in the adopted page hits an HTTP 302 and lands on another
      // loopback origin (different port). This models sign-in/SSO redirects.
      const continueId = findClickable(sameTree && sameTree.tree, '继续登录');
      check('PRELOAD-NAV 登录重定向链接存在', !!continueId, String(continueId));
      const redirectClick = continueId
        ? unwrap(await b.call('ui.act', { tab: child.id, action: 'click', target: continueId }))
        : null;
      const crossSeen = await waitUrl(b, child.id, /after-cross\.html/);
      check('PRELOAD-NAV 点击登录链接后跨源重定向完成',
        !!redirectClick && redirectClick.success !== false && /after-cross\.html/.test(String(crossSeen)),
        JSON.stringify({click: redirectClick, url: crossSeen}));
      let crossTree = null;
      try { crossTree = unwrap(await b.call('ui.get_tree', { tab: child.id, subset: 'interactive' }, 9000)); } catch (_) {}
      check('PRELOAD-NAV 跨源重定向后 ai:tree 仍工作',
        !!(crossTree && crossTree.tree), JSON.stringify(crossTree && crossTree.error || 'no tree'));

      const crossUrl = `${CROSS_HOST}/after-cross.html`;
      const reloadNav = unwrap(await b.call('ui.navigate', { tab: child.id, url: crossUrl, wait_until: 'load' }));
      await sleep(500);
      let reloadTree = null;
      try { reloadTree = unwrap(await b.call('ui.get_tree', { tab: child.id, subset: 'interactive' }, 9000)); } catch (_) {}
      check('PRELOAD-NAV 跨源页面再次加载后 ai:tree 仍工作',
        !!reloadNav && reloadNav.ok !== false && !!(reloadTree && reloadTree.tree),
        JSON.stringify({nav: reloadNav, tree: !!(reloadTree && reloadTree.tree)}));

      for (const t of [grand, child]) if (t) await b.call('ui.close_tab', { tab: t.id });
    }
    await b.call('ui.close_tab', { tab: src });
  }

  // 带真实 url 的 window.open：同样是标签页（不能只在 "" 这条路上成立）
  console.log('\n[PX] 带真实 url 的普通弹窗');
  {
    const src = unwrap(await b.call('ui.new_tab', { url: `${HOST}/popup.html` })).tab;
    await sleep(3000);
    const before = (await listTabs(b)).map((t) => t.id);
    const tree = unwrap(await b.call('ui.get_tree', { tab: src, subset: 'interactive' }));
    const id = findClickable(tree && tree.tree, '打开真实弹窗');
    if (id) await b.call('ui.act', { tab: src, action: 'click', target: id });
    else check('PX 树里找到「打开真实弹窗」', false, 'no clickable node');

    const child = await waitNewTab(b, before);
    check('PX ★ window.open(url) 也是一页标签', !!child, child ? ('tab ' + child.id) : '标签列表里没有新页');
    if (child) {
      const url = await waitUrl(b, child.id, /l2\.html/);
      check('PX 那一页载入的是目标地址', /l2\.html/.test(String(url)), String(url));
      let t2 = null;
      try { t2 = unwrap(await b.call('ui.get_tree', { tab: child.id, subset: 'interactive' })); } catch (_) { t2 = null; }
      check('PX 它能被 agent 读树', !!(t2 && t2.tree), t2 ? 'ok' : 'no tree');
      await b.call('ui.close_tab', { tab: child.id });
    }
    await b.call('ui.close_tab', { tab: src });
  }

  // 并发：两个来源页同时各开一个弹窗，不许互相错配（不能靠"扫一遍新建的
  // webContents 再按顺序认领"—— 那正是上一版的做法，顺序一变就配错）。
  console.log('\n[CC] 两个弹窗并发，各归各的');
  {
    const s1 = unwrap(await b.call('ui.new_tab', { url: `${HOST}/a.html` })).tab;
    const s2 = unwrap(await b.call('ui.new_tab', { url: `${HOST}/popup.html` })).tab;
    await sleep(2500);
    const before = (await listTabs(b)).map((t) => t.id);
    const t1 = unwrap(await b.call('ui.get_tree', { tab: s1, subset: 'interactive' }));
    const id1 = findClickable(t1 && t1.tree, '进入学习');
    const t2 = unwrap(await b.call('ui.get_tree', { tab: s2, subset: 'interactive' }));
    const id2 = findClickable(t2 && t2.tree, '打开真实弹窗');
    if (id1) await b.call('ui.act', { tab: s1, action: 'click', target: id1 });
    if (id2) await b.call('ui.act', { tab: s2, action: 'click', target: id2 });
    await sleep(2500);
    const fresh = (await listTabs(b)).filter((t) => before.indexOf(t.id) < 0);
    check('CC 两次打开各成一页（共 2 页）', fresh.length === 2, '实际 ' + fresh.length + ' 页：' + fresh.map((t) => t.url).join(' , '));
    const urls = fresh.map((t) => String(t.url || ''));
    check('CC 目标地址互不串台', urls.some((u) => /l1\.html/.test(u)) && urls.some((u) => /l2\.html/.test(u)), urls.join(' , '));
    for (const t of fresh) await b.call('ui.close_tab', { tab: t.id });
    await b.call('ui.close_tab', { tab: s1 });
    await b.call('ui.close_tab', { tab: s2 });
  }

  // 同一手势连开两次 —— 用户报的"点一下开两个一样的页面"。
  //
  // 判据两层：页面自己看得到"第二次返回 null"（transient activation 被消费掉的
  // 对外表现），而我们这边**只许多出一页**（可见结果）。
  console.log('\n[DUP] 同一手势里第二次打开必须被丢掉');
  {
    const src = unwrap(await b.call('ui.new_tab', { url: `${HOST}/twice.html` })).tab;
    await sleep(2000);
    const before = (await listTabs(b)).map((t) => t.id);
    const act = await clickGo(b, src, '连开两次');
    check('DUP 点击成功返回', act && act.success !== false, JSON.stringify(act));
    const d = unwrap(await b.call('ui.evaluate', { tab: src, js: 'String(window.__diag || "")' }));
    const text = String(d && d.value);
    console.log('  页面 diag: ' + text);
    check('DUP ★ 第一次拿到窗口', /a:true/.test(text), text);
    check('DUP ★ 第二次被丢掉（返回 null，= 没有用户手势了）', /b:false/.test(text), text);
    await sleep(1500);
    const fresh = (await listTabs(b)).filter((t) => before.indexOf(t.id) < 0);
    check('DUP ★ 整次点击只多出一页', fresh.length === 1, '新增 ' + fresh.length + ' 页');
    for (const t of fresh) await b.call('ui.close_tab', { tab: t.id });
    await b.call('ui.close_tab', { tab: src });
  }

  // 与百度右侧热搜组件同构的双路径打开：父级 click handler 先 window.open(url)，
  // 随后子级 <a target=_blank> 执行默认导航。不能靠 URL 全局去重，否则真正的
  // 第二次点击同一链接也会被误吞；这里只消费同一次用户激活的第二条打开请求。
  console.log('\n[BUBBLE-DUP] 父级脚本打开 + 子级 target=_blank 默认打开只能产生一页');
  {
    const src = unwrap(await b.call('ui.new_tab', { url: `${HOST}/bubble-twice.html` })).tab;
    await sleep(2000);
    const tree = unwrap(await b.call('ui.get_tree', { tab: src, subset: 'interactive' }));
    const linkId = findClickable(tree && tree.tree, '模拟百度热搜项');
    check('BUBBLE-DUP 找到嵌套热搜链接', !!linkId, String(linkId));
    const before = (await listTabs(b)).map((t) => t.id);
    const act = linkId ? await b.call('ui.act', { tab: src, action: 'click', target: linkId }) : null;
    check('BUBBLE-DUP 点击成功返回', !!(act && unwrap(act).success !== false), JSON.stringify(unwrap(act)));
    await sleep(1800);
    const fresh = (await listTabs(b)).filter((t) => !before.includes(t.id));
    check('BUBBLE-DUP 同一次事件只新增一个标签', fresh.length === 1,
      '新增 ' + fresh.length + ' 页：' + fresh.map(t => t.url).join(' | '));
    if (fresh[0]) {
      const landed = await waitUrl(b, fresh[0].id, /small\.html/);
      check('BUBBLE-DUP 新标签只导航一次到目标页', /small\.html/.test(String(landed)), String(landed));
    }
    for (const t of fresh) await b.call('ui.close_tab', { tab: t.id });
    await b.call('ui.close_tab', { tab: src });
  }

  // ---------------------------------------------------------------- verdict
  console.log(`\n==== PASS=${PASS} FAIL=${FAIL} ====`);
  if (FAIL) {
    console.log('\n失败明细：');
    for (const f of fails) console.log('  - ' + f);
  }
  b.close();
  server.close();
  crossServer.close();
  guard.killChild(child);
  await sleep(300);
  process.exit(FAIL > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('ERR', e && e.message, e && e.stack);
  guard.killAll();
  process.exit(1);
});
