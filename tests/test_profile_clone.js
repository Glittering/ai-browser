import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cloneUtil from '../scripts/profile_clone.cjs';

const roots = [];
function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-profile-clone-test-'));
  roots.push(dir);
  return dir;
}
function put(root, relative, value = 'x') {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
  return file;
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  }
});

describe('profile clone: keep state, omit regenerable caches', () => {
  it('copies all other files and preserves Service Worker CacheStorage', () => {
    const root = tempRoot();
    const source = path.join(root, 'source');
    const target = path.join(root, 'target');
    fs.mkdirSync(source);

    put(source, 'Partitions/ai-browser/Cookies', 'cookie-db');
    put(source, 'Partitions/ai-browser/Local Storage/leveldb/data', 'local-storage');
    put(source, 'Partitions/ai-browser/IndexedDB/site/data', 'indexed-db');
    put(source, 'Partitions/ai-browser/Service Worker/CacheStorage/site/data', 'site-cache-storage');
    put(source, 'Partitions/ai-browser/blob_storage/5/00', 'blob');
    put(source, 'Partitions/ai-browser/Cache/Cache_Data/large.bin', 'http-cache');
    put(source, 'Partitions/ai-browser/Code Cache/js/data_0', 'compiled-js');
    put(source, 'Partitions/ai-browser/GPUCache/data_0', 'gpu-cache');
    put(source, 'Partitions/ai-browser/DawnGraphiteCache/data_0', 'dawn-graphite');
    put(source, 'Partitions/ai-browser/DawnWebGPUCache/data_0', 'dawn-webgpu');
    put(source, 'logs/browser.log', 'diagnostic-log');

    const result = cloneUtil.cloneUserData(source, target);

    expect(fs.readFileSync(path.join(target, 'Partitions/ai-browser/Cookies'), 'utf8')).toBe('cookie-db');
    expect(fs.readFileSync(path.join(target, 'Partitions/ai-browser/Local Storage/leveldb/data'), 'utf8')).toBe('local-storage');
    expect(fs.readFileSync(path.join(target, 'Partitions/ai-browser/IndexedDB/site/data'), 'utf8')).toBe('indexed-db');
    expect(fs.readFileSync(path.join(target, 'Partitions/ai-browser/Service Worker/CacheStorage/site/data'), 'utf8')).toBe('site-cache-storage');
    expect(fs.readFileSync(path.join(target, 'Partitions/ai-browser/blob_storage/5/00'), 'utf8')).toBe('blob');
    expect(fs.readFileSync(path.join(target, 'logs/browser.log'), 'utf8')).toBe('diagnostic-log');

    for (const name of ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache']) {
      expect(fs.existsSync(path.join(target, 'Partitions/ai-browser', name))).toBe(false);
    }
    expect(result.excluded_directories).toBe(5);
    expect(result.excluded_bytes).toBeGreaterThan(0);
    expect(result.copied_bytes).toBeGreaterThan(0);
  });

  it('rejects a source that still has a Chromium singleton lock', () => {
    const root = tempRoot();
    const source = path.join(root, 'source');
    const target = path.join(root, 'target');
    fs.mkdirSync(source);
    put(source, 'SingletonLock', 'locked');

    expect(() => cloneUtil.cloneUserData(source, target)).toThrow(/appears to be in use/i);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('does not overwrite an existing target', () => {
    const root = tempRoot();
    const source = path.join(root, 'source');
    const target = path.join(root, 'target');
    fs.mkdirSync(source);
    fs.mkdirSync(target);
    put(target, 'keep.txt', 'do-not-overwrite');

    expect(() => cloneUtil.cloneUserData(source, target)).toThrow(/target already exists/i);
    expect(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('do-not-overwrite');
  });

  it('rejects targets nested inside the source tree', () => {
    const root = tempRoot();
    const source = path.join(root, 'source');
    fs.mkdirSync(source);

    expect(() => cloneUtil.cloneUserData(source, path.join(source, 'nested-copy'))).toThrow(/inside the source/i);
    expect(fs.existsSync(path.join(source, 'nested-copy'))).toBe(false);
  });
});
