// test_page_manager.js — 真的 `new PageManager()` 跑起来的行为判据。
//
// # 为什么必须补这一份（2026-11-01，审计 C12）
//
// `tests/` 里此前**从来没有构造过真的 PageManager** —— `test_ws_handlers` /
// `test_act_params` / `test_cli_call` 里的 `makePageManager()` 都是手写的对象
// 字面量，它们测的是 ws_server 怎么调它，而不是它自己怎么干活。后果是
// `page_manager.js` 这 5800 行里任何一处写错（条件写反、per-tab 状态漏清、
// 归属判错）都只能靠 27 个要起真 Electron 的 e2e 去发现，而 e2e 在 CI 里根本
// 不跑。
//
// # 做法
//
// 用 `vi.mock('electron')` 提供 WebContentsView / ipcMain / nativeImage / webContents
// 的最小可用实现，真构造、真调方法、真收 IPC。判据只看**可观察结果**：
// 状态表里还剩什么、pending 有没有被认领、Promise 有没有按预期 reject。
//
// 不追求覆盖所有方法（那等于重写 Electron），只钉住历史上真出过事的三类：
//   1. 关 tab 的 per-tab 清理（泄漏过两轮，见 shared/tab_state.cjs）
//   2. IPC 回执的归属（2026-10-31 的页面伪造树，见 shared/ipc_guard.cjs）
//   3. 悬空 webContents 与超时兜底（2026-10-30 白屏事故）

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
// ⚠️ 顺序有意义：'electron' 的 mock 工厂在第一次有人 import electron 时执行，
// 而 page_manager 顶层就 import 了 electron。electronMock 放前面，工厂才会在
// 我们这个模块的绑定就绪之后跑。
import * as electronMock from 'electron';
import { PageManager } from '../src/main/page_manager.js';
import { recentErrors } from '../src/main/error_log.js';
import { config } from '../src/shared/config.js';
import tabState from '../src/shared/tab_state.cjs';

// 工厂必须是 **async**：非 async 的工厂会被 hoist 到 import 之前执行，那时
// `node:events` 还没初始化，工厂里的 `class X extends EventEmitter` 会撞 TDZ
// （现象是一句毫无线索的 "Cannot access '__vi_import_0__' before initialization"）。
vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('node:events');

  const ipcMain = new EE();
  ipcMain.handle = (channel, fn) => { ipcMain.on('handle:' + channel, fn); };
  ipcMain.removeHandler = () => {};

  let seq = 0;
  class FakeWebContents extends EE {
    constructor() {
      super();
      this.id = ++seq;
      this.sent = [];          // [channel, payload]
      this.url = 'about:blank';
      this.title = '';
      this.destroyed = false;
      this.userAgent = '';
      this.zoom = 1;
      this.debugger = {
        attached: false,
        on: () => {},
        attach: () => { this.debugger.attached = true; },
        detach: () => { this.debugger.attached = false; },
        isAttached: () => this.debugger.attached,
        sendCommand: async () => ({}),
      };
      // 导航历史（Electron 45 的 navigationHistory）。两个决策都靠它：
      // "失败的那一发有没有占住当前条目"（决定错误页 replace 还是 push）、
      // "普通页面能不能后退"。默认只有一条 about:blank。
      this.historyEntries = [{ url: 'about:blank' }];
      this.historyIndex = 0;
      this.navigationHistory = {
        canGoBack: () => this.historyIndex > 0,
        canGoForward: () => this.historyIndex < this.historyEntries.length - 1,
        goBack: () => {
          if (this.historyIndex > 0) {
            this.historyIndex -= 1;
            this.url = this.historyEntries[this.historyIndex].url;
          }
        },
        goForward: () => {
          if (this.historyIndex < this.historyEntries.length - 1) {
            this.historyIndex += 1;
            this.url = this.historyEntries[this.historyIndex].url;
          }
        },
        getAllEntries: () => this.historyEntries.slice(),
        getActiveIndex: () => this.historyIndex,
        goToIndex: (i) => {
          if (i >= 0 && i < this.historyEntries.length) {
            this.historyIndex = i;
            this.url = this.historyEntries[i].url;
          }
        },
        // 真实语义：删不掉**当前激活**那条（Electron 文档明确写了），
        // 删除点之后的索引自动前移。
        removeEntryAtIndex: (i) => {
          if (i === this.historyIndex) return false;
          if (i < 0 || i >= this.historyEntries.length) return false;
          this.historyEntries.splice(i, 1);
          if (i < this.historyIndex) this.historyIndex -= 1;
          return true;
        },
        length: () => this.historyEntries.length,
      };
    }
    send(channel, payload) { this.sent.push([channel, payload]); }
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    getTitle() { return this.title || ''; }
    getUserAgent() { return this.userAgent; }
    setUserAgent(ua) { this.userAgent = ua; }
    loadURL(url, opts) {
      this.url = url;
      // 第二次参数决定"错误页是顶掉失败条目还是追加一条"（2026-11-29 的修复）。
      // 语义也照着真 Electron 做：replace 只换当前条目，不增长历史。
      this.lastLoadOptions = opts;
      if (opts && opts.replace === true && this.historyIndex >= 0) {
        this.historyEntries[this.historyIndex] = { url };
      } else {
        this.historyEntries.push({ url });
        this.historyIndex = this.historyEntries.length - 1;
      }
      return Promise.resolve();
    }
    // 崩溃自救的落点。`reason` 的判断对不对，只能看这一个计数 ——
    // 回执和广播都可能是"看起来救了"（2026-11-09 白屏：一条都没重载）。
    reload() { this.reloads = (this.reloads || 0) + 1; }
    // 存下 handler，测试才能真的调用它 —— window.open 的两条入口之一
    // （setWindowOpenHandler）的几何判据只能这么测（PM-33）。
    setWindowOpenHandler(fn) { this.windowOpenHandler = fn; }
    setAudioMuted(m) { this.audioMuted = m; }
    isMuted() { return this.audioMuted === true; }
    setZoomFactor(z) { this.zoom = z; }
    getZoomFactor() { return this.zoom; }
    insertCSS() { return Promise.resolve('k'); }
    removeInsertedCSS() { return Promise.resolve(); }
    executeJavaScript() { return Promise.resolve(undefined); }
    focus() {}
    close() { this.destroyed = true; this.emit('destroyed'); }
    inspectElement() {}
    // 一批 PageManager 会碰到的 no-op（列出来是为了**显式**：漏哪个会立刻炸，
    // 而不是被 Proxy 兜住后悄悄走到错的分支）。
    setBackgroundThrottling() {}
    setVisualZoomLevelLimits() { return Promise.resolve(); }
    setZoomLevel() {}
    getZoomLevel() { return 0; }
    sendInputEvent() {}
    isCurrentlyAudible() { return false; }
    getOSProcessId() { return 4242; }
    downloadURL() { return Promise.resolve(); }
    addWordToSpellCheckerDictionary() {}
    capturePage() { return Promise.resolve({ isEmpty: () => false, toPNG: () => Buffer.from('') }); }
    // 重绘计数的落点。热路径到底有没有挂重绘，只有这里能看出来 ——
    // _forceRepaint 的返回值不区分"没挂"和"挂了但合成器没理"。
    invalidate() { this.invalidations = (this.invalidations || 0) + 1; }
    get session() { return { setPermissionRequestHandler: () => {}, cookies: {} }; }
  }

  class FakeView {
    constructor(opts) {
      this.opts = opts || {};
      // 与真 Electron 的 WebContentsView 一致：给了 webContents 就"收养"它，
      // 不再新建（window.open 那条路靠这个把内核建好的页收编成一页）。
      this.webContents = (opts && opts.webContents) ? opts.webContents : new FakeWebContents();
      this.bounds = null;
    }
    setBounds(b) { this.bounds = b; }
    getBounds() { return this.bounds; }
    setBackgroundColor(c) { this.bgColor = c; }
    setAutoResize() {}
    destroy() { this.webContents.close(); }
  }

  const app = new EE();
  app.getPath = () => '/tmp';
  app.isReady = () => true;

  return {
    ipcMain,
    // 45 起视图层是 WebContentsView；BrowserView 只作别名，给"造一个 webContents"
    // 的用例用（它们不关心视图类型，只需要一个带 webContents 的壳）。
    WebContentsView: FakeView,
    BrowserView: FakeView,
    app,
    nativeImage: {
      createFromBuffer: () => ({ isEmpty: () => false, toPNG: () => Buffer.from(''), getSize: () => ({ width: 1, height: 1 }) }),
      createFromPath: () => ({ isEmpty: () => true }),
    },
    webContents: { getAllWebContents: () => [], fromId: () => null },
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler: () => {},
        cookies: { get: async () => [], set: async () => {}, flushStore: async () => {} },
      }),
    },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
  };
});

// PageManager 只用窗口的 getContentBounds / contentView / on / emit /
// isVisible / isMinimized（后两个是取帧档位的分水岭）。
function freshWindow() {
  const win = new EventEmitter();
  win.getContentBounds = () => ({ x: 0, y: 0, width: 1280, height: 800 });
  // contentView 按真实语义模拟：children 是子视图数组，重复 addChildView 会把
  // 视图移到末尾（= 最上层）。_raiseView 的"置顶"就靠这条，mock 不照做的话
  // 测试会以为置顶没生效。
  const children = [];
  win.contentView = {
    children,
    addChildView: (v) => {
      const i = children.indexOf(v);
      if (i >= 0) children.splice(i, 1);
      children.push(v);
    },
    removeChildView: (v) => {
      const i = children.indexOf(v);
      if (i >= 0) children.splice(i, 1);
    },
  };
  win.setBrowserView = () => {};
  win.removeBrowserView = () => {};
  win.isDestroyed = () => false;
  win.isFocused = () => true;
  // 取帧档位的分水岭要用（见 _isCoveredByOtherTab）：真实窗口默认可见。
  // 写成可覆盖的普通属性，PM-28 要逐格改它、最后 delete 掉模拟"问不到"。
  win.isVisible = () => true;
  win.isMinimized = () => false;
  win.focus = () => {};
  return win;
}

let pm;

beforeEach(() => {
  // IPC 监听挂在模块级 ipcMain 上：不清会把上一个用例的实例留在 EventEmitter
  // 里（这本身就是"清理必须靠登记表"的一个来源场景）。
  electronMock.ipcMain.removeAllListeners();
  pm = new PageManager(freshWindow());
});

afterEach(() => {
  electronMock.ipcMain.removeAllListeners();
});

describe('PageManager 真的能构造起来（闸门）', () => {
  it('PM-1 构造后状态表为空', () => {
    expect(pm.tabs.size).toBe(0);
    expect(pm.activeTab).toBe(null);
  });

  it('PM-2 newTab 登记视图、设 activeTab、preload 指向真实文件', () => {
    const tid = pm.newTab('https://example.com/');
    expect(tid, 'newTab 的返回值是 tabId（既有契约）').toBe(1);
    const view = pm.tabs.get(tid);
    expect(pm.tabs.size).toBe(1);
    expect(pm.activeTab).toBe(1);
    // preload 路径写错（比如 .js）不会报错，只会静默不注入，然后所有读树超时。
    expect(String(pm._preloadPath)).toMatch(/preload[\\/]bridge\.cjs$/);
    expect(view.opts.webPreferences.contextIsolation).toBe(true);
    expect(view.opts.webPreferences.nodeIntegration).toBe(false);
  });
});

describe('关 tab 的 per-tab 清理（Bug 5 / tab_state.cjs 的真实行为）', () => {
  it('PM-3 closeTab 之后，所有 Map/Set 容器里都不再有这个 tabId', () => {
    const tid = pm.newTab('https://a.example/');

    // 只核对**登记表**里的容器：`subscriptions` / `_wsClients` / `_groups` 是
    // 会话/分组级的，本来就不该跟着 tab 走（我第一版把"所有 Map/Set"都当成
    // per-tab，直接红了 11 条 —— 那是判据写宽了，不是代码有问题）。
    const PER_TAB = tabState.PER_TAB;
    for (const row of PER_TAB) {
      const c = pm[row.field];
      if (!c) continue;
      if (row.byValue) c.set('binding-' + tid, tid);
      else if (c instanceof Set) c.add(tid);
      else if (c instanceof Map) c.set(tid, row.timers ? setTimeout(() => {}, 100) : { marker: row.field });
    }
    expect(PER_TAB.length, '登记表不该是空的（否则这条用例空转）').toBeGreaterThan(10);

    pm.closeTab(tid);

    const leftovers = [];
    for (const row of PER_TAB) {
      const c = pm[row.field];
      if (!c) continue;
      if (row.byValue) {
        if (typeof c.entries === 'function') {
          for (const [, v] of c.entries()) if (v === tid) leftovers.push(row.field);
        }
      } else if (typeof c.has === 'function' && c.has(tid)) {
        leftovers.push(row.field);
      }
    }
    expect(leftovers, '这些登记在册的 per-tab 容器在关 tab 后还留着条目：' + leftovers.join(', ')).toEqual([]);
  });

  it('PM-4 tabId 会被复用 → 新 tab 不许继承上一任的自救状态', () => {
    const tid = pm.newTab('https://a.example/');
    pm._paintState.set(tid, 'already-healed');   // 模拟"上一任已经自救过两步"
    pm.closeTab(tid);
    expect(pm._paintState.has(tid)).toBe(false);
  });
});

describe('IPC 回执的归属（页面伪造树那条路）', () => {
  it('PM-5 同 tab 的回执被认领', async () => {
    const tid = pm.newTab('https://a.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    expect(entry, 'getTree 必须先发出 ai:extract 才能谈回执').toBeTruthy();
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, { id: entry[1].id, tree: { role: 'Root' }, context: {} });
    await expect(p).resolves.toBeTruthy();
  });

  it('PM-6 别的 tab 撞号回执必须被丢弃（不 resolve）', async () => {
    const tidA = pm.newTab('https://a.example/');
    const a = pm.tabs.get(tidA);
    const p = pm.getTree(false, tidA);
    const payload = a.webContents.sent.find(([ch]) => ch === 'ai:extract')[1];

    // 任何不是本应用标签页的 webContents 发一条 id 相同的回执
    const stranger = new electronMock.BrowserView().webContents;
    electronMock.ipcMain.emit('ai:tree', { sender: stranger }, { id: payload.id, tree: { role: 'Fake' }, context: {} });

    let settled = false;
    p.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled, '伪造回执把 pending 认领了 —— 页面就能喂假树').toBe(false);

    // 正确的那条仍然有效（证明"拒绝"没有把通道弄死）
    electronMock.ipcMain.emit('ai:tree', { sender: a.webContents }, { id: payload.id, tree: { role: 'Root' }, context: {} });
    await expect(p).resolves.toBeTruthy();
  });

  it('PM-7 渲染器崩溃（webContents 被换掉）后，pending 靠超时释放而不是永久挂着', async () => {
    const tid = pm.newTab('https://a.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    // 崩溃 + reload：对象身份变了，`_tabIdForContents` 再也认不出旧 sender
    view.webContents = new electronMock.BrowserView().webContents;
    const t0 = Date.now();
    await expect(p).rejects.toThrow(/timeout/i);
    expect(Date.now() - t0).toBeLessThan(9000);
  }, 15000);
});

describe('渲染进程退出后的自救（2026-11-09 白屏）', () => {
  // 事故形态：GPU 的 command buffer 失效后，Chromium 把**全部**渲染进程按
  // `clean-exit`（exit_code=1）结束。旧判据 `reason === 'clean-exit' → return`
  // 认为这是正常退出，于是一个都没重载 —— 9 个标签永久白屏。
  // 判据必须是"这一页还在不在我们手里"，而不是 reason。

  it('PM-62 clean-exit 但 tab 还在 → 必须重载（否则永久白屏）', () => {
    const tid = pm.newTab('https://cascade.example/');
    const view = pm.tabs.get(tid);
    view.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 1 });
    expect(view.webContents.reloads).toBe(1);
  });

  it('PM-63 我们主动关掉的 tab（已从 tabs 摘除）→ 不许复活', () => {
    const tid = pm.newTab('https://closed.example/');
    const view = pm.tabs.get(tid);
    pm.closeTab(tid);
    expect(pm.tabs.has(tid)).toBe(false);
    view.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 });
    expect(view.webContents.reloads || 0).toBe(0);
  });

  it('PM-64 15 秒内只救一次：崩了又崩说明是死循环，不能反复闪', () => {
    const tid = pm.newTab('https://loop.example/');
    const view = pm.tabs.get(tid);
    view.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 });
    view.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 });
    expect(view.webContents.reloads).toBe(1);
  });

  it('PM-65 几秒内多个渲染进程退出 → 落一条 render_cascade 汇总（下次一眼认出不是单页崩溃）', async () => {
    const a = pm.newTab('https://a1.example/');
    const b = pm.newTab('https://b1.example/');
    pm.tabs.get(a).webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 1 });
    pm.tabs.get(b).webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 1 });
    await new Promise((r) => setTimeout(r, 1200)); // 汇总等 1 秒（让后到的也进同一条）
    const cascades = recentErrors(20, 'render_cascade').items;
    expect(cascades.length).toBeGreaterThan(0);
    const last = cascades[cascades.length - 1];
    expect(last.count).toBeGreaterThanOrEqual(2);
    expect(last.tabs).toContain(a);
    expect(last.tabs).toContain(b);
  }, 8000);
});

