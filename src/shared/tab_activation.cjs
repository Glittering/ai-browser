// shared/tab_activation.cjs — 关掉一页之后，人眼前该换成哪一页。
//
// 为什么单独一个纯函数：这段判据以前写在 page_manager.closeTab 里，形态是
// `this.tabs.keys().next()` —— 也就是 **Map 的第一个 key**。于是不管人关的是
// 哪一页，都会跳回最早那一页（2026-12-05 用户报的：「无论在哪里关一个标签，
// 激活的都会变回最早的 [1]」）。它也是唯一一处"关页"和"切页"耦合的地方，
// 混在原生视图的 detach/destroy 之间根本没法单测。
//
// 规则（用户口述，2026-12-05 第二版，顺序有意义）：
//   1. 关的是**组里的页**，而这一组还有别的页 → 落在**同组**：
//      先找这一页之前最近的那一页，没有就找之后最近的那一页。
//   2. 组里一页都不剩了（或关的是人的页）→ 落在**人的标签区**：
//      先找位置在它之前最近的那个人页，没有就找之后最近的那个人页。
//      **不跨组**：组与组之间是各自的屋子，关掉一页被扔进另一个组（尤其是 agent
//      的组）非常不合适 —— 用户原话"如果还有其它组的话，不应该会跳到其它组里"。
//   3. 人这边一页都没有 → null。调用方必须**补一页人的标签**（即使别的组还有页），
//      因为空的不是"整个浏览器"，而是人自己那一排;把人留在别人的组里才是真的错。
//
// 为什么"前一个优先"而不是"后一个"：这是用户明确要的，也是 Firefox/Safari
// 的做法。关掉一页时，人刚才读的内容在左边，眼睛不用往右跳。
//
// "位置"用的是**关之前的标签条顺序**（page_manager 里就是 Map 的插入顺序，
// 与 listTabs / 标签栏一致）。关完之后那个 key 已经没了，所以必须把顺序和
// 归属在删除之前取好再传进来 —— 这是这个函数要接收 order 的原因。
'use strict';

/**
 * @param {{
 *   order: Array<number|string>,          // 关之前的全部 tab id（标签条顺序）
 *   closing: number|string,               // 正在关的那一页
 *   remaining: Array<number|string>,      // 关之后还在的 tab id
 *   groupOf: (id: number|string) => string,
 *   humanGroup?: string,                  // 默认 'human'
 * }} o
 * @returns {{ tab: number|string, scope: 'group'|'human' } | null}
 */
function nextActiveAfterClose(o) {
  const opts = o || {};
  const order = Array.isArray(opts.order) ? opts.order : [];
  const remaining = Array.isArray(opts.remaining) ? opts.remaining : [];
  const human = opts.humanGroup || 'human';
  const rawGroupOf = typeof opts.groupOf === 'function' ? opts.groupOf : () => human;
  // groupOf 抛错时按"人的页"处理：它挂了说明归属表坏了，但**不能**让它把关页
  // 这个动作带崩（那时 tab 已经从 Map 里删掉，activeTab 却还指着它 = 白屏）。
  const groupOf = (id) => {
    try { return rawGroupOf(id) || human; } catch (_) { return human; }
  };
  const closing = opts.closing;

  // rank: id -> 关之前的位置。没在 order 里的（不该发生）不参与挑选。
  const rank = new Map();
  for (let i = 0; i < order.length; i += 1) rank.set(order[i], i);
  const pos = rank.has(closing) ? rank.get(closing) : -1;
  const alive = remaining.filter((id) => rank.has(id));

  /** 在一组候选里找"位置在 pos 之前最近的一个"和"之后最近的一个"。 */
  const nearest = (pool) => {
    let prev = null;
    let prevRank = -1;
    let next = null;
    let nextRank = Infinity;
    for (const id of pool) {
      const r = rank.get(id);
      if (r < pos && r > prevRank) { prev = id; prevRank = r; }
      if (r > pos && r < nextRank) { next = id; nextRank = r; }
    }
    return { prev, next };
  };

  const closingGroup = groupOf(closing);
  const inGroup = closingGroup !== human;

  if (inGroup) {
    const siblings = alive.filter((id) => groupOf(id) === closingGroup);
    if (siblings.length > 0) {
      const { prev, next } = nearest(siblings);
      const target = prev !== null ? prev : next;
      return target === null ? null : { tab: target, scope: 'group' };
    }
  }

  // 只在**人的标签**里找。别的组还在页，也不进去 —— 那是另一间屋子。
  const humans = alive.filter((id) => groupOf(id) === human);
  const { prev, next } = nearest(humans);
  const target = prev !== null ? prev : next;
  return target === null ? null : { tab: target, scope: 'human' };
}

module.exports = { nextActiveAfterClose };
