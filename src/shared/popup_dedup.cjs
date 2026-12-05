// shared/popup_dedup.cjs — 「这两次打开回调是不是同一次点击」的唯一判据
//
// 背景（2026-12-06）：百度落地页的一条热搜同时是 `<a href target=_blank>`，
// 又在 LI 的 click handler 里调 `window.open(href)`。两条路都落进
// setWindowOpenHandler，各自建一个 tab —— 一次点击开出两个一模一样的标签。
//
// 浏览器自己也收到两次打开意图（默认行为 + 脚本），但把第二次吞了：真实浏览器
// 里 window.open 成功后会抑制 <a> 的默认行为。我们自建 tab 时没有这层抑制，
// 只能按"同一意图"合并。
//
// 判据用时间窗而不是事件循环 tick：实测两次回调相差 10ms，但分属两个宏任务
// （脚本那条走 IPC、默认行为那条走浏览器事件），setImmediate 已经跨过去了。
// 窗口取 50ms 的依据：10ms 的实测重复要覆盖；人最快的两次点击约 80–100ms，
// 不能被吞。这个数字只在这一个文件里，且有测试钉住。
//
// 值错了会怎样（Linus 式检查）：窗口偏大 → 人快速点两次同一个链接只开一页
// （少见，且只是少开一页，页面没丢）；窗口偏小 → 回到双开（原 bug）。
// 两种都不会让页面开不出来或落到错的标签页，所以这个常量"错了也无害"。

const SAME_CLICK_MS = 50;

/** 打开意图的键：同一个 opener 对同一个 URL，才算可能是同一次点击。 */
function openKey(sourceTabId, url) {
  return String(sourceTabId) + '\u0000' + String(url || '');
}

/**
 * @param {Map<string, number>} recent  key -> 上次打开的时间（由调用方存放/清理）
 * @param {string} key
 * @param {number} now
 * @param {number} [windowMs]
 * @returns {boolean} true = 是重复回调，不该再建 tab
 */
function isSameClick(recent, key, now, windowMs = SAME_CLICK_MS) {
  const at = recent.get(key);
  if (at === undefined) return false;
  const delta = now - at;
  // 时间倒流（时钟被调）或超出窗口 = 另一次意图
  return delta >= 0 && delta <= windowMs;
}

module.exports = { SAME_CLICK_MS, openKey, isSameClick };
