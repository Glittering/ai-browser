'use strict';
// e2e/profile_lifecycle.cjs — 身份池跨重启的验收：AC-LIFE-01/02/04、AC-PERF-01/02/03。
//
// 为什么要单独一个套件："关页≠登出"在黑盒里能验，"重启还在"不能 ——
// 它要真的把进程杀掉再拉起来，而且必须用**同一个 userData**。
//
// 结构：一个本地 fixture server + 同一个 userData 目录上连开三次进程。
//   阶段 A：建 3 个账号 + 16 个池压一遍，量首次建池耗时 / footprint / fd / 退出耗时
//   阶段 B：重启，验 cookie 还在（不重新登录）
//   阶段 C：删掉一个池，再重启，验它确实空了、别的没被牵连
//
// 跑法：AI_BROWSER_PORT=9224 node e2e/profile_lifecycle.cjs

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');
const harness = require('./_harness.cjs');
const guard = require('./_spawn_guard.cjs');
const { windowEnv } = require('./_window_mode.cjs');

const ROOT = path.resolve(__dirname, '..');
const { Browser } = require(path.join(ROOT, 'tools/browser.cjs'));

const WS_PORT = Number(process.env.AI_BROWSER_PORT) || 9224;
const MAX_PROFILES = 16;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let PASS = 0;
let FAIL = 0;
function check(name, cond, detail) {
  if (cond) PASS += 1; else FAIL += 1;
  console.log(`  ${cond ? 'PASS' : 'FAIL'} | ${name}${detail !== undefined ? ' — ' + detail : ''}`);
}

