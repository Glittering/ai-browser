// main/session_pool.js — 身份池的运行时容器。
//
// 职责只有三件：
//   1. 名字 → Session（懒建、去重、上限）
//   2. Session → 名字（反查。**这是全套设计里唯一的身份真相**）
//   3. 极简注册表（只记"这个名字什么时候出现过"）+ 删除后的目录清理
//
// 为什么反查表是 WeakMap 而不是 per-tab 字段：
//   身份在创建 webContents 时就已经写进 session 对象里了。再在 tab 上存一份
//   就是第二个真相源 —— tabId 会被复用、关页要清理、收养要同步，每一处都是
//   bug 面。直接问 session 自己，永远不会不同步。
//
// 为什么注册表不是真相：
//   它可能丢、可能写一半、可能被手删。partition 由名字纯函数推导（profile.cjs），
//   所以注册表丢了的后果只是"列表里看不到名字"，而不是"账号掉登录"。
import fs from 'node:fs';
import path from 'node:path';
import profileUtil from '../shared/profile.cjs';

const REGISTRY_VERSION = 1;

class SessionPool {
  /**
   * @param {object} opts
   * @param {(partition: string) => object} opts.fromPartition  注入，便于单测
   * @param {string} opts.basePartition                          公共池的 partition
   * @param {number} [opts.limit]                                池数量上限
   * @param {string} [opts.userDataDir]                          注册表位置；null = 不落盘
   * @param {(session: object) => void} [opts.onSession]          新池建好后装钩子
   * @param {() => number} [opts.now]
   */
  constructor(opts = {}) {
    if (typeof opts.fromPartition !== 'function') {
      throw new Error('SessionPool: fromPartition is required');
    }
    if (!opts.basePartition) throw new Error('SessionPool: basePartition is required');
    this._fromPartition = opts.fromPartition;
    this._basePartition = opts.basePartition;
    this._limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : profileUtil.DEFAULT_LIMIT;
    // 临时池（无痕组）单独一个 base：
    //   · base 不带 persist: → 内存 session，退出即消失（这就是"无痕"本身）
    //   · 不设数量上限（2026-12-17 用户要求）；关掉最后一页就会 remove，
    //     不留资源。具名池仍有自己的防爆上限（会落盘，跨重启保留）。
    this._ephemeralBase = opts.ephemeralBase || profileUtil.EPHEMERAL_BASE;
    this._userDataDir = opts.userDataDir || null;
    this._onSession = opts.onSession || null;
    this._now = opts.now || Date.now;
    this._sessions = new Map();          // name -> Session（不含 public）
    this._bySession = new WeakMap();     // Session -> name
    this._meta = new Map();              // name -> { created_at }
    this._pendingDelete = [];            // partition 字符串，下次启动尽力清目录
    this._deleting = new Set();          // 正在删的名字（删除要 await 清存储，期间不许再开）
    // 无痕组槽位复用（2026-12-17）：
    //   Electron 的 Session 按 partition 常驻到进程退出；每开一个无痕组就 new 一个
    //   ~private-N 分区，等于每次都在网络服务里留一份新的 BrowserContext/HTTP 缓存
    //   高水位（实测每个组约 1MB，重页面更大，16h 可堆到 585MB）。
    //   所以无痕组改成"槽位"：关组时清空（cookie/storage/cache/auth），清干净后把
    //   槽位放回空闲表；下一组复用同一个分区名。并发组数不限，常驻 Session 数只随
    //   **同时打开**的无痕组增长，不随累计开关次数增长。
    this._ephemeralSeq = 0;
    this._ephemeralSlots = new Set();     // 池自己分配过的无痕槽位名
    this._ephemeralFree = [];             // 已清空、可复用的槽位名（栈）
    this._ephemeralSessions = new Map();  // 槽位名 -> Session（复用时不重新 fromPartition）
    this._base = null;
    this._load();
  }

  // ---- 公共池 ----------------------------------------------------------

  /** 公共池的 Session（懒取；懒是为了不在 app ready 之前碰 electron）。 */
  base() {
    if (!this._base) {
      this._base = this._fromPartition(this._basePartition);
      this._bySession.set(this._base, profileUtil.PUBLIC);
    }
    return this._base;
  }

  // ---- 名字 → Session --------------------------------------------------

  partitionOf(name) {
    // 临时池用另一个 base（不带 persist:）。判据只有名字一处 —— 见
    // profile.cjs 的 EPHEMERAL_PREFIX。
    const base = profileUtil.isEphemeral(name) ? this._ephemeralBase : this._basePartition;
    return profileUtil.partitionFor(name, base);
  }

