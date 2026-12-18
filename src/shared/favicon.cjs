'use strict';

// 站点图标的唯一入口：只收 http/https 与内联位图，其他一律丢弃。
const MAX_FAVICON_LEN = 4096;

function normalizeFavicon(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > MAX_FAVICON_LEN) return '';
  if (/^data:image\/(png|jpe?g|gif|webp|ico|x-icon|svg\+xml)[;,]/i.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  } catch (_) { /* 非法地址按无图标处理 */ }
  return '';
}

module.exports = { normalizeFavicon, MAX_FAVICON_LEN };
