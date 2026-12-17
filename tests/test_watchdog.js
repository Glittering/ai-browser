import { describe, it, expect } from 'vitest';
import {
  parseWatchdogTargets,
  isWatchdogEnabled,
  DEFAULT_WATCHDOG_TARGETS,
  decideWatchdogAction,
  pruneRestartLog,
  WATCHDOG_FAIL_LIMIT,
} from '../src/shared/watchdog.js';

describe('parseWatchdogTargets', () => {
  it('returns the default targets when env is unset', () => {
    expect(parseWatchdogTargets(undefined)).toEqual(DEFAULT_WATCHDOG_TARGETS);
    expect(parseWatchdogTargets(undefined)).toEqual(['https://example.com/', 'https://www.baidu.com/']);
  });

  it('returns the default targets for an empty / whitespace-only string', () => {
    expect(parseWatchdogTargets('')).toEqual(DEFAULT_WATCHDOG_TARGETS);
    expect(parseWatchdogTargets('   ')).toEqual(DEFAULT_WATCHDOG_TARGETS);
    expect(parseWatchdogTargets(',,,')).toEqual(DEFAULT_WATCHDOG_TARGETS);
  });

  it('returns a fresh array so callers cannot mutate the default', () => {
    const a = parseWatchdogTargets(undefined);
    const b = parseWatchdogTargets(undefined);
    expect(a).not.toBe(b);
    a.push('https://mutated/');
    expect(parseWatchdogTargets(undefined)).toEqual(DEFAULT_WATCHDOG_TARGETS);
  });

  it('splits on commas and trims whitespace', () => {
    expect(parseWatchdogTargets('https://a.example/, https://b.example/ ,https://c.example/')).toEqual([
      'https://a.example/',
      'https://b.example/',
      'https://c.example/',
    ]);
  });

  it('drops empty entries between repeated commas', () => {
    expect(parseWatchdogTargets('https://a.example/,,https://b.example/,')).toEqual([
      'https://a.example/',
      'https://b.example/',
    ]);
  });

  it('de-duplicates repeated targets', () => {
    expect(parseWatchdogTargets('https://a.example/,https://a.example/, https://a.example/ ')).toEqual([
      'https://a.example/',
    ]);
  });

  it('handles a single target with no comma', () => {
    expect(parseWatchdogTargets('https://www.baidu.com/')).toEqual(['https://www.baidu.com/']);
  });

  it('falls back to defaults for non-string junk input', () => {
    expect(parseWatchdogTargets(null)).toEqual(DEFAULT_WATCHDOG_TARGETS);
    expect(parseWatchdogTargets(12345)).toEqual(DEFAULT_WATCHDOG_TARGETS);
    expect(parseWatchdogTargets({})).toEqual(DEFAULT_WATCHDOG_TARGETS);
  });
});

describe('isWatchdogEnabled', () => {
  it('defaults to enabled when unset', () => {
    expect(isWatchdogEnabled(undefined)).toBe(true);
    expect(isWatchdogEnabled(null)).toBe(true);
    expect(isWatchdogEnabled(12345)).toBe(true);
  });

  it.each(['0', 'off', 'false', 'no'])('disables on %s', (v) => {
    expect(isWatchdogEnabled(v)).toBe(false);
  });

  it.each(['OFF', 'False', 'NO', '  off  ', '0 '])('disables case/whitespace-insensitively on %j', (v) => {
    expect(isWatchdogEnabled(v)).toBe(false);
  });

  it.each(['1', 'on', 'true', 'yes', '', 'nope', 'disable'])('stays enabled on %j', (v) => {
    expect(isWatchdogEnabled(v)).toBe(true);
  });
});