  /** 当前临时池数量（无痕组）。 */
  ephemeralCount() {
    let n = 0;
    for (const name of this._sessions.keys()) if (profileUtil.isEphemeral(name)) n += 1;
    return n;
  }

  /** 取（必要时创建）一个身份池。同名永远同一个 Session。 */
  ensure(name) {
    const id = profileUtil.orPublic(name);
    if (id === profileUtil.PUBLIC) return this.base();

    // 正在删的那个名字不能"顺手开一个"：清存储是异步的，这时候拿到的
    // Session 会在几百毫秒后被清空 —— 页面看着开好了、登录态却在脚下消失。
    // 报一个可区分的错误让调用方重试，比静默给一个将被清空的池安全。
    if (this._deleting.has(id)) {
      throw new profileUtil.ProfileError('profile_busy', `profile "${id}" is being deleted; retry in a moment`);
    }

    const hit = this._sessions.get(id);
    if (hit) return hit;

    // 只有具名池受数量上限约束（`limit` 防爆）；无痕组没有数量上限。
    if (!profileUtil.isEphemeral(id) && this._sessions.size - this.ephemeralCount() >= this._limit) {
      throw new profileUtil.ProfileError(
        'profile_limit',
        `profile limit reached (${this._limit}); delete one with ui.profile_delete before creating "${id}"`
      );
    }

    const partition = this.partitionOf(id);
    const session = this._fromPartition(partition);
    this._sessions.set(id, session);
    this._bySession.set(session, id);
    // 临时池**不进注册表**：注册表是"下次启动还在"的意思，而无痕的全部意义
    // 就是不留下任何下次还能认出来的东西。
    if (!profileUtil.isEphemeral(id)) {
      if (!this._meta.has(id)) this._meta.set(id, { created_at: this._now() });
      this._save();
    }
    if (this._onSession) {
      try { this._onSession(session, id); } catch (_) { /* 装钩子失败不该让建页失败，调用方另有日志 */ }
    }
    return session;
  }

  /** Session → 名字。未知 session（例如外部创建的）返回 null。 */
  profileOf(session) {
    if (!session) return null;
    if (this._base && session === this._base) return profileUtil.PUBLIC;
    return this._bySession.get(session) || null;
  }

  /**
   * 这个名字有没有池。**注册表里登记过也算**（重启后还没开页，但磁盘上的
   * 登录态还在）—— 否则调用方会得出"这个账号不存在"的错误结论，而它恰恰
   * 是上次用过、这次还没碰的那个。
   */
  has(name) {
    const id = profileUtil.orPublic(name);
    if (id === profileUtil.PUBLIC) return true;
    return this._sessions.has(id) || this._meta.has(id);
  }

  /** 已创建的具名池（不含 public）。 */
  names() {
    return Array.from(this._sessions.keys());
  }

  count() {
    return this._sessions.size;
  }

  limit() {
    return this._limit;
  }

  /**
   * 列表：名字 / partition / 创建时间 / Session 本身。tabs 与 cookies 由调用方补
   * （池不知道标签页，也不该知道）。
   */
  list() {
    const out = [{
      profile: profileUtil.PUBLIC,
      partition: this._basePartition,
      created_at: null,
      session: this.base(),
    }];
    // 注册表里的名字也要列：它们是"上次用过、这次还没开页"的账号。
    // 退出固化靠 list() 拿到全部 session —— 漏掉这些，就等于这些账号
    // 每次重启都掉登录（而这正是我们要修的症状）。
    const names = new Set([...this._sessions.keys(), ...this._meta.keys()]);
    for (const name of names) {
      let session = this._sessions.get(name) || null;
      if (!session) {
        try { session = this.ensure(name); } catch (_) { session = null; }
      }
      const meta = this._meta.get(name);
      out.push({
        profile: name,
        partition: this.partitionOf(name),
        created_at: meta ? meta.created_at : null,
        session,
        ...(profileUtil.isEphemeral(name) ? { ephemeral: true } : {}),
      });
    }
    return out;
  }

  // ---- 无痕组槽位（见构造函数注释） -------------------------------------

