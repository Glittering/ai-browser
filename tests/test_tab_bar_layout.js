// tests/test_tab_bar_layout.js — 标签栏分组布局的判据。
//
// 为什么为这点 UI 逻辑写单测：它决定"哪一页是谁的、标签条上露不露、点开看谁的"。
// 挂在界面上时，唯一的验证方式是人把鼠标移上去 —— 那种验证不会在 CI 里发生，
// 也不会在改别的代码时提醒你它坏了。把判据抽成纯函数（renderer/tab_bar_layout.js）
// 就能在这里钉死。
//
// 2026-12-01 模型换过一次：组不再"就地横向摊开"，而是悬停出竖向浮层 / 点击出
// 缩略图宫格。所以 TBL-3/4/5/7/8 的断言跟着改了 —— 这里锁的是新契约：
//   标签条上永远只有 pill + **当前正在看的那一页**，其余都在浮层里。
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
    // [h1, group a, h2] —— 侧栏显示 h1 → 组 → h2，标签条也必须是同一顺序
    const tabs = [human(1, { active: true }), agent(2, 'agent:a'), human(3)];
    const v = L.build(tabs, L.empty());
    expect(v.items.map((i) => (i.type === 'group' ? 'group:' + i.id : 'tab:' + i.tab.id)))
      .toEqual(['tab:1', 'group:agent:a', 'tab:3']);
  });

  it('TBL-3 面板开着也不会把整组摊进标签条（摊开会把标签条挤满，正是要修的问题）', () => {
    const tabs = [human(1, { active: true }), agent(2, 'agent:a'), agent(3, 'agent:a')];
    const v = L.build(tabs, { open: 'agent:a', mode: 'list' });
    expect(v.items.map((i) => (i.type === 'group' ? 'pill:' + i.open : 'tab:' + i.tab.id)))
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

describe('TBL 悬停 / 点击 / 收起', () => {
  it('TBL-5 悬停开竖向列表；重复悬停同组不再改动（否则会把宫格打回列表）', () => {
    let s = L.hover(L.empty(), 'agent:a');
    expect(s).toEqual({ open: 'agent:a', mode: 'list' });
    s = L.hover({ open: 'agent:a', mode: 'grid' }, 'agent:a');
    expect(s).toEqual({ open: 'agent:a', mode: 'grid' });   // 宫格保持
  });

  it('TBL-6 悬停人的组没有任何作用（人的页没有浮层）', () => {
    expect(L.hover(L.empty(), 'human')).toEqual({ open: null, mode: 'list' });
    expect(L.grid(L.empty(), 'human')).toEqual({ open: null, mode: 'list' });
  });

  it('TBL-7 点击 pill = 开宫格；同一组再点 = 收起', () => {
    let s = L.grid(L.empty(), 'agent:a');
    expect(s).toEqual({ open: 'agent:a', mode: 'grid' });
    expect(L.grid(s, 'agent:a')).toEqual({ open: null, mode: 'list' });
  });

  it('TBL-8 从列表点一下 → 升级成宫格；换组直接开宫格', () => {
    expect(L.grid({ open: 'agent:a', mode: 'list' }, 'agent:a'))
      .toEqual({ open: 'agent:a', mode: 'grid' });
    expect(L.grid({ open: 'agent:a', mode: 'grid' }, 'agent:b'))
      .toEqual({ open: 'agent:b', mode: 'grid' });
  });

  it('TBL-9 close() 收回到空状态', () => {
    expect(L.close()).toEqual({ open: null, mode: 'list' });
  });
});

// 无痕组（人点「+无痕」开的那种）：走的是同一套 pill 渲染，但语义不同 ——
// 它是一次性的，所以组名/颜色由主进程给，布局层只负责"不是 human 就折叠"。
describe('TBL 无痕组', () => {
  it('TBL-11 无痕组折叠成一个 pill，和 agent 组一样可以悬停/点击', () => {
    const priv = {
      id: 9, group: 'private:1', group_label: '无痕 1', group_color: '#8f8f96',
      private: true, title: 'p', url: 'https://example.com',
    };
    const view = L.build([human(1), priv], L.empty());
    const pill = view.items.find((i) => i.type === 'group');
    expect(pill && pill.id).toBe('private:1');
    expect(pill && pill.label).toBe('无痕 1');
    expect(pill && pill.count).toBe(1);
    // 无痕组没有"每组上限"：别给一个 8 让人以为最多开 8 页（以前就是这样）
    expect(pill && pill.limit).toBe(null);
    // 悬停/点击对任何非 human 组都成立（判据里没有"是不是 agent"）
    expect(L.hover(L.empty(), 'private:1').open).toBe('private:1');
    expect(L.grid(L.empty(), 'private:1').mode).toBe('grid');
  });
});

describe('TBL 当前组必须看得出来（2026-12-05）', () => {
  // 用户原话：「现在如果选中了一个组，点 + 会在组里添加。但是选中哪个组这个事情，
  // 显示的不明显。比如当前我选中的无痕 1，但是标签栏看到的是百度。」
  // 判据放在 build() 里（而不是渲染层自己比 id）：这样"哪一组算当前"只有一处实现，
  // 也才能在 vitest 里钉住。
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
  it('TBL-10 标签 / 归属 / 活跃页变化会换签名；浮层开合**不会**', () => {
    const tabs = [human(1, { active: true }), agent(2, 'agent:a')];
    const base = L.signature(tabs);
    expect(L.signature([...tabs, agent(3, 'agent:a')])).not.toBe(base);   // 增删页
    expect(L.signature([{ ...tabs[0] }, { ...tabs[1], group: 'agent:b' }])).not.toBe(base); // 换组
    // 活跃页变了 → 标签条上挂出来的那一页也变，必须重建
    const other = [{ ...tabs[0], active: false }, { ...tabs[1], active: true }];
    expect(L.signature(other)).not.toBe(base);
    // 只是标题变了不算结构变化（标题走轻量更新，重建会把滚动位置冲掉）
    expect(L.signature([{ ...tabs[0], title: '新标题' }, tabs[1]])).toBe(base);
    // 浮层开合也不算 —— 算了就会重建 DOM，把鼠标底下那个 pill 换掉，
    // 于是"点开宫格"变成"点开又被自己关掉"（2026-12-01 的闪烁 bug）。
    expect(L.signature(tabs, { open: 'agent:a', mode: 'grid' })).toBe(base);
  });
});
