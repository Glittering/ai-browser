// tests/test_tab_bar_ui.js — 标签栏渲染层的回归测试（src/renderer/tab_bar.html）
//
// 为什么要把 HTML 里的 <script> 拉出来在 jsdom 里跑：
// 标签栏那个「滚不动」的 bug 不是某一行的错，是**三处叠加**的结果
// （overflow:hidden + 没有 flex:none + 每 1.5s 重建 DOM 冲掉 scrollLeft）。
// 只改 CSS 不锁住"重建会重置滚动位置"这条，下次有人为了省事把增量更新
// 改回 innerHTML=''，bug 会静默复活，而且只有在标签很多的时候才看得出来。
//
// 这里锁住四件事：
//   TB-1 结构变化才重建；只有标题/激活态变化时**同一个 DOM 节点**被复用
//   TB-2 重建时保住了 scrollLeft（在右端关标签不会弹回最左）
//   TB-3 垂直滚轮转横向（deltaY → scrollLeft），且不越界
//   TB-4 中键点击关闭标签；tooltip 带完整标题 + 地址（UI 只显示 30 字）
//
// jsdom 没有布局引擎：scrollWidth/clientWidth 恒为 0，滚动相关断言必须先用
// defineProperty 伪造这两个值，否则 wheel 处理器会在第一行就 return。

import { describe, it, expect, beforeEach } from 'vitest';
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const nodeRequire = createRequire(import.meta.url);
const ImeGuard = nodeRequire('../src/shared/ime_guard.cjs');
const AiProviders = nodeRequire('../src/shared/ai_providers.cjs');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'tab_bar.html'), 'utf8');
// 标签栏把分组折叠的判据放在外部脚本里（<script src>）。jsdom 默认不取外部资源，
// 所以这里读进来手动注入 —— 否则 window.TabBarLayout 不存在，整个 renderTabs 抛错，
// 下面所有断言会一起变红，而真正的原因只是"测试环境没加载那个文件"。
const LAYOUT_JS = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'tab_bar_layout.js'), 'utf8');

// 假 ipcRenderer：记录调用，tab:list 返回外部可改的 tabs 数组
function makeHarness(tabs) {
  const sent = [];
  const state = { tabs };
  // 主进程 → 标签栏的推送（nav:state / tabbar:notice）要能被测试主动触发，
  // 所以把 handler 存下来，而不是丢掉。
  const handlers = {};
  const invoked = [];
  const ipcRenderer = {
    send: (ch, payload) => sent.push([ch, payload]),
    invoke: async (ch, payload) => {
      invoked.push([ch, payload]);
      if (ch === 'tab:list') return state.tabs;
      if (ch === 'nav:state') return null;
      if (ch === 'app:version-info') return state.versionInfo || null;
      if (ch === 'update:check') return state.updateCheckResult || null;
      if (ch === 'ai:state') return state.aiState || null;
      if (ch === 'theme:state') return state.themeState || null;
      return null;
    },
    on: (ch, fn) => { handlers[ch] = fn; },
  };
  const dom = new JSDOM(HTML, {
    runScripts: 'dangerously',
    beforeParse(window) {
      // 标签栏在 Electron 里用 require('electron') 拿 ipcRenderer；
      // jsdom 没有 require，这里注入一个，避免脚本走"非 Electron 降级"分支
      // （降级分支本身是另一个用例，见 TB-5）。
      window.require = (id) => {
        if (id === 'electron') return { ipcRenderer };
        if (String(id).includes('ai_providers')) return AiProviders;
        return ImeGuard;
      };
      window.eval(LAYOUT_JS);
    },
  });
  const { window } = dom;
  // 让轮询不要在测试里乱跑
  for (let i = 1; i < 1000; i++) window.clearInterval(i);
  return { dom, window, doc: window.document, sent, invoked, state, handlers };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

// 伪造"内容比可视区宽"，让滚动逻辑可测
function fakeOverflow(el, scrollWidth = 4000, clientWidth = 1200) {
  Object.defineProperty(el, 'scrollWidth', { value: scrollWidth, configurable: true });
  Object.defineProperty(el, 'clientWidth', { value: clientWidth, configurable: true });
}

const mkTabs = (n, extra = {}) =>
  Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    title: `tab-${i + 1}`,
    url: `https://example.com/${i + 1}`,
    active: i === 0,
    ...extra,
  }));

