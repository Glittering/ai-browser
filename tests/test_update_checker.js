import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createUpdateChecker, UPDATE_CHECK_INTERVAL_MS } from '../src/main/update_checker.js';
import updateUtil from '../src/shared/update_check.cjs';

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-browser-update-'));
});
afterEach(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

const okFetch = (version, calls) => async (url, init) => {
  if (calls) calls.push({ url, init });
  return { ok: true, status: 200, json: async () => ({ version }) };
};

describe('UpdateChecker', () => {
  it('UC-1 首次检查请求固定 registry 地址并返回 update 判据', async () => {
    const calls = [];
    let now = 1_700_000_000_000;
    const c = createUpdateChecker({ userDataDir: dir, current: '3.2.0', fetchImpl: okFetch('3.3.0', calls), now: () => now });
    const r = await c.check();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(updateUtil.REGISTRY_LATEST_URL);
    expect(calls[0].init.headers.accept).toBe('application/json');
    expect(r.ok).toBe(true);
    expect(r.cached).toBe(false);
    expect(r.update_available).toBe(true);
    expect(r.latest).toBe('3.3.0');
    expect(r.release_url).toBe(updateUtil.RELEASES_URL);
    expect(r.checked_at).toBe(new Date(now).toISOString());
    expect(c.snapshot()).toMatchObject({ current: '3.2.0', latest: '3.3.0', status: 'update', update_available: true });
  });

  it('UC-2 24h 内非强制检查命中缓存、不重复打网络；force 绕过限频', async () => {
    const calls = [];
    let now = 5_000_000;
    const c = createUpdateChecker({ userDataDir: dir, current: '3.2.0', fetchImpl: okFetch('3.3.0', calls), now: () => now });
    await c.check();
    now += UPDATE_CHECK_INTERVAL_MS - 1;
    const r2 = await c.check();
    expect(r2.cached).toBe(true);
    expect(calls).toHaveLength(1);
    now += 2;
    const r3 = await c.check();           // 越过 24h → 再查
    expect(r3.cached).toBe(false);
    expect(calls).toHaveLength(2);
    now += 10;
    const r4 = await c.check({ force: true }); // 手动检查无视 24h
    expect(r4.cached).toBe(false);
    expect(calls).toHaveLength(3);
  });

  it('UC-3 网络失败返回 ok:false 不抛、保留上次成功结果，并记下尝试时间避免每次启动都超时', async () => {
    let now = 10_000_000;
    let fail = false;
    const fetchImpl = async () => {
      if (fail) throw new Error('ECONNREFUSED');
      return { ok: true, status: 200, json: async () => ({ version: '3.3.0' }) };
    };
    const c = createUpdateChecker({ userDataDir: dir, current: '3.2.0', fetchImpl, now: () => now });
    await c.check();
    fail = true;
    now += UPDATE_CHECK_INTERVAL_MS + 1;
    const bad = await c.check();
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('ECONNREFUSED');
    // 上次成功查到的"有新版"不能被一次失败抹掉
    expect(bad.update_available).toBe(true);
    expect(bad.latest).toBe('3.3.0');
    // 失败也算一次尝试 → 24h 内非强制检查不再打网络
    const cached = await c.check();
    expect(cached.cached).toBe(true);
    expect(cached.ok).toBe(true);
  });

  it('UC-4 HTTP 非 2xx / 非法 version / prerelease 都不当作有效结果', async () => {
    for (const fetchImpl of [
      async () => ({ ok: false, status: 503, json: async () => ({}) }),
      async () => ({ ok: true, status: 200, json: async () => ({ version: 'not-a-version' }) }),
      async () => ({ ok: true, status: 200, json: async () => ({ version: '3.3.0-beta.1' }) }),
      async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } }),
    ]) {
      const c = createUpdateChecker({ userDataDir: dir, current: '3.2.0', fetchImpl, now: () => Date.now() });
      const r = await c.check({ force: true });
      expect(r.ok).toBe(false);
      expect(r.update_available).toBe(false);
      expect(r.latest).toBe(null);
      expect(r.status).toBe('unknown');
    }
  });

  it('UC-5 超时按时返回失败（即使 fetch 永不 resolve）', async () => {
    const t0 = Date.now();
    const c = createUpdateChecker({
      userDataDir: dir, current: '3.2.0', timeoutMs: 30,
      fetchImpl: () => new Promise(() => {}),
    });
    const r = await c.check();
    expect(r.ok).toBe(false);
    expect(r.error).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('UC-6 onStateChange 只在查到新版本号变化时回调；相同版本/失败不重复提示', async () => {
    const onChange = vi.fn();
    let version = '3.3.0';
    let fail = false;
    const fetchImpl = async () => {
      if (fail) throw new Error('offline');
      return { ok: true, status: 200, json: async () => ({ version }) };
    };
    const c = createUpdateChecker({ userDataDir: dir, current: '3.2.0', fetchImpl, onStateChange: onChange });
    await c.check();
    expect(onChange).toHaveBeenCalledTimes(1);
    await c.check({ force: true });     // 还是 3.3.0，不再提示
    expect(onChange).toHaveBeenCalledTimes(1);
    fail = true;
    await c.check({ force: true });
    expect(onChange).toHaveBeenCalledTimes(1);
    fail = false;
    version = '3.4.0';
    await c.check({ force: true });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls[1][0].latest).toBe('3.4.0');
  });

  it('UC-7 缓存跨实例生效；损坏缓存被忽略', async () => {
    const calls = [];
    let now = 20_000_000;
    const c1 = createUpdateChecker({ userDataDir: dir, current: '3.2.0', fetchImpl: okFetch('3.3.0', calls), now: () => now });
    await c1.check();
    const c2 = createUpdateChecker({ userDataDir: dir, current: '3.2.0', fetchImpl: okFetch('9.9.9', calls), now: () => now + 1000 });
    expect(c2.snapshot().latest).toBe('3.3.0');
    const r = await c2.check();
    expect(r.cached).toBe(true);
    expect(calls).toHaveLength(1);

    fs.writeFileSync(path.join(dir, '.update-check.json'), '{broken');
    const c3 = createUpdateChecker({ userDataDir: dir, current: '3.2.0', fetchImpl: okFetch('3.3.0', calls), now: () => now + 2000 });
    expect(c3.snapshot().latest).toBe(null);
  });

  it('UC-8 并发 check 合并成一次网络请求', async () => {
    let resolveFetch;
    const fetchImpl = () => new Promise((resolve) => { resolveFetch = resolve; });
    const c = createUpdateChecker({ userDataDir: dir, current: '3.2.0', fetchImpl });
    const p1 = c.check();
    const p2 = c.check({ force: true });
    await new Promise((r) => setImmediate(r));
    resolveFetch({ ok: true, status: 200, json: async () => ({ version: '3.3.0' }) });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(r1.latest).toBe('3.3.0');
  });

  it('UC-9 本地版本比 registry 新（开发版）不提示更新', async () => {
    const c = createUpdateChecker({ userDataDir: dir, current: '4.0.0', fetchImpl: okFetch('3.9.0') });
    const r = await c.check();
    expect(r.ok).toBe(true);
    expect(r.update_available).toBe(false);
    expect(r.status).toBe('up-to-date');
  });
});
