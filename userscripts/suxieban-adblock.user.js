// ==UserScript==
// @name         Suxieban Ad Block (site-specific)
// @namespace    https://www.suxieban.com/
// @version      1.0.0
// @description  Hide Suxieban's Google AdSense slots/frames without touching the drawing UI.
// @match        https://www.suxieban.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const KEY = '__SUXIEBAN_ADBLOCK__';
  if (window[KEY]?.installed) return;

  const AD_SELECTOR = [
    '.divAds',
    'ins.adsbygoogle',
    'ins.adsbygoogle-noablate',
    'iframe[id^="aswift_"]',
    'iframe[src*="googleads.g.doubleclick.net"]',
    'iframe[src*="googlesyndication.com"]',
    'iframe[src*="fundingchoicesmessages.google.com"]',
    'iframe[src*="doubleclick.net"]',
    'script[src*="pagead2.googlesyndication.com"]',
  ].join(',');

  const STYLE_ID = 'suxieban-adblock-style';
  const stats = {
    installed: true,
    scans: 0,
    hidden: 0,
    removed: 0,
    adOnlyColumns: 0,
    lastScanAt: 0,
  };

  const css = [
    '.divAds,',
    'ins.adsbygoogle,',
    'ins.adsbygoogle-noablate,',
    'iframe[id^="aswift_"],',
    'iframe[src*="googleads.g.doubleclick.net"],',
    'iframe[src*="googlesyndication.com"],',
    'iframe[src*="fundingchoicesmessages.google.com"],',
    'iframe[src*="doubleclick.net"]',
    '{ display:none !important; visibility:hidden !important; width:0 !important; height:0 !important; min-width:0 !important; min-height:0 !important; }',
    '[data-suxieban-adblocked="column"] { display:none !important; }',
  ].join('\n');

  function ensureStyle() {
    if (!document.documentElement || document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  function isAdOnlyColumn(slot) {
    const column = slot.closest('.col-sm-5, .col-sm-4, .col-md-4, .col-md-5');
    if (!column) return false;

    // Only collapse a column when removing its ad leaves no text or usable UI.
    const clone = column.cloneNode(true);
    clone.querySelectorAll(AD_SELECTOR).forEach((node) => node.remove());
    clone.querySelectorAll('[data-suxieban-adblocked]').forEach((node) => node.remove());
    const hasUsableControl = !!clone.querySelector(
      'button,a[href],input,select,textarea,canvas,video,audio,[role="button"],[contenteditable="true"]'
    );
    const hasVisibleText = !!(clone.textContent || '').replace(/\s+/g, '').trim();
    const hasNonAdMedia = !!clone.querySelector('img,svg,object,embed');
    return !hasUsableControl && !hasVisibleText && !hasNonAdMedia;
  }

  function hideNode(node) {
    if (!(node instanceof Element)) return;
    if (!node.matches(AD_SELECTOR)) return;

    // Prefer hiding the known slot. Remove only ad network frames/scripts;
    // never remove site application scripts or canvas elements.
    if (node.matches('.divAds, ins.adsbygoogle, ins.adsbygoogle-noablate')) {
      if (!node.hasAttribute('data-suxieban-adblocked')) stats.hidden++;
      node.setAttribute('data-suxieban-adblocked', 'slot');
      node.style.setProperty('display', 'none', 'important');

      if (node.matches('.divAds') && isAdOnlyColumn(node)) {
        const column = node.closest('.col-sm-5, .col-sm-4, .col-md-4, .col-md-5');
        if (column && column.getAttribute('data-suxieban-adblocked') !== 'column') {
          column.setAttribute('data-suxieban-adblocked', 'column');
          stats.adOnlyColumns++;
        }
      }
      return;
    }

    if (!node.hasAttribute('data-suxieban-adblocked')) stats.removed++;
    node.remove();
  }

  function scan(root = document) {
    stats.scans++;
    stats.lastScanAt = Date.now();
    ensureStyle();
    if (root instanceof Element && root.matches(AD_SELECTOR)) hideNode(root);
    if (root.querySelectorAll) root.querySelectorAll(AD_SELECTOR).forEach(hideNode);
  }

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        scan(node);
      }
    }
  });

  function start() {
    ensureStyle();
    scan(document);
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  const api = {
    ...stats,
    scan,
    getStats() {
      return {
        installed: true,
        scans: stats.scans,
        hidden: stats.hidden,
        removed: stats.removed,
        adOnlyColumns: stats.adOnlyColumns,
        lastScanAt: stats.lastScanAt,
        remainingAdNodes: document.querySelectorAll(AD_SELECTOR).length,
        visibleAdSlots: [...document.querySelectorAll('.divAds, ins.adsbygoogle, ins.adsbygoogle-noablate')]
          .filter((e) => {
            const r = e.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && getComputedStyle(e).display !== 'none';
          }).length,
        canvasCount: document.querySelectorAll('canvas').length,
      };
    },
    disconnect() {
      observer.disconnect();
      document.getElementById(STYLE_ID)?.remove();
      document.querySelectorAll('[data-suxieban-adblocked]').forEach((e) => {
        e.removeAttribute('data-suxieban-adblocked');
        e.style.removeProperty('display');
      });
      delete window[KEY];
      return true;
    },
  };

  Object.defineProperty(window, KEY, {
    configurable: true,
    value: api,
  });

  if (document.documentElement) start();
  else {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  }
})();
