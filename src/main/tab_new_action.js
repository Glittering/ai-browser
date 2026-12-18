// main/tab_new_action.js — 标签栏「+」与「+无痕」背后的那条动作。
//
// 为什么单独一个模块：index.js 里的 ipcMain 回调没法在 vitest 里加载（要 electron），
// 于是"渲染层发了 tab:new{private:true}，主进程真的去开无痕组了吗"这一段长期只能靠
// 人点一下。把判据搬到这里之后，三个缝隙都可以被单测钉住：
//
//   渲染层发什么      → tests/test_tab_bar_ui.js（jsdom，TB-17）
//   主进程怎么处理    → tests/test_tab_new_action.js（本文件）
//   组/池真的建对了吗 → tests/test_page_manager.js（PM-PRIV-*）+ e2e/profile_ws.cjs
//
// 判据只有一条：`opts.private === true` 才是无痕组。**不能写成"真值判断"** ——
// 老标签栏（或脚本）send('tab:new') 时 opts 是 undefined，真值判断会把它当
// "要无痕"或者"要普通"，两种都可能。严格等于 true，缺省与异常值一律按普通开页。
//
// ── 2026-12-05：撤销 v2.9.1 的「+」跟着当前页走 ─────────────────────────────
// 用户原话：「现在如果选中了一个组，点 + 会在组里添加。但是选中哪个组这个事情，
// 显示的不明显。比如当前我选中的无痕 1，但是标签栏看到的是百度。这样会很容易
// 误操作。」要求：右上角的「+」只加普通网页。
//
// 不是"行为倒退"，是那个跟随判据本身站不住：标签栏上露出的是**组里那一页的
// 标题**（百度），组只由 pill 上一个小圆点表示 —— 人眼里的"当前"和 activeGroup
// 里的"当前"是两回事。让「+」按一个看不见的状态决定落点，等于把误操作写进按钮。
// 现在往组里加页只剩两个**在组上**的入口，不会认错：
//   - pill 上的「＋」（标签栏，`gp:new-tab`）
//   - 浮层底部的「＋ 新建一页」（`gp:new-tab`）
// 两者都走 `handleTabNew(..., { group })`，即显式 group 那一条路。

/**
 * @param {object} deps
 * @param {{ newTab: Function, newPrivateTab: Function, newTabInGroup?: Function, groupMeta?: Function }} deps.pageManager
 * @param {(text: string) => void} [deps.notify]  失败时给人看的提示（状态栏）
 * @param {string} [deps.startUrl]                新页打开的地址
 * @returns {{ ok: boolean, private?: boolean, group?: string, tab?: number, error?: string }}
 */
/**
 * 新标签应该插在哪个标签之后：选中/激活标签所在的「块」之后。
 * 激活的是人的一页 → 就在它后面；激活的是组里的一页 → 插在该组第一页之后
 * （标签栏与侧栏都把整组当一个块，这样新页才会出现在整组后面，而不是钻到组里面）。
 */
function insertionAnchor(pm) {
  try {
    const active = pm && pm.activeTab;
    if (!Number.isInteger(active)) return null;
    if (!pm.tabs || typeof pm.tabs.has !== 'function' || !pm.tabs.has(active)) return null;
    const gid = typeof pm.groupOfTab === 'function' ? pm.groupOfTab(active) : null;
    if (!gid || gid === 'human' || typeof pm.tabs.keys !== 'function') return active;
    for (const id of pm.tabs.keys()) {
      if (pm.groupOfTab(id) === gid) return id;
    }
    return active;
  } catch (_) {
    return null;
  }
}

export function handleTabNew(deps, opts) {
  const d = deps || {};
  const pm = d.pageManager;
  if (!pm) return { ok: false, error: 'no_page_manager' };
  const isPrivate = !!(opts && opts.private === true);
  // 显式点名要进哪一组（pill 上的「＋」、浮层上的「＋」走这条）。
  // 空串/非字符串一律当"没点名"——**不**去猜"大概是想进当前组"。
  const explicit = opts && typeof opts.group === 'string' && opts.group ? opts.group : null;
  const anchor = insertionAnchor(pm);
  const insertOpts = anchor === null ? {} : { insertAfterTabId: anchor };
  try {
    if (isPrivate) {
      pm.newPrivateTab(d.startUrl, insertOpts);
      return { ok: true, private: true };
    }
    if (explicit) {
      // 没有这条能力时**不能**退回普通开页：那等于"人以为还在这一组里，
      // 其实新页进了公共池、用的是别的登录态"。宁可报错。
      if (typeof pm.newTabInGroup !== 'function') {
        const e = new Error('this build cannot open a tab in an existing group');
        e.code = 'group_not_supported';
        throw e;
      }
      const tab = pm.newTabInGroup(explicit, d.startUrl);
      return { ok: true, group: explicit, tab };
    }
    // 标签栏的「+」：永远是普通页（公共池），不管当前看的是哪一组。
    pm.newTab(d.startUrl, insertOpts);
    return { ok: true };
  } catch (e) {
    // 池到顶之类的错误不能静默：人点了按钮，必须有回执。
    const msg = String((e && e.message) || e);
    try { if (typeof d.notify === 'function') d.notify(msg); } catch (_) { /* 提示失败不影响主流程 */ }
    try { console.error('[index] new tab failed:', msg); } catch (_) { /* 同上 */ }
    return { ok: false, private: isPrivate, error: String((e && e.code) || 'new_tab_failed') };
  }
}
