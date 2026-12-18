import fs from 'node:fs';
import path from 'node:path';
import bookmarksUtil from '../shared/bookmarks.cjs';

// 收藏夹持久化：内存一份、磁盘一份 JSON，写入走临时文件 + rename。
// 磁盘坏了/读不到就退回空列表，不阻断浏览器启动。
export function createBookmarkStore(filePath) {
  let list = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const raw = parsed && Array.isArray(parsed.bookmarks) ? parsed.bookmarks : parsed;
    list = bookmarksUtil.sanitize(raw);
  } catch (_) {
    list = [];
  }

  function save(next) {
    list = bookmarksUtil.sanitize(next);
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = filePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, bookmarks: list }, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
    } catch (_) {
      /* 写盘失败仍保留内存态；下次变更会再试 */
    }
  }

  return {
    list: () => list.slice(),
    has: (url) => bookmarksUtil.has(list, url),
    toggle: (page, now) => {
      const r = bookmarksUtil.toggle(list, page, now);
      if (r.changed) save(r.list);
      return r;
    },
    remove: (url) => {
      const r = bookmarksUtil.remove(list, url);
      if (r.changed) save(r.list);
      return r;
    },
  };
}