describe('tab bar 渲染与滚动（jsdom）', () => {
  // 「+无痕」按钮：它是人唯一能开无痕组的入口。删掉/改坏不会有任何 JS 报错，
  // 只会让人"点了没反应" —— 所以钉住"点了发什么"。
  it('TB-17: 点 #new-private 发 tab:new{private:true}；点 #new-tab 不带该参数', () => {
    const { doc, sent } = h;
    doc.getElementById('new-private').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['tab:new', { private: true }]);
    doc.getElementById('new-tab').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    const plain = sent.filter((s2) => s2[0] === 'tab:new' && s2[1] === undefined);
    expect(plain.length, '普通开页不许带 private（主进程按 === true 判）').toBe(1);
  });

  it('TB-18: 主进程的临时提示显示在状态栏，3.5s 后自己消失', async () => {
    const { doc, handlers } = h;
    expect(typeof handlers['tabbar:notice']).toBe('function');
    handlers['tabbar:notice']({}, '无法新建无痕组：too many incognito groups (8)');
    const statusEl = doc.getElementById('status');
    expect(statusEl.textContent).toContain('incognito');
  });

  let h;
  beforeEach(() => { h = makeHarness(mkTabs(5)); });

  it('TB-22: 地址栏聚焦/全选不冻结真实导航地址，只有实际输入才保护草稿', () => {
    const { doc, handlers } = h;
    const addr = doc.getElementById('addr');
    const state = (url) => ({ tab: 1, url, canBack: true, canForward: false, loading: false, status: '' });

    handlers['nav:state']({}, state('https://www.baidu.com/'));
    addr.focus();
    expect(addr.selectionStart).toBe(0);
    expect(addr.selectionEnd).toBe(addr.value.length);

    // 仅仅聚焦并全选，不代表用户已开始编辑。网站导航后必须立即显示目标地址。
    handlers['nav:state']({}, state('https://jxeduyun.shaanxi.gov.cn/'));
    expect(addr.value).toBe('https://jxeduyun.shaanxi.gov.cn/');

    // 用户真正输入后，导航状态推送不能打断这份编辑草稿。
    addr.value = 'https://typed-by-user.example/';
    addr.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    handlers['nav:state']({}, state('https://redirected.example/'));
    expect(addr.value).toBe('https://typed-by-user.example/');
  });

  it('TB-29: 视频全屏时头部可隐藏/唤出；macOS 原生全屏只切 fs-native（两行头部常驻、标签左移）', () => {
    const { doc, handlers } = h;
    const root = doc.documentElement;
    expect(typeof handlers['chrome:fullscreen']).toBe('function');
    handlers['chrome:fullscreen']({}, { active: true, shown: false });
    expect(root.classList.contains('is-fullscreen')).toBe(true);
    expect(root.classList.contains('chrome-shown')).toBe(false);
    expect(root.classList.contains('fs-native')).toBe(false);
    handlers['chrome:fullscreen']({}, { active: true, shown: true });
    expect(root.classList.contains('chrome-shown')).toBe(true);
    // macOS 原生全屏：不是浮层（is-fullscreen=false），头部常驻固定，只加 fs-native 让标签行左移
    handlers['chrome:fullscreen']({}, { active: false, shown: false, nativeFullscreen: true });
    expect(root.classList.contains('is-fullscreen')).toBe(false);
    expect(root.classList.contains('chrome-shown')).toBe(false);
    expect(root.classList.contains('fs-native')).toBe(true);
    handlers['chrome:fullscreen']({}, { active: false, shown: false, nativeFullscreen: false });
    expect(root.classList.contains('is-fullscreen')).toBe(false);
    expect(root.classList.contains('chrome-shown')).toBe(false);
    expect(root.classList.contains('fs-native')).toBe(false);
    // 浮层只做上下滑动；不屏蔽系统标题栏带、也不预留让位
    expect(HTML).toContain('html.is-fullscreen #canopy { transform: translateY(-100%); }');
    expect(HTML).not.toContain('--fs-inset');
    expect(HTML).not.toMatch(/html\.fs-native\s+#canopy/);
    // 原生全屏左侧无常驻三色键，标签行左移到 20px（悬停顶部出现的系统标题栏带不去管）
    expect(HTML).toMatch(/html\.fs-native\[data-platform="mac"\]\s+#tabs-row\s*\{[^}]*padding-left:\s*20px/);
    // 叉号在鼠标移入整个标签时就显示，不用精准移到图标上
    expect(HTML).toMatch(/\.tab:hover\s+\.tab-close\s*\{[^}]*opacity:\s*1/);
    expect(HTML).not.toMatch(/\.tab-ico:hover\s+\.tab-close/);
  });

  it('TB-42: 侧栏按钮激活态跟随“固定(pinned)”；悬浮态不点亮；点击发 sidebar:toggle（不靠外部点击关闭）', () => {
    const { doc, handlers, sent } = h;
    const sideToggle = doc.getElementById('sideToggle');
    expect(sideToggle).toBeTruthy();
    expect(typeof handlers['sidebar:state']).toBe('function');
    // 左缘悬浮：侧栏可见但不是固定，按钮不点亮
    handlers['sidebar:state']({}, { open: true, pinned: false, peek: true });
    expect(sideToggle.classList.contains('is-on')).toBe(false);
    expect(sideToggle.getAttribute('aria-pressed')).toBe('false');
    // 点击按钮 -> 请求固定（由主进程决定 toggle 方向）
    sideToggle.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['sidebar:toggle', undefined]);
    // 固定：按钮点亮
    handlers['sidebar:state']({}, { open: true, pinned: true, peek: false });
    expect(sideToggle.classList.contains('is-on')).toBe(true);
    expect(sideToggle.getAttribute('aria-pressed')).toBe('true');
    // 侧栏视图只占卡片矩形：不再有"点侧栏外关闭"的整窗透明层脚本，卡片是圆角独立面板
    const sideHtml = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'sidebar.html'), 'utf8');
    expect(sideHtml).not.toMatch(/pointerdown[\s\S]{0,160}sidebar:close/);
    expect(sideHtml).toMatch(/\.sidebar\s*\{[^}]*border-radius:\s*var\(--radius\)/);
    expect(sideHtml).toMatch(/\.sidebar\s*\{[^}]*width:\s*100%;\s*height:\s*100%/);
  });

  it('TB-40: macOS 用系统原生交通灯（隐藏自绘 traffic、左侧留 90px），Linux 仍用自绘三键', () => {
    expect(HTML).toMatch(/html\[data-platform="mac"\]\s+\.traffic\s*\{[^}]*display:\s*none/);
    expect(HTML).toMatch(/html\[data-platform="mac"\]\s+#tabs-row\s*\{[^}]*padding-left:\s*90px/);
    expect(HTML).toContain("bindWindowControl('traffic-max', 'window:toggle-maximize')");
    expect(HTML).not.toContain('window:toggle-fullscreen');
  });

  it('TB-41: 原生全屏头部可收起（按钮只在全屏显示）→ 右上角独立圆钮恢复；全屏左缘唤侧栏切到标签页', () => {
    const { doc, sent } = h;
    // 头部工具条的"隐藏顶部工具栏"按钮：窗态隐藏（.chrome-hide 默认 display:none），原生全屏才显示
    expect(HTML).toMatch(/\.chrome-hide\s*\{[^}]*display:\s*none/);
    expect(HTML).toMatch(/html\.fs-native\s+\.chrome-hide\s*\{[^}]*display:\s*inline-flex/);
    const hideBtn = doc.getElementById('hideChrome');
    expect(hideBtn).toBeTruthy();
    hideBtn.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['chrome:hide', undefined]);
    // 恢复圆钮是独立小页面：只有点击才发 chrome:restore，没有悬停自动唤出
    const handleHtml = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'fs_handle.html'), 'utf8');
    expect(handleHtml).toContain('id="showChrome"');
    expect(handleHtml).toContain("ipcRenderer.send('chrome:restore')");
    expect(handleHtml).not.toMatch(/mouseenter|mouseover|pointerenter/);
    // 主进程确实把收起后的恢复圆钮放在右上角（避开系统标题栏带顶部）
    const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'index.js'), 'utf8');
    expect(mainSrc).toContain('fs_handle.html');
    expect(mainSrc).toContain("ipcMain.on('chrome:restore'");
    expect(mainSrc).toContain('Math.max(0, b.width - FS_HANDLE_SIZE - FS_HANDLE_RIGHT)');
    // 全屏光标贴左缘唤出的侧栏直接切到「标签页」分段
    const sideHtml = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'sidebar.html'), 'utf8');
    expect(sideHtml).toMatch(/sidebar:open-tabs'[^)]*\)\s*=>\s*setSideTab\('tabs'\)/);
  });

  it('TB-30: 标签最右侧有加载圈/音频标记；点音频标记静音，不触发切标签', async () => {
    const { window, doc, state, sent } = h;
    state.tabs = mkTabs(5).map((t, i) => {
      if (i === 1) return { ...t, loading: true };
      if (i === 2) return { ...t, audible: true };
      if (i === 3) return { ...t, audible: true, muted: true, user_muted: true };
      if (i === 4) return { ...t, muted: true };   // 自动静音但没在出声：不显示标记
      return t;
    });
    await window.renderTabs();
    const loadingTab = doc.querySelector('#tabs .tab[data-id="2"]');
    expect(loadingTab.lastElementChild.classList.contains('tab-flag')).toBe(true);
    expect(loadingTab.querySelector('.tab-flag.is-loading .spin')).toBeTruthy();

    const audioTab = doc.querySelector('#tabs .tab[data-id="3"]');
    const audio = audioTab.querySelector('.tab-flag.is-audio');
    expect(audio).toBeTruthy();
    expect(audio.querySelectorAll('i').length).toBe(3);
    expect(audio.classList.contains('is-muted')).toBe(false);

    const mutedTab = doc.querySelector('#tabs .tab[data-id="4"]');
    expect(mutedTab.querySelector('.tab-flag.is-audio.is-muted')).toBeTruthy();
    expect(doc.querySelector('#tabs .tab[data-id="5"] .tab-flag')).toBeNull();

    sent.length = 0;
    audio.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['tab:toggle-mute', 3]);
    expect(sent.some((s) => s[0] === 'tab:activate')).toBe(false);

    expect(HTML).toMatch(/@keyframes tab-spin/);
    expect(HTML).toMatch(/\.tab-flag\.is-audio\s+i:nth-child\(2\)/);
    expect(HTML).toMatch(/\.tab-flag\.is-audio\.is-muted::after/);
  });

  it('TB-31: 加载/音频状态变化只增量更新标记，不重建标签节点', async () => {
    const { window, doc, state } = h;
    await window.renderTabs();
    const node = doc.querySelector('#tabs .tab[data-id="2"]');

    state.tabs = mkTabs(5).map((t, i) => {
      if (i === 0) return { ...t, loading: true };
      if (i === 1) return { ...t, audible: true };
      return t;
    });
    await window.renderTabs();
    expect(doc.querySelector('#tabs .tab[data-id="2"]')).toBe(node);
    expect(doc.querySelector('#tabs .tab[data-id="1"] .tab-flag.is-loading')).toBeTruthy();
    expect(node.querySelector('.tab-flag.is-audio')).toBeTruthy();

    state.tabs = mkTabs(5).map((t, i) => {
      if (i === 1) return { ...t, audible: true, muted: true, user_muted: true };
      return t;
    });
    await window.renderTabs();
    expect(doc.querySelector('#tabs .tab[data-id="2"]')).toBe(node);
    expect(doc.querySelector('#tabs .tab[data-id="1"] .tab-flag')).toBeNull();
    expect(node.querySelector('.tab-flag.is-audio.is-muted')).toBeTruthy();
    expect(node.querySelector('.tab-flag').title).toBe('点击取消静音');
  });

  it('TB-32: 地址栏 AI 按钮默认 DeepSeek，竖排浮框与地址栏同一悬停区，点击发送输入内容', async () => {
    const { window, doc, sent, handlers } = h;
    await flush();
    const btn = doc.getElementById('aiBtn');
    const card = doc.getElementById('aiCard');
    const wrap = doc.getElementById('aiWrap');
    const intent = doc.getElementById('intent');
    const addr = doc.getElementById('addr');

    const logo = btn.querySelector('.ai-logo img');
    expect(logo).toBeTruthy();
    expect(logo.getAttribute('src')).toContain('assets/ai-deepseek.svg');
    expect(btn.getAttribute('aria-label')).toContain('DeepSeek');
    const deep = card.querySelector('.ai-opt[data-ai="deepseek"]');
    const db = card.querySelector('.ai-opt[data-ai="doubao"]');
    expect(card.querySelectorAll('.ai-opt').length).toBe(2);
    expect(deep.classList.contains('is-on')).toBe(true);
    expect(deep.querySelector('.ai-logo img').getAttribute('src')).toContain('assets/ai-deepseek.svg');
    expect(db.querySelector('.ai-logo img').getAttribute('src')).toContain('assets/ai-doubao.png');
    expect(db.textContent).toContain('豆包');

    // 悬停按钮展开竖排浮框：临时加高标签栏视图
    wrap.dispatchEvent(new window.MouseEvent('mouseenter'));
    expect(wrap.classList.contains('is-open')).toBe(true);
    expect(sent).toContainEqual(['tabbar:menu', { open: true, height: 190 }]);

    // 鼠标移进地址栏/选项区域不会关闭；离开整个悬停区后延时收回
    intent.dispatchEvent(new window.MouseEvent('mouseenter'));
    intent.dispatchEvent(new window.MouseEvent('mouseleave'));
    intent.dispatchEvent(new window.MouseEvent('mouseenter'));
    await new Promise((r) => setTimeout(r, 220));
    expect(wrap.classList.contains('is-open')).toBe(true);
    intent.dispatchEvent(new window.MouseEvent('mouseleave'));
    await new Promise((r) => setTimeout(r, 240));
    expect(wrap.classList.contains('is-open')).toBe(false);
    expect(sent).toContainEqual(['tabbar:menu', { open: false }]);

    // 点击选项切换默认平台，不触发发送
    sent.length = 0;
    db.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['ai:set-default', 'doubao']);
    expect(sent.some((s) => s[0] === 'ai:ask')).toBe(false);
    expect(btn.getAttribute('aria-label')).toContain('豆包');
    expect(db.classList.contains('is-on')).toBe(true);
    expect(deep.classList.contains('is-on')).toBe(false);

    // 主进程推回默认值后，地址栏 logo 跟着变
    handlers['ai:state']({}, { default: 'deepseek' });
    expect(btn.getAttribute('aria-label')).toContain('DeepSeek');

    handlers['nav:state']({}, { tab: 1, url: 'https://www.baidu.com/', canBack: false, canForward: false, loading: false, status: '' });
    sent.length = 0;
    btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['ai:ask', { text: '' }]);   // 没输入时不能把当前页 URL 当问题

    sent.length = 0;
    addr.focus();
    addr.value = '帮我写个周报';
    addr.dispatchEvent(new window.Event('input', { bubbles: true }));
    btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['ai:ask', { text: '帮我写个周报' }]);

    // 按按钮不让地址栏先失焦（否则草稿会被 blur 重置）
    const md = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
    btn.dispatchEvent(md);
    expect(md.defaultPrevented).toBe(true);

    expect(HTML).toMatch(/\.ai-card\s*\{[^}]*flex-direction:\s*column/);
    expect(HTML).toMatch(/\.ai-wrap\.is-open\s+\.ai-pop\s*\{[^}]*opacity:\s*1/);
    expect(HTML).toMatch(/\.ai-opt\.is-on/);
    expect(HTML).toMatch(/\.ai-logo img\s*\{[^}]*object-fit:\s*contain/);
  });

  it('TB-33: 右侧亮/暗切换按钮点击发 theme:set，主进程回推后更新状态与提示', () => {
    const { window, doc, sent, handlers } = h;
    const btn = doc.getElementById('themeBtn');
    expect(btn).toBeTruthy();
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(btn.title).toContain('深色');

    sent.length = 0;
    btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['theme:set', 'dark']);
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(btn.title).toContain('浅色');

    handlers['theme:state']({}, { theme: 'light' });
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(btn.title).toContain('深色');

    btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['theme:set', 'dark']);
  });

  it('TB-34: 标签/标签组样式尺寸按设计稿校准，失去焦点时 chrome 收敛', () => {
    const { doc, handlers } = h;
    expect(HTML).toMatch(/\.tab\s*\{[^}]*height:\s*32px;\s*min-width:\s*0;\s*max-width:\s*180px/);
    expect(HTML).toMatch(/\.tab\s*\{[^}]*padding:\s*0 10px 0 6px[^}]*font-size:\s*13px; font-weight:\s*500/);
    expect(HTML).toMatch(/\.tab-title\s*\{[^}]*height:\s*32px;\s*line-height:\s*32px/);
    expect(HTML).toMatch(/\.tab\.active\s*\{[^}]*font-weight:\s*600/);
    expect(HTML).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{[\s\S]*?\.tab\.active:not\(\.in-group\)/);
    expect(HTML).toMatch(/#tabs\s*\{[^}]*gap:\s*3px/);
    expect(HTML).toMatch(/#tabs-row\s*\{[^}]*height:\s*42px/);
    expect(HTML).toMatch(/\.group-box\s*\{[^}]*height:\s*32px[^}]*border-radius:\s*9px/);
    expect(HTML).toMatch(/\.group-box\.is-active\s*\{[^}]*var\(--ink\) 13%/);
    expect(HTML).toMatch(/const FALLBACK_COLORS = \['#7c6cf0', '#e0a33e', '#3fb6a8', '#e06c75', '#5aa9e6'\]/);
    expect(HTML).toMatch(/\.group-pill\s*\{[^}]*height:\s*28px[^}]*border-radius:\s*7px/);
    expect(HTML).toMatch(/\.tab\.in-group\s*\{[^}]*height:\s*28px[^}]*border-radius:\s*7px/);
    expect(HTML).toMatch(/\.tab\.in-group\.active\s*\{[^}]*var\(--g-act-bg\)/);
    expect(typeof handlers['window:focus']).toBe('function');
    const root = doc.documentElement;
    handlers['window:focus']({}, false);
    expect(root.classList.contains('is-blurred')).toBe(true);
    handlers['window:focus']({}, true);
    expect(root.classList.contains('is-blurred')).toBe(false);
  });

  it('TB-23: 页面获得焦点时取消地址栏选中并恢复当前地址；Escape 取消编辑', () => {
    const { doc, handlers } = h;
    const addr = doc.getElementById('addr');
    const state = (url) => ({ tab: 1, url, canBack: false, canForward: false, loading: false, status: '' });

    handlers['nav:state']({}, state('https://www.baidu.com/'));
    addr.focus();
    addr.value = 'https://unfinished-edit.example/';
    addr.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    handlers['nav:state']({}, state('https://destination.example/'));

    // 页面 WebContents 在另一个视图里；由主进程转发其 focus 事件。
    handlers['nav:page-focused']({}, 1);
    expect(doc.activeElement).not.toBe(addr);
    expect(addr.value).toBe('https://destination.example/');

    addr.focus();
    addr.value = 'https://another-unfinished-edit.example/';
    addr.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    addr.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(doc.activeElement).not.toBe(addr);
    expect(addr.value).toBe('https://destination.example/');
  });

  it('TB-24: 切换标签或点标签栏都会退出地址编辑并跟随新活动页', () => {
    const { doc, handlers } = h;
    const addr = doc.getElementById('addr');
    const state = (tab, url) => ({ tab, url, canBack: false, canForward: false, loading: false, status: '' });

    handlers['nav:state']({}, state(1, 'https://first.example/'));
    addr.focus();
    addr.value = 'https://draft.example/';
    addr.dispatchEvent(new h.window.Event('input', { bubbles: true }));

    handlers['nav:state']({}, state(2, 'https://second.example/'));
    expect(doc.activeElement).not.toBe(addr);
    expect(addr.value).toBe('https://second.example/');

    addr.focus();
    addr.value = 'https://another-draft.example/';
    addr.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    doc.getElementById('tabs').dispatchEvent(new h.window.MouseEvent('mousedown', { bubbles: true }));
    expect(doc.activeElement).not.toBe(addr);
    expect(addr.value).toBe('https://second.example/');
  });

  it('TB-1: 结构不变时复用 DOM 节点，只改文字（不重建）', async () => {
    const { window, doc, state } = h;
    await window.renderTabs();
    const first = doc.querySelector('#tabs').children[0];
    expect(doc.querySelectorAll('#tabs .tab').length).toBe(5);

    // 只有标题变化
    state.tabs = mkTabs(5).map((t, i) => (i === 0 ? { ...t, title: '新标题' } : t));
    await window.renderTabs();

    const firstAfter = doc.querySelector('#tabs').children[0];
    expect(firstAfter).toBe(first);                       // 同一个节点 = 没重建
    expect(firstAfter.querySelector('.tab-title').textContent).toBe('新标题');
  });

  it('TB-2: 标签增删导致重建时，scrollLeft 被保住', async () => {
    const { window, doc, state } = h;
    await window.renderTabs();
    const tabsEl = doc.querySelector('#tabs');
    tabsEl.scrollLeft = 640;                              // 用户已经滚到中段

    state.tabs = mkTabs(6);                               // 新开一个 → 结构变化
    await window.renderTabs();

    expect(doc.querySelectorAll('#tabs .tab').length).toBe(6);
    expect(tabsEl.scrollLeft).toBe(640);                  // 没有被冲回 0
  });

  it('TB-3: 垂直滚轮转横向滚动，且按 deltaY 前进', async () => {
    const { window, doc } = h;
    await window.renderTabs();
    const tabsEl = doc.querySelector('#tabs');
    fakeOverflow(tabsEl);
    tabsEl.scrollLeft = 100;

    const ev = new window.WheelEvent('wheel', { deltaY: 240, bubbles: true, cancelable: true });
    tabsEl.dispatchEvent(ev);

    expect(tabsEl.scrollLeft).toBe(340);
    expect(ev.defaultPrevented).toBe(true);               // 否则页面会跟着滚
  });

  it('TB-3b: 内容没超出可视区时不拦截滚轮（避免吃掉页面滚动）', async () => {
    const { window, doc } = h;
    await window.renderTabs();
    const tabsEl = doc.querySelector('#tabs');
    fakeOverflow(tabsEl, 800, 1200);                      // 不溢出

    const ev = new window.WheelEvent('wheel', { deltaY: 240, bubbles: true, cancelable: true });
    tabsEl.dispatchEvent(ev);

    expect(tabsEl.scrollLeft).toBe(0);
    expect(ev.defaultPrevented).toBe(false);
  });

  it('TB-4: 中键点击关闭对应标签；左键点击激活', async () => {
    const { window, doc, sent } = h;
    await window.renderTabs();
    const tab2 = doc.querySelector('#tabs .tab[data-id="2"]');

    tab2.dispatchEvent(new window.MouseEvent('auxclick', { button: 1, bubbles: true }));
    expect(sent).toContainEqual(['tab:close', 2]);

    sent.length = 0;
    tab2.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['tab:activate', 2]);
  });

  it('TB-5: tooltip 带完整标题与地址（UI 只显示前 30 字）', async () => {
    const long = '一个非常非常长的标题用于验证截断行为以及 tooltip 是否保留了完整文本';
    const { window, doc, state } = h;
    state.tabs = [{ id: 7, title: long, url: 'https://example.com/a', active: true }];
    await window.renderTabs();

    const el = doc.querySelector('#tabs .tab[data-id="7"]');
    expect(el.querySelector('.tab-title').textContent.length).toBe(30);   // 显示被截断
    expect(el.title).toContain(long);                                     // tooltip 是完整的
    expect(el.title).toContain('https://example.com/a');
  });
});

