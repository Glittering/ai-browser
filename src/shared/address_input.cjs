// shared/address_input.cjs — 地址栏输入解析（纯函数，不碰 Electron）。
//
// 规则：像网址就直接跳转；否则当搜索词交给百度搜索。
// 判据只此一份，index.js 的 nav:go 与单测共用。
'use strict';

const BAIDU_SEARCH_URL = 'https://www.baidu.com/s?wd=';
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const SPECIAL_SCHEME_RE = /^(about|file|data|view-source|chrome|edge):/i;
const LOCALHOST_RE = /^localhost(?::\d+)?(?:[/?#].*)?$/i;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:[/?#].*)?$/;
const IPV6_RE = /^\[[0-9a-f:]+\](?::\d+)?(?:[/?#].*)?$/i;
const HOSTNAME_RE = /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:[\p{L}]{2,}|xn--[a-z0-9-]{2,})(?::\d+)?(?:[/?#].*)?$/iu;

function isUrlInput(s) {
  if (URL_SCHEME_RE.test(s)) return true;
  if (SPECIAL_SCHEME_RE.test(s)) return true;
  if (/\s/.test(s)) return false;
  if (LOCALHOST_RE.test(s)) return true;
  if (IPV4_RE.test(s)) return true;
  if (IPV6_RE.test(s)) return true;
  return HOSTNAME_RE.test(s);
}

/**
 * @param {string} input 地址栏里人输入的内容
 * @returns {string|null} 可加载的 URL；空输入返回 null
 */
function normalizeUrlInput(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  if (!isUrlInput(s)) return BAIDU_SEARCH_URL + encodeURIComponent(s);
  if (URL_SCHEME_RE.test(s)) return s;
  if (SPECIAL_SCHEME_RE.test(s)) return s;
  if (LOCALHOST_RE.test(s) || IPV4_RE.test(s) || IPV6_RE.test(s)) return 'http://' + s;
  return 'https://' + s;
}

module.exports = { normalizeUrlInput, isUrlInput, BAIDU_SEARCH_URL };
