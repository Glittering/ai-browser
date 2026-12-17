// tests/test_session_pool.js — 身份池运行时（Gate 2 / INV-2、AC-API-04/05/06/07）
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionPool, findPartitionDir } from '../src/main/session_pool.js';

const BASE = 'persist:ai-browser';

/** 假 session：只实现池子真正用到的那几个方法。 */
function fakeSession(partition) {
  const state = { partition, cookies: [{ name: 'a' }, { name: 'b' }], storageCleared: 0, cacheCleared: 0 };
  return {
    __state: state,
    cookies: {
      get: async () => state.cookies.slice(),
    },
    clearStorageData: async () => { state.storageCleared += 1; state.cookies = []; },
    clearCache: async () => { state.cacheCleared += 1; },
    clearAuthCache: async () => {},
  };
}

function makePool(overrides = {}) {
  const created = [];
  const hooks = [];
  // Electron 的语义：同一个 partition 字符串 → 同一个 Session 实例。
  // 假工厂必须照这个语义来，否则"删除后重开同一个名字"会被测成两个对象。
  const byPartition = new Map();
  const pool = new SessionPool({
    fromPartition: (p) => {
      created.push(p);
      if (!byPartition.has(p)) byPartition.set(p, fakeSession(p));
      return byPartition.get(p);
    },
    basePartition: BASE,
    limit: 3,
    onSession: (s, name) => hooks.push({ session: s, name }),
    now: () => 1700000000000,
    ...overrides,
  });
  return { pool, created, hooks };
}

let tmpDirs = [];
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-profile-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
  tmpDirs = [];
});

describe('同名同池 / 异名异池（INV-2、INV-3）', () => {
  it('同名两次 ensure 返回同一对象，工厂只调用一次', () => {
    const { pool, created } = makePool();
    const a = pool.ensure('acct-1');
    const b = pool.ensure('Acct-1');       // 归一化后同名
    expect(b).toBe(a);
    expect(created.filter((p) => p.includes('@p-')).length).toBe(1);
  });

  it('不同名字拿到不同 session 和不同 partition', () => {
    const { pool } = makePool();
    const a = pool.ensure('a1');
    const b = pool.ensure('a2');
    expect(a).not.toBe(b);
    expect(pool.partitionOf('a1')).not.toBe(pool.partitionOf('a2'));
  });

  it('缺省 / explicit public 都回到公共池，且不计入上限', () => {
    const { pool, created } = makePool();
    const base = pool.ensure();
    expect(pool.ensure('public')).toBe(base);
    expect(pool.ensure(null)).toBe(base);
    expect(pool.count()).toBe(0);
    expect(created).toEqual([BASE]);
  });
});

describe('上限（AC-API-04、AC-LIFE-03）', () => {
  it('第 limit+1 个抛 profile_limit，且错误里带释放方法', () => {
    const { pool } = makePool({ limit: 2 });
    pool.ensure('a');
    pool.ensure('b');
    let err = null;
    try { pool.ensure('c'); } catch (e) { err = e; }
    expect(err).toBeTruthy();
    expect(err.code).toBe('profile_limit');
    expect(err.message).toMatch(/ui\.profile_delete/);
  });

  it('上限只看具名池，公共池不占名额', () => {
    const { pool } = makePool({ limit: 1 });
    pool.ensure('public');
    pool.ensure('a');
    expect(() => pool.ensure('b')).toThrow(/profile limit/);
  });
});

describe('反查（INV-6：Session 是唯一真相）', () => {
  it('profileOf: base → public，具名 → 名字，未知 → null', () => {
    const { pool } = makePool();
    expect(pool.profileOf(pool.base())).toBe('public');
    expect(pool.profileOf(pool.ensure('a1'))).toBe('a1');
    expect(pool.profileOf({})).toBe(null);
    expect(pool.profileOf(null)).toBe(null);
  });

  it('list 带上 partition 与创建时间，public 在首位', () => {
    const { pool } = makePool();
    pool.ensure('a1');
    const rows = pool.list();
    expect(rows[0].profile).toBe('public');
    expect(rows[0].partition).toBe(BASE);
    expect(rows[1].profile).toBe('a1');
    expect(rows[1].partition).toBe(pool.partitionOf('a1'));
    expect(rows[1].created_at).toBe(1700000000000);
  });
});