// 2026-12-05：断网时看门狗每 120 秒自杀重开一次（一天 121 次，每次清空标签页）。
// 判据抽到 decideWatchdogAction 之后，这四种情况都能在单测里钉死。
describe('decideWatchdogAction', () => {
  const base = { failStreak: 5, failLimit: 5, restartsInWindow: 0, restartLimit: 3 };

  it('WD-A1 明确离线（OS 说没网）→ wait：重启治不了外网', () => {
    expect(decideWatchdogAction({ ...base, online: false })).toBe('wait');
    // 就算已经失败 50 次、账本也满了，离线仍然是 wait（先判离线）
    expect(decideWatchdogAction({ ...base, online: false, failStreak: 50, restartsInWindow: 99 })).toBe('wait');
  });

  it('WD-A2 没到失败上限 → wait', () => {
    expect(decideWatchdogAction({ ...base, online: true, failStreak: 0 })).toBe('wait');
    expect(decideWatchdogAction({ ...base, online: true, failStreak: 4 })).toBe('wait');
  });

  it('WD-A3 在线 + 连续失败到上限 + 账本还没满 → relaunch', () => {
    expect(decideWatchdogAction({ ...base, online: true, failStreak: 5, restartsInWindow: 0 })).toBe('relaunch');
    expect(decideWatchdogAction({ ...base, online: true, failStreak: 9, restartsInWindow: 2 })).toBe('relaunch');
  });

  it('WD-A4 一小时内已经重拉到上限 → give_up（宁可停在一个能用的窗口上）', () => {
    expect(decideWatchdogAction({ ...base, online: true, restartsInWindow: 3 })).toBe('give_up');
    expect(decideWatchdogAction({ ...base, online: true, restartsInWindow: 12 })).toBe('give_up');
  });

  it('WD-A5 online 未知（undefined/null）按"在线"处理：老行为不能被削弱', () => {
    expect(decideWatchdogAction({ ...base, online: undefined })).toBe('relaunch');
    expect(decideWatchdogAction({ ...base, online: null })).toBe('relaunch');
  });

  it('WD-A6 参数垃圾不能变成"随便重启"：failLimit/restartLimit 至少为 1', () => {
    // failLimit=0 → 1：一次失败就算到顶；restartLimit=0 → 1：只允许重拉一次
    expect(decideWatchdogAction({ online: true, failStreak: 1, failLimit: 0, restartLimit: 0, restartsInWindow: 0 }))
      .toBe('relaunch');
    expect(decideWatchdogAction({ online: true, failStreak: 1, failLimit: 0, restartLimit: -3, restartsInWindow: 1 }))
      .toBe('give_up');
    // 失败数为负 → 当 0
    expect(decideWatchdogAction({ online: true, failStreak: -9, failLimit: 5 })).toBe('wait');
  });
});

describe('pruneRestartLog', () => {
  const now = 1_000_000_000;

  it('WD-A7 只保留窗口内的记录；窗口外的丢掉', () => {
    const hour = 60 * 60 * 1000;
    const list = [now - hour - 1, now - hour + 1, now - 1000, now];
    expect(pruneRestartLog(list, now, hour)).toEqual([now - hour + 1, now - 1000, now]);
  });

  it('WD-A8 非数组/垃圾条目 → 空数组，不抛', () => {
    expect(pruneRestartLog(null, now, 1000)).toEqual([]);
    expect(pruneRestartLog(['x', {}, NaN], now, 1000)).toEqual([]);
  });

  it('WD-A9 未来时间戳（时钟回拨）不能永久占住账本', () => {
    expect(pruneRestartLog([now + 5 * 60 * 1000], now, 1000)).toEqual([]);
  });
});

// 看门狗重启阈值：单源在 shared/watchdog.js，index.js 直接导入使用。
// 断言真实导出值（而非 index.js 源码正则），避免"改了常量测试还按文本放行"。
describe('WATCHDOG_FAIL_LIMIT', () => {
  it('WD-LIMIT-1 是数值且 ≥ 5（避免短时间误判重启打断人）', () => {
    expect(typeof WATCHDOG_FAIL_LIMIT).toBe('number');
    expect(WATCHDOG_FAIL_LIMIT).toBeGreaterThanOrEqual(5);
  });
});
