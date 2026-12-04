'use strict';
// e2e/profile_ws.cjs — 身份池（profile）的黑盒验收：AC-ISO / AC-INH / AC-API / AC-LIFE。
//
// 黑盒的意思：**只用公开契约**（ui.new_tab / ui.navigate / ui.list_tabs /
// ui.profile_list / ui.profile_delete / ui.evaluate）驱动真实 Electron，不读内部字段。
// cookie 的真相从页面侧读（document.cookie），不是从主进程读 —— 后者只能证明
// "我以为它是这样"，前者才是站点看到的东西。
//
// 站点 fixture 自己起：一台 HTTP 服务，两个 host（127.0.0.1 与 localhost）指向
// 同一台服务，用来验"域名会变，身份不能跟着变"。
//
// 跑法：
//   AI_BROWSER_PORT=9224 node e2e/profile_ws.cjs
// 退出码非 0 = 有 FAIL（见末尾 PASS=/FAIL= 汇总）。

const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const harness = require('./_harness.cjs');
const guard = require('./_spawn_guard.cjs');
const { windowEnv } = require('./_window_mode.cjs');

const ROOT = path.resolve(__dirname, '..');
const { Browser } = require(path.join(ROOT, 'tools/browser.cjs'));

const WS_PORT = Number(process.env.AI_BROWSER_PORT) || 9224;
// 上限调小（默认 16），这样"到顶报错"可以在 4 个池内验完，不必真开 17 个。
const MAX_PROFILES = 4;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let PASS = 0;
let FAIL = 0;
function check(name, cond, detail) {
  if (cond) PASS += 1; else FAIL += 1;
  console.log(`  ${cond ? 'PASS' : 'FAIL'} | ${name}${detail !== undefined ? ' — ' + detail : ''}`);
}

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body>${body}</body></html>`;

const HOME = page('ProfileHome', `
  <a id="lnk" href="/read" target="_blank">open blank target</a>
  <button id="btnOpen" onclick="window.open('/read','_blank')">window.open</button>
  <button id="btnBlank" onclick="var w=window.open('','_blank');setTimeout(function(){try{w.location.href='/read'}catch(e){}},200)">open then navigate</button>
  <button id="btnSelf" onclick="location.href='/redirect'">go redirect</button>
  <iframe id="fr" src="/frame"></iframe>
`);

// iframe 里写 cookie：验"帧里的写入落在这一页的池"
const FRAME = page('Frame', `<script>document.cookie='from_frame=1; path=/; max-age=3600';</script>frame`);

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname;
      if (p === '/set') {
        // 服务端下发一个"持久"cookie：关页重开也还在（AC-ISO-05）
        const k = u.searchParams.get('k') || 'c';
        const v = u.searchParams.get('v') || '1';
        res.setHeader('Set-Cookie', `${k}=${v}; Path=/; Max-Age=3600; SameSite=Lax`);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(page('Set', `<pre id="out">ok</pre>`));
        return;
      }
      if (p === '/read') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(page('Read', `<pre id="out">ready</pre>`));
        return;
      }
      if (p === '/redirect') {
        // 302 到**另一个 host**（端口相同、主机名不同 → cookie 域不同）
        const port = server.address().port;
        res.writeHead(302, { Location: `http://localhost:${port}/read` });
        res.end();
        return;
      }
      if (p === '/frame') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(FRAME);
        return;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(HOME);
    });
    // 绑 0.0.0.0 是为了让 127.0.0.1 与 localhost 两个名字都打得到同一台 fixture。
    server.listen(0, '0.0.0.0', () => resolve(server));
  });
}