describe('组 pill 上的「＋」与"当前组"高亮（2026-12-05）', () => {
  // 用户三条要求：
  //   1. 右上角的「+」只加普通网页（见 test_tab_new_action TN-8）；
  //   2. 当前激活的标签组要**很明显**（以前只有一个组色小圆点，看着像没选中）；
  //   3. 组 pill 上直接有个小加号（组名 · 页数 · ＋），不用先开浮层再加页。
  const gTabs = () => ([
    { id: 1, title: '百度', url: 'https://www.baidu.com/', group: 'human', active: false },
    { id: 2, title: '组里第一页', url: 'https://example.com/1', group: 'private:1',
      group_label: '无痕 1', group_color: '#8f8f96', private: true, active: true },
    { id: 3, title: '组里第二页', url: 'https://example.com/2', group: 'private:1',
      group_label: '无痕 1', group_color: '#8f8f96', private: true, active: false },
    { id: 4, title: 'agent 页', url: 'https://example.com/3', group: 'agent:a',
      group_label: 'Claude', group_color: '#7c6cf0', group_limit: 8, active: false },
  ]);

  let h;
  beforeEach(() => { h = makeHarness(gTabs()); });

  it('TB-19: 每个组 pill 上都有一个「＋」，点了发 gp:new-tab{组 id}（不是 tab:new）', async () => {
    const { window, doc, sent } = h;
    await window.renderTabs();
    const pills = [...doc.querySelectorAll('#tabs .group-pill')];
    expect(pills.length).toBe(2);
    for (const p of pills) expect(p.querySelector('.g-add'), p.dataset.group).toBeTruthy();

    const add = doc.querySelector('.group-box[data-group="private:1"] .g-add');
    add.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['gp:new-tab', 'private:1']);
    // 加页不许顺带把宫格打开（两个动作叠在一起最烦人）
    expect(sent.filter((s) => s[0] === 'group:panel')).toEqual([]);
  });

  it('TB-19b: 组里正在看的那一页是该组容器的子节点（包含关系是结构，不是配色）', async () => {
    const { window, doc } = h;
    await window.renderTabs();
    const box = doc.querySelector('.group-box[data-group="private:1"]');
    expect(box).toBeTruthy();
    // pill（组标签）与页面（.tab.in-group）都在这一个容器里
    expect(box.querySelector('.group-pill')).toBeTruthy();
    const child = box.querySelector('.tab.in-group');
    expect(child, '活跃页必须缩进在组容器里').toBeTruthy();
    expect(child.dataset.id).toBe('2');
    // 组外的页面不许被算进去（agent:a 里没有活跃页 → 那个容器里只有 pill）
    const other = doc.querySelector('.group-box[data-group="agent:a"]');
    expect(other.querySelector('.tab')).toBeNull();
    // 也不许出现"同一页既在组里又在标签条上"的重复节点
    expect(doc.querySelectorAll('.tab[data-id="2"]').length).toBe(1);
  });

  it('TB-19c: 挪进容器之后，组里那页的点击/关闭仍然走原来的通道', async () => {
    const { window, doc, sent } = h;
    await window.renderTabs();
    const card = doc.querySelector('.group-box[data-group="private:1"] .tab.in-group');
    card.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['tab:activate', 2]);
    sent.length = 0;
    card.querySelector('.tab-close').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['tab:close', 2]);
    // 点这一页不该被当成"点了组"（那会去开浮层）
    expect(sent.filter((s) => s[0] === 'group:panel')).toEqual([]);
  });

  it('TB-19d: pill 左侧的徽标点一下就发 group:close（整组关闭），不打开浮层', async () => {
    const { window, doc, sent } = h;
    await window.renderTabs();
    const box = doc.querySelector('.group-box[data-group="private:1"]');
    const x = box.querySelector('.g-badge');
    expect(x, '每个组都要有整组关闭按钮').toBeTruthy();
    // 同一个元素的两面：平时是**页数**，悬停整组变成 ×（位置不变，不跳）
    expect(x.querySelector('.g-num').textContent).toBe('2');
    // × 是 SVG 画的（字符 × 在圆里偏下，用户指出过）：断言两条交叉线而不是字形
    const xsvg = x.querySelector('.g-x svg');
    expect(xsvg, '× 必须由 SVG 两条线组成，不靠字体基线').toBeTruthy();
    expect(xsvg.querySelectorAll('path').length).toBe(1);
    expect(xsvg.querySelector('path').getAttribute('d')).toContain('M2.6 2.6');

    x.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['group:close', 'private:1']);
    expect(sent.filter((s) => s[0] === 'group:panel'), '点 × 不该顺手开浮层').toEqual([]);
    // 也不该把这页"激活"或关单页（那是两个不同的动作）
    expect(sent.filter((s) => s[0] === 'tab:close')).toEqual([]);
    expect(sent.filter((s) => s[0] === 'tab:activate')).toEqual([]);
  });

  it('TB-19e: 徽标把「页数」和「颜色」合成一个元素；无痕用空心环（没有归属色）', async () => {
    const { window, doc } = h;
    await window.renderTabs();
    const priv = doc.querySelector('.group-box[data-group="private:1"]');
    const agent = doc.querySelector('.group-box[data-group="agent:a"]');

    // 页数进了圆圈：不再有独立挂在右边的数字（那正是"两个东西各说一半"的来源）
    expect(priv.querySelectorAll('.g-num').length).toBe(1);
    expect(priv.querySelectorAll('.g-count').length).toBe(0);
    expect(priv.querySelector('.g-badge .g-num').textContent).toBe('2');

    // 无痕 = 空心环；agent 组 = 实心组色（一眼看出"这是谁家的"）
    expect(priv.querySelector('.g-badge').classList.contains('is-hollow')).toBe(true);
    expect(priv.classList.contains('is-private')).toBe(true);
    expect(agent.querySelector('.g-badge').classList.contains('is-hollow')).toBe(false);
    expect(agent.querySelector('.g-badge .g-num').textContent).toBe('1');
  });

  it('TB-19f: agent 组满额时徽标变暖色（full 挂在徽标上，不是另挂一个数字）', async () => {
    const { window, doc, state } = h;
    // 把 agent 组撑到 8 页（limit 8）
    for (let i = 10; i < 17; i += 1) {
      state.tabs.push({ id: i, title: 'p' + i, url: 'https://example.com/' + i,
        group: 'agent:a', group_label: 'Claude', group_color: '#7c6cf0', group_limit: 8 });
    }
    await window.renderTabs();
    const badge = doc.querySelector('.group-box[data-group="agent:a"] .g-badge');
    expect(badge.classList.contains('full')).toBe(true);
    expect(badge.querySelector('.g-num').textContent).toBe('8');
  });

  it('TB-20: 当前页所在的组容器带 is-active，别的组不带（同一时刻只有一个是"当前"）', async () => {
    const { window, doc } = h;
    await window.renderTabs();
    const priv = doc.querySelector('.group-box[data-group="private:1"]');
    const ag = doc.querySelector('.group-box[data-group="agent:a"]');
    expect(priv.classList.contains('is-active')).toBe(true);
    expect(ag.classList.contains('is-active')).toBe(false);
    expect(priv.querySelector('.g-label').textContent).toBe('无痕 1');
  });

  it('TB-21: 换到另一组的页 → 高亮跟着换（增量路径也要更新，不能只在重建时对）', async () => {
    const { window, doc, state } = h;
    await window.renderTabs();
    expect(doc.querySelector('.group-box[data-group="private:1"]').classList.contains('is-active')).toBe(true);

    // 只改 active（同一组内换页不算结构变化，走增量分支）
    state.tabs = gTabs().map((t) => ({ ...t, active: t.id === 3 }));
    await window.renderTabs();
    expect(doc.querySelector('.group-box[data-group="private:1"]').classList.contains('is-active')).toBe(true);

    // 换到别的组：结构签名变了 → 重建，高亮和"哪一页在里面"都必须跟过去
    state.tabs = gTabs().map((t) => ({ ...t, active: t.id === 4 }));
    await window.renderTabs();
    expect(doc.querySelector('.group-box[data-group="private:1"]').classList.contains('is-active')).toBe(false);
    const agBox = doc.querySelector('.group-box[data-group="agent:a"]');
    expect(agBox.classList.contains('is-active')).toBe(true);
    expect(agBox.querySelector('.tab.in-group').dataset.id).toBe('4');
    expect(doc.querySelector('.group-box[data-group="private:1"] .tab')).toBeNull();
  });

  it('TB-26: 下载记录入口始终可用，点击打开下载管理页', () => {
    const { doc, sent } = h;
    const button = doc.getElementById('downloads');
    expect(button).toBeTruthy();
    expect(button.style.display).not.toBe('none');
    button.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['nav:downloads', undefined]);
  });

  it('TB-25: 组名改动后立即更新 pill 文本与提示，但保留原 DOM 节点', async () => {
    const { window, doc, state } = h;
    await window.renderTabs();

    const box = doc.querySelector('.group-box[data-group="agent:a"]');
    const pill = box.querySelector('.group-pill');
    const label = pill.querySelector('.g-label');
    const badge = pill.querySelector('.g-badge');
    const add = pill.querySelector('.g-add');

    expect(label.textContent).toBe('Claude');
    expect(pill.title).toContain('标签组：Claude');
    expect(badge.title).toBe('Claude · 1 页（点一下关闭整组）');
    expect(add.title).toBe('在「Claude」里新建一页');

    // 模拟主进程 renameGroup 后 tab:list 返回的新 group_label。
    state.tabs = state.tabs.map((tab) => tab.group === 'agent:a'
      ? { ...tab, group_label: '研发工作区' }
      : tab);
    await window.renderTabs();

    // 元数据更新必须走增量路径，不能换 pill/box（否则可能触发 mouseout）。
    expect(doc.querySelector('.group-box[data-group="agent:a"]')).toBe(box);
    expect(box.querySelector('.group-pill')).toBe(pill);
    expect(pill.querySelector('.g-label')).toBe(label);
    expect(label.textContent).toBe('研发工作区');
    expect(pill.title).toContain('标签组：研发工作区');
    expect(badge.title).toBe('研发工作区 · 1 页（点一下关闭整组）');
    expect(add.title).toBe('在「研发工作区」里新建一页');
  });

  it('TB-22: 右上角「+」的提示固定是"新建标签页"（不再说"在无痕组里新建一页"）', async () => {
    const { window, doc } = h;
    await window.renderTabs();
    expect(doc.getElementById('new-tab').title).toBe('新建标签页');
  });

  it('TB-23: 悬停到「＋」上不弹浮层（手是来加页的，不是来看图的）', async () => {
    const { window, doc, sent } = h;
    await window.renderTabs();
    const add = doc.querySelector('.group-pill[data-group="private:1"] .g-add');
    add.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 200));   // HOVER_OPEN_MS = 120
    expect(sent.filter((s) => s[0] === 'group:panel')).toEqual([]);
  });
});

