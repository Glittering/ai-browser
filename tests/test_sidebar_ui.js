// tests/test_sidebar_ui.js — 侧栏标签页分段的交互回归（src/renderer/sidebar.html）
//
// 侧栏标签页与书签共用同一份 HTML：这里钉住侧栏自己那套新增交互 ——
// 新建标签/新建标签组、关闭单页/整组、组收起展开（持久化）、点击组头打开标签组大页面、
// 悬停任意标签请求单页预览、以及面板状态回推时的高亮/避让。
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'sidebar.html'), 'utf8');

const TABS = [
  { id: 1, title: '首页', url: 'https://example.com/', group: 'human', active: false },
  { id: 2, title: '组页 A', url: 'https://example.com/a', group: 'user:1', group_label: '标签组 1', group_color: '#7c6cf0', active: true },
  { id: 3, title: '组页 B', url: 'https://example.com/b', group: 'user:1', group_label: '标签组 1', group_color: '#7c6cf0', active: false },
  { id: 4, title: '无痕页', url: 'https://example.com/p', group: 'private:1', group_label: '无痕 1', group_color: '#8f8f96', active: false },
];

function makeHarness(tabs = TABS) {
  const sent = [];
  const invoked = [];
  const handlers = {};
  let currentTabs = tabs;
  const ipcRenderer = {
    send: (ch, payload) => sent.push([ch, payload]),
    invoke: async (ch) => {
      invoked.push(ch);
      if (ch === 'tab:list') return currentTabs;
      if (ch === 'bookmarks:list') return { bookmarks: [], activeUrl: '', bookmarked: false };
      return null;
    },
    on: (ch, fn) => { handlers[ch] = fn; },
  };
  const dom = new JSDOM(HTML, {
    runScripts: 'dangerously',
    url: 'http://localhost/sidebar.html',
    beforeParse(window) {
      window.require = (id) => (id === 'electron' ? { ipcRenderer } : null);
    },
  });
  return {
    dom, window: dom.window, doc: dom.window.document, sent, invoked, handlers,
    setTabs: (next) => { currentTabs = next; },
  };
}

const flush = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const click = (h, el) => el.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));

describe('侧栏标签页：结构、动作与标签组入口', () => {
  it('SB-1 渲染人的页与标签组：组头有折叠键/组名/页数/关闭键，每页有独立关闭键', async () => {
    const h = makeHarness();
    await flush(0);
    expect(h.doc.querySelector('.side-item[data-id="1"]')).toBeTruthy();
    const box = h.doc.querySelector('.side-gbox[data-group="user:1"]');
    expect(box).toBeTruthy();
    expect(box.querySelector('.side-ghead .side-collapse')).toBeTruthy();
    expect(box.querySelector('.side-ghead .g-label').textContent).toBe('标签组 1');
    expect(box.querySelector('.side-ghead .side-x').dataset.group).toBe('user:1');
    expect(box.querySelectorAll('.side-item').length).toBe(2);
    expect(h.doc.querySelector('.side-item[data-id="2"] .side-x').dataset.id).toBe('2');
    // 动作按钮只在「标签页」分段出现
    const actions = h.doc.getElementById('sideActions');
    expect(actions.hidden).toBe(true);
    click(h, h.doc.querySelector('#sideSeg button[data-side="tabs"]'));
    expect(actions.hidden).toBe(false);
    expect(h.doc.getElementById('sideTabs').hidden).toBe(false);
  });

  it('SB-2 新建标签 / 新建标签组 → 发 tab:new / group:new', async () => {
    const h = makeHarness();
    await flush(0);
    click(h, h.doc.querySelector('#sideSeg button[data-side="tabs"]'));
    click(h, h.doc.getElementById('sideNewTab'));
    click(h, h.doc.getElementById('sideNewGroup'));
    expect(h.sent).toContainEqual(['tab:new', undefined]);
    expect(h.sent).toContainEqual(['group:new', undefined]);
  });

  it('SB-3 关闭单页 / 关闭整组 / 点击组头开右侧预览栏（互不误触发）', async () => {
    const h = makeHarness();
    await flush(0);
    click(h, h.doc.querySelector('.side-item[data-id="1"] .side-x'));
    expect(h.sent).toContainEqual(['tab:close', 1]);
    expect(h.sent.some(([ch]) => ch === 'tab:activate')).toBe(false);

    h.sent.length = 0;
    click(h, h.doc.querySelector('.side-gbox[data-group="user:1"] .side-ghead .side-x'));
    expect(h.sent).toContainEqual(['group:close', 'user:1']);

    h.sent.length = 0;
    click(h, h.doc.querySelector('.side-gbox[data-group="user:1"] .side-ghead .g-label'));
    expect(h.sent).toEqual([['group:page', { group: 'user:1' }]]);
  });

  it('SB-4 组收起/展开：切换 is-collapsed 并写入 localStorage，刷新后仍保持', async () => {
    const h = makeHarness();
    await flush(0);
    const box = h.doc.querySelector('.side-gbox[data-group="user:1"]');
    const btn = box.querySelector('.side-collapse');
    click(h, btn);
    expect(box.classList.contains('is-collapsed')).toBe(true);
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(JSON.parse(h.window.localStorage.getItem('bf:sidebar:collapsed'))).toContain('user:1');
    // 主进程刷新列表后重新渲染：折叠状态从本地偏好恢复
    h.handlers['sidebar:refresh']({});
    await flush(0);
    const box2 = h.doc.querySelector('.side-gbox[data-group="user:1"]');
    expect(box2.classList.contains('is-collapsed')).toBe(true);
    click(h, box2.querySelector('.side-collapse'));
    expect(box2.classList.contains('is-collapsed')).toBe(false);
    expect(JSON.parse(h.window.localStorage.getItem('bf:sidebar:collapsed'))).not.toContain('user:1');
  });
});

