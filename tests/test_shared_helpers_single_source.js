// tests/test_shared_helpers_single_source.js — S1：重复实现的唯一实现不变量
//
// 评审事实核查（docs/PLAN_STRUCTURAL_REFACTOR.md §S1）：
//   - codePointLength / sliceByCodePoints 在 value_contract 与 network_monitor 各写一份
//     （且对非有限 limit 语义不同）→ 必须只有 shared 一份。
//   - media_doc.isPlaceholderUrl 在 src 内无调用方，且语义与 placeholder.cjs 的权威实现不同 → 删除。
//   - headerValue（Record<string,string[]> vs [{name,value}]）与 limitFromEnv（两个不同 env /
//     不同上限策略）是不同物，不要求合并。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import valueContract from '../src/shared/value_contract.cjs';
import mediaDoc from '../src/shared/media_doc.cjs';

const root = path.resolve(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname), '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

describe('S1 code-point 切片只有一份实现', () => {
  it('network_monitor 复用 shared/value_contract，不再自带副本', () => {
    const src = read('src/main/network_monitor.js');
    expect(src).toMatch(/value_contract\.cjs/);
    expect(src).not.toMatch(/function\s+codePointLength\s*\(/);
    expect(src).not.toMatch(/function\s+sliceByCodePoints\s*\(/);
  });

  it('shared 实现的契约：按 code point 计数、非有限 limit 取到尾部、不切半 surrogate', () => {
    expect(valueContract.codePointLength('a😀b')).toBe(3);
    expect(valueContract.sliceByCodePoints('a😀b', 1, 1)).toBe('😀');
    expect(valueContract.sliceByCodePoints('abc', 1, Infinity)).toBe('bc');
    expect(valueContract.sliceByCodePoints('abc', 1, NaN)).toBe('bc');
    expect(valueContract.sliceByCodePoints('abc', 10, 2)).toBe('');
  });
});

describe('S1 占位页判据只有 placeholder.cjs 一份', () => {
  it('media_doc 不再导出同名副本（它没有生产调用方且语义不同）', () => {
    const src = read('src/shared/media_doc.cjs');
    expect(src).not.toMatch(/function\s+isPlaceholderUrl\s*\(/);
    expect(Object.prototype.hasOwnProperty.call(mediaDoc, 'isPlaceholderUrl')).toBe(false);
  });
});
