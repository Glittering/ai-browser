// test_tab_activation.js — 「关掉一页之后看哪一页」的判据。
//
// 2026-12-05 用户报：无论在哪儿关标签，激活的都变回最早的 [1]。
// 根因是 closeTab 里 `this.tabs.keys().next()`（Map 的第一个 key）。
// 判据抽成纯函数之后，下面这些顺序都能在单测里钉死。
import { describe, it, expect } from 'vitest';
import tabActivation from '../src/shared/tab_activation.cjs';

const { nextActiveAfterClose } = tabActivation;

/** 造一组场景：order 是关之前的标签条顺序，closing 是要关的那一页。 */
function plan(order, closing, groupOf) {
  const remaining = order.filter((id) => id !== closing);
  return nextActiveAfterClose({ order, closing, remaining, groupOf });
}

const H = 'human';
/** 手写归属表：没列出来的都算人的页。 */
const groups = (map) => (id) => map[id] || H;

describe('nextActiveAfterClose：组内关页', () => {
  const g = groups({ 2: 'agent:a', 3: 'agent:a', 4: 'agent:a' });

  it('TA-1 关组内中间那页 → 组内前一个', () => {
    expect(plan([1, 2, 3, 4], 3, g)).toEqual({ tab: 2, scope: 'group' });
  });

  it('TA-2 关组内第一页 → 前边没了，看组内后一个', () => {
    expect(plan([1, 2, 3, 4], 2, g)).toEqual({ tab: 3, scope: 'group' });
  });

  it('TA-3 组内页与人的页交错时，**只在组内挑**（不许跳到更近的人的页）', () => {
    // 关 4（组内第二页），全局最近的前一个是 3（人的页），但组内还有 2。
    const t = groups({ 2: 'agent:a', 4: 'agent:a' });
    expect(plan([1, 2, 3, 4, 5], 4, t)).toEqual({ tab: 2, scope: 'group' });
  });

  it('TA-4 组里只剩这一页 → 组没了，落到全局前一个', () => {
    const t = groups({ 2: 'agent:a' });
    expect(plan([1, 2, 3], 2, t)).toEqual({ tab: 1, scope: 'human' });
  });

  it('TA-5 组在标签条最前面（没有前一个）→ 落到全局后一个', () => {
    const t = groups({ 1: 'agent:a' });
    expect(plan([1, 2, 3], 1, t)).toEqual({ tab: 2, scope: 'human' });
  });

  it('TA-6 无痕组同理（判据只看"是不是 human"，不看组名）', () => {
    const t = groups({ 2: 'private:1', 3: 'private:1' });
    expect(plan([1, 2, 3], 3, t)).toEqual({ tab: 2, scope: 'group' });
    expect(plan([1, 2, 3], 2, t)).toEqual({ tab: 3, scope: 'group' });
  });
});

describe('nextActiveAfterClose：人的页', () => {
  it('TA-7 关中间那页 → 前一个', () => {
    expect(plan([1, 2, 3], 2, groups({}))).toEqual({ tab: 1, scope: 'human' });
  });

  it('TA-8 关第一页 → 后一个', () => {
    expect(plan([1, 2, 3], 1, groups({}))).toEqual({ tab: 2, scope: 'human' });
  });

  it('TA-9 关最后一页 → 前一个', () => {
    expect(plan([1, 2, 3], 3, groups({}))).toEqual({ tab: 2, scope: 'human' });
  });

  it('TA-10 只剩这一页 → null（调用方补一页）', () => {
    expect(plan([7], 7, groups({}))).toBe(null);
  });
});

describe('nextActiveAfterClose：不跨组（2026-12-05 用户强调）', () => {
  it('TA-15 组空了，人这边一页都没有、别的组还有页 → null（补人的页，别进别的组）', () => {
    const t = groups({ 2: 'agent:a', 3: 'agent:b' });
    expect(plan([2, 3], 2, t)).toBe(null);
  });

  it('TA-16 关人的页时只剩别的组的页 → null（不跳进 agent 的屋子）', () => {
    const t = groups({ 2: 'agent:a', 3: 'private:1' });
    expect(plan([1, 2, 3], 1, t)).toBe(null);
  });

  it('TA-17 人这边有页时，跳过夹在中间的其他组页（就近但不跨组）', () => {
    // 顺序：人1、组A、组B、人2；关组A的页 → 人这边挑"位置最近的"，即人1（前面）
    const t = groups({ 2: 'agent:a', 3: 'agent:b' });
    expect(plan([1, 2, 3, 4], 2, t)).toEqual({ tab: 1, scope: 'human' });
  });
});

describe('nextActiveAfterClose：不抛、不乱跳', () => {
  it('TA-11 要关的那页不在 order 里 → 退回"剩下里的第一个"，不抛', () => {
    expect(plan([1, 2, 3], 99, groups({}))).toEqual({ tab: 1, scope: 'human' });
  });

  it('TA-12 空输入 / 垃圾参数 → null，不抛', () => {
    expect(nextActiveAfterClose({})).toBe(null);
    expect(nextActiveAfterClose(null)).toBe(null);
    expect(nextActiveAfterClose({ order: 'x', remaining: 5, closing: 1, groupOf: 0 })).toBe(null);
  });

  it('TA-13 没有任何剩余页 → null', () => {
    expect(nextActiveAfterClose({ order: [1], closing: 1, remaining: [], groupOf: () => H })).toBe(null);
  });

  it('TA-14 groupOf 抛错不该把关页带崩（按人的页处理，仍有落点）', () => {
    const boom = () => { throw new Error('boom'); };
    expect(nextActiveAfterClose({ order: [1, 2], closing: 2, remaining: [1], groupOf: boom }))
      .toEqual({ tab: 1, scope: 'human' });
  });
});