describe('侧栏标签页：悬浮预览与面板状态', () => {
  it('SB-5 悬停标签 150ms 后请求单页预览，移开后收起；点击关闭键不请求预览', async () => {
    const h = makeHarness();
    await flush(0);
    const item = h.doc.querySelector('.side-item[data-id="2"]');
    item.dispatchEvent(new h.window.MouseEvent('mouseover', { bubbles: true }));
    await flush(170);
    expect(h.sent).toContainEqual(['sidebar:tab-preview', { tab: 2, anchorTop: 0 }]);

    h.sent.length = 0;
    item.dispatchEvent(new h.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: h.doc.body }));
    expect(h.sent).toContainEqual(['sidebar:tab-preview', { tab: null }]);

    h.sent.length = 0;
    const close = item.querySelector('.side-x');
    close.dispatchEvent(new h.window.MouseEvent('mouseover', { bubbles: true }));
    await flush(170);
    expect(h.sent.filter(([ch]) => ch === 'sidebar:tab-preview')).toEqual([]);
  });

  it('SB-6 组页面开着时高亮对应组，单页悬停预览照常工作（不能被页面抑制）', async () => {
    const h = makeHarness();
    await flush(0);
    h.handlers['sidebar:panel-state']({}, { open: null, mode: 'list', tab: null, page: 'user:1' });
    const box = h.doc.querySelector('.side-gbox[data-group="user:1"]');
    expect(box.classList.contains('is-page-open')).toBe(true);
    expect(h.doc.querySelector('.side-gbox[data-group="private:1"]').classList.contains('is-page-open')).toBe(false);

    // 页面开着时悬停侧栏标签，仍必须请求单页预览（用户报的 bug）
    h.sent.length = 0;
    h.doc.querySelector('.side-item[data-id="3"]')
      .dispatchEvent(new h.window.MouseEvent('mouseover', { bubbles: true }));
    await flush(170);
    expect(h.sent.filter(([ch]) => ch === 'sidebar:tab-preview').length).toBe(1);
    expect(h.sent.some(([ch, p]) => ch === 'sidebar:tab-preview' && p.tab === 3)).toBe(true);

    // 再推一次 state 也不该把已显示的预览收掉
    h.handlers['sidebar:panel-state']({}, { open: null, mode: 'list', tab: null, page: 'user:1' });
    expect(h.sent.some(([ch, p]) => ch === 'sidebar:tab-preview' && p.tab === null)).toBe(false);

    // 页面关掉后高亮清除
    h.handlers['sidebar:panel-state']({}, { open: null, mode: 'list', tab: null, page: null });
    expect(box.classList.contains('is-page-open')).toBe(false);
  });
});
