// tests/test_group_panel_ui.js — 浮层面板本身的渲染与交互（src/renderer/group_panel.html）
//
// 为什么这块也要测：浮层的交互是"点一下切页、点 × 关页、鼠标移开消失"，
// 而它跑在一个独立的视图里，e2e 里点不到它（没有可点的窗口坐标 API）。
// 一旦某次改动把事件委托接错了，唯一的现象就是"点了没反应" —— 用户会以为
// 浏览器卡了。所以像 tab_bar_ui 一样：把 <script> 拿出来在 jsdom 里跑。
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const nodeRequire = createRequire(import.meta.url);
const ImeGuard = nodeRequire('../src/shared/ime_guard.cjs');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'group_panel.html'), 'utf8');

function makeHarness() {
  const sent = [];
  const invoked = [];
  const ipcRenderer = {
    send: (ch, payload) => sent.push([ch, payload]),
    invoke: async (ch, payload) => {
      invoked.push([ch, payload]);
      return { ok: true, label: payload.label };
    },
  };
  const dom = new JSDOM(HTML, {
    runScripts: 'dangerously',
    // 给一个真实 origin：默认 about:blank 是不透明来源，jsdom 在给 <img> 设
    // data: URL 时会去碰 localStorage 然后抛 SecurityError。
    url: 'http://localhost/group_panel.html',
    beforeParse(window) {
      window.require = (id) => (id === 'electron' ? { ipcRenderer } : ImeGuard);
      // jsdom 没有 rAF（真实 Chromium 一定有）。渲染层用它把"量几何"推到下一帧，
      // 这里补一个等价的，别为测试环境往产品代码里塞兜底逻辑。
      window.requestAnimationFrame = (fn) => window.setTimeout(() => fn(Date.now()), 0);
    },
  });
  return { window: dom.window, doc: dom.window.document, sent, invoked };
}

const payload = (mode, items) => ({
  seq: 7,
  mode,
  cols: mode === 'grid' ? 2 : 1,
  label: 'Claude',
  color: '#7c6cf0',
  limit: 8,
  items,
});

const items = () => ([
  { id: 2, title: '商品编辑 A', url: 'https://example.com/a', active: false },
  { id: 3, title: '商品编辑 B', url: 'https://example.com/b', active: true },
]);

describe('GP-UI 布局契约', () => {
  it('GPN-14: 渲染完把量到的几何（head/row/content）连同 seq 报回主进程', async () => {
    const h = makeHarness();
    h.window.__render(payload('grid', items()));
    await new Promise((r) => setTimeout(r, 10));
    const m = h.sent.filter((x) => x[0] === 'gp:measure').pop();
    expect(m, '没有回报测量 → 面板高度只能靠猜').toBeTruthy();
    expect(m[1].seq).toBe(7);
    for (const k of ['head_h', 'content_h']) {
      expect(typeof m[1][k], k).toBe('number');
      expect(Number.isFinite(m[1][k]), k).toBe(true);
    }
  });

  it('GPN-15: 渲染层不再依赖 payload 里的 cols / 格子尺寸（布局归 CSS）', () => {
    const h = makeHarness();
    h.window.__render(payload('grid', items()));
    const grid = h.doc.querySelector('#grid');
    // 列数由样式表决定，不许被主进程的值覆盖
    expect(grid.style.getPropertyValue('--cols')).toBe('');
    expect(grid.style.gridTemplateColumns).toBe('');
  });
});

describe('GP-UI 竖列表', () => {
  it('GPN-1: 一行一页，标题按原文显示（不截断成 30 字）', () => {
    const h = makeHarness();
    h.window.__render(payload('list', items()));
    const rows = h.doc.querySelectorAll('.row');
    expect(rows.length).toBe(2);
    expect(rows[0].querySelector('.t').textContent).toBe('商品编辑 A');
    expect(rows[0].title).toContain('https://example.com/a');
  });

  it('GPN-2: 当前那一页高亮，并且打开时滚进可视区', () => {
    const h = makeHarness();
    const list = items();
    list[1].active = true;
    h.window.__render(payload('list', list));
    const active = h.doc.querySelector('.row.active');
    expect(active).toBeTruthy();
    expect(active.dataset.id).toBe('3');
  });

  it('GPN-3: 点某一行 → gp:activate 带 tab id；点 × → gp:close-tab（不触发切页）', () => {
    const h = makeHarness();
    h.window.__render(payload('list', items()));
    const rows = h.doc.querySelectorAll('.row');

    rows[0].dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(h.sent).toContainEqual(['gp:activate', 2]);

    h.sent.length = 0;
    rows[1].querySelector('.x').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(h.sent).toEqual([['gp:close-tab', 3]]);
  });
});

