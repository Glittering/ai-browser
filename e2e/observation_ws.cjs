// e2e/observation_ws.cjs — real Chromium verification of Observation → Journal → Action.
// Uses an isolated Electron profile and a local fixture page; no external site or account.
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const harness = require('./_harness.cjs');
const guard = require('./_spawn_guard.cjs');
const { windowEnv } = require('./_window_mode.cjs');
const ROOT = path.resolve(__dirname, '..');
const { Browser } = require(path.join(ROOT, 'tools/browser.cjs'));
const HOST = '127.0.0.1';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let PASS = 0;
let FAIL = 0;
const check = (name, ok, detail) => {
  ok ? PASS++ : FAIL++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'} | ${name}${detail === undefined ? '' : ' — ' + detail}`);
};
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Observation Fixture</title>
<style>
body{font:16px sans-serif;padding:24px}button,input{margin:8px;padding:8px}
#toast{position:fixed;right:20px;top:20px;padding:12px;background:#fee;border:1px solid #c00;z-index:999999}
</style></head><body>
<h1>Observation Fixture</h1>
<button id="submit" onclick="window.submitCount++">Submit</button>
<button id="other">Other</button>
<input id="account" aria-label="Account">
<div id="volatile" data-ai-volatile><span id="frame">frame-0</span></div>
<div id="carousel" aria-roledescription="carousel"><div class="swiper-wrapper"><span id="slide">slide-0</span></div></div>
<video id="video" muted></video><canvas id="canvas" width="10" height="10"></canvas>
<script>window.submitCount=0;</script>
</body></html>`;

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(PAGE);
    });
    server.listen(0, HOST, () => resolve(server));
  });
}

function waitForPort(port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const probe = () => {
      const socket = net.connect(port, HOST);
      socket.once('connect', () => { socket.destroy(); resolve(); });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - started >= timeoutMs) reject(new Error(`timeout waiting for port ${port}`));
        else setTimeout(probe, 200);
      });
    };
    probe();
  });
}

function unwrap(packet) {
  if (!packet || packet.error) throw new Error(packet && packet.error ? packet.error.message : 'empty RPC response');
  return packet.result !== undefined ? packet.result : packet;
}

function allNodes(tree) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    out.push(node);
    for (const child of node.children || []) walk(child);
  };
  walk(tree);
  return out;
}

function findNode(tree, label) {
  return allNodes(tree).find((node) => String(node.label || '').trim() === label && node.id && Array.isArray(node.actions));
}

async function main() {
  const PORT = Number(process.env.AI_BROWSER_OBSERVATION_PORT) || 9247;
  const server = await startServer();
  const url = `http://${HOST}:${server.address().port}/fixture`;
  const userData = path.join(os.tmpdir(), `ai-browser-e2e-observation-${PORT}`);
  let child = null;
  let browser = null;
  try {
    if (!(await harness.waitPortFree(PORT, 15000))) throw new Error(`port busy: ${PORT}`);
    const env = {
      ...process.env,
      ...windowEnv('observation'),
      AI_BROWSER_PORT: String(PORT),
      AI_BROWSER_USER_DATA: userData,
      AI_BROWSER_START_HIDDEN: '1',
    };
    delete env.ELECTRON_RUN_AS_NODE;
    child = spawn(require('electron'), ['.'], { cwd: ROOT, stdio: 'ignore', detached: true, env });
    guard.track(child);
    await waitForPort(PORT, 60000);
    browser = new Browser(PORT);
    await browser.ready();
    await harness.assertIdentity(browser, child, 'observation');

    const created = unwrap(await browser.call('ui.new_tab', { url }));
    const tab = Number(created.tab);
    await sleep(1800);

    const treeResult = unwrap(await browser.call('ui.get_tree', { tab, subset: 'interactive' }));
    const firstObservation = treeResult.observation;
    const submit = findNode(treeResult.tree, 'Submit');
    const other = findNode(treeResult.tree, 'Other');
    check('OV-01 full tree carries a ready observation token', !!(firstObservation && firstObservation.id && firstObservation.watcher_ready), JSON.stringify(firstObservation && { id: firstObservation.id, epoch: firstObservation.document_epoch, revision: firstObservation.semantic_revision, cursor: firstObservation.event_cursor, ready: firstObservation.watcher_ready }));
    check('OV-02 interactive target IDs are bound to that observation', !!(submit && other), `submit=${submit && submit.id} other=${other && other.id}`);

    // Volatile DOM updates must not advance semantic revision or event cursor.
    const beforeVolatile = firstObservation;
    unwrap(await browser.call('ui.evaluate', { tab, js: 'document.getElementById("frame").textContent="frame-1";document.getElementById("slide").textContent="slide-1";' }));
    await sleep(120);
    const volatileChanges = unwrap(await browser.call('ui.get_changes', { tab, since: beforeVolatile.event_cursor }));
    const afterVolatileTree = unwrap(await browser.call('ui.get_tree', { tab, subset: 'interactive' }));
    if (process.env.AI_BROWSER_OBSERVATION_DEBUG === '1') {
      console.log('VOLATILE TREE NODES', JSON.stringify(allNodes(afterVolatileTree.tree).filter((n) => /frame-|slide-|carousel|volatile/i.test(String(n.label || '') + ' ' + String(n.id || ''))).map((n) => ({ id:n.id,role:n.role,label:n.label,volatile:n.volatile,keys:Object.keys(n) }))));
      console.log('HASHES', beforeVolatile.snapshot_hash, afterVolatileTree.observation.snapshot_hash);
    }
    check('OV-03 explicit volatile/carousel changes do not enter semantic journal', volatileChanges.events.length === 0 && volatileChanges.semantic_revision === beforeVolatile.semantic_revision, `events=${volatileChanges.events.length} revision=${volatileChanges.semantic_revision}`);
    check('OV-03b volatile DOM content is excluded from the semantic snapshot hash', afterVolatileTree.observation.snapshot_hash === beforeVolatile.snapshot_hash && afterVolatileTree.observation.semantic_revision === beforeVolatile.semantic_revision, `hash=${afterVolatileTree.observation.snapshot_hash === beforeVolatile.snapshot_hash} revision=${afterVolatileTree.observation.semantic_revision}`);

    // Notice appears then disappears before the old 1s/5s scanner can see it.
    const noticeBase = unwrap(await browser.call('ui.get_tree', { tab, subset: 'interactive' }));
    const noticeObs = noticeBase.observation;
    unwrap(await browser.call('ui.evaluate', { tab, js: '(()=>{const n=document.createElement("div");n.id="toast";n.setAttribute("role","alert");n.textContent="Short-lived permission warning";document.body.appendChild(n);setTimeout(()=>n.remove(),300);return true;})()' }));
    await sleep(450);
    const noticeChanges = unwrap(await browser.call('ui.get_changes', { tab, since: noticeObs.event_cursor }));
    const notice = noticeChanges.events.find((event) => event.type === 'notice' && event.text === 'Short-lived permission warning');
    check('OV-04 300ms alert is retained after its DOM node disappears', !!notice, JSON.stringify(notice || noticeChanges.events.map((e) => ({ type: e.type, source: e.source }))));

    const staleNotice = unwrap(await browser.call('ui.act', { tab, action: 'click', target: submit.id, based_on: noticeObs.id }));
    check('OV-05 unread notice blocks old observation before dispatch', staleNotice.success === false && staleNotice.dispatched === false && staleNotice.observation_check && staleNotice.observation_check.reason === 'unread_notice' && staleNotice.effect_state === 'none', JSON.stringify(staleNotice.observation_check));

    // The next full tree sees the notice in recent_notices and issues a fresh token.
    const refreshed = unwrap(await browser.call('ui.get_tree', { tab, subset: 'interactive' }));
    const refreshedSubmit = findNode(refreshed.tree, 'Submit');
    check('OV-06 fresh observation carries the notice summary', !!(refreshed.observation.recent_notices || []).find((e) => e.text === 'Short-lived permission warning'), JSON.stringify(refreshed.observation.recent_notices));

    // An unrelated target state change is reported but should not block Submit.
    unwrap(await browser.call('ui.evaluate', { tab, js: 'document.getElementById("other").disabled=true' }));
    await sleep(80);
    const unrelatedAct = unwrap(await browser.call('ui.act', { tab, action: 'click', target: refreshedSubmit.id, based_on: refreshed.observation.id }));
    check('OV-07 unrelated target change is reported but action proceeds', unrelatedAct.success === true && unrelatedAct.observation_check && unrelatedAct.observation_check.status === 'changed', JSON.stringify(unrelatedAct.observation_check));
    const clicked = unwrap(await browser.call('ui.evaluate', { tab, js: 'window.submitCount' }));
    check('OV-08 allowed action really reached the target', Number(clicked.value !== undefined ? clicked.value : clicked) === 1, JSON.stringify(clicked));

    // Target state changes must block the next action based on the old token.
    const targetBase = unwrap(await browser.call('ui.get_tree', { tab, subset: 'interactive' }));
    const targetSubmit = findNode(targetBase.tree, 'Submit');
    unwrap(await browser.call('ui.evaluate', { tab, js: 'document.getElementById("submit").disabled=true' }));
    await sleep(80);
    const staleTarget = unwrap(await browser.call('ui.act', { tab, action: 'click', target: targetSubmit.id, based_on: targetBase.observation.id }));
    check('OV-09 target disabled after observation is rejected before dispatch', staleTarget.success === false && staleTarget.dispatched === false && staleTarget.observation_check && staleTarget.observation_check.reason === 'target_changed', JSON.stringify(staleTarget.observation_check));

    // Focus changes invalidate a key action, because the key recipient changed.
    unwrap(await browser.call('ui.evaluate', { tab, js: 'document.getElementById("submit").disabled=false' }));
    const focusBase = unwrap(await browser.call('ui.get_tree', { tab, subset: 'interactive' }));
    unwrap(await browser.call('ui.evaluate', { tab, js: 'document.getElementById("account").focus()' }));
    await sleep(80);
    const stalePress = unwrap(await browser.call('ui.act', { tab, action: 'press', target: submit.id, key: 'Enter', based_on: focusBase.observation.id }));
    check('OV-10 focus change blocks stale key action', stalePress.success === false && stalePress.dispatched === false && stalePress.observation_check && stalePress.observation_check.reason === 'focus_changed', JSON.stringify(stalePress.observation_check));

    // Same-document URL changes are journaled and invalidate actions based on the prior context.
    const routeBase = unwrap(await browser.call('ui.get_tree', { tab, subset: 'interactive' }));
    unwrap(await browser.call('ui.evaluate', { tab, js: 'history.pushState({},"","/route-change")' }));
    await sleep(80);
    const staleRoute = unwrap(await browser.call('ui.act', { tab, action: 'click', target: submit.id, based_on: routeBase.observation.id }));
    check('OV-11 same-document route transition invalidates old observation', staleRoute.success === false && staleRoute.dispatched === false && staleRoute.observation_check && staleRoute.observation_check.reason === 'page_context_changed', JSON.stringify(staleRoute.observation_check));

    // A real Document replacement invalidates tokens across navigations.
    const documentBase = unwrap(await browser.call('ui.get_tree', { tab, subset: 'interactive' }));
    const epochBefore = documentBase.observation.document_epoch;
    const nav = unwrap(await browser.call('ui.navigate', { tab, url: url + '?new-document=1' }));
    check('OV-12 navigation acknowledged', nav.ok === true, JSON.stringify(nav));
    await sleep(1300);
    const afterNavigation = unwrap(await browser.call('ui.get_tree', { tab, subset: 'interactive' }));
    check('OV-13 new Document increments the epoch', afterNavigation.observation.document_epoch > epochBefore, `${epochBefore} → ${afterNavigation.observation.document_epoch}`);
    const staleDocument = unwrap(await browser.call('ui.act', { tab, action: 'click', target: findNode(afterNavigation.tree, 'Submit').id, based_on: documentBase.observation.id }));
    check('OV-14 old document token cannot authorize action in replacement Document', staleDocument.success === false && staleDocument.dispatched === false && staleDocument.observation_check && staleDocument.observation_check.reason === 'document_replaced', JSON.stringify(staleDocument.observation_check));

    // MCP-facing changes tool should use the same journal and pagination cursor.
    const changes = unwrap(await browser.call('ui.get_changes', { tab, since: Math.max(0, afterNavigation.observation.event_cursor - 3) }));
    check('OV-15 get_changes returns cursor, events and explicit history status', changes.ok === true && Number.isInteger(changes.next_cursor) && Array.isArray(changes.events) && typeof changes.history_truncated === 'boolean', JSON.stringify({ cursor: changes.next_cursor, count: changes.events.length, truncated: changes.history_truncated }));

  } finally {
    if (browser) { try { browser.close(); } catch (_) {} }
    if (child) { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {} }
    try { server.close(); } catch (_) {}
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) {}
  }
  console.log(`\n  observation: PASS=${PASS} FAIL=${FAIL}`);
  process.exit(FAIL ? 1 : 0);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
