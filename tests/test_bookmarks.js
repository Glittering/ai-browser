import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bookmarksUtil from '../src/shared/bookmarks.cjs';
import { createBookmarkStore } from '../src/main/bookmark_store.js';

const tmpDirs = [];
function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aib-bookmarks-'));
  tmpDirs.push(dir);
  return path.join(dir, 'bookmarks.json');
}
afterEach(() => {
  while (tmpDirs.length) {
    try { fs.rmSync(tmpDirs.pop(), { recursive: true, force: true }); } catch (_) {}
  }
});

describe('收藏夹纯逻辑', () => {
  it('BM-1: 只收 http/https，地址统一规范化并忽略 hash', () => {
    expect(bookmarksUtil.canonicalUrl('https://Example.com/a#top')).toBe('https://example.com/a');
    expect(bookmarksUtil.canonicalUrl('http://localhost:3000/x')).toBe('http://localhost:3000/x');
    expect(bookmarksUtil.canonicalUrl('file:///c:/a.html')).toBe('');
    expect(bookmarksUtil.canonicalUrl('javascript:alert(1)')).toBe('');
    expect(bookmarksUtil.canonicalUrl('')).toBe('');
  });

  it('BM-2: toggle 首次加入置顶、再次点击移除；相同地址不同 hash 视为同一页', () => {
    const page = { url: 'https://example.com/doc#one', title: '  文档\n标题  ' };
    const added = bookmarksUtil.toggle([], page, 1000);
    expect(added.changed).toBe(true);
    expect(added.added).toBe(true);
    expect(added.bookmark).toEqual({ url: 'https://example.com/doc', title: '文档 标题', addedAt: 1000 });
    expect(bookmarksUtil.has(added.list, 'https://example.com/doc#two')).toBe(true);

    const removed = bookmarksUtil.toggle(added.list, { url: 'https://example.com/doc#two' }, 2000);
    expect(removed.changed).toBe(true);
    expect(removed.added).toBe(false);
    expect(removed.list).toEqual([]);

    const invalid = bookmarksUtil.toggle([], { url: 'chrome://settings' });
    expect(invalid.changed).toBe(false);
    expect(invalid.list).toEqual([]);
  });

  it('BM-3: sanitize 丢弃非法项与重复项；空标题回退为域名', () => {
    const list = bookmarksUtil.sanitize([
      null,
      { url: 'https://a.com/x', title: '' },
      { url: 'https://a.com/x#dup', title: '重复' },
      { url: 'ftp://bad', title: 'bad' },
      { url: 'https://www.b.com/', title: 'B', addedAt: 123 },
    ]);
    expect(list).toEqual([
      { url: 'https://a.com/x', title: 'a.com', addedAt: 0 },
      { url: 'https://www.b.com/', title: 'B', addedAt: 123 },
    ]);
  });

  it('BM-3b: 收藏携带合法站点图标，非法地址丢弃', () => {
    const ok = bookmarksUtil.toggle([], {
      url: 'https://a.com/x', title: 'A', favicon: 'https://a.com/favicon.ico',
    }, 10);
    expect(ok.bookmark.favicon).toBe('https://a.com/favicon.ico');
    const bad = bookmarksUtil.toggle([], {
      url: 'https://b.com/', title: 'B', favicon: 'javascript:alert(1)',
    }, 10);
    expect(bad.bookmark.favicon).toBeUndefined();
  });

  it('BM-4: remove 精准移除规范化地址', () => {
    const list = [
      { url: 'https://a.com/', title: 'A', addedAt: 1 },
      { url: 'https://b.com/', title: 'B', addedAt: 2 },
    ];
    const r = bookmarksUtil.remove(list, 'https://a.com/#x');
    expect(r.changed).toBe(true);
    expect(r.list.map((b) => b.url)).toEqual(['https://b.com/']);
    expect(bookmarksUtil.remove(r.list, 'https://a.com/').changed).toBe(false);
  });
});

describe('收藏夹持久化', () => {
  it('BM-5: 加入/移除会落盘，重建 store 后仍读得回来', () => {
    const file = tmpFile();
    const store = createBookmarkStore(file);
    expect(store.list()).toEqual([]);
    const r = store.toggle({ url: 'https://example.com/a', title: 'A' }, 1000);
    expect(r.added).toBe(true);
    store.toggle({ url: 'https://example.com/b', title: 'B' }, 2000);
    expect(store.list().map((b) => b.title)).toEqual(['B', 'A']);
    expect(store.has('https://example.com/a#hash')).toBe(true);

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(raw.version).toBe(1);
    expect(raw.bookmarks).toHaveLength(2);

    const again = createBookmarkStore(file);
    expect(again.list()).toEqual(store.list());
    again.remove('https://example.com/a');
    expect(again.list().map((b) => b.url)).toEqual(['https://example.com/b']);
  });

  it('BM-6: 文件缺失或损坏时退回空列表，不抛异常', () => {
    const file = tmpFile();
    expect(createBookmarkStore(file).list()).toEqual([]);
    fs.writeFileSync(file, '{broken json', 'utf8');
    expect(createBookmarkStore(file).list()).toEqual([]);
    fs.writeFileSync(file, JSON.stringify({ bookmarks: [{ url: 'https://ok.com', title: 'OK' }] }), 'utf8');
    expect(createBookmarkStore(file).list().map((b) => b.url)).toEqual(['https://ok.com/']);
  });
});