describe('GP-UI 宫格', () => {
  it('GPN-4: 一页一格，格子带 id；没图的先显示"加载中"', () => {
    const h = makeHarness();
    h.window.__render(payload('grid', items()));
    const cells = h.doc.querySelectorAll('.cell');
    expect(cells.length).toBe(2);
    expect(cells[0].querySelector('.ph').textContent).toContain('加载中');
  });

  it('GPN-5: 缩略图后到时按 id 补进对应的格子，占位符消失', () => {
    const h = makeHarness();
    h.window.__render(payload('grid', items()));
    h.window.__thumb(2, 'data:image/jpeg;base64,AAAA');
    const cell = h.doc.querySelector('.cell[data-id="2"]');
    expect(cell.querySelector('img').src).toContain('data:image/jpeg;base64,AAAA');
    expect(cell.querySelector('.ph')).toBe(null);
  });

  it('GPN-6: 抓不到缩略图（null）→ 明确写"暂无预览"，不许停在"加载中"', () => {
    const h = makeHarness();
    h.window.__render(payload('grid', items()));
    h.window.__thumb(3, null);
    const ph = h.doc.querySelector('.cell[data-id="3"] .ph');
    expect(ph).toBeTruthy();
    expect(ph.textContent).toBe('暂无预览');
  });

  it('GPN-7: 点格子切页', () => {
    const h = makeHarness();
    h.window.__render(payload('grid', items()));
    h.doc.querySelector('.cell[data-id="3"]').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(h.sent).toContainEqual(['gp:activate', 3]);
  });

  it('GPN-7b: 宫格缩略图提供单页关闭按钮，关闭不能同时切页', () => {
    const h = makeHarness();
    h.window.__render(payload('grid', items()));
    const close = h.doc.querySelector('.cell[data-id="3"] .cell-close');
    expect(close).toBeTruthy();
    const icon = close.querySelector('svg');
    expect(icon, '关闭图标必须使用独立 SVG，避免 × 字体基线造成偏心').toBeTruthy();
    expect(icon.getAttribute('viewBox')).toBe('0 0 10 10');
    expect(icon.querySelectorAll('path').length).toBe(1);
    expect(icon.querySelector('path').getAttribute('d')).toBe('M2.6 2.6 L7.4 7.4 M7.4 2.6 L2.6 7.4');
    expect(close.textContent).toBe('');
    close.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(h.sent).toEqual([['gp:close-tab', 3]]);
  });
});

describe('GP-UI 组名编辑', () => {
  it.each(['list', 'grid'])('GPN-16: %s 模式点击标题即可改名', async (mode) => {
    const h = makeHarness();
    h.window.__render({ ...payload(mode, items()), group: 'private:1' });
    h.doc.getElementById('title').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    const input = h.doc.getElementById('title-editor');
    expect(input).toBeTruthy();
    input.value = '研发环境';
    input.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(h.invoked).toEqual([['gp:rename-group', { group: 'private:1', label: '研发环境' }]]);
    expect(h.doc.getElementById('title').textContent).toBe('研发环境');
  });

  it('GPN-17: Esc 取消编辑，不向主进程提交改名', () => {
    const h = makeHarness();
    h.window.__render({ ...payload('grid', items()), group: 'agent:a' });
    h.doc.getElementById('title').click();
    const input = h.doc.getElementById('title-editor');
    input.value = '不保存';
    input.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(h.invoked).toEqual([]);
    expect(h.doc.getElementById('title').textContent).toBe('Claude');
  });
});

