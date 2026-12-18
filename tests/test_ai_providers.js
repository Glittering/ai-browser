// tests/test_ai_providers.js — 地址栏 AI 搜索：平台定义、默认值持久化、页面注入脚本与自动发送编排。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createAiStore } from '../src/main/ai_store.js';
import { askAi } from '../src/main/ai_ask.js';

const nodeRequire = createRequire(import.meta.url);
const ai = nodeRequire('../src/shared/ai_providers.cjs');

function patchRect(el, w = 100, h = 30) {
  el.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: w, height: h, right: w, bottom: h });
}

function mkProvider(id) {
  return ai.getAiProvider(id);
}

function makeFakePage({ url, statuses, tabId = 1, cookies }) {
  let idx = 0;
  const calls = { navigate: [], eval: [], input: [], typed: [], focus: 0 };
  const wc = {
    getURL: () => url,
    isDestroyed: () => false,
    focus: () => { calls.focus++; },
    executeJavaScript: async (js) => {
      calls.eval.push(js);
      return statuses[Math.min(idx++, statuses.length - 1)];
    },
    insertText: (text) => calls.typed.push(text),
    sendInputEvent: (ev) => calls.input.push(ev),
  };
  if (Array.isArray(cookies)) {
    wc.session = { cookies: { get: async () => cookies } };
  }
  const pageManager = {
    activeTab: tabId,
    tabs: new Map([[tabId, { webContents: wc }]]),
    navigate: async (u, tid) => {
      calls.navigate.push([u, tid]);
      return { ok: true };
    },
  };
  return { pageManager, wc, calls };
}

