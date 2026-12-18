// tests/test_theme_store.js — 界面亮/暗主题持久化（未选择时跟随系统）。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createThemeStore } from '../src/main/theme_store.js';

describe('界面主题持久化', () => {
  it('TH-1 默认跟随系统（null）；light/dark 写入磁盘并在重启后恢复', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-store-'));
    try {
      const file = path.join(dir, 'theme.json');
      const s1 = createThemeStore(file);
      expect(s1.getTheme()).toBeNull();
      expect(s1.setTheme('dark')).toBe('dark');
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).theme).toBe('dark');
      expect(createThemeStore(file).getTheme()).toBe('dark');
      expect(s1.setTheme('light')).toBe('light');
      expect(createThemeStore(file).getTheme()).toBe('light');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('TH-2 非法值不覆盖已有主题；文件损坏时退回跟随系统', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-store-'));
    try {
      const file = path.join(dir, 'theme.json');
      const s = createThemeStore(file);
      expect(s.setTheme('dark')).toBe('dark');
      expect(s.setTheme('blue')).toBe('dark');
      expect(s.setTheme('')).toBe('dark');
      expect(createThemeStore(file).getTheme()).toBe('dark');

      fs.writeFileSync(file, '{bad json', 'utf8');
      expect(createThemeStore(file).getTheme()).toBeNull();
      fs.writeFileSync(file, JSON.stringify({ theme: 'sepia' }), 'utf8');
      expect(createThemeStore(file).getTheme()).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