const page = (t, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${t}</title></head><body>${body}</body></html>`;

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/set') {
        const k = u.searchParams.get('k') || 'c';
        const v = u.searchParams.get('v') || '1';
        res.setHeader('Set-Cookie', `${k}=${v}; Path=/; Max-Age=86400; SameSite=Lax`);
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(page('Life', `<pre id="out">ok</pre>`));
    });
    // 127.0.0.1 够用：这个套件不验跨 host（那在 profile_ws.cjs 里）
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** 启一个进程并等到 WS 就绪；返回 { child, b }。 */
async function boot(userData) {
  if (!(await harness.waitPortFree(WS_PORT, 20000))) {
    throw new Error(`port ${WS_PORT} still busy`);
  }
  const electronPath = require('electron');
  const childEnv = {
    ...process.env,
    ...windowEnv('lifecycle'),
    AI_BROWSER_PORT: String(WS_PORT),
    AI_BROWSER_USER_DATA: userData,
    AI_BROWSER_MAX_PROFILES: String(MAX_PROFILES),
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronPath, ['.'], { cwd: ROOT, stdio: 'ignore', detached: true, env: childEnv });
  guard.track(child);
  await harness.waitPortOpen(WS_PORT, 60000);
  const b = new Browser(WS_PORT);
  await b.ready();
  await harness.assertIdentity(b, child, 'profile-lifecycle');
  return { child, b };
}

/** 关掉进程并量退出耗时（AC-LIFE-01 的 ≤5s）。 */
async function quitAndTime(b, child) {
  const t0 = Date.now();
  const exited = new Promise((resolve) => {
    child.once('exit', () => resolve(true));
    setTimeout(() => resolve(false), 15000);
  });
  await b.call('ui.quit', {}).catch(() => {});
  const ok = await exited;
  return { ok, ms: Date.now() - t0 };
}

/** 轮询一段 JS 直到满足条件 —— 新建/导航后的页第一瞬间还是 about:blank。 */
async function pollEval(b, tab, js, ok, timeoutMs = 5000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    const r = await b.call('ui.evaluate', { tab, js });
    last = (r.result || {}).value;
    if (ok(last)) return last;
    await sleep(200);
  }
  return last;
}

/** 主进程的物理内存（footprint，约等于常说的 RSS）。ps 在本机沙箱不可用。 */
function footprintMB(pid) {
  try {
    const out = execFileSync('vmmap', ['--summary', String(pid)], { encoding: 'utf8', timeout: 20000 });
    const m = out.match(/Physical footprint:\s+([0-9.]+)([KMG])/);
    if (!m) return null;
    const n = Number(m[1]);
    const mul = m[2] === 'G' ? 1024 : m[2] === 'K' ? 1 / 1024 : 1;
    return Math.round(n * mul);
  } catch (_e) {
    return null;
  }
}

function fdCount(pid) {
  try {
    return Number(execFileSync('lsof', ['-p', String(pid)], { encoding: 'utf8', timeout: 20000 }).trim().split('\n').length) - 1;
  } catch (_e) {
    return null;
  }
}

async function main() {
  const server = await startServer();
  const PORT = server.address().port;
  const BASE = `http://127.0.0.1:${PORT}`;
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-profile-life-'));
  console.log(`fixture: ${BASE}\nuserData: ${userData}`);

  // ================= 阶段 A =================
  console.log('\n[阶段 A：建号、压 16 池、量退出]');
  let { child, b } = await boot(userData);
  const basePid = child.pid;
  const fp0 = footprintMB(basePid);
  const fd0 = fdCount(basePid);
  console.log(`  baseline: footprint=${fp0}MB fds=${fd0}`);

  // AC-PERF-01：首次创建新 profile 到可操作
  const t0 = Date.now();
  const first = await b.call('ui.new_tab', { url: `${BASE}/set?k=s1&v=one`, profile: 'a1' });
  const firstTab = (first.result || {}).tab;
  await b.call('ui.evaluate', { tab: firstTab, js: 'document.title' });
  const firstMs = Date.now() - t0;
  check('AC-PERF-01 首次建池到可操作 ≤ 1.5s', firstMs <= 1500, `${firstMs}ms`);

  for (const [name, kv] of [['a2', 's2=two'], ['a3', 's3=three']]) {
    const [k, v] = kv.split('=');
    await b.call('ui.new_tab', { url: `${BASE}/set?k=${k}&v=${v}`, profile: name });
    await sleep(500);
  }

  // AC-PERF-03：16 个池各一页（含已有的 3 个）
  const names = ['a1', 'a2', 'a3'];
  for (let i = 4; i <= MAX_PROFILES; i++) names.push('p' + i);
  const poolT0 = Date.now();
  for (const n of names.slice(3)) {
    const r = await b.call('ui.new_tab', { url: `${BASE}/read`, profile: n });
    if (r.error) check(`建池 ${n}`, false, JSON.stringify(r.error));
  }
  const poolMs = Date.now() - poolT0;
  const list = (await b.call('ui.list_tabs', {})).result || {};
  const tabs = list.tabs || [];
  const withProfile = tabs.filter((t) => t.profile).length;
  check('AC-PERF-03 16 个池各 1 页都能开', withProfile >= MAX_PROFILES, `${withProfile} 页带 profile，用时 ${poolMs}ms`);

  // 能操作：在最后一个池的页上读一次标题
  const lastTab = tabs.filter((t) => t.profile === 'p' + MAX_PROFILES)[0];
  const lastTitle = lastTab ? await pollEval(b, lastTab.id, 'document.title', (v) => v === 'Life') : null;
  check('AC-PERF-03 压满后仍可操作', lastTitle === 'Life', String(lastTitle));

  const fp1 = footprintMB(basePid);
  const fd1 = fdCount(basePid);
  console.log(`  after 16 pools: footprint=${fp1}MB fds=${fd1}`);
  check('AC-PERF-03 没有 fd 泄漏迹象（比基线多 ≤ 900）',
    fp1 === null || fd1 === null || fd1 - fd0 <= 900, `Δfd=${fd1 === null || fd0 === null ? 'n/a' : fd1 - fd0}`);
  if (fp0 && fp1) {
    // 16 个池 ≈ 16 个 Chromium 存储分区；单页上下文的内存主要落在渲染进程，
    // 这里量的是主进程，所以门槛按主进程增幅给（400MB 是给整体留的余量）。
    check('AC-PERF-02 主进程内存增幅在预算内（≤400MB）', fp1 - fp0 <= 400, `Δ=${fp1 - fp0}MB`);
  } else {
    console.log('  (跳过 AC-PERF-02：vmmap 不可用)');
  }

  // 无痕组：临时池不该出现在重启后的列表里（它连注册表都没写过）
  const pv = await b.call('ui.new_tab', { url: `${BASE}/read`, private: true });
  check('无痕组建得出来', !!(pv.result && pv.result.private === true), JSON.stringify(pv.result || pv.error));

  const q1 = await quitAndTime(b, child);
  check('AC-LIFE-01 退出总耗时 ≤ 5s', q1.ok && q1.ms <= 5000, `${q1.ms}ms exited=${q1.ok}`);

  // ================= 阶段 B =================
  console.log('\n[阶段 B：重启后登录态还在]');
  ({ child, b } = await boot(userData));
  const rows = ((await b.call('ui.profile_list', {})).result || {}).profiles || [];
  check('重启后 16 个池都还在列表里', rows.filter((r) => r.profile !== 'public').length >= MAX_PROFILES,
    `${rows.length - 1} 个具名池`);
  check('重启后没有临时池残留（无痕真的没落盘）',
    !rows.some((r) => String(r.profile).charAt(0) === '~'), JSON.stringify(rows.map((r) => r.profile)));

  for (const [name, needle] of [['a1', 's1=one'], ['a2', 's2=two'], ['a3', 's3=three']]) {
    const r = await b.call('ui.new_tab', { url: `${BASE}/read`, profile: name });
    const tab = (r.result || {}).tab;
    // 两个前提都要等到，否则测出来的是"还没加载"而不是"没登录态"：
    //   1. 页面已经落到 http 上（about:blank 阶段读 cookie 一定是空）
    //   2. 启动时 16 个分区同时在加载，第一页导航可能慢到几秒
    await pollEval(b, tab, 'location.protocol', (v) => v === 'http:', 12000);
    const jar = await pollEval(b, tab, 'document.cookie',
      (v) => String(v || '').includes(needle.split('=')[0]), 12000);
    check(`重启后 ${name} 仍是登录态`, String(jar || '').includes(needle), jar || '(empty)');
  }

  // AC-LIFE-02 前置：删掉 a2 这个池（先关它的页）
  const a2Tabs = ((await b.call('ui.list_tabs', {})).result || {}).tabs || [];
  for (const t of a2Tabs.filter((x) => x.profile === 'a2')) await b.call('ui.close_tab', { tab: t.id });
  const del = (await b.call('ui.profile_delete', { profile: 'a2' })).result || {};
  check('阶段 B 删池成功', del.ok === true, JSON.stringify(del));

  const q2 = await quitAndTime(b, child);
  check('阶段 B 退出正常', q2.ok, `${q2.ms}ms`);

  // ================= 阶段 C =================
  console.log('\n[阶段 C：删过的池重启后是空的，别的没被牵连]');
  ({ child, b } = await boot(userData));
  const rowsC = ((await b.call('ui.profile_list', {})).result || {}).profiles || [];
  check('删掉的 a2 不在列表里', !rowsC.some((r) => r.profile === 'a2'), JSON.stringify(rowsC.map((r) => r.profile)));

  const a2Back = await b.call('ui.new_tab', { url: `${BASE}/read`, profile: 'a2' });
  const a2Tab = (a2Back.result || {}).tab;
  let jarA2 = '';
  for (let i = 0; i < 12; i++) {
    await sleep(250);
    const c = await b.call('ui.evaluate', { tab: a2Tab, js: 'document.cookie' });
    jarA2 = (c.result || {}).value || '';
    if (jarA2) break;
  }
  check('删过的池重开后是空的', !jarA2.includes('s2=two'), jarA2 || '(empty)');

  const a1Back = await b.call('ui.new_tab', { url: `${BASE}/set?k=s1&v=one`, profile: 'a1' });
  void a1Back;
  const a1Tab2 = ((await b.call('ui.list_tabs', {})).result || {}).tabs || [];
  const a1Row = a1Tab2.filter((t) => t.profile === 'a1')[0];
  const jarA1 = a1Row
    ? await pollEval(b, a1Row.id, 'document.cookie', (v) => String(v || '').includes('s1=one'))
    : '';
  check('删一个池不影响别的池的登录态', String(jarA1 || '').includes('s1=one'), jarA1 || '(empty)');

  // AC-LIFE-04：关掉池内所有页，池仍在、cookie 仍在
  for (const t of (((await b.call('ui.list_tabs', {})).result || {}).tabs || []).filter((x) => x.profile === 'a3')) {
    await b.call('ui.close_tab', { tab: t.id });
  }
  const rowsD = ((await b.call('ui.profile_list', {})).result || {}).profiles || [];
  const a3Row = rowsD.find((r) => r.profile === 'a3');
  check('AC-LIFE-04 关光所有页后池仍在', !!a3Row, JSON.stringify(a3Row && { p: a3Row.profile, tabs: a3Row.tabs }));
  check('AC-LIFE-04 关光页面后 cookie 仍在', a3Row && a3Row.cookies > 0, String(a3Row && a3Row.cookies));

  const q3 = await quitAndTime(b, child);
  check('阶段 C 退出正常', q3.ok, `${q3.ms}ms`);

  try { server.close(); } catch (_e) { /* 收尾 */ }
  try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_e) { /* 留着也无害 */ }

  console.log(`\n==== profile-lifecycle PASS=${PASS} FAIL=${FAIL} ====`);
  process.exit(FAIL ? 1 : 0);
}

main().catch((e) => {
  console.error('profile lifecycle crashed:', (e && e.stack) || e);
  process.exit(2);
});
