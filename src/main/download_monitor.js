// main/download_monitor.js — the single source of truth for browser downloads.
import path from 'node:path';
import fs from 'node:fs';
import { config } from '../shared/config.js';

const MAX_RECORDS = 500;

function safeFilename(raw) {
  const name = path.basename(String(raw || 'download'))
    .replace(/[\u0000-\u001f"*/:<>?\\|]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
  if (!name || /^\.+$/.test(name)) return 'download';
  // Windows reserves these device names even when they have an extension.
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? '_' + name : name;
}

/** Reserve names in memory too: simultaneous downloads may not have created either file yet. */
function reservationKey(value) {
  const resolved = path.resolve(value);
  // Windows and the default macOS volume are case-insensitive. Reserve names
  // accordingly so concurrent downloads cannot race before either file exists.
  return process.platform === 'linux' ? resolved : resolved.toLowerCase();
}

function uniquePath(dir, name, reserved = new Set()) {
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = path.join(dir, name);
  let n = 1;
  while ((fs.existsSync(candidate) || fs.existsSync(candidate + '.crdownload') ||
      reserved.has(reservationKey(candidate))) && n < 100000) {
    candidate = path.join(dir, stem + ' (' + n + ')' + ext);
    n += 1;
  }
  return candidate;
}

function safeSource(raw) {
  const value = String(raw || '');
  try {
    const url = new URL(value);
    if (url.protocol === 'data:') return 'data:';
    if (url.protocol === 'blob:') return 'blob:' + url.origin + '/';
    url.search = '';
    url.hash = '';
    return url.href.slice(0, 2048);
  } catch {
    return value.slice(0, 2048);
  }
}

function responseHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const key = Object.keys(headers).find((entry) => entry.toLowerCase() === name.toLowerCase());
  if (!key) return '';
  const value = headers[key];
  return String(Array.isArray(value) ? (value[0] || '') : (value || ''));
}

function isAttachmentResponse(headers) {
  const disposition = responseHeader(headers, 'content-disposition')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  return disposition === 'attachment';
}

function isoNow() {
  return new Date().toISOString();
}

function cleanRecord(record) {
  const out = { ...record };
  delete out._lastPersistAt;
  return out;
}

export class DownloadMonitor {
  constructor(session, opts = {}) {
    this.session = session;
    this.defaultDir = path.resolve(opts.defaultDir || path.join(config.userDataDir, 'downloads'));
    this.historyPath = opts.historyPath || path.join(config.userDataDir, 'download-history.json');
    this._persistenceEnabled = opts.persist !== false;
    this._records = new Map();
    this._byTab = new Map();
    this._activeItems = new Map();
    this._reservedPaths = new Set();
    this._seq = 0;
    this._broadcast = opts.broadcast || (() => {});
    this._onChange = opts.onChange || (() => {});
    this._onStart = opts.onStart || null;
    this._resolveWebContents = opts.resolveWebContents || (() => null);
    this._frameAttachmentDelayMs = Number.isFinite(Number(opts.frameAttachmentDelayMs))
      ? Math.max(0, Number(opts.frameAttachmentDelayMs))
      : 250;
    this._pendingFrameAttachments = new Map();
    this._sessions = new Set();
    this._installed = false;
    this._closed = false;

    const saved = this._readHistory();
    const envDir = process.env.AI_BROWSER_DOWNLOAD_DIR;
    this.baseDir = path.resolve(opts.dir || envDir || saved.dir || this.defaultDir);
    for (const raw of saved.downloads) {
      if (!raw || typeof raw !== 'object' || !raw.id || !raw.path) continue;
      const rec = {
        ...raw,
        tab: null,
        state: raw.state === 'progressing' ? 'interrupted' : raw.state,
      };
      this._records.set(String(rec.id), rec);
      this._index(rec);
      const n = Number(String(rec.id).replace(/^dl-/, ''));
      if (Number.isFinite(n)) this._seq = Math.max(this._seq, n);
    }
    this._prune();
    this._persist();
  }

  _readHistory() {
    if (!this._persistenceEnabled) return { dir: null, downloads: [] };
    try {
      const data = JSON.parse(fs.readFileSync(this.historyPath, 'utf8'));
      return {
        dir: typeof data.dir === 'string' && data.dir ? data.dir : null,
        downloads: Array.isArray(data.downloads) ? data.downloads : [],
      };
    } catch {
      return { dir: null, downloads: [] };
    }
  }

  _persist() {
    if (this._closed || !this._persistenceEnabled) return false;
    try {
      fs.mkdirSync(path.dirname(this.historyPath), { recursive: true });
      const payload = {
        version: 1,
        dir: this.baseDir,
        downloads: Array.from(this._records.values(), cleanRecord),
      };
      const temp = this.historyPath + '.' + process.pid + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(payload), { mode: 0o600 });
      fs.renameSync(temp, this.historyPath);
      return true;
    } catch {
      return false;
    }
  }

  _index(rec) {
    if (rec.tab === null || rec.tab === undefined) return;
    const key = rec.tab;
    if (!this._byTab.has(key)) this._byTab.set(key, new Map());
    this._byTab.get(key).set(rec.id, rec);
  }

  _unindex(rec) {
    if (rec.tab === null || rec.tab === undefined) return;
    const map = this._byTab.get(rec.tab);
    if (!map) return;
    map.delete(rec.id);
    if (!map.size) this._byTab.delete(rec.tab);
  }

  _prune() {
    if (this._records.size <= MAX_RECORDS) return;
    for (const [id, rec] of this._records) {
      if (this._records.size <= MAX_RECORDS) break;
      if (rec.state === 'progressing') continue;
      this._unindex(rec);
      this._records.delete(id);
    }
  }

  _changed(rec, persist = false) {
    const snapshot = cleanRecord(rec);
    try { this._broadcast('download', snapshot); } catch {}
    try { this._onChange({ type: 'download', download: snapshot, dir: this.baseDir }); } catch {}
    if (persist) this._persist();
  }

  /** Attach to each real session; profile sessions must each receive their own hook. */
  attach(session) {
    const s = session || this.session;
    if (!s || typeof s.on !== 'function' || this._sessions.has(s)) return false;
    this._sessions.add(s);
    if (!this.session) this.session = s;
    this._installed = true;
    s.on('will-download', (_event, item, webContents) => this._onWillDownload(item, webContents));
    return true;
  }

  install() {
    return this.attach(this.session);
  }

  _frameAttachmentKey(webContentsId, url) {
    return JSON.stringify([String(webContentsId), String(url)]);
  }

  /**
   * Chromium may treat an attachment navigated inside a sub-frame as an
   * automatic download and block it when the originating user activation has
   * expired (common for sites that await work before navigating a hidden
   * iframe). Let the native request run first; if Electron does not emit its
   * normal will-download event, hand the same URL back to the owning
   * WebContents through Electron's downloadURL API.
   */
  handleSubframeAttachment(details) {
    if (!details || details.resourceType !== 'subFrame') return false;
    if (!isAttachmentResponse(details.responseHeaders)) return false;

    const url = String(details.url || '');
    let protocol = '';
    try { protocol = new URL(url).protocol; } catch {}
    if (protocol !== 'http:' && protocol !== 'https:') return false;

    let wc = null;
    try { wc = this._resolveWebContents(details.webContentsId); } catch {}
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) ||
        typeof wc.downloadURL !== 'function') return false;

    const key = this._frameAttachmentKey(details.webContentsId, url);
    const pending = {
      webContents: wc,
      url,
      referrer: String(details.referrer || ''),
      timer: null,
    };
    let queue = this._pendingFrameAttachments.get(key);
    if (!queue) this._pendingFrameAttachments.set(key, queue = []);
    queue.push(pending);

    pending.timer = setTimeout(() => {
      const current = this._pendingFrameAttachments.get(key);
      if (!current) return;
      const index = current.indexOf(pending);
      if (index < 0) return;
      current.splice(index, 1);
      if (!current.length) this._pendingFrameAttachments.delete(key);

      const owner = pending.webContents;
      if (this._closed || !owner ||
          (typeof owner.isDestroyed === 'function' && owner.isDestroyed())) return;
      try {
        const options = pending.referrer
          ? { headers: { Referer: pending.referrer } }
          : undefined;
        if (options) owner.downloadURL(pending.url, options);
        else owner.downloadURL(pending.url);
      } catch (error) {
        console.error('[download] sub-frame attachment handoff failed:',
          String(error && error.message || error).slice(0, 240));
      }
    }, this._frameAttachmentDelayMs);
    return true;
  }

  _consumeFrameAttachmentFallback(webContents, url) {
    if (!webContents || !url) return;
    const key = this._frameAttachmentKey(webContents.id, url);
    const queue = this._pendingFrameAttachments.get(key);
    if (!queue || !queue.length) return;
    const pending = queue.shift();
    clearTimeout(pending.timer);
    if (!queue.length) this._pendingFrameAttachments.delete(key);
  }

  _clearFrameAttachmentFallbacks() {
    for (const queue of this._pendingFrameAttachments.values()) {
      for (const pending of queue) clearTimeout(pending.timer);
    }
    this._pendingFrameAttachments.clear();
  }

  _onWillDownload(item, webContents) {
    if (!item || this._closed) return;
    try { this._consumeFrameAttachmentFallback(webContents || item.webContents, item.getURL()); } catch {}
    const tabId = this._tabIdOf(item, webContents);
    const id = 'dl-' + (++this._seq);
    const filename = safeFilename(item.getFilename());
    const dir = this.baseDir;
    let savePath = uniquePath(dir, filename, this._reservedPaths);
    let saveError = null;

    try {
      fs.mkdirSync(dir, { recursive: true });
      this._reservedPaths.add(reservationKey(savePath));
      item.setSavePath(savePath);
    } catch (error) {
      this._reservedPaths.delete(reservationKey(savePath));
      saveError = String(error && error.message || error);
      try { item.cancel(); } catch {}
    }

    const rec = {
      id,
      tab: tabId,
      filename,
      path: savePath,
      url: safeSource(item.getURL()),
      mime: String(item.getMimeType() || ''),
      total_bytes: Number(item.getTotalBytes()) || 0,
      received_bytes: Number(item.getReceivedBytes()) || 0,
      state: saveError ? 'interrupted' : 'progressing',
      started_at: isoNow(),
      ...(saveError ? { error: '无法保存到下载目录：' + saveError, finished_at: isoNow() } : {}),
    };
    this._records.set(id, rec);
    this._index(rec);
    if (!saveError) this._activeItems.set(id, item);
    this._prune();
    this._changed(rec, true);
    if (saveError) return;

    if (typeof this._onStart === 'function') {
      try { this._onStart(cleanRecord(rec), tabId); } catch {}
    }

    item.on('updated', (_event, state) => {
      rec.received_bytes = Number(item.getReceivedBytes()) || 0;
      rec.total_bytes = Number(item.getTotalBytes()) || 0;
      if (state === 'interrupted') rec.state = 'interrupted';
      this._changed(rec, false);
      // Push every native progress event; checkpoint disk at most once per second.
      const now = Date.now();
      if (!rec._lastPersistAt || now - rec._lastPersistAt >= 1000) {
        rec._lastPersistAt = now;
        this._persist();
      }
    });

    item.on('done', (_event, state) => {
      rec.received_bytes = Number(item.getReceivedBytes()) || 0;
      rec.total_bytes = Number(item.getTotalBytes()) || 0;
      rec.state = ['completed', 'cancelled', 'interrupted'].includes(state) ? state : 'interrupted';
      rec.finished_at = isoNow();
      if (rec.state === 'completed') {
        rec.path = item.getSavePath() || savePath;
        rec.filename = path.basename(rec.path);
      }
      this._activeItems.delete(id);
      this._reservedPaths.delete(savePath);
      this._changed(rec, false);
      this._prune();
      this._persist();
    });
  }

  _tabIdOf(item, webContents) {
    const wc = webContents || (item && item.webContents) || null;
    try {
      if (typeof this._resolveTab === 'function') {
        const tab = this._resolveTab(wc);
        if (tab !== undefined && tab !== null) return tab;
      }
    } catch {}
    return 'unknown';
  }

  list(tabId) {
    let downloads = Array.from(this._records.values());
    if (tabId !== undefined && tabId !== null) {
      downloads = downloads.filter((rec) => rec.tab === tabId);
    }
    downloads.sort((a, b) => {
      const byTime = String(b.started_at || '').localeCompare(String(a.started_at || ''));
      return byTime || Number(String(b.id).replace(/^dl-/, '')) - Number(String(a.id).replace(/^dl-/, ''));
    });
    return {
      ok: true,
      downloads: downloads.map((rec) => ({
        ...cleanRecord(rec),
        exists: Boolean(rec.path && fs.existsSync(rec.path)),
      })),
      dir: this.baseDir,
      active: downloads.filter((rec) => rec.state === 'progressing').length,
    };
  }

  hasActive(tabId) {
    const map = this._byTab.get(tabId);
    if (!map) return false;
    for (const rec of map.values()) if (rec.state === 'progressing') return true;
    return false;
  }

  activeCount() {
    let count = 0;
    for (const rec of this._records.values()) if (rec.state === 'progressing') count += 1;
    return count;
  }

  cancel(id) {
    const item = this._activeItems.get(String(id));
    if (!item) return { ok: false, error: 'download_not_active' };
    try {
      item.cancel();
      return { ok: true, id: String(id) };
    } catch (error) {
      return { ok: false, error: String(error && error.message || error) };
    }
  }

  setDirectory(directory) {
    const value = String(directory || '').trim();
    if (!value) return { ok: false, error: 'directory_required' };
    const dir = path.resolve(value);
    try {
      const stat = fs.statSync(dir);
      if (!stat.isDirectory()) return { ok: false, error: 'not_a_directory' };
      fs.accessSync(dir, fs.constants.W_OK);
    } catch (error) {
      return { ok: false, error: 'directory_not_writable', message: String(error && error.message || error) };
    }
    this.baseDir = dir;
    this._persist();
    try { this._onChange({ type: 'directory', dir }); } catch {}
    return { ok: true, dir };
  }

  hasPath(value) {
    const candidate = path.resolve(String(value || ''));
    for (const rec of this._records.values()) {
      if (rec.path && path.resolve(rec.path) === candidate) return true;
    }
    return false;
  }

  /** A closed tab must not erase download history or the downloaded file. */
  clearTab(tabId) {
    const map = this._byTab.get(tabId);
    if (!map) return;
    for (const rec of map.values()) rec.tab = null;
    this._byTab.delete(tabId);
    this._persist();
  }

  clearAll() {
    for (const rec of this._records.values()) rec.tab = null;
    this._byTab.clear();
    this._persist();
  }

  close() {
    if (this._closed) return;
    this._persist();
    this._closed = true;
    this._activeItems.clear();
    this._reservedPaths.clear();
    this._clearFrameAttachmentFallbacks();
    this._sessions.clear();
  }
}

export { uniquePath, safeFilename, safeSource };