describe('文档导航的 UA-CH 出口补头（_installClientHintBridge）', () => {
  // 假 session：只记录挂上去的 filter 与 listener，然后由用例亲手调那个 listener。
  // 判据是"发出去的请求头长什么样"，不是"源码里有没有这行"。
  function stubSession() {
    const rec = { calls: [] };
    return {
      webRequest: {
        onBeforeSendHeaders: (filter, listener) => { rec.filter = filter; rec.listener = listener; },
      },
      rec,
    };
  }

  function run(listener, requestHeaders) {
    let out = null;
    listener({ requestHeaders }, (r) => { out = r; });
    return out && out.requestHeaders;
  }

  it('PM-8 只挂加密连接（明文上补 critical hints 反而是不一致）', () => {
    const ses = stubSession();
    expect(pm._installClientHintBridge(ses), '装不上就等于没补头').toBe(true);
    expect(ses.rec.filter.urls.sort()).toEqual(['https://*/*', 'wss://*/*']);
    expect(pm._clientHintBridge).toBe(true);
  });

  it('PM-9 缺失才补：内核已经给了 sec-ch-ua 的请求一个字都不许改', () => {
    const ses = stubSession();
    pm._installClientHintBridge(ses);
    const already = { 'sec-ch-ua': '"Chromium";v="130"', 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Windows"' };
    const got = run(ses.rec.listener, { ...already, accept: 'text/html' });
    expect(got['sec-ch-ua']).toBe(already['sec-ch-ua']);
    expect(got['sec-ch-ua-mobile']).toBe('?0');
    expect(got['sec-ch-ua-platform']).toBe('"Windows"');
    // 已存在但大小写不同（Sec-CH-UA）同样算存在 —— 否则补出两个同名头。
    const mixed = run(ses.rec.listener, { 'Sec-CH-UA': '"Chromium";v="130"' });
    expect(Object.keys(mixed).filter((k) => k.toLowerCase() === 'sec-ch-ua').length).toBe(1);
  });

  it('PM-10 补出来的三个头与 UA / userAgentData 同源', () => {
    const ses = stubSession();
    pm._installClientHintBridge(ses);
    const got = run(ses.rec.listener, { 'user-agent': config.identity.userAgent });
    const md = config.identity.metadata;
    expect(got['sec-ch-ua']).toBe(md.brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', '));
    // 冒名 Google Chrome 会让 Google 登录页判 rrk=46（2026-11-05 实测），补头这一层
    // 不许把品牌又改回那个形状 —— 它只能原样转发 metadata。
    expect(got['sec-ch-ua']).not.toContain('"Google Chrome"');
    expect(got['sec-ch-ua-platform']).toBe(`"${md.platform}"`);
    expect(got['sec-ch-ua-mobile']).toBe('?0');
    // 版本必须与 UA 里那个大版本一致，否则又是"UA 说一套、hint 说另一套"。
    expect(got['sec-ch-ua']).toContain(`;v="${config.identity.chromeMajor}"`);
  });

  it('PM-10b 权限查询不许对隐私项报 granted（只装 request 一侧时每一项都是 granted）', () => {
    // 2026-11-06 实测：只装 setPermissionRequestHandler 时，页面里
    // navigator.permissions.query({name:'camera'}) 一类**全部**返回 "granted"
    // （真 Chrome 全新 profile 全是 "prompt"）。没有哪个真人浏览器预授权摄像头和
    // 麦克风 —— 这个组合本身就是"我不是正常人"，风控读它。
    const seen = {};
    pm._session = {
      setPermissionRequestHandler: (h) => { seen.request = h; },
      setPermissionCheckHandler: (h) => { seen.check = h; },
    };
    pm._setupPermissions();
    expect(typeof seen.check, 'check 这一侧必须也装上，否则查询恒为 granted').toBe('function');
    for (const p of ['geolocation', 'camera', 'microphone', 'notifications', 'clipboard-read']) {
      expect(seen.check(null, p), p + ' 不许报 granted').toBe(false);
    }
    // 白名单里的照旧放行：它们不是查询项，是真动作（agent 的复制/全屏/指针锁要用）。
    for (const p of ['pointerLock', 'clipboard-sanitized-write', 'fullscreen']) {
      expect(seen.check(null, p), p).toBe(true);
    }
    // 显式放开（AI_BROWSER_PERMISSIONS="*"）时两边一起放开 —— 不能只放开 request。
    const old = process.env.AI_BROWSER_PERMISSIONS;
    process.env.AI_BROWSER_PERMISSIONS = '*';
    try {
      const seen2 = {};
      pm._session = {
        setPermissionRequestHandler: (h) => { seen2.request = h; },
        setPermissionCheckHandler: (h) => { seen2.check = h; },
      };
      pm._setupPermissions();
      expect(seen2.check(null, 'geolocation')).toBe(true);
    } finally {
      if (old === undefined) delete process.env.AI_BROWSER_PERMISSIONS;
      else process.env.AI_BROWSER_PERMISSIONS = old;
    }
  });

  it('PM-11 AI_BROWSER_CLIENT_HINTS=0 时不装钩子', () => {
    const old = process.env.AI_BROWSER_CLIENT_HINTS;
    process.env.AI_BROWSER_CLIENT_HINTS = '0';
    try {
      const ses = stubSession();
      expect(pm._installClientHintBridge(ses)).toBe(false);
      expect(ses.rec.listener, '关开关后还挂 listener = 关不掉').toBeUndefined();
    } finally {
      if (old === undefined) delete process.env.AI_BROWSER_CLIENT_HINTS;
      else process.env.AI_BROWSER_CLIENT_HINTS = old;
    }
  });

  it('PM-12 补头逻辑抛错时请求照发（callback({})），不能把浏览器的网络掐死', () => {
    const ses = stubSession();
    pm._installClientHintBridge(ses);
    let out = 'not-called';
    ses.rec.listener({ get requestHeaders() { throw new Error('boom'); } }, (r) => { out = r; });
    expect(out).toEqual({});
  });
});

// 这两组钉的是 2026-11-01 从 ai-browser-tmp 合进来的两个修复。它们各自的坑都
// 不在"有没有效"，而在"代价落在哪"：
//   · pending 地址：修复地址栏闪回是对的，但把它写进 list_tabs 的 url 会让
//     agent 把"正在请求"当成"已经到达"，于是去读上一页的 DOM。
//   · 热路径重绘：治旧画面只有 hard（1px 微调）有效，而 2026-10-25 用户报的
//     "一闪一闪、大一下小一下"正是 hard 上了高频路径。所以它必须是开关，不是默认。
describe('加载窗口期的目标地址（_pendingNavUrl / pendingNavUrl）', () => {
  it('PM-13 导航在途：pendingNavUrl 给出目标，但 list_tabs 的 url 仍是已 commit 的地址', async () => {
    const tid = pm.newTab('https://old.example/');
    const wc = pm.tabs.get(tid).webContents;
    // 真 Chromium 在这几百毫秒里 getURL() 返回的就是上一页；假对象会立刻改口，
    // 所以把"还没 commit"显式钉回来 —— 否则这条测的是假对象，不是判据。
    wc.getURL = () => 'https://old.example/';
    wc.getTitle = () => '旧页';

    await pm.navigate('https://target.example/', tid, { waitUntil: 'commit' });

    expect(pm.pendingNavUrl(tid)).toBe('https://target.example/');
    const row = pm.listTabs().find((t) => t.id === tid);
    expect(row.state).toBe('loading');
    expect(row.url, 'url 被 pending 覆盖 = agent 以为已经到了，转头去读上一页的 DOM').toBe('https://old.example/');
    expect(row.pending_url, '加载中的目标要有地方说，但不能占用 url 这一列').toBe('https://target.example/');
    // 地址栏取的正是 pending：人敲进去的那个地址不该闪回上一页。
    expect(pm.pendingNavUrl(tid) || wc.getURL()).toBe('https://target.example/');
  });

  it('PM-14 load 落地后 pending 消失，不会挂着一个永远不加载的地址', async () => {
    const tid = pm.newTab('https://old.example/');
    const wc = pm.tabs.get(tid).webContents;
    await pm.navigate('https://target.example/', tid, { waitUntil: 'commit' });
    wc.emit('did-finish-load');

    expect(pm.pendingNavUrl(tid)).toBe(null);
    expect(pm._pendingNavUrl.has(tid), 'markReady 没清 = 这一列永远脏').toBe(false);
    const row = pm.listTabs().find((t) => t.id === tid);
    expect(row.state).toBe('ready');
    expect(row.pending_url, 'state=ready 还带 pending_url = 两个字段互相打脸').toBeUndefined();
  });

  it('PM-15 关 tab 后 pending 条目跟着消失（登记表真的管到了它）', () => {
    const tid = pm.newTab('https://a.example/');
    pm._tabNavState.set(tid, 'loading');
    pm._pendingNavUrl.set(tid, 'https://b.example/');
    expect(pm.pendingNavUrl(tid)).toBe('https://b.example/');
    pm.closeTab(tid);
    expect(pm._pendingNavUrl.has(tid)).toBe(false);
  });
});

describe('首次真实导航的状态机出口（newTab → beginNav）', () => {
  // 默认路径不再经过占位页：newTab 直接发真实导航。loading / pending 由
  // beginNav 写、由三个出口清 —— 只有一处状态机，失败一次不能永久卡住
  // （2026-11-02：状态机停在 'loading'，pendingNavUrl 的闸门跟着失效）。
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  it('PM-19 首次导航失败：不留在 loading，pending 地址跟着消失', async () => {
    const tid = pm.newTab('https://target.example/');
    const wc = pm.tabs.get(tid).webContents;
    await flush();

    expect(pm._tabNavState.get(tid)).toBe('loading');
    expect(pm.pendingNavUrl(tid)).toBe('https://target.example/');

    wc.emit('did-fail-load', -105, 'ERR_NAME_NOT_RESOLVED', 'https://target.example/', true);

    expect(pm._pendingNavUrl.has(tid), '失败没清 = 地址栏永久挂着一个不会 commit 的目标').toBe(false);
    expect(pm.pendingNavUrl(tid)).toBe(null);
    const row = pm.listTabs().find((t) => t.id === tid);
    expect(row.state, 'state 停在 loading = agent 永远等一个不会来的 ready').not.toBe('loading');
    expect(row.pending_url).toBeUndefined();
  });

  it('PM-20 这一发失败不替接管它的导航改状态（settle 的"还是我的吗"判据）', async () => {
    const tid = pm.newTab('https://target.example/');
    const wc = pm.tabs.get(tid).webContents;
    await flush();

    // 另一次导航接管：pending 换成新目标，state 仍是 loading。
    // 上一次那发会以 -3 ERR_ABORTED 失败 —— 它的出口不能把别人的状态清掉。
    pm._pendingNavUrl.set(tid, 'https://other.example/');
    wc.emit('did-fail-load', -3, 'ERR_ABORTED', 'https://target.example/', true);

    expect(pm.pendingNavUrl(tid), '清了别人的 loading，地址栏就退回旧页').toBe('https://other.example/');
    expect(pm._tabNavState.get(tid)).toBe('loading');
  });

  it('PM-66 默认路径：第一发就是目标 URL，不再先加载咱们的 loading.html', () => {
    const tid = pm.newTab('https://target.example/');
    const wc = pm.tabs.get(tid).webContents;
    expect(wc.url, '新标签页不许先跳一版占位页再跳目标（一次点击两份文档）')
      .toBe('https://target.example/');
    expect(pm._tabNavState.get(tid)).toBe('loading');
    expect(pm.pendingNavUrl(tid)).toBe('https://target.example/');
  });

  it('PM-67 只有真要装垫片时才保留占位页（AI_BROWSER_POPUP_SHIM=all）', async () => {
    const old = process.env.AI_BROWSER_POPUP_SHIM;
    process.env.AI_BROWSER_POPUP_SHIM = 'all';
    try {
      const tid = pm.newTab('https://legacy.example/');
      const wc = pm.tabs.get(tid).webContents;
      expect(wc.url).toContain('/renderer/loading.html?');
      wc.emit('did-finish-load');
      await flush();
      await flush();
      expect(wc.url).toBe('https://legacy.example/');
    } finally {
      if (old === undefined) delete process.env.AI_BROWSER_POPUP_SHIM;
      else process.env.AI_BROWSER_POPUP_SHIM = old;
    }
  });
});

describe('页面背板：z 序里活动页紧上方永远是白板，不是另一个标签页', () => {
  function withBackdrop() {
    const backdrop = { setBackgroundColor: () => {}, setBounds: () => {} };
    pm.setBackdropView(backdrop);
    return backdrop;
  }

  it('PM-68 新标签页：contentView 末尾两层 = [背板, 活动页]', () => {
    const backdrop = withBackdrop();
    const a = pm.newTab('https://a.example/');
    const b = pm.newTab('https://b.example/');
    const children = pm.window.contentView.children;
    expect(children[children.length - 2], '活动页底下必须是背板（否则导航无帧时透出上一页）').toBe(backdrop);
    expect(children[children.length - 1]).toBe(pm.tabs.get(b));
    expect(pm.tabs.has(a)).toBe(true);
  });

  it('PM-69 切标签页也重新压住后台页：背板不会留在某一页上面', () => {
    const backdrop = withBackdrop();
    const a = pm.newTab('https://a.example/');
    pm.newTab('https://b.example/');
    pm.setActive(a);
    const children = pm.window.contentView.children;
    expect(children[children.length - 2]).toBe(backdrop);
    expect(children[children.length - 1]).toBe(pm.tabs.get(a));
  });

  it('PM-70 背板按内容区摆，不跟某个弹窗页缩小（它是兜底画布）', () => {
    const backdrop = { setBackgroundColor: () => {}, setBounds: (b) => { backdrop.bounds = b; } };
    pm.setBackdropView(backdrop);
    pm.newTab('https://popup.example/', { popupRect: { x: 10, y: 84, width: 300, height: 200 } });
    pm._layoutAllViews(pm.window.getContentBounds());
    expect(backdrop.bounds.width).toBe(1280);
    expect(backdrop.bounds.height).toBe(800 - config.tabBarHeight);
  });

  it('PM-71 关掉眼前这一页：落位页必须压在背板之上（否则白屏）', () => {
    const backdrop = withBackdrop();
    const a = pm.newTab('https://a.example/');
    const b = pm.newTab('https://b.example/');
    pm.closeTab(b);
    const kids = pm.window.contentView.children;
    expect(kids[kids.length - 1], '关页后最上面必须是落位页，不是背板').toBe(pm.tabs.get(a));
    expect(kids[kids.length - 2]).toBe(backdrop);
  });

  it('PM-72 关后台页：不动视野，背板仍在活动页下面', () => {
    const backdrop = withBackdrop();
    const a = pm.newTab('https://a.example/');
    const b = pm.newTab('https://b.example/', { show: false });
    pm.closeTab(b);
    const kids = pm.window.contentView.children;
    expect(kids[kids.length - 1]).toBe(pm.tabs.get(a));
    expect(kids[kids.length - 2]).toBe(backdrop);
  });
});

