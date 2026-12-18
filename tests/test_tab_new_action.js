// tests/test_tab_new_action.js — 标签栏「+」/「+无痕」背后的判据（TN-*）
//
// 这一段以前只能靠"人点一下"验证：ipcMain 回调要 electron，vitest 加载不了。
// 判据搬进 main/tab_new_action.js 之后，这里钉住三件事：
//   1. 只有 `private === true` 才是无痕组 —— 缺失/假值/字符串 "true" 都按普通开页；
//   2. 失败时**必须**给人回执（不能点了没反应），且错误码原样带回；
//   3. startUrl 透传（新页打开哪个地址是产品行为，不该在这里被改掉）。
import { describe, it, expect } from 'vitest';
import { handleTabNew } from '../src/main/tab_new_action.js';

function makePm() {
  const calls = [];
  return {
    calls,
    newTab: (url) => { calls.push({ kind: 'plain', url }); return 1; },
    newPrivateTab: (url) => { calls.push({ kind: 'private', url }); return 2; },
  };
}

describe('tab:new 的判据', () => {
  it('TN-1 不传参数 = 普通开页（老标签栏 / 脚本 send("tab:new") 的行为不能变）', () => {
    const pm = makePm();
    expect(handleTabNew({ pageManager: pm, startUrl: 'https://example.com' })).toEqual({ ok: true });
    expect(pm.calls).toEqual([{ kind: 'plain', url: 'https://example.com' }]);
  });

  it('TN-2 private:true 才开无痕组', () => {
    const pm = makePm();
    expect(handleTabNew({ pageManager: pm, startUrl: 'about:blank' }, { private: true }))
      .toEqual({ ok: true, private: true });
    expect(pm.calls).toEqual([{ kind: 'private', url: 'about:blank' }]);
  });

  it('TN-3 只有严格 true：假值一律按普通开页（避免"多点一下就多一个无痕组"）', () => {
    for (const v of [1, 'true', 'yes', {}, [], 0, false, null, undefined]) {
      const pm = makePm();
      const r = handleTabNew({ pageManager: pm }, { private: v });
      expect(r, `private=${JSON.stringify(v)}`).toEqual({ ok: true });
      expect(pm.calls[0].kind, `private=${JSON.stringify(v)}`).toBe('plain');
    }
  });

  it('TN-4 失败要有回执 + 错误码，且不能抛出去（IPC 回调里抛会变成 uncaught）', () => {
    const pm = makePm();
    pm.newPrivateTab = () => {
      const e = new Error('too many incognito groups (8)');
      e.code = 'profile_limit';
      throw e;
    };
    const notes = [];
    const r = handleTabNew({ pageManager: pm, notify: (m) => notes.push(m) }, { private: true });
    expect(r.ok).toBe(false);
    expect(r.error).toBe('profile_limit');
    expect(r.private).toBe(true);
    expect(notes.length).toBe(1);
    expect(notes[0]).toContain('incognito');
  });

  it('TN-5 没有 pageManager 时安静失败（早期/异常时序不该把主进程打挂）', () => {
    expect(handleTabNew({}).ok).toBe(false);
    expect(handleTabNew().ok).toBe(false);
  });
});