describe('删除（AC-API-06/07）', () => {
  it('删除会清空存储、解绑名字，同名重开是新的空池', async () => {
    const { pool, created } = makePool();
    const first = pool.ensure('a1');
    expect(first.__state.cookies.length).toBe(2);

    const r = await pool.remove('a1');
    expect(r.profile).toBe('a1');
    expect(r.cookies).toBe(2);
    expect(first.__state.storageCleared).toBe(1);
    expect(pool.has('a1')).toBe(false);
    expect(pool.profileOf(first)).toBe(null);

    const again = pool.ensure('a1');
    // 同一个 partition 在 Electron 里就是同一个 Session 对象（已被清空的那一个）
    expect(again).toBe(first);
    expect(created.filter((p) => p === pool.partitionOf('a1')).length).toBe(2);
    expect(again.__state.cookies.length).toBe(0);   // 同名重开 = 空池
  });

  it('有页在用时拒绝（调用方传 inUse），且不清任何东西', async () => {
    const { pool } = makePool();
    const s = pool.ensure('a1');
    await expect(pool.remove('a1', { inUse: true })).rejects.toMatchObject({ code: 'profile_in_use' });
    expect(pool.has('a1')).toBe(true);
    expect(s.__state.storageCleared).toBe(0);
  });

  // 删除要 await 清存储（几百毫秒）。这期间并发 ensure 同一个名字，老实现会
  // 把正在被清空的 Session 返回给调用方 —— 页面开好了，登录态随后在脚下消失。
  it('删除进行中再 ensure 同一个名字：明确报 profile_busy，不给将被清空的 Session', async () => {
    const { pool } = makePool();
    const first = pool.ensure('a1');
    let release = () => {};
    first.clearStorageData = () => new Promise((r) => { release = () => { first.__state.storageCleared += 1; r(); }; });
    const pending = pool.remove('a1');
    // 让 remove 走到 clearStorageData（它前面还有一次 cookies.get 的 await）
    await new Promise((r) => setImmediate(r));
    expect(() => pool.ensure('a1')).toThrow(/being deleted/);
    release();
    await pending;
    // 删完就能正常再开
    expect(pool.ensure('a1')).toBeTruthy();
  });

  it('公共池不可删；不存在的池报 profile_not_found', async () => {
    const { pool } = makePool();
    await expect(pool.remove('public')).rejects.toMatchObject({ code: 'public_protected' });
    await expect(pool.remove('nope')).rejects.toMatchObject({ code: 'profile_not_found' });
  });

  // 重启后直接删（没有先 list 过）是最容易漏的一条：注册表里有名字、这次还没建
  // Session。老实现报 profile_not_found，调用方会以为"没有这个池"，而磁盘上那份
  // 登录态其实还在 —— 接下来同名重开还是登录状态，用户以为删失败了。
  it('注册表里有、这次还没建 Session 的池：删得掉，且同名重开是空池', async () => {
    const dir = tmpDir();
    const first = makePool({ userDataDir: dir });
    first.pool.ensure('a1');
    expect(first.pool.has('a1')).toBe(true);

    // 模拟重启：新池从注册表把名字读回来，但还没 ensure 过
    const second = makePool({ userDataDir: dir });
    // 注册表里有名字，但这次还没建过 Session（names() 只列已创建的）
    expect(second.pool.names()).toEqual([]);
    expect(second.pool.has('a1'), 'has 认注册表：磁盘上那份登录态还在').toBe(true);
    const r = await second.pool.remove('a1');
    expect(r.profile).toBe('a1');
    expect(r.cookies).toBe(0);

    // 注册表里也不该再留着它（要在重开之前看：重开会重新登记）
    const reg = JSON.parse(fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8'));
    expect(Object.keys(reg.profiles || {})).not.toContain('a1');

    // 删完再重开：工厂被重新调用（新 Session），而不是沿用旧的那一份
    second.pool.ensure('a1');
    expect(second.created.filter((p) => p === second.pool.partitionOf('a1')).length).toBe(1);
  });
});

// 无痕组用的是"临时池"：partition 不带 persist:（Electron 给内存 session），
// 不进注册表、不排队清目录、不占具名池名额。这几条合起来才是"关掉就没了"。
describe('临时池（无痕组）', () => {
  it('partition 不带 persist:，名字带 ~ 是唯一判据', () => {
    const { pool, created } = makePool();
    const s = pool.ensure('~private-1');
    expect(created[0]).not.toMatch(/^persist:/);
    expect(pool.partitionOf('~private-1')).toBe(created[0]);
    expect(pool.profileOf(s)).toBe('~private-1');
  });

  it('不进注册表：重启后列表里没有它', () => {
    const dir = tmpDir();
    const first = makePool({ userDataDir: dir });
    first.pool.ensure('~private-1');
    first.pool.ensure('a1');
    const reg = JSON.parse(fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8'));
    expect(Object.keys(reg.profiles)).toEqual(['a1']);
    const second = makePool({ userDataDir: dir });
    expect(second.pool.has('~private-1')).toBe(false);
    expect(second.pool.has('a1')).toBe(true);
  });

  it('不占具名池名额（具名池满额时无痕组照开）', () => {
    const { pool } = makePool({ limit: 1 });
    pool.ensure('a1');                       // 具名池已满（limit=1）
    expect(() => pool.ensure('a2')).toThrow(/profile limit reached/);
    // 无痕组照开 —— 它不该被"16 个账号"这种配额挡住
    expect(pool.ensure('~private-1')).toBeTruthy();
    expect(pool.ephemeralCount()).toBe(1);
  });

  it('无痕组没有数量上限：连续开 30 个都成功', () => {
    const { pool } = makePool({ limit: 2 });
    for (let i = 1; i <= 30; i += 1) {
      expect(pool.ensure(`~private-${i}`)).toBeTruthy();
    }
    expect(pool.ephemeralCount()).toBe(30);
    // 具名池的上限仍然只管具名池，不把无痕组算进去
    pool.ensure('a1');
    pool.ensure('a2');
    expect(() => pool.ensure('a3')).toThrow(/profile limit reached/);
  });

  it('旧的 ephemeralLimit 选项不再限制无痕组（上限已移除）', () => {
    const { pool } = makePool({ ephemeralLimit: 1 });
    expect(pool.ensure('~private-1')).toBeTruthy();
    expect(pool.ensure('~private-2')).toBeTruthy();
  });

  it('删除临时池不排队清磁盘目录（内存 session 没有目录）', async () => {
    const { pool } = makePool();
    pool.ensure('~private-1');
    await pool.remove('~private-1');
    expect(pool._pendingDelete).toEqual([]);
    expect(pool.has('~private-1')).toBe(false);
    expect(pool.ephemeralCount()).toBe(0);
  });

  it('list 里带 ephemeral 标记，ui 层面才分得清"这个池关掉就没了"', () => {
    const { pool } = makePool();
    pool.ensure('~private-1');
    const row = pool.list().find((r) => r.profile === '~private-1');
    expect(row && row.ephemeral).toBe(true);
    const pub = pool.list().find((r) => r.profile === 'public');
    expect(pub.ephemeral).toBe(undefined);
  });
});

describe('注册表：只做元数据，丢了也不影响映射', () => {
  it('写入后能读回名字与创建时间，且文件里没有 partition 字段', async () => {
    const dir = tmpDir();
    const { pool } = makePool({ userDataDir: dir });
    pool.ensure('a1');
    await new Promise((r) => setTimeout(r, 10));
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8'));
    expect(raw.profiles.a1).toBeTruthy();
    expect(raw.profiles.a1.created_at).toBe(1700000000000);
    expect(JSON.stringify(raw)).not.toContain('@p-');   // 映射不落盘 = 不会过期

    const { pool: pool2 } = makePool({ userDataDir: dir });
    expect(pool2.partitionOf('a1')).toBe(pool.partitionOf('a1'));
  });

  it('文件被写坏时不影响启动，名字仍能正常解析', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'profiles.json'), '{ not json', 'utf8');
    const { pool } = makePool({ userDataDir: dir });
    expect(pool.partitionOf('a1')).toMatch(/@p-[0-9a-f]{16}$/);
    expect(pool.ensure('a1')).toBeTruthy();
  });

  it('删除后记录 pending_delete，sweep 失败也不抛', async () => {
    const dir = tmpDir();
    const { pool } = makePool({ userDataDir: dir });
    pool.ensure('a1');
    await pool.remove('a1');
    const res = pool.sweepDeleted();
    expect(res).toHaveProperty('removed');
    expect(res).toHaveProperty('kept');
  });
});

