// tests/test_loading_page.js — 新标签页占位页（src/renderer/loading.html）
//
// 为什么这块要测：占位页是新标签页唯一的"过程中的画面"，它跑在页面视图里，
// 拿不到 require / IPC。脚本写错不会报错，只会"那条提示永远不出现" —— 用户
// 看到的就是一直转圈。2026-12-05 用户报"点百度结果打不开"，落点是 https 站点
// 443 无人听，所以这里多了一条"用 http 打开"的出路。
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'loading.html'), 'utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function make(target, extra = '') {
  const u = `/loading.html?url=${encodeURIComponent(target)}${extra}`;
  const dom = new JSDOM(HTML, { runScripts: 'dangerously', url: 'http://localhost' + u });
  return { doc: dom.window.document, window: dom.window };
}

describe('LOADING 占位页', () => {
  it('LP-1 显示目标地址（编码过的中文/查询串要还原成人能读的样子）', () => {
    const { doc } = make('https://example.com/路径?x=1&y=2');
    expect(doc.getElementById('u').textContent).toBe('https://example.com/路径?x=1&y=2');
  });

  it('LP-2 https 地址：等一会儿给出"用 http 打开"，href 是同一个站点的 http', async () => {
    const { doc } = make('https://only80.example/a?b=1', '&hint_ms=20');
    expect(doc.getElementById('alt').hidden, '一开始不该出现（多数时候只是慢）').toBe(true);
    await sleep(80);
    const alt = doc.getElementById('alt');
    expect(alt.hidden).toBe(false);
    expect(doc.getElementById('altLink').href).toBe('http://only80.example/a?b=1');
  });

  it('LP-3 http 地址没有这条路（没有更低的可降）', async () => {
    const { doc } = make('http://plain.example/', '&hint_ms=20');
    await sleep(80);
    expect(doc.getElementById('alt').hidden).toBe(true);
  });

  it('LP-4 没有目标地址（window.open("")）不报错、不显示假地址', () => {
    const dom = new JSDOM(HTML, { runScripts: 'dangerously', url: 'http://localhost/loading.html' });
    expect(dom.window.document.getElementById('u').textContent).toBe('about:blank');
    expect(dom.window.document.getElementById('alt').hidden).toBe(true);
  });
});