describe('热路径重绘档位：默认不抽搐，开了才付 hard 的代价', () => {
  it('PM-16 默认档：导航完成与切标签页都不挂重绘（e2e/layout_ws G4/G5 的单元侧镜像）', async () => {
    const tid = pm.newTab('https://a.example/');
    const wc = pm.tabs.get(tid).webContents;
    await pm.navigate('https://b.example/', tid, { waitUntil: 'commit' });
    wc.emit('did-finish-load');
    const other = pm.newTab('https://c.example/');
    pm.setActive(tid);
    pm.setActive(other);
    pm.setActive(tid);

    expect(wc.invalidations || 0, '热路径一挂重绘，用户就看到"大一下小一下"').toBe(0);
    expect(pm._hardRepaintCount || 0).toBe(0);
  });

  it('PM-17 AI_BROWSER_HOT_REPAINT=hard：这两条路径改为重新栅格化，且尺寸回到原值', async () => {
    const old = process.env.AI_BROWSER_HOT_REPAINT;
    process.env.AI_BROWSER_HOT_REPAINT = 'hard';
    try {
      const tid = pm.newTab('https://a.example/');
      const view = pm.tabs.get(tid);
      const wc = view.webContents;
      await pm.navigate('https://b.example/', tid, { waitUntil: 'commit' });
      wc.emit('did-finish-load');
      expect(wc.invalidations || 0, 'hard 档下导航完成要清掉上一页的像素').toBeGreaterThan(0);
      expect(pm._hardRepaintCount || 0, 'hard 计数是唯一可外部观察的证据').toBeGreaterThan(0);

      const other = pm.newTab('https://c.example/');
      const before = wc.invalidations || 0;
      pm.setActive(tid);
      expect((wc.invalidations || 0) - before, '切回这一页也要重绘').toBeGreaterThan(0);
      // 1px 微调是临时的：切完之后视图尺寸必须和布局算出来的一致，否则几何不变量就坏了。
      expect(view.bounds.width).toBe(1280);
      expect(view.bounds.height).toBe(800 - config.tabBarHeight);
    } finally {
      if (old === undefined) delete process.env.AI_BROWSER_HOT_REPAINT;
      else process.env.AI_BROWSER_HOT_REPAINT = old;
    }
  });

  it('PM-18 档位判据只认 hard，别的值（含 1/true）都保持默认', () => {
    const old = process.env.AI_BROWSER_HOT_REPAINT;
    try {
      for (const v of ['0', '1', 'true', '', 'soft', 'HARD ']) {
        process.env.AI_BROWSER_HOT_REPAINT = v;
        const on = v.trim().toLowerCase() === 'hard';
        expect(pm._hotRepaintHard(), `档位 ${JSON.stringify(v)} 判错`).toBe(on);
        expect(!!pm.hotRepaintOpts().hard, `opts 与判据分叉（${JSON.stringify(v)}）`).toBe(on);
      }
      delete process.env.AI_BROWSER_HOT_REPAINT;
      expect(pm._hotRepaintHard(), '不设置 = 默认关（保持不抽搐）').toBe(false);
    } finally {
      if (old === undefined) delete process.env.AI_BROWSER_HOT_REPAINT;
      else process.env.AI_BROWSER_HOT_REPAINT = old;
    }
  });
});

// 所有标签页的视图都常驻窗口、叠在同一块 bounds 上，可见与否只由 z 序决定。
// z 序只决定"谁在上面"，不保证"上面那张不透" —— 所以底色必须不透明，否则一个
// 根背景透明的页面（按 iframe 浮层设计的登录页被当成顶层文档打开）会把**下面
// 那张视图**照出来，也就是另一个标签页。真实现场与端到端判据见 e2e/paint_ws 的 P6。
describe('标签页的表面必须不透明（"每个标签页独立"在渲染层成立的前提）', () => {
  /** Electron 的底色写法：#RGB / #RRGGBB / #AARRGGBB（alpha 在前）。 */
  const isOpaque = (c) => {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(String(c || ''));
    if (!m) return false;
    const hex = m[1];
    return hex.length !== 8 || hex.slice(0, 2).toLowerCase() === 'ff';
  };

  it('PM-21 每个新建标签页的视图都拿到一个不透明底色', () => {
    const a = pm.newTab('https://a.example/');
    const b = pm.newTab('https://b.example/');
    for (const id of [a, b]) {
      const view = pm.tabs.get(id);
      expect(view.bgColor, `tab ${id} 没设底色：透明像素会把别的标签页透出来`).toBeTruthy();
      expect(isOpaque(view.bgColor), `tab ${id} 的底色 ${view.bgColor} 不是不透明的`).toBe(true);
    }
  });
});

// 截图取帧的两档分工（2026-11-02）。事故现场：agent 在**后台**标签页（百度 / dumate）
// 上截图，20 秒后拿到 `captureScreenshot timeout after 20000ms — the page main thread
// is likely blocked`，而屏幕上是一张正常画面。裸 Electron 对照实验（四格矩阵）证明
// 那句诊断是错的：
//
//   屏幕上是这一页 + 空闲     ：capturePage 20ms ✓   CDP 61ms ✓
//   被兄弟视图盖住  + 空闲     ：capturePage 9ms ✓    CDP >12s ✗   ← 主线程根本没忙
//   屏幕上是这一页 + 占死 26s ：capturePage >20s ✗    CDP 3.9s ✓
//   被兄弟视图盖住  + 占死     ：capturePage 18ms ✓   CDP >12s ✗
//
// 两档的失败面**正好互补**，所以档位由"它是不是屏幕上那一张"决定，另一档兜底。
// 被盖住的视图 capturePage 给的是它自己的合成表面，而且是活帧（每 300ms 换底色的
// 页面，隔 1.5s 再取颜色跟着变）。端到端那一面见 e2e/shot_ws.cjs。
describe('截图取帧：档位由「它是不是屏幕上那一张」决定', () => {
  const frame = (px) => ({
    isEmpty: () => false,
    toPNG: () => Buffer.from('PNGFRAME'),
    toJPEG: () => Buffer.from('JPEGRAME'),
    getSize: () => px,
  });
  const noFrame = { isEmpty: () => true, toPNG: () => Buffer.from('') };
  const cdpOk = (method) => {
    if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { clientWidth: 1264, clientHeight: 661 } };
    if (method === 'Page.captureScreenshot') return { data: Buffer.from('CDPFRAME').toString('base64') };
    return {};
  };

  // 按方法记下有没有真的发过 CDP 命令。只数 Page.captureScreenshot：探密码框那次
  // evaluate 允许试（surface 档下 1.5s 就被掐掉），它不是"取帧"。
  function spyCdp(wc, impl) {
    const calls = { by: {} };
    wc.debugger.sendCommand = (method) => {
      calls.by[method] = (calls.by[method] || 0) + 1;
      return impl ? impl(method) : new Promise(() => {});
    };
    return calls;
  }
  const captureCalls = (calls) => calls.by['Page.captureScreenshot'] || 0;

  // newTab 会把自己设成 activeTab，所以开两页再把前面那页设回去，就得到
  // "屏幕上是 shown、back 被整个盖住"的形状 —— 和用户现场一致。
  function shownAndCovered() {
    const shown = pm.newTab('https://shown.example/');
    const back = pm.newTab('https://back.example/');
    pm.setActive(shown);
    return { shown, back };
  }

  it('PM-22 被盖住的标签页：surface 档先答，一次 CDP 截图命令都不发', async () => {
    const { back } = shownAndCovered();
    const view = pm.tabs.get(back);
    const wc = view.webContents;
    const b = view.getBounds();
    wc.capturePage = () => Promise.resolve(frame({ width: b.width * 2, height: b.height * 2 }));
    // CDP 这一档现在是"永远不返回"的形状（实测被盖住的视图就是这样）。
    const cdp = spyCdp(wc);
    // evaluate 也占死：surface 档不该为了"探密码框 / 读 dpr"去等主线程。
    wc.executeJavaScript = () => new Promise(() => {});

    const t0 = Date.now();
    const r = await pm.screenshot(back, {});
    const waited = Date.now() - t0;

    expect(r.ok, r.error).toBe(true);
    expect(r.source).toBe('surface');
    expect(captureCalls(cdp), '这一档成了还去发截图命令 = 白等一整个 20s deadline').toBe(0);
    expect(waited, '被盖住的页面旧路径必然 20s 超时，这里必须是秒级').toBeLessThan(5000);
    expect(Buffer.from(r.data, 'base64').toString()).toBe('PNGFRAME');
    expect(r.width).toBe(b.width);
    expect(r.height).toBe(b.height);
    expect(r.device_pixel_ratio, '位图宽/视图宽就是 dpr，不必去问主线程').toBe(2);
    expect(r.password_probe, '探不到密码框要如实说没探成，不能当成"没有密码框"').toBe('skipped');
    expect(r.warning).toContain('typed secrets');
  });

  it('PM-23 屏幕上是这一页：CDP 优先（要的是新鲜帧），capturePage 一次都不叫', async () => {
    const { shown } = shownAndCovered();
    const wc = pm.tabs.get(shown).webContents;
    let captureCalls_ = 0;
    wc.capturePage = () => { captureCalls_++; return new Promise(() => {}); };   // 叫了就是白等 5s
    spyCdp(wc, cdpOk);

    const t0 = Date.now();
    const r = await pm.screenshot(shown, {});
    expect(r.ok, r.error).toBe(true);
    expect(r.source).toBe('cdp');
    expect(captureCalls_, 'CDP 已经答了，不该再去拷表面').toBe(0);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(Buffer.from(r.data, 'base64').toString()).toBe('CDPFRAME');
  });

  it('PM-24 屏幕上是这一页但 CDP 等不到帧 → 兜底到 surface（旧行为是直接报错）', async () => {
    const { shown } = shownAndCovered();
    const view = pm.tabs.get(shown);
    const wc = view.webContents;
    const b = view.getBounds();
    wc.capturePage = () => Promise.resolve(frame({ width: b.width, height: b.height }));
    // 把"CDP 超时"这一形状显式摆出来（20s 不在单测里真等）：__deadline 是
    // deadline.js 的标记，_shotFromCdp 靠它区分超时和别的错误。
    const boom = Object.assign(new Error('captureScreenshot timeout after 20000ms'), { __deadline: true });
    spyCdp(wc, (method) => (method === 'Page.getLayoutMetrics' ? Promise.resolve({}) : Promise.reject(boom)));

    const r = await pm.screenshot(shown, {});
    expect(r.ok, r.error).toBe(true);
    expect(r.source, 'CDP 拿不到时至少有表面可给，别把一帧好好的画面说成截不到').toBe('surface');
  });

  it('PM-25 被盖住的页面 surface 给不到位图时，仍然回落 CDP（档位会换，图不许没有）', async () => {
    const { back } = shownAndCovered();
    const wc = pm.tabs.get(back).webContents;
    wc.capturePage = () => Promise.resolve(noFrame);
    spyCdp(wc, cdpOk);

    const r = await pm.screenshot(back, {});
    expect(r.ok, r.error).toBe(true);
    expect(r.source).toBe('cdp');
    expect(r.width).toBe(1264);
  });

  it('PM-26 负对照：显式 source 只点一档，就不许偷偷换档', async () => {
    const { back } = shownAndCovered();
    const view = pm.tabs.get(back);
    const wc = view.webContents;
    const b = view.getBounds();
    // surface 明明有图，但这一发只要 CDP —— 修的是档位选择，不是把超时藏起来。
    wc.capturePage = () => Promise.resolve(frame({ width: b.width, height: b.height }));
    const boom = Object.assign(new Error('captureScreenshot timeout after 20000ms'), { __deadline: true });
    const calls = spyCdp(wc, (method) => (method === 'Page.getLayoutMetrics' ? Promise.resolve({}) : Promise.reject(boom)));

    const onlyCdp = await pm.screenshot(back, { source: 'cdp' });
    expect(onlyCdp.ok).toBe(false);
    expect(onlyCdp.error).toContain('captureScreenshot timeout after 20000ms');
    expect(captureCalls(calls)).toBe(1);

    wc.capturePage = () => Promise.resolve(noFrame);
    const onlySurface = await pm.screenshot(back, { source: 'surface' });
    expect(onlySurface.ok).toBe(false);
    expect(onlySurface.error).toContain('no-surface-frame');
    expect(captureCalls(calls), '点名只要 surface，就不该替他发截图命令').toBe(1);
  });

  it('PM-27 语义要渲染进程配合的请求（fullPage / clip / webp）不许由 surface 档应答', async () => {
    const { back } = shownAndCovered();   // 即使是被盖住的那一页（surface 优先的档位）
    const wc = pm.tabs.get(back).webContents;
    wc.capturePage = () => Promise.resolve(frame({ width: 1264, height: 661 }));
    spyCdp(wc, cdpOk);

    for (const req of [
      { fullPage: true },
      { clip: { x: 0, y: 400, width: 300, height: 200 } },
      { format: 'webp' },
    ]) {
      const r = await pm.screenshot(back, req);
      expect(r.ok, JSON.stringify(req) + ' → ' + r.error).toBe(true);
      expect(r.source, JSON.stringify(req) + ' 位图里没有视口外的布局、clip 的文档坐标也不等于当前视口那一帧').toBe('cdp');
    }
  });

  it('PM-28 分水岭判据：只有「窗口在屏幕上 且 不是 activeTab」才算被盖住', () => {
    const { shown, back } = shownAndCovered();
    expect(pm._isCoveredByOtherTab(back), '后台标签页是被盖住的（现场就是这一格）').toBe(true);
    expect(pm._isCoveredByOtherTab(shown), '屏幕上那一张不算').toBe(false);

    pm.window.isVisible = () => false;                       // 窗口隐藏：没有兄弟视图压在上面
    expect(pm._isCoveredByOtherTab(back), '隐藏时确实"没有被兄弟盖住"——但这不再等于档位顺序（见下面那一组）').toBe(false);
    pm.window.isVisible = () => true;
    pm.window.isMinimized = () => true;
    expect(pm._isCoveredByOtherTab(back), '最小化同理').toBe(false);
    pm.window.isMinimized = () => false;

    delete pm.window.isVisible;
    delete pm.window.isMinimized;
    expect(pm._isCoveredByOtherTab(back), '问不到可见性就按旧路径办，不搞意外').toBe(false);
  });

  it('PM-29 屏幕上那一页主线程占死：先交付帧，布局指标只是附属（问不到就用几何算）', async () => {
    const { shown } = shownAndCovered();
    const view = pm.tabs.get(shown);
    const wc = view.webContents;
    const b = view.getBounds();
    // 这一格摆的是"截图答得快、附属命令排队排不通"的形状（页面主线程慢/被长任务占着）：
    // 旧实现先问布局指标（10s deadline）再发截图，整发被一次用不上的探测顶到超时线上。
    const order = [];
    wc.debugger.sendCommand = (method) => {
      order.push(method);
      if (method === 'Page.captureScreenshot') {
        return Promise.resolve({ data: Buffer.from('CDPFRAME').toString('base64') });
      }
      return new Promise(() => {});
    };
    // 探密码框那次 evaluate 同样排不通 —— 快速失败即可，这里要测的是顺序不是预算。
    wc.executeJavaScript = () => Promise.reject(new Error('blocked'));
    const prev = process.env.AI_BROWSER_SHOT_METRICS_MS;
    process.env.AI_BROWSER_SHOT_METRICS_MS = '300';   // 不让单测真的等 1.5s

    const t0 = Date.now();
    const r = await pm.screenshot(shown, {});
    const waited = Date.now() - t0;
    if (prev === undefined) delete process.env.AI_BROWSER_SHOT_METRICS_MS;
    else process.env.AI_BROWSER_SHOT_METRICS_MS = prev;

    expect(r.ok, r.error).toBe(true);
    expect(r.source).toBe('cdp');
    expect(order.indexOf('Page.captureScreenshot'), '截图命令必须排在布局指标前面')
      .toBeGreaterThanOrEqual(0);
    expect(order.indexOf('Page.getLayoutMetrics') > order.indexOf('Page.captureScreenshot'),
      '先问指标 = 让已经能到手的好帧去排一个它不需要的队（实测多等 10s）').toBe(true);
    expect(waited, '整发只花两个附属预算（这里 300ms + 探测 3s）；旧顺序还要再加 10s 指标空等').toBeLessThan(4000);
    expect(r.width, '布局指标问不到就用视图边界 —— 尺寸本来就有几何答案').toBe(b.width);
    expect(r.password_probe, '探测排不通就如实标 skipped').toBe('skipped');
  });
});