  /**
   * 取一个干净的无痕槽位（同步）。有已清空的空闲槽位就复用，否则开一个新槽位。
   * 返回的是 profile 名（`~private-N`）；调用方随后 newTab 时会经 ensure 命中它。
   */
  acquireEphemeral() {
    while (this._ephemeralFree.length > 0) {
      const name = this._ephemeralFree.pop();
      if (this._sessions.has(name) || this._deleting.has(name)) continue;
      let session = this._ephemeralSessions.get(name);
      if (!session) {
        session = this._fromPartition(this.partitionOf(name));
        this._ephemeralSessions.set(name, session);
      }
      this._sessions.set(name, session);
      this._bySession.set(session, name);
      return name;
    }
    const name = profileUtil.ephemeralName(++this._ephemeralSeq);
    this._ephemeralSlots.add(name);
    try {
      const session = this.ensure(name);
      this._ephemeralSessions.set(name, session);
      return name;
    } catch (e) {
      this._ephemeralSlots.delete(name);
      throw e;
    }
  }

  /**
   * 归还一个无痕槽位：先摘名字，再清空该 Session；**清干净才**放回空闲表。
   * 清理失败（storage/cache 没清掉）的槽位作废不复用 —— 宁可少一个槽位，
   * 也不能把上一个无痕组的残留身份交给下一组。
   */
  async releaseEphemeral(name) {
    const id = profileUtil.normalizeName(name);
    if (!profileUtil.isEphemeral(id)) {
      throw new profileUtil.ProfileError('not_ephemeral', `not an ephemeral profile: ${id}`);
    }
    if (this._deleting.has(id)) {
      return { profile: id, busy: true, cookies: 0, storages: 0, cache: false };
    }
    const session = this._sessions.get(id);
    if (!session) return { profile: id, cookies: 0, storages: 0, cache: false };
    this._deleting.add(id);
    this._sessions.delete(id);
    this._meta.delete(id);
    try { this._bySession.delete(session); } catch (_) { /* WeakMap.delete 不该抛 */ }
    try {
      const cleared = await this._clearSession(session);
      const clean = cleared.storages === 1 && cleared.cache === true;
      const tracked = this._ephemeralSlots.has(id);
      if (clean && tracked && !this._ephemeralFree.includes(id)) {
        this._ephemeralSessions.set(id, session);
        this._ephemeralFree.push(id);
      } else if (!clean) {
        this._ephemeralSessions.delete(id);
      }
      return { profile: id, ...cleared, ...(tracked ? { recycled: clean } : {}) };
    } finally {
      this._deleting.delete(id);
    }
  }

  // ---- 删除 ------------------------------------------------------------

  /**
   * 逻辑删除：清空这个池的全部存储，并解绑名字（下次同名重开会拿到一个干净的池）。
   * 不做物理目录删除（正在用的 BrowserContext 目录不能可靠删除），
   * 记一条 pending_delete，下次启动时尽力清理。
   *
   * @param {string} name
   * @param {{inUse?: boolean}} [opts]  inUse=true 时拒绝（调用方已确认还有页）
   */
  async remove(name, opts = {}) {
    const id = profileUtil.normalizeName(name);
    if (id === profileUtil.PUBLIC) {
      throw new profileUtil.ProfileError('public_protected', 'the public pool cannot be deleted');
    }
    const session = this._sessions.get(id);
    if (!session) {
      // 注册表里有、这次还没建过 Session（重启后直接来删）——不能当成"不存在"：
      // 磁盘上那个分区的登录态还在，报 profile_not_found 会让人以为删成功了。
      if (this._meta.has(id)) {
        this._meta.delete(id);
        const partition = this.partitionOf(id);
        this._pendingDelete.push(partition);
        this._save();
        return { profile: id, cookies: 0, storages: 0, cache: false, partition };
      }
      throw new profileUtil.ProfileError('profile_not_found', `no such profile: ${id}`);
    }
    if (opts.inUse) {
      throw new profileUtil.ProfileError('profile_in_use', `profile "${id}" still has open tabs`);
    }
    if (profileUtil.isEphemeral(id)) {
      // 临时池走槽位归还（清干净后放回空闲表，下一组复用同一分区）
      return this.releaseEphemeral(id);
    }

    // 顺序很重要：先摘名字、再清存储。反过来的话，清理 await 期间并发
    // ensure(同一个名字) 会拿回这个马上要被清空的 Session（见 ensure 的注释）。
    const ephemeral = profileUtil.isEphemeral(id);
    this._deleting.add(id);
    this._sessions.delete(id);
    this._meta.delete(id);
    if (!ephemeral) {
      // 临时池没有磁盘目录可清（内存 session），排进去只会让下次启动白扫一遍。
      this._pendingDelete.push(this.partitionOf(id));
    }
    if (!ephemeral) this._save();
    try { this._bySession.delete(session); } catch (_) { /* WeakMap.delete 不该抛 */ }
    try {
      const cleared = await this._clearSession(session);
      return { profile: id, ...cleared };
    } finally {
      this._deleting.delete(id);
    }
  }

