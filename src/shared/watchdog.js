// shared/watchdog.js — Pure decision logic for the NetworkService watchdog.
// No Electron / Node-side-effect imports: everything here is a pure function so
// it can be unit tested without booting Electron. The main process owns the
// actual probing (net.request), the interval and the relaunch — this module only
// answers "what targets?" and "is it on?".
//
// Deliberately NOT included: any "is a human probably at the wheel?" heuristic.
// `mainWindow.isFocused()` cannot distinguish the human from the agent — the
// agent steals focus itself (page_manager's `_inputViaCdp` / `peek` call
// `window.show()/moveTop()/focus()` on every action). Under the most common
// scenario (a human sitting and watching the agent work) such a heuristic would
// defer forever and the watchdog would never self-heal at all. Not interrupting
// people is achieved by lowering false positives + making it configurable +
// making it switchable off — not by guessing who is at the keyboard.

// Two hosts by default, not one. The watchdog only needs the NetworkService to
// round-trip; if either host answers, the service is alive. example.com alone is
// unreliable from mainland China and produced false "wedged" verdicts (→ reboot
// loops), so baidu.com is a second, region-friendly probe.
export const DEFAULT_WATCHDOG_TARGETS = ['https://example.com/', 'https://www.baidu.com/'];

// 连续探测失败多少次才考虑 relaunch 的默认阈值（主进程探测循环直接使用）。
// 放在这里而不是 index.js：这是安全下限，测试直接断言真实导出值，不用正则读源码。
export const WATCHDOG_FAIL_LIMIT = 5;

// Values that explicitly turn the watchdog off (case-insensitive).
const WATCHDOG_OFF_VALUES = ['0', 'off', 'false', 'no'];

/**
 * Parse the AI_BROWSER_WATCHDOG_URLS env var into a de-duplicated target list.
 * Empty / unset → DEFAULT_WATCHDOG_TARGETS.
 * @param {string|undefined} envStr raw comma-separated env value
 * @returns {string[]} non-empty, trimmed, de-duplicated URLs
 */
export function parseWatchdogTargets(envStr) {
  if (typeof envStr !== 'string') return [...DEFAULT_WATCHDOG_TARGETS];

  const parsed = envStr
    .split(',')
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter((s) => s.length > 0);

  const unique = [];
  for (const url of parsed) {
    if (!unique.includes(url)) unique.push(url);
  }

  return unique.length > 0 ? unique : [...DEFAULT_WATCHDOG_TARGETS];
}

/**
 * Whether the watchdog should run at all. Defaults to on; AI_BROWSER_WATCHDOG
 * set to 0/off/false/no (any case) disables it.
 * @param {string|undefined} envValue
 * @returns {boolean}
 */
export function isWatchdogEnabled(envValue) {
  if (typeof envValue !== 'string') return true;
  return !WATCHDOG_OFF_VALUES.includes(envValue.trim().toLowerCase());
}


/**
 * 探测连续失败之后，到底该不该 relaunch？
 *
 * 为什么需要这个判据（2026-12-05 实测）：本机 12-05 断网，看门狗每 30s 探一次、
 * 连续 5 次失败就 `app.relaunch()` —— 结果**每 120 秒自杀重开一次，一天 121 次**，
 * 每次都把标签页清空、还留下一行 `previous_run_no_shutdown`（看起来像崩溃）。
 * 断网是"外网不通"，重启进程一分钱都不治；它只该等网络回来。
 *
 * 三条规则（顺序有意义）：
 *   1. `online === false`（OS 自己说没网）→ wait。这是最明确的一种"重拉没用"。
 *   2. 没到失败上限 → wait。
 *   3. 一小时内已经重拉够多次 → give_up。防的是"网络层卡死但 OS 认为在线"那种
 *      查不出来的循环：宁可停在一个能用的窗口上，也不要无限重启把它搞成幻灯片。
 * 其余 → relaunch。
 *
 * @param {{ online?: boolean|null, failStreak: number, failLimit: number,
 *           restartsInWindow?: number, restartLimit?: number }} o
 * @returns {'wait'|'relaunch'|'give_up'}
 */
export function decideWatchdogAction(o) {
  const online = o && o.online;
  const failStreak = Math.max(0, Number(o && o.failStreak) || 0);
  const failLimit = Math.max(1, Number(o && o.failLimit) || 1);
  const restarts = Math.max(0, Number(o && o.restartsInWindow) || 0);
  const restartLimit = Math.max(1, Number(o && o.restartLimit) || 1);
  // 明确离线：重启治不了外网，等探测自己恢复（恢复时调用方把 streak 清零）。
  if (online === false) return 'wait';
  if (failStreak < failLimit) return 'wait';
  if (restarts >= restartLimit) return 'give_up';
  return 'relaunch';
}

/**
 * 重拉账本的窗口裁剪：只留最近 `windowMs` 内的记录（跨进程持久化用）。
 * @param {number[]} stamps 毫秒时间戳
 * @param {number} now
 * @param {number} windowMs
 * @returns {number[]}
 */
export function pruneRestartLog(stamps, now, windowMs) {
  const t = Number(now) || 0;
  const w = Math.max(1, Number(windowMs) || 1);
  const list = Array.isArray(stamps) ? stamps : [];
  return list
    .map((x) => Number(x))
    .filter((x) => Number.isFinite(x) && x > t - w && x <= t + 1000);
}
