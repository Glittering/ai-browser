// tests/test_download_monitor.js — 下载生命周期、路径与持久历史的回归测试。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { DownloadMonitor } from '../src/main/download_monitor.js';

function makeItem({
  url = 'https://example.com/a.csv',
  filename = 'a.csv',
  mime = 'text/csv',
  total = 100,
  webContents = null,
} = {}) {
  const handlers = { updated: [], done: [] };
  let savePath = null;
  let received = 0;
  let cancelled = false;
  return {
    webContents,
    getFilename: () => filename,
    getURL: () => url,
    getMimeType: () => mime,
    getTotalBytes: () => total,
    getReceivedBytes: () => received,
    getSavePath: () => savePath,
    setSavePath(p) { savePath = p; },
    setReceivedBytes(n) { received = n; },
    cancel() { cancelled = true; },
    wasCancelled() { return cancelled; },
    on(ev, cb) { (handlers[ev] || []).push(cb); },
    fire(ev, state) { (handlers[ev] || []).forEach((cb) => cb({}, state)); },
  };
}

function makeSession() {
  const listeners = {};
  return {
    on(ev, cb) { (listeners[ev] = listeners[ev] || []).push(cb); },
    emit(ev, ...a) { (listeners[ev] || []).forEach((cb) => cb({}, ...a)); },
    trigger(item, webContents) { this.emit('will-download', item, webContents); },
  };
}