// 2026-12-05：用户明确要求「+」只加普通网页 —— 撤销 v2.9.1 的"跟着当前页走"。
// 理由（原话）：「现在如果选中了一个组，点 + 会在组里添加。但是选中哪个组这个事情，
// 显示的不明显。比如当前我选中的无痕 1，但是标签栏看到的是百度。这样会很容易误操作。」
//
// 所以这里钉的是两件事：
//   1. 显式 group（pill 上的「＋」、浮层底部的「＋」）→ 进那一组；
//   2. 没有显式 group → **永远**普通页，哪怕当前看的就是无痕组里的页。
//      后者必须连 activeGroup 都不去读 —— 只要判据里还留着"当前组"这条路，
//      以后就会有人再把它接回来。
describe('tab:new 进已有组（TN-6..）', () => {
  function makePmWithGroups() {
    const calls = [];
    const kinds = { 'private:1': 'private', 'agent:7': 'agent' };
    return {
      calls,
      newTab: (url) => { calls.push({ kind: 'plain', url }); return 1; },
      newPrivateTab: (url) => { calls.push({ kind: 'private', url }); return 2; },
      newTabInGroup: (g, url) => { calls.push({ kind: 'inGroup', group: g, url }); return 9; },
      groupMeta: (g) => ({ id: g, kind: kinds[g] || 'agent', label: g }),
    };
  }

  it('TN-6 显式 group：走 newTabInGroup，不新建组也不新建池', () => {
    const pm = makePmWithGroups();
    const r = handleTabNew({ pageManager: pm, startUrl: 'https://example.com' }, { group: 'private:1' });
    expect(r).toEqual({ ok: true, group: 'private:1', tab: 9 });
    expect(pm.calls).toEqual([{ kind: 'inGroup', group: 'private:1', url: 'https://example.com' }]);
  });

  it('TN-7 显式 group 但这一版没有该能力：明确报错，不静默落公共池', () => {
    const pm = makePm();
    const notes = [];
    const r = handleTabNew({ pageManager: pm, notify: (m) => notes.push(m) }, { group: 'private:1' });
    expect(r.ok).toBe(false);
    expect(r.error).toBe('group_not_supported');
    expect(pm.calls).toEqual([]);
    expect(notes.length).toBe(1);
  });

  it('TN-8 标签栏「+」只开普通页：当前页在无痕组里也不跟（用户 2026-12-05 要求）', () => {
    const pm = makePmWithGroups();
    // 就算调用方好心把"当前组"传进来，也不许它影响落点。
    let asked = 0;
    const r = handleTabNew({
      pageManager: pm,
      startUrl: 'about:blank',
      activeGroup: () => { asked += 1; return 'private:1'; },
    });
    expect(r).toEqual({ ok: true });
    expect(pm.calls).toEqual([{ kind: 'plain', url: 'about:blank' }]);
    expect(asked).toBe(0);
  });

  it('TN-9 当前页在 agent 组里同样不跟（人的页跑进 agent 组会打乱它的页数与清理）', () => {
    const pm = makePmWithGroups();
    const r = handleTabNew({ pageManager: pm, activeGroup: () => 'agent:7' });
    expect(r).toEqual({ ok: true });
    expect(pm.calls).toEqual([{ kind: 'plain', url: undefined }]);
  });

  it('TN-10 group 传空串/非字符串 = 没点名（不能因此报错，也不能乱进组）', () => {
    for (const v of ['', 0, null, undefined, {}, []]) {
      const pm = makePmWithGroups();
      const r = handleTabNew({ pageManager: pm }, { group: v });
      expect(r, JSON.stringify(v)).toEqual({ ok: true });
      expect(pm.calls[0].kind, JSON.stringify(v)).toBe('plain');
    }
  });

  it('TN-11 group 与 private 同时给：private 优先（「+无痕」不该被 group 抢走）', () => {
    const pm = makePmWithGroups();
    const r = handleTabNew({ pageManager: pm }, { private: true, group: 'private:1' });
    expect(r).toEqual({ ok: true, private: true });
    expect(pm.calls[0].kind).toBe('private');
  });
});

// 2026-12-18：点「+」新开的一页必须插在选中/激活标签（或激活组）的后面，而不是永远追加到末尾。
describe('tab:new 插入位置（TN-12..）', () => {
  function makeOrderedPm(order, groups, activeTab) {
    const calls = [];
    const tabs = new Map(order.map((id) => [id, {}]));
    return {
      calls,
      tabs,
      activeTab,
      groupOfTab: (id) => groups[id] || 'human',
      newTab: (url, opts) => { calls.push({ kind: 'plain', url, opts }); return 99; },
      newPrivateTab: (url, opts) => { calls.push({ kind: 'private', url, opts }); return 100; },
    };
  }

  it('TN-12 激活的是普通页：插在那一页后面', () => {
    const pm = makeOrderedPm([1, 2, 3], {}, 2);
    handleTabNew({ pageManager: pm, startUrl: 'about:blank' });
    expect(pm.calls[0].opts).toEqual({ insertAfterTabId: 2 });
  });

  it('TN-13 激活的是组里的一页：插在整组块后面（锚点取该组第一页）', () => {
    const pm = makeOrderedPm([1, 2, 3, 4], { 2: 'agent:a', 3: 'agent:a' }, 3);
    handleTabNew({ pageManager: pm, startUrl: 'about:blank' });
    expect(pm.calls[0].opts).toEqual({ insertAfterTabId: 2 });
  });

  it('TN-14 「+无痕」同样插在激活标签后面', () => {
    const pm = makeOrderedPm([1, 2, 3], {}, 2);
    handleTabNew({ pageManager: pm, startUrl: 'about:blank' }, { private: true });
    expect(pm.calls[0]).toMatchObject({ kind: 'private', opts: { insertAfterTabId: 2 } });
  });
});