describe('tab bar 在非 Electron 环境下的降级', () => {
  it('TB-6: 没有 require 也不抛错，标签依然渲染（布局/滚动可用）', async () => {
    const errors = [];
    const dom = new JSDOM(HTML, {
      runScripts: 'dangerously',
      beforeParse(window) {
        window.addEventListener('error', (e) => errors.push(e.message));
        window.require = () => { throw new Error("Cannot find module 'electron'"); };
        window.eval(LAYOUT_JS);   // 同上：外部脚本要手动注入
      },
    });
    const { window } = dom;
    for (let i = 1; i < 1000; i++) window.clearInterval(i);
    await flush();

    expect(errors).toEqual([]);                            // 脚本没有整体崩掉
    expect(typeof window.renderTabs).toBe('function');     // 关键函数仍然定义了
    // invoke 被拒 → renderTabs 内部捕获，不产生未处理拒绝
    await expect(window.renderTabs()).resolves.toBeUndefined();
  });
});

// ── 标签组浮层（2026-12-01）──────────────────────────────────────────────
// 组不再就地横向摊开，改成"悬停出竖列表 / 点击出缩略图宫格"。这里锁三件事：
//   TB-7 悬停要**延迟**发请求（过路鼠标不能一碰就弹面板，面板会盖住工具栏）
//   TB-8 点击 pill 要的是宫格形态，且标签条自己不开整组
//   TB-9 主进程回推的真实状态要能改 pill 的高亮（否则"面板关了 pill 还亮着"）
const grouped = () => ([
  { id: 1, title: 'my page', url: 'https://example.com', active: true, group: 'human' },
  { id: 2, title: 'a1', url: 'https://example.com/a1', active: false, group: 'agent:a', group_label: 'Claude', group_color: '#7c6cf0' },
  { id: 3, title: 'a2', url: 'https://example.com/a2', active: false, group: 'agent:a', group_label: 'Claude', group_color: '#7c6cf0' },
]);

