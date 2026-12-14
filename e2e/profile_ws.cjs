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
const { runtimeExpectation } = require('./_runtime_identity.cjs');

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
const FRAME = page('Frame', `<script>document.cookie='from_frame='+Math.random().toString(36).slice(2)+'; path=/; max-age=3600';</script>frame`);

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
  await harness.assertIdentity(b, child, 'profile', childEnv.AI_BROWSER_USER_DATA);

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
  // 建页/导航之后立刻读 cookie 会读到 about:blank 的空串 —— 这不是隔离失败，
  // 是导航还没提交。等到"出现了期望的内容"或超时为止。
  const cookieUntil = async (tab, needle, timeoutMs = 4000) => {
    const t0 = Date.now();
    let last = '';
    while (Date.now() - t0 < timeoutMs) {
      last = await cookieOf(tab);
      if (!needle || last.includes(needle)) return last;
      await sleep(200);
    }
    return last;
  };
  // 等页面真的落在 http 上（about:blank 阶段读 cookie 一定是空，会把"隔离成功"
  // 和"还没加载"混成同一个结果）。
  const waitHttp = async (tab, timeoutMs = 5000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const r = await evalIn(tab, 'location.protocol');
      if (r.value === 'http:') return true;
      await sleep(150);
    }
    return false;
  };
  const jarOfReady = async (tab) => {
    await waitHttp(tab);
    return cookieOf(tab);
  };
  const cookieValue = (jar, name) => {
    const m = String(jar).split(/;\s*/).find((kv) => kv.startsWith(name + '='));
    return m ? m.slice(name.length + 1) : '';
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
  const cookieA2 = await cookieOf(t2);
  check('a1 自己的页能读到 sess', c1.includes('sess=a1token'), c1);
  check('a2 读不到 a1 的 cookie', !cookieA2.includes('sess=a1token'), cookieA2 || '(empty)');

  console.log('\n[AC-ISO-02 同名同池共享]');
  const t1b = (resultOf(await newTab('a1', `${H1}/read`)) || {}).tab;
  const c1b = await cookieUntil(t1b, 'sess=a1token');
  check('同池第二页读到同一 cookie', c1b.includes('sess=a1token'), c1b);

  console.log('\n[AC-ISO-03 公共池互不可见]');
  const tp = (resultOf(await newTab(undefined, `${H1}/read`)) || {}).tab;
  const cp = await cookieOf(tp);
  check('公共页读不到 a1 的 cookie', !cp.includes('sess=a1token'), cp || '(empty)');
  const tpRow = await tabById(tp);
  check('公共页在 list_tabs 里不带 profile 字段', tpRow && tpRow.profile === undefined,
    JSON.stringify(tpRow && tpRow.profile));

  console.log('\n[AC-ISO-04 localStorage 同池共享、异池隔离]');
  await evalIn(t1.tab, "localStorage.setItem('k','v1'); 'ok'");
  const ls1b = await evalIn(t1b, "localStorage.getItem('k')");
  const ls2 = await evalIn(t2, "localStorage.getItem('k')");
  check('同池第二页读到 localStorage', ls1b.value === 'v1', String(ls1b.value));
  check('a2 读不到 localStorage', ls2.value === null || ls2.value === undefined, String(ls2.value));

  console.log('\n[AC-INH-03/04/05 弹窗与派生页继承]');
  const before = new Set((await tabs()).map((t) => t.id));
  await call('ui.navigate', { tab: t1.tab, url: `${H1}/` });
  await sleep(900);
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
  const cKeep = await cookieUntil(tc2, 'keep=yes');
  check('关掉再开同 profile 仍带 cookie', cKeep.includes('keep=yes'), cKeep);

  console.log('\n[iframe 内的写入落在本池]');
  const tf = (resultOf(await newTab('a1', `${H1}/`)) || {}).tab;
  const cFrame = await cookieUntil(tf, 'from_frame=');
  const vFrameA1 = cookieValue(cFrame, 'from_frame');
  check('iframe 写的 from_frame 落在 a1', !!vFrameA1, cFrame);
  const tf2 = (resultOf(await newTab('a2', `${H1}/`)) || {}).tab;
  const cFrame2 = await cookieUntil(tf2, 'from_frame=');
  const vFrameA2 = cookieValue(cFrame2, 'from_frame');
  // 同一个 fixture 里每个池各写各的：两边都有，但值不同 —— 这才证明"帧里的写入
  // 落在本页的池里"，而不是"所有人共用一份"或"谁都没写进去"。
  check('a2 的那份是它自己写的（值不同）', !!vFrameA2 && vFrameA2 !== vFrameA1,
    `a1=${vFrameA1} a2=${vFrameA2}`);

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
  // 具名池已有 a1 / a2 / acct-1（3 个），补一个 a3 到 4 个（= AI_BROWSER_MAX_PROFILES）
  const fill = resultOf(await newTab('a3', `${H1}/read`));
  check('第 4 个具名池可以建', !!fill && fill.profile === 'a3', JSON.stringify(fill && fill.profile));
  const over = errorOf(await newTab('a4', `${H1}/read`));
  const overText = JSON.stringify(over || {});
  check('第 5 个报 profile_limit', /profile_limit/.test(overText), overText);
  check('上限错误里带释放方法', /delete one|profile_delete|profile limit reached/i.test(overText), overText);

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
  // 必须开**第二条连接**：本连接早就绑过工作页了，auto_workspace 不会再发一次。
  const WS = require('ws');
  const openClient = async (hello) => {
    const ws = new WS(`ws://127.0.0.1:${WS_PORT}`);
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    let id = 0;
    const c = (method, params) => new Promise((resolve) => {
      const myId = ++id;
      const onMsg = (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.id === myId) { ws.off('message', onMsg); resolve(m); }
      };
      ws.on('message', onMsg);
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: myId, method, params }));
    });
    const h = await c('ui.hello', hello);
    return { ws, c, hello: h };
  };

  const c2 = await openClient({ label: 'e2e-default', key: 'e2e-default-key', profile: 'a1', auto_workspace: true, runtime_expectation: runtimeExpectation(childEnv.AI_BROWSER_USER_DATA) });
  const h2 = resultOf(c2.hello);
  check('hello 回执带归一杯里的 profile', h2 && h2.profile === 'a1', JSON.stringify(h2));
  // 第一条"需要 tab 的调用"会触发自动工作页
  const wsNote = resultOf(await c2.c('ui.get_tree', { subset: 'interactive' })) || {};
  const note = wsNote.workspace || null;
  check('自动工作页落在 a1', note && note.profile === 'a1', JSON.stringify(note));
  const autoTabs = (await tabs()).filter((t) => note && t.id === note.tab);
  check('该页在 list_tabs 里也是 a1', autoTabs.length === 1 && autoTabs[0].profile === 'a1',
    JSON.stringify(autoTabs.map((t) => ({ id: t.id, p: t.profile }))));
  check('hello 回执带 group_id', h2 && !!h2.group_id, String(h2 && h2.group_id));

  // AC-INH-09：进程默认 a1，显式传 public 是逃生门
  const esc = resultOf(await c2.c('ui.new_tab', { url: `${H1}/read`, profile: 'public' })) || {};
  check('显式 public 落在公共池', esc.profile === 'public', JSON.stringify(esc.profile));
  c2.ws.close();

  console.log('\n[无痕组：人点「+无痕」/ private:true]');
  const pv1 = resultOf(await call('ui.new_tab', { url: `${H1}/set?k=pv&v=one`, private: true })) || {};
  check('回执标 private 且进了独立组', pv1.private === true && /^private:/.test(String(pv1.group_id)),
    JSON.stringify({ g: pv1.group_id, p: pv1.profile, private: pv1.private }));
  check('身份是临时池（名字带 ~）', String(pv1.profile || '').charAt(0) === '~', String(pv1.profile));
  const pv2 = (resultOf(await call('ui.new_tab', { url: `${H1}/read`, private: true })) || {});
  check('每点一次都是独立的一组一池', pv2.group_id !== pv1.group_id && pv2.profile !== pv1.profile,
    `${pv1.group_id}/${pv1.profile} vs ${pv2.group_id}/${pv2.profile}`);

  const jarPv1 = await cookieUntil(pv1.tab, 'pv=one');
  check('无痕组能拿到自己的 cookie', jarPv1.includes('pv=one'), jarPv1 || '(empty)');
  const jarPv2 = await jarOfReady(pv2.tab);
  check('另一个无痕组看不到它', !jarPv2.includes('pv=one'), jarPv2 || '(empty)');
  const jarPub2 = await jarOfReady(tp);
  check('公共池也看不到它', !jarPub2.includes('pv=one'), jarPub2 || '(empty)');

  const rowsPv = (resultOf(await call('ui.profile_list', {})) || {}).profiles || [];
  check('profile_list 把临时池标成 ephemeral', rowsPv.some((r) => r.ephemeral === true),
    JSON.stringify(rowsPv.filter((r) => r.ephemeral).map((r) => r.profile)));

  // 在同一组里再开一页（浮层上的「+」走的就是这条能力）：
  // 必须是**同一份身份** —— 换个池就等于换了个人，那正是"无痕组里没法操作"的病根。
  const pv1b = resultOf(await call('ui.new_tab', { url: `${H1}/read`, group: pv1.group_id })) || {};
  check('同组开页：留在同一组', pv1b.group_id === pv1.group_id,
    `${pv1b.group_id} vs ${pv1.group_id}`);
  check('同组开页：沿用组上的身份', pv1b.profile === pv1.profile,
    `${pv1b.profile} vs ${pv1.profile}`);
  const jarPv1b = await cookieUntil(pv1b.tab, 'pv=one');
  check('同组第二页看得到第一页写的 cookie', jarPv1b.includes('pv=one'), jarPv1b || '(empty)');

  // 关掉其中一页：组还在（这一组还有页），池也还在
  await call('ui.close_tab', { tab: pv1.tab });
  await sleep(500);
  const tabsMidPv = await tabs();
  check('关一页后组仍在（还有第二页）', tabsMidPv.some((t) => t.group === pv1.group_id),
    JSON.stringify(tabsMidPv.map((t) => t.group)));

  // 关掉无痕组的最后一页：组从标签栏消失，池被释放（内存不涨、下次点开是新的）
  await call('ui.close_tab', { tab: pv1b.tab });
  await sleep(700);
  const tabsAfterPv = await tabs();
  check('关掉最后一页后组从标签栏消失', !tabsAfterPv.some((t) => t.group === pv1.group_id),
    JSON.stringify(tabsAfterPv.map((t) => t.group)));
  const rowsAfterPv = (resultOf(await call('ui.profile_list', {})) || {}).profiles || [];
  check('临时池被释放，不留在池列表里', !rowsAfterPv.some((r) => r.profile === pv1.profile),
    JSON.stringify(rowsAfterPv.map((r) => r.profile)));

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
