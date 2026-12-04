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

/**
 * @param {object} deps
 * @param {{ newTab: Function, newPrivateTab: Function }} deps.pageManager
 * @param {(text: string) => void} [deps.notify]  失败时给人看的提示（状态栏）
 * @param {string} [deps.startUrl]                新页打开的地址
 * @returns {{ ok: boolean, private?: boolean, error?: string }}
 */
export function handleTabNew(deps, opts) {
  const d = deps || {};
  const pm = d.pageManager;
  if (!pm) return { ok: false, error: 'no_page_manager' };
  const isPrivate = !!(opts && opts.private === true);
  try {
    if (isPrivate) pm.newPrivateTab(d.startUrl);
    else pm.newTab(d.startUrl);
    return isPrivate ? { ok: true, private: true } : { ok: true };
  } catch (e) {
    // 池到顶之类的错误不能静默：人点了按钮，必须有回执。
    const msg = String((e && e.message) || e);
    try { if (typeof d.notify === 'function') d.notify(msg); } catch (_) { /* 提示失败不影响主流程 */ }
    try { console.error('[index] new tab failed:', msg); } catch (_) { /* 同上 */ }
    return { ok: false, private: isPrivate, error: String((e && e.code) || 'new_tab_failed') };
  }
}
