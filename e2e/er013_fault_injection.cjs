'use strict';
// e2e/er013_fault_injection.cjs — ER-013: preload DOM-context + AX frame-enumeration
// fault injection, observed **only** through the public WS API on a real Electron app.
//
// Both faults are active at the same time in the child process (env-gated, see
// src/shared/test_faults.cjs). What is proven:
//
//   1) default ui.get_tree → extractTree succeeds (real tree with the fixture
//      heading) while the preload DOM-context collector fails:
//        context.sources.tree.status              === 'complete'
//        context.sources.dom_context.status       === 'failed'
//        context.sources.dom_context.reason_code  === 'bridge_read_error'
//        context.read_ok                          === false                  (legacy)
//        context.read_error                       === 'context-read-failed'  (legacy)
//        the injected private error string never appears in the public payload.
//
//   2) ui.get_tree {ax:true} → the real AX tree survives; the DOM supplement comes
//      from the deliberately **uninjected** ai:context channel, while frame
//      enumeration fails inside PageManager._readOopifFrames:
//        context.sources.tree.source              === 'ax' / status 'complete'
//        context.sources.ax_context.status        === 'complete'
//        context.sources.dom_context.status       === 'complete'
//        context.frame_hints.enumeration_status   === 'enumeration_failed'
//        context.frame_hints.read_status          === 'failed'
//        context.frame_hints.frames_enumerated    === null
//        context.frame_hints.frames_read          === 0
//
// The runner never inspects PageManager / preload internals / CDP — assertions use
// only ui.new_tab, ui.get_tree and ui.close_tab.
//
// Run:  AI_BROWSER_PORT=9261 node e2e/er013_fault_injection.cjs
//
// Notes:
//   · the port must be free; the suite refuses to talk to a foreign instance
//     (harness.assertIdentity exits 4 when the server pid ≠ spawned child pid);
//   · it spawns its own hidden-mode Electron with an isolated userData dir, which
//     is intentionally **preserved** (exact path printed) for post-mortem.

const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const harness = require('./_harness.cjs');
const { windowEnv } = require('./_window_mode.cjs');
const guard = require('./_spawn_guard.cjs');
const testFaults = require('../src/shared/test_faults.cjs');

const ROOT = path.resolve(__dirname, '..');
const { Browser } = require(path.join(ROOT, 'tools/browser.cjs'));

const WS_PORT = Number(process.env.AI_BROWSER_PORT) || 9261;
const USER_DATA = path.join(os.tmpdir(), `ai-browser-er013-${WS_PORT}-${process.pid}`);

const FIXTURE_TITLE = 'ER-013 Fault Fixture';
const FIXTURE_HEADING = 'ER-013 Fault Fixture Heading';
const FIXTURE_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>${FIXTURE_TITLE}</title></head>
<body>
  <h1 id="er013-heading">${FIXTURE_HEADING}</h1>
  <input id="er013-input" placeholder="ER-013 input">
  <p>deterministic fixture for ER-013 fault injection</p>