describe('findPartitionDir：只在 Partitions 下找，且不猜单一编码', () => {
  it('能按编码名或裸名命中', () => {
    const dir = tmpDir();
    const root = path.join(dir, 'Partitions');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(path.join(root, 'ai-browser%40p-abc'), { recursive: true });
    expect(findPartitionDir(root, 'persist:ai-browser@p-abc')).toBe(path.join(root, 'ai-browser%40p-abc'));
    expect(findPartitionDir(root, 'persist:nope')).toBe(null);
  });
});

describe('注册表里的名字即使这次没开页也要出现在 list（退出固化依赖它）', () => {
  it('重启后 list 仍能看到上次的池，并懒建出 session', () => {
    const dir = tmpDir();
    const first = makePool({ userDataDir: dir });
    first.pool.ensure('a1');
    expect(fs.existsSync(path.join(dir, 'profiles.json'))).toBe(true);

    const second = makePool({ userDataDir: dir });
    const rows = second.pool.list();
    const row = rows.find((r) => r.profile === 'a1');
    expect(row, '上次用过的池必须出现在列表里').toBeTruthy();
    expect(row.session, 'list 时懒建 session，退出固化才拿得到它').toBeTruthy();
  });
});

// 2026-12-17：无痕组改成槽位复用。
// 事故：每开一个无痕组就新建 ~private-N 分区 → Electron 为每个分区常驻一个内存
// Session（直到进程退出），关组后 clearCache 也还不回网络服务的分配高水位；
// 实测 28 次开关（每次加载 5MB 可缓存资源）网络服务 7.6→34MB，16h 运行实例 585MB。
// 判据：连续开关只创建一个 partition；清理未完成/清理失败都不复用槽位。
describe('临时池槽位复用（无痕组不再累积 Session）', () => {
  function makeSlotPool(sessionFactory) {
    const created = [];
    const byPartition = new Map();
    const pool = new SessionPool({
      fromPartition: (p) => {
        created.push(p);
        if (!byPartition.has(p)) byPartition.set(p, (sessionFactory || fakeSession)(p));
        return byPartition.get(p);
      },
      basePartition: BASE,
      limit: 3,
      now: () => 1700000000000,
    });
    return { pool, created };
  }

  it('连续开关 30 次无痕组只创建一个 Session（复用同一槽位）', async () => {
    const { pool, created } = makeSlotPool();
    const names = new Set();
    for (let i = 0; i < 30; i += 1) {
      const name = pool.acquireEphemeral();
      names.add(name);
      expect(pool.ensure(name)).toBeTruthy();
      expect(pool.ephemeralCount()).toBe(1);
      await pool.releaseEphemeral(name);
      expect(pool.ephemeralCount()).toBe(0);
    }
    expect(names.size).toBe(1);
    expect(created.length).toBe(1);
  });

  it('并发两个无痕组拿不同槽位；归还后清空 cookie/storage/cache 才复用', async () => {
    const { pool, created } = makeSlotPool();
    const a = pool.acquireEphemeral();
    const b = pool.acquireEphemeral();
    expect(a).not.toBe(b);
    expect(created.length).toBe(2);
    const sa = pool.ensure(a);
    sa.__state.cookies = [{ name: 'secret' }];
    const cleared = await pool.releaseEphemeral(a);
    expect(cleared.cookies).toBe(1);
    expect(cleared.storages).toBe(1);
    expect(cleared.cache).toBe(true);
    expect(cleared.recycled).toBe(true);
    expect(sa.__state.storageCleared).toBe(1);
    expect(sa.__state.cacheCleared).toBe(1);
    expect(sa.__state.cookies).toEqual([]);
    const c = pool.acquireEphemeral();
    expect(c).toBe(a);                      // 复用刚归还的槽位
    expect(pool.profileOf(sa)).toBe(a);
    expect(created.length).toBe(2);         // 没有再建分区
  });

  it('清理未完成时新组不会拿到这个槽位（拿到新槽位，清完后再复用）', async () => {
    let releaseGate;
    const gate = new Promise((r) => { releaseGate = r; });
    const { pool, created } = makeSlotPool((p) => {
      const s = fakeSession(p);
      s.clearStorageData = async () => { await gate; s.__state.storageCleared += 1; s.__state.cookies = []; };
      return s;
    });
    const a = pool.acquireEphemeral();
    const sa = pool.ensure(a);
    const releasing = pool.releaseEphemeral(a);
    const b = pool.acquireEphemeral();      // 归还还在清空
    expect(b).not.toBe(a);
    expect(created.length).toBe(2);
    releaseGate();
    await releasing;
    const c = pool.acquireEphemeral();
    expect(c).toBe(a);
    expect(created.length).toBe(2);
    expect(sa.__state.storageCleared).toBe(1);
  });

  it('清理失败（cache 没清掉）不回收槽位，下一组拿新槽位', async () => {
    const { pool, created } = makeSlotPool((p) => {
      const s = fakeSession(p);
      s.clearCache = async () => { throw new Error('cache clear failed'); };
      return s;
    });
    const a = pool.acquireEphemeral();
    const r = await pool.releaseEphemeral(a);
    expect(r.recycled).toBe(false);
    expect(r.cache).toBe(false);
    const b = pool.acquireEphemeral();
    expect(b).not.toBe(a);
    expect(created.length).toBe(2);
  });

  it('显式 remove 临时池也会归还槽位（不泄漏 Session）', async () => {
    const { pool, created } = makeSlotPool();
    const a = pool.acquireEphemeral();
    await pool.remove(a);
    expect(pool.has(a)).toBe(false);
    const b = pool.acquireEphemeral();
    expect(b).toBe(a);
    expect(created.length).toBe(1);
  });
});