// 2026-11-03 的探针实测把分水岭的尺子换了一次。上面 PM-28 那条判据（"有没有兄弟视图
// 压在它上面"）在**窗口不显示**时算出"没被盖住"，于是隐藏窗口里的每一发截图都先排 CDP
// 那条 20s 的队 —— 而那一格只有正在重绘的页面答得出截图，静态页一直等到 deadline，
// surface 档几十毫秒就给帧（甚至 2ms 就如实说"这一帧不存在"）。现场是 agent 常在隐藏
// 窗口里干活，所以最该快的那一格长期走的是最慢的那条路。
//
// 同时修归因：旧实现两档往同一个 lastError 里写，后一档把前一档覆盖掉，于是明明白等了
// CDP 的 20 秒，回执只剩一句"这一页从来没画过"——把人去修错的地方。
describe('截图取帧：窗口不在屏幕上时 surface 先答，两档的理由都进回执', () => {
  const frame = (px) => ({
    isEmpty: () => false,
    toPNG: () => Buffer.from('PNGFRAME'),
    toJPEG: () => Buffer.from('JPEGRAME'),
    getSize: () => px,
  });
  const noFrame = { isEmpty: () => true, toPNG: () => Buffer.from('') };
  // 接单永远不回的 CDP（被盖住 / 不重绘的页面实测就是这个形状）。
  // 只记 Page.captureScreenshot：图到手之后探密码框那次命令允许试（它有短预算），
  // 它不是"取帧"，混进来就把档位顺序量歪了。
  const isShot = (m) => m === 'Page.captureScreenshot';
  const cdpHang = (wc, order) => {
    wc.debugger.sendCommand = (method) => {
      if (isShot(method)) order.push('cdp');
      return new Promise(() => {});
    };
  };

  // 隐藏窗口里的两个形状：后台那一页、以及"就是 activeTab 但窗口没显示"那一页
  //（旧判据把后者算成"屏幕上那一张"，于是让它去排 CDP —— 屏幕上根本没有这一帧）。
  function hiddenTabs() {
    const front = pm.newTab('https://front.example/');
    const back = pm.newTab('https://back.example/', { show: false });
    pm.setActive(front);
    pm.window.isVisible = () => false;
    return { front, back };
  }

  it('PM-60 窗口隐藏 + 后台标签页：surface 档先答，一次 CDP 截图命令都不发', async () => {
    const { back } = hiddenTabs();
    const view = pm.tabs.get(back);
    const wc = view.webContents;
    const b = view.getBounds();
    const order = [];
    wc.capturePage = () => { order.push('surface'); return Promise.resolve(frame({ width: b.width * 2, height: b.height * 2 })); };
    cdpHang(wc, order);

    const t0 = Date.now();
    const r = await pm.screenshot(back, {});
    const waited = Date.now() - t0;

    expect(r.ok, r.error).toBe(true);
    expect(order, '旧顺序这里先排 CDP，20s 之后才想起 surface').toEqual(['surface']);
    expect(r.source).toBe('surface');
    expect(waited, '这一档几十毫秒的事，等满 20s 就是白烧').toBeLessThan(5000);
    expect(r.device_pixel_ratio, 'dpr 由位图宽/视图宽算，不必去问主线程').toBe(2);
  });

  it('PM-61 窗口隐藏 + activeTab：也不算「屏幕上这一帧」，仍然 surface 优先', async () => {
    const { front } = hiddenTabs();
    const view = pm.tabs.get(front);
    const wc = view.webContents;
    const b = view.getBounds();
    const order = [];
    wc.capturePage = () => { order.push('surface'); return Promise.resolve(frame({ width: b.width, height: b.height })); };
    cdpHang(wc, order);

    const r = await pm.screenshot(front, {});
    expect(r.ok, r.error).toBe(true);
    expect(order).toEqual(['surface']);
    expect(r.source).toBe('surface');
  });

  it('PM-62 两档都给不到位图：两句理由都在回执里，前一档不再被覆盖', async () => {
    const front = pm.newTab('https://front.example/');
    const back = pm.newTab('https://back.example/', { show: false });
    pm.setActive(front);                       // 窗口可见 → back 是被盖住的那一张，surface 先
    const view = pm.tabs.get(back);
    const wc = view.webContents;
    const order = [];
    wc.capturePage = () => { order.push('surface'); return Promise.resolve(noFrame); };
    // CDP 这一档摆成"到 deadline"的形状（20s 不在单测里真等）：__deadline 是
    // deadline.js 的标记，_shotFromCdp 靠它区分超时和别的错误。
    const boom = Object.assign(new Error('captureScreenshot timeout after 20000ms'), { __deadline: true });
    wc.debugger.sendCommand = (method) => {
      if (isShot(method)) order.push('cdp');
      return Promise.reject(boom);
    };

    const r = await pm.screenshot(back, {});
    expect(r.ok).toBe(false);
    // surface 会**重试**几次（Electron 45：从没顶上来的视图第一次 capturePage 常拿到
    // 空图，而那次调用本身会把首帧踢出来，所以要踢完再拿）。断言因此关心的是
    // "都在 CDP 之前"和"CDP 只发一次"，而不是精确次数。
    const firstCdp = order.indexOf('cdp');
    expect(firstCdp, 'surface 必须先试过').toBeGreaterThan(0);
    expect(order.slice(0, firstCdp).every((x) => x === 'surface'), 'CDP 之前不许混进别的档').toBe(true);
    expect(order.filter((x) => x === 'cdp')).toHaveLength(1);
    expect(firstCdp, '重试要有上界（4 次）').toBeLessThanOrEqual(4);
    expect(r.tiers_tried).toEqual(['surface', 'cdp']);
    expect(r.error).toContain('no-surface-frame');
    expect(r.error, '白等的那 20 秒要在回执里说清楚，不然调用方只会去查"页面为什么没画"')
      .toContain('captureScreenshot timeout after 20000ms');
    expect(r.error).toContain('[surface]');
    expect(r.error).toContain('[cdp]');
  });
});

// 对话框盯梢（2026-11-03）。这一条不是顺手补的：把截图档位改成 surface 优先之后，
// background_ws 的 B2 当场整段卡死 —— 一个 alert 冻住渲染器，之后 get_tree、navigate、
// 连最小化全都超时。查下去才发现旧实现"发一条 Page.enable 不等回执、当场记成已盯梢"，
// 而 attach 那一刻往往正是渲染器不接单的时候；以前是**截图的 CDP 档又发了一次 enable**
// 才让事件监听真的装上。也就是说 alert 能不能被解开，取决于这条 tab 恰好有没有被
// CDP 截过图。修法是"回执成功才算装上"，并且在文档就绪、动作之前各补一次。
describe('对话框盯梢：Page.enable 要拿到回执才算装上', () => {
  const armEnv = 'AI_BROWSER_DIALOG_ARM_MS';
  let prevArm;

  beforeEach(() => {
    prevArm = process.env[armEnv];
    process.env[armEnv] = '200';        // 落空的那一次不该让单测真等 1.5s
  });
  afterEach(() => {
    if (prevArm === undefined) delete process.env[armEnv];
    else process.env[armEnv] = prevArm;
  });

  // 让 Page.enable 前 N 次"发出去没人应答"（渲染器还没就绪的形状），之后正常。
  function enableFailsFirst(wc, times) {
    let tries = 0;
    const bys = [];
    wc.debugger.sendCommand = (method) => {
      bys.push(method);
      if (method === 'Page.enable' && tries < times) {
        tries++;
        return new Promise(() => {});
      }
      return Promise.resolve({});
    };
    return bys;
  }

  it('PM-63 enable 落空时不记账；下一次机会补上回执才算盯住', async () => {
    const tid = pm.newTab('https://a.example/');
    const view = pm.tabs.get(tid);
    pm._dialogWatched.delete(tid);
    pm._dialogWatchArming.delete(tid);
    enableFailsFirst(view.webContents, 1);

    expect(await pm._armDialogWatch(tid, view), '那条 enable 没人应答 = 没有盯梢').toBe(false);
    expect(pm._dialogWatched.has(tid), '落空还记账，就等于这条 tab 永远不再被试').toBe(false);

    // 渲染器就绪了（后面的命令正常回执）—— 必须能补上
    view.webContents.debugger.sendCommand = () => Promise.resolve({});
    expect(await pm._armDialogWatch(tid, view)).toBe(true);
    expect(pm._dialogWatched.has(tid)).toBe(true);
    expect(await pm._armDialogWatch(tid, view), '已盯住就不该再发一遍 enable').toBe(true);
  });

  it('PM-64 动作之前把盯梢补上：没装上的 tab 一点 alert 就永久冻死', async () => {
    const tid = pm.newTab('https://a.example/');
    const view = pm.tabs.get(tid);
    pm._dialogWatched.delete(tid);
    pm._dialogWatchArming.delete(tid);
    const bys = enableFailsFirst(view.webContents, 0);

    await pm.executeAction('click', { role: 'button', name: '按钮' }, { tab: tid }, tid)
      .catch(() => null);   // 动作本身成不成不重要，这里钉的是"投递之前有没有装好监听"

    expect(bys.filter((m) => m === 'Page.enable').length, '动作前必须确认过盯梢').toBeGreaterThanOrEqual(1);
    expect(pm._dialogWatched.has(tid)).toBe(true);
  });

  it('PM-65 没挂上调试器不等于已盯梢（attach 失败不能记成成功）', async () => {
    const tid = pm.newTab('https://a.example/');
    const view = pm.tabs.get(tid);
    pm._cdpTabs.delete(tid);
    pm._dialogWatched.delete(tid);
    pm._dialogWatchArming.delete(tid);
    view.webContents.debugger.attach = () => { throw new Error('Debugger is already attached'); };
    view.webContents.debugger.sendCommand = () => Promise.resolve({});

    expect(await pm._armDialogWatch(tid, view), 'attach 都没成，域肯定没启用').toBe(false);
    expect(pm._dialogWatched.has(tid)).toBe(false);
  });
});

describe('window.open 弹窗按请求的几何呈现（不再长成整号标签页）', () => {
  // freshWindow 的内容区是 1280×800，减去标签栏 74 → 整号视图是 {0,74,1280,726}。
  const FULL = { x: 0, y: 74, width: 1280, height: 726 };

  // 一次 window.open 在内核里分两步：handler 决定允不允许，然后内核建出那个
  // browsing context（壳窗口），最后 did-create-window 交给我们收养。
  // 只测 handler 的返回值测不到"这一页到底有没有建出来 / 收养成没成功"。
  function openWith(wc, args) {
    const res = wc.windowOpenHandler(args);
    let child = null;
    if (res && res.action === 'allow') {
      const shell = new electronMock.WebContentsView();   // 内核建出来的壳
      child = { webContents: shell.webContents, destroy() { this.destroyed = true; } };
      wc.emit('did-create-window', child, { url: args.url || '', features: args.features || '' });
    }
    return { res, child };
  }

  it('PM-30 popupRect 在挂视图之前就记好：新建那一刻就是浮层尺寸', () => {
    const rect = { x: 120, y: 154, width: 420, height: 520 };
    const tid = pm.newTab('https://a.example/login', { popupRect: rect });
    expect(pm.tabs.get(tid).getBounds()).toEqual(rect);
    expect(pm._popupRects.get(tid)).toEqual(rect);
  });

  it('PM-31 几何只有一个出口：窗口缩小浮层跟着夹，放大不把它撑回去', () => {
    const tid = pm.newTab('https://a.example/', { popupRect: { x: 300, y: 200, width: 420, height: 520 } });
    pm._layoutAllViews({ width: 500, height: 600 });   // 内容区 500×526
    expect(pm.tabs.get(tid).getBounds(), '浮层不许跑到窗口外面去').toEqual({ x: 80, y: 80, width: 420, height: 520 });
    pm._layoutAllViews({ width: 1280, height: 800 });
    expect(pm.tabs.get(tid).getBounds(), '可用区变大不等于站点重新请求过尺寸').toEqual({ x: 300, y: 200, width: 420, height: 520 });
    // 对照：普通 tab 永远铺满
    const other = pm.newTab('https://b.example/', { show: false });
    pm._layoutAllViews({ width: 1280, height: 800 });
    expect(pm.tabs.get(other).getBounds()).toEqual(FULL);
  });

  it('PM-32 布局审计的反查也问同一份判据：浮层被"纠正"回整屏才算坏，占小格子不算坏', () => {
    const popup = pm.newTab('https://a.example/', { popupRect: { x: 10, y: 84, width: 300, height: 200 } });
    const normal = pm.newTab('https://b.example/', { show: false });
    expect(pm._layoutIsBad(popup, pm.tabs.get(popup).getBounds()), '正合请求 → 不该报').toBe(false);
    expect(pm._layoutIsBad(popup, FULL), '浮层被摆成整屏 → 正是这条审计要看见的形态').toBe(true);
    expect(pm._layoutIsBad(normal, FULL), '普通页铺满是对的').toBe(false);
    expect(pm._layoutIsBad(normal, { x: 0, y: 74, width: 640, height: 726 }), '普通页缩一半是错的（历史 bug）').toBe(true);
    // 白屏自检里"该占多大"问的是同一个函数：判据分叉 = 每个弹窗都被记成 layout_mismatch
    expect(pm._expectedBounds(popup)).toEqual({ x: 10, y: 84, width: 300, height: 200 });
    expect(pm._expectedBounds(normal)).toEqual(FULL);
    expect(pm._expectedBounds(null)).toEqual(FULL);   // null = "可用区"本身，不是某个 tab
  });

  it('PM-33 setWindowOpenHandler：写了尺寸才当弹窗，没写尺寸照旧整号', () => {
    const opener = pm.newTab('https://a.example/');
    const wc = pm.tabs.get(opener).webContents;
    const handler = wc.windowOpenHandler;
    expect(typeof handler, 'newTab 没装 setWindowOpenHandler').toBe('function');

    const { res: r } = openWith(wc, { url: 'https://a.example/login', features: 'width=420,height=520,left=120,top=80' });
    expect(r.action, 'allow：交给内核建 browsing context，页面才拿得到真实 WindowProxy').toBe('allow');
    expect(r.overrideBrowserWindowOptions.webPreferences.sandbox,
      'sandbox 必须与 opener 一致，否则子窗口进独立进程、window.open 返回 null').toBe(false);
    const childTab = pm.tabs.get(pm.listTabs().find((t) => t.id !== opener).id);
    expect(childTab.getBounds(), 'left/top 是相对内容区的偏移，y 已含标签栏').toEqual({ x: 120, y: 154, width: 420, height: 520 });

    const before = pm.tabs.size;
    // noopener / _blank 不是尺寸 —— Chrome 也不把它们当弹窗，否则所有外链都弹成小窗
    openWith(wc, { url: 'https://c.example/', features: 'noopener=yes,noreferrer=yes' });
    const plain = pm.tabs.get(before + 1);
    expect(plain.getBounds()).toEqual(FULL);
    expect(pm._popupRects.has(before + 1)).toBe(false);
  });

  it('PM-34b 一次鼠标手势只消费一次打开：<a target=_blank> + window.open 只建一页', () => {
    const opener = pm.newTab('https://a.example/');
    const wc = pm.tabs.get(opener).webContents;
    const handler = wc.windowOpenHandler;
    const count = () => pm.listTabs().length;
    const base = count();

    // 没有输入手势（页面自己弹的）：两条回调照旧各开一页 —— 不改变既有行为。
    openWith(wc, { url: 'https://auto.example/1', features: '' });
    openWith(wc, { url: 'https://auto.example/2', features: '' });
    expect(count() - base, '无手势时不拦').toBe(2);

    // 一次点击 = 一个 mouseDown epoch：同一手势里的第二条打开被丢掉
    // （内核里是 transient activation 被首个 window.open 消费掉）。
    const url = 'https://hot.example/search?q=x';
    wc.emit('input-event', {}, { type: 'mouseDown' });
    const r1 = openWith(wc, { url, features: '' });
    const r2 = openWith(wc, { url, features: '' });
    expect(r1.res.action).toBe('allow');
    expect(r2.res.action, '同一手势的第二条不许再建页（内核里它没有用户手势）').toBe('deny');
    expect(r2.child, '被拒的那条不许建壳窗口').toBeNull();
    expect(count() - base, '一次手势只许建一个标签').toBe(3);

    // 收编语义：这一页承载的必须是内核建出来的那个 webContents（WindowProxy 指向
    // 它），壳窗口用完即毁 —— 否则用户眼里就多出一个弹窗、或者页面停在空白。
    expect(pm.tabs.get(pm.listTabs()[pm.listTabs().length - 1].id).webContents, '必须收养内核的 webContents').toBe(r1.child.webContents);
    expect(r1.child.destroyed, '壳窗口用完必须销毁').toBe(true);

    // 人真的再点一次 → 新的 mouseDown 重新武装，是另一次合法打开。
    wc.emit('input-event', {}, { type: 'mouseDown' });
    openWith(wc, { url, features: '' });
    expect(count() - base, '两次真实点击必须各开一页').toBe(4);

    // 非 mouseDown（移动/抬起）不改变手势 —— 抬鼠标不能把闸重新打开，
    // 否则同一击的 `<a>` 默认导航会漏过去（它发生在 mouseUp 之后的 click 阶段）。
    wc.emit('input-event', {}, { type: 'mouseUp' });
    handler({ url, features: '' });
    expect(count() - base, 'mouseUp 不属于新手势').toBe(4);
  });

  it('PM-34c 收养来的页关闭时连空壳窗口一起销毁（否则每开一个弹窗留一个隐藏窗口）', () => {
    pm.newTab('https://a.example/');
    const shell = {
      destroyed: false,
      isDestroyed() { return this.destroyed; },
      destroy() { this.destroyed = true; },
    };
    const view = new electronMock.WebContentsView();
    view.__popupShell = shell;
    const id = 99;
    pm.tabs.set(id, view);
    pm._tabGroup.set(id, 'human');
    pm.closeTab(id);
    expect(shell.destroyed, '空壳窗口不能留').toBe(true);
    expect(view.webContents.isDestroyed === undefined || view.webContents.isDestroyed(), '这一页自己也关掉').toBeTruthy();
  });

  it('PM-34 两条打开入口给同一个几何：垫片 IPC 与原生 handler 判据一致', () => {
    const opener = pm.newTab('https://a.example/');
    const features = 'width=420,height=520,left=120,top=80';
    openWith(pm.tabs.get(opener).webContents, { url: 'https://a.example/x', features });
    const viaNative = pm.tabs.get(2).getBounds();

    electronMock.ipcMain.emit('ai:window_open',
      { sender: pm.tabs.get(opener).webContents },
      { token: 'wo1', url: '', name: '_blank', features });
    expect(pm.tabs.get(3).getBounds(), '同一个特性串走两条路得到同一块地方').toEqual(viaNative);
    // 特性串缺失（老版本桥/测试桩）→ 整号，不报错
    electronMock.ipcMain.emit('ai:window_open',
      { sender: pm.tabs.get(opener).webContents },
      { token: 'wo2', url: '', name: '_blank' });
    expect(pm.tabs.get(4).getBounds()).toEqual(FULL);
  });

  it('PM-35 listTabs 把浮层的矩形报出去（agent 按整屏点这一页会打空）', () => {
    const normal = pm.newTab('https://a.example/');
    const popup = pm.newTab('https://b.example/', { show: false, popupRect: { x: 10, y: 84, width: 300, height: 200 } });
    const byId = new Map(pm.listTabs().map((t) => [t.id, t]));
    expect(byId.get(normal).popup, '普通 tab 不该带 popup 字段（省 token，也不制造噪音）').toBeUndefined();
    expect(byId.get(popup).popup).toEqual({ x: 10, y: 84, width: 300, height: 200 });
  });

  it('PM-36 关弹窗后矩形跟着消失：下一个 tab 不许继承浮层尺寸', () => {
    const tid = pm.newTab('https://a.example/', { popupRect: { x: 10, y: 84, width: 300, height: 200 } });
    pm.closeTab(tid);
    expect(pm._popupRects.has(tid)).toBe(false);
    const next = pm.newTab('https://b.example/');
    expect(pm.tabs.get(next).getBounds(), '新 tab 必须铺满，而不是继续当浮层').toEqual(FULL);
  });
});

