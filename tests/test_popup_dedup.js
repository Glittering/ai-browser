// tests/test_popup_dedup.js — 一次点击开两个标签的判据闸门
import { describe, it, expect } from 'vitest';
import popupDedup from '../src/shared/popup_dedup.cjs';

describe('popup_dedup：同一次点击的多条打开回调只算一次', () => {
  const KEY = popupDedup.openKey(7, 'https://hot.example/search?q=x');

  it('PD-1 同一个 opener + 同一个 URL 的第二次回调（10ms 后）= 同一次', () => {
    const m = new Map([[KEY, 1000]]);
    expect(popupDedup.isSameClick(m, KEY, 1010)).toBe(true);
  });

  it('PD-2 两次真实点击（相隔 120ms，超过人最快双击）不是同一次', () => {
    const m = new Map([[KEY, 1000]]);
    expect(popupDedup.isSameClick(m, KEY, 1120)).toBe(false);
  });

  it('PD-3 不同 opener 或不同 URL 不合并', () => {
    const m = new Map([[KEY, 1000]]);
    expect(popupDedup.isSameClick(m, popupDedup.openKey(8, 'https://hot.example/search?q=x'), 1005)).toBe(false);
    expect(popupDedup.isSameClick(m, popupDedup.openKey(7, 'https://hot.example/other'), 1005)).toBe(false);
  });

  it('PD-4 窗口边界包含端点；时钟倒流不算重复', () => {
    const m = new Map([[KEY, 1000]]);
    expect(popupDedup.isSameClick(m, KEY, 1000 + popupDedup.SAME_CLICK_MS)).toBe(true);
    expect(popupDedup.isSameClick(m, KEY, 999)).toBe(false);
  });

  it('PD-5 窗口必须覆盖实测的 10ms 重复，又必须小于人最快双击 80ms', () => {
    expect(popupDedup.SAME_CLICK_MS).toBeGreaterThanOrEqual(10);
    expect(popupDedup.SAME_CLICK_MS).toBeLessThan(80);
  });
});