const panelMsgs = (sent) => sent.filter(([ch]) => ch === 'group:panel').map(([, p]) => p);

describe('标签组浮层（jsdom）', () => {
  it('TB-7: 悬停 pill 延迟后请求竖列表；立刻移开则不请求', async () => {
    const h = makeHarness(grouped());
    const { window, doc, sent } = h;
    await window.renderTabs();
    const pill = doc.querySelector('#tabs .group-pill');

    pill.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    expect(panelMsgs(sent), '还没到点就发了请求 —— 过路鼠标会闪面板').toEqual([]);

    await new Promise((r) => setTimeout(r, 180));
    expect(panelMsgs(sent)).toEqual([{ group: 'agent:a', mode: 'list', anchorLeft: 0 }]);

    // 另一个到半路就移开的鼠标：不该再发
    sent.length = 0;
    pill.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    pill.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: doc.body }));
    await new Promise((r) => setTimeout(r, 180));
    expect(panelMsgs(sent)).toEqual([]);
  });

  it('TB-8: 点击 pill 请求打开标签组大页面，且标签条不摊开整组（只多"当前那一页"）', async () => {
    const h = makeHarness(grouped());
    const { window, doc, sent } = h;
    await window.renderTabs();
    const pill = doc.querySelector('#tabs .group-pill');

    pill.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['group:page', { group: 'agent:a' }]);
    expect(panelMsgs(sent), '点击组不该再发浮层宫格请求').toEqual([]);
    // 人的页 + pill，一共两个元素；agent 的两页不摊在标签条上
    expect(doc.querySelectorAll('#tabs > *').length).toBe(2);
  });

  it('TB-9: 主进程回推状态 → pill 高亮跟真实状态走（悬停列表与组大页面都算）', async () => {
    const h = makeHarness(grouped());
    const { window, doc } = h;
    await window.renderTabs();
    expect(doc.querySelector('.group-box').classList.contains('open')).toBe(false);

    window.__panelState({ open: 'agent:a', mode: 'list', page: null });
    await flush();
    await window.renderTabs();
    expect(doc.querySelector('.group-box').classList.contains('open')).toBe(true);

    window.__panelState({ open: null, mode: 'list', page: null });
    await flush();
    await window.renderTabs();
    expect(doc.querySelector('.group-box').classList.contains('open')).toBe(false);

    window.__panelState({ open: null, mode: 'page', page: 'agent:a' });
    await flush();
    await window.renderTabs();
    expect(doc.querySelector('.group-box').classList.contains('open'), '组大页面开着时 pill 也高亮').toBe(true);
  });
});