</body></html>`;

// 与 src/preload/bridge.cjs 注入的那条是同一个常量（单一来源在 shared 模块）。
const DOM_FAULT_MESSAGE = testFaults.TEST_FAULT_MESSAGES.AI_BROWSER_TEST_FAIL_DOM_CONTEXT;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(FIXTURE_PAGE);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** 树 → 扁平节点数组（DOM 树与 AX 树都是 { id, role, label, children } 形状）。 */
function walk(node, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, out)); return out; }
  out.push(node);
  if (node.children) walk(node.children, out);
  return out;
}

let PASS = 0;
let FAIL = 0;
const check = (name, cond, detail) => {
  cond ? PASS++ : FAIL++;
  console.log(`  ${cond ? 'PASS' : 'FAIL'} | ${name}${detail !== undefined ? ' — ' + detail : ''}`);
};

/**
 * 反复调用公开 ui.get_tree，直到 pred(result) 成立或超时。
 * 返回最后一次的 result（供断言把失败细节打出来），绝不返回内部对象。
 */
async function pollGetTree(browser, params, pred, timeoutMs) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    const raw = await browser.call('ui.get_tree', params);
    last = (raw && raw.result) || null;
    if (last && pred(last)) return last;
    await sleep(500);
  }
  return last;
}

async function main() {
  const server = await startServer();
  const pageUrl = `http://127.0.0.1:${server.address().port}/`;
  let browser = null;
  let child = null;
  try {
    // 只认自己拉起的实例：端口必须真空闲，而不是"探一次没通就当空闲"。
    if (!(await harness.waitPortFree(WS_PORT, 15000))) {
      console.error('!! port ' + WS_PORT + ' is busy — pick another AI_BROWSER_PORT or free it');
      process.exitCode = 3;
      return;
    }

    const electronPath = require('electron');
    const childEnv = {
      ...process.env,
      ...windowEnv('er013_fault_injection'), // 不在 VISIBLE 名单 → hidden 模式
      NODE_ENV: 'test',
      AI_BROWSER_ENABLE_TEST_FAULTS: '1',
      AI_BROWSER_TEST_FAIL_DOM_CONTEXT: '1',
      AI_BROWSER_TEST_FAIL_AX_FRAME_ENUMERATION: '1',
      AI_BROWSER_PORT: String(WS_PORT),
      AI_BROWSER_USER_DATA: USER_DATA,
    };
    // ELECTRON_RUN_AS_NODE 会让 Electron 以纯 Node 启动：不起窗口、不监听 WS。
    delete childEnv.ELECTRON_RUN_AS_NODE;

    console.log('spawn electron', electronPath, 'port', WS_PORT);
    console.log('userData (preserved):', USER_DATA);
    child = spawn(electronPath, ['.'], {
      cwd: ROOT,
      stdio: 'ignore',
      detached: true,
      env: childEnv,
    });
    guard.track(child);

    await harness.waitPortOpen(WS_PORT, 60000);
    browser = new Browser(WS_PORT);
    await browser.ready();

    // 身份先行：连错实例时 assertIdentity 直接 exit(4)，绝不继续在别人的进程上测。
    const info = await browser.call('ui.server_info', {});
    const serverInfo = (info && info.result) || null;
    check('identity: ui.server_info reachable', !!serverInfo, serverInfo ? 'pid=' + serverInfo.pid : JSON.stringify(info));
    check('identity: server pid === spawned child pid', !!serverInfo && serverInfo.pid === child.pid,
      `child=${child.pid} server=${serverInfo && serverInfo.pid}`);
    await harness.assertIdentity(browser, child, 'er013_fault_injection');

    // ---------------- 公共 API：打开 fixture 页 ----------------
    const opened = await browser.call('ui.new_tab', { url: pageUrl });
    const tab = opened && opened.result && opened.result.tab;
    check('ui.new_tab: fixture tab opened', typeof tab === 'number', JSON.stringify((opened && (opened.result || opened.error)) || null));
    if (typeof tab !== 'number') return;

    // ---------------- 默认 DOM 读法 ----------------
    const dom = await pollGetTree(
      browser, { tab },
      (res) => walk(res.tree).some((n) => n.id === 'er013-heading'),
      20000
    ) || {};
    const domTree = dom.tree || null;
    const domCtx = dom.context || {};
    const domSources = domCtx.sources || {};
    const domHeading = walk(domTree).find((n) => n.id === 'er013-heading');

    check('DOM: real non-empty tree returned', !!domTree && walk(domTree).length > 1,
      walk(domTree).length + ' nodes');
    check('DOM: tree is not the fixed fallback placeholder',
      !!domTree && domTree.label !== '[error: tree extraction failed]',
      JSON.stringify(domTree && domTree.label));
    check('DOM: fixture heading present in tree',
      !!domHeading && String(domHeading.label || '').includes('ER-013'),
      JSON.stringify(domHeading && domHeading.label));
    check('DOM: sources.tree.status=complete',
      !!(domSources.tree && domSources.tree.status === 'complete'), JSON.stringify(domSources.tree || null));
    check('DOM: sources.dom_context.status=failed',
      !!(domSources.dom_context && domSources.dom_context.status === 'failed'), JSON.stringify(domSources.dom_context || null));
    check('DOM: sources.dom_context.reason_code=bridge_read_error',
      !!(domSources.dom_context && domSources.dom_context.reason_code === 'bridge_read_error'),
      JSON.stringify(domSources.dom_context || null));
    if (Object.prototype.hasOwnProperty.call(domCtx, 'read_ok')) {
      check('DOM: legacy read_ok=false', domCtx.read_ok === false, JSON.stringify(domCtx.read_ok));
      check('DOM: legacy read_error=context-read-failed',
        domCtx.read_error === 'context-read-failed', JSON.stringify(domCtx.read_error));
    } else {
      console.log('  NOTE | DOM: legacy read_ok/read_error absent — projection skipped, not asserted');
    }
    check('DOM: injected private error string absent from public payload',
      JSON.stringify(dom).indexOf(DOM_FAULT_MESSAGE) < 0, 'needle=' + JSON.stringify(DOM_FAULT_MESSAGE));

    // ---------------- AX 读法（真实 getTreeViaAx → _finishAxTree） ----------------
    const ax = await pollGetTree(
      browser, { tab, ax: true },
      (res) => JSON.stringify(res.tree || null).includes('ER-013'),
      20000
    ) || {};
    const axTree = ax.tree || null;
    const axCtx = ax.context || {};
    const axSources = axCtx.sources || {};
    const hints = axCtx.frame_hints || {};

    check('AX: real non-empty AX tree preserved', !!axTree && walk(axTree).length > 1,
      walk(axTree).length + ' nodes');
    check('AX: fixture heading text present in AX tree',
      JSON.stringify(axTree).indexOf('ER-013') >= 0, 'heading=' + JSON.stringify(FIXTURE_HEADING));
    check('AX: sources.tree.source=ax & status=complete',
      !!(axSources.tree && axSources.tree.source === 'ax' && axSources.tree.status === 'complete'),
      JSON.stringify(axSources.tree || null));
    check('AX: sources.ax_context.status=complete',
      !!(axSources.ax_context && axSources.ax_context.status === 'complete'),
      JSON.stringify(axSources.ax_context || null));
    check('AX: sources.dom_context.status=complete (ai:context was NOT injected)',
      !!(axSources.dom_context && axSources.dom_context.status === 'complete'),
      JSON.stringify(axSources.dom_context || null));
    check('AX: frame_hints.enumeration_status=enumeration_failed',
      hints.enumeration_status === 'enumeration_failed', JSON.stringify(hints.enumeration_status));
    check('AX: frame_hints.read_status=failed', hints.read_status === 'failed', JSON.stringify(hints.read_status));
    check('AX: frame_hints.frames_enumerated=null', hints.frames_enumerated === null, JSON.stringify(hints.frames_enumerated));
    check('AX: frame_hints.frames_read=0', hints.frames_read === 0, JSON.stringify(hints.frames_read));

    // ---------------- 收尾（只经公共 API 关掉自己开的 tab） ----------------
    const closed = await browser.call('ui.close_tab', { tab });
    check('ui.close_tab: fixture tab closed', !!(closed && closed.result),
      JSON.stringify((closed && (closed.result || closed.error)) || null));
  } catch (e) {
    check('runner completed without throwing', false, (e && e.message) || String(e));
    console.error(e && e.stack);
  } finally {
    clearTimeout(hardTimeout);
    // 只回收本脚本 spawn 的进程组（guard 用 -pid / taskkill /T），不碰别的实例。
    if (child) { try { guard.killChild(child); } catch {} }
    try { if (browser) browser.close(); } catch {}
    try { if (server.closeAllConnections) server.closeAllConnections(); } catch {}
    try { server.close(); } catch {}
    console.log(`\n==== ER-013 PASS=${PASS} FAIL=${FAIL} ====`);
    console.log('userData kept for post-mortem:', USER_DATA);
    // 保留早先设置的退出码（例如端口被占 = 3），否则按断言结果给 1/0。
    process.exitCode = process.exitCode || (FAIL ? 1 : 0);
  }
}

// 全局硬超时：卡住也必须失败退出并回收进程，而不是挂着占端口。
const hardTimeout = setTimeout(() => {
  console.error('er013 TIMEOUT — fail closed');
  console.log(`\n==== ER-013 PASS=${PASS} FAIL=${FAIL + 1} ====`);
  console.log('userData kept for post-mortem:', USER_DATA);
  try { guard.killAll(); } catch {}
  process.exit(2);
}, 180000);

main().catch((e) => {
  console.error('er013 error:', (e && e.stack) || e);
  process.exit(2);
});
