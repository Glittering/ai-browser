// tests/test_tab_bar_layout.js — 标签栏分组布局的判据。
//
// 组的展示模型：标签条上永远只有 pill + **当前正在看的那一页**。
//   · 悬停 pill  → 竖向浮层列表（open）
//   · 点击 pill  → 标签组大页面（page，主进程状态驱动高亮）
// 判据抽成纯函数（renderer/tab_bar_layout.js），在这里钉死。
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// 这个文件由标签栏用 <script src> 加载（经典脚本），所以是 UMD 形态、没有 ESM
// 具名导出：require 的返回值是空命名空间，真正的对象挂在全局上。
require('../src/renderer/tab_bar_layout.js');
const L = globalThis.TabBarLayout;

const human = (id, extra = {}) => ({ id, group: 'human', group_label: '我的标签页', title: 'h' + id, ...extra });
const agent = (id, group, extra = {}) => ({
  id, group, group_label: group === 'agent:a' ? 'Claude' : 'Cursor',
  group_color: group === 'agent:a' ? '#7c6cf0' : '#3fb6a8',
  group_limit: 8, title: 'a' + id, ...extra,
});

describe('TBL 归组与顺序', () => {
  it('TBL-1 人的标签页平铺，agent 的组折叠成一个 pill；组内页数/上限/颜色都带上', () => {
    const tabs = [human(1, { active: true }), agent(2, 'agent:a'), agent(3, 'agent:a')];
    const v = L.build(tabs, L.empty());
    expect(v.items.map((i) => i.type)).toEqual(['tab', 'group']);
    const pill = v.items[1];
    expect(pill).toMatchObject({ id: 'agent:a', label: 'Claude', count: 2, limit: 8, color: '#7c6cf0', open: false });
  });

  it('TBL-2 顺序按"每组第一页出现的位置"，不是按组名排序', () => {
    const tabs = [agent(1, 'agent:b'), human(2, { active: true }), agent(3, 'agent:a')];
    const v = L.build(tabs, L.empty());
    expect(v.items.map((i) => (i.type === 'group' ? i.id : 'tab'))).toEqual(['agent:b', 'tab', 'agent:a']);
  });

  it('TBL-2b 块顺序与侧栏一致：组后面新建的人页仍排在组后面，不会被挪到组前', () => {
    const tabs = [human(1, { active: true }), agent(2, 'agent:a'), human(3)];
    const v = L.build(tabs, L.empty());
    expect(v.items.map((i) => (i.type === 'group' ? 'group:' + i.id : 'tab:' + i.tab.id)))
      .toEqual(['tab:1', 'group:agent:a', 'tab:3']);
  });

  it('TBL-3 悬停列表 / 组页面开着都不会把整组摊进标签条', () => {
    const tabs = [human(1, { active: true }), agent(2, 'agent:a'), agent(3, 'agent:a')];
    const v1 = L.build(tabs, { open: 'agent:a', page: null });
    expect(v1.items.map((i) => (i.type === 'group' ? 'pill:' + i.open : 'tab:' + i.tab.id)))
      .toEqual(['tab:1', 'pill:true']);
    const v2 = L.build(tabs, { open: null, page: 'agent:a' });
    expect(v2.items.map((i) => (i.type === 'group' ? 'pill:' + i.open : 'tab:' + i.tab.id)))
      .toEqual(['tab:1', 'pill:true']);
  });

  it('TBL-4 正在看的那一页属于某个组 → 标签条上只多"那一页"，不是整组', () => {
    const tabs = [human(1), agent(2, 'agent:a'), agent(3, 'agent:a', { active: true }), agent(4, 'agent:a')];
    const v = L.build(tabs, L.empty());
    expect(v.activeGroup).toBe('agent:a');
    expect(v.items.map((i) => (i.type === 'group' ? 'pill' : 'tab:' + i.tab.id)))
      .toEqual(['tab:1', 'pill', 'tab:3']);
    const shown = v.items[2];
    expect(shown.inGroup).toBe(true);
    expect(shown.color).toBe('#7c6cf0');
  });

  it('TBL-4b 活跃页在人的标签里时，agent 组一个都不露页', () => {
    const tabs = [human(1, { active: true }), agent(2, 'agent:a'), agent(3, 'agent:a')];
    const v = L.build(tabs, L.empty());
    expect(v.items.map((i) => (i.type === 'group' ? 'pill' : 'tab'))).toEqual(['tab', 'pill']);
  });
});