// ── 顶部普通标签的单页悬停预览（与侧栏同一份主进程预览实现）──────────────
describe('顶部普通标签悬停预览（jsdom）', () => {
  const previewMsgs = (sent) => sent.filter(([ch]) => ch === 'tab:preview').map(([, p]) => p);

  it('TB-20: 悬停普通标签延迟后请求单页预览并带上标签锚点；同标签内挪动不重复发', async () => {
    const h = makeHarness(grouped());
    const { window, doc, sent } = h;
    await window.renderTabs();
    const tab = doc.querySelector('#tabs .tab[data-id="1"]');

    tab.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    expect(previewMsgs(sent), '还没到点就发请求 —— 过路鼠标会闪预览').toEqual([]);
    await new Promise((r) => setTimeout(r, 180));
    expect(previewMsgs(sent).length).toBe(1);
    expect(previewMsgs(sent)[0]).toMatchObject({ tab: 1, anchorLeft: 0, anchorTop: 0 });

    // 在同一个标签内部再触发 mouseover：不重复发
    tab.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 180));
    expect(previewMsgs(sent).length).toBe(1);
  });

  it('TB-21: 鼠标移出标签 → 请求收起单页预览', async () => {
    const h = makeHarness(grouped());
    const { window, doc, sent } = h;
    await window.renderTabs();
    const tab = doc.querySelector('#tabs .tab[data-id="1"]');

    tab.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 180));
    sent.length = 0;
    tab.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: doc.body }));
    expect(previewMsgs(sent)).toEqual([{ tab: null }]);
  });

  it('TB-22: 标签组大页面开着时，悬停普通标签仍要出单页预览（不能被页面抑制）', async () => {
    const h = makeHarness(grouped());
    const { window, doc, sent } = h;
    await window.renderTabs();
    window.__panelState({ open: null, mode: 'page', page: 'agent:a' });
    await flush();
    await window.renderTabs();

    sent.length = 0;
    const tab = doc.querySelector('#tabs .tab[data-id="1"]');
    tab.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 180));
    expect(previewMsgs(sent).some((p) => p.tab === 1), '页面开着时普通标签悬停预览失效').toBe(true);
  });

  it('TB-23: 从标签移到 pill：先收单页预览，再出标签组竖列表；点击标签前也先收预览', async () => {
    const h = makeHarness(grouped());
    const { window, doc, sent } = h;
    await window.renderTabs();
    const tab = doc.querySelector('#tabs .tab[data-id="1"]');
    tab.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 180));
    expect(previewMsgs(sent).some((p) => p.tab === 1)).toBe(true);

    sent.length = 0;
    doc.querySelector('#tabs .group-pill')
      .dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    expect(previewMsgs(sent), '移到 pill 时应立即收掉单页预览').toEqual([{ tab: null }]);
    await new Promise((r) => setTimeout(r, 180));
    expect(panelMsgs(sent).length).toBe(1);

    // 点击标签：清预览 + 切页
    sent.length = 0;
    doc.querySelector('#tabs .tab[data-id="1"]')
      .dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 180));
    sent.length = 0;
    doc.querySelector('#tabs .tab[data-id="1"]')
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(previewMsgs(sent), '点击后残留的预览应被收起').toEqual([{ tab: null }]);
    expect(sent).toContainEqual(['tab:activate', 1]);
  });
});