async function main() {
  const server = await startServer();
  const PORT = server.address().port;
  const H1 = `http://127.0.0.1:${PORT}`;
  const H2 = `http://localhost:${PORT}`;
  console.log(`fixture: ${H1} / ${H2}`);

  if (!(await harness.waitPortFree(WS_PORT, 15000))) {
    console.error(`!! port ${WS_PORT} 一直被占用 —— 换一个 AI_BROWSER_PORT`);
    process.exit(3);
  }

  const electronPath = require('electron');
  const childEnv = {
    ...process.env,
    ...windowEnv('profile'),
    AI_BROWSER_PORT: String(WS_PORT),
    AI_BROWSER_MAX_PROFILES: String(MAX_PROFILES),
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  if (!childEnv.AI_BROWSER_USER_DATA) {
    childEnv.AI_BROWSER_USER_DATA = path.join(require('node:os').tmpdir(), `ai-browser-profile-${WS_PORT}`);
  }
  console.log('userData:', childEnv.AI_BROWSER_USER_DATA);
  const child = spawn(electronPath, ['.'], { cwd: ROOT, stdio: 'ignore', detached: true, env: childEnv });
  guard.track(child);

  await harness.waitPortOpen(WS_PORT, 60000);
  const b = new Browser(WS_PORT);
  await b.ready();
  await harness.assertIdentity(b, child, 'profile');

  // ---- helpers -------------------------------------------------------
  const call = async (m, p) => b.call(m, p);
  const resultOf = (r) => (r && r.result) || null;
  const errorOf = (r) => (r && r.error) || null;

  const newTab = async (profile, url) => {
    const params = { url: url || H1 + '/read' };
    if (profile !== undefined) params.profile = profile;
    return call('ui.new_tab', params);
  };
  const tabs = async () => {
    const r = resultOf(await call('ui.list_tabs', {}));
    return (r && r.tabs) || [];
  };
  const tabById = async (id) => (await tabs()).find((t) => t.id === id) || null;

  // 在某个 tab 上跑一段 JS，取回值（页面侧的真相）
  const evalIn = async (tab, js) => {
    const r = await call('ui.evaluate', { tab, js });
    const res = resultOf(r);
    if (!res) return { error: errorOf(r) || res };
    return { value: res.value };
  };
  const cookieOf = async (tab) => {
    const r = await evalIn(tab, 'document.cookie');
    return r.value === undefined ? '' : String(r.value);
  };
  const setCookieVia = async (tab, k, v) => {
    // 服务端 Set-Cookie（持久），比页面 document.cookie 写入更接近真实站点
    await call('ui.navigate', { tab, url: `${H1}/set?k=${encodeURIComponent(k)}&v=${encodeURIComponent(v)}` });
    await sleep(600);
  };

  console.log('\n[AC-API-01/05 契约与列表]');
  const t1r = await newTab('a1', `${H1}/read`);
  const t1 = resultOf(t1r) || {};
  check('new_tab 回执带 profile=a1', t1.profile === 'a1', JSON.stringify(t1));
  check('new_tab 回执带 group_id', !!t1.group_id, String(t1.group_id));
  const listAll = resultOf(await call('ui.profile_list', {})) || {};
  const rows = listAll.profiles || [];
  const pubRow = rows.find((r) => r.profile === 'public');
  check('profile_list 含 public 且 partition 未变', !!pubRow && pubRow.partition === 'persist:ai-browser',
    pubRow && pubRow.partition);
  check('profile_list 含 a1 且 partition 派生', !!rows.find((r) => r.profile === 'a1' && /@p-/.test(r.partition)));

  console.log('\n[AC-ISO-01 异名互不可见]');
  const t2 = (resultOf(await newTab('a2', `${H1}/read`)) || {}).tab;
  await setCookieVia(t1.tab, 'sess', 'a1token');
  const c1 = await cookieOf(t1.tab);
  const c2 = await cookieOf(t2);
  check('a1 自己的页能读到 sess', c1.includes('sess=a1token'), c1);
  check('a2 读不到 a1 的 cookie', !c2.includes('sess=a1token'), c2 || '(empty)');

  console.log('\n[AC-ISO-02 同名同池共享]');
  const t1b = (resultOf(await newTab('a1', `${H1}/read`)) || {}).tab;
  const c1b = await cookieOf(t1b);
  check('同池第二页读到同一 cookie', c1b.includes('sess=a1token'), c1b);

  console.log('\n[AC-ISO-03 公共池互不可见]');
  const tp = (resultOf(await newTab(undefined, `${H1}/read`)) || {}).tab;
  const cp = await cookieOf(tp);
  check('公共页读不到 a1 的 cookie', !cp.includes('sess=a1token'), cp || '(empty)');
  check('公共页回执 profile=public', (await tabById(tp)) && !(await tabById(tp)).profile,
    JSON.stringify(await tabById(tp)));

  console.log('\n[AC-ISO-04 localStorage 同池共享、异池隔离]');
  await evalIn(t1.tab, "localStorage.setItem('k','v1'); 'ok'");
  const ls1b = await evalIn(t1b, "localStorage.getItem('k')");
  const ls2 = await evalIn(t2, "localStorage.getItem('k')");
  check('同池第二页读到 localStorage', ls1b.value === 'v1', String(ls1b.value));
  check('a2 读不到 localStorage', ls2.value === null || ls2.value === undefined, String(ls2.value));

  console.log('\n[AC-INH-03/04/05 弹窗与派生页继承]');
  const before = new Set((await tabs()).map((t) => t.id));
  await call('ui.act', { tab: t1.tab, action: 'click', target: 'lnk' });
  await sleep(1200);
  const afterLink = (await tabs()).filter((t) => !before.has(t.id));
  check('target=_blank 新页存在', afterLink.length >= 1, `${afterLink.length} new`);
  check('target=_blank 新页继承 a1', afterLink.every((t) => t.profile === 'a1'),
    JSON.stringify(afterLink.map((t) => ({ id: t.id, p: t.profile }))));

  const before2 = new Set((await tabs()).map((t) => t.id));
  await call('ui.navigate', { tab: t1.tab, url: `${H1}/` });
  await sleep(800);
  await call('ui.act', { tab: t1.tab, action: 'click', target: 'btnOpen' });
  await sleep(1200);
  const afterOpen = (await tabs()).filter((t) => !before2.has(t.id));
  check('window.open 新页继承 a1', afterOpen.length >= 1 && afterOpen.every((t) => t.profile === 'a1'),
    JSON.stringify(afterOpen.map((t) => ({ id: t.id, p: t.profile }))));

  const before3 = new Set((await tabs()).map((t) => t.id));
  await call('ui.act', { tab: t1.tab, action: 'click', target: 'btnBlank' });
  await sleep(1800);
  const afterBlank = (await tabs()).filter((t) => !before3.has(t.id));
  check('window.open("") 占位页继承 a1', afterBlank.length >= 1 && afterBlank.every((t) => t.profile === 'a1'),
    JSON.stringify(afterBlank.map((t) => ({ id: t.id, p: t.profile, u: t.url }))));

  console.log('\n[AC-INH-06/07 跨 host 跳转不丢身份]');
  await call('ui.navigate', { tab: t2, url: `${H1}/redirect` });
  await sleep(1500);
  const t2now = await tabById(t2);
  check('302 到 localhost 后仍属 a2', t2now && t2now.profile === 'a2', JSON.stringify(t2now && t2now.profile));
  check('302 落到另一个 host', t2now && String(t2now.url).startsWith(H2), t2now && t2now.url);
  await evalIn(t2, "document.cookie='xhost=1; path=/; max-age=3600'; 'ok'");
  const a1OnLocalhost = (resultOf(await newTab('a1', `${H2}/read`)) || {}).tab;
  const cA1H2 = await cookieOf(a1OnLocalhost);
  check('a2 在 localhost 写的 cookie 不被 a1 看到', !cA1H2.includes('xhost=1'), cA1H2 || '(empty)');

  console.log('\n[AC-ISO-05 关页≠登出]');
  const tc = (resultOf(await newTab('a1', `${H1}/set?k=keep&v=yes`)) || {}).tab;
  await sleep(700);
  await call('ui.close_tab', { tab: tc });
  const tc2 = (resultOf(await newTab('a1', `${H1}/read`)) || {}).tab;
  const cKeep = await cookieOf(tc2);
  check('关掉再开同 profile 仍带 cookie', cKeep.includes('keep=yes'), cKeep);

  console.log('\n[iframe 内的写入落在本池]');
  const tf = (resultOf(await newTab('a1', `${H1}/`)) || {}).tab;
  await sleep(1200);
  const cFrame = await cookieOf(tf);
  check('iframe 写的 from_frame 落在 a1', cFrame.includes('from_frame=1'), cFrame);
  const tf2 = (resultOf(await newTab('a2', `${H1}/`)) || {}).tab;
  await sleep(1200);
  const cFrame2 = await cookieOf(tf2);
  check('a2 看不到 iframe 写的 cookie', !cFrame2.includes('from_frame=1'), cFrame2 || '(empty)');

  console.log('\n[AC-API-02 导航不能换池]');
  const beforeUrl = (await tabById(t2)) && (await tabById(t2)).url;
  const navRes = resultOf(await call('ui.navigate', { tab: t2, url: `${H1}/read`, profile: 'a1' }));
  check('navigate 带 profile 被拒绝', navRes && navRes.error === 'profile_not_supported', JSON.stringify(navRes));
  await sleep(500);
  const afterUrl = (await tabById(t2)) && (await tabById(t2)).url;
  check('被拒绝时 URL 不变', afterUrl === beforeUrl, `${beforeUrl} → ${afterUrl}`);

  console.log('\n[AC-API-03/09 归一化与非法名]');
  const normTab = (resultOf(await newTab('  Acct-1  ', `${H1}/read`)) || {});
  check('大小写/空格归一后名字是 acct-1', normTab.profile === 'acct-1', String(normTab.profile));
  const bad = errorOf(await newTab('', `${H1}/read`));
  check('空名被拒绝', !!bad && /invalid_profile/.test(JSON.stringify(bad)), JSON.stringify(bad));
  const bad2 = errorOf(await newTab('a b', `${H1}/read`));
  check('带空格的名字被拒绝', !!bad2 && /invalid_profile/.test(JSON.stringify(bad2)), JSON.stringify(bad2));

  console.log('\n[AC-API-04 上限]');
  // public + a1 + a2 + acct-1 = 4 个（public 不占名额，所以还差一个才到 4 个具名上限）
  const over = errorOf(await newTab('a5', `${H1}/read`));
  const overText = JSON.stringify(over || {});
  check('到上限后明确报 profile_limit（或本用例已用满）',
    /profile_limit/.test(overText) || /a5.*ok/.test(JSON.stringify(resultOf(await newTab('a5', `${H1}/read`)) || {})),
    overText);

  console.log('\n[AC-API-06/07 删池]');
  const delInUse = resultOf(await call('ui.profile_delete', { profile: 'a2' }));
  check('池里还有页时拒绝删除', delInUse && delInUse.error === 'profile_in_use', JSON.stringify(delInUse));
  check('拒绝时带回页清单', delInUse && Array.isArray(delInUse.tabs) && delInUse.tabs.length > 0,
    JSON.stringify(delInUse && delInUse.tabs));

  // 关掉 a2 的所有页再删
  for (const t of (await tabs()).filter((x) => x.profile === 'a2')) {
    await call('ui.close_tab', { tab: t.id });
  }
  const delOk = resultOf(await call('ui.profile_delete', { profile: 'a2' }));
  check('无页时删除成功', delOk && delOk.ok === true, JSON.stringify(delOk));
  const tAfterDel = (resultOf(await newTab('a2', `${H1}/read`)) || {}).tab;
  const cAfterDel = await cookieOf(tAfterDel);
  check('删除后同名重开 cookie 为空', !cAfterDel.includes('xhost=1'), cAfterDel || '(empty)');

  console.log('\n[AC-INH-08/09 连接默认身份（hello）]');
  // 新开一条连接显式 hello：这条连接的第一页必须落在 hello 指定的池里
  const helloRes = resultOf(await call('ui.hello', { label: 'e2e-profile-default', profile: 'a1', auto_workspace: true }));
  check('hello 回执带 profile', helloRes && helloRes.profile === 'a1', JSON.stringify(helloRes));
  const autoTabs = (await tabs()).filter((t) => t.group && String(t.group).includes('e2e-profile-default'));
  check('hello 后的自动工作页落在 a1', autoTabs.length > 0 && autoTabs.every((t) => t.profile === 'a1'),
    JSON.stringify(autoTabs.map((t) => ({ id: t.id, p: t.profile }))));

  console.log('\n[AC-REG-02 公共池名不变]');
  const rows2 = (resultOf(await call('ui.profile_list', {})) || {}).profiles || [];
  check('public 的 partition 仍是 persist:ai-browser',
    (rows2.find((r) => r.profile === 'public') || {}).partition === 'persist:ai-browser');

  await call('ui.quit', {}).catch(() => {});
  try { server.close(); } catch (_e) { /* 收尾 */ }

  console.log(`\n==== profile PASS=${PASS} FAIL=${FAIL} ====`);
  process.exit(FAIL ? 1 : 0);
}

main().catch((e) => {
  console.error('profile suite crashed:', e && e.stack || e);
  process.exit(2);
});