describe('AI 搜索平台定义', () => {
  it('AI-1 只支持 DeepSeek 与豆包，默认 DeepSeek', () => {
    expect(ai.DEFAULT_AI_ID).toBe('deepseek');
    const list = ai.listAiProviders();
    expect(list.map((p) => p.id).sort()).toEqual(['deepseek', 'doubao']);
    const ds = ai.getAiProvider('deepseek');
    expect(ds.name).toBe('DeepSeek');
    expect(ds.chatUrl).toBe('https://chat.deepseek.com/');
    expect(ds.icon).toContain('<img');
    expect(ds.icon).toContain('assets/ai-deepseek.svg');
    expect(ds.color).toMatch(/^#/);
    const db = ai.getAiProvider('doubao');
    expect(db.name).toBe('豆包');
    expect(db.chatUrl).toBe('https://www.doubao.com/chat/');
    expect(db.icon).toContain('<img');
    expect(db.icon).toContain('assets/ai-doubao.png');
    const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    expect(fs.existsSync(path.join(ROOT, 'src', 'renderer', 'assets', 'ai-deepseek.svg'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'src', 'renderer', 'assets', 'ai-doubao.png'))).toBe(true);
  });

  it('AI-2 非法 id 回退默认，大小写不敏感', () => {
    expect(ai.normalizeAiId('')).toBe('deepseek');
    expect(ai.normalizeAiId('chatgpt')).toBe('deepseek');
    expect(ai.normalizeAiId('DeepSeek')).toBe('deepseek');
    expect(ai.normalizeAiId('DOUBAO')).toBe('doubao');
    expect(ai.getAiProvider('kimi')).toBeNull();
  });
});

describe('默认平台持久化', () => {
  it('AI-3 切换默认写入磁盘，重启后恢复；非法 id 不覆盖已有默认', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-store-'));
    try {
      const file = path.join(dir, 'ai_default.json');
      const s1 = createAiStore(file);
      expect(s1.getDefault()).toBe('deepseek');
      expect(s1.setDefault('doubao')).toBe('doubao');
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).default).toBe('doubao');

      const s2 = createAiStore(file);
      expect(s2.getDefault()).toBe('doubao');
      expect(s2.setDefault('not-a-provider')).toBe('doubao');
      expect(s2.getDefault()).toBe('doubao');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AI-4 文件缺失或损坏时退回 DeepSeek', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-store-'));
    try {
      const file = path.join(dir, 'ai_default.json');
      expect(createAiStore(file).getDefault()).toBe('deepseek');
      fs.writeFileSync(file, '{bad json', 'utf8');
      expect(createAiStore(file).getDefault()).toBe('deepseek');
      fs.writeFileSync(file, JSON.stringify({ default: 'unknown' }), 'utf8');
      expect(createAiStore(file).getDefault()).toBe('deepseek');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('页面注入脚本', () => {
  it('AI-5 textarea 填值后等按钮可用再点击（幂等，不重复填）', () => {
    const dom = new JSDOM(
      '<textarea id="chat-input"></textarea><button id="flow-end-msg-send" disabled aria-disabled="true">发送</button>',
      { url: 'https://www.doubao.com/chat/', runScripts: 'dangerously' }
    );
    const { window } = dom;
    const ta = window.document.querySelector('textarea');
    const btn = window.document.querySelector('button');
    patchRect(ta);
    patchRect(btn);
    const script = ai.buildAutoSendScript('doubao', '你好，帮我总结一下');

    const r1 = window.eval(script);
    expect(r1).toBe('filled');
    expect(ta.value).toBe('你好，帮我总结一下');

    let clicked = 0;
    btn.addEventListener('click', () => { clicked++; });
    expect(window.eval(script)).toBe('filled'); // 按钮仍禁用：继续等

    btn.disabled = false;
    btn.setAttribute('aria-disabled', 'false');
    expect(window.eval(script)).toBe('filled'); // 刚启用先稳定一下
    expect(clicked).toBe(0);
    const key = 'doubao\u0000你好，帮我总结一下';
    window.__aiBrowserAsk[key].armedAt = Date.now() - 500;
    // 返回按钮中心坐标，由主进程发可信鼠标点击，不在页面内 element.click()
    expect(window.eval(script)).toBe('click:50,15');
    expect(clicked).toBe(0);
    expect(ta.value).toBe('你好，帮我总结一下'); // 没有二次填值
  });

  it('AI-6 contenteditable（ProseMirror 类）优先页内插入；不支持 execCommand 时交主进程可信输入', () => {
    const dom = new JSDOM(
      '<div contenteditable="true" class="ProseMirror"><p><br></p></div>',
      { url: 'https://www.doubao.com/chat/', runScripts: 'dangerously' }
    );
    const { window } = dom;
    const ed = window.document.querySelector('[contenteditable="true"]');
    patchRect(ed);
    window.document.execCommand = (cmd, ui, val) => { ed.textContent = val; return true; };
    expect(window.eval(ai.buildAutoSendScript('doubao', '写一段介绍'))).toBe('filled');
    expect(ed.innerHTML).toContain('写一段介绍');

    const dom2 = new JSDOM(
      '<div contenteditable="true" class="ProseMirror"><p><br></p></div>',
      { url: 'https://www.doubao.com/chat/', runScripts: 'dangerously' }
    );
    const ed2 = dom2.window.document.querySelector('[contenteditable="true"]');
    patchRect(ed2);
    dom2.window.document.execCommand = () => false;
    expect(dom2.window.eval(ai.buildAutoSendScript('doubao', '写一段介绍'))).toBe('need_type');
  });

  it('AI-7 登录页返回 login_required', () => {
    const dom = new JSDOM('<input type="password"><button>登录</button>', {
      url: 'https://chat.deepseek.com/sign_in',
      runScripts: 'dangerously',
    });
    const { window } = dom;
    patchRect(window.document.querySelector('input'));
    expect(window.eval(ai.buildAutoSendScript('deepseek', '你好'))).toBe('login_required');

    const dom2 = new JSDOM('<div>请登录</div>', { url: 'https://chat.deepseek.com/sign_in', runScripts: 'dangerously' });
    expect(dom2.window.eval(ai.buildAutoSendScript('deepseek', '你好'))).toBe('login_required');
  });

  it('AI-15 豆包未登录：识别登录入口并点开扫码登录框，返回 login_required 且不填内容', () => {
    const dom = new JSDOM(
      '<textarea placeholder="发消息..."></textarea>' +
      '<button class="dbd-button login-btn-header-CTKsn1">登录</button><div class="qrcode-DeN5Ny"></div>',
      { url: 'https://www.doubao.com/chat/', runScripts: 'dangerously' }
    );
    const { window } = dom;
    const ta = window.document.querySelector('textarea');
    const btn = window.document.querySelector('button');
    const qr = window.document.querySelector('.qrcode-DeN5Ny');
    patchRect(ta);
    patchRect(btn);
    let clicked = 0;
    btn.addEventListener('click', () => { clicked++; });
    const script = ai.buildAutoSendScript('doubao', '你好');
    expect(window.eval(script)).toBe('login_required');
    expect(clicked).toBe(1);
    expect(ta.value).toBe(''); // 未登录不能先把内容填进去再让发送失败

    // 登录扫码框已经打开时不重复点按钮
    patchRect(qr);
    expect(window.eval(script)).toBe('login_required');
    expect(clicked).toBe(1);

    // 类名变了也能靠文本「登录」兜底识别
    const dom2 = new JSDOM(
      '<textarea placeholder="发消息..."></textarea><button>登录</button>',
      { url: 'https://www.doubao.com/chat/', runScripts: 'dangerously' }
    );
    const ta2 = dom2.window.document.querySelector('textarea');
    const btn2 = dom2.window.document.querySelector('button');
    patchRect(ta2);
    patchRect(btn2);
    let clicked2 = 0;
    btn2.addEventListener('click', () => { clicked2++; });
    expect(dom2.window.eval(script)).toBe('login_required');
    expect(clicked2).toBe(1);
  });

  it('AI-16 豆包登录提示明确告知扫码，DeepSeek 提示保持原意', () => {
    expect(ai.getAiProvider('doubao').loginTip).toContain('扫码');
    expect(ai.getAiProvider('deepseek').loginTip).toContain('DeepSeek');
  });

  it('AI-18 loginOnly 模式只等登录入口：点开登录按钮，扫码框出现才返回 login_required，否则 waiting 不填内容', () => {
    const dom = new JSDOM(
      '<textarea placeholder="发消息..."></textarea><button class="login-btn-header-X">登录</button>',
      { url: 'https://www.doubao.com/chat/', runScripts: 'dangerously' }
    );
    const { window } = dom;
    const ta = window.document.querySelector('textarea');
    const btn = window.document.querySelector('button');
    patchRect(ta); patchRect(btn);
    let clicked = 0;
    btn.addEventListener('click', () => {
      clicked++;
      if (clicked === 1) return; // 首次点击页面还没挂载完，没弹出扫码框
      const qr = window.document.createElement('div');
      qr.className = 'qrcode-DeN5Ny';
      window.document.body.appendChild(qr);
      patchRect(qr);
    });
    expect(window.eval(ai.buildAutoSendScript('doubao', '内容', { loginOnly: true }))).toBe('login_clicked');
    expect(window.eval(ai.buildAutoSendScript('doubao', '内容', { loginOnly: true }))).toBe('login_required');
    expect(clicked).toBe(2);
    expect(ta.value).toBe('');
    // 扫码框已打开时不再重复点
    expect(window.eval(ai.buildAutoSendScript('doubao', '内容', { loginOnly: true }))).toBe('login_required');
    expect(clicked).toBe(2);

    const dom2 = new JSDOM('<textarea placeholder="发消息..."></textarea><div>加载中</div>', {
      url: 'https://www.doubao.com/chat/',
      runScripts: 'dangerously',
    });
    const ta2 = dom2.window.document.querySelector('textarea');
    patchRect(ta2);
    expect(dom2.window.eval(ai.buildAutoSendScript('doubao', '内容', { loginOnly: true }))).toBe('waiting');
    expect(ta2.value).toBe('');
  });

  it('AI-8 找不到输入框返回 waiting；找不到发送按钮超时后提示按回车', () => {
    const dom = new JSDOM('<div>页面加载中</div>', { url: 'https://chat.deepseek.com/', runScripts: 'dangerously' });
    expect(dom.window.eval(ai.buildAutoSendScript('deepseek', '你好'))).toBe('waiting');

    const dom2 = new JSDOM('<textarea id="chat-input"></textarea>', { url: 'https://chat.deepseek.com/', runScripts: 'dangerously' });
    const { window } = dom2;
    const ta = window.document.querySelector('textarea');
    patchRect(ta);
    const script = ai.buildAutoSendScript('deepseek', '你好');
    expect(window.eval(script)).toBe('filled');
    // 模拟已经过了 >1.5s：直接改写填充时间戳
    const key = 'deepseek\u0000你好';
    window.__aiBrowserAsk[key].filledAt = Date.now() - 2000;
    expect(window.eval(script)).toBe('press_enter');
  });
});

describe('自动发送编排（askAi）', () => {
  it('AI-9 有内容：导航到聊天页，填完后用可信鼠标点击发送按钮', async () => {
    const { pageManager, calls } = makeFakePage({
      url: 'https://www.doubao.com/chat/',
      statuses: ['filled', 'click:50,60'],
    });
    const r = await askAi({
      pageManager,
      provider: mkProvider('doubao'),
      text: '  你好  ',
      wait: async () => {},
    });
    expect(r).toEqual({ ok: true, sent: true, via: 'button' });
    expect(calls.navigate).toEqual([['https://www.doubao.com/chat/', 1]]);
    expect(calls.eval.length).toBe(2);
    expect(calls.eval[0]).toContain('你好');
    expect(calls.focus).toBeGreaterThan(0);
    expect(calls.input.map((e) => [e.type, e.x, e.y])).toEqual([
      ['mouseMove', 50, 60],
      ['mouseDown', 50, 60],
      ['mouseUp', 50, 60],
    ]);
  });

  it('AI-14 富文本输入框返回 need_type 时用 webContents.insertText 可信写入并继续发送', async () => {
    const { pageManager, calls } = makeFakePage({
      url: 'https://www.doubao.com/chat/',
      statuses: ['need_type', 'filled', 'click:30,40'],
    });
    const r = await askAi({
      pageManager,
      provider: mkProvider('doubao'),
      text: '写一段介绍',
      wait: async () => {},
    });
    expect(r).toEqual({ ok: true, sent: true, via: 'button' });
    expect(calls.typed).toEqual(['写一段介绍']);
    expect(calls.input.some((e) => e.type === 'mouseDown' && e.x === 30 && e.y === 40)).toBe(true);
  });

  it('AI-10 找不到发送按钮时用回车发送', async () => {
    const { pageManager, calls } = makeFakePage({
      url: 'https://chat.deepseek.com/',
      statuses: ['filled', 'press_enter'],
    });
    const r = await askAi({
      pageManager,
      provider: mkProvider('deepseek'),
      text: '解释一下这段代码',
      wait: async () => {},
    });
    expect(r).toEqual({ ok: true, sent: true, via: 'enter' });
    expect(calls.input.map((e) => e.type)).toEqual(['keyDown', 'char', 'keyUp']);
    expect(calls.input.every((e) => e.keyCode === 'Enter')).toBe(true);
  });

  it('AI-11 空输入只打开 AI 聊天页，不执行注入脚本', async () => {
    const { pageManager, calls } = makeFakePage({
      url: 'https://chat.deepseek.com/',
      statuses: ['waiting'],
    });
    const r = await askAi({
      pageManager,
      provider: mkProvider('deepseek'),
      text: '   ',
      wait: async () => {},
    });
    expect(r).toEqual({ ok: true });
    expect(calls.navigate).toEqual([['https://chat.deepseek.com/', 1]]);
    expect(calls.eval).toEqual([]);
  });

  it('AI-12 需要登录时通知用户并停止', async () => {
    const { pageManager, calls } = makeFakePage({
      url: 'https://chat.deepseek.com/sign_in',
      statuses: ['login_required'],
    });
    const notes = [];
    const r = await askAi({
      pageManager,
      provider: mkProvider('deepseek'),
      text: '你好',
      notify: (m) => notes.push(m),
      wait: async () => {},
    });
    expect(r).toEqual({ ok: false, error: 'login_required' });
    expect(notes.join('')).toContain('DeepSeek');
    expect(notes.join('')).toContain('登录');
    expect(calls.input).toEqual([]);
  });

  it('AI-17 豆包未登录时停止发送并提示扫码登录', async () => {
    const { pageManager, calls } = makeFakePage({
      url: 'https://www.doubao.com/chat/',
      statuses: ['login_required'],
    });
    const notes = [];
    const r = await askAi({
      pageManager,
      provider: mkProvider('doubao'),
      text: '你好',
      notify: (m) => notes.push(m),
      wait: async () => {},
    });
    expect(r).toEqual({ ok: false, error: 'login_required' });
    expect(notes.join('')).toContain('豆包');
    expect(notes.join('')).toContain('扫码');
    expect(calls.typed).toEqual([]);
    expect(calls.input).toEqual([]);
  });

  it('AI-19 豆包 cookie 无登录态：只轮询登录入口并提示扫码，不填内容不发送', async () => {
    const { pageManager, calls } = makeFakePage({
      url: 'https://www.doubao.com/chat/',
      statuses: ['waiting', 'login_clicked', 'login_required'],
      cookies: [{ name: 'i18next', value: 'zh' }],
    });
    const notes = [];
    const r = await askAi({
      pageManager,
      provider: mkProvider('doubao'),
      text: '你好',
      notify: (m) => notes.push(m),
      wait: async () => {},
    });
    expect(r).toEqual({ ok: false, error: 'login_required' });
    expect(calls.eval.length).toBe(3);
    expect(calls.eval.every((js) => js.includes('"loginOnly":true'))).toBe(true);
    expect(calls.typed).toEqual([]);
    expect(calls.input).toEqual([]);
    expect(notes.join('')).toContain('扫码');
  });

  it('AI-20 豆包已有登录 cookie：正常填内容并点击发送', async () => {
    const { pageManager, calls } = makeFakePage({
      url: 'https://www.doubao.com/chat/',
      statuses: ['filled', 'click:50,60'],
      cookies: [{ name: 'sessionid', value: 'abc' }],
    });
    const r = await askAi({
      pageManager,
      provider: mkProvider('doubao'),
      text: '你好',
      wait: async () => {},
    });
    expect(r).toEqual({ ok: true, sent: true, via: 'button' });
    expect(calls.eval.some((js) => js.includes('"loginOnly":true'))).toBe(false);
    expect(calls.input.some((e) => e.type === 'mouseDown')).toBe(true);
  });

  it('AI-13 导航失败时告知用户；超时后报错不静默', async () => {
    const { pageManager } = makeFakePage({ url: '', statuses: ['waiting'] });
    pageManager.navigate = async () => ({ ok: false, error: 'ERR_NAME_NOT_RESOLVED' });
    const notes = [];
    const r1 = await askAi({
      pageManager,
      provider: mkProvider('deepseek'),
      text: '你好',
      notify: (m) => notes.push(m),
    });
    expect(r1.ok).toBe(false);
    expect(notes.join('')).toContain('打开 DeepSeek 失败');

    const { pageManager: pm2 } = makeFakePage({ url: 'https://chat.deepseek.com/', statuses: ['waiting'] });
    const notes2 = [];
    const r2 = await askAi({
      pageManager: pm2,
      provider: mkProvider('deepseek'),
      text: '你好',
      notify: (m) => notes2.push(m),
      timeoutMs: 20,
      pollMs: 2,
      wait: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 2))),
    });
    expect(r2).toEqual({ ok: false, error: 'timeout' });
    expect(notes2.join('')).toContain('没有找到输入框');
  });
});
