'use strict';

const faviconUtil = require('./favicon.cjs');

// 收藏夹的纯逻辑：不碰磁盘、不碰 Electron。
// 身份只认规范化后的 http/https 地址：同一条地址加不加 #hash 是同一页。
const MAX_BOOKMARKS = 500;
const MAX_TITLE = 200;

function canonicalUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    u.hash = '';
    return u.href;
  } catch (_) {
    return '';
  }
}

function normalizeTitle(raw, url) {
  const s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (s) return s.slice(0, MAX_TITLE);
  try {
    const u = new URL(url);
    return (u.hostname || u.href).replace(/^www\./, '').slice(0, MAX_TITLE);
  } catch (_) {
    return url.slice(0, MAX_TITLE);
  }
}

function sanitize(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const url = canonicalUrl(item.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const addedAt = Number(item.addedAt);
    const favicon = faviconUtil.normalizeFavicon(item.favicon);
    out.push({
      url,
      title: normalizeTitle(item.title, url),
      addedAt: Number.isFinite(addedAt) && addedAt > 0 ? addedAt : 0,
      ...(favicon ? { favicon } : {}),
    });
    if (out.length >= MAX_BOOKMARKS) break;
  }
  return out;
}

function has(list, raw) {
  const url = canonicalUrl(raw);
  if (!url || !Array.isArray(list)) return false;
  return list.some((item) => item && item.url === url);
}

function toggle(list, page, now) {
  const current = sanitize(list);
  const url = canonicalUrl(page && page.url);
  if (!url) return { list: current, changed: false, added: false, bookmark: null };
  const existing = current.find((item) => item.url === url);
  if (existing) {
    return {
      list: current.filter((item) => item.url !== url),
      changed: true,
      added: false,
      bookmark: null,
    };
  }
  const favicon = faviconUtil.normalizeFavicon(page && page.favicon);
  const bookmark = {
    url,
    title: normalizeTitle(page && page.title, url),
    addedAt: Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now(),
    ...(favicon ? { favicon } : {}),
  };
  const next = [bookmark, ...current].slice(0, MAX_BOOKMARKS);
  return { list: next, changed: true, added: true, bookmark };
}

function remove(list, raw) {
  const current = sanitize(list);
  const url = canonicalUrl(raw);
  if (!url) return { list: current, changed: false };
  const next = current.filter((item) => item.url !== url);
  return { list: next, changed: next.length !== current.length };
}

module.exports = {
  MAX_BOOKMARKS,
  canonicalUrl,
  normalizeTitle,
  sanitize,
  has,
  toggle,
  remove,
};
