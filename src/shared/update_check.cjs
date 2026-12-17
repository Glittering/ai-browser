'use strict';
// shared/update_check.cjs — 在线更新检测的纯判据（唯一一份比较逻辑）。
//
// 信任边界：registry 响应里**只取 version 字符串**并严格校验 semver；
// 下载地址是这里写死的官方常量，不采用响应里的任何 URL —— 即使上游
// 被投毒，最多也只能触发一次"提示有新版"，不能把用户带到别的下载站。
//
// 只提示正式版（latest 带 prerelease 一律不提示）；当前版本若比 latest 新
// （例如本地开发版 3.3.0 对 npm 的 3.2.0）按"已是最新"处理，不降级提示。

const REGISTRY_LATEST_URL = 'https://registry.npmjs.org/@glittering0717%2Fai-browser/latest';
const RELEASES_URL = 'https://github.com/Glittering/ai-browser/releases/latest';

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(value) {
  const m = SEMVER_RE.exec(String(value == null ? '' : value).trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

/** semver 2.0 优先级比较：a<b → -1，相等 → 0，a>b → 1；任一非法 → null。 */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  }
  if (!pa.prerelease.length && !pb.prerelease.length) return 0;
  if (!pa.prerelease.length) return 1;
  if (!pb.prerelease.length) return -1;
  const n = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < n; i++) {
    const x = pa.prerelease[i];
    const y = pb.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) < Number(y) ? -1 : 1;
    if (xn) return -1;
    if (yn) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * 当前版本 + 最近一次查到的 latest → 对外判据。
 * status: 'update' | 'up-to-date' | 'unknown'（没有可信 latest）。
 */
function evaluateUpdate(current, latest) {
  const cur = String(current == null ? '' : current);
  const parsedCur = parseSemver(cur);
  const parsedLatest = parseSemver(latest);
  if (!parsedCur || !parsedLatest) {
    return { status: 'unknown', update_available: false, current: cur || null, latest: null };
  }
  const cmp = compareSemver(latest, cur);
  const available = cmp > 0 && parsedLatest.prerelease.length === 0;
  return {
    status: available ? 'update' : 'up-to-date',
    update_available: available,
    current: cur,
    latest: String(latest),
  };
}

/** registry manifest → 可信的正式版本号字符串；非法/prerelease 一律 null。 */
function parseLatestVersion(body) {
  const raw = body && typeof body === 'object' ? body.version : null;
  if (typeof raw !== 'string') return null;
  const parsed = parseSemver(raw);
  if (!parsed || parsed.prerelease.length) return null;
  return raw.trim();
}

module.exports = {
  REGISTRY_LATEST_URL,
  RELEASES_URL,
  parseSemver,
  compareSemver,
  evaluateUpdate,
  parseLatestVersion,
};