// ---------------------------------------------------------------------------
// 声音只跟人眼前那一页（2026-11-03 对照 Chromium 吸收的第 1 项）
//
// 所有标签页挂在同一个窗口上，可见性靠 z 序，**音频没有 z 序**：agent 在后台开的
// 视频页会一路响，而人找不到那个喇叭图标去关它。判据在 shared/tab_audio.cjs，
// 这里钉的是"接线"：什么时候算、什么时候重算、回执说不说实话。
// ---------------------------------------------------------------------------
describe('后台标签页静音：agent 的后台页不出声，人的页照旧', () => {
  const agentGroup = (sessionId, limit) => {
    const g = pm.ensureGroup(sessionId, null, { capped: true });
    if (limit) g.limit = limit;
    return g.id;
  };

  it('PM-37 agent 的后台页从出生就是静音的（不等第一次 setActive）', () => {
    const human = pm.newTab('https://human.example/');      // 人眼前那一页
    const bg = pm.newTab('https://a.example/video', { show: false, group: agentGroup('s1') });
    expect(pm.tabs.get(bg).webContents.isMuted(), '从 newTab 那一刻就按住，晚设一步就是先响几分钟').toBe(true);
    expect(pm.tabs.get(human).webContents.isMuted()).toBe(false);
  });

  it('PM-38 人点开那一页 → 放开；被顶下去的 agent 页 → 按住；人的页切走了也照旧响', () => {
    const before = pm.newTab('https://human.example/');
    const bg = pm.newTab('https://a.example/', { show: false, group: agentGroup('s1') });
    pm.setActive(bg);
    expect(pm.tabs.get(bg).webContents.isMuted(), '人点开就该听见').toBe(false);
    expect(pm.tabs.get(before).webContents.isMuted(), '人自己的页切走了也不许静音（Chrome 不这么做）').toBe(false);
    pm.setActive(before);
    expect(pm.tabs.get(bg).webContents.isMuted(), '回到后台就重新按住').toBe(true);
  });

  it('PM-39 agent 把某一页顶到人眼前也算"眼前"（判据是 activeTab，不是谁点的）', () => {
    pm.newTab('https://human.example/');
    const gid = agentGroup('s1');
    const a = pm.newTab('https://a.example/', { show: false, group: gid });
    const b = pm.newTab('https://b.example/', { show: false, group: gid });
    pm.setActive(a);
    expect(pm.tabs.get(a).webContents.isMuted()).toBe(false);
    expect(pm.tabs.get(b).webContents.isMuted()).toBe(true);
    pm.setActive(b);
    expect(pm.tabs.get(a).webContents.isMuted()).toBe(true);
    expect(pm.tabs.get(b).webContents.isMuted()).toBe(false);
  });

  it('PM-40 只在状态真的变化时调 setAudioMuted（切一次页把八页各设一遍是纯浪费）', () => {
    pm.newTab('https://human.example/');
    const bg = pm.newTab('https://a.example/', { show: false, group: agentGroup('s1') });
    const wc = pm.tabs.get(bg).webContents;
    const calls = [];
    wc.setAudioMuted = (m) => { calls.push(m); wc.audioMuted = m; };
    pm._mutedTabs.delete(bg);      // 抹掉出生那一次的记账，让"第一次真的按下"被数到
    pm._syncMute();
    pm._syncMute();
    pm._syncMute();
    expect(calls, '第一次之后状态没变，不该再往下调').toEqual([true]);
    // 反过来也一样：放开一次就够
    pm.setActive(bg);
    pm._syncMute();
    expect(wc.isMuted()).toBe(false);
  });

  it('PM-41 关掉人眼前那一页之后，声音归属跟着重算（换人就是换判据）', () => {
    const gid = agentGroup('s1');
    const a = pm.newTab('https://a.example/', { show: false, group: gid });   // 第一页：自动到人眼前
    const b = pm.newTab('https://b.example/', { show: false, group: gid });
    pm.setActive(b);
    expect(pm.tabs.get(a).webContents.isMuted(), 'a 回到后台，按住').toBe(true);
    expect(pm.tabs.get(b).webContents.isMuted()).toBe(false);
    pm.closeTab(b);
    expect(pm.activeTab).toBe(a);
    expect(pm.tabs.get(a).webContents.isMuted(), '它现在是新的"人眼前那一页"').toBe(false);
  });

  it('PM-42 人接手 agent 的页之后切走 → 放开（归属换了，判据就得跟着换）', () => {
    pm.newTab('https://human.example/');
    const bg = pm.newTab('https://a.example/', { show: false, group: agentGroup('s1') });
    expect(pm.tabs.get(bg).webContents.isMuted()).toBe(true);
    pm.moveToGroup(bg, 'human');
    expect(pm.tabs.get(bg).webContents.isMuted(), '现在它是人自己开的后台页 = Chrome 行为，继续响').toBe(false);
  });

  it('PM-43 AI_BROWSER_BG_MUTE=0 一律不静音，而且连账都不留', () => {
    process.env.AI_BROWSER_BG_MUTE = '0';
    try {
      pm.newTab('https://human.example/');
      const bg = pm.newTab('https://a.example/', { show: false, group: agentGroup('s1') });
      expect(pm.tabs.get(bg).webContents.isMuted()).toBe(false);
      expect(pm._mutedTabs.has(bg), '关掉开关后连账都不该留：集合里有的才是真被按住的').toBe(false);
      expect(pm.listTabs().find((t) => t.id === bg).muted).toBeUndefined();
    } finally {
      delete process.env.AI_BROWSER_BG_MUTE;
    }
  });

  it('PM-44 listTabs 把静音说出去（视频在动却没声音，判据只能是这个字段）', () => {
    pm.newTab('https://human.example/');
    const bg = pm.newTab('https://a.example/', { show: false, group: agentGroup('s1') });
    const byId = new Map(pm.listTabs().map((t) => [t.id, t]));
    expect(byId.get(bg).muted).toBe(true);
    expect(byId.get(1).muted, '没静音的页不该带这个字段').toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 淘汰保护：整页关掉之前，先看它有没有"还没提交的东西"
//
// 我们的淘汰比 Chrome 的 discard 狠（discard 至少留着表单，我们一关全没），所以保护
// 必须更紧。判据在 shared/tab_group.cjs，这里钉的是"事实从哪儿来"：草稿 = 主进程
// 记账（架构保证人只能在看得见的那页打字，而那正是 activeTab，已经排除在外）；
// 下载 = DownloadMonitor.hasActive。
// ---------------------------------------------------------------------------
describe('淘汰保护：草稿页与下载中的页不被牺牲', () => {
  const fillGroup = (sessionId, limit) => {
    const gid = pm.ensureGroup(sessionId, null, { capped: true }).id;
    if (limit) pm.groupMeta(gid).limit = limit;
    pm.newTab('https://human.example/');                     // 人眼前那一页
    const old = pm.newTab('https://old.example/compose', { show: false, group: gid });
    const opener = pm.newTab('https://opener.example/', { show: false, group: gid });
    pm._tabUsedAt.set(old, 100);          // 最久没用 —— 本来该它当牺牲品
    pm._tabUsedAt.set(opener, 900);
    return { gid, old, opener };
  };

  it('PM-45 默认照旧：最久没用的那一页被牺牲（没有保护时不许改变既有行为）', () => {
    const { gid, old, opener } = fillGroup('s2', 2);
    expect(pm.pickEvictableInGroup(gid, opener)).toBe(old);
  });

  it('PM-46 这一页有没提交的输入 → 不牺牲它；没有别的可牺牲就宁可超限', () => {
    const { gid, old, opener } = fillGroup('s3', 2);
    pm._setDraft(old, true);
    expect(pm.pickEvictableInGroup(gid, opener), '写了一半的私信被关掉 = 把几分钟的工作删了').toBe(null);
    pm._setDraft(old, false);
    expect(pm.pickEvictableInGroup(gid, opener), '销掉保护就回到原样').toBe(old);
  });

  it('PM-47 进行中的下载 → 不牺牲它（关页会连带取消那条下载）', () => {
    const { gid, old, opener } = fillGroup('s4', 2);
    expect(pm.downloadMonitor.hasActive(old)).toBe(false);
    pm.downloadMonitor._byTab.set(old, new Map([['dl-1', { id: 'dl-1', state: 'progressing' }]]));
    expect(pm.pickEvictableInGroup(gid, opener)).toBe(null);
    // 已经停下的下载不保护：不然一个失败的下载能永远占住一页，上限就失效了
    pm.downloadMonitor._byTab.set(old, new Map([['dl-1', { id: 'dl-1', state: 'interrupted' }]]));
    expect(pm.pickEvictableInGroup(gid, opener)).toBe(old);
  });

  it('PM-48 保护状态要说得出来：tabsInGroup 带上 draft、downloading', () => {
    const { gid, old } = fillGroup('s5', 2);
    pm._setDraft(old, true);
    pm.downloadMonitor._byTab.set(old, new Map([['dl-1', { id: 'dl-1', state: 'progressing' }]]));
    const row = pm.tabsInGroup(gid).find((t) => t.id === old);
    expect(row.draft).toBe(true);
    expect(row.downloading).toBe(true);
    const clean = pm.tabsInGroup(gid).find((t) => t.id !== old);
    expect(clean.draft, '干净的页不该带字段（每一条都会进回执）').toBeUndefined();
    expect(clean.downloading).toBeUndefined();
  });

  it('PM-49 type 置位，clear 与主框架导航销位，页内导航不销', () => {
    pm.newTab('https://human.example/');
    const tid = pm.newTab('https://a.example/compose', {
      show: false, group: pm.ensureGroup('s6', null, { capped: true }).id,
    });
    // 记账在 executeAction 的第一个 await 之前，所以不用等它跑完（动作本身在这套桩
    // 里会失败，那是另一件事 —— 这里钉的是"把文字送进页面会留下草稿标记"）。
    pm.executeAction('type', 'e:div', { text: '写到一半' }, tid).catch(() => {});
    expect(pm._tabHasDraft.get(tid), 'agent 输入过的页不许被弹窗挤掉').toBe(true);

    pm.executeAction('clear', 'e:div', {}, tid).catch(() => {});
    expect(pm._tabHasDraft.has(tid), '内容被清掉了就没有草稿可丢，保护该跟着销').toBe(false);

    pm._setDraft(tid, true);
    pm.tabs.get(tid).webContents.emit('did-navigate', {}, 'https://a.example/other');
    expect(pm._tabHasDraft.has(tid), '换了文档 = 草稿要么提交了要么没了').toBe(false);

    pm._setDraft(tid, true);
    // 页内导航（pushState / #hash）**不**销：SPA 发私信、发评论走的就是这条路
    pm.tabs.get(tid).webContents.emit('did-navigate-in-page', {}, 'https://a.example/#x');
    expect(pm._tabHasDraft.get(tid), '页内导航不等于内容已经保存').toBe(true);
  });

  it('PM-50 关掉草稿页之后标记跟着消失：下一个 tab 不许继承别人的草稿', () => {
    pm.newTab('https://human.example/');                 // 人眼前那一页，别让新页被自动顶上去
    const gid = pm.ensureGroup('s7', null, { capped: true }).id;
    const tid = pm.newTab('https://a.example/compose', { show: false, group: gid });
    pm._setDraft(tid, true);
    pm.closeTab(tid);
    expect(pm._tabHasDraft.has(tid)).toBe(false);
    expect(pm._mutedTabs.has(tid), '静音状态同理').toBe(false);
    const next = pm.newTab('https://b.example/', { show: false, group: gid });
    expect(pm._tabHasDraft.has(next), 'tabId 不复用，但判据也不能靠"上一个"').toBe(false);
    expect(pm.tabs.get(next).webContents.isMuted(), '新页按自己的归属重算').toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 受信输入前的可见性闸门（shared/input_routing.cjs 的执行侧）
//
// 钉的是 2026-11-03 逐杠杆实测换来的那条事实：窗口从未显示过时，页面自报
// document.visibilityState:'visible' 的**唯一条件**是它拿到过 CDP 的
// Emulation.setFocusEmulationEnabled；没拿到的页一律 hidden，而 Chromium 对 hidden
// 文档**丢弃**模拟输入 —— 发出去不报错、不排队、也不改投给别人，而旧回执照样写
// success:true。判据本身在纯函数里钉（tests/test_input_routing.js），这里只钉执行：
// 命令发没发、发了几发、失败回执长什么样、以及有没有顺手把 z 序 / activeTab 改了。
// ---------------------------------------------------------------------------
describe('动作之前先确认这一页收得到输入（hidden 文档会吞掉 CDP 输入）', () => {
  const agentGroup = (sessionId) => pm.ensureGroup(sessionId, null, { capped: true }).id;

  // 背景：先有一页在"人眼前"，再开一页 agent 的后台页 —— 后者的 debugger 换成
  // 可观测的桩：记下每一发 CDP 命令，并按给定序列回答"你现在 visible 吗"。
  // 用**序列**而不是布尔，是因为闸门补完那一招会再问一次，测试要能分别描述
  // "补完就翻成 visible"和"补完还是 hidden"这两种真实结果。
  function observeCdp(tid, visibilityAnswers) {
    const wc = pm.tabs.get(tid).webContents;
    wc.debugger.attached = true;
    const cmds = [];
    let n = 0;
    wc.debugger.sendCommand = async (method, params) => {
      cmds.push({ method, params });
      const expr = params && params.expression;
      // 两条 Runtime.evaluate 靠**长度**分开：可见性探针是一句极短的读，页面指纹
      // 探针是一大段 JS。刻意不去匹配实现里的具体语句 —— 改措辞会让这个桩静默
      // 走错分支，而分错的样子（指纹那边拿到字符串）会直接让断言变红。
      const isVisProbe = method === 'Runtime.evaluate' && typeof expr === 'string' && expr.length < 200;
      if (isVisProbe) {
        const v = visibilityAnswers[Math.min(n, visibilityAnswers.length - 1)];
        n += 1;
        return v === undefined || v === null ? {} : { result: { value: v } };
      }
      // 指纹探针给 __err 形状 → _pageProbe 降级成 null（不然会走 canvas 三采样白等）。
      return { result: { value: { __err: 'stub' } } };
    };
    const methods = () => cmds.map((c) => c.method);
    const emulate = () => cmds.filter((c) => c.method === 'Emulation.setFocusEmulationEnabled');
    return { wc, cmds, methods, emulate };
  }

  const bgTab = (sessionId, url = 'https://a.example/compose') => {
    pm.newTab('https://human.example/');                  // 人眼前那一页（挡住新页被自动顶上去）
    return pm.newTab(url, { show: false, group: agentGroup(sessionId) });
  };

  it('PM-51 量到 hidden → 补一发焦点伪造；补完翻成 visible 就放行', async () => {
    const tid = bgTab('s8');
    const cdp = observeCdp(tid, ['hidden', 'visible']);
    const activeBefore = pm.activeTab;
    const gate = await pm._inputGate('click', 'e:1', tid);
    expect(gate, '补完已经收得到 → 放行（这正是"第二个 agent 点不动"的解）').toBe(null);
    expect(cdp.emulate(), '一次就翻转，是实测出来的').toHaveLength(1);
    expect(cdp.emulate()[0].params.enabled).toBe(true);
    expect(pm.activeTab, '这一招不许动 activeTab').toBe(activeBefore);
  });

  it('PM-52 补完还是 hidden → 只补一次，然后如实失败、输入事件一发都不投', async () => {
    const tid = bgTab('s9');
    const cdp = observeCdp(tid, ['hidden']);
    const res = await pm.executeAction('click', 'e:1', {}, tid);
    expect(res.success).toBe(false);
    expect(res.input_blocked, '调用方熟悉的旧回执是 success:true，必须有个字段点破"什么都没发生"').toBe(true);
    expect(res.visibility).toBe('hidden');
    expect(res.error).toContain('was NOT delivered');
    expect(res.error).toContain('Nothing was clicked or typed');
    expect(cdp.methods().filter((m) => m.startsWith('Input.')), '被丢弃的事件不算失败，伪装成功才算失败').toEqual([]);
    expect(cdp.emulate(), '补一次是修，补两次是抖').toHaveLength(1);
  });

  it('PM-53 本来就 visible → 一发伪造都不发（常规路径不多做事）', async () => {
    const tid = bgTab('s10');
    const cdp = observeCdp(tid, ['visible']);
    expect(await pm._inputGate('type', 'e:1', tid)).toBe(null);
    expect(cdp.emulate()).toHaveLength(0);
    expect(cdp.methods().filter((m) => m === 'Runtime.evaluate'), '问一次就够').toHaveLength(1);
  });

  it('PM-54 只读与控制类动作连可见性都不问（upload 走 JS 路径，hidden 照样收）', async () => {
    const tid = bgTab('s11');
    const cdp = observeCdp(tid, ['hidden']);
    for (const a of ['get_value', 'reload', 'repaint', 'upload', 'scroll']) {
      expect(await pm._inputGate(a, 'e:1', tid), a + ' 不该被闸').toBe(null);
    }
    expect(cdp.cmds, '一次都不该有').toEqual([]);
  });

  it('PM-55 量不到（没有 CDP 会话）→ 放行，而且一次命令都不试', async () => {
    const tid = bgTab('s12');
    const wc = pm.tabs.get(tid).webContents;
    const tried = [];
    wc.debugger.sendCommand = async (m) => { tried.push(m); return {}; };
    wc.debugger.attached = false;          // 没有 debugger 会话的那条老路的形状
    expect(await pm._visibilityState(tid)).toBe(null);
    expect(await pm._inputGate('click', 'e:1', tid), '观测能力不足不许反过来让动作失败').toBe(null);
    expect(tried, '没 attach 就一次都不发（发出去只会拿到一个 reject）').toEqual([]);
    expect(wc.debugger.attached, '也不许由闸门去补 attach —— 那是别人的生命周期').toBe(false);
  });

  it('PM-56 AI_BROWSER_INPUT_FOCUS=0 关掉的是"那一招"，不是"别说谎"', async () => {
    process.env.AI_BROWSER_INPUT_FOCUS = '0';
    try {
      const tid = bgTab('s13');
      const cdp = observeCdp(tid, ['hidden']);
      const gate = await pm._inputGate('click', 'e:1', tid);
      expect(cdp.emulate(), '开关关掉就不补').toHaveLength(0);
      expect(gate && gate.success, '但退路退到如实报错，不是退到假装成功').toBe(false);
      expect(gate.input_blocked).toBe(true);
      expect(gate.error).toContain('AI_BROWSER_INPUT_FOCUS=0');
    } finally {
      delete process.env.AI_BROWSER_INPUT_FOCUS;
    }
  });

  it('PM-57 AI_BROWSER_FOCUS=never 下这一招根本做不到：一发的伪造都不许有，文案点名原因', async () => {
    // 这一格是同一次实测里顺手证伪的：never 时**连活动页都是 hidden**，模拟输入
    // 一样被丢，而旧回执照样写 success:true。那种组合结构性地做不到，只能说。
    process.env.AI_BROWSER_FOCUS = 'never';
    try {
      const tid = bgTab('s14');
      const cdp = observeCdp(tid, ['hidden']);
      const gate = await pm._inputGate('click', 'e:1', tid);
      expect(cdp.emulate(), '策略不许伪造，伪造一发都不许发').toHaveLength(0);
      expect(gate.success).toBe(false);
      expect(gate.error).toContain('AI_BROWSER_FOCUS=never');
    } finally {
      delete process.env.AI_BROWSER_FOCUS;
    }
  });

  it('PM-58 闸门只动那一页的焦点态：z 序、窗口、别人的页一概不碰', async () => {
    const human = 1;
    const tid = bgTab('s15');
    const cdp = observeCdp(tid, ['hidden', 'visible']);
    const other = observeCdp(human, ['visible']);
    const win = pm.window;
    const hits = [];
    expect(win.contentView.children.length, '前置：两页都挂着').toBeGreaterThan(0);
    win.contentView.addChildView = () => hits.push('addChildView');
    win.contentView.removeChildView = () => hits.push('removeChildView');
    win.show = () => hits.push('show');
    win.focus = () => hits.push('focus');
    const origSetBounds = win.setBounds || (() => {});
    win.setBounds = () => { hits.push('setBounds'); origSetBounds(); };

    expect(await pm._inputGate('click', 'e:1', tid)).toBe(null);
    expect(hits, '置顶 / 重挂 / 显示窗口 / 抢焦点 / 重排 全部实测无效，闸门一律不许做').toEqual([]);
    expect(other.emulate(), '只补要操作的那一页，不把八页各伪造一遍').toHaveLength(0);
    expect(pm.activeTab).toBe(human);
    expect(pm.tabs.get(tid).webContents.isMuted(), '也不许顺手改静音归属').toBe(true);
  });

  it('PM-59 可见性探针的三种降级形状一律返回 null，绝不抛', async () => {
    const tid = bgTab('s16');
    expect(await pm._visibilityState(9866), '拿不到视图').toBe(null);
    const wc = pm.tabs.get(tid).webContents;
    wc.debugger.attached = true;
    wc.debugger.sendCommand = async () => { throw new Error('CDP 会话断了'); };
    expect(await pm._visibilityState(tid), '命令 reject').toBe(null);
    wc.debugger.sendCommand = async () => ({ result: { value: { nested: 'not a string' } } });
    expect(await pm._visibilityState(tid), '回来的不是字符串（页面被改写过 / 拿到了别的东西）').toBe(null);
    wc.debugger.sendCommand = async () => { throw new Error('不该被等到'); };
    expect(await pm._inputGate('click', 'e:1', tid), '探针坏了也要放行').toBe(null);
  });
});

// 2026-11-29 用户报的现场：阿里国际站活动报名页 ERR_CONNECTION_REFUSED 之后，
// 点浏览器返回**永远停在同一张错误页**上。
//
// 用 ui.history 读出来的真实栈（不是猜的）：
//   4  http://127.0.0.1:59999/        ← 失败导航自己占的条目，url 是原始地址
//   5  file:///…/error_page.html?…    ← 我们又 loadURL 追了一条
// 一次失败让栈多出两条垃圾。点返回落回"打不开的那一条"→ 重新请求 → 又失败 →
// 又追一条；而 Chromium 对加载不了的条目会直接 abort 回退（实测连调两次
// history.back()，URL 和 history.length 都纹丝不动）。
//
// 修法全部在历史栈里做，**不另记"上一个页面"** —— 记住单值只能退一层，
// 再点一次又回到错误页，等于换个死循环（用户当场指出）。所以：
//   · 失败时错误页 replace 掉失败那一条（判据用当前文档 URL，不是 getAllEntries）
//   · back() 逐个条目退，只跳过我们自己加载的错误页
describe('错误页的返回：历史栈要干净，不是另记一个"上一页"（2026-11-29）', () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  /** 造一个"真的打开过 a.example，然后又打开过 b.example"的 tab。 */
  async function tabOnAB() {
    const tid = pm.newTab('https://a.example/start');
    const wc = pm.tabs.get(tid).webContents;
    wc.emit('did-finish-load');   // 占位页就绪 → proceed 发出真实导航
    await flush();
    wc.emit('did-navigate', {}, 'https://a.example/start');
    wc.historyEntries.push({ url: 'https://b.example/' });
    wc.historyIndex = wc.historyEntries.length - 1;
    wc.url = 'https://b.example/';
    return { tid, wc };
  }

  /**
   * 复刻一次真实失败：失败导航先占住当前条目（url = 原始地址），然后 fire。
   *
   * ⚠️ 第一个 null 是 Electron 回调里的 event 参数。EventEmitter 的 emit 把
   * 第一个实参直接交给监听器，少写这一个会让后面四个参数整体错位一格 ——
   * 表现成"事件明明发了，handler 却当成了子帧失败直接 return"。
   */
  function failInto(wc, failedUrl, code = -102, desc = 'ERR_CONNECTION_REFUSED') {
    wc.historyEntries.push({ url: failedUrl });
    wc.historyIndex = wc.historyEntries.length - 1;
    wc.url = failedUrl;           // 当前文档 = 失败地址（Chromium 的真实状态）
    wc.emit('did-fail-load', null, code, desc, failedUrl, true);
  }

  // 注意：这里故意用 **http** 地址。https 连不上会先降级成 http 重试一次
  // （2026-12-05 加的，见 PM-HTTP-*），那会把这一组"错误页/历史栈"的用例带偏；
  // 这一组要验的是错误页自己的行为，所以用一个不会触发降级的地址。
  it('PM-70 失败 → 错误页加载完成后，把失败条目从历史里真的删掉', async () => {
    const { tid, wc } = await tabOnAB();
    failInto(wc, 'http://dead.example/');
    expect(wc.historyEntries.some((e) => e.url === 'http://dead.example/'), '先确认它确实进了历史').toBe(true);

    wc.emit('did-finish-load');   // 错误页加载完成 → 触发清理
    expect(wc.historyEntries.some((e) => e.url === 'http://dead.example/'), '失败条目该被删掉').toBe(false);
    expect(pm._failedNav.get(tid)?.has('http://dead.example/') || false, '删干净了就不该再进跳过名单').toBe(false);
    expect(wc.historyEntries[wc.historyIndex].url).toContain('error_page.html');
  });

  it('PM-71 删不掉时退回"跳过名单"，back() 仍然不会踩回失败地址', async () => {
    const { tid, wc } = await tabOnAB();
    failInto(wc, 'http://dead.example/');
    // 内核不提供 / 调用失败：删除能力不可用时，必须退化成"跳过"
    wc.navigationHistory.removeEntryAtIndex = () => false;
    wc.emit('did-finish-load');

    expect(pm._failedNav.get(tid).has('http://dead.example/'), '删不掉就要记进名单').toBe(true);
    expect(pm.back(tid)).toBe(true);
    expect(wc.url, '跳过失败条目和错误页，落到真正的上一页 b').toBe('https://b.example/');
  });

  it('PM-72 back() 一步落到上一个真实页面（失败条目已删 / 错误页被跳过）', async () => {
    const { tid, wc } = await tabOnAB();
    failInto(wc, 'http://dead.example/');
    wc.emit('did-finish-load');
    expect(String(wc.url)).toContain('error_page.html');

    expect(pm.back(tid)).toBe(true);
    expect(wc.url).toBe('https://b.example/');
  });

  // 用户当场指出的问题：记住"最后一个"只能退一层，再点就回到错误页。
  // 这条钉住"继续返回"必须继续往前退，而不是换个死循环。
  it('PM-73 继续返回要能一路往回退，不许退一步又卡回错误页', async () => {
    const { tid, wc } = await tabOnAB();
    failInto(wc, 'http://dead.example/');
    wc.emit('did-finish-load');

    expect(pm.back(tid)).toBe(true);
    expect(wc.url).toBe('https://b.example/');

    expect(pm.back(tid)).toBe(true);
    expect(wc.url, '第二次返回要退到 a').toBe('https://a.example/start');

    // 第三次继续退（前面是 newTab 的占位页）—— 关键是**不许**再出现 error_page
    pm.back(tid);
    expect(wc.url).not.toContain('error_page.html');
  });

  it('PM-74 前面没有真实页面时 back() 返回 false，不假装能退', async () => {
    const tid = pm.newTab('https://nowhere.example/');
    const wc = pm.tabs.get(tid).webContents;
    // 栈里只剩错误页（连占位页那条都被顶掉了）
    wc.historyEntries = [{ url: 'file:///tmp/error_page.html?url=x' }];
    wc.historyIndex = 0;
    wc.url = 'file:///tmp/error_page.html?url=x';

    expect(pm.back(tid)).toBe(false);
  });

  it('PM-75 普通页面上 back() 仍然走原生历史', async () => {
    const { tid, wc } = await tabOnAB();
    expect(pm.back(tid)).toBe(true);
    expect(wc.url).toBe('https://a.example/start');
  });

  // 这一条守的不是逻辑，是**页面运行环境**：错误页和站点页共用同一个
  // webContents（nodeIntegration:false），里面没有 require。
  // 之前那几行从 electron 取 ipcRenderer 的写法直接抛错，脚本断在那里，
  // 重试/返回/输入框三个按钮全都没绑事件 —— 用户看到的是"点了没反应"。
  it('PM-77 错误页不许 require（它跑在 nodeIntegration:false 的页面里）', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'error_page.html'), 'utf8');
    expect(html, 'error_page.html 里出现 require( = 按钮会在第一行脚本就死掉').not.toMatch(/\brequire\s*\(/);
  });
});

// 2026-11-29 用户反馈：agent 普遍开了一堆标签组，背离"一个 agent 一组"。
//
// 根因是组的归属键用了**连接 id**（每次 WS 连接都是新 sessionId），而 MCP 会自动
// 重连 —— 浏览器重启、网络抖动都换来一个新组，旧组的页留在标签栏上。
// 修法：MCP 进程自报一个稳定 key（一次会话一个），组按 key 归并；
// 连接断开时销号，组里没人也没页就回收。
//
// 用户明确要的两条边界：
//   · 同一框架里开多个 agent（各自一个进程）→ 可以各自一组（它们干的事不一样）
//   · 同一个 agent 跨重连 → 必须还是同一组（页还在，能接着干）
describe('标签组的归属与回收（一个 agent 一组，不是一次连接一组）', () => {
  it('PM-80 同一个 agent 进程重连（同 key、不同连接）复用同一组', () => {
    const g1 = pm.ensureGroup('mcp-abc', 'Trae', { capped: true, sessionId: 's1' });
    const g2 = pm.ensureGroup('mcp-abc', 'Trae', { capped: true, sessionId: 's2' });

    expect(g2.id, '重连不该换组 —— 换了就是标签栏里又多一个同名组').toBe(g1.id);
    expect(pm._groups.size).toBe(1);
  });

  it('PM-81 同一框架里两个 agent（不同进程 = 不同 key）各自一组', () => {
    const a = pm.ensureGroup('mcp-aaa', 'Trae', { capped: true, sessionId: 's1' });
    const b = pm.ensureGroup('mcp-bbb', 'Trae', { capped: true, sessionId: 's2' });

    expect(a.id).not.toBe(b.id);
    expect(pm._groups.size, '两个任务互不干扰，各占一组').toBe(2);
  });

  it('PM-82 连接走了且组里没有页 → 整组回收（CLI 每条命令不该留空组）', () => {
    pm.ensureGroup('cli-1', 'Terminal', { sessionId: 's1' });
    expect(pm._groups.size).toBe(1);

    pm.unregisterClient('s1');
    expect(pm._groups.size, '空组不收，_groupSeq 会一直涨、新组颜色跟着漂').toBe(0);
  });

  it('PM-83 组里还有页 → 组留着（人能看，agent 回来也能接着干）', () => {
    const g = pm.ensureGroup('mcp-abc', 'Trae', { capped: true, sessionId: 's1' });
    pm.newTab('https://a.example/', { group: g.id });

    pm.unregisterClient('s1');
    expect(pm._groups.has(g.id), '有页的组不许自动删 —— 用户要能手动关，也能让 agent 自己关').toBe(true);
    expect(pm.tabsInGroup(g.id).length).toBe(1);
  });

  it('PM-84 组被两条连接共用时，走掉一条不能把组收掉', () => {
    const g = pm.ensureGroup('mcp-abc', 'Trae', { capped: true, sessionId: 's1' });
    pm.ensureGroup('mcp-abc', 'Trae', { capped: true, sessionId: 's2' });

    pm.unregisterClient('s1');
    expect(pm._groups.has(g.id), '还有一条连接在用它').toBe(true);

    pm.unregisterClient('s2');
    expect(pm._groups.has(g.id), '最后一条也走了、组里又没页，这时才收').toBe(false);
  });

  it('PM-85 groups 回执里不许带内部引用计数', () => {
    const g = pm.ensureGroup('mcp-abc', 'Trae', { capped: true, sessionId: 's1' });
    pm.newTab('https://a.example/', { group: g.id });

    const row = pm.listGroups()[0];
    expect(row).toBeTruthy();
    expect(row.sessions, 'sessions 是内部 Set，序列化出来只是个 {}').toBeUndefined();
    expect(row.count).toBe(1);
  });

  // ---- 第二轮（2026-11-29 晚）：进程换了，组不该跟着换 ------------------
  //
  // 用户第二次报"一个 agent 还是会开多个组"。实测复现：客户端的每次新会话都会
  // 拉起一个新的 MCP 进程，AGENT_KEY 是进程级的 → 新 key → 新组；旧组的页还留着，
  // 于是同一件事干一天，标签栏上就有三组（Agent 37 / 41 / 45）。
  //
  // 修法是加第二层身份 scope（客户端名 + 工作目录，跨进程不变）：
  // 新 key 遇到"同 scope 且没人用"的旧组就收养它；旧组被别人占着就新建。

  /** 让一个刚断开的组"过了保护期"，可以被收养（见 GROUP_ADOPT_IDLE_MS）。 */
  function expireIdle(g) {
    g.idleSince = Date.now() - 5000;
  }

  it('PM-86 新进程（新 key）同 scope → 收养旧组，页还在、编号不变', () => {
    const g1 = pm.ensureGroup('mcp-old', 'Trae', { capped: true, sessionId: 's1', scope: 'Trae:proj-a' });
    pm.newTab('https://a.example/', { group: g1.id });
    pm.unregisterClient('s1');
    expireIdle(g1);

    const g2 = pm.ensureGroup('mcp-new', 'Trae', { capped: true, sessionId: 's2', scope: 'Trae:proj-a' });

    expect(g2.id, '同一个项目里的新会话 = 同一个 agent，必须接回原来那组').toBe(g1.id);
    expect(pm.tabsInGroup(g2.id).length, '页还在，agent 回来能接着干').toBe(1);
    expect(g2.seq).toBe(g1.seq);
    expect(pm._groups.size, '不许再多出一组').toBe(1);
  });

  it('PM-87 同 scope 但旧组还有人用 → 不收养，各占一组（并发 agent 不许合并）', () => {
    const a = pm.ensureGroup('mcp-a', 'Trae', { capped: true, sessionId: 's1', scope: 'Trae:proj-a' });
    const b = pm.ensureGroup('mcp-b', 'Trae', { capped: true, sessionId: 's2', scope: 'Trae:proj-a' });

    expect(b.id).not.toBe(a.id);
    expect(pm._groups.size).toBe(2);
  });

  it('PM-88 不同 scope（不同项目 / 不同客户端）→ 各自一组', () => {
    const a = pm.ensureGroup('mcp-a', 'Trae', { capped: true, sessionId: 's1', scope: 'Trae:proj-a' });
    const b = pm.ensureGroup('mcp-b', 'Trae', { capped: true, sessionId: 's2', scope: 'Trae:proj-b' });

    expect(a.id).not.toBe(b.id);
  });

  it('PM-89 组被回收后再回来，编号和颜色不变（不许从 Agent 37 跳到 Agent 41）', () => {
    const g1 = pm.ensureGroup('mcp-a', 'Trae', { capped: true, sessionId: 's1', scope: 'Trae:proj-a' });
    const { seq, color, label } = g1;
    pm.unregisterClient('s1');               // 组里没页 → 整组回收
    expect(pm._groups.has(g1.id)).toBe(false);

    const g2 = pm.ensureGroup('mcp-b', 'Trae', { capped: true, sessionId: 's2', scope: 'Trae:proj-a' });
    expect(g2.seq, '同一个身份，编号要复用').toBe(seq);
    expect(g2.color, '颜色也要复用 —— 人记的是"紫色的那个"').toBe(color);
    expect(g2.label).toBe(label);
  });

  it('PM-90 CLI 的 hello 必须自带固定 key —— 否则每条命令都会新建一个组', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'cli_call.cjs'), 'utf8');
    const hello = src.slice(src.indexOf("'ui.hello'"));
    expect(hello, "hello 里没有 key，服务端会退回连接 id：一次 CLI 调用 = 一个 Terminal 组")
      .toMatch(/key:\s*'cli'/);
    expect(hello, 'CLI 共用一组，批量脚本不能被 8 页上限拦住').toMatch(/capped:\s*false/);
  });

  it('PM-91 capped:false 的组不受上限约束（CLI 批量开页）', () => {
    const g = pm.ensureGroup('cli', 'Terminal', { capped: false, sessionId: 's1', scope: 'cli' });
    expect(g.capped).toBe(false);
    expect(pm.canOpenInGroup(g.id).allowed).toBe(true);
  });

  it('PM-92 收养有保护期：刚断开的一瞬间别人抢不走（防重连被劫）', () => {
    const g1 = pm.ensureGroup('mcp-old', 'Trae', { capped: true, sessionId: 's1', scope: 'Trae:proj-a' });
    pm.newTab('https://a.example/', { group: g1.id });
    pm.unregisterClient('s1');

    // 不推进时间：idleSince 就是刚才，还在 GROUP_ADOPT_IDLE_MS 之内
    const g2 = pm.ensureGroup('mcp-other', 'Trae', { capped: true, sessionId: 's2', scope: 'Trae:proj-a' });
    expect(g2.id, 'A 可能正在重连，B 不许把它的组连页一起端走').not.toBe(g1.id);
  });

  // 实测发现的第二个坑（2026-11-29 晚，打包装好后跑并发探针）：
  // 两个进程同 scope 同时起，第二个新建组时照着身份缓存发号，于是标签栏上
  // 出现两个都叫 "Agent 3" 的组 —— 比多一组更让人困惑。
  it('PM-93 同 scope 并发两组：编号和显示名都不许重复', () => {
    const a = pm.ensureGroup('mcp-a', 'Trae', { capped: true, sessionId: 's1', scope: 'Trae:proj-a' });
    const b = pm.ensureGroup('mcp-b', 'Trae', { capped: true, sessionId: 's2', scope: 'Trae:proj-a' });

    expect(b.seq, '第二个组不能复用第一个组的编号').not.toBe(a.seq);
    expect(b.label, '两个都叫 "Trae" 的话，人没法指着说话').not.toBe(a.label);
    expect(b.label).toContain('Trae');
    expect(pm.listGroups().map((g) => g.label)).toEqual([...new Set(pm.listGroups().map((g) => g.label))]);
  });
});

// 2026-11-29 阿里巴巴商品发布页：agent 改完标题点保存，提交上去的还是旧标题。
// 两个根因都在"输入"这一层，各留一条闸门。
describe('输入链路的两个真实站点闸门（2026-11-29）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'page_manager.js'), 'utf8');

  // ① 逐字符键入曾经硬编码 code:''、windowsVirtualKeyCode:0。事件照样落进
  //    DOM（所以从回执上看不出问题），但页面凡是"判断这次输入像不像真人敲的"
  //    逻辑都会走另一条分支。
  it('PM-94 逐字符键入要带真实键盘的 code / virtualKeyCode', () => {
    const at = src.indexOf('async _typeChars');
    expect(at, '_typeChars 不见了？改名的话这条闸门要一起改').toBeGreaterThan(-1);
    const body = src.slice(at, at + 1200);
    expect(body, 'keySpec 能把字符映射成 KeyA/65、Digit1/49 这种真实键形').toMatch(/keySpec\(ch\)/);
    expect(body, 'keyCode 要跟着 keySpec 走，不能恒为 0').toMatch(/windowsVirtualKeyCode:\s*spec\.vk/);
  });

  // ② 阿里的 SellOInput 只在 blur 时把内层草稿提交给表单数据源。不 blur 就点
  //    保存，提交的是旧值，页面随后还会把输入框回滚 —— 用户看到"改了又变回去"。
  it('PM-95 输入成功后要主动失焦，并如实标注是否真的失焦了', () => {
    expect(src, '要有 blurAfterInput 这个收尾').toMatch(/blurAfterInput/);
    expect(src, '回执里要写明这次提交是不是靠 blur 触发的').toMatch(/committed_by_blur/);
  });
});

// ── 身份池接线（Gate 3 / INV-1、INV-6）──────────────────────────────────
// 这一组只钉"池子怎么接进 PageManager"，不验真实 cookie 隔离（那要起 Electron，
// 在 e2e 里做）。判据刻意选的是"可观察结果"：partition 字符串、list 的字段、
// 每个 session 上到底装了几套钩子。
describe('身份池接线', () => {
  function fakeSession() {
    const s = {
      req: 0, chk: 0, wd: 0, before: 0, resp: 0, headers: 0,
      cookies: { get: async () => [], set: async () => {}, flushStore: async () => {} },
      setPermissionRequestHandler() { s.req += 1; },
      setPermissionCheckHandler() { s.chk += 1; },
      on(ev) { if (ev === 'will-download') s.wd += 1; },
      webRequest: {
        onHeadersReceived() { s.headers += 1; },
        onResponseStarted() { s.resp += 1; },
        onBeforeSendHeaders() { s.before += 1; },
      },
    };
    return s;
  }

  it('PM-PROF-1: 没有池时，建页与解析都退回 config.viewPartition（INV-1）', () => {
    const id = pm.newTab('https://example.com');
    expect(pm.tabs.get(id).opts.webPreferences.partition).toBe(config.viewPartition);
    expect(pm.resolvePartition('a1')).toBe(config.viewPartition);
    expect(pm.resolvePartition(undefined)).toBe(config.viewPartition);
    expect(pm.resolvePartition('public')).toBe(config.viewPartition);
  });

  it('PM-PROF-2: 有池时按名字取 partition，public/缺省仍走老路径', () => {
    pm.setSessionPool({
      partitionOf: (n) => 'persist:ai-browser@p-' + n,
      profileOf: () => null,
    });
    expect(pm.resolvePartition('a1')).toBe('persist:ai-browser@p-a1');
    expect(pm.resolvePartition('public')).toBe(config.viewPartition);
    expect(pm.resolvePartition(undefined)).toBe(config.viewPartition);
  });

  it('PM-PROF-3: listTabs 从 session 反查身份，且公共页不带该字段', () => {
    const named = fakeSession();
    const base = fakeSession();
    pm.setSessionPool({
      partitionOf: () => 'persist:x',
      profileOf: (s) => (s === named ? 'a1' : (s === base ? 'public' : null)),
    });
    const idA = pm.newTab('https://example.com/a');
    const idB = pm.newTab('https://example.com/b');
    Object.defineProperty(pm.tabs.get(idA).webContents, 'session', { value: named, configurable: true });
    Object.defineProperty(pm.tabs.get(idB).webContents, 'session', { value: base, configurable: true });

    const rows = pm.listTabs();
    expect(rows.find((t) => t.id === idA).profile).toBe('a1');
    expect(rows.find((t) => t.id === idB).profile).toBe(undefined);
  });

  it('PM-PROF-4: 每个 session 各装一套钩子，同一 session 重复调用不重装', () => {
    const a = fakeSession();
    const b = fakeSession();
    pm.installSessionHooks(a);
    pm.installSessionHooks(b);
    pm.installSessionHooks(a);          // 幂等
    expect([a.req, b.req]).toEqual([1, 1]);
    expect([a.chk, b.chk]).toEqual([1, 1]);
    expect([a.wd, b.wd]).toEqual([1, 1]);
    expect([a.headers, b.headers]).toEqual([1, 1]);
    expect(pm._session, '兼容：第一个仍是 this._session').toBe(a);
  });

  it('PM-PROF-5: client-hint 授权桶按 session 隔离（A 的授权不影响 B）', () => {
    const a = fakeSession();
    const b = fakeSession();
    pm.installSessionHooks(a);
    pm.installSessionHooks(b);
    expect(pm._grantsBySession.get(a)).toBeTruthy();
    expect(pm._grantsBySession.get(b)).toBeTruthy();
    expect(pm._grantsBySession.get(a)).not.toBe(pm._grantsBySession.get(b));
  });
});

describe('具名身份必须先 ensure', () => {
  it('PM-PROF-6: 具名 → 调 ensure；公共/缺省 → 不调；失败时不建页', () => {
    const ensured = [];
    pm.setSessionPool({
      ensure: (n) => { ensured.push(n); },
      partitionOf: (n) => 'persist:x@' + n,
      profileOf: () => null,
    });
    const id = pm.newTab('https://example.com', { profile: 'a1' });
    expect(ensured).toEqual(['a1']);
    expect(pm.tabs.get(id).opts.webPreferences.partition).toBe('persist:x@a1');

    pm.newTab('https://example.com');
    expect(ensured, '公共页不该创建池').toEqual(['a1']);

    const before = pm.tabs.size;
    pm.setSessionPool({
      ensure: () => { const e = new Error('limit'); e.code = 'profile_limit'; throw e; },
      partitionOf: () => 'persist:x',
      profileOf: () => null,
    });
    expect(() => pm.newTab('https://example.com', { profile: 'a9' })).toThrow(/limit/);
    expect(pm.tabs.size, '失败时不许留下半成品页').toBe(before);
  });
});

// 无痕组：人点「+无痕」/ agent 传 private:true 时开的东西。
// 三个判据缺一不可：**新组**（不与任何已有页共用）、**临时身份**（名字带 ~）、
// **关掉就释放**（组空了连池一起放，否则内存只涨不落）。
describe('无痕组（private）', () => {
  it('PM-PRIV-1: 每点一次都是一组一家：组 id、名字、身份都不重复', () => {
    const ensured = [];
    pm.setSessionPool({
      ensure: (n) => { ensured.push(n); },
      partitionOf: (n) => 'incognito@' + n,
      profileOf: () => null,
      remove: () => Promise.resolve({}),
    });
    const a = pm.newPrivateTab('https://example.com');
    const b = pm.newPrivateTab('https://example.com');
    expect(a).not.toBe(b);

    const ga = pm.groupOfTab(a), gb = pm.groupOfTab(b);
    expect(ga).toMatch(/^private:/);
    expect(gb).toMatch(/^private:/);
    expect(ga).not.toBe(gb);
    expect(pm.groupMeta(ga).kind).toBe('private');
    // 身份必须带 ~ 前缀（那是"临时池"的唯一判据，见 shared/profile.cjs）
    expect(ensured.length).toBe(2);
    expect(ensured[0].charAt(0)).toBe('~');
    expect(ensured[0]).not.toBe(ensured[1]);
    // 组要能被人认出来，但编号不能占用 agent 的 _groupSeq
    expect(pm.groupMeta(ga).label).toMatch(/无痕/);
  });

  it('PM-PRIV-2: 关掉组里最后一页 → 组没了，池也释放了', async () => {
    const removed = [];
    pm.setSessionPool({
      ensure: () => {},
      partitionOf: (n) => 'incognito@' + n,
      profileOf: () => null,
      remove: (n) => { removed.push(n); return Promise.resolve({}); },
    });
    const id = pm.newPrivateTab('https://example.com');
    const gid = pm.groupOfTab(id);
    expect(pm._groups.has(gid)).toBe(true);

    pm.closeTab(id);
    expect(pm._groups.has(gid), '空的无痕组不该留在标签栏').toBe(false);
    // remove 是 fire-and-forget（关页不能等它对磁盘IO），下一拍才看得到
    await new Promise((r) => setTimeout(r, 0));
    expect(removed.some((n) => n.charAt(0) === '~')).toBe(true);
  });

  it('PM-PRIV-3: 池到顶时把刚建的组撤掉，不留 0 页的空组', () => {
    pm.setSessionPool({
      ensure: () => { const e = new Error('too many incognito groups (8)'); e.code = 'profile_limit'; throw e; },
      partitionOf: () => 'incognito',
      profileOf: () => null,
      remove: () => Promise.resolve({}),
    });
    const before = pm._groups.size;
    expect(() => pm.newPrivateTab('https://example.com')).toThrow(/incognito/);
    expect(pm._groups.size, '失败时不许留下空组').toBe(before);
  });
});

// 2026-12-05：组 pill 左侧那个 ×（用户要求"像 macOS 关窗口那样整组关掉"）。
// 关键不是"能关"，而是**一次关干净**：边遍历 Map 边 closeTab 会跳过元素，
// 一组 8 页只会关掉一半 —— 那比没有这个按钮更糟（人以为关完了，其实还剩几页）。
describe('整组关闭（closeGroup）', () => {
  it('PM-CG-1: 一组 6 页一次关完，组也没了', () => {
    pm.setSessionPool({
      ensure: () => {},
      partitionOf: (n) => 'incognito@' + n,
      profileOf: () => null,
      remove: () => Promise.resolve({}),
    });
    const first = pm.newPrivateTab('https://example.com/0');
    const gid = pm.groupOfTab(first);
    for (let i = 1; i < 6; i += 1) pm.newTabInGroup(gid, 'https://example.com/' + i);
    const ids = pm.tabsInGroup(gid).map((t) => t.id);
    expect(ids.length).toBe(6);

    const r = pm.closeGroup(gid);
    expect(r.closed).toBe(6);
    expect(r.tabs.sort((a, b) => a - b)).toEqual(ids.sort((a, b) => a - b));
    expect(pm.tabsInGroup(gid).length).toBe(0);
    expect(pm._groups.has(gid), '空组要删掉，不留 0 页的空壳').toBe(false);
  });

  it('PM-CG-2: 只关这一组，别人的页一页都不许动', () => {
    pm.setSessionPool({
      ensure: () => {}, partitionOf: (n) => 'incognito@' + n,
      profileOf: () => null, remove: () => Promise.resolve({}),
    });
    const keep = pm.newTab('https://example.com/keep');
    const p1 = pm.newPrivateTab('https://example.com/p1');
    const gidA = pm.groupOfTab(p1);
    const p2 = pm.newPrivateTab('https://example.com/p2');
    const gidB = pm.groupOfTab(p2);

    pm.closeGroup(gidA);
    expect(pm.tabs.has(keep), '人的页不能被牵连').toBe(true);
    expect(pm.tabs.has(p2), '另一组不能被牵连').toBe(true);
    expect(pm.tabs.has(p1)).toBe(false);
    expect(pm._groups.has(gidB)).toBe(true);
  });

  it('PM-CG-3: 关的是当前正在看的那一页 → 自动切到剩下的某一页，不留白屏', () => {
    pm.setSessionPool({
      ensure: () => {}, partitionOf: (n) => 'incognito@' + n,
      profileOf: () => null, remove: () => Promise.resolve({}),
    });
    const survivor = pm.newTab('https://example.com/survivor');
    const p = pm.newPrivateTab('https://example.com/p');
    const gid = pm.groupOfTab(p);
    pm.setActive(p);
    expect(pm.activeTab).toBe(p);

    pm.closeGroup(gid);
    expect(pm.tabs.has(survivor)).toBe(true);
    expect(pm.activeTab, '关掉当前页后必须换到还有的那一页').toBe(survivor);
  });

  it('PM-CG-4: human / 空串 / 不存在的组 → 什么都不做（不能误伤人的标签页）', () => {
    const a = pm.newTab('https://example.com/a');
    for (const g of ['human', '', null, undefined, 'private:999']) {
      const r = pm.closeGroup(g);
      expect(r.closed, String(g)).toBe(0);
    }
    expect(pm.tabs.has(a)).toBe(true);
  });
});

describe('整组关闭的落位（与关单页同一套判据）', () => {
  const mkAgent = (sid) => pm.ensureGroup(sid, null, { capped: true }).id;

  it('PM-CG-5 组在标签条中间 → 整组让位，回到它前面那一页', () => {
    const gid = mkAgent('s-cg5');
    const h1 = pm.newTab('https://h1.example/');
    const p1 = pm.newTab('https://p1.example/', { show: false, group: gid });
    pm.newTab('https://p2.example/', { show: false, group: gid });
    pm.newTab('https://h2.example/');
    pm.setActive(p1);

    pm.closeGroup(gid);
    expect(pm.activeTab, '组占了它第一页的位置 → 前一个是 h1').toBe(h1);
  });

  it('PM-CG-6 组在标签条最前面（没有前一个）→ 回到它后面那一页', () => {
    const gid = mkAgent('s-cg6');
    const p1 = pm.newTab('https://p1.example/', { group: gid });
    const h = pm.newTab('https://h.example/');
    pm.setActive(p1);

    pm.closeGroup(gid);
    expect(pm.activeTab).toBe(h);
  });

  it('PM-CG-8 整组关掉、人这边没有页、还有别的组 → 补人页，不进另一个组', () => {
    const gidA = mkAgent('s-cg8a');
    const pA = pm.newTab('https://a.example/', { group: gidA });
    const gidB = mkAgent('s-cg8b');
    const pB = pm.newTab('https://b.example/', { show: false, group: gidB });
    pm.setActive(pA);

    pm.closeGroup(gidA);
    expect(pm.tabs.has(pB), '另一个组不能被牵连').toBe(true);
    expect(pm.activeTab, '不许跳到另一个组').not.toBe(pB);
    expect(pm.groupOfTab(pm.activeTab)).toBe('human');
  });

  it('PM-CG-7 人在看别的页时关掉一个后台组 → 视野不许被拽走', () => {
    const gid = mkAgent('s-cg7');
    const mine = pm.newTab('https://mine.example/');
    pm.newTab('https://p1.example/', { show: false, group: gid });
    pm.newTab('https://p2.example/', { show: false, group: gid });
    pm.setActive(mine);

    pm.closeGroup(gid);
    expect(pm.activeTab, '关后台组不该改变我在看什么').toBe(mine);
  });
});

// 2026-12-05：关掉一页之后该看哪一页（用户报「无论在哪关标签，激活的都变回最早的 [1]」）。
// 旧实现是 `this.tabs.keys().next()` —— Map 的第一个 key。下面这些顺序钉住新判据：
// 组内先看前一个、再看后一个；组空了才回到全局的前一个/后一个；一页不剩就补一页。
describe('关掉一页之后看哪一页（落位）', () => {
  const mkAgent = (sid) => pm.ensureGroup(sid, null, { capped: true }).id;

  it('PM-CL-1 组内关中间那页 → 组内前一个（不是最早那一页）', () => {
    const gid = mkAgent('s-cl1');
    const h = pm.newTab('https://h.example/');
    const p1 = pm.newTab('https://p1.example/', { show: false, group: gid });
    const p2 = pm.newTab('https://p2.example/', { show: false, group: gid });
    pm.newTab('https://p3.example/', { show: false, group: gid });
    pm.setActive(p2);

    pm.closeTab(p2);
    expect(pm.activeTab, '组内前一个是 p1，不是最早的人页 h').toBe(p1);
    expect(pm.tabs.has(h)).toBe(true);
  });

  it('PM-CL-2 组内第一页关掉 → 前边没了，看组内后一个', () => {
    const gid = mkAgent('s-cl2');
    const h = pm.newTab('https://h.example/');
    const p1 = pm.newTab('https://p1.example/', { show: false, group: gid });
    const p2 = pm.newTab('https://p2.example/', { show: false, group: gid });
    pm.setActive(p1);
    pm.closeTab(p1);
    expect(pm.activeTab).toBe(p2);
    expect(pm.tabs.has(h)).toBe(true);
  });

  it('PM-CL-3 组里只剩这一页 → 组没了，回到组前面那个人页', () => {
    const gid = mkAgent('s-cl3');
    const h1 = pm.newTab('https://h1.example/');
    const p = pm.newTab('https://p.example/', { show: false, group: gid });
    pm.newTab('https://h2.example/');
    pm.setActive(p);

    pm.closeTab(p);
    expect(pm.activeTab, '组整块让位 → 它前面那一页').toBe(h1);
    expect(pm._groups.has(gid), '组也该没了').toBe(false);
  });

  it('PM-CL-4 关的不是眼前那页 → 眼前一页不许动', () => {
    const gid = mkAgent('s-cl4');
    const keep = pm.newTab('https://keep.example/');
    const p = pm.newTab('https://p.example/', { show: false, group: gid });
    pm.setActive(keep);

    pm.closeTab(p);
    expect(pm.activeTab).toBe(keep);
  });

  it('PM-CL-5 关掉最后一页 → 自动补一页，不留空窗口', () => {
    const only = pm.newTab('https://only.example/');
    pm.closeTab(only);
    expect(pm.tabs.size, '必须还有一页').toBe(1);
    expect(pm.activeTab, '补出来的那页要在眼前').not.toBe(only);
    expect(pm.tabs.has(pm.activeTab)).toBe(true);
  });

  it('PM-CL-6 补出来的那页开在 homeUrl（= 启动页，不是空白）', () => {
    pm.homeUrl = 'https://home.example/';
    const spy = vi.spyOn(pm, 'newTab');
    const only = pm.newTab('https://only.example/');
    pm.closeTab(only);
    expect(spy).toHaveBeenCalledWith('https://home.example/');
  });

  it('PM-CL-8 人这边关光了、别的组还有页 → 补一页人的，不许进别的组', () => {
    const gid = mkAgent('s-cl8');
    const mine = pm.newTab('https://mine.example/');
    const p = pm.newTab('https://p.example/', { show: false, group: gid });
    pm.setActive(mine);

    pm.closeTab(mine);
    expect(pm.tabs.has(p), '别的组的页不许被牵连').toBe(true);
    expect(pm.activeTab, '必须落在新补的人页上，不是 agent 的页').not.toBe(p);
    expect(pm.groupOfTab(pm.activeTab)).toBe('human');
    expect(pm.tabs.get(pm.activeTab) && pm.tabs.get(pm.activeTab).webContents).toBeTruthy();
  });

  it('PM-CL-7 退出流程里不许补页（close() 之后关页一律不动）', () => {
    const only = pm.newTab('https://only.example/');
    pm._closed = true;
    pm.closeTab(only);
    expect(pm.tabs.size).toBe(0);
  });
});

// 2026-12-04：无痕组里开第二页（用户报「想在无痕组里操作，做不到」）。
// 关键不是"能再开一页"，而是**必须是同一份身份** —— 换个池就等于换了个人。
describe('同组开页（newTabInGroup）', () => {
  function poolOf(ensured) {
    return {
      ensure: (n) => { ensured.push(n); },
      partitionOf: (n) => 'incognito@' + n,
      profileOf: () => null,
      remove: () => Promise.resolve({}),
    };
  }

  it('PM-PRIV-4: 无痕组里再开一页 → 同组、同池（同一个 session）', () => {
    const ensured = [];
    pm.setSessionPool(poolOf(ensured));
    const a = pm.newPrivateTab('https://example.com/a');
    const gid = pm.groupOfTab(a);

    const b = pm.newTabInGroup(gid, 'https://example.com/b');
    expect(b).not.toBe(a);
    expect(pm.groupOfTab(b), '必须留在同一组').toBe(gid);
    expect(ensured[1], '身份要沿用组上的那个临时池').toBe(ensured[0]);
    // 身份池的物证：两个页用的是**同一个 partition**（Electron 里 partition 就是
    // session 的键，同键必同 session）。假 electron 的 `session` 每次访问都新建
    // 对象，所以比对象引用会假红 —— 比 partition 才对得上真实语义。
    const partOf = (id) => pm.tabs.get(id).opts.webPreferences.partition;
    expect(partOf(b)).toBe(partOf(a));
    expect(partOf(a)).not.toMatch(/^persist:/);
    expect(pm.tabsInGroup(gid).length).toBe(2);
  });

  it('PM-PRIV-5: 组不存在 → group_not_found，且不留下半成品页', () => {
    const ensured = [];
    pm.setSessionPool(poolOf(ensured));
    const before = pm.tabs.size;
    expect(() => pm.newTabInGroup('private:999', 'https://example.com')).toThrow(/no such tab group/);
    expect(pm.tabs.size).toBe(before);
  });

  it('PM-PRIV-6: 人的组没有"组身份"可继承 → 按普通开页（公共池）', () => {
    const ensured = [];
    pm.setSessionPool(poolOf(ensured));
    const id = pm.newTabInGroup('human', 'https://example.com');
    expect(pm.groupOfTab(id)).toBe('human');
    expect(ensured.length, '人的页不该建池').toBe(0);
  });
});

// 2026-12-05 用户报：「百度搜陕西继续教育，点陕西省专业技术人员继续教育网，跳转会乱套，
// 打不开」。落到日志里的现场是两次 nav_fail：https://jxjy.xidian.edu.cn/ -118
// ERR_CONNECTION_TIMED_OUT（这个站只有 80 端口，80 是 200）。
// 所以补一条浏览器该有的行为：https 连不上 → 同 tab 降级 http 再试一次，
// 且**只降一次**；证书错误不降级（那可能是中间人）。
describe('https 打不开时降级成 http（2026-12-05）', () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  async function tabOn(url) {
    const tid = pm.newTab(url);
    const wc = pm.tabs.get(tid).webContents;
    wc.emit('did-finish-load');   // 占位页就绪 → 真实导航发出
    await flush();
    return { tid, wc };
  }

  /** 失败的那一发会占住当前条目（同 failInto，但可以指定错误码）。 */
  function fail(wc, url, code, desc) {
    wc.historyEntries.push({ url });
    wc.historyIndex = wc.historyEntries.length - 1;
    wc.url = url;
    wc.emit('did-fail-load', null, code, desc, url, true);
  }

  it('PM-HTTP-1: https 连接超时 → 同 tab 用 http 重试，不落到错误页', async () => {
    const { tid, wc } = await tabOn('https://only80.example/');
    fail(wc, 'https://only80.example/', -118, 'ERR_CONNECTION_TIMED_OUT');
    expect(wc.url, '应当已经在加载 http 版本').toBe('http://only80.example/');
    expect(String(wc.url)).not.toContain('error_page.html');
    const tried = pm._httpFallbackTried.get(tid);
    expect(tried instanceof Set && tried.has('https://only80.example/'), '同一个地址只降一次').toBe(true);
  });

  it('PM-HTTP-2: 同一个地址只降一次 —— http 也失败时才出错误页', async () => {
    const { tid, wc } = await tabOn('https://only80.example/');
    fail(wc, 'https://only80.example/', -118, 'ERR_CONNECTION_TIMED_OUT');
    expect(wc.url).toBe('http://only80.example/');
    // http 也打不开：这时才该出错误页，而且不许再回头试 https
    fail(wc, 'http://only80.example/', -102, 'ERR_CONNECTION_REFUSED');
    expect(String(wc.url), '第二次失败落到错误页').toContain('error_page.html');
    expect(pm._failedNav.get(tid).has('http://only80.example/')).toBe(true);
  });

  it('PM-HTTP-3: 证书错误不降级（中间的证书问题不该被"修好"成明文）', async () => {
    const { tid, wc } = await tabOn('https://mitm.example/');
    fail(wc, 'https://mitm.example/', -202, 'ERR_CERT_AUTHORITY_INVALID');
    expect(String(wc.url)).toContain('error_page.html');
    expect(pm._httpFallbackTried.get(tid) || null, '证书错误不降级，连记账都不该有').toBe(null);
  });

  it('PM-HTTP-4: 本来就是 http 的地址失败 → 不降级（没有更低的可降）', async () => {
    const { wc } = await tabOn('http://dead.example/');
    fail(wc, 'http://dead.example/', -102, 'ERR_CONNECTION_REFUSED');
    expect(String(wc.url)).toContain('error_page.html');
  });

  it('PM-HTTP-5: AI_BROWSER_HTTPS_FALLBACK=0 可以整体关掉（诊断时用）', async () => {
    const prev = process.env.AI_BROWSER_HTTPS_FALLBACK;
    process.env.AI_BROWSER_HTTPS_FALLBACK = '0';
    try {
      const { wc } = await tabOn('https://only80.example/');
      fail(wc, 'https://only80.example/', -118, 'ERR_CONNECTION_TIMED_OUT');
      expect(String(wc.url), '关掉之后就是原来的错误页行为').toContain('error_page.html');
    } finally {
      if (prev === undefined) delete process.env.AI_BROWSER_HTTPS_FALLBACK;
      else process.env.AI_BROWSER_HTTPS_FALLBACK = prev;
    }
  });
});