  async _clearSession(session) {
    const out = { cookies: 0, storages: 0, cache: false };
    try {
      const cookies = await session.cookies.get({});
      out.cookies = Array.isArray(cookies) ? cookies.length : 0;
    } catch (_) { /* 读不到就当 0，清理仍然继续 */ }
    try {
      await session.clearStorageData();
      out.storages = 1;
    } catch (_) { /* 某些平台/版本上可能失败，不阻塞 */ }
    try {
      await session.clearCache();
      out.cache = true;
    } catch (_) { /* 同上 */ }
    try {
      if (typeof session.clearAuthCache === 'function') await session.clearAuthCache();
    } catch (_) { /* 同上 */ }
    return out;
  }

  /** 启动时尽力清掉上次删除留下的目录；失败一律忽略，绝不阻塞启动。 */
  sweepDeleted() {
    if (!this._userDataDir || !this._pendingDelete.length) return { removed: 0, kept: this._pendingDelete.length };
    const root = path.join(this._userDataDir, 'Partitions');
    const keep = [];
    let removed = 0;
    for (const partition of this._pendingDelete) {
      const dir = findPartitionDir(root, partition);
      if (!dir) { keep.push(partition); continue; }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        removed += 1;
      } catch (_) {
        keep.push(partition);
      }
    }
    this._pendingDelete = keep;
    this._save();
    return { removed, kept: keep.length };
  }

  // ---- 注册表（尽力而为，永不抛） --------------------------------------

  _registryPath() {
    return this._userDataDir ? path.join(this._userDataDir, 'profiles.json') : null;
  }

  _load() {
    const p = this._registryPath();
    if (!p) return;
    let raw;
    try { raw = fs.readFileSync(p, 'utf8'); } catch (_) { return; }
    let data;
    try { data = JSON.parse(raw); } catch (_) { return; }
    if (!data || data.version !== REGISTRY_VERSION) return;
    const profiles = data.profiles && typeof data.profiles === 'object' ? data.profiles : {};
    for (const [name, meta] of Object.entries(profiles)) {
      try {
        const id = profileUtil.normalizeName(name);
        if (id === profileUtil.PUBLIC || profileUtil.isEphemeral(id)) continue;
        this._meta.set(id, { created_at: Number(meta && meta.created_at) || null });
      } catch (_) { /* 旧版本/手改坏的名字直接丢 */ }
    }
    if (Array.isArray(data.pending_delete)) {
      this._pendingDelete = data.pending_delete.filter((x) => typeof x === 'string');
    }
  }

  _save() {
    const p = this._registryPath();
    if (!p) return;
    const profiles = {};
    for (const [name, meta] of this._meta) profiles[name] = { created_at: meta.created_at };
    const data = {
      version: REGISTRY_VERSION,
      // 注意：这里**故意不存 partition**。分区永远由名字现算；
      // 存一份就多一个可能过期的真相源。
      profiles,
      pending_delete: this._pendingDelete,
    };
    const tmp = p + '.tmp-' + process.pid;
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmp, p);
    } catch (_) {
      try { fs.unlinkSync(tmp); } catch (_e) { /* 清不掉就留着，不影响运行 */ }
    }
  }
}

/**
 * 找到某个 persist partition 对应的目录。
 *
 * Chromium 在 `<userData>/Partitions/<name>` 下存持久分区，但 `<name>` 的编码
 * 方式不是公开契约。这里不猜一种：先按常见编码试，再扫目录反查 —— 因为只在
 * 启动时对极少数待删项调用，扫描成本可以接受；找不到就留着（逻辑删除已经生效）。
 */
function findPartitionDir(root, partition) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return null; }
  const bare = String(partition).replace(/^persist:/, '');
  const candidates = new Set([bare, encodeURIComponent(bare)]);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (candidates.has(e.name)) return path.join(root, e.name);
    let decoded = null;
    try { decoded = decodeURIComponent(e.name); } catch (_) { /* 不是编码过的名字 */ }
    if (decoded && decoded === bare) return path.join(root, e.name);
  }
  return null;
}

export { SessionPool, REGISTRY_VERSION, findPartitionDir };
