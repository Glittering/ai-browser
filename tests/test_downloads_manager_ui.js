import { describe, it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/renderer/downloads_manager.html'), 'utf8');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeHarness(initial) {
  let update = null;
  let records = initial;
  const api = {
    list: vi.fn(async () => ({ ok: true, dir: '/Users/test/Downloads', downloads: records })),
    cancel: vi.fn(async (id) => ({ ok: true, id })),
    chooseDirectory: vi.fn(async () => ({ ok: true, dir: '/Users/test/Documents/files' })),
    openDirectory: vi.fn(async () => ({ ok: true })),
    open: vi.fn(),
    reveal: vi.fn(),
    onUpdate: vi.fn((fn) => { update = fn; return () => { update = null; }; }),
  };
  const dom = new JSDOM(HTML, {
    runScripts: 'dangerously',
    url: 'file:///app/src/renderer/downloads_manager.html',
    beforeParse(window) {
      window.__ai_browser__ = { dl: api };
    },
  });
  return {
    dom,
    api,
    doc: dom.window.document,
    setRecords(value) { records = value; },
    push(value) { if (update) update(value); },
  };
}

describe('统一下载管理页', () => {
  it('下载进度、未知大小和完成历史来自真实记录，并安全显示站点文件名', async () => {
    const h = makeHarness([
      {
        id: 'dl-2', filename: '<img src=x onerror=alert(1)>.zip',
        url: 'https://example.com/export', path: '/Users/test/Downloads/export.zip',
        state: 'progressing', received_bytes: 4096, total_bytes: 0, exists: false,
      },
      {
        id: 'dl-1', filename: 'report.pdf',
        url: 'https://example.com/report', path: '/Users/test/Downloads/report.pdf',
        state: 'completed', received_bytes: 8192, total_bytes: 8192, exists: true,
      },
    ]);
    await flush();

    expect(h.doc.getElementById('directory').textContent).toBe('/Users/test/Downloads');
    expect(h.doc.querySelectorAll('#active-list .item')).toHaveLength(1);
    expect(h.doc.querySelector('#active-list').textContent).toContain('下载中 · 总大小未知');
    expect(h.doc.querySelector('#active-list .filename').textContent).toContain('<img');
    expect(h.doc.querySelectorAll('#active-list img')).toHaveLength(0);
    expect(h.doc.querySelectorAll('#history-list .item')).toHaveLength(1);
    expect(h.doc.querySelector('#history-list').textContent).toContain('report.pdf');

    h.doc.querySelector('#history-list button').click();
    expect(h.api.open).toHaveBeenCalledWith('/Users/test/Downloads/report.pdf');
  });

  it('下载目录选择会调用系统选择器并立即更新显示', async () => {
    const h = makeHarness([]);
    await flush();
    h.doc.getElementById('change-dir').click();
    await flush();
    expect(h.api.chooseDirectory).toHaveBeenCalledTimes(1);
    expect(h.doc.getElementById('directory').textContent).toBe('/Users/test/Documents/files');
    expect(h.doc.getElementById('notice').textContent).toContain('已更新');
  });

  it('下载进度通过事件推送刷新，不依赖页面轮询', async () => {
    const h = makeHarness([]);
    await flush();
    h.push({ type: 'download', download: {
      id: 'dl-3', filename: 'video.mp4', url: 'https://cdn.example/video',
      path: '/Users/test/Downloads/video.mp4', state: 'progressing',
      received_bytes: 10, total_bytes: 100,
    } });
    await flush();
    expect(h.api.onUpdate).toHaveBeenCalledTimes(1);
    expect(h.api.list).toHaveBeenCalledTimes(1);
    expect(h.doc.querySelector('#active-list').textContent).toContain('10%');
  });

  it('已有任务的进度更新只重绘活动列表，不重建历史 DOM', async () => {
    const h = makeHarness([
      {
        id: 'dl-history', filename: 'old.pdf', url: 'https://example.com/old',
        path: '/Users/test/Downloads/old.pdf', state: 'completed',
        received_bytes: 100, total_bytes: 100, exists: true,
      },
      {
        id: 'dl-active', filename: 'video.mp4', url: 'https://example.com/video',
        path: '/Users/test/Downloads/video.mp4', state: 'progressing',
        received_bytes: 10, total_bytes: 100, exists: false,
      },
    ]);
    await flush();
    const historyItem = h.doc.querySelector('#history-list .item');
    h.push({ type: 'download', download: {
      id: 'dl-active', filename: 'video.mp4', url: 'https://example.com/video',
      path: '/Users/test/Downloads/video.mp4', state: 'progressing',
      received_bytes: 25, total_bytes: 100,
    } });
    await flush();
    expect(h.doc.querySelector('#history-list .item')).toBe(historyItem);
    expect(h.doc.querySelector('#active-list').textContent).toContain('25%');
    expect(h.api.list).toHaveBeenCalledTimes(1);
  });

  it('结束事件只重新读取一次磁盘状态，用于确认最终文件存在', async () => {
    const h = makeHarness([{
      id: 'dl-5', filename: 'done.zip', url: 'https://example.com/done',
      path: '/Users/test/Downloads/done.zip', state: 'progressing',
      received_bytes: 1, total_bytes: 2, exists: false,
    }]);
    await flush();
    h.push({ type: 'download', download: {
      id: 'dl-5', filename: 'done.zip', url: 'https://example.com/done',
      path: '/Users/test/Downloads/done.zip', state: 'completed',
      received_bytes: 2, total_bytes: 2, finished_at: new Date().toISOString(),
    } });
    await flush();
    expect(h.api.list).toHaveBeenCalledTimes(2);
  });

  it('进行中的下载可以取消，取消后重新读状态', async () => {
    const h = makeHarness([{
      id: 'dl-4', filename: 'archive.zip', url: 'https://example.com/archive',
      path: '/Users/test/Downloads/archive.zip', state: 'progressing',
      received_bytes: 2, total_bytes: 4, exists: false,
    }]);
    await flush();
    h.doc.querySelector('#active-list button').click();
    await flush();
    expect(h.api.cancel).toHaveBeenCalledWith('dl-4');
    expect(h.api.list).toHaveBeenCalledTimes(2);
  });
});
