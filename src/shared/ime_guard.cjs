// src/shared/ime_guard.cjs — 输入法组合态（IME composition）按键归属的唯一判据。
//
// 为什么需要它：用中文输入法打字时，按回车是"确认候选词/上屏"，不是"提交/导航"。
// macOS Chromium 上这次回车仍会以 keydown 到达页面与我们的输入框：
//   · 常见形态：keyCode 229 且 isComposing=true（中文/日文）
//   · 少数输入法/时序：compositionend 先到，keydown 时 isComposing 已变 false
// 所以判据 = 事件自身标记 + 组合态跟踪 + compositionend 后极短时间窗。
// 时间窗只用来兜住"同一次物理按键"：人手再按一次回车远大于 50ms。
//
// 用法：
//   · 我们自己的输入框（地址栏/组名/错误页）：keydown 里 isComposing(e) 为真就
//     直接 return —— 不 preventDefault，把这次按键完整让给输入法。
//   · 站点页面：installPageImeGuard(window) 在捕获阶段吞掉组合态的 Enter/Escape，
//     站点那些没检查 isComposing 的"回车发送/提交/关闭"处理器就不会抢走候选词确认键。
'use strict';

const COMPOSITION_END_GRACE_MS = 50;
const IME_KEYS = new Set(['Enter', 'Escape']);

/** 只看事件自身的输入法标记（不依赖组合态跟踪）。 */
function isImeKeyEvent(e) {
  if (!e) return false;
  return e.isComposing === true || e.keyCode === 229;
}

/**
 * 组合态跟踪器。now 可注入，方便单测时间窗。
 *   start() / end() 挂到 compositionstart / compositionend
 *   isComposing(e) 判断"这次 keydown 是否属于输入法"
 *   active() 当前是否仍在组合态（或刚结束的时间窗内）
 */
function createImeGuard(opts) {
  const now = (opts && opts.now) || Date.now;
  let composing = false;
  let endedAt = 0;
  function active() {
    if (composing) return true;
    return endedAt > 0 && now() - endedAt <= COMPOSITION_END_GRACE_MS;
  }
  return {
    start() { composing = true; endedAt = 0; },
    end() { composing = false; endedAt = now(); },
    active,
    isComposing(e) { return isImeKeyEvent(e) || active(); },
  };
}

/**
 * 给页面窗口装输入法按键保护：捕获阶段拦下组合态的 Enter/Escape，
 * 不让站点 JS 把它们当成发送/提交/关闭。不调用 preventDefault ——
 * 输入法的上屏/取消默认动作必须照常完成。
 * 返回 guard 对象（测试用；没有 addEventListener 的环境返回 null）。
 */
function installPageImeGuard(target, opts) {
  if (!target || typeof target.addEventListener !== 'function') return null;
  const guard = createImeGuard(opts);
  const swallow = (e) => {
    if (!e || !IME_KEYS.has(e.key)) return;
    if (!guard.isComposing(e)) return;
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
  };
  target.addEventListener('compositionstart', guard.start, true);
  target.addEventListener('compositionend', guard.end, true);
  target.addEventListener('keydown', swallow, true);
  target.addEventListener('keypress', swallow, true);
  target.addEventListener('keyup', swallow, true);
  return guard;
}

module.exports = {
  COMPOSITION_END_GRACE_MS,
  isImeKeyEvent,
  createImeGuard,
  installPageImeGuard,
};
