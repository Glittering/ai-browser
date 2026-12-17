// main/update_checker.js — 轻量的在线更新检查（只查询 + 提示，绝不下载/执行）。
//
// 设计约束：
//   · 唯一网络出口是注入的 fetchImpl（index.js 传 Electron net.fetch，走系统代理），
//     本模块不 top-import electron，所以可以直接在 vitest 里用 mock 测；
//   · 24h 内不重复打网络（失败也记尝试时间，离线/断网时不每次启动都超时）；
//     force:true 来自用户手动点"检查更新"，绕过限频；
//   · 网络失败静默并保留上次成功结果 —— 不能因为一次超时把"已知有新版"抹掉；
//   · 判断只依赖 shared/update_check.cjs（semver 比较与响应校验只有那一份）。
import fs from 'node:fs';
import path from 'node:path';
import { VERSION } from '../shared/version.js';
import updateUtil from '../shared/update_check.cjs';

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_FETCH_TIMEOUT_MS = 5000;
export const UPDATE_START_DELAY_MS = 8000;

const CACHE_FILE = '.update-check.json';
const CACHE_VERSION = 1;

export function createUpdateChecker({
  userDataDir,
  current = VERSION,
  fetchImpl,
  now = () => Date.now(),
  onStateChange = null,
  timeoutMs = UPDATE_FETCH_TIMEOUT_MS,
} = {}) {
  if (!userDataDir) throw new TypeError('createUpdateChecker: userDataDir required');
  if (typeof fetchImpl !== 'function') throw new TypeError('createUpdateChecker: fetchImpl required');
  const cachePath = path.join(userDataDir, CACHE_FILE);

  let latest = null;      // 最近一次成功查到的正式版本号（原样字符串）
  let checkedAt = null;   // 最近一次成功时间（ms）
  let attemptedAt = 0;    // 最近一次尝试时间（ms，成功或失败都算）
  let inflight = null;

  function loadCache() {
    try {
      const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (!raw || typeof raw !== 'object' || raw.v !== CACHE_VERSION) return;
      if (typeof raw.latest === 'string' && updateUtil.parseLatestVersion({ version: raw.latest })) {
        latest = raw.latest;
      }
      if (Number.isFinite(raw.checked_at) && raw.checked_at > 0) checkedAt = raw.checked_at;
      if (Number.isFinite(raw.attempted_at) && raw.attempted_at > 0) attemptedAt = raw.attempted_at;
    } catch (_) { /* 没有缓存 / 文件损坏：当作没查过 */ }
  }

  function saveCache() {
    try {
      fs.mkdirSync(userDataDir, { recursive: true });
      const tmp = cachePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({
        v: CACHE_VERSION,
        latest,
        checked_at: checkedAt,
        attempted_at: attemptedAt,
      }));
      fs.renameSync(tmp, cachePath);
    } catch (_) { /* 缓存写不进去只影响限频，不影响功能 */ }
  }

  function snapshot() {
    const ev = updateUtil.evaluateUpdate(current, latest);
    return {
      current: ev.current,
      latest: ev.latest,
      status: ev.status,
      update_available: ev.update_available,
      checked_at: checkedAt ? new Date(checkedAt).toISOString() : null,
      release_url: updateUtil.RELEASES_URL,
    };
  }

  async function check({ force = false } = {}) {
    const t = now();
    const fresh = attemptedAt > 0 && t >= attemptedAt && t - attemptedAt < UPDATE_CHECK_INTERVAL_MS;
    if (!force && fresh) {
      return { ok: true, cached: true, error: null, ...snapshot() };
    }
    if (inflight) return inflight;
    inflight = (async () => {
      attemptedAt = t;
      let timer = null;
      try {
        let abort = null;
        try { abort = typeof AbortController === 'function' ? new AbortController() : null; } catch (_) { abort = null; }
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            try { if (abort) abort.abort(); } catch (_) { /* ignore */ }
            reject(new Error('timeout'));
          }, timeoutMs);
          if (timer && typeof timer.unref === 'function') timer.unref();
        });
        const req = Promise.resolve().then(() => fetchImpl(updateUtil.REGISTRY_LATEST_URL, {
          signal: abort ? abort.signal : undefined,
          headers: { accept: 'application/json' },
          cache: 'no-store',
        }));
        // 双保险：即使 fetchImpl 不认 AbortSignal，Promise.race 也能按时返回。
        req.catch(() => {});
        const res = await Promise.race([req, timeout]);
        if (!res || !res.ok) throw new Error(`HTTP ${res && res.status ? res.status : 'no-response'}`);
        const body = await Promise.race([res.json(), timeout]);
        const version = updateUtil.parseLatestVersion(body);
        if (!version) throw new Error('invalid version in registry response');
        const changed = version !== latest;
        latest = version;
        checkedAt = now();
        saveCache();
        const snap = snapshot();
        if (changed && typeof onStateChange === 'function') {
          try { onStateChange(snap); } catch (_) { /* 回调失败不影响检测本身 */ }
        }
        return { ok: true, cached: false, error: null, ...snap };
      } catch (e) {
        attemptedAt = now();
        saveCache();
        return { ok: false, cached: false, error: String((e && e.message) || e), ...snapshot() };
      } finally {
        if (timer) clearTimeout(timer);
        inflight = null;
      }
    })();
    return inflight;
  }

  loadCache();
  return { snapshot, check };
}