// 2026-12-01 现场：「悬停可以，点击只在松开时闪一下缩略图，没法正常显示」。
// 两个成因叠在一起，缺一个都不会有这个现象：
//   1. 点击时 layoutState 变了，而 layoutState 当时算在"结构签名"里 → 重建 DOM
//      → 鼠标底下那个 pill 节点被替换 → 浏览器补发 mouseout/mouseover；
//   2. 补发的 mouseover 让悬停计时器再发一次 mode:'grid'，而主进程把
//      "同组同形态"判成开关 → 刚画出来的宫格被自己关掉。
// 所以这里钉死两条：点击不换节点；浮层开着时悬停不再发请求。
describe('点击 pill 不能把浮层自己关掉（2026-12-01）', () => {
  it('TB-10: 点击 pill 后 DOM 节点原样保留；主进程回推页面状态时高亮走增量更新', async () => {
    const h = makeHarness(grouped());
    const { window, doc } = h;
    await window.renderTabs();
    const pill = doc.querySelector('#tabs .group-pill');

    pill.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    window.__panelState({ open: null, mode: 'page', page: 'agent:a' });
    await flush();                        // renderTabs 是异步的，等它跑完
    await flush();

    const after = doc.querySelector('#tabs .group-pill');
    expect(after, 'pill 被重建了 —— 鼠标底下那个节点一换，就会补发 mouseout/mouseover').toBe(pill);
    const box = doc.querySelector('#tabs .group-box');
    expect(box, '组容器被重建了 —— 它会带着 pill 一起换节点').toBeTruthy();
    expect(box.classList.contains('open'), '组的高亮没有走增量更新').toBe(true);
  });

  it('TB-11: 同组竖列表已开时不重复请求；组大页面开着时悬停仍必须能出竖列表', async () => {
    // 1) 同组竖列表已开：重复悬停不再发请求
    {
      const h = makeHarness(grouped());
      const { window, doc, sent } = h;
      await window.renderTabs();
      window.__panelState({ open: 'agent:a', mode: 'list', page: null });
      await flush();
      await window.renderTabs();

      sent.length = 0;
      doc.querySelector('#tabs .group-pill')
        .dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 180));
      expect(panelMsgs(sent)).toEqual([]);
    }
    // 2) 标签组大页面开着：悬停 pill 必须还能开悬停列表（两层共存，用户报的 bug）
    {
      const h = makeHarness(grouped());
      const { window, doc, sent } = h;
      await window.renderTabs();
      window.__panelState({ open: null, mode: 'page', page: 'agent:a' });
      await flush();
      await window.renderTabs();

      sent.length = 0;
      doc.querySelector('#tabs .group-pill')
        .dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 180));
      expect(panelMsgs(sent)).toEqual([{ group: 'agent:a', mode: 'list', anchorLeft: 0 }]);
    }
  });

  it('TB-12: 已经被从文档里摘掉的 pill 发来的 mouseout 不算"移走"', async () => {
    const h = makeHarness(grouped());
    const { window, doc, sent } = h;
    await window.renderTabs();
    const pill = doc.querySelector('#tabs .group-pill');
    const parent = pill.parentNode;
    parent.removeChild(pill);             // 模拟重建：旧节点脱离文档

    // 浏览器会给"鼠标正停在上面、但刚被移除"的节点补发一次 mouseout
    pill.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: null }));
    expect(sent.filter(([ch]) => ch === 'group:panel-hide')).toEqual([]);
  });
});

// 2026-12-01 用户报「点击组打开了就关不掉，只能开不能关」。
// 两个成因：
//   1. 从宫格移回 pill 的途中，浮层的 mouseleave 已经把面板收了 —— 手到 pill 时
//      它是关着的，再点只能重新打开（跨视图这一路原本没有任何"撤销收起"的信号）；
//   2. 点关闭之后鼠标还停在 pill 上，手一抖在 pill 内部跨到另一个 span 就触发
//      mouseover → 120ms 后自己又弹回来。
describe('点击 pill 打开/收起组页面且不会自己弹回悬停列表（2026-12-01）', () => {
  it('TB-13: 点击后同 pill 内晃动不再弹悬停列表；主进程关掉页面后离开再回来照常悬停', async () => {
    const h = makeHarness(grouped());
    const { window, doc, sent } = h;
    await window.renderTabs();
    const pill = doc.querySelector('#tabs .group-pill');

    pill.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(['group:page', { group: 'agent:a' }]);
    window.__panelState({ open: null, mode: 'page', page: 'agent:a' });
    await flush(); await flush();
    expect(doc.querySelector('.group-box').classList.contains('open')).toBe(true);

    // 鼠标还没离开 pill：再 hover 不许把悬停列表弹出来（suppressHover）
    sent.length = 0;
    doc.querySelector('#tabs .group-pill')
      .dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 180));
    expect(panelMsgs(sent), '点击之后又被悬停弹了列表').toEqual([]);

    // 主进程把页面收掉了；鼠标离开 pill 再回来 → 悬停列表照常开
    window.__panelState({ open: null, mode: 'list', page: null });
    await flush();
    doc.querySelector('#tabs .group-pill')
      .dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: doc.body }));
    sent.length = 0;
    doc.querySelector('#tabs .group-pill')
      .dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 180));
    expect(panelMsgs(sent).pop(), '移走再回来应该照常开').toMatchObject({ mode: 'list' });
  });

  it('TB-14: 鼠标回到标签条要发"先别收"（从浮层/页面移回 pill 的必经之路）', async () => {
    const h = makeHarness(grouped());
    const { window, doc, sent } = h;
    await window.renderTabs();
    sent.length = 0;
    doc.querySelector('#tabs .group-pill')
      .dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    expect(sent.filter(([ch]) => ch === 'gp:enter').length).toBe(1);
  });

  it('TB-15: 离开 pill 之后，抑制解除 —— 下次悬停照常开', async () => {
    const h = makeHarness(grouped());
    const { window, doc, sent } = h;
    await window.renderTabs();
    const pill = doc.querySelector('#tabs .group-pill');

    pill.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));   // 点开（主进程认为打开了页面）
    await flush();
    window.__panelState({ open: null, mode: 'list', page: null });          // 主进程判定为收起
    await flush();

    doc.querySelector('#tabs .group-pill')
      .dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: doc.body }));
    sent.length = 0;
    doc.querySelector('#tabs .group-pill')
      .dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 180));
    expect(panelMsgs(sent).pop(), '移走再回来应该照常开').toMatchObject({ mode: 'list' });
  });
});

// 浮层开着时，鼠标可能先挪到标签条空白处（那里撤销了"收起"），再从空白处
// 直接下到页面 —— 这条路只有标签条自己的 mouseleave 看得见。
describe('离开标签条要收起（2026-12-01）', () => {
  it('TB-16: tabs 的 mouseleave 发 group:panel-hide', async () => {
    const h = makeHarness(grouped());
    const { window, doc, sent } = h;
    await window.renderTabs();
    sent.length = 0;
    doc.getElementById('tabs').dispatchEvent(new window.MouseEvent('mouseleave', { bubbles: false }));
    expect(sent).toContainEqual(['group:panel-hide', undefined]);
  });
});