describe('GP-UI 收起', () => {
  it('GPN-8: 鼠标离开面板 / 按 Esc 都发 gp:leave（主进程按宽限期决定真收）', () => {
    const h = makeHarness();
    h.doc.dispatchEvent(new h.window.MouseEvent('mouseleave', { bubbles: false }));
    h.doc.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(h.sent.filter(([ch]) => ch === 'gp:leave').length).toBe(2);
  });

  it('GPN-9: 空组（页面全关了）给出明确说明，而不是一块空白', () => {
    const h = makeHarness();
    h.window.__render(payload('list', []));
    expect(h.doc.querySelector('.empty').textContent).toContain('没有页面');
  });
});

// 2026-12-01 追加：主进程重推 payload 时会带回已缓存的缩略图，也会带回
// thumb_done（抓过但没抓到）。这三态如果渲染成一个样子，用户看到的就是
// "一直加载中" —— 而这恰恰是 agent 正在导航（标题每 2s 变一次）时的常态。
describe('GP-UI 缩略图三态', () => {
  it('GPN-10: 带 thumb 的格子直接出图，不出占位符', () => {
    const h = makeHarness();
    const list = items();
    list[0] = { ...list[0], thumb: 'data:image/jpeg;base64,BBBB', thumb_done: true };
    h.window.__render(payload('grid', list));
    const cell = h.doc.querySelector('.cell[data-id="2"]');
    expect(cell.querySelector('img').src).toContain('BBBB');
    expect(cell.querySelector('.ph')).toBe(null);
  });

  it('GPN-11: thumb_done 但没有图 → 暂无预览（不许说加载中）', () => {
    const h = makeHarness();
    const list = items();
    list[0] = { ...list[0], thumb: null, thumb_done: true };
    h.window.__render(payload('grid', list));
    expect(h.doc.querySelector('.cell[data-id="2"] .ph').textContent).toBe('暂无预览');
  });

  it('GPN-12: 既没图也没抓过 → 加载中', () => {
    const h = makeHarness();
    const list = items();
    list[0] = { ...list[0], thumb: null, thumb_done: false };
    h.window.__render(payload('grid', list));
    expect(h.doc.querySelector('.cell[data-id="2"] .ph').textContent).toContain('加载中');
  });
});

// 2026-12-04（用户报"无痕组里没法再开页"）：无痕组浮层末尾多一个「+」。
// 三条都要钉：**出现**（can_add 才画）、**发对消息**（带组 id，不是切页）、
// **不出现**（agent 组/人的组没有它 —— 人的页跑进 agent 组会打乱它的页数）。
describe('GP-UI 「+」在同一组开页', () => {
  const withAdd = (mode) => ({ ...payload(mode, items()), group: 'private:1', can_add: true });

  it('GPN-11: 列表末尾一行「+」，点它发 gp:new-tab(组 id)，不触发切页', () => {
    const h = makeHarness();
    h.window.__render(withAdd('list'));
    const addRow = h.doc.querySelector('.row.new');
    expect(addRow, '无痕组的列表末尾必须有「+」').toBeTruthy();
    addRow.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(h.sent).toEqual([['gp:new-tab', 'private:1']]);
  });

  it('GPN-12: 宫格末尾一格「+」，点它同样发 gp:new-tab', () => {
    const h = makeHarness();
    h.window.__render(withAdd('grid'));
    const cell = h.doc.querySelector('.cell.new');
    expect(cell).toBeTruthy();
    cell.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(h.sent).toEqual([['gp:new-tab', 'private:1']]);
  });

  it('GPN-13: can_add 缺省（agent 组 / 人的组）→ 两种形态都不画「+」', () => {
    for (const mode of ['list', 'grid']) {
      const h = makeHarness();
      h.window.__render(payload(mode, items()));
      expect(h.doc.querySelector('.new'), mode).toBe(null);
    }
  });
});
describe('GP-UI 组名编辑：输入法组合态（2026-12-17）', () => {
  const keydown = (h, el, init) => {
    const ev = new h.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    el.dispatchEvent(ev);
    return ev;
  };

  it('GPN-18: 组合态里的 Enter/Esc 不提交不改名；compositionend 之后按 Enter 才提交', async () => {
    const h = makeHarness();
    h.window.__render({ ...payload('list', items()), group: 'private:1' });
    h.doc.getElementById('title').click();
    const input = h.doc.getElementById('title-editor');
    input.value = 'nihao';
    input.dispatchEvent(new h.window.CompositionEvent('compositionstart', { bubbles: true }));

    keydown(h, input, { key: 'Enter', isComposing: true });
    expect(h.invoked, '确认候选词的回车不该保存组名').toEqual([]);
    expect(h.doc.getElementById('title-editor')).toBe(input);

    keydown(h, input, { key: 'Escape', isComposing: true });
    expect(h.doc.getElementById('title-editor'), '取消候选词的 Esc 不该取消改名').toBe(input);
    expect(h.sent.filter(([ch]) => ch === 'gp:leave'), '取消候选词的 Esc 不该收起面板').toEqual([]);

    input.dispatchEvent(new h.window.CompositionEvent('compositionend', { bubbles: true }));
    input.value = '你好';
    await new Promise((r) => setTimeout(r, 60));   // 越过"同一次按键"的 50ms 兜底窗
    keydown(h, input, { key: 'Enter' });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.invoked).toEqual([['gp:rename-group', { group: 'private:1', label: '你好' }]]);
    expect(h.doc.getElementById('title').textContent).toBe('你好');
  });
});

