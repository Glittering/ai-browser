// tests/test_tab_order.js — 标签条/侧栏统一排序 + 拖拽排序的纯函数判据。
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tabOrder = require('../src/shared/tab_order.cjs');

const entries = (spec) => spec.map(([id, group]) => ({ id, group: group || 'human' }));

describe('tab_order 块顺序', () => {
  it('TO-1 组整体占一块，位置取第一页出现处；组后的人页仍在组后', () => {
    const b = tabOrder.blocksOf(entries([[1, 'human'], [2, 'agent:a'], [3, 'human'], [4, 'agent:a']]));
    expect(b.map((x) => x.key)).toEqual(['tab:1', 'group:agent:a', 'tab:3']);
    expect(b[1].ids).toEqual([2, 4]);
  });

  it('TO-2 拖人页到组前/组后（块级移动）', () => {
    const cur = entries([[1, 'human'], [2, 'agent:a'], [3, 'human'], [4, 'agent:a']]);
    // 把 3 移到组前
    expect(tabOrder.reorderIds(cur, { kind: 'tab', id: 3, before: { kind: 'group', id: 'agent:a' } }))
      .toEqual([1, 3, 2, 4]);
    // 把 1 移到末尾（组块保持整体 2,4，人页 3 在组后）
    expect(tabOrder.reorderIds(cur, { kind: 'tab', id: 1, before: null }))
      .toEqual([2, 4, 3, 1]);
  });

  it('TO-3 拖整个组：组内成员保持相对顺序一起移动', () => {
    const cur = entries([[1, 'human'], [2, 'agent:a'], [3, 'human'], [4, 'agent:a'], [5, 'private:1']]);
    expect(tabOrder.reorderIds(cur, { kind: 'group', id: 'agent:a', before: { kind: 'tab', id: 1 } }))
      .toEqual([2, 4, 1, 3, 5]);
    expect(tabOrder.reorderIds(cur, { kind: 'group', id: 'agent:a', before: null }))
      .toEqual([1, 3, 5, 2, 4]);
  });

  it('TO-4 来源/目标不存在或指向自己时不做移动', () => {
    const cur = entries([[1, 'human'], [2, 'agent:a']]);
    expect(tabOrder.reorderIds(cur, { kind: 'tab', id: 99, before: null })).toBeNull();
    expect(tabOrder.reorderIds(cur, { kind: 'tab', id: 1, before: { kind: 'tab', id: 99 } })).toBeNull();
    expect(tabOrder.reorderIds(cur, { kind: 'group', id: 'agent:a', before: { kind: 'group', id: 'agent:a' } })).toBeNull();
    expect(tabOrder.reorderIds(cur, { kind: 'bad', id: 1, before: null })).toBeNull();
  });
});