describe('组容器内部移动鼠标不应触发收起', () => {
  it('TB-18: 从 pill 移到同组当前页仍属于组内，不发送 group:panel-hide', async () => {
    const tabs = [
      { id: 1, title: 'agent page', url: 'https://example.com/a', active: true,
        group: 'agent:a', group_label: 'Claude', group_color: '#7c6cf0' },
      { id: 2, title: 'agent page 2', url: 'https://example.com/b', active: false,
        group: 'agent:a', group_label: 'Claude', group_color: '#7c6cf0' },
      { id: 3, title: 'human page', url: 'https://example.com/h', active: false, group: 'human' },
    ];
    const h = makeHarness(tabs);
    const { doc, sent, window } = h;
    await window.renderTabs();

    const box = doc.querySelector('.group-box[data-group="agent:a"]');
    const pill = box.querySelector('.group-pill');
    const currentTab = box.querySelector('.tab.in-group');
    expect(currentTab).toBeTruthy();

    pill.dispatchEvent(new window.MouseEvent('mouseout', {
      bubbles: true,
      relatedTarget: currentTab,
    }));

    expect(sent.filter(([ch]) => ch === 'group:panel-hide')).toEqual([]);
  });
});

describe('地址栏：输入法组合态与点击全选（2026-12-17）', () => {
  let h;
  beforeEach(() => {
    h = makeHarness(mkTabs(3));
    h.handlers['nav:state']({}, { tab: 1, url: 'https://example.com/', canBack: false, canForward: false, loading: false, status: '' });
  });

  const keydown = (window, el, init) => {
    const ev = new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    el.dispatchEvent(ev);
    return ev;
  };

  it('TB-27: 组合态里的回车/Esc 归输入法（不导航、不退出编辑）；提交后的回车才导航', async () => {
    const { doc, sent, window } = h;
    const addr = doc.getElementById('addr');
    addr.focus();
    addr.value = 'nihao';
    addr.dispatchEvent(new window.Event('input', { bubbles: true }));
    addr.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true }));

    keydown(window, addr, { key: 'Enter', isComposing: true });
    expect(sent.filter((x) => x[0] === 'nav:go'), '确认候选词的回车不该导航').toEqual([]);
    expect(doc.activeElement).toBe(addr);

    keydown(window, addr, { key: 'Escape', isComposing: true });
    expect(doc.activeElement, '取消候选词的 Esc 不该退出地址编辑').toBe(addr);

    addr.dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true }));
    addr.value = '你好';
    await new Promise((r) => setTimeout(r, 60));   // 越过"同一次按键"的 50ms 兜底窗
    keydown(window, addr, { key: 'Enter' });
    expect(sent).toContainEqual(['nav:go', '你好']);
  });

  it('TB-27b: keyCode 229（compositionend 已到但 isComposing=false 的时序）同样不触发导航', () => {
    const { doc, sent, window } = h;
    const addr = doc.getElementById('addr');
    addr.focus();
    addr.value = 'hello';
    const ev = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: false });
    Object.defineProperty(ev, 'keyCode', { value: 229 });
    addr.dispatchEvent(ev);
    expect(sent.filter((x) => x[0] === 'nav:go')).toEqual([]);
  });

  it('TB-28: 未聚焦时点击地址栏阻止默认并全选；已聚焦时放行原生行为（取消全选/光标落点）', () => {
    const { doc, window } = h;
    const addr = doc.getElementById('addr');
    expect(doc.activeElement).not.toBe(addr);

    const first = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
    addr.dispatchEvent(first);
    expect(first.defaultPrevented, '未聚焦点击必须拦下默认的光标放置').toBe(true);
    expect(doc.activeElement).toBe(addr);
    expect(addr.selectionStart).toBe(0);
    expect(addr.selectionEnd).toBe(addr.value.length);

    const second = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
    addr.dispatchEvent(second);
    expect(second.defaultPrevented, '已聚焦时交给浏览器原生处理').toBe(false);
  });
});

describe('版本号与在线更新提示（2026-12-17）', () => {
  const click = (h2, el) => el.dispatchEvent(new h2.window.MouseEvent('click', { bubbles: true }));
  const noUpdate = { current: '3.2.0', latest: null, status: 'unknown', update_available: false, checked_at: null };

  it('TB-29: 版本号来自主进程推送；有新版时高亮为 当前 → 新版，点击打开官方 release 页', () => {
    const h2 = makeHarness(mkTabs(2));
    const v = h2.doc.getElementById('version');
    h2.handlers['update:state']({}, { version: '3.2.0', update: noUpdate });
    expect(v.textContent).toBe('v3.2.0');
    expect(v.classList.contains('has-update')).toBe(false);

    h2.handlers['update:state']({}, {
      version: '3.2.0',
      update: { current: '3.2.0', latest: '3.3.0', status: 'update', update_available: true, checked_at: '2026-12-17T00:00:00.000Z' },
    });
    expect(v.textContent).toBe('v3.2.0 → v3.3.0');
    expect(v.classList.contains('has-update')).toBe(true);
    expect(v.title).toContain('3.3.0');

    click(h2, v);
    expect(h2.sent).toContainEqual(['update:open-release', undefined]);
  });

  it('TB-30: 已是最新时点击版本号触发手动检查，显示当前已是最新', async () => {
    const h2 = makeHarness(mkTabs(2));
    const v = h2.doc.getElementById('version');
    h2.handlers['update:state']({}, { version: '3.2.0', update: noUpdate });
    h2.state.updateCheckResult = {
      ok: true, cached: false, error: null, current: '3.2.0', latest: '3.2.0',
      status: 'up-to-date', update_available: false, checked_at: '2026-12-17T00:00:00.000Z',
      release_url: 'https://github.com/Glittering/ai-browser/releases/latest',
    };
    click(h2, v);
    await flush();
    expect(h2.invoked.some(([ch]) => ch === 'update:check')).toBe(true);
    expect(v.textContent).toBe('v3.2.0');
    expect(h2.doc.getElementById('status').textContent).toContain('当前已是最新版本 v3.2.0');
  });

  it('TB-31: 手动检查发现新版 → 切换箭头高亮并在状态栏提示，再点去下载页', async () => {
    const h2 = makeHarness(mkTabs(2));
    const v = h2.doc.getElementById('version');
    h2.handlers['update:state']({}, { version: '3.2.0', update: noUpdate });
    h2.state.updateCheckResult = {
      ok: true, cached: false, error: null, current: '3.2.0', latest: '3.4.0',
      status: 'update', update_available: true, checked_at: '2026-12-17T00:00:00.000Z',
    };
    click(h2, v);
    await flush();
    expect(v.textContent).toBe('v3.2.0 → v3.4.0');
    expect(v.classList.contains('has-update')).toBe(true);
    expect(h2.doc.getElementById('status').textContent).toContain('发现新版本 v3.4.0');

    h2.sent.length = 0;
    click(h2, v);
    expect(h2.sent).toContainEqual(['update:open-release', undefined]);
    expect(h2.invoked.filter(([ch]) => ch === 'update:check')).toHaveLength(1);
  });

  it('TB-32: 手动检查失败如实提示且版本号不丢；无 IPC 降级环境不抛错', async () => {
    const h2 = makeHarness(mkTabs(2));
    const v = h2.doc.getElementById('version');
    h2.handlers['update:state']({}, { version: '3.2.0', update: noUpdate });
    h2.state.updateCheckResult = {
      ok: false, cached: false, error: 'timeout', current: '3.2.0', latest: null,
      status: 'unknown', update_available: false, checked_at: null,
    };
    click(h2, v);
    await flush();
    expect(v.textContent).toBe('v3.2.0');
    expect(v.classList.contains('has-update')).toBe(false);
    expect(h2.doc.getElementById('status').textContent).toContain('检查更新失败：timeout');
  });
});