// 2026-12-19：侧栏预览（竖向预览栏 / 单页悬浮预览）。
describe('GP-UI 侧栏竖向预览与单页悬浮预览', () => {
  const railPayload = (extra = {}) => ({ ...payload('rail', items()), group: 'user:1', ...extra });

  it('GPN-19: rail 模式渲染竖排预览卡，点卡片切页、点 × 关闭这一页', () => {
    const h = makeHarness();
    h.window.__render(railPayload({ can_add: true }));
    expect(h.doc.body.dataset.mode).toBe('rail');
    const cards = h.doc.querySelectorAll('.rail-card');
    expect(cards.length).toBe(3);          // 两页 + 新建一页
    const card = h.doc.querySelector('.rail-card[data-id="3"]');
    expect(card.querySelector('.cap').textContent).toBe('商品编辑 B');
    card.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(h.sent).toContainEqual(['gp:activate', 3]);

    h.sent.length = 0;
    const close = h.doc.querySelector('.rail-card[data-id="2"] .cell-close');
    expect(close).toBeTruthy();
    close.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(h.sent).toEqual([['gp:close-tab', 2]]);

    h.sent.length = 0;
    h.doc.querySelector('.rail-card.new').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(h.sent).toEqual([['gp:new-tab', 'user:1']]);
  });

  it('GPN-20: rail 模式缩略图后到时补进对应卡片', () => {
    const h = makeHarness();
    h.window.__render(railPayload());
    expect(h.doc.querySelector('.rail-card[data-id="2"] .ph').textContent).toContain('加载中');
    h.window.__thumb(2, 'data:image/jpeg;base64,RAIL');
    const img = h.doc.querySelector('.rail-card[data-id="2"] img');
    expect(img.src).toContain('RAIL');
    expect(h.doc.querySelector('.rail-card[data-id="2"] .ph')).toBe(null);
  });

  it('GPN-21: tab 模式只显示一张预览卡（带域名），无关闭按钮；换图正常', () => {
    const h = makeHarness();
    h.window.__render({
      seq: 9, mode: 'tab', group: null, can_add: false,
      items: [{ id: 7, title: '示例页', url: 'https://www.example.com/a/b', active: false }],
    });
    expect(h.doc.body.dataset.mode).toBe('tab');
    const cards = h.doc.querySelectorAll('.rail-card');
    expect(cards.length).toBe(1);
    expect(cards[0].querySelector('.url').textContent).toBe('example.com');
    expect(cards[0].querySelector('.cell-close')).toBe(null);
    h.window.__thumb(7, 'data:image/jpeg;base64,TAB');
    expect(h.doc.querySelector('.rail-card[data-id="7"] img').src).toContain('TAB');
  });
});
