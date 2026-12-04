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

// 2026-12-04：无痕组里开不出第二页（用户报的）。两条路都钉住 ——
//   浮层上的「+」显式点名组；标签栏的「+」跟着当前页走（只认无痕组）。
// 判据的关键是"**不**跟着走"的那两种情况：agent 组与人的普通页。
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

  it('TN-8 当前页在无痕组 → 「+」跟着进同一组（浏览器惯例）', () => {
    const pm = makePmWithGroups();
    const r = handleTabNew({
      pageManager: pm,
      startUrl: 'about:blank',
      activeGroup: () => 'private:1',
    });
    expect(r).toEqual({ ok: true, group: 'private:1', tab: 9 });
    expect(pm.calls[0].kind).toBe('inGroup');
  });

  it('TN-9 当前页在 agent 组 / 人的页 → 不跟（人的页跑进 agent 组会打乱它的页数与清理）', () => {
    for (const gid of ['agent:7', null]) {
      const pm = makePmWithGroups();
      const r = handleTabNew({ pageManager: pm, activeGroup: () => gid });
      expect(r, String(gid)).toEqual({ ok: true });
      expect(pm.calls, String(gid)).toEqual([{ kind: 'plain', url: undefined }]);
    }
  });

  it('TN-10 activeGroup 自己抛错也不许把开页带崩（按普通开页处理）', () => {
    const pm = makePmWithGroups();
    const r = handleTabNew({ pageManager: pm, activeGroup: () => { throw new Error('boom'); } });
    expect(r).toEqual({ ok: true });
    expect(pm.calls[0].kind).toBe('plain');
  });

  it('TN-11 group 传空串/非字符串 = 没点名（不能因此报错，也不能乱进组）', () => {
    for (const v of ['', 0, null, undefined, {}, []]) {
      const pm = makePmWithGroups();
      const r = handleTabNew({ pageManager: pm }, { group: v });
      expect(r, JSON.stringify(v)).toEqual({ ok: true });
      expect(pm.calls[0].kind, JSON.stringify(v)).toBe('plain');
    }
  });
});
