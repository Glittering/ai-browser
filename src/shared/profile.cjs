// shared/profile.cjs — 身份池（profile）的纯函数层。
//
// 这一层不碰 Electron、不碰文件系统，只回答三个问题：
//   1. 这个名字合法吗？（归一化后是什么）
//   2. 这个名字对应哪个 partition 字符串？
//   3. 一次建页请求该落到哪个身份？（显式 > opener > 进程默认 > public）
//
// 为什么 partition 必须由名字**纯函数**推导，而不是查注册表：
//   注册表会丢、会写一半、会被手删。一旦"名字 → 目录"依赖它，丢文件就等于
//   所有账号静默掉登录（而且没有任何报错）。把映射做成纯函数之后，注册表
//   只承担"这个名字什么时候出现过"这种可有可无的信息。
//
// 为什么哈希而不是把名字拼进路径：
//   名字是用户/agent 输入的，可能含中文、空格、`..`、`/`、控制字符。拼路径的
//   每一处都得清洗，漏一处就是写到目录外。哈希之后输入不进入路径，只剩下
//   "同一个名字 → 同一个 16 位十六进制"，规则简单到不会错。
'use strict';

const { createHash } = require('node:crypto');

const PUBLIC = 'public';
const MAX_NAME_CHARS = 32;
const DEFAULT_LIMIT = 16;
// 临时池（无痕组）的 base。**故意不带 `persist:`** —— Electron 对不带 persist 的
// partition 给的是内存 session：退出即消失，磁盘上不留目录。无痕的"无"就靠这一条，
// 不需要另外写清理逻辑。
const EPHEMERAL_BASE = 'incognito';
// 临时池的名字前缀。用 `~` 是刻意的：它在名字里罕见、且 normalizeName 允许，
// 于是"这个名字是临时的"可以从名字本身判定 —— 池、partition、registry 三处
// 不会因为传参丢了标志而对不上。
const EPHEMERAL_PREFIX = '~';
const MAX_EPHEMERAL = 8;
const PARTITION_SUFFIX = '@p-';

class ProfileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProfileError';
    this.code = code;
  }
}

/**
 * 归一化一个 profile 名。
 *
 * - trim + NFKC + 小写：`Acct-1` / ` acct-1 ` / 全角 `ａｃｃｔ-１` 都是同一个池。
 *   大小写不归一的话，"看起来同名、实际两个池"是最难查的一类问题。
 * - `public` 是保留字：它代表现存的公共池（`persist:ai-browser`），不能当普通名字用。
 * - 内部空白一律拒绝：允许的话会出现 `acct 1` 和 `acct  1` 两个池。
 * - 长度按**码点**算，中文名一个字算一个。
 */
function normalizeName(raw) {
  if (raw === undefined || raw === null) {
    throw new ProfileError('invalid_profile', 'profile name is required');
  }
  if (typeof raw !== 'string') {
    throw new ProfileError('invalid_profile', 'profile name must be a string');
  }
  let s;
  try {
    s = raw.normalize('NFKC');
  } catch (_) {
    s = raw;
  }
  s = s.trim().toLowerCase();
  if (!s) throw new ProfileError('invalid_profile', 'profile name is empty');
  if (s === PUBLIC) return PUBLIC;
  if (/[\u0000-\u001f\u007f]/.test(s)) {
    throw new ProfileError('invalid_profile', 'profile name contains control characters');
  }
  if (/[/\\]/.test(s)) {
    throw new ProfileError('invalid_profile', 'profile name must not contain path separators');
  }
  if (/\s/.test(s)) {
    throw new ProfileError('invalid_profile', 'profile name must not contain spaces');
  }
  if (Array.from(s).length > MAX_NAME_CHARS) {
    throw new ProfileError('invalid_profile', `profile name is longer than ${MAX_NAME_CHARS} characters`);
  }
  return s;
}

/** 缺省即公共池：这是向后兼容的唯一入口（旧调用方不传 profile）。 */
function orPublic(raw) {
  if (raw === undefined || raw === null || raw === '') return PUBLIC;
  return normalizeName(raw);
}

/**
 * 名字 → partition。
 *
 * 关键性质：`base` 决定"持久还是内存"。base 是 `persist:ai-browser` 时所有池落盘；
 * 测试把 base 覆盖成非 persist 时，所有池自动变成内存态 —— 不需要第二套开关。
 */
function partitionFor(name, base) {
  const id = normalizeName(name);
  if (typeof base !== 'string' || !base) {
    throw new ProfileError('invalid_base', 'base partition is required');
  }
  if (id === PUBLIC) return base;
  const digest = createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 16);
  return base + PARTITION_SUFFIX + digest;
}

/**
 * 一次建页的身份解析。顺序是有语义的，不能换：
 *
 *   1. 显式传了 → 用它（agent 点名的账号）
 *   2. 有 opener → 用 opener 的（弹窗、target=_blank、登录浮层）
 *      这一条必须压过进程默认：a2 的页弹出来的窗口，不能因为"进程默认是 a1"
 *      就跑到另一个账号里去。而且跨 partition 的 window.opener 是不存在的，
 *      继承错了会让 OAuth 的 postMessage 静默失败。
 *   3. 没有 opener → 进程/连接默认
 *   4. 都没有 → public
 *
 * 注意 opener 为 `public` 是一个**有效值**（不是"没有"）：公共页弹窗必须留在
 * 公共池，不能被进程默认拽走。所以这里判的是 `typeof === 'string'`，不是真值。
 */
function resolveProfile(input) {
  const o = input || {};
  if (o.explicit !== undefined && o.explicit !== null && o.explicit !== '') {
    return normalizeName(o.explicit);
  }
  if (typeof o.openerProfile === 'string' && o.openerProfile) {
    return o.openerProfile === PUBLIC ? PUBLIC : normalizeName(o.openerProfile);
  }
  if (typeof o.sessionProfile === 'string' && o.sessionProfile) {
    return o.sessionProfile === PUBLIC ? PUBLIC : normalizeName(o.sessionProfile);
  }
  return PUBLIC;
}

function isPublic(name) {
  return !name || name === PUBLIC;
}

/** 这个名字是不是临时池（无痕组）。判据只在名字上，见 EPHEMERAL_PREFIX 的注释。 */
function isEphemeral(name) {
  return typeof name === 'string' && name.charAt(0) === EPHEMERAL_PREFIX;
}

/** 生成一个临时池的名字。seq 由调用方给（人每点一次「+无痕」加一）。 */
function ephemeralName(seq) {
  return EPHEMERAL_PREFIX + 'private-' + String(seq);
}

/** 无痕组数量上限（内存 session 也是 BrowserContext，同样要防爆）。 */
function ephemeralLimitFromEnv(env) {
  const n = Number(env && env.AI_BROWSER_MAX_INCOGNITO);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return MAX_EPHEMERAL;
}

/** 池数量上限。不是产品配额，是防爆：每个池都是一个独立的 BrowserContext。 */
function limitFromEnv(env) {
  const raw = env && env.AI_BROWSER_MAX_PROFILES;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return DEFAULT_LIMIT;
}

module.exports = {
  PUBLIC,
  MAX_NAME_CHARS,
  DEFAULT_LIMIT,
  MAX_EPHEMERAL,
  EPHEMERAL_BASE,
  EPHEMERAL_PREFIX,
  PARTITION_SUFFIX,
  ProfileError,
  normalizeName,
  orPublic,
  partitionFor,
  resolveProfile,
  isPublic,
  isEphemeral,
  ephemeralName,
  ephemeralLimitFromEnv,
  limitFromEnv,
};