describe('TBL 悬停 / 组页面高亮', () => {
  it('TBL-5 悬停开竖向列表；同组列表已开不再改动；大页面开着时悬停照样开列表', () => {
    let s = L.hover(L.empty(), 'agent:a');
    expect(s).toEqual({ open: 'agent:a', page: null });
    expect(L.hover(s, 'agent:a')).toEqual(s);
    // 页面开着时必须还能悬停出竖列表（两层共存，互不顶替）
    expect(L.hover({ open: null, page: 'agent:a' }, 'agent:a')).toEqual({ open: 'agent:a', page: 'agent:a' });
    expect(L.hover({ open: null, page: 'agent:a' }, 'agent:b')).toEqual({ open: 'agent:b', page: 'agent:a' });
  });

  it('TBL-6 悬停人的组没有任何作用', () => {
    expect(L.hover(L.empty(), 'human')).toEqual({ open: null, page: null });
  });

  it('TBL-7 close() 只清悬停浮层，不碰组页面高亮；empty() 两者都清', () => {
    expect(L.close({ open: 'agent:a', page: 'agent:b' })).toEqual({ open: null, page: 'agent:b' });
    expect(L.close(L.empty())).toEqual({ open: null, page: null });
    expect(L.empty()).toEqual({ open: null, page: null });
  });
});

// 无痕组（人点「+无痕」开的那种）：走的是同一套 pill 渲染，但语义不同。
describe('TBL 无痕组', () => {
  it('TBL-11 无痕组折叠成一个 pill，和 agent 组一样可悬停/打开页面', () => {
    const priv = {
      id: 9, group: 'private:1', group_label: '无痕 1', group_color: '#8f8f96',
      private: true, title: 'p', url: 'https://example.com',
    };
    const view = L.build([human(1), priv], L.empty());
    const pill = view.items.find((i) => i.type === 'group');
    expect(pill && pill.id).toBe('private:1');
    expect(pill && pill.label).toBe('无痕 1');
    expect(pill && pill.count).toBe(1);
    expect(pill && pill.limit).toBe(null);
    expect(L.hover(L.empty(), 'private:1').open).toBe('private:1');
    const pageView = L.build([human(1), priv], { open: null, page: 'private:1' });
    expect(pageView.items.find((i) => i.type === 'group').open).toBe(true);
  });
});

describe('TBL 当前组必须看得出来', () => {
  it('TBL-12 活跃页所在的 pill 带 active，其余组不带', () => {
    const tabs = [
      human(1),
      { id: 2, group: 'private:1', group_label: '无痕 1', private: true, title: 'p', active: true },
      agent(3, 'agent:a'),
    ];
    const v = L.build(tabs, L.empty());
    const pills = v.items.filter((i) => i.type === 'group');
    expect(pills.find((p) => p.id === 'private:1').active).toBe(true);
    expect(pills.find((p) => p.id === 'agent:a').active).toBe(false);
    expect(v.activeGroup).toBe('private:1');
  });

  it('TBL-13 活跃页在人的标签里：没有任何 pill 是 active（否则会同时亮两个）', () => {
    const tabs = [human(1, { active: true }), agent(2, 'agent:a'), agent(3, 'agent:b')];
    const v = L.build(tabs, L.empty());
    expect(v.items.filter((i) => i.type === 'group').every((p) => p.active === false)).toBe(true);
    expect(v.activeGroup).toBe('human');
  });

  it('TBL-14 换到另一组的那页 → active 跟着换（同一时刻只有一个）', () => {
    const tabs = [agent(1, 'agent:a'), agent(2, 'agent:b', { active: true })];
    const v = L.build(tabs, L.empty());
    const act = v.items.filter((i) => i.type === 'group').filter((p) => p.active);
    expect(act.map((p) => p.id)).toEqual(['agent:b']);
  });
});

describe('TBL 结构签名', () => {
  it('TBL-10 标签 / 归属 / 活跃页变化会换签名；浮层与组页面开合**不会**', () => {
    const tabs = [human(1, { active: true }), agent(2, 'agent:a')];
    const base = L.signature(tabs);
    expect(L.signature([...tabs, agent(3, 'agent:a')])).not.toBe(base);   // 增删页
    expect(L.signature([{ ...tabs[0] }, { ...tabs[1], group: 'agent:b' }])).not.toBe(base); // 换组
    const other = [{ ...tabs[0], active: false }, { ...tabs[1], active: true }];
    expect(L.signature(other)).not.toBe(base);
    expect(L.signature([{ ...tabs[0], title: '新标题' }, tabs[1]])).toBe(base);
    // 开合状态不算结构 —— 算了会重建 DOM、换掉鼠标底下的 pill（2026-12-01 闪烁 bug）
    expect(L.signature(tabs, { open: 'agent:a', page: null })).toBe(base);
    expect(L.signature(tabs, { open: null, page: 'agent:a' })).toBe(base);
  });
});