describe('DownloadMonitor', () => {
  let root;
  let dir;
  let historyPath;
  let broadcasts;
  let session;
  let mon;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-browser-dl-'));
    dir = path.join(root, 'Downloads');
    historyPath = path.join(root, 'download-history.json');
    broadcasts = [];
    session = makeSession();
    mon = new DownloadMonitor(session, {
      dir,
      historyPath,
      broadcast: (type, data) => broadcasts.push({ type, data }),
    });
    mon.install();
  });

  afterEach(() => {
    try { mon.close(); } catch (_) {}
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  });

  it('DLM-001: 下载直接保存到选定目录，不按 tab ID 创建数字文件夹', () => {
    const item = makeItem();
    session.trigger(item, 'wc-x');
    expect(item.getSavePath()).toBe(path.join(dir, 'a.csv'));
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('DLM-002: 默认目录使用操作系统提供的 Downloads 路径', () => {
    const m = new DownloadMonitor(null, {
      defaultDir: path.join(root, 'system-downloads'),
      historyPath: path.join(root, 'fresh-history.json'),
    });
    expect(m.baseDir).toBe(path.join(root, 'system-downloads'));
  });

  it('DLM-003: 下载完成保留实际文件路径和完成状态', () => {
    const item = makeItem();
    session.trigger(item, 'wc-x');
    item.fire('done', 'completed');
    const [rec] = mon.list().downloads;
    expect(rec.state).toBe('completed');
    expect(rec.path).toBe(path.join(dir, 'a.csv'));
    expect(rec.filename).toBe('a.csv');
    expect(rec.finished_at).toBeTruthy();
  });

  it('DLM-004: progressing 更新会广播进度，完成/取消/中断状态不会混淆', () => {
    const item = makeItem();
    session.trigger(item, 'wc-x');
    item.setReceivedBytes(37);
    item.fire('updated', 'progressing');
    expect(mon.list().downloads[0]).toMatchObject({
      state: 'progressing',
      received_bytes: 37,
      total_bytes: 100,
    });
    expect(broadcasts.some((b) => b.type === 'download' && b.data.received_bytes === 37)).toBe(true);

    item.fire('done', 'completed');
    expect(mon.list().downloads[0].state).toBe('completed');

    for (const state of ['cancelled', 'interrupted']) {
      const other = makeItem({ filename: state + '.csv' });
      session.trigger(other, 'wc-x');
      other.fire('done', state);
    }
    expect(mon.list().downloads.map((r) => r.state)).toContain('cancelled');
    expect(mon.list().downloads.map((r) => r.state)).toContain('interrupted');
  });

  it('DLM-005: 并发同名下载在文件尚未落盘时也必须得到不同路径', () => {
    const a = makeItem();
    const b = makeItem();
    session.trigger(a, 'wc-a');
    session.trigger(b, 'wc-b');
    expect(a.getSavePath()).toBe(path.join(dir, 'a.csv'));
    expect(b.getSavePath()).toBe(path.join(dir, 'a (1).csv'));
  });

  it('DLM-006: 文件名中的路径成分不能逃出下载目录', () => {
    const item = makeItem({ filename: '../../etc/passwd' });
    session.trigger(item, 'wc-x');
    expect(item.getSavePath()).toBe(path.join(dir, 'passwd'));
  });

  it('DLM-007: 文件名中的控制/危险字符被替换，空文件名有兜底', () => {
    const bad = makeItem({ filename: 'a\u0000b:c*d?e"f<g>h|i.csv' });
    session.trigger(bad, 'wc-x');
    expect(path.dirname(bad.getSavePath())).toBe(dir);
    expect(path.basename(bad.getSavePath())).not.toMatch(/[\u0000-\u001f"*/:<>?\\|]/);

    const empty = makeItem({ filename: '' });
    session.trigger(empty, 'wc-x');
    expect(path.basename(empty.getSavePath())).toBe('download');
  });

  it('DLM-008: Windows 保留设备名和尾随点/空格也会规范化', () => {
    for (const filename of ['CON', 'con.txt', 'NUL.pdf', 'COM1.csv', 'LPT9']) {
      const item = makeItem({ filename });
      session.trigger(item, 'wc-x');
      expect(path.basename(item.getSavePath())).toMatch(/^_/);
    }
    for (const filename of ['trailing. ', 'name...']) {
      const item = makeItem({ filename });
      session.trigger(item, 'wc-x');
      expect(path.basename(item.getSavePath())).not.toMatch(/[. ]+$/);
    }
  });

  it('DLM-009: 多个身份 Session 共用同一下载历史，且每个 session 只安装一次', () => {
    const other = makeSession();
    expect(mon.attach(other)).toBe(true);
    expect(mon.attach(other)).toBe(false);
    other.trigger(makeItem({ filename: 'private-session.pdf' }), 'wc-private');
    expect(mon.list().downloads.map((item) => item.filename)).toContain('private-session.pdf');
  });

  it('DLM-010: 解析器按 WebContents 归属 tab；查不到仍保留全局记录', () => {
    mon._resolveTab = (wc) => (wc === 'wc-7' ? 7 : undefined);
    session.trigger(makeItem({ filename: 'a.csv' }), 'wc-7');
    session.trigger(makeItem({ filename: 'b.csv' }), 'wc-other');
    expect(mon.list(7).downloads.map((d) => d.filename)).toEqual(['a.csv']);
    expect(mon.list('unknown').downloads.map((d) => d.filename)).toEqual(['b.csv']);
    expect(mon.list().downloads).toHaveLength(2);
  });

  it('DLM-011: 解析器抛错不得让下载记录丢失', () => {
    mon._resolveTab = () => { throw new Error('boom'); };
    expect(() => session.trigger(makeItem(), 'wc-1')).not.toThrow();
    expect(mon.list('unknown').downloads).toHaveLength(1);
  });

  it('DLM-012: 关闭 tab 只解除归属，不删除历史记录', () => {
    mon._resolveTab = () => 3;
    session.trigger(makeItem(), 'wc-3');
    mon.clearTab(3);
    expect(mon.list(3).downloads).toHaveLength(0);
    expect(mon.list().downloads).toHaveLength(1);
    expect(mon.list().downloads[0].tab).toBe(null);
  });

  it('DLM-013: 历史跨应用重启持久化；上次未结束的下载恢复为 interrupted', () => {
    const item = makeItem();
    session.trigger(item, 'wc-x');
    item.setReceivedBytes(42);
    item.fire('updated', 'progressing');
    mon.close();

    const restored = new DownloadMonitor(null, { defaultDir: dir, historyPath });
    expect(restored.list().downloads).toHaveLength(1);
    expect(restored.list().downloads[0]).toMatchObject({
      filename: 'a.csv',
      received_bytes: 42,
      state: 'interrupted',
      tab: null,
    });
    restored.close();
  });

  it('DLM-014: 用户更改目录后立即生效并在下次启动继续使用', () => {
    const chosen = path.join(root, 'chosen-folder');
    fs.mkdirSync(chosen);
    expect(mon.setDirectory(chosen)).toMatchObject({ ok: true, dir: chosen });

    const item = makeItem({ filename: 'report.pdf' });
    session.trigger(item, 'wc-x');
    expect(item.getSavePath()).toBe(path.join(chosen, 'report.pdf'));

    mon.close();
    const restored = new DownloadMonitor(null, { defaultDir: dir, historyPath });
    expect(restored.baseDir).toBe(chosen);
    restored.close();
  });

  it('DLM-015: 取消只作用于仍在进行的下载', () => {
    const item = makeItem();
    session.trigger(item, 'wc-x');
    const [rec] = mon.list().downloads;
    expect(mon.cancel(rec.id)).toMatchObject({ ok: true });
    expect(item.wasCancelled()).toBe(true);
    item.fire('done', 'cancelled');
    expect(mon.cancel(rec.id)).toMatchObject({ ok: false });
  });

  it('DLM-016: 打开/显示文件只允许历史记录中的路径（即使目录以后被改了）', () => {
    const item = makeItem();
    session.trigger(item, 'wc-x');
    const [rec] = mon.list().downloads;
    expect(mon.hasPath(rec.path)).toBe(true);

    const chosen = path.join(root, 'another-folder');
    fs.mkdirSync(chosen);
    mon.setDirectory(chosen);
    expect(mon.hasPath(rec.path)).toBe(true);
    expect(mon.hasPath(path.join(root, 'private.txt'))).toBe(false);
  });

  it('DLM-017: 全局历史有上限，优先保留最新记录', () => {
    for (let i = 0; i < 520; i++) {
      const item = makeItem({ filename: 'f' + i + '.csv' });
      session.trigger(item, 'wc-x');
      item.fire('done', 'completed');
    }
    const names = mon.list().downloads.map((d) => d.filename);
    expect(names).toHaveLength(500);
    expect(names).toContain('f519.csv');
    expect(names).not.toContain('f0.csv');
  });

  it('DLM-018: install 幂等，重复 install 不会记录两份', () => {
    mon.install();
    mon.install();
    session.trigger(makeItem(), 'wc-x');
    expect(mon.list().downloads).toHaveLength(1);
  });

  it('DLM-021: 历史来源去掉签名查询参数，并避免保存 data URL 文件内容', () => {
    const signed = makeItem({ url: 'https://example.com/export.csv?token=secret#download' });
    session.trigger(signed, 'wc-x');
    expect(mon.list().downloads[0].url).toBe('https://example.com/export.csv');

    const data = makeItem({ filename: 'inline.csv', url: 'data:text/csv;base64,VE9QU0VDUkVU' });
    session.trigger(data, 'wc-x');
    expect(mon.list().downloads.find((record) => record.filename === 'inline.csv').url).toBe('data:');
  });

  it('DLM-020: 大小写不敏感的文件系统不会给并发下载分配冲突路径', () => {
    if (process.platform === 'linux') return;
    const a = makeItem({ filename: 'Report.csv' });
    const b = makeItem({ filename: 'report.csv' });
    session.trigger(a, 'wc-a');
    session.trigger(b, 'wc-b');
    expect(b.getSavePath()).not.toBe(a.getSavePath());
    expect(path.basename(b.getSavePath())).toBe('report (1).csv');
  });

  it('DLM-022: subFrame attachment 在没有原生 will-download 时回退到所属 WebContents.downloadURL', async () => {
    const url = 'https://example.com/search/down?token=short-lived';
    const webContents = {
      id: 77,
      isDestroyed: () => false,
      downloadURL: vi.fn(),
    };
    const monitor = new DownloadMonitor(session, {
      dir,
      historyPath: path.join(root, 'frame-history.json'),
      resolveWebContents: (id) => id === 77 ? webContents : null,
      frameAttachmentDelayMs: 10,
    });
    monitor.install();

    expect(monitor.handleSubframeAttachment({
      resourceType: 'subFrame',
      webContentsId: 77,
      url,
      referrer: 'https://example.com/detail',
      responseHeaders: { 'Content-Disposition': ['attachment; filename="frame.png"'] },
    })).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(webContents.downloadURL).toHaveBeenCalledTimes(1);
    expect(webContents.downloadURL).toHaveBeenCalledWith(url, {
      headers: { Referer: 'https://example.com/detail' },
    });
    monitor.close();
  });

  it('DLM-023: 如果 Chromium 已发出原生 will-download，必须取消 iframe 回退以免重复下载', async () => {
    const url = 'https://example.com/file.zip';
    const webContents = {
      id: 78,
      isDestroyed: () => false,
      downloadURL: vi.fn(),
    };
    const monitor = new DownloadMonitor(session, {
      dir,
      historyPath: path.join(root, 'native-frame-history.json'),
      resolveWebContents: (id) => id === 78 ? webContents : null,
      frameAttachmentDelayMs: 10,
    });
    monitor.install();
    monitor.handleSubframeAttachment({
      resourceType: 'subFrame',
      webContentsId: 78,
      url,
      responseHeaders: { 'content-disposition': ['attachment; filename="file.zip"'] },
    });

    const item = makeItem({ url, filename: 'file.zip', webContents });
    session.trigger(item, webContents);
    item.fire('done', 'completed');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(webContents.downloadURL).not.toHaveBeenCalled();
    monitor.close();
  });

  it('DLM-024: 普通 iframe 文档、inline 响应和非 http(s) URL 不启动下载回退', () => {
    const webContents = { id: 79, isDestroyed: () => false, downloadURL: vi.fn() };
    const monitor = new DownloadMonitor(session, {
      dir,
      historyPath: path.join(root, 'ignored-frame-history.json'),
      resolveWebContents: () => webContents,
      frameAttachmentDelayMs: 10,
    });
    expect(monitor.handleSubframeAttachment({
      resourceType: 'mainFrame',
      webContentsId: 79,
      url: 'https://example.com/main',
      responseHeaders: { 'Content-Disposition': ['attachment'] },
    })).toBe(false);
    expect(monitor.handleSubframeAttachment({
      resourceType: 'subFrame',
      webContentsId: 79,
      url: 'https://example.com/inline',
      responseHeaders: { 'Content-Disposition': ['inline'] },
    })).toBe(false);
    expect(monitor.handleSubframeAttachment({
      resourceType: 'subFrame',
      webContentsId: 79,
      url: 'data:image/png;base64,AAAA',
      responseHeaders: { 'Content-Disposition': ['attachment'] },
    })).toBe(false);
    expect(webContents.downloadURL).not.toHaveBeenCalled();
    monitor.close();
  });

  it('DLM-019: 目录不可创建时不能让主进程因下载事件而抛错', () => {
    const blocker = path.join(root, 'blocker');
    fs.writeFileSync(blocker, 'x');
    const m2 = new DownloadMonitor(session, {
      dir: path.join(blocker, 'sub'),
      historyPath: path.join(root, 'other-history.json'),
    });
    m2.install();
    const item = makeItem({ filename: 'blocked.csv' });
    expect(() => session.trigger(item)).not.toThrow();
    expect(item.wasCancelled()).toBe(true);
    expect(m2.list().downloads[0]).toMatchObject({ state: 'interrupted' });
    expect(m2.activeCount()).toBe(0);
    m2.close();
  });
});
