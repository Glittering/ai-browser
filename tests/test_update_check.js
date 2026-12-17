import { createRequire } from 'node:module';
import { describe, it, expect } from 'vitest';

const nodeRequire = createRequire(import.meta.url);
const U = nodeRequire('../src/shared/update_check.cjs');

describe('在线更新检测纯判据', () => {
  it('U-1 compareSemver 基本优先级', () => {
    expect(U.compareSemver('3.2.0', '3.2.0')).toBe(0);
    expect(U.compareSemver('3.2.0', '3.3.0')).toBe(-1);
    expect(U.compareSemver('3.3.0', '3.2.0')).toBe(1);
    expect(U.compareSemver('3.10.0', '3.9.9')).toBe(1);
    expect(U.compareSemver('4.0.0', '3.99.99')).toBe(1);
    expect(U.compareSemver('v3.2.0', '3.2.0')).toBe(0);
    expect(U.compareSemver('bad', '3.2.0')).toBe(null);
  });

  it('U-2 compareSemver prerelease 按 semver 2.0', () => {
    expect(U.compareSemver('3.2.0-beta', '3.2.0')).toBe(-1);
    expect(U.compareSemver('3.2.0', '3.2.0-beta')).toBe(1);
    expect(U.compareSemver('3.2.0-beta.2', '3.2.0-beta.10')).toBe(-1);
    expect(U.compareSemver('3.2.0-beta.1', '3.2.0-beta.1')).toBe(0);
    expect(U.compareSemver('3.2.0-alpha', '3.2.0-beta')).toBe(-1);
    expect(U.compareSemver('3.2.0-1', '3.2.0-alpha')).toBe(-1);
  });

  it('U-3 evaluateUpdate：不同版本/相同/更旧/非法', () => {
    expect(U.evaluateUpdate('3.2.0', '3.3.0')).toEqual({
      status: 'update', update_available: true, current: '3.2.0', latest: '3.3.0',
    });
    expect(U.evaluateUpdate('3.2.0', '3.2.0').status).toBe('up-to-date');
    expect(U.evaluateUpdate('3.2.0', '3.1.9').update_available).toBe(false);
    expect(U.evaluateUpdate('3.2.0', '3.1.9').status).toBe('up-to-date');
    // 本地开发版比 registry 新：不提示降级
    expect(U.evaluateUpdate('4.0.0', '3.9.0').update_available).toBe(false);
    expect(U.evaluateUpdate('3.2.0', null)).toEqual({
      status: 'unknown', update_available: false, current: '3.2.0', latest: null,
    });
    expect(U.evaluateUpdate('3.2.0', 'garbage').status).toBe('unknown');
    // 当前是预发布、latest 是正式版：提示升级到正式版
    expect(U.evaluateUpdate('3.3.0-beta.1', '3.3.0').update_available).toBe(true);
  });

  it('U-4 latest 带 prerelease 永不主动提示', () => {
    const r = U.evaluateUpdate('3.2.0', '3.3.0-beta.1');
    expect(r.update_available).toBe(false);
    expect(r.status).toBe('up-to-date');
  });

  it('U-5 parseLatestVersion 只接受严格正式 semver', () => {
    expect(U.parseLatestVersion({ version: '3.3.0' })).toBe('3.3.0');
    expect(U.parseLatestVersion({ version: '3.3.0-beta.1' })).toBe(null);
    expect(U.parseLatestVersion({ version: '3.3' })).toBe(null);
    expect(U.parseLatestVersion({ version: '3.3.0; rm -rf /' })).toBe(null);
    expect(U.parseLatestVersion({ version: 3.3 })).toBe(null);
    expect(U.parseLatestVersion(null)).toBe(null);
    expect(U.parseLatestVersion({})).toBe(null);
  });

  it('U-6 数据源与下载地址是写死的官方 HTTPS 常量', () => {
    expect(U.REGISTRY_LATEST_URL).toBe('https://registry.npmjs.org/@glittering0717%2Fai-browser/latest');
    expect(U.RELEASES_URL).toBe('https://github.com/Glittering/ai-browser/releases/latest');
    expect(U.REGISTRY_LATEST_URL.startsWith('https://')).toBe(true);
    expect(U.RELEASES_URL.startsWith('https://github.com/Glittering/ai-browser/')).toBe(true);
  });
});
