// tests/test_profile_pure.js — 身份池纯函数层（Gate 1 / AC-API-03/08/09、INV-2/3/5）
import { describe, it, expect } from 'vitest';
import profile from '../src/shared/profile.cjs';

const BASE = 'persist:ai-browser';
const { normalizeName, partitionFor, resolveProfile, orPublic, isPublic, limitFromEnv, PUBLIC } = profile;

describe('AC-API-09 名字归一化：看起来同名的必须是同一个池', () => {
  it('大小写 / 前后空格 / 全角都被归一', () => {
    expect(normalizeName('Acct-1')).toBe('acct-1');
    expect(normalizeName('  acct-1  ')).toBe('acct-1');
    expect(normalizeName('ａｃｃｔ-１')).toBe('acct-1');   // NFKC 折全角
    expect(partitionFor('ACCT-1', BASE)).toBe(partitionFor(' acct-1 ', BASE));
  });

  it('AC-API-08 中文名可用，且不进入 partition 字符串', () => {
    expect(normalizeName('账号一')).toBe('账号一');
    const p = partitionFor('账号一', BASE);
    expect(p).not.toContain('账号');
    expect(p).toMatch(/^persist:ai-browser@p-[0-9a-f]{16}$/);
  });

  it('public 是保留字（大小写归一后仍归 public）', () => {
    expect(normalizeName('PUBLIC')).toBe(PUBLIC);
    expect(partitionFor('Public', BASE)).toBe(BASE);
  });
});

describe('AC-API-03 非法名字：明确报错，不静默兜底', () => {
  const bad = [
    ['空串', ''],
    ['纯空格', '   '],
    ['控制字符', 'acct\u0001x'],
    ['路径分隔符', 'a/b'],
    ['反斜杠', 'a\\b'],
    ['内部空格', 'acct 1'],
    ['超长（33 个字）', 'a'.repeat(33)],
    ['非字符串', 123],
    ['null', null],
  ];
  for (const [label, value] of bad) {
    it(`${label} → invalid_profile`, () => {
      let err = null;
      try { normalizeName(value); } catch (e) { err = e; }
      expect(err, `${label} 应该抛错`).toBeTruthy();
      expect(err.code).toBe('invalid_profile');
    });
  }

  it('32 个字正好允许（边界内）', () => {
    expect(() => normalizeName('a'.repeat(32))).not.toThrow();
  });
});

describe('INV-2/3 映射是纯函数：同名同池、异名异池', () => {
  it('同一个名字在任何调用顺序下 partition 相同', () => {
    const a = partitionFor('acct-1', BASE);
    partitionFor('acct-2', BASE);
    expect(partitionFor('acct-1', BASE)).toBe(a);
  });

  it('不同名字 → 不同 partition', () => {
    expect(partitionFor('acct-1', BASE)).not.toBe(partitionFor('acct-2', BASE));
  });

  it('base 变化时所有派生池一起变化（测试可借此切成内存态）', () => {
    const mem = 'ai-browser-test';
    expect(partitionFor('acct-1', mem)).toBe(mem + '@p-' + partitionFor('acct-1', BASE).split('@p-')[1]);
    expect(partitionFor('acct-1', mem).startsWith('persist:')).toBe(false);
    expect(partitionFor('public', mem)).toBe(mem);
  });

  it('public 永远等于 base 本身（INV-1：升级不丢登录）', () => {
    expect(partitionFor(PUBLIC, BASE)).toBe(BASE);
  });
});

describe('INV-5 四级解析：显式 > opener > 进程默认 > public', () => {
  it('显式压过一切', () => {
    expect(resolveProfile({ explicit: 'a2', openerProfile: 'a1', sessionProfile: 'a3' })).toBe('a2');
  });

  it('没有显式时 opener 压过进程默认', () => {
    expect(resolveProfile({ openerProfile: 'a1', sessionProfile: 'a3' })).toBe('a1');
  });

  it('opener 是 public 也必须赢（公共页的弹窗不能被默认拽走）', () => {
    expect(resolveProfile({ openerProfile: PUBLIC, sessionProfile: 'a3' })).toBe(PUBLIC);
  });

  it('没有 opener 才用进程默认', () => {
    expect(resolveProfile({ sessionProfile: 'a3' })).toBe('a3');
  });

  it('什么都没有 → public', () => {
    expect(resolveProfile({})).toBe(PUBLIC);
    expect(resolveProfile()).toBe(PUBLIC);
  });

  it('显式 public 是逃生门（进程默认 a1 时仍可开公共页）', () => {
    expect(resolveProfile({ explicit: PUBLIC, sessionProfile: 'a1' })).toBe(PUBLIC);
  });
});

describe('orPublic / isPublic / limitFromEnv', () => {
  it('缺省即 public（旧调用方兼容）', () => {
    expect(orPublic(undefined)).toBe(PUBLIC);
    expect(orPublic(null)).toBe(PUBLIC);
    expect(orPublic('')).toBe(PUBLIC);
    expect(orPublic('A1')).toBe('a1');
    expect(isPublic(undefined)).toBe(true);
    expect(isPublic(PUBLIC)).toBe(true);
    expect(isPublic('a1')).toBe(false);
  });

  it('上限默认 16，可被 env 覆盖，非法值回默认', () => {
    expect(limitFromEnv()).toBe(16);
    expect(limitFromEnv({ AI_BROWSER_MAX_PROFILES: '24' })).toBe(24);
    expect(limitFromEnv({ AI_BROWSER_MAX_PROFILES: '0' })).toBe(16);
    expect(limitFromEnv({ AI_BROWSER_MAX_PROFILES: 'abc' })).toBe(16);
  });
});

// 无痕组（临时池）的判据全在纯函数层：名字带 ~、partition 走不带 persist 的 base。
describe('临时池的判据（PRIV-*）', () => {
  it('PRIV-P1 isEphemeral 只看名字前缀；ephemeralName 生成的都带 ~', () => {
    expect(profile.isEphemeral('~private-1')).toBe(true);
    expect(profile.isEphemeral('private-1')).toBe(false);
    expect(profile.isEphemeral('')).toBe(false);
    expect(profile.isEphemeral(undefined)).toBe(false);
    expect(profile.ephemeralName(3)).toBe('~private-3');
    expect(profile.isEphemeral(profile.ephemeralName(3))).toBe(true);
  });

  it('PRIV-P2 临时池的 partition 不带 persist:（Electron 才会给内存 session）', () => {
    const p = profile.partitionFor('~private-1', profile.EPHEMERAL_BASE);
    expect(p.startsWith('persist:')).toBe(false);
    expect(p).toContain('@p-');
    // 与持久池不可能是同一个字符串
    expect(p).not.toBe(profile.partitionFor('~private-1', 'persist:ai-browser'));
  });

  it('PRIV-P3 无痕上限默认 8，可被环境变量覆盖', () => {
    expect(profile.ephemeralLimitFromEnv({})).toBe(profile.MAX_EPHEMERAL);
    expect(profile.ephemeralLimitFromEnv({ AI_BROWSER_MAX_INCOGNITO: '3' })).toBe(3);
    expect(profile.ephemeralLimitFromEnv({ AI_BROWSER_MAX_INCOGNITO: 'x' })).toBe(profile.MAX_EPHEMERAL);
  });
});
