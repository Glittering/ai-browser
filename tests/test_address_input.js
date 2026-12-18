// tests/test_address_input.js — 地址栏输入解析：网址跳转，非网址走百度搜索。
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { normalizeUrlInput, BAIDU_SEARCH_URL } = require('../src/shared/address_input.cjs');

describe('address_input 地址栏输入判据', () => {
  it('AI-1 带协议/本地/域名/IP 的输入按网址打开', () => {
    expect(normalizeUrlInput('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(normalizeUrlInput('http://example.com')).toBe('http://example.com');
    expect(normalizeUrlInput('file:///C:/tmp/a.html')).toBe('file:///C:/tmp/a.html');
    expect(normalizeUrlInput('localhost:3000')).toBe('http://localhost:3000');
    expect(normalizeUrlInput('127.0.0.1:8080/x')).toBe('http://127.0.0.1:8080/x');
    expect(normalizeUrlInput('baidu.com')).toBe('https://baidu.com');
    expect(normalizeUrlInput('www.baidu.com/s?wd=1')).toBe('https://www.baidu.com/s?wd=1');
    expect(normalizeUrlInput('example.com:8080/path')).toBe('https://example.com:8080/path');
  });

  it('AI-2 普通词/句子/邮箱/数字小数用百度搜索', () => {
    for (const s of ['你好', '天气 预报', 'hello world', 'baidu', '3.14', 'user@example.com', 'a.b']) {
      expect(normalizeUrlInput(s), s).toBe(BAIDU_SEARCH_URL + encodeURIComponent(s));
    }
  });

  it('AI-3 搜索词做 URL 编码；空输入返回 null', () => {
    expect(normalizeUrlInput('  ai 浏览器  ')).toBe(BAIDU_SEARCH_URL + encodeURIComponent('ai 浏览器'));
    expect(BAIDU_SEARCH_URL).toContain('baidu.com');
    expect(normalizeUrlInput('   ')).toBeNull();
    expect(normalizeUrlInput(null)).toBeNull();
  });
});
