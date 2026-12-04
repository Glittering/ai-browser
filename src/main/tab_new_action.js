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
// 2026-12-04 追加（用户报"无痕组里开不了第二页"）：标签栏的「+」现在会**跟着
// 当前页走** —— 当人正看着一个**无痕组**里的页时，新页落在同一个组、同一份身份里。
// 这是浏览器惯例（无痕窗口的 + 开的就是无痕页），也是人不用学就能猜到的行为。
// 只对无痕组生效：agent 的组不跟（人的页跑进 agent 的组会打乱它的页数与清理），
// 人的普通页也不跟（那就是公共池，行为与以前完全一致）。

/**
 * 当前页所在的、**可以继承**的组：只有无痕组。
 *
 * 为什么不用 `groupOfTab` 的 id 前缀自己判：组的 kind 是主进程里的既成事实
 * （`groupMeta(id).kind`），在这里再解一次 id 等于造第二个真相源 —— 以后无痕组
 * 换一种 id 就静默失效了。
 */
function inheritableGroup(d) {
  let gid = null;
  try { gid = typeof d.activeGroup === 'function' ? d.activeGroup() : null; } catch (_) { gid = null; }
  if (!gid) return null;
  try {
    const meta = typeof d.pageManager.groupMeta === 'function' ? d.pageManager.groupMeta(gid) : null;
    return meta && meta.kind === 'private' ? gid : null;
  } catch (_) {
    return null;
  }
}

/**
 * @param {object} deps
 * @param {{ newTab: Function, newPrivateTab: Function, newTabInGroup?: Function, groupMeta?: Function }} deps.pageManager
 * @param {(text: string) => void} [deps.notify]  失败时给人看的提示（状态栏）
 * @param {string} [deps.startUrl]                新页打开的地址
 * @param {() => (string|null)} [deps.activeGroup] 当前页所在的组（用于"跟着当前页走"）
 * @returns {{ ok: boolean, private?: boolean, group?: string, tab?: number, error?: string }}
 */
export function handleTabNew(deps, opts) {
  const d = deps || {};
  const pm = d.pageManager;
  if (!pm) return { ok: false, error: 'no_page_manager' };
  const isPrivate = !!(opts && opts.private === true);
  // 显式点名要进哪一组（浮层上的「+」走这条）。空串/非字符串一律当"没点名"。
  const explicit = opts && typeof opts.group === 'string' && opts.group ? opts.group : null;
  try {
    if (isPrivate) {
      pm.newPrivateTab(d.startUrl);
      return { ok: true, private: true };
    }
    const target = explicit || inheritableGroup(d);
    if (target) {
      // 没有这条能力时**不能**退回普通开页：那等于"人以为还在无痕组里，
      // 其实新页进了公共池、用的是别人的登录态"。宁可报错。
      if (typeof pm.newTabInGroup !== 'function') {
        const e = new Error('this build cannot open a tab in an existing group');
        e.code = 'group_not_supported';
        throw e;
      }
      const tab = pm.newTabInGroup(target, d.startUrl);
      return { ok: true, group: target, tab };
    }
    pm.newTab(d.startUrl);
    return { ok: true };
  } catch (e) {
    // 池到顶之类的错误不能静默：人点了按钮，必须有回执。
    const msg = String((e && e.message) || e);
    try { if (typeof d.notify === 'function') d.notify(msg); } catch (_) { /* 提示失败不影响主流程 */ }
    try { console.error('[index] new tab failed:', msg); } catch (_) { /* 同上 */ }
    return { ok: false, private: isPrivate, error: String((e && e.code) || 'new_tab_failed') };
  }
}
