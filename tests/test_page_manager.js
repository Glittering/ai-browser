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
import { PageManager, NETWORK_REQUEST_INDEX_CAP } from '../src/main/page_manager.js';
import { PAGE_MANAGER_METHODS } from '../src/main/page_manager_contract.js';
import { recentErrors } from '../src/main/error_log.js';
import { config } from '../src/shared/config.js';
import tabState from '../src/shared/tab_state.cjs';
import pageObservation from '../src/shared/page_observation.cjs';
import frameProbe from '../src/shared/frame_probe.cjs';
// ER-010B：探针表达式要与生产同一份（§4 —— 探针只允许复用 findRefExpr 的解析器）。
import { findRefExpr, probeRefExpr } from '../src/shared/find_ref.cjs';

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
      this.loadCalls = [];
      this.title = '';
      this.destroyed = false;
      this.userAgent = '';
      this.zoom = 1;
      // ER-010B §14.7：可切换的 attach/on/remove 闸（默认 'ok' —— 既有用例行为不变）。
      // listeners 真实记录 {event, fn}，removeListener 用**同一 fn 对象**摘除；
      // 'partial-then-throw' 必须先 push 再抛（throw-before 不是"注册没发生"的证明）。
      this.debugger = {
        attached: false,
        attachMode: 'ok',          // 'ok' | 'throw'
        onMode: 'ok',              // 'ok' | 'throw-before' | 'partial-then-throw'
        removeMode: 'ok',          // 'ok' | 'throw-once' | 'throw-always'
        detachMode: 'ok',          // 'ok' | 'throw'
        listeners: [],             // [{event, fn}] —— 物理 install 的监听器
        removeCalls: [],           // [{event, fn}] —— 每次摘除尝试（含失败的）
        attachCalls: 0,
        detachCalls: 0,
        removeThrew: false,
        on: (event, fn) => {
          if (this.debugger.onMode === 'throw-before') throw new Error('on');
          this.debugger.listeners.push({ event, fn });
          if (this.debugger.onMode === 'partial-then-throw') throw new Error('on-partial');
        },
        removeListener: (event, fn) => {
          this.debugger.removeCalls.push({ event, fn });
          if (this.debugger.removeMode === 'throw-once' && !this.debugger.removeThrew) {
            this.debugger.removeThrew = true;
            throw new Error('remove');
          }
          if (this.debugger.removeMode === 'throw-always') throw new Error('remove');
          this.debugger.listeners = this.debugger.listeners.filter((l) => l.event !== event || l.fn !== fn);
        },
        attach: () => {
          if (this.debugger.attachMode === 'throw') throw new Error('attach');
          this.debugger.attached = true;
          this.debugger.attachCalls += 1;
        },
        detach: () => {
          this.debugger.detachCalls += 1;
          if (this.debugger.detachMode === 'throw') throw new Error('detach');
          this.debugger.attached = false;
        },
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
    // navDone 分支读它：这一页此刻还在不在加载（决定 nav state 是 loading 还是 ready）。
    isLoading() { return this.loading === true; }
    getTitle() { return this.title || ''; }
    getUserAgent() { return this.userAgent; }
    setUserAgent(ua) { this.userAgent = ua; }
    loadURL(url, opts) {
      this.loadCalls.push({ url, opts });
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

  it('PM-2a 普通空白新标签必须提交 about:blank，建立 renderer 文档', () => {
    const tid = pm.newTab(null, { show: false });
    const wc = pm.tabs.get(tid).webContents;
    expect(wc.loadCalls.map((x) => x.url)).toEqual(['about:blank']);
    expect(pm._tabNavState.get(tid)).toBe('blank');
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

  it('PM-2f 派生新标签插在来源标签之后，而不是整个标签栏末尾', () => {
    const opener = pm.newTab('https://opener.example/');
    const unrelated = pm.newTab('https://unrelated.example/', { show: false });
    const child = pm.newTab('https://child.example/', {
      show: false,
      insertAfterTabId: opener,
    });

    expect([...pm.tabs.keys()]).toEqual([opener, child, unrelated]);
    expect(pm.listTabs().map(tab => tab.id)).toEqual([opener, child, unrelated]);
  });

  it('PM-2c 页面 WebContents 获得焦点时只通知当前活动标签', () => {
    const onPageFocus = vi.fn();
    pm.onPageFocus = onPageFocus;
    const active = pm.newTab('https://active.example/');
    const background = pm.newTab('https://background.example/', { show: false });

    pm.tabs.get(background).webContents.emit('focus');
    expect(onPageFocus).not.toHaveBeenCalled();

    pm.setActive(background);
    pm.tabs.get(background).webContents.emit('focus');
    expect(onPageFocus).toHaveBeenLastCalledWith(background);

    pm.tabs.get(active).webContents.emit('focus');
    expect(onPageFocus).toHaveBeenCalledTimes(1);
  });

  it('PM-2e 下载管理页是单例，重复点击只切回现有页面', () => {
    const first = pm.openDownloadsManager();
    expect(first).toBeTruthy();
    expect(pm.tabs.get(first).webContents.getURL()).toContain('/renderer/downloads_manager.html');
    expect(pm.tabs.size).toBe(1);

    const second = pm.openDownloadsManager();
    expect(second).toBe(first);
    expect(pm.tabs.size).toBe(1);
    expect(pm.activeTab).toBe(first);
  });

  it('PM-2d 新标签登记完成后同步通知 UI，不依赖轮询发现', () => {
    const onTabCreated = vi.fn();
    pm.onTabCreated = onTabCreated;
    const tid = pm.newTab('https://new.example/');
    expect(pm.tabs.has(tid)).toBe(true);
    expect(onTabCreated).toHaveBeenCalledTimes(1);
    expect(onTabCreated).toHaveBeenCalledWith(tid);
  });
});

describe('screenshot 附属元数据探测', () => {
  it('无有效 evaluate 结果时标记 password_probe=skipped，不得默认为没有密码框', async () => {
    const tid = pm.newTab('https://screenshot-probe.example/');
    pm._shotFromSurface = vi.fn().mockResolvedValue({
      source: 'surface',
      data: Buffer.from('png').toString('base64'),
      meta: { width: 1, height: 1, devicePixelRatio: 1 },
    });
    pm.evaluate = vi.fn().mockResolvedValue(undefined);

    const shot = await pm.screenshot(tid, { source: 'surface' });

    expect(shot.ok).toBe(true);
    expect(shot.password_probe).toBe('skipped');
    expect(shot.warning).toContain('may contain typed secrets');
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

describe('初始下载接管（不依赖 loading.html）', () => {
  it('PM-DL-INIT-1 首次主文档导航直接变成下载时，接管结果页', async () => {
    const url = 'https://example.test/report.pdf';
    const tid = pm.newTab(url, { show: false });
    const show = vi.spyOn(pm, 'showDownloadResult').mockReturnValue(true);
    pm._onDownloadStarted({ id: 'd1', url, filename: 'report.pdf' }, tid);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(show).toHaveBeenCalledWith(tid, expect.objectContaining({ filename: 'report.pdf' }));
  });

  it('PM-DL-INIT-2 页面已提交后发起的站内下载不得替换当前页面', async () => {
    const url = 'https://example.test/report.pdf';
    const tid = pm.newTab(url, { show: false });
    pm.tabs.get(tid).webContents.emit('did-navigate', {}, url);
    const show = vi.spyOn(pm, 'showDownloadResult').mockReturnValue(true);
    pm._onDownloadStarted({ id: 'd2', url, filename: 'export.csv' }, tid);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(show).not.toHaveBeenCalled();
  });
});

describe('首次真实导航的状态机出口（newTab → beginNav）', () => {
  // freshWindow 的内容区是 1280×800，减去标签栏 86 → 整号视图是 {0,86,1280,714}。
  const FULL = { x: 0, y: 86, width: 1280, height: 714 };
  // 默认路径不再经过占位页：newTab 直接发真实导航。loading / pending 由
  // beginNav 写、由三个出口清 —— 只有一处状态机，失败一次不能永久卡住
  // （2026-11-02：状态机停在 'loading'，pendingNavUrl 的闸门跟着失效）。
  it('PM-30 popupRect 在挂视图之前就记好：新建那一刻就是浮层尺寸', () => {
    const rect = { x: 120, y: 154, width: 420, height: 520 };
    const tid = pm.newTab('https://a.example/login', { popupRect: rect });
    expect(pm.tabs.get(tid).getBounds()).toEqual(rect);
    expect(pm._popupRects.get(tid)).toEqual(rect);
  });

  it('PM-31 几何只有一个出口：窗口缩小浮层跟着夹，放大不把它撑回去', () => {
    const tid = pm.newTab('https://a.example/', { popupRect: { x: 300, y: 200, width: 420, height: 520 } });
    pm._layoutAllViews({ width: 500, height: 600 });   // 内容区 500×516
    expect(pm.tabs.get(tid).getBounds(), '浮层不许跑到窗口外面去').toEqual({ x: 80, y: 86, width: 420, height: 514 });
    pm._layoutAllViews({ width: 1280, height: 800 });
    expect(pm.tabs.get(tid).getBounds(), '可用区变大不等于站点重新请求过尺寸').toEqual({ x: 300, y: 200, width: 420, height: 520 });
    // 对照：普通 tab 永远铺满
    const other = pm.newTab('https://b.example/', { show: false });
    pm._layoutAllViews({ width: 1280, height: 800 });
    expect(pm.tabs.get(other).getBounds()).toEqual(FULL);
  });

  it('PM-32 布局审计的反查也问同一份判据：浮层被"纠正"回整屏才算坏，占小格子不算坏', () => {
    const popup = pm.newTab('https://a.example/', { popupRect: { x: 10, y: 86, width: 300, height: 200 } });
    const normal = pm.newTab('https://b.example/', { show: false });
    expect(pm._layoutIsBad(popup, pm.tabs.get(popup).getBounds()), '正合请求 → 不该报').toBe(false);
    expect(pm._layoutIsBad(popup, FULL), '浮层被摆成整屏 → 正是这条审计要看见的形态').toBe(true);
    expect(pm._layoutIsBad(normal, FULL), '普通页铺满是对的').toBe(false);
    expect(pm._layoutIsBad(normal, { x: 0, y: 86, width: 640, height: 714 }), '普通页缩一半是错的（历史 bug）').toBe(true);
    // 白屏自检里"该占多大"问的是同一个函数：判据分叉 = 每个弹窗都被记成 layout_mismatch
    expect(pm._expectedBounds(popup)).toEqual({ x: 10, y: 86, width: 300, height: 200 });
    expect(pm._expectedBounds(normal)).toEqual(FULL);
    expect(pm._expectedBounds(null)).toEqual(FULL);   // null = "可用区"本身，不是某个 tab
  });

  it('PM-32b 页面盒子只由 _pageInsets 决定：卡片缝/固定侧栏/横幅都走同一公式，浮层即全 0', () => {
    pm._pageInsets = { left: 280, top: 94, right: 8, bottom: 42 };
    const tid = pm.newTab('https://a.example/');
    const expected = { x: 280, y: 94, width: 1280 - 288, height: 800 - 136 };
    expect(pm._expectedBounds(null)).toEqual(expected);
    expect(pm.tabs.get(tid).getBounds()).toEqual(expected);
    // 全屏浮层（页面满铺）同样只是一组 insets = 0，不再有 _htmlFullscreen 旁路分支
    pm._pageInsets = { left: 0, top: 0, right: 0, bottom: 0 };
    expect(pm._expectedBounds(null)).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
  });

  it('PM-33 setWindowOpenHandler：allow + createWindow 原样交回内核建的那一页', () => {
    const opener = pm.newTab('https://a.example/');
    const wc = pm.tabs.get(opener).webContents;
    const handler = wc.windowOpenHandler;
    expect(typeof handler, 'newTab 没装 setWindowOpenHandler').toBe('function');
    const base = pm.listTabs().length;

    const r = handler({ url: 'https://a.example/login', features: 'width=420,height=520,left=120,top=80' });
    expect(r.action, 'allow：让内核亲自建 browsing context，window.open 才拿到真 WindowProxy').toBe('allow');
    expect(r.outlivesOpener, 'opener 关掉，它开出来的页还在').toBe(true);
    expect(r.overrideBrowserWindowOptions.show, '兜底：万一仍建窗口也不许它自己冒出来').toBe(false);
    expect(r.overrideBrowserWindowOptions.webPreferences.sandbox,
      'sandbox 必须与 opener 一致，否则子页进独立进程、window.open 返回 null').toBe(false);
    expect(r.overrideBrowserWindowOptions.webPreferences.preload,
      'preload 写在 options 上就会落到 guest；少了它 agent 读不了这一页的树').toBeTruthy();
    expect(typeof r.createWindow, '★ 必须给 createWindow：这是"不建窗口"的唯一开关').toBe('function');

    // ★ 唯一不变量：交回去的必须是内核那一页本身。换个对象，内核就抛
    //   "Invalid webContents. Created window should be connected to webContents
    //    passed with options object."（实测），页还停在 about:blank。
    const guest = new (wc.constructor)();
    expect(r.createWindow({ webContents: guest }),
      '★ createWindow 必须原样返回 options.webContents').toBe(guest);
    expect(pm.listTabs().length, 'about:blank 阶段不许建页（会永久丢 preload）').toBe(base);
  });

  it('PM-33b 那一页真有了文档才收成标签页（首个非 blank 导航提交时）', () => {
    const opener = pm.newTab('https://a.example/');
    const unrelated = pm.newTab('https://unrelated.example/', { show: false });
    const wc = pm.tabs.get(opener).webContents;
    const base = pm.listTabs().length;
    const guest = new (wc.constructor)();
    guest.url = 'about:blank';
    const resolvedWebPreferences = {
      preload: pm._preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    };
    wc.windowOpenHandler({ url: 'https://login.example/x', features: '' }).createWindow({
      webContents: guest,
      webPreferences: resolvedWebPreferences,
    });

    // 初始空文档的"导航"不算文档
    guest.emit('did-navigate', {}, 'about:blank');
    expect(pm.listTabs().length, 'about:blank 不算"有文档了"').toBe(base);

    // 目标文档提交 —— 这时候才收
    guest.url = 'https://login.example/x';
    guest.emit('did-navigate', {}, 'https://login.example/x');
    const tabs = pm.listTabs();
    expect(tabs.length, '提交后必须成一页').toBe(base + 1);
    const fresh = tabs.find(tab => tab.id !== opener && tab.id !== unrelated);
    expect(tabs.map(tab => tab.id), 'window.open 子标签必须紧跟 opener').toEqual([opener, fresh?.id, unrelated]);
    const view = pm.tabs.get(fresh.id);
    expect(view.webContents, '★ 收编的是内核建的那个 webContents（不是新建一个）').toBe(guest);
    expect(view.opts.webPreferences, '接管现有 guest 时必须原样保留 Electron 最终合并的全部 WebPreferences')
      .toBe(resolvedWebPreferences);
    expect(view.bounds, '挂进窗口才有合成表面').toBeTruthy();
    expect(fresh.group, '归属跟打开它的那一页走').toBe(pm.groupOfTab(opener));
    const opened = pm._openedTabs.get(opener);
    expect(opened && opened.id, '要记 _openedTabs，点一下的回执才报得出这一页').toBe(fresh.id);
  });

  it('PM-33c 导航失败了也要成一页（否则用户看不到错误页，只看到"点了没反应"）', () => {
    const opener = pm.newTab('https://a.example/');
    const wc = pm.tabs.get(opener).webContents;
    const base = pm.listTabs().length;
    const guest = new (wc.constructor)();
    const webPreferences = {
      preload: pm._preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: false,
      webSecurity: true, allowRunningInsecureContent: false,
    };
    wc.windowOpenHandler({ url: 'https://down.example/', features: '' }).createWindow({
      webContents: guest, webPreferences,
    });
    guest.emit('did-fail-load', {}, -105, 'NAME_NOT_RESOLVED', 'https://down.example/', true);
    expect(pm.listTabs().length, '失败也是一次"有目标了"').toBe(base + 1);
  });

  it('PM-33d 一直停在 about:blank 的弹窗不建页（也不泄漏一个看不见的页面）', () => {
    const opener = pm.newTab('https://a.example/');
    const wc = pm.tabs.get(opener).webContents;
    const base = pm.listTabs().length;
    const guest = new (wc.constructor)();
    const webPreferences = {
      preload: pm._preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: false,
      webSecurity: true, allowRunningInsecureContent: false,
    };
    wc.windowOpenHandler({ url: '', features: '' }).createWindow({ webContents: guest, webPreferences });
    // 只发 about:blank 的导航、以及空文档载入完成
    guest.emit('did-navigate', {}, 'about:blank');
    guest.emit('did-finish-load');
    expect(pm.listTabs().length, '没有文档就没有页').toBe(base);

    // 站点稍后赋值 location → 那一刻才出现，而且只出现一页
    guest.url = 'https://later.example/';
    guest.emit('did-navigate', {}, 'https://later.example/');
    expect(pm.listTabs().length).toBe(base + 1);
    guest.emit('did-navigate', {}, 'https://later.example/next');
    expect(pm.listTabs().length, '同一个 guest 只收一次').toBe(base + 1);
  });

  it('PM-33e 已经死掉的 guest 不建页，并留下一条可查的账', () => {
    const opener = pm.newTab('https://a.example/');
    const wc = pm.tabs.get(opener).webContents;
    const base = pm.listTabs().length;
    const guest = new (wc.constructor)();
    guest.destroyed = true;
    wc.windowOpenHandler({ url: 'https://x.example/', features: '' }).createWindow({ webContents: guest });
    expect(pm.listTabs().length, '死页不许再登记').toBe(base);
    expect(recentErrors(20, 'popup_guest_dead').items.length, '不能静默').toBeGreaterThan(0);
  });

  it('PM-34 派生页先声明"已有文档"：状态照真实情况定，不再 loadURL 猜一次', () => {
    const opener = pm.newTab('https://a.example/');
    const wc = pm.tabs.get(opener).webContents;
    const guest = new (wc.constructor)();
    guest.url = 'https://login.example/z';
    guest.loading = true;
    const webPreferences = {
      preload: pm._preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: false,
      webSecurity: true, allowRunningInsecureContent: false,
    };
    wc.windowOpenHandler({ url: 'https://login.example/z', features: '' }).createWindow({
      webContents: guest, webPreferences,
    });
    guest.emit('did-navigate', {}, 'https://login.example/z');
    const tabs = pm.listTabs();
    const fresh = tabs[tabs.length - 1];
    expect(guest.lastLoadOptions, '不许再 loadURL（那就是导航两遍）').toBeUndefined();
    expect(pm._tabNavState.get(fresh.id), '还在加载就报 loading').toBe('loading');
    guest.loading = false;
    guest.emit('did-finish-load');
    expect(pm._tabNavState.get(fresh.id), '自己收尾后变 ready').toBe('ready');
  });

  it('PM-34b 弹窗只消费当前 transient activation，并覆盖鼠标、键盘和过期', () => {
    const opener = pm.newTab('https://a.example/');
    const wc = pm.tabs.get(opener).webContents;
    const handler = wc.windowOpenHandler;
    const base = pm.listTabs().length;
    const url = 'https://hot.example/search?q=x';

    vi.useFakeTimers();
    try {
      // 没有当前用户激活（页面自己发起）：保留现有行为，不把无手势弹窗误判为重复。
      expect(handler({ url: 'https://auto.example/1', features: '' }).action).toBe('allow');
      expect(handler({ url: 'https://auto.example/2', features: '' }).action).toBe('allow');

      // 同一次鼠标激活只能允许第一条 window-open 请求。
      wc.emit('input-event', {}, { type: 'mouseDown', button: 'left' });
      expect(handler({ url, features: '' }).action).toBe('allow');
      wc.emit('input-event', {}, { type: 'mouseUp', button: 'left' });
      expect(handler({ url, features: '' }).action,
        'mouseUp 和同一点击的默认链接导航不能重新武装').toBe('deny');

      // 真正的第二次点击创建新激活；即使旧激活尚未过期，也可以再打开一次。
      wc.emit('input-event', {}, { type: 'mouseDown', button: 'left' });
      expect(handler({ url, features: '' }).action).toBe('allow');
      expect(handler({ url, features: '' }).action).toBe('deny');

      // Chromium transient activation 的有效期为 5 秒。过期后恢复无手势行为；
      // 上一轮 used 状态不能永久误伤后续弹窗。
      vi.advanceTimersByTime(5001);
      expect(handler({ url: 'https://auto.example/after-expiry', features: '' }).action,
        '短暂激活过期后，后续独立脚本弹窗不应继承旧的 consumed 状态').toBe('allow');
      expect(handler({ url: 'https://auto.example/after-expiry-2', features: '' }).action).toBe('allow');

      // 键盘激活也要遵守同样规则（Enter/Space 激活 target=_blank）。
      wc.emit('before-input-event', {}, {
        type: 'keyDown', key: 'Enter', code: 'Enter',
        isAutoRepeat: false, isComposing: false, control: false, alt: false, meta: false,
      });
      expect(handler({ url, features: '' }).action).toBe('allow');
      // 自动重复的 keyDown 不是新的用户激活，不能让第二个弹窗漏过去。
      wc.emit('before-input-event', {}, {
        type: 'keyDown', key: 'Enter', code: 'Enter',
        isAutoRepeat: true, isComposing: false, control: false, alt: false, meta: false,
      });
      expect(handler({ url, features: '' }).action).toBe('deny');

      // 修饰键 / 系统快捷键不伪造新的页面激活。
      vi.advanceTimersByTime(5001);
      wc.emit('before-input-event', {}, {
        type: 'keyDown', key: 'k', code: 'KeyK',
        isAutoRepeat: false, isComposing: false, control: true, alt: false, meta: false,
      });
      expect(handler({ url: 'https://auto.example/shortcut', features: '' }).action).toBe('allow');
      expect(handler({ url: 'https://auto.example/shortcut-2', features: '' }).action).toBe('allow');
    } finally {
      vi.useRealTimers();
    }

    expect(pm.listTabs().length, 'handler 不再自己建页').toBe(base);
  });

  it('PM-35 listTabs 把浮层的矩形报出去（agent 按整屏点这一页会打空）', () => {
    const normal = pm.newTab('https://a.example/');
    const popup = pm.newTab('https://b.example/', { show: false, popupRect: { x: 10, y: 86, width: 300, height: 200 } });
    const byId = new Map(pm.listTabs().map((t) => [t.id, t]));
    expect(byId.get(normal).popup, '普通 tab 不该带 popup 字段（省 token，也不制造噪音）').toBeUndefined();
    expect(byId.get(popup).popup).toEqual({ x: 10, y: 86, width: 300, height: 200 });
  });

  it('PM-36 关弹窗后矩形跟着消失：下一个 tab 不许继承浮层尺寸', () => {
    const tid = pm.newTab('https://a.example/', { popupRect: { x: 10, y: 86, width: 300, height: 200 } });
    pm.closeTab(tid);
    expect(pm._popupRects.has(tid)).toBe(false);
    const next = pm.newTab('https://b.example/');
    expect(pm.tabs.get(next).getBounds(), '新 tab 必须铺满，而不是继续当浮层').toEqual(FULL);
  });
});

// ---------------------------------------------------------------------------
// OOPIF 点击必须进入 Chromium 的真实输入管线
// ---------------------------------------------------------------------------
describe('跨进程 iframe 的可信点击', () => {
  it('PM-OOPIF-1 父 iframe 优先按 frame name 精确匹配，而不是拿 name 当 URL 前缀', async () => {
    const tid = pm.newTab('https://outer.example/');
    const parent = {
      executeJavaScript: vi.fn(async (expression) => {
        expect(expression).toContain('f.name===frameName');
        expect(expression).toContain('"frame_content"');
        expect(expression).toContain('"https://child.example/current/path"');
        return { x: 240, y: 80, scaleX: 1, scaleY: 1, score: 2 };
      }),
    };
    const frame = {
      name: 'frame_content',
      url: 'https://child.example/current/path',
      parent,
      executeJavaScript: vi.fn(async () => ({
        name: 'frame_content',
        url: 'https://child.example/current/path',
      })),
    };

    await expect(pm._hostIframe(frame)).resolves.toMatchObject({
      x: 240, y: 80, scaleX: 1, scaleY: 1,
    });
    expect(parent.executeJavaScript).toHaveBeenCalledTimes(1);
  });

  it('PM-OOPIF-1b 嵌套 OOPIF 坐标逐层换算到主 frame', async () => {
    const tid = pm.newTab('https://outer.example/');
    const view = pm.tabs.get(tid);
    const root = {};
    view.webContents.mainFrame = root;
    const middle = { parent: root };
    const child = { parent: middle };
    pm._hostIframe = vi.fn(async (frame) => frame === child
      ? { x: 10, y: 20, scaleX: 2, scaleY: 1 }
      : { x: 100, y: 50, scaleX: 1.5, scaleY: 2 });

    await expect(pm._framePointToRoot(view, child, { x: 5, y: 10 }))
      .resolves.toEqual({ x: 130, y: 110 });
    expect(pm._hostIframe).toHaveBeenNthCalledWith(1, child);
    expect(pm._hostIframe).toHaveBeenNthCalledWith(2, middle);
  });

  it('PM-OOPIF-1c owner 按 window.frames 身份匹配：srcdoc / 重定向 / 同 src 多 iframe 都没有歧义', async () => {
    // srcdoc 的 iframe 元素 src 是空串、文档 URL 还是 about:srcdoc —— 按 URL 猜
    // 必然找不到 owner（实测 2026-12-06：点击直接判 "Trusted click unavailable"）。
    // 身份判据：父文档 window.frames[这一帧在 parent.frames 里的序号] 就是它。
    const parent = {
      frames: [{}, {}],
      executeJavaScript: vi.fn(async (expression) => {
        expect(expression).toContain('f.contentWindow===identity');
        expect(expression.endsWith(',1)'), '这一帧在父文档里的序号要传进页面上下文').toBe(true);
        return { x: 5, y: 6, scaleX: 1, scaleY: 1, score: 3 };
      }),
    };
    const frame = {
      name: '',
      url: 'about:srcdoc',
      parent,
      executeJavaScript: vi.fn(async () => ({ name: '', url: 'about:srcdoc' })),
    };
    parent.frames[1] = frame;

    await expect(pm._hostIframe(frame)).resolves.toMatchObject({ x: 5, y: 6, score: 3 });
    expect(parent.executeJavaScript).toHaveBeenCalledTimes(1);
  });

  it('PM-OOPIF-2 跨源 frame 点击派发到宿主视图的 CDP 坐标输入，并保留 frame 比例', async () => {
    const tid = pm.newTab('https://outer.example/');
    const view = pm.tabs.get(tid);
    const sent = [];
    view.webContents.debugger.sendCommand = vi.fn(async (method, params) => {
      sent.push({ method, params });
      return {};
    });
    const frame = {
      executeJavaScript: vi.fn(async (expression) => {
        if (expression.includes('getBoundingClientRect')) return { x: 30, y: 40 };
        if (expression.includes('elementFromPoint')) return { status: 'reachable', point: { x: 30, y: 40 } };
        return null;
      }),
    };
    pm._owningFrameFor = vi.fn(async () => frame);
    pm._framePointToRoot = vi.fn(async () => ({ x: 160, y: 110 }));
    pm._focusWindow = vi.fn();

    await expect(pm._cdpPointerTarget(view, 'click', 'axf-1-13', tid)).resolves.toEqual({
      status: 'dispatched',
      clicked_via: 'cdp-click',
    });
    expect(sent.map((x) => x.method)).toEqual([
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
    ]);
    expect(sent.map((x) => x.params.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    for (const event of sent) {
      expect(event.params.x).toBe(160); // 100 + 30 * 2
      expect(event.params.y).toBe(110); // 50 + 40 * 1.5
    }
    expect(pm._framePointToRoot).toHaveBeenCalledWith(view, frame, { x: 30, y: 40 });
  });

  it('PM-OOPIF-3 真实输入链路不可用时拒绝点击，不回退到合成 el.click()', async () => {
    const tid = pm.newTab('https://outer.example/');
    const view = pm.tabs.get(tid);
    view.webContents.debugger.sendCommand = vi.fn(async () => ({}));
    const frame = { executeJavaScript: vi.fn(async () => true) };
    pm._ensureAxHandles = vi.fn(async () => {});
    pm._cdpPointerTarget = vi.fn(async () => null);
    pm._owningFrameFor = vi.fn(async () => frame);
    pm._executeViaPreload = vi.fn(async () => ({ success: true }));
    pm._actInOwningFrame = vi.fn(async () => ({ success: true, clicked_via: 'frame-native' }));

    const result = await pm._executeActionInner('click', 'axf-1-13', {}, tid);
    expect(result).toMatchObject({ success: false, clicked_via: 'none' });
    expect(result).toMatchObject({ click_outcome: 'unavailable_before_dispatch' });
    expect(result.error).toMatch(/cdp-unavailable/);
    expect(pm._executeViaPreload).not.toHaveBeenCalled();
    expect(pm._actInOwningFrame).not.toHaveBeenCalled();
    expect(frame.executeJavaScript).not.toHaveBeenCalled();
    expect(view.webContents.debugger.sendCommand).not.toHaveBeenCalled();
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

  it('PM-45 人点音频标记：手动静音压过"人眼前永远有声"，再点恢复', () => {
    const a = pm.newTab('https://a.example/');
    expect(pm.listTabs().find((t) => t.id === a).muted).toBeUndefined();
    expect(pm.toggleTabMute(a)).toEqual({ ok: true, muted: true });
    expect(pm.tabs.get(a).webContents.isMuted()).toBe(true);
    let row = pm.listTabs().find((t) => t.id === a);
    expect(row.muted).toBe(true);
    expect(row.user_muted).toBe(true);
    pm.setActive(a);   // 重新激活 / 全表重算不能把手动静音冲掉
    expect(pm.tabs.get(a).webContents.isMuted()).toBe(true);
    expect(pm.toggleTabMute(a)).toEqual({ ok: true, muted: false });
    expect(pm.tabs.get(a).webContents.isMuted()).toBe(false);
    row = pm.listTabs().find((t) => t.id === a);
    expect(row.muted).toBeUndefined();
    expect(row.user_muted).toBeUndefined();
    expect(pm.toggleTabMute(999)).toMatchObject({ ok: false });
  });

  it('PM-46 后台被自动静音的 agent 页，人点一下也能取消静音（手选压过自动判据）', () => {
    pm.newTab('https://human.example/');
    const bg = pm.newTab('https://a.example/', { show: false, group: agentGroup('s1') });
    expect(pm.tabs.get(bg).webContents.isMuted()).toBe(true);
    expect(pm.toggleTabMute(bg)).toEqual({ ok: true, muted: false });
    expect(pm.tabs.get(bg).webContents.isMuted()).toBe(false);
    pm.setActive(1);
    pm.setActive(bg);
    pm.setActive(1);
    expect(pm.tabs.get(bg).webContents.isMuted(), '切页重算不能把人选的取消静音按回去').toBe(false);
    expect(pm.toggleTabMute(bg)).toEqual({ ok: true, muted: true });
    expect(pm.tabs.get(bg).webContents.isMuted()).toBe(true);
  });

  it('PM-47 listTabs 报 loading / audible 供标签栏画加载圈与音频标记', () => {
    const tid = pm.newTab('https://media.example/');
    const wc = pm.tabs.get(tid).webContents;
    pm._tabNavState.set(tid, 'ready');
    wc.loading = false;
    expect(pm.listTabs().find((t) => t.id === tid).loading).toBeUndefined();
    wc.loading = true;
    expect(pm.listTabs().find((t) => t.id === tid).loading).toBe(true);
    wc.loading = false;
    expect(pm.listTabs().find((t) => t.id === tid).audible).toBeUndefined();
    wc.isCurrentlyAudible = () => true;
    expect(pm.listTabs().find((t) => t.id === tid).audible).toBe(true);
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
    const helloStart = src.indexOf('const hello = {');
    const helloEnd = src.indexOf('};', helloStart);
    const hello = src.slice(helloStart, helloEnd);
    expect(hello, "hello 里没有 key，服务端会退回连接 id：一次 CLI 调用 = 一个 Terminal 组")
      .toMatch(/key:\s*'cli'/);
    expect(hello, 'CLI 共用一组，批量脚本不能被 8 页上限拦住').toMatch(/capped:\s*false/);
    expect(hello, 'CLI 必须在业务 RPC 之前申报运行时身份').toMatch(/runtime_expectation:\s*runtimeExpectation/);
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
describe('键入字符映射（ASCII 标点和 Unicode）', () => {
  it('PM-INPUT-CHAR-1 每个 ASCII 标点使用真实 US 键盘物理键与修饰键', async () => {
    const expected = {
      '#': ['Digit3', 51, 8], '$': ['Digit4', 52, 8], '%': ['Digit5', 53, 8],
      '&': ['Digit7', 55, 8], "'": ['Quote', 222, 0], '(': ['Digit9', 57, 8],
      '.': ['Period', 190, 0],
    };
    const events = [];
    await pm._typeChars(async (method, params) => events.push({ method, params }), Object.keys(expected).join(''));
    Object.entries(expected).forEach(([ch, [code, vk, modifiers]], i) => {
      const event = events[i * 3];
      expect(event.method).toBe('Input.dispatchKeyEvent');
      expect(event.params.type).toBe('rawKeyDown');
      expect([event.params.code, event.params.windowsVirtualKeyCode, event.params.modifiers]).toEqual([code, vk, modifiers]);
    });
  });

  it('PM-INPUT-CHAR-1b 全部 95 个可打印 ASCII 字符都有物理键映射', async () => {
    const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');
    const events = [];
    await pm._typeChars(async (method, params) => events.push({ method, params }), printable);
    expect(events).toHaveLength(95 * 3);
    expect(events.every((e) => e.method === 'Input.dispatchKeyEvent' && e.params.code)).toBe(true);
  });

  it('PM-INPUT-CHAR-2 无法由当前物理键盘表示的 Unicode 走 insertText，不伪造键码', async () => {
    const events = [];
    await pm._typeChars(async (method, params) => events.push({ method, params }), '中');
    expect(events).toEqual([{ method: 'Input.insertText', params: { text: '中' } }]);
  });
});

describe('输入链路的两个真实站点闸门（2026-11-29）', () => {
  // S3b 起输入方法位于同原型的 pm_*.js 协作者里：闸门按整个 PageManager 实现读取。
  const src = ['page_manager.js', ...fs.readdirSync(path.join(__dirname, '..', 'src', 'main')).filter((f) => /^pm_.*\.js$/.test(f))]
    .map((f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'main', f), 'utf8'))
    .join('\n');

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

// 人手动新建的标签组（侧栏「新建标签组」）：建组即开一页，可整组关闭、可组内续开。
describe('人新建的标签组（user）', () => {
  it('PM-USER-1: 建组返回新标签页，kind=user、有名字和颜色，组内还能继续开页', () => {
    const first = pm.createUserGroup('https://example.com');
    const gid = pm.groupOfTab(first);
    expect(gid).toMatch(/^user:/);
    const meta = pm.groupMeta(gid);
    expect(meta.kind).toBe('user');
    expect(meta.label).toMatch(/标签组/);
    expect(meta.color).toBeTruthy();
    expect(meta.capped).toBe(false);
    const second = pm.newTabInGroup(gid, 'https://example.com/2');
    expect(pm.groupOfTab(second)).toBe(gid);
    expect(pm.tabsInGroup(gid).length).toBe(2);
  });

  it('PM-USER-2: 关闭组里唯一的页后组消失；之后新建的组不复用旧编号', () => {
    const a = pm.createUserGroup('https://example.com');
    const gid = pm.groupOfTab(a);
    pm.closeTab(a);
    expect(pm._groups.has(gid), '组里没页了就自动清理').toBe(false);
    const b = pm.createUserGroup('https://example.com');
    expect(pm.groupOfTab(b)).not.toBe(gid);
  });
});

// 2026-12-05：组 pill 左侧那个 ×（用户要求"像 macOS 关窗口那样整组关掉"）。
// 关键不是"能关"，而是**一次关干净**：边遍历 Map 边 closeTab 会跳过元素，
// 一组 8 页只会关掉一半 —— 那比没有这个按钮更糟（人以为关完了，其实还剩几页）。
describe('标签组手动改名', () => {
  it('PM-GR-1: 自定义名称会更新 listTabs，后续 ensureGroup 不会覆盖', () => {
    const g = pm.ensureGroup('rename-session-1', 'Claude', { scope: 'rename-workspace' });
    const tid = pm.newTab('https://agent.example/', { group: g.id, show: false });
    expect(pm.renameGroup(g.id, '研发工作区')).toEqual({ ok: true, label: '研发工作区' });
    expect(pm.listTabs().find((t) => t.id === tid).group_label).toBe('研发工作区');

    // 相同连接再次上报原始客户端名，不得冲掉用户修改。
    expect(pm.ensureGroup('rename-session-1', 'Claude', { scope: 'rename-workspace' }).label).toBe('研发工作区');
    pm.closeTab(tid);

    // 同一 agent 身份用新连接回来，也要复用用户记下的名称。
    const reopened = pm.ensureGroup('rename-session-2', 'Claude', { scope: 'rename-workspace' });
    expect(reopened.label).toBe('研发工作区');
    expect(reopened.customLabel).toBe(true);
  });

  it('PM-GR-2: 无痕组允许自定义名称，并立即反映到标签数据', () => {
    pm.setSessionPool({ ensure: () => {}, partitionOf: (n) => 'incognito@' + n,
      profileOf: () => null, remove: () => Promise.resolve({}) });
    const tid = pm.newPrivateTab('https://private.example/');
    const gid = pm.groupOfTab(tid);
    expect(pm.groupMeta(gid).label).toBe('无痕 1');
    expect(pm.renameGroup(gid, '临时资料')).toEqual({ ok: true, label: '临时资料' });
    expect(pm.listTabs().find((t) => t.id === tid).group_label).toBe('临时资料');
  });

  it('PM-GR-3: 空名称、重复名称和不存在的组都拒绝，原名称不变', () => {
    const a = pm.ensureGroup('rename-a', 'Agent A', { scope: 'rename-a' });
    const b = pm.ensureGroup('rename-b', 'Agent B', { scope: 'rename-b' });
    expect(pm.renameGroup(a.id, '   ').error).toBe('empty_label');
    expect(pm.renameGroup(a.id, 'agent b').error).toBe('label_in_use');
    expect(pm.renameGroup('agent:missing', '新名字').error).toBe('group_not_found');
    expect(pm.groupMeta(a.id).label).toBe('Agent A');
    expect(pm.groupMeta(b.id).label).toBe('Agent B');
  });
});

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

  it('PM-PRIV-7: 组内新增插在当前选中页后面；当前页不在该组才追加到组尾', () => {
    const ensured = [];
    pm.setSessionPool(poolOf(ensured));
    const a = pm.newPrivateTab('https://example.com/a');
    const gid = pm.groupOfTab(a);
    const b = pm.newTabInGroup(gid, 'https://example.com/b'); // active=a → 排在 a 后
    const human = pm.newTab('https://human.example/');
    pm.setActive(a);
    const d = pm.newTabInGroup(gid, 'https://example.com/d'); // active=a → 排在 a 后（b 前）
    const groupIds = () => [...pm.tabs.keys()].filter((id) => pm.groupOfTab(id) === gid);
    expect(groupIds()).toEqual([a, d, b]);
    pm.setActive(human);
    const e = pm.newTabInGroup(gid, 'https://example.com/e'); // active 不在组里 → 组尾
    expect(groupIds()).toEqual([a, d, b, e]);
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

// ============================================================================
// ER-003 — observation characterization: DOM/AX interactive subset asymmetry,
// AX mode:diff cache sequence, _readOopifFrames frameSeq consumption.
//
// 策略：只 stub Electron/CDP 边界（debugger.sendCommand、frame.executeJavaScript、
// _readOopifFrames / _readContext 的 CDP 依赖），让 PageManager 内部编排真跑。
// ============================================================================

// 构造一棵**全 layout-only** 的树 —— 让 filterInteractive 返回 null
function layoutOnlyTree() {
  return {
    id: 'root', role: 'generic', label: '', states: ['visible'], actions: [],
    backendDOMNodeId: 10000,
    bounds: { x: 0, y: 0, width: 100, height: 100 },
    children: [
      {
        id: 'wrap-1', role: 'generic', label: '', states: [], actions: [],
        backendDOMNodeId: 10001, bounds: { x: 0, y: 0, width: 100, height: 80 },
        children: [
          {
            id: 'wrap-2', role: 'generic', label: '', states: [], actions: [],
            backendDOMNodeId: 10002, bounds: { x: 0, y: 0, width: 60, height: 40 }, children: [],
          },
        ],
      },
    ],
  };
}

// 构造一棵**含 interactive 节点**的树 —— 让 filterInteractive 返回非 null
function interactiveTree() {
  return {
    id: 'root', role: 'generic', label: '', states: ['visible'], actions: [],
    backendDOMNodeId: 20000,
    bounds: { x: 0, y: 0, width: 100, height: 100 },
    children: [
      { id: 'btn', role: 'button', label: '编辑', states: ['focusable'], actions: ['click', 'focus'], backendDOMNodeId: 20001, bounds: {} },
    ],
  };
}

// 给 FakeWebContents.debugger 装一个可预测的 sendCommand stub
function installAxDebuggerStub(view, axNodes) {
  const dbg = view.webContents.debugger;
  dbg.sendCommand = async (cmd, _params) => {
    if (cmd === 'Accessibility.enable') return {};
    if (cmd === 'Accessibility.getFullAXTree') return { nodes: axNodes };
    if (cmd === 'DOM.getDocument') return { root: { nodeId: 1, backendNodeId: 1, nodeType: 9 } };
    return {};
  };
}

// 把 normalizer 产出的树"反序列化"回 CDP wire shape —— 用于构造 axNodes
// normalizeAxTree 已经在 test_ax_extractor.js 里，这里复用它的 node 构造器
const AX_BOOL = (v) => ({ type: 'boolean', value: v });
const AX_STR = (v) => ({ type: 'string', value: v });

// ER-007：_readOopifFrames 的私有返回契约冻结为
// { frames, ledger, enumeration_status, frames_enumerated }。
// 下面的 spy mock 的是 **_readOopifFrames 本身**（私有编排层），不是页侧采集
// DTO —— 页侧契约（ok/empty/collector_error）由 tests/test_frame_read.js 单独覆盖。
const OOPIF_EMPTY_RESULT = () => ({ frames: [], ledger: [], enumeration_status: 'no_frames', frames_enumerated: 0 });

describe('ER-003 — DOM/AX interactive subset 与 AX diff 契约', () => {

  // -------------------------------------------------------------------------
  // DOM 路径：filterInteractive 返回 null 时回退原 tree
  // -------------------------------------------------------------------------
  it('ER-003-DOM-NULL: DOM getTree + subset=interactive 收到 layout-only 树 → 回退原 tree（|| res.tree）', async () => {
    const tid = pm.newTab('https://dom.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid, { subset: 'interactive' });
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    expect(entry, 'DOM getTree 必须先发出 ai:extract').toBeTruthy();

    // preload 回执里的 tree 是全 layout-only —— filterInteractive 会返回 null
    const layoutTree = layoutOnlyTree();
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, { id: entry[1].id, tree: layoutTree, context: {} });
    const res = await p;

    expect(res.tree, 'DOM 路径 null 回退').toBe(layoutTree);
    expect(res.tree.id).toBe('root'); // 不是 null，是原 tree
    // 证明 filterInteractive 真的返回了 null —— 因为它如果返回非 null 的 pruned 树，
    // pruned 树会去掉所有子节点；layoutTree 的 children[0]（wrap-1）在原 tree 里必须存在
    expect(res.tree.children).toBeTruthy();
    expect(res.tree.children.length).toBeGreaterThan(0);
  });

  it('ER-003-DOM-KEEPS: DOM getTree + subset=interactive 收到含交互节点的树 → filterInteractive 正常剪枝（不是原引用）', async () => {
    const tid = pm.newTab('https://dom2.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid, { subset: 'interactive' });
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    expect(entry, 'DOM-KEEPS 必须发出 ai:extract 请求').toBeTruthy();

    const originalTree = interactiveTree();
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, { id: entry[1].id, tree: originalTree, context: {} });
    const res = await p;

    expect(res.tree, 'filterInteractive 没返回 null').not.toBeNull();
    expect(res.tree, 'filterInteractive 返回新树，不是原引用').not.toBe(originalTree);
    // 原 interactiveTree 里有个 button，pruned 树里也必须保留
    const btn = res.tree.children.find((c) => c.role === 'button');
    expect(btn, 'button 保留在 pruned 树里').toBeTruthy();
  });

  // -------------------------------------------------------------------------
  // AX 路径：filterInteractive 返回 null 时直接保留 null，**不**回退
  // -------------------------------------------------------------------------
  it('ER-003-AX-NULL: AX getTreeViaAx + subset=interactive → tree 为 null（不回退）', async () => {
    const tid = pm.newTab('https://ax.example/');
    const view = pm.tabs.get(tid);

    // stub：Accessibility.getFullAXTree 返回一棵全 layout-only 的 AX 树
    const rawAx = [
      { nodeId: 0, role: { value: 'RootWebArea' }, name: { value: '' }, properties: [], backendDOMNodeId: null, bounds: { x: 0, y: 0, width: 100, height: 100 }, childIds: [1] },
      { nodeId: 1, role: { value: 'generic' }, name: { value: '' }, properties: [], backendDOMNodeId: 10000, bounds: { x: 0, y: 0, width: 100, height: 100 }, childIds: [2] },
      { nodeId: 2, role: { value: 'generic' }, name: { value: '' }, properties: [], backendDOMNodeId: 10001, bounds: { x: 0, y: 0, width: 60, height: 40 }, childIds: [] },
    ];
    installAxDebuggerStub(view, rawAx);
    // 阻止 _readContext / _readOopifFrames / attachHrefs 干扰
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(OOPIF_EMPTY_RESULT());
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: {}, status: 'complete', reason_code: null });
    vi.spyOn(pm, '_annotateCoverage').mockImplementation(() => {});

    const res = await pm.getTreeViaAx(tid, { subset: 'interactive' });
    expect(res.tree, 'AX 路径不回退 —— main.tree 直接保留 filterInteractive 的 null').toBeNull();
    expect(res.context).toBeTruthy();
  });

  it('ER-003-AX-HAS: AX getTreeViaAx + subset=interactive 有交互节点 → 正常剪枝', async () => {
    const tid = pm.newTab('https://ax2.example/');
    const view = pm.tabs.get(tid);

    // 必须有一个 RootWebArea 根节点，normalizeAxTree 才能正确挂 children
    const rawAx = [
      { nodeId: 0, role: { value: 'RootWebArea' }, name: { value: 'page' }, properties: [], backendDOMNodeId: null, bounds: { x: 0, y: 0, width: 100, height: 100 }, childIds: [1] },
      { nodeId: 1, role: { value: 'button' }, name: { value: '确定' }, properties: [{ name: 'focusable', value: AX_BOOL(true) }], backendDOMNodeId: 20001, bounds: { x: 0, y: 0, width: 40, height: 20 } },
    ];
    installAxDebuggerStub(view, rawAx);
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(OOPIF_EMPTY_RESULT());
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: {}, status: 'complete', reason_code: null });
    vi.spyOn(pm, '_annotateCoverage').mockImplementation(() => {});

    const res = await pm.getTreeViaAx(tid, { subset: 'interactive' });
    expect(res.tree).not.toBeNull();
    // button 保留在 pruned 树里
    const btn = res.tree.children.find((c) => c.role === 'button');
    expect(btn).toBeTruthy();
  });

  // -------------------------------------------------------------------------
  // AX mode:diff —— cache 顺序和 envelope 冻结
  // -------------------------------------------------------------------------
  it('ER-003-DIFF-FIRST: AX mode:diff 首轮无 cache → 写 cache + 返回完整 {tree, context}', async () => {
    const tid = pm.newTab('https://diff1.example/');
    const view = pm.tabs.get(tid);

    const rawAx = [
      { nodeId: 0, role: { value: 'RootWebArea' }, name: { value: '' }, properties: [], backendDOMNodeId: null, bounds: { x: 0, y: 0, width: 100, height: 100 }, childIds: [1] },
      { nodeId: 1, role: { value: 'button' }, name: { value: '提交' }, properties: [{ name: 'focusable', value: AX_BOOL(true) }], backendDOMNodeId: 30001, bounds: { x: 0, y: 0, width: 40, height: 20 } },
    ];
    installAxDebuggerStub(view, rawAx);
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(OOPIF_EMPTY_RESULT());
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: {}, status: 'complete', reason_code: null });
    vi.spyOn(pm, '_annotateCoverage').mockImplementation(() => {});

    // 先确保 cache 里没有这个 tid
    pm._axDiffCache.delete(tid);
    expect(pm._axDiffCache.has(tid)).toBe(false);

    const res = await pm.getTreeViaAx(tid, { mode: 'diff' });

    // 首轮：返回完整 {tree, context}，不是 {tree:null, ...}
    expect(res.tree).not.toBeNull();
    expect(res.context).not.toBeNull();
    // 但 cache 必须已被写入 —— 这是第二轮的前置条件
    expect(pm._axDiffCache.has(tid)).toBe(true);
    expect(pm._axDiffCache.get(tid).size, '首轮 snapshot 至少包含那个 button').toBeGreaterThan(0);
  });

  it('ER-003-DIFF-SUBSEQ: AX mode:diff 次轮有 cache → 返回 {tree:null, context:null, diff}，await 之后 cache 已为新快照', async () => {
    const tid = pm.newTab('https://diff2.example/');
    const view = pm.tabs.get(tid);

    // 构造两个 AX snapshot：首轮只有 button-A，次轮换成 button-B（A 消失、B 出现）
    const rawA = [
      { nodeId: 0, role: { value: 'RootWebArea' }, name: { value: '' }, properties: [], backendDOMNodeId: null, bounds: {}, childIds: [1] },
      { nodeId: 1, role: { value: 'button' }, name: { value: 'A' }, properties: [{ name: 'focusable', value: AX_BOOL(true) }], backendDOMNodeId: 40001, bounds: {} },
    ];
    const rawB = [
      { nodeId: 0, role: { value: 'RootWebArea' }, name: { value: '' }, properties: [], backendDOMNodeId: null, bounds: {}, childIds: [2] },
      { nodeId: 2, role: { value: 'button' }, name: { value: 'B' }, properties: [{ name: 'focusable', value: AX_BOOL(true) }], backendDOMNodeId: 40002, bounds: {} },
    ];

    // stub debugger：第一次调用返回 rawA，第二次返回 rawB
    const callLog = [];
    view.webContents.debugger.sendCommand = async (cmd, _params) => {
      if (cmd === 'Accessibility.getFullAXTree') {
        callLog.push('AX');
        if (callLog.filter((x) => x === 'AX').length === 1) return { nodes: rawA };
        return { nodes: rawB };
      }
      if (cmd === 'Accessibility.enable') return {};
      if (cmd === 'DOM.getDocument') return { root: { nodeId: 1, backendNodeId: 1, nodeType: 9 } };
      return {};
    };

    vi.spyOn(pm, '_readOopifFrames').mockResolvedValue(OOPIF_EMPTY_RESULT());
    vi.spyOn(pm, '_readContext').mockResolvedValue({ context: {}, status: 'complete', reason_code: null });
    vi.spyOn(pm, '_annotateCoverage').mockImplementation(() => {});

    // 首轮
    pm._axDiffCache.delete(tid);
    const first = await pm.getTreeViaAx(tid, { mode: 'diff' });
    expect(first.tree, '首轮返回完整树').not.toBeNull();
    expect(pm._axDiffCache.get(tid).has(40001), '首轮 cache 里是 A').toBe(true);

    // 次轮
    const second = await pm.getTreeViaAx(tid, { mode: 'diff' });

    // 冻结 envelope
    expect(second.tree, '次轮 envelope.tree = null').toBeNull();
    expect(second.context, '次轮 envelope.context = null').toBeNull();
    expect(second.diff).toBeTruthy();
    // ER-007：公共 diff 回执就是 {tree, context, diff} 三个键 —— frame_hints 只在
    // 内部构建，不随 diff 回执交付（不扩 RPC envelope）
    expect(Object.keys(second).sort(), 'diff 回执不带 frame_hints').toEqual(['context', 'diff', 'tree']);
    // 生产 page_manager.js:2822-2825 在 return 之前先写入 _axDiffCache.set(tid, lite)，
    // 所以 await 之后 cache 里必然是次轮快照。下面两条直接验证 cache 状态。
    expect(pm._axDiffCache.get(tid).has(40002), '次轮 cache 已更新为 B').toBe(true);
    expect(pm._axDiffCache.get(tid).has(40001), '次轮 cache 不再含 A').toBe(false);
    // diff 内容精确断言：hidden 是消失的 A (backendDOMNodeId 40001 / label A)，
    // revealed 是新增的 B (backendDOMNodeId 40002 / label B)
    expect(second.diff.hidden.map((n) => n.id)).toContain('ax-40001');
    expect(second.diff.hidden.map((n) => n.label)).toContain('A');
    expect(second.diff.revealed.map((n) => n.id)).toContain('ax-40002');
    expect(second.diff.revealed.map((n) => n.label)).toContain('B');
  });

  // -------------------------------------------------------------------------
  // _readOopifFrames —— throw / null DTO / tagged empty 消耗 frameSeq，
  // 后续 frame 不补号（ER-007 迁移：裸 null 不再按"空帧"跳过）
  // -------------------------------------------------------------------------
  it('ER-003-FRAMESEQ: _readOopifFrames 读不到的帧也占 frameSeq，后续 frame gate 不补号', async () => {
    const tid = pm.newTab('https://oopif.example/');
    const view = pm.tabs.get(tid);

    // 5 帧：root（跳过）、frame-1 throw、frame-2 返回裸 null、frame-3 成功读、
    // frame-4 tagged empty。序号在任何尝试之前预留，失败/无效/空帧不回填。
    const mainFrame = new electronMock.BrowserView().webContents;
    mainFrame.name = '';
    mainFrame.executeJavaScript = () => { throw new Error('boom'); };
    mainFrame.url = 'about:blank';

    const frame1 = new electronMock.BrowserView().webContents;
    frame1.name = 'frame-1-throw';
    frame1.executeJavaScript = () => { throw new Error('subframe-1 not reachable'); };
    frame1.url = 'https://oopif.example/f1';

    const frame2 = new electronMock.BrowserView().webContents;
    frame2.name = 'frame-2-null';
    frame2.executeJavaScript = () => Promise.resolve(null); // 裸 null -> invalid_result/null_result
    frame2.url = 'https://oopif.example/f2';

    const frame3 = new electronMock.BrowserView().webContents;
    frame3.name = 'frame-3-ok';
    frame3.executeJavaScript = (src) => {
      // content 调用返回合法 tagged DTO；context 调用返回空 JSON
      if (String(src).indexOf('axf-3-') >= 0) {
        return Promise.resolve({
          outcome: 'ok',
          nodes: [
            { id: 'axf-3-0', role: 'button', label: '发布', states: ['focusable'], editor_type: null, bounds: {} },
          ],
          url: 'https://oopif.example/f3',
          stats: { text_chars: 100 },
        });
      }
      return Promise.resolve(JSON.stringify({ required_hints: [], validation_errors: [] }));
    };
    frame3.url = 'https://oopif.example/f3';

    const frame4 = new electronMock.BrowserView().webContents;
    frame4.name = 'frame-4-empty';
    frame4.executeJavaScript = () => Promise.resolve({ outcome: 'empty', nodes: [], stats: { text_chars: 0 } });
    frame4.url = 'https://oopif.example/f4';

    mainFrame.framesInSubtree = [mainFrame, frame1, frame2, frame3, frame4];
    view.webContents.mainFrame = mainFrame;

    const result = await pm._readOopifFrames(view, tid);

    // 私有返回契约：{ frames, ledger, enumeration_status, frames_enumerated }
    expect(result.enumeration_status).toBe('enumerated');
    expect(result.frames_enumerated).toBe(4);

    // ledger：每个被枚举的帧恰好一条终态（ER-007 迁移后的精确映射）
    expect(result.ledger.map((e) => e.ref)).toEqual(['frame-1', 'frame-2', 'frame-3', 'frame-4']);
    expect(result.ledger[0]).toMatchObject({ ref: 'frame-1', status: 'failed', reason_code: 'execution_failed' });
    expect(result.ledger[1]).toMatchObject({ ref: 'frame-2', status: 'invalid_result', reason_code: 'null_result' });
    expect(result.ledger[2]).toMatchObject({ ref: 'frame-3', status: 'read', representation: 'nodes', gate_emitted: true });
    expect(result.ledger[3]).toMatchObject({ ref: 'frame-4', status: 'empty' });

    // frames：只有 frame-3 出合并记录 —— key 仍是 frame-3（不是补号成 frame-1/2）
    expect(result.frames.length, '只 frame3 成功返回').toBe(1);
    expect(result.frames[0].key, '成功帧必须是 frame-3（不是补号成 frame-1 / frame-2）').toBe('frame-3');
    expect(result.frames[0].label).toBe('frame-3-ok');
    expect(result.frames[0].tree.children.length, '成功帧里有 button 节点').toBeGreaterThan(0);
    expect(result.frames[0].tree.children[0].id, 'axf-{frameSeq}-{idx} ref 稳定、不重编').toBe('axf-3-0');
  });

  // -------------------------------------------------------------------------
  // 其他 caller 契约 —— 冻结，不做 parity 修复
  // -------------------------------------------------------------------------
  it('ER-003-FOCUSED-ONLY: AX 路径传 { focusedOnly:true } 也忽略 —— 树完整返回（已知行为，不改）', async () => {
    // transport mapping：ws_server 把 params.focusedOnly 塞进 opts.focusedOnly (camelCase，与
    // getTree 的独立 focusedOnly 参数对齐；MCP schema 用 snake_case focused_only，
    // ws_server.js:447 两种拼写都认)。但 PageManager._finishAxTree 完全不读 opts.focusedOnly ——
    // 整个 AX 路径没有 treeFocus.focusOnly 调用；只有 DOM getTree 在 1953 行调。
    // 这条测试冻结：AX 读树时 focused_only 被静默忽略。
    const tid = pm.newTab('https://focus.example/');
    const view = pm.tabs.get(tid);

    const rawAx = [
      { nodeId: 0, role: { value: 'RootWebArea' }, name: { value: '' }, properties: [], backendDOMNodeId: null, bounds: { x: 0, y: 0, width: 100, height: 100 }, childIds: [1, 2] },
      { nodeId: 1, role: { value: 'button' }, name: { value: 'A' }, properties: [{ name: 'focusable', value: AX_BOOL(true) }], backendDOMNodeId: 50001, bounds: {} },
      { nodeId: 2, role: { value: 'button' }, name: { value: 'B' }, properties: [{ name: 'focusable', value: AX_BOOL(true) }], backendDOMNodeId: 50002, bounds: {} },
    ];
    installAxDebuggerStub(view, rawAx);
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(OOPIF_EMPTY_RESULT());
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: {}, status: 'complete', reason_code: null });
    vi.spyOn(pm, '_annotateCoverage').mockImplementation(() => {});

    // 显式传 focusedOnly: true —— 必须通过 opts，不能靠测试注释声称
    const res = await pm.getTreeViaAx(tid, { focusedOnly: true });
    expect(res.tree, 'AX 路径 focused_only 被忽略 —— 树完整').not.toBeNull();
    // 两个 button 都在，没有被 focusOnly 裁剪
    const btnNames = res.tree.children.map((c) => c.label).sort();
    expect(btnNames).toEqual(['A', 'B']);
  });

  it('ER-003-REF-EPOCH: ref epoch 只在 DOM getTree 推进 —— AX getTreeViaAx 不消费', async () => {
    const tid = pm.newTab('https://epoch.example/');
    // _refTrackers 是 Map<tid, tracker>，tracker.epoch 是数字
    const trackerBefore = pm._refTrackers ? pm._refTrackers.get(tid) : null;
    const before = trackerBefore ? trackerBefore.epoch : 0;
    // 先跑一次 DOM getTree —— epoch 应该推进
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, { id: entry[1].id, tree: interactiveTree(), context: {} });
    await p;
    const trackerAfterDom = pm._refTrackers.get(tid);
    const afterDom = trackerAfterDom ? trackerAfterDom.epoch : 0;
    expect(afterDom, 'DOM getTree 推进 epoch').toBeGreaterThan(before);
    // 再跑 AX getTreeViaAx —— epoch 应该不变（AX 路径不走 _noteTreeRefs）
    const rawAx = [
      { nodeId: 0, role: { value: 'RootWebArea' }, name: { value: 'p' }, properties: [], backendDOMNodeId: null, bounds: {}, childIds: [1] },
      { nodeId: 1, role: { value: 'button' }, name: { value: 'x' }, properties: [{ name: 'focusable', value: AX_BOOL(true) }], backendDOMNodeId: 60001, bounds: {} },
    ];
    installAxDebuggerStub(view, rawAx);
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(OOPIF_EMPTY_RESULT());
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: {}, status: 'complete', reason_code: null });
    vi.spyOn(pm, '_annotateCoverage').mockImplementation(() => {});
    await pm.getTreeViaAx(tid);
    const trackerAfterAx = pm._refTrackers.get(tid);
    const afterAx = trackerAfterAx ? trackerAfterAx.epoch : 0;
    expect(afterAx, 'AX getTreeViaAx 不推进 epoch').toBe(afterDom);
  });
});

// ============================================================================
// ER-005 — DOM subset path uses neutral shared helper (no AX resolver),
// AX subset path continues through axExtractor.filterInteractive (AX wrapper).
// Both frozen behavior contracts from ER-003 are preserved:
//   • DOM path: `pruneInteractiveTree(res.tree) || res.tree`  — 剪完 null 回退原树
//   • AX path:  `axExtractor.filterInteractive(main.tree)` — 直接 return，null 保留
// ============================================================================
import axExtractorDefault, * as axExtractorNS from '../src/main/axExtractor.js';

describe('ER-005 — DOM/AX subset path routing (PageManager)', () => {

  async function newTab(url = 'https://dom.example/') {
    return pm.newTab(url, { show: false });
  }

  // ---- DOM route proof: uses shared pruneInteractiveTree (neutral), does NOT call axExtractor.filterInteractive ----
  it('ER-005-DOM-ROUTE: DOM subset=interactive never invokes axExtractor.filterInteractive', async () => {
    const tid = await newTab();
    const view = pm.tabs.get(tid);
    // PageManager uses default import `import axExtractor from './axExtractor.js'`,
    // so axExtractor.filterInteractive(...) looks up the property on the DEFAULT
    // export object. We must spy on that same object — spyOn(ns.default, 'filterInteractive')
    // or equivalently use the default-binding import axExtractorDefault.
    const spyAx = vi.spyOn(axExtractorDefault, 'filterInteractive');
    const p = pm.getTree(false, tid, { subset: 'interactive' });
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, { id: entry[1].id, tree: interactiveTree(), context: {} });
    await p;
    // DOM path must NOT invoke AX wrapper — it uses neutral shared helper directly.
    expect(spyAx, 'DOM path must not call AX filterInteractive').not.toHaveBeenCalled();
  });

  it('ER-005-DOM-NULL-FALLBACK: DOM subset path preserves the || tree null fallback when neutral prune returns null', async () => {
    const tid = await newTab();
    const view = pm.tabs.get(tid);
    const original = layoutOnlyTree(); // neutral prune → null (layout-only)
    const p = pm.getTree(false, tid, { subset: 'interactive' });
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, { id: entry[1].id, tree: original, context: {} });
    const res = await p;
    // ER-003 contract: DOM falls back to original tree when pruneInteractiveTree returns null
    expect(res.tree).toBe(original);
  });

  it('ER-005-DOM-PRUNES: DOM subset path actually prunes — does not just return helper result verbatim', async () => {
    const tid = await newTab();
    const view = pm.tabs.get(tid);
    // Build a fixture with both interactive AND layout-only branches beneath root.
    // layout-only branch has zero interactive descendants → neutral prune must
    // drop it entirely; the btn (actions > 0) must survive.
    const original = {
      id: 'root', role: 'generic', label: '', states: ['visible'], actions: [],
      backendDOMNodeId: 20000, bounds: { x: 0, y: 0, width: 100, height: 100 },
      children: [
        // interactive — must survive pruning
        { id: 'btn', role: 'button', label: '编辑', states: ['focusable'], actions: ['click', 'focus'], backendDOMNodeId: 20001, bounds: {}, children: [] },
        // layout-only branch — generic wrapper with a plain text leaf, no interactive descendants
        { id: 'layout-wrap', role: 'generic', label: '', states: ['visible'], actions: [], backendDOMNodeId: 20002, bounds: {}, children: [
          { id: 'text-leaf', role: 'StaticText', label: '辅助说明文字', states: [], actions: [], backendDOMNodeId: 20003, bounds: {}, children: [] },
        ]},
      ],
    };
    const p = pm.getTree(false, tid, { subset: 'interactive' });
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, { id: entry[1].id, tree: original, context: {} });
    const res = await p;
    expect(res.tree).not.toBeNull();
    // pruned clone is not the original reference
    expect(res.tree).not.toBe(original);
    // interactive btn must survive pruning
    const childIds = (res.tree.children || []).map((c) => c.id);
    expect(childIds).toContain('btn');
    // layout-only branch must be completely removed (and its descendants gone with it)
    expect(childIds).not.toContain('layout-wrap');
    expect(childIds).not.toContain('text-leaf');
    // Original tree is NOT mutated — still contains the layout branch
    const origChildIds = (original.children || []).map((c) => c.id);
    expect(origChildIds).toContain('btn');
    expect(origChildIds).toContain('layout-wrap');
  });

  // ---- AX route proof: continues through axExtractor.filterInteractive (wrapper + AX policy) ----
  it('ER-005-AX-ROUTE: AX subset=interactive still calls axExtractor.filterInteractive (AX wrapper)', async () => {
    const tid = await newTab();
    const view = pm.tabs.get(tid);
    // Spy on the DEFAULT export object — matches PageManager's `import axExtractor` binding.
    const spy = vi.spyOn(axExtractorDefault, 'filterInteractive');
    const rawAx = [
      { nodeId: 0, role: { value: 'RootWebArea' }, name: { value: 'p' }, properties: [], backendDOMNodeId: null, bounds: {}, childIds: [1] },
      { nodeId: 1, role: { value: 'button' }, name: { value: 'Go' }, properties: [{ name: 'focusable', value: AX_BOOL(true) }], backendDOMNodeId: 60001, bounds: {} },
    ];
    installAxDebuggerStub(view, rawAx);
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(OOPIF_EMPTY_RESULT());
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: {}, status: 'complete', reason_code: null });
    vi.spyOn(pm, '_annotateCoverage').mockImplementation(() => {});
    await pm.getTreeViaAx(tid, { subset: 'interactive' });
    // AX path MUST still invoke axExtractor.filterInteractive — it attaches resolveAxRowLabel policy
    expect(spy).toHaveBeenCalled();
  });

  it('ER-005-AX-NULL: AX subset path preserves direct null return — NO fallback introduced', async () => {
    const tid = await newTab();
    const view = pm.tabs.get(tid);
    const rawAx = [
      // Root + single non-interactive generic → neutral prune would drop everything → null
      { nodeId: 0, role: { value: 'RootWebArea' }, name: { value: '' }, properties: [], backendDOMNodeId: null, bounds: {}, childIds: [1] },
      { nodeId: 1, role: { value: 'generic' }, name: { value: '' }, properties: [], backendDOMNodeId: 60001, bounds: {} },
    ];
    installAxDebuggerStub(view, rawAx);
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(OOPIF_EMPTY_RESULT());
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: {}, status: 'complete', reason_code: null });
    vi.spyOn(pm, '_annotateCoverage').mockImplementation(() => {});
    const res = await pm.getTreeViaAx(tid, { subset: 'interactive' });
    // ER-003 contract preserved: AX path returns null directly, no fallback
    expect(res.tree, 'AX path no fallback').toBeNull();
  });
});

// ============================================================================
// ER-007 — Frame Read Outcome / Timeout Contract
//
// 冻结契约的三层判据：
//   1. _readOopifFrames 私有层：per-frame 终态 ledger + 共享 15s 预算（真实
//      deadline 机制，用 fake timers / 可控时钟钉死）；
//   2. frame_hints 组装：零合并记录也可观测，auto_ax 词表不变；
//   3. 主树保全：DOM 外层整体超时已移除；AX 帧阶段失败被就地接住。
// ============================================================================
describe('ER-007 — frame read outcomes / shared budget / frame_hints', () => {

  // 造一个带 N 个非主帧的假视图。impl 按 src 区分 content / context 调用。
  function fakeOopifView(tid, frames) {
    const view = pm.tabs.get(tid);
    const mainFrame = new electronMock.BrowserView().webContents;
    mainFrame.name = '';
    mainFrame.url = 'https://main.example/';
    mainFrame.executeJavaScript = () => { throw new Error('main frame never read'); };
    mainFrame.framesInSubtree = [mainFrame, ...frames];
    view.webContents.mainFrame = mainFrame;
    return view;
  }

  function fakeFrame(name, url, impl) {
    const f = new electronMock.BrowserView().webContents;
    f.name = name;
    f.url = url;
    f.executeJavaScript = impl || (() => Promise.resolve({ outcome: 'empty', nodes: [], stats: { text_chars: 0 } }));
    return f;
  }

  const OK_DTO = (prefix, url) => ({
    outcome: 'ok',
    nodes: [{ id: prefix + '0', role: 'button', label: '发布', states: ['focusable'], bounds: {} }],
    url,
    stats: { text_chars: 100 },
  });

  const isContentCall = (src, prefix) => String(src).indexOf(prefix) >= 0;

  // ---- 1. 私有层：真实预算机制 ----

  it('ER7-BUDGET: 首帧 content 永不返回 → 15s 预算内 timed_out，后续帧全部 not_attempted（不冒充 empty）', async () => {
    vi.useFakeTimers();
    try {
      const tid = pm.newTab('https://budget.example/');
      const f1 = fakeFrame('f1', 'https://budget.example/f1', () => new Promise(() => {})); // 永不返回
      const f2 = fakeFrame('f2', 'https://budget.example/f2', () => Promise.resolve(OK_DTO('axf-2-', 'https://budget.example/f2')));
      const f3 = fakeFrame('f3', 'https://budget.example/f3', () => Promise.resolve(OK_DTO('axf-3-', 'https://budget.example/f3')));
      fakeOopifView(tid, [f1, f2, f3]);

      const p = pm._readOopifFrames(pm.tabs.get(tid), tid);
      await vi.advanceTimersByTimeAsync(15100);
      const result = await p;

      expect(result.enumeration_status).toBe('enumerated');
      expect(result.frames_enumerated).toBe(3);
      expect(result.frames, '没有帧被合并（第一帧吃光了全部预算）').toEqual([]);
      expect(result.ledger[0]).toMatchObject({ ref: 'frame-1', status: 'timed_out', reason_code: 'deadline_exceeded' });
      expect(result.ledger[1]).toMatchObject({ ref: 'frame-2', status: 'not_attempted', reason_code: 'budget_exhausted' });
      expect(result.ledger[2]).toMatchObject({ ref: 'frame-3', status: 'not_attempted', reason_code: 'budget_exhausted' });
      // 序号不回填：not_attempted 的帧保留原 ordinal
      expect(result.ledger.map((e) => e.ref)).toEqual(['frame-1', 'frame-2', 'frame-3']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ER7-CTX-HANG: context 永不返回 → 主读保留 + context failed/deadline_exceeded，后续帧 not_attempted，已完成的合并记录不丢', async () => {
    vi.useFakeTimers();
    try {
      const tid = pm.newTab('https://ctxhang.example/');
      const f1 = fakeFrame('f1', 'https://ctxhang.example/f1', (src) => {
        if (isContentCall(src, 'axf-1-')) return Promise.resolve(OK_DTO('axf-1-', 'https://ctxhang.example/f1'));
        return new Promise(() => {}); // context 永不返回
      });
      const f2 = fakeFrame('f2', 'https://ctxhang.example/f2', () => Promise.resolve(OK_DTO('axf-2-', 'https://ctxhang.example/f2')));
      fakeOopifView(tid, [f1, f2]);

      const p = pm._readOopifFrames(pm.tabs.get(tid), tid);
      await vi.advanceTimersByTimeAsync(15100);
      const result = await p;

      expect(result.ledger[0]).toMatchObject({
        ref: 'frame-1', status: 'read', representation: 'nodes', gate_emitted: true,
        context_status: 'failed', context_reason_code: 'deadline_exceeded',
      });
      // context 超时绝不降级主读：合并记录照常产出
      expect(result.frames).toHaveLength(1);
      expect(result.frames[0].key).toBe('frame-1');
      expect(result.ledger[1]).toMatchObject({ ref: 'frame-2', status: 'not_attempted', reason_code: 'budget_exhausted' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ER7-EDGE: content 在截止边缘成功、context 无预算 → primary read 保留 + context skipped/budget_exhausted，后续帧 not_attempted', async () => {
    const realNow = Date.now();
    let clock = realNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const tid = pm.newTab('https://edge.example/');
      const f1 = fakeFrame('f1', 'https://edge.example/f1', (src) => {
        if (isContentCall(src, 'axf-1-')) {
          // content 立即成功，但成功那一刻时钟已拨过 deadlineAt —— 剩余预算为 0
          return Promise.resolve(OK_DTO('axf-1-', 'https://edge.example/f1')).then((dto) => {
            clock = realNow + 15000;
            return dto;
          });
        }
        return new Promise(() => {}); // context 不该被调起；万一调起就让它挂住显形
      });
      const f2 = fakeFrame('f2', 'https://edge.example/f2', () => Promise.resolve(OK_DTO('axf-2-', 'https://edge.example/f2')));
      fakeOopifView(tid, [f1, f2]);

      const result = await pm._readOopifFrames(pm.tabs.get(tid), tid);

      expect(result.ledger[0]).toMatchObject({
        ref: 'frame-1', status: 'read', representation: 'nodes', gate_emitted: true,
        context_status: 'skipped', context_reason_code: 'budget_exhausted',
      });
      expect(result.frames, 'primary 读已入账，合并记录保留').toHaveLength(1);
      expect(result.ledger[1]).toMatchObject({ ref: 'frame-2', status: 'not_attempted', reason_code: 'budget_exhausted' });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('ER7-LATE: 超时后迟到的 content 回值被忽略、绝不合并（渲染进程的工作不被取消，只是不再等待）', async () => {
    vi.useFakeTimers();
    try {
      const tid = pm.newTab('https://late.example/');
      let lateResolve = null;
      const f1 = fakeFrame('f1', 'https://late.example/f1', () => new Promise((res) => { lateResolve = res; }));
      fakeOopifView(tid, [f1]);

      const p = pm._readOopifFrames(pm.tabs.get(tid), tid);
      await vi.advanceTimersByTimeAsync(15100);
      const result = await p;
      expect(result.ledger[0]).toMatchObject({ ref: 'frame-1', status: 'timed_out', reason_code: 'deadline_exceeded' });
      expect(result.frames).toEqual([]);

      // 预算已停、调用方已拿到结果：迟到的"成功"不得进入任何产出
      lateResolve(OK_DTO('axf-1-', 'https://late.example/f1'));
      await Promise.resolve();
      expect(result.frames).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ER7-TEXT19: text_only 1–19 字 → read 成功、gate_emitted=false、context skipped/gate_threshold', async () => {
    const tid = pm.newTab('https://t19.example/');
    const f1 = fakeFrame('f1', 'https://t19.example/f1', () => Promise.resolve({
      outcome: 'ok', nodes: [], url: 'https://t19.example/f1', stats: { text_chars: 5 },
    }));
    fakeOopifView(tid, [f1]);

    const result = await pm._readOopifFrames(pm.tabs.get(tid), tid);
    expect(result.ledger[0]).toMatchObject({
      ref: 'frame-1', status: 'read', representation: 'text_only', gate_emitted: false,
      context_status: 'skipped', context_reason_code: 'gate_threshold',
    });
    // 它消耗了一次 primary 尝试、算 frames_collected，但不产出合并记录
    expect(result.frames).toEqual([]);
    expect(result.frames_enumerated).toBe(1);
  });

  // ---- 2. DOM 读法：gate / hints / 外层超时移除 / 致命兜底 ----

  it('ER7-DOM-GATE-OFF: shouldAutoAx=false → 帧阶段不调起、frame_hints 保持缺席（不伪造 not_requested）', async () => {
    const tid = pm.newTab('https://gateoff.example/');
    const view = pm.tabs.get(tid);
    const spy = vi.spyOn(pm, '_readOopifFrames');
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, {
      id: entry[1].id,
      tree: interactiveTree(),
      context: { cross_process_frames: { count: 1, visible_count: 0, suggestion: null } },
    });
    const res = await p;
    expect(spy, '帧阶段没有被调起').not.toHaveBeenCalled();
    expect(res.context.frame_hints).toBeUndefined();
  });

  it('ER7-DOM-ZERO: 帧阶段被调起但零合并记录 → frame_hints 必须出现（auto_ax=no-new-content + 增量字段）', async () => {
    const tid = pm.newTab('https://zero.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, {
      id: entry[1].id,
      tree: interactiveTree(),
      context: { cross_process_frames: { count: 1, visible_count: 1, suggestion: 'x' } },
    });
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce({
      frames: [],
      ledger: [
        { ref: 'frame-1', status: 'failed', reason_code: 'execution_failed', elapsed_ms: 3, timeout_ms: 15000 },
        { ref: 'frame-2', status: 'not_attempted', reason_code: 'budget_exhausted', elapsed_ms: 0, timeout_ms: 0 },
      ],
      enumeration_status: 'enumerated',
      frames_enumerated: 2,
    });
    const res = await p;
    const h = res.context.frame_hints;
    expect(h, '零记录也可观测').toBeTruthy();
    expect(h.auto_ax, 'legacy 词表不变：零记录 = no-new-content').toBe('no-new-content');
    expect(h.enumeration_status).toBe('enumerated');
    // ledger 里没有 read/empty，只有 timed_out + not_attempted —— 冻结优先级
    // 第 5 条（否则 -> failed）适用；partial 需要"至少一个 read/empty"
    expect(h.read_status).toBe('failed');
    expect(h.frames_enumerated).toBe(2);
    expect(h.frames_failed).toBe(1);
    expect(h.frames_not_attempted).toBe(1);
    expect(h.frames_read).toBe(0);
    expect(h.outcomes).toHaveLength(2);
  });

  it('ER7-DOM-TEXT19: DOM 读法上 text_only 1–19 字 → frames_collected=1 / frames_read=0 / frames_unrepresented=1', async () => {
    const tid = pm.newTab('https://t19dom.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, {
      id: entry[1].id,
      tree: interactiveTree(),
      context: { cross_process_frames: { count: 1, visible_count: 1, suggestion: 'x' } },
    });
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce({
      frames: [],
      ledger: [
        { ref: 'frame-1', status: 'read', representation: 'text_only', gate_emitted: false, context_status: 'skipped', context_reason_code: 'gate_threshold', elapsed_ms: 4, timeout_ms: 15000 },
      ],
      enumeration_status: 'enumerated',
      frames_enumerated: 1,
    });
    const res = await p;
    const h = res.context.frame_hints;
    expect(h.auto_ax).toBe('no-new-content');
    expect(h.read_status).toBe('complete');
    expect(h.frames_collected).toBe(1);
    expect(h.frames_read).toBe(0);
    expect(h.frames_unrepresented).toBe(1);
    expect(h.frames_context_skipped).toBe(1);
  });

  it('ER7-DOM-MERGE: 后来的 context 超时不能丢掉先前已完成的帧合并（外层整体超时已移除）', async () => {
    const tid = pm.newTab('https://mergkeep.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, {
      id: entry[1].id,
      tree: interactiveTree(),
      context: { cross_process_frames: { count: 1, visible_count: 1, suggestion: 'x' } },
    });
    // 私有层 typed 结果：frame-1 已合并完成，frame-2 主读成功但 context 超时，
    // frame-3 没被尝试 —— 整体结果仍然是一个正常返回的 typed result
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce({
      frames: [{
        key: 'frame-1',
        label: 'frame-1',
        src: 'https://mergkeep.example/f1',
        tree: { id: 'frame-1', role: 'generic', label: 'frame-1', states: [], actions: [], bounds: { x: 0, y: 0, width: 0, height: 0 }, children: [{ id: 'axf-1-0', role: 'button', label: '发布', states: ['focusable'], actions: ['click', 'focus'], bounds: {} }] },
        context: null,
        stats: { text_chars: 100, kept_chars: 4 },
      }, {
        key: 'frame-2',
        label: 'frame-2',
        src: 'https://mergkeep.example/f2',
        tree: { id: 'frame-2', role: 'generic', label: 'frame-2', states: [], actions: [], bounds: { x: 0, y: 0, width: 0, height: 0 }, children: [] },
        context: null,
        stats: { text_chars: 0, kept_chars: 0 },
      }],
      ledger: [
        { ref: 'frame-1', status: 'read', representation: 'nodes', gate_emitted: true, context_status: 'read', elapsed_ms: 30, timeout_ms: 15000 },
        { ref: 'frame-2', status: 'read', representation: 'nodes', gate_emitted: true, context_status: 'failed', context_reason_code: 'deadline_exceeded', elapsed_ms: 40, timeout_ms: 15000 },
        { ref: 'frame-3', status: 'not_attempted', reason_code: 'budget_exhausted', elapsed_ms: 0, timeout_ms: 0 },
      ],
      enumeration_status: 'enumerated',
      frames_enumerated: 3,
    });
    const res = await p;
    // 先前完成的合并没有被后面的 context 超时丢弃
    const flat = [];
    (function w(n) { if (!n) return; flat.push(n); for (const c of n.children || []) w(c); })(res.tree);
    expect(flat.some((n) => n.id === 'frame-1'), 'frame-1 的 gate 留在树里').toBe(true);
    expect(flat.some((n) => n.id === 'axf-1-0'), 'frame-1 的子节点留在树里').toBe(true);
    const h = res.context.frame_hints;
    expect(h.auto_ax).toBe('merged');
    expect(h.read_status).toBe('partial');
    expect(h.frames_read).toBe(2);
    expect(h.frames_context_failed).toBe(1);
    expect(h.frames_not_attempted).toBe(1);
    expect(h.frames).toEqual([
      { ref: 'frame-1', src: 'https://mergkeep.example/f1' },
      { ref: 'frame-2', src: 'https://mergkeep.example/f2' },
    ]);
  });

  it('ER7-DOM-FATAL: 意外致命异常逃出私有路径 → 主树照常返回，auto_ax=failed（普通超时不产生 failed）', async () => {
    const tid = pm.newTab('https://domfatal.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, {
      id: entry[1].id,
      tree: interactiveTree(),
      context: { cross_process_frames: { count: 1, visible_count: 1, suggestion: 'x' } },
    });
    vi.spyOn(pm, '_readOopifFrames').mockRejectedValueOnce(new Error('fatal-oopif'));
    const res = await p;
    expect(res.tree, '默认树不被帧阶段的致命异常拖垮').not.toBeNull();
    expect(res.context.frame_hints).toMatchObject({ auto_ax: 'failed', reason: 'fatal-oopif' });
  });

  // ---- 3. AX 读法：零记录 hints / 主树保全 / diff envelope ----

  it('ER7-AX-ZERO: AX 主树成功 + 帧阶段零合并记录 → frame_hints 必须出现，auto_ax=no-new-content，主树不受影响', async () => {
    const tid = pm.newTab('https://axzero.example/');
    const view = pm.tabs.get(tid);
    const rawAx = [
      { nodeId: 0, role: { value: 'RootWebArea' }, name: { value: 'page' }, properties: [], backendDOMNodeId: null, bounds: { x: 0, y: 0, width: 100, height: 100 }, childIds: [1] },
      { nodeId: 1, role: { value: 'button' }, name: { value: '确定' }, properties: [{ name: 'focusable', value: AX_BOOL(true) }], backendDOMNodeId: 70001, bounds: { x: 0, y: 0, width: 40, height: 20 } },
    ];
    installAxDebuggerStub(view, rawAx);
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce({
      frames: [],
      ledger: [
        { ref: 'frame-1', status: 'timed_out', reason_code: 'deadline_exceeded', elapsed_ms: 15000, timeout_ms: 15000 },
        { ref: 'frame-2', status: 'not_attempted', reason_code: 'budget_exhausted', elapsed_ms: 0, timeout_ms: 0 },
      ],
      enumeration_status: 'enumerated',
      frames_enumerated: 2,
    });
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: {}, status: 'complete', reason_code: null });
    vi.spyOn(pm, '_annotateCoverage').mockImplementation(() => {});

    const res = await pm.getTreeViaAx(tid);
    expect(res.tree, '主 AX 树照常返回').not.toBeNull();
    const h = res.context.frame_hints;
    expect(h, '帧阶段被调起 ⇒ hints 必然出现，即使一条记录都没合并').toBeTruthy();
    expect(h.auto_ax, '零合并记录保留 legacy no-new-content').toBe('no-new-content');
    expect(h.enumeration_status).toBe('enumerated');
    // ledger 里只有 timed_out + not_attempted、无 read/empty —— 冻结优先级
    // 第 5 条（否则 -> failed）；partial 需要"至少一个 read/empty"
    expect(h.read_status).toBe('failed');
    expect(h.frames_timed_out).toBe(1);
    expect(h.frames_not_attempted).toBe(1);
    expect(h.frames_enumerated).toBe(2);
  });

  it('ER7-AX-FATAL: 帧阶段意外致命异常被就地接住 → 主 AX 树保全 + failed stage hint（不变成主读失败）', async () => {
    const tid = pm.newTab('https://axfatal.example/');
    const view = pm.tabs.get(tid);
    const rawAx = [
      { nodeId: 0, role: { value: 'RootWebArea' }, name: { value: 'page' }, properties: [], backendDOMNodeId: null, bounds: { x: 0, y: 0, width: 100, height: 100 }, childIds: [1] },
      { nodeId: 1, role: { value: 'button' }, name: { value: '确定' }, properties: [{ name: 'focusable', value: AX_BOOL(true) }], backendDOMNodeId: 71001, bounds: { x: 0, y: 0, width: 40, height: 20 } },
    ];
    installAxDebuggerStub(view, rawAx);
    vi.spyOn(pm, '_readOopifFrames').mockRejectedValueOnce(new Error('ax-stage-fatal'));
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: {}, status: 'complete', reason_code: null });
    vi.spyOn(pm, '_annotateCoverage').mockImplementation(() => {});

    const res = await pm.getTreeViaAx(tid);
    expect(res.tree, '主 AX 树不因帧阶段致命异常而丢失').not.toBeNull();
    // P3：致命异常只留"哪一步失败"的有界事实，异常原文不进公开载荷。
    expect(res.context.frame_hints).toEqual({ auto_ax: 'failed', reason: 'frame-read-failed', frame_stage: 'failed' });
    // 树里的 button 完好
    const btn = res.tree.children.find((c) => c.role === 'button');
    expect(btn).toBeTruthy();
  });

  // ---- P3：主 AX 树到手之后，帧富集的三步各自成界 ----

  it('P3-AX-MERGE-FAIL: mergeFrameTrees 抛错 → 主树/上下文原样保留、帧不进 coverage、固定降级 reason', async () => {
    const tid = pm.newTab('https://axmergefail.example/');
    const originalTree = { id: 'ax-root', role: 'generic', label: 'main', children: [{ id: 'ax-1', role: 'button', label: 'ok' }] };
    const originalContext = { stats: { text_chars: 10 } };
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce({
      frames: [{
        key: 'frame-1',
        src: 'https://f.example/1',
        // 通过最小 record 形状校验；mergeFrameTrees 读取 children 时再抛，
        // 确保异常真正发生在 tree merge 边界而不是 normalizer 入口。
        tree: { role: 'generic', get children() { throw new Error('bad-frame-tree-secret'); } },
        stats: null,
      }],
      ledger: [{ ref: 'frame-1', status: 'read', representation: 'nodes', gate_emitted: true, elapsed_ms: 1, timeout_ms: 15000 }],
      enumeration_status: 'enumerated',
      frames_enumerated: 1,
    });

    const out = await pm._finishAxTree({ tree: originalTree, context: originalContext }, null, tid, {});
    // 合并失败 = 什么都没发生：同一个树对象、同样内容
    expect(out.tree).toBe(originalTree);
    expect(out.tree.children.map((c) => c.id)).toEqual(['ax-1']);
    expect(out.context).toBe(originalContext);
    // 固定降级 reason，异常原文不出现
    expect(out.context.frame_hints).toEqual({ auto_ax: 'failed', reason: 'frame-tree-merge-failed', tree_merge: 'failed' });
    expect(JSON.stringify(out.context)).not.toContain('bad-frame-tree-secret');
    // 未合并的帧记录不得进入 coverage 交接
    expect(out.__frames).toEqual([]);
    expect(out.__frame_coverage).toEqual({ known: false, text_chars: null });
  });

  it('P3-AX-HINTS-FAIL: _frameHints 抛错 → 已成功的树合并保留，fallback hint 稳定且不含异常原文', async () => {
    const tid = pm.newTab('https://axhintsfail.example/');
    const originalContext = { stats: { text_chars: 10 } };
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce({
      frames: [{
        key: 'frame-1',
        label: 'frame-1',
        src: 'https://f.example/1',
        tree: { id: 'frame-1', role: 'generic', label: 'frame-1', children: [{ id: 'axf-1-0', role: 'button', label: '发布' }] },
        context: null,
        stats: { text_chars: 5, kept_chars: 5 },
      }],
      ledger: [{ ref: 'frame-1', status: 'read', representation: 'nodes', gate_emitted: true, elapsed_ms: 2, timeout_ms: 15000 }],
      enumeration_status: 'enumerated',
      frames_enumerated: 1,
    });
    vi.spyOn(pm, '_frameHints').mockImplementationOnce(() => { throw new Error('hints-boom-secret'); });

    const out = await pm._finishAxTree({ tree: { id: 'ax-root', role: 'generic', label: 'main', children: [] }, context: originalContext }, null, tid, {});
    const flat = [];
    (function w(n) { if (!n) return; flat.push(n); for (const c of n.children || []) w(c); })(out.tree);
    expect(flat.some((n) => n.id === 'frame-1'), '树合并仍然生效').toBe(true);
    expect(out.context).toBe(originalContext);
    expect(out.context.frame_hints).toEqual({ auto_ax: 'failed', reason: 'frame-hints-assembly-failed', frame_stage: 'failed' });
    expect(JSON.stringify(out.context)).not.toContain('hints-boom-secret');
    // 树合并成功 → 帧记录照常交给 coverage（这条通路没有被 hints 失败连坐）
    expect(out.__frames).toHaveLength(1);
  });

  it('P3-DOM-FRAME-COHERENCE: DOM 合并拒绝与 ledger empty 冲突的 record，并保留主树', async () => {
    const tid = pm.newTab('https://dom-frame-mismatch.example/');
    const mainTree = { id: 'dom-root', role: 'generic', label: 'main', children: [{ id: 'dom-main', role: 'button', label: 'main action' }] };
    const res = {
      tree: mainTree,
      context: { cross_process_frames: { count: 1, visible_count: 1, suggestion: 'ax:true' } },
    };
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce({
      frames: [{ key: 'frame-1', label: 'bad-frame', src: 'https://f.example/1', tree: { id: 'frame-1', role: 'generic', children: [{ id: 'bad-child', role: 'button', label: 'must-not-merge' }] }, stats: { text_chars: 100, kept_chars: 100 } }],
      ledger: [{ ref: 'frame-1', status: 'empty', elapsed_ms: 1, timeout_ms: 15000 }],
      enumeration_status: 'enumerated',
      frames_enumerated: 1,
    });
    const merged = await pm._autoMergeOpaqueFrames(res, tid);
    expect(merged.frames).toEqual([]);
    expect(merged.frame_coverage).toEqual({ known: false, text_chars: null });
    expect(res.tree).toBe(mainTree);
    expect(res.tree.children.map((n) => n.id)).toEqual(['dom-main']);
    expect(res.context.frame_hints.frames_read).toBe(0);
    expect(res.context.frame_hints.outcomes).toEqual([{ ref: 'frame-1', status: 'invalid_result', reason_code: 'malformed_result', elapsed_ms: 0, timeout_ms: 0 }]);
  });

  it('P3-DOM-FRAME-POSITIVE: 有效 read+gate 与 record 配对仍然合并', async () => {
    const tid = pm.newTab('https://dom-frame-valid.example/');
    const res = {
      tree: { id: 'dom-root', role: 'generic', label: 'main', children: [] },
      context: { cross_process_frames: { count: 1, visible_count: 1, suggestion: 'ax:true' } },
    };
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce({
      frames: [{ key: 'frame-1', label: 'frame-1', src: 'https://f.example/1', tree: { id: 'frame-1', role: 'generic', children: [{ id: 'valid-child', role: 'button', label: 'valid' }] }, stats: { text_chars: 5, kept_chars: 5 } }],
      ledger: [{ ref: 'frame-1', status: 'read', representation: 'nodes', gate_emitted: true, elapsed_ms: 1, timeout_ms: 15000 }],
      enumeration_status: 'enumerated',
      frames_enumerated: 1,
    });
    const merged = await pm._autoMergeOpaqueFrames(res, tid);
    expect(merged.frames).toHaveLength(1);
    expect(merged.frames[0].key).toBe('frame-1');
    expect(res.tree.children.some((n) => n.id === 'frame-1')).toBe(true);
    expect(res.context.frame_hints.frames_read).toBe(1);
  });

  it('P3-AX-CONTEXT-MERGE-FAIL: frame context merge 抛错不回滚已成功的树合并', async () => {
    const tid = pm.newTab('https://axcontextmergefail.example/');
    const originalContext = { stats: { text_chars: 10 }, forms: [] };
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce({
      frames: [{
        key: 'frame-1', label: 'frame-1', src: 'https://f.example/1',
        tree: { id: 'frame-1', role: 'generic', label: 'frame-1', children: [{ id: 'axf-ctx-1', role: 'button', label: 'child action', actions: ['click'] }] },
        context: { forms: [{ fields: [] }] }, stats: { text_chars: 5, kept_chars: 5 },
      }],
      ledger: [{ ref: 'frame-1', status: 'read', representation: 'nodes', gate_emitted: true, elapsed_ms: 1, timeout_ms: 15000 }],
      enumeration_status: 'enumerated', frames_enumerated: 1,
    });
    vi.spyOn(frameProbe, 'mergeFrameContext').mockImplementationOnce(() => { throw new Error('frame-context-secret'); });

    const out = await pm._finishAxTree({ tree: { id: 'ax-root', role: 'generic', label: 'main', children: [] }, context: originalContext }, null, tid, {});
    const flat = [];
    (function w(n) { if (!n) return; flat.push(n); for (const c of n.children || []) w(c); })(out.tree);
    expect(flat.some((n) => n.id === 'frame-1')).toBe(true);
    expect(flat.some((n) => n.id === 'axf-ctx-1')).toBe(true);
    expect(originalContext.forms).toEqual([]);
    expect(originalContext.frame_hints.frame_context_merge).toBe('failed');
    expect(JSON.stringify(originalContext)).not.toContain('frame-context-secret');
    expect(out.__frames).toHaveLength(1);
  });
});

// ============================================================================
// ER-008 — DOM/AX 上下文 provenance、失败语义、modal 来源、覆盖率不可测量
//
// 判据全部来自冻结设计（tasks/ER-008-DESIGN.md）+ 授权卡第 3 节：
//   A. PageManager 是公开 context.sources 的唯一拥有者；内部 DTO 在返回前剥掉；
//      read_ok/read_error 是 legacy DOM-only 兼容投影，有界固定字符串。
//   B. DOM modals 与 AX modals 源特定，不合并；AX 保留零按钮语义弹窗。
//   C. 精确 8 fill 键 / 9 统计；AX 非空值赢（含 []）；merged_* 只记实际拷贝。
//   D. frame_coverage 私有 WeakMap sidecar（键 = 确切 result 对象）；
//      page_coverage 只在树/分母/四数值/帧聚合全已知时计算，否则封闭的
//      unmeasurable 原因 + 固定字面量 hint，ratio/percent=null。
//   E. authState 失败对象精确形状；MCP 透传（test_mcp_forwarding.js）。
// ============================================================================
describe('ER-008 — context provenance / 失败 / 覆盖率', () => {
  const DOM_FIELDS = ['title', 'url', 'auth_wall', 'auth_surface', 'forms', 'modals', 'errors', 'field_errors', 'validation_errors', 'hints', 'required_hints', 'session', 'cross_process_frames'];
  const DOM_STATS = ['inputs', 'buttons', 'links', 'links_without_href', 'iframes', 'text_chars', 'same_origin_chars', 'shadow_chars', 'canvases'];
  const HINT_TREE = 'Tree observation is unavailable; page coverage cannot be measured.';
  const HINT_DOM = 'DOM context observation is unavailable; page coverage cannot be measured.';
  const HINT_STATS = 'One or more required coverage inputs were not observed.';

  const fallbackTree = () => ({
    id: 'root', role: 'generic', label: '[error: tree extraction failed]',
    states: ['visible'], actions: [], bounds: { x: 0, y: 0, width: 0, height: 0 },
  });
  const fullStats = () => ({ inputs: 1, buttons: 2, links: 3, links_without_href: 0, iframes: 0, text_chars: 40, same_origin_chars: 0, shadow_chars: 0, canvases: 0 });
  // DOM 桥声明失败时的兼容壳（桥不动，这里只复刻形状）
  const failureEnvelope = () => ({ modals: [], forms: [], session: {}, auth_wall: null, stats: {} });
  // text_only 帧读 DTO（低于 20 字门槛：不出 gate、不做 context —— stub 简单）
  const frameTextOnly = (chars) => ({ outcome: 'ok', nodes: [], stats: { text_chars: chars } });
  const frameEmpty = () => ({ outcome: 'empty', nodes: [], stats: { text_chars: 0 } });

  /** 按 DTO 发一条 ai:tree 回执（ER-008 桥形状）。 */
  function emitDom(view, id, { tree, context, treeStatus = 'complete', domStatus = 'complete' }) {
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, {
      id,
      tree,
      context,
      __read_observation: {
        tree: { status: treeStatus, reason_code: treeStatus === 'failed' ? 'bridge_read_error' : null },
        dom_context: { status: domStatus, reason_code: domStatus === 'failed' ? 'bridge_read_error' : null },
      },
    });
  }

  const rawAxDialog = () => ([
    { nodeId: 0, role: { value: 'RootWebArea' }, name: { value: 'page' }, properties: [], backendDOMNodeId: null, bounds: { x: 0, y: 0, width: 100, height: 100 }, childIds: [1, 3] },
    { nodeId: 1, role: { value: 'dialog' }, name: { value: '发布弹窗' }, properties: [{ name: 'modal', value: AX_BOOL(true) }], backendDOMNodeId: 71000, bounds: { x: 0, y: 0, width: 200, height: 100 }, childIds: [2] },
    { nodeId: 2, role: { value: 'button' }, name: { value: '确定' }, properties: [{ name: 'focusable', value: AX_BOOL(true) }], backendDOMNodeId: 71001, bounds: { x: 0, y: 0, width: 40, height: 20 } },
    { nodeId: 3, role: { value: 'button' }, name: { value: '取消' }, properties: [{ name: 'focusable', value: AX_BOOL(true) }], backendDOMNodeId: 71002, bounds: { x: 0, y: 0, width: 40, height: 20 } },
  ]);

  const domCtxComplete = () => ({
    auth_wall: null,
    validation_errors: ['必填'],
    field_errors: ['邮箱格式'],
    required_hints: ['必填项'],
    errors: ['页面错误'],
    hints: ['提示'],
    forms: [{ fields: [] }],
    cross_process_frames: [{ ref: 'f' }],
    modals: [{ header: 'DOM弹窗', buttons: [{ text: 'DOM按钮', disabled: false }] }],
    session: { logged_in: false, evidence: [] },
    url: 'https://x.test/',
    title: 'T',
    stats: fullStats(),
  });

  // ---------------------------------------------------------------------------
  // A. DOM 读法：sources 所有权 / read_ok 投影 / 覆盖率
  // ---------------------------------------------------------------------------
  it('ER8-DOM-1 成功读：sources 三来源精确形状 + read_ok=true + coverage 用已知零帧分母算出', async () => {
    const tid = pm.newTab('https://er8dom1.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    emitDom(view, entry[1].id, {
      tree: interactiveTree(),
      // 完整摘要说 visible_count=0 → 帧阶段旁路且已知零（唯一旁路例外）
      context: { modals: [], forms: [], session: {}, auth_wall: null, stats: fullStats(), cross_process_frames: { count: 1, visible_count: 0, suggestion: null } },
    });
    const res = await p;
    expect(res.context.sources).toEqual({
      tree: { source: 'dom', status: 'complete', reason_code: null },
      dom_context: {
        status: 'complete', reason_code: null,
        fields: DOM_FIELDS, stats_fields: DOM_STATS,
        merged_fields: [], merged_stats_fields: [],
      },
      ax_context: { status: 'not_requested', reason_code: null, fields: [], stats_fields: [] },
    });
    expect(res.context.read_ok).toBe(true);
    expect(res.context.read_error).toBeUndefined();
    const cov = res.context.page_coverage;
    expect(cov.unmeasurable).toBeUndefined();
    expect(cov.ratio).not.toBeNull();
    expect(cov.percent).not.toBeNull();
    // 回执里不许残留内部 DTO / 私有 coverage wrapper
    expect('__read_observation' in res.context).toBe(false);
    expect('frame_coverage' in res.context).toBe(false);
    expect('__frames' in res).toBe(false);
  });

  it('ER8-DOM-2 树采集失败：read_error=tree-read-failed、树来源 failed、coverage=tree_unavailable（DOM 上下文完好也救不了分子）', async () => {
    const tid = pm.newTab('https://er8dom2.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    emitDom(view, entry[1].id, {
      tree: fallbackTree(), // 桥的兜底占位
      context: { modals: [], forms: [], session: {}, auth_wall: null, stats: fullStats() },
      treeStatus: 'failed',
    });
    const res = await p;
    expect(res.context.read_ok).toBe(false);
    expect(res.context.read_error).toBe('tree-read-failed');
    expect(res.context.sources.tree).toEqual({ source: 'dom', status: 'failed', reason_code: 'bridge_read_error' });
    expect(res.context.sources.dom_context.status).toBe('complete');
    // 异常/页面原文一个字都不进公开字段（兜底 label 是固定字面量）
    expect(res.tree.label).toBe('[error: tree extraction failed]');
    expect(res.context.page_coverage).toEqual({ ratio: null, percent: null, unmeasurable: 'tree_unavailable', hint: HINT_TREE });
  });

  it('ER8-DOM-3 上下文采集失败：read_error=context-read-failed、树完好、coverage=dom_context_unavailable', async () => {
    const tid = pm.newTab('https://er8dom3.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    emitDom(view, entry[1].id, {
      tree: interactiveTree(),
      context: failureEnvelope(), // 桥的失败壳
      domStatus: 'failed',
    });
    const res = await p;
    expect(res.context.read_ok).toBe(false);
    expect(res.context.read_error).toBe('context-read-failed');
    expect(res.context.sources.dom_context).toMatchObject({ status: 'failed', reason_code: 'bridge_read_error', fields: [], stats_fields: [] });
    // 树没有被兜底占位替换 —— 上下文崩了不许拖垮好树
    expect(res.tree.children.some((c) => c.role === 'button')).toBe(true);
    expect(res.context.page_coverage).toEqual({ ratio: null, percent: null, unmeasurable: 'dom_context_unavailable', hint: HINT_DOM });
  });

  it('ER8-DOM-4 双采集器失败：tree-read-failed 优先（冻结优先级）', async () => {
    const tid = pm.newTab('https://er8dom4.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    emitDom(view, entry[1].id, {
      tree: fallbackTree(), context: failureEnvelope(),
      treeStatus: 'failed', domStatus: 'failed',
    });
    const res = await p;
    expect(res.context.read_error).toBe('tree-read-failed');
    expect(res.context.page_coverage.unmeasurable).toBe('tree_unavailable');
    expect(res.context.sources.dom_context.fields).toEqual([]); // 失败来源观察集为空
  });

  it('ER8-DOM-5 请求级拒绝：非截止 → ipc_error；截止 → deadline_exceeded（封闭理由码挂在错误上）', async () => {
    const tid = pm.newTab('https://er8dom5.example/');
    const view = pm.tabs.get(tid);

    const p1 = pm.getTree(false, tid);
    const e1 = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    pm._pendingRequests.get(e1[1].id).reject(new Error('ipc boom'));
    await expect(p1).rejects.toMatchObject({ reason_code: 'ipc_error' });

    const p2 = pm.getTree(false, tid);
    const e2 = view.webContents.sent.filter(([ch]) => ch === 'ai:extract').pop();
    pm._pendingRequests.get(e2[1].id).reject(Object.assign(new Error('getTree timeout'), { reason_code: 'deadline_exceeded' }));
    await expect(p2).rejects.toMatchObject({ reason_code: 'deadline_exceeded' });
  });

  it('ER8-DOM-6 未登记的 mock 帧 result → frame_chars 未知；seed 私有 sidecar 后可测', async () => {
    const tid = pm.newTab('https://er8dom6.example/');
    const view = pm.tabs.get(tid);
    // mock _readOopifFrames 返回**未登记**的 result（测试注入的真实形态）
    // 合法的 text_only <20 字 primary read：读到了分母文字，但没出 tree gate，
    // 因此不需要 frame record；这一形态允许用 WeakMap sidecar 标记已知字符数。
    const mockResult = {
      frames: [],
      ledger: [{ ref: 'frame-1', status: 'read', representation: 'text_only', gate_emitted: false, context_status: 'skipped', context_reason_code: 'gate_threshold', elapsed_ms: 1, timeout_ms: 15000 }],
      enumeration_status: 'enumerated',
      frames_enumerated: 1,
    };
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(mockResult);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    emitDom(view, entry[1].id, {
      tree: interactiveTree(),
      context: { modals: [], forms: [], session: {}, auth_wall: null, stats: fullStats(), cross_process_frames: { count: 1, visible_count: 1, suggestion: 'x' } },
    });
    const res = await p;
    expect(res.context.page_coverage).toMatchObject({
      ratio: null, percent: null,
      unmeasurable: 'coverage_stats_missing',
      missing_fields: ['frame_chars'],
      hint: HINT_STATS,
    });

    // seed 之后：同一个 result 按对象身份登记 → 帧分母已知（7 字）→ 可测
    const tid2 = pm.newTab('https://er8dom6b.example/');
    const view2 = pm.tabs.get(tid2);
    pm._frameCoverageByResult.set(mockResult, { known: true, text_chars: 7 });
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(mockResult);
    const p2 = pm.getTree(false, tid2);
    const e2 = view2.webContents.sent.find(([ch]) => ch === 'ai:extract');
    emitDom(view2, e2[1].id, {
      tree: interactiveTree(),
      context: { modals: [], forms: [], session: {}, auth_wall: null, stats: fullStats(), cross_process_frames: { count: 1, visible_count: 1, suggestion: 'x' } },
    });
    const res2 = await p2;
    expect(res2.context.page_coverage.unmeasurable).toBeUndefined();
    expect(res2.context.page_coverage.ratio).not.toBeNull();
    expect(res2.context.page_coverage.page_chars).toBe(40 + 7);
  });

  it('ER8-DOM-7 缺一个统计输入 → coverage_stats_missing 且 missing_fields 精确（绝不按 0 处理）', async () => {
    const tid = pm.newTab('https://er8dom7.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    const stats = fullStats();
    delete stats.same_origin_chars; // 未观察到 ≠ 零
    emitDom(view, entry[1].id, {
      tree: interactiveTree(),
      context: { modals: [], forms: [], session: {}, auth_wall: null, stats, cross_process_frames: { count: 1, visible_count: 0, suggestion: null } },
    });
    const res = await p;
    expect(res.context.page_coverage).toMatchObject({
      unmeasurable: 'coverage_stats_missing',
      missing_fields: ['same_origin_chars'],
      hint: HINT_STATS,
    });
    expect(res.context.page_coverage.ratio).toBeNull();
    expect(res.context.page_coverage.percent).toBeNull();
  });

  it('ER8-DOM-8 无 DTO 的旧形状载荷按兼容 shim 处理（有 tree/context 即各来源 complete）', async () => {
    const tid = pm.newTab('https://er8dom8.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, {
      id: entry[1].id, tree: interactiveTree(),
      context: { modals: [], forms: [], session: {}, auth_wall: null, stats: fullStats(), cross_process_frames: { count: 1, visible_count: 0, suggestion: null } },
    });
    const res = await p;
    expect(res.context.sources.tree.status).toBe('complete');
    expect(res.context.sources.dom_context.status).toBe('complete');
    expect(res.context.read_ok).toBe(true);
    expect('__read_observation' in res.context).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // E. context-only 读法与 authState
  // ---------------------------------------------------------------------------
  it('ER8-AUTH-1 _readContext 失败投影：status/reason_code 如实 + 有界 read_error；authState 失败对象精确', async () => {
    const tid = pm.newTab('https://er8auth1.example/');
    const view = pm.tabs.get(tid);
    const supP = pm._readContext(view);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:context');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, {
      id: entry[1].id,
      tree: null,
      context: failureEnvelope(),
      __read_observation: {
        tree: { status: 'not_requested', reason_code: null },
        dom_context: { status: 'failed', reason_code: 'bridge_read_error' },
      },
    });
    const sup = await supP;
    expect(sup.status).toBe('failed');
    expect(sup.reason_code).toBe('bridge_read_error');
    expect(sup.context.read_ok).toBe(false);
    expect(sup.context.read_error).toBe('context-read-failed');

    // authState 把它翻译成精确失败对象 —— 不带 url/auth_wall/evidence/verdict。
    // 注意 authState 自己发起一条新的 ai:context 请求，要单独回执。
    const authP = pm.authState(tid);
    const entry2 = view.webContents.sent.filter(([ch]) => ch === 'ai:context').pop();
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, {
      id: entry2[1].id,
      tree: null,
      context: failureEnvelope(),
      __read_observation: {
        tree: { status: 'not_requested', reason_code: null },
        dom_context: { status: 'failed', reason_code: 'bridge_read_error' },
      },
    });
    const auth = await authP;
    expect(auth).toEqual({
      ok: false,
      tab: tid,
      logged_in: null,
      read_status: 'failed',
      reason_code: 'bridge_read_error',
      error: 'Authentication state unavailable',
    });
  });

  it('ER8-AUTH-2 超时 → read_status:"timed_out"；IPC → "failed"/ipc_error（no-such-tab 仍是独立错误）', async () => {
    const tid = pm.newTab('https://er8auth2.example/');
    const view = pm.tabs.get(tid);

    const p1 = pm.authState(tid);
    const e1 = view.webContents.sent.find(([ch]) => ch === 'ai:context');
    pm._pendingRequests.get(e1[1].id).reject(Object.assign(new Error('context read timeout'), { reason_code: 'deadline_exceeded' }));
    await expect(p1).resolves.toMatchObject({ ok: false, logged_in: null, read_status: 'timed_out', reason_code: 'deadline_exceeded', error: 'Authentication state unavailable' });

    const p2 = pm.authState(tid);
    const e2 = view.webContents.sent.filter(([ch]) => ch === 'ai:context').pop();
    pm._pendingRequests.get(e2[1].id).reject(new Error('ipc boom'));
    await expect(p2).resolves.toMatchObject({ ok: false, logged_in: null, read_status: 'failed', reason_code: 'ipc_error', error: 'Authentication state unavailable' });

    const auth = await pm.authState(999);
    expect(auth).toEqual({ ok: false, error: 'no-such-tab', tab: 999 });
  });

  it('ER8-AUTH-3 成功语义保持：ok:true + 启发式 logged_in/verdict 照旧', async () => {
    const tid = pm.newTab('https://er8auth3.example/');
    const view = pm.tabs.get(tid);
    const p = pm.authState(tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:context');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, {
      id: entry[1].id,
      tree: null,
      context: { url: 'https://er8auth3.example/in', modals: [], forms: [], session: { logged_in: false, evidence: [] }, auth_wall: null, stats: {} },
      __read_observation: {
        tree: { status: 'not_requested', reason_code: null },
        dom_context: { status: 'complete', reason_code: null },
      },
    });
    const auth = await p;
    expect(auth).toMatchObject({ ok: true, tab: tid, logged_in: false, url: 'https://er8auth3.example/in', auth_wall: null });
    expect(auth.verdict).toContain('not-logged-in');
  });

  // ---------------------------------------------------------------------------
  // C. AX 读法：fill-only 补全 / 来源特定 modals / provenance
  // ---------------------------------------------------------------------------
  it('ER8-AX-1 补全 complete：8 fill 键拷贝（null 不拷）+ 9 统计 + merged 精确 + AX modals 源特定 + session AX 赢', async () => {
    const tid = pm.newTab('https://er8ax1.example/');
    const view = pm.tabs.get(tid);
    installAxDebuggerStub(view, rawAxDialog());
    const frameResult = { frames: [], ledger: [], enumeration_status: 'no_frames', frames_enumerated: 0 };
    pm._frameCoverageByResult.set(frameResult, { known: true, text_chars: 0 }); // seed（no_frames = 已知零）
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(frameResult);
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: domCtxComplete(), status: 'complete', reason_code: null });

    const res = await pm.getTreeViaAx(tid);
    // AX 非空值赢：modals 是 AX 自己的（源特定，不与 DOM union/pair）
    expect(res.context.modals).toEqual([{ header: '发布弹窗', buttons: [{ text: '确定', disabled: false }] }]);
    // session 优先级：AX 采集器的 session 恒为空对象（axRead 归一形状）→
    // AX 空 + DOM complete → 拷 DOM session；若 AX 有非空 session 则 AX 赢。
    expect(res.context.session).toEqual({ logged_in: false, evidence: [] });
    // fill 键拷贝：auth_wall 是 null（DOM null 永不拷）→ 不进 merged_fields
    expect(res.context.validation_errors).toEqual(['必填']);
    expect(res.context.field_errors).toEqual(['邮箱格式']);
    expect(res.context.required_hints).toEqual(['必填项']);
    expect(res.context.errors).toEqual(['页面错误']);
    expect(res.context.hints).toEqual(['提示']);
    expect(res.context.forms).toEqual([{ fields: [] }]);
    expect(res.context.cross_process_frames).toEqual([{ ref: 'f' }]);
    expect(res.context.sources.dom_context.merged_fields)
      .toEqual(['validation_errors', 'field_errors', 'required_hints', 'errors', 'hints', 'forms', 'cross_process_frames']);
    // stats：layer:'ax' 保留 + 9 个数值全部拷入（AX 原来一个都没有）
    expect(res.context.stats.layer).toBe('ax');
    for (const k of DOM_STATS) expect(res.context.stats[k]).toBe(fullStats()[k]);
    expect(res.context.sources.dom_context.merged_stats_fields).toEqual(DOM_STATS);
    // sources 三来源
    expect(res.context.sources.tree).toEqual({ source: 'ax', status: 'complete', reason_code: null });
    expect(res.context.sources.dom_context.fields).toEqual(DOM_FIELDS);
    expect(res.context.sources.dom_context.stats_fields).toEqual(DOM_STATS);
    expect(res.context.sources.ax_context).toEqual({ status: 'complete', reason_code: null, fields: ['modals', 'session', 'stats'], stats_fields: [] });
    // AX 全读不带 legacy read_ok / read_error
    expect('read_ok' in res.context).toBe(false);
    expect('read_error' in res.context).toBe(false);
    // 覆盖率：树/分母/四数值/帧聚合全已知 → 实数（AX 可访问名口径）
    expect(res.context.page_coverage.unmeasurable).toBeUndefined();
    expect(res.context.page_coverage.percent).toEqual(expect.any(Number));
    expect(res.context.page_coverage.page_chars).toBe(40);
    // 内部交接标记剥干净
    expect('__frames' in res).toBe(false);
    expect('__frame_coverage' in res).toBe(false);
  });

  it('ER8-AX-2 补全 failed：AX 树保留、merged 双空、coverage=dom_context_unavailable（不降级主读）', async () => {
    const tid = pm.newTab('https://er8ax2.example/');
    const view = pm.tabs.get(tid);
    installAxDebuggerStub(view, rawAxDialog());
    const frameResult = { frames: [], ledger: [], enumeration_status: 'no_frames', frames_enumerated: 0 };
    pm._frameCoverageByResult.set(frameResult, { known: true, text_chars: 0 });
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(frameResult);
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: {}, status: 'failed', reason_code: 'bridge_read_error' });

    const res = await pm.getTreeViaAx(tid);
    expect(res.tree.children.some((c) => c.role === 'button')).toBe(true); // 主树保全
    expect(res.context.sources.dom_context).toEqual({
      status: 'failed', reason_code: 'bridge_read_error',
      fields: [], stats_fields: [], merged_fields: [], merged_stats_fields: [],
    });
    expect(res.context.validation_errors).toBeUndefined(); // 失败来源不参与补全
    expect(res.context.stats.layer).toBe('ax'); // AX 空统计保留原形状
    expect(res.context.page_coverage).toEqual({ ratio: null, percent: null, unmeasurable: 'dom_context_unavailable', hint: HINT_DOM });
    expect('read_ok' in res.context).toBe(false);
  });

  it('ER8-AX-3 补全超时/IPC：timed_out/deadline_exceeded 与 failed/ipc_error 精确映射', async () => {
    const tid = pm.newTab('https://er8ax3.example/');
    const view = pm.tabs.get(tid);
    installAxDebuggerStub(view, rawAxDialog());
    const frameResult = { frames: [], ledger: [], enumeration_status: 'no_frames', frames_enumerated: 0 };
    pm._frameCoverageByResult.set(frameResult, { known: true, text_chars: 0 });

    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(frameResult);
    vi.spyOn(pm, '_readContext').mockRejectedValueOnce(Object.assign(new Error('context read timeout'), { reason_code: 'deadline_exceeded' }));
    const res1 = await pm.getTreeViaAx(tid);
    expect(res1.context.sources.dom_context).toMatchObject({ status: 'timed_out', reason_code: 'deadline_exceeded' });
    expect(res1.context.page_coverage.unmeasurable).toBe('dom_context_unavailable');

    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(frameResult);
    vi.spyOn(pm, '_readContext').mockRejectedValueOnce(new Error('ipc boom'));
    const res2 = await pm.getTreeViaAx(tid);
    expect(res2.context.sources.dom_context).toMatchObject({ status: 'failed', reason_code: 'ipc_error' });
  });

  it('ER8-AX-4 空 AX 观察（complete 来源 + null 树）+ 补全失败 → tree_unavailable 优先于 dom_context_unavailable', async () => {
    const tid = pm.newTab('https://er8ax4.example/');
    const view = pm.tabs.get(tid);
    installAxDebuggerStub(view, []); // 空 raw 节点列表
    const frameResult = { frames: [], ledger: [], enumeration_status: 'no_frames', frames_enumerated: 0 };
    pm._frameCoverageByResult.set(frameResult, { known: true, text_chars: 0 });
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(frameResult);
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: {}, status: 'failed', reason_code: 'bridge_read_error' });

    const res = await pm.getTreeViaAx(tid);
    // 成功观察的空 AX：来源 complete、树 null、context 形状与正常包络一致
    expect(res.tree).toBeNull();
    expect(res.context.modals).toEqual([]);
    expect(res.context.session).toEqual({});
    expect(res.context.stats).toEqual({ layer: 'ax' });
    expect(res.context.sources.tree).toEqual({ source: 'ax', status: 'complete', reason_code: null });
    expect(res.context.sources.ax_context.status).toBe('complete');
    // 树缺失优先于 DOM 补全失败（冻结优先级第 1 条）
    expect(res.context.page_coverage).toEqual({ ratio: null, percent: null, unmeasurable: 'tree_unavailable', hint: HINT_TREE });
  });

  it('ER8-AX-5 diff 包络不伪造 sources：{tree:null, context:null, diff} 原样（二轮）', async () => {
    const tid = pm.newTab('https://er8ax5.example/');
    const view = pm.tabs.get(tid);
    installAxDebuggerStub(view, rawAxDialog());
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValue({ frames: [], ledger: [], enumeration_status: 'no_frames', frames_enumerated: 0 });
    vi.spyOn(pm, '_readContext').mockResolvedValue({ context: {}, status: 'complete', reason_code: null });

    const first = await pm.getTreeViaAx(tid, { mode: 'diff' });
    expect(first.context && first.context.sources).toBeTruthy(); // 一轮是完整读
    const second = await pm.getTreeViaAx(tid, { mode: 'diff' });
    expect(second.tree).toBeNull();
    expect(second.context).toBeNull(); // 没有 context 对象 → 没有任何 sources 可挂
  });

  // ---------------------------------------------------------------------------
  // D. 帧聚合登记（真 _readOopifFrames：stub mainFrame.framesInSubtree）
  // ---------------------------------------------------------------------------
  it('ER8-FRAME-1 no_frames → 冻结四键 + sidecar 登记 {known:true, text_chars:0}', async () => {
    const tid = pm.newTab('https://er8f1.example/');
    const view = pm.tabs.get(tid);
    view.webContents.mainFrame = { framesInSubtree: [] };
    const r = await pm._readOopifFrames(view, tid);
    expect(Object.keys(r).sort()).toEqual(['enumeration_status', 'frames', 'frames_enumerated', 'ledger']);
    expect(r.enumeration_status).toBe('no_frames');
    expect(pm._frameCoverageByResult.get(r)).toEqual({ known: true, text_chars: 0 });
  });

  it('ER8-FRAME-2 enumeration_failed → sidecar 登记 unknown', async () => {
    const tid = pm.newTab('https://er8f2.example/');
    const view = pm.tabs.get(tid);
    // mainFrame 不存在 → getter 不可用 → 枚举失败
    const r = await pm._readOopifFrames(view, tid);
    expect(r.enumeration_status).toBe('enumeration_failed');
    expect(pm._frameCoverageByResult.get(r)).toEqual({ known: false, text_chars: null });
  });

  it('ER8-FRAME-3 enumerated 全 read（text_only 7+12 字）→ 累计 19（低于门槛也计入）', async () => {
    const tid = pm.newTab('https://er8f3.example/');
    const view = pm.tabs.get(tid);
    view.webContents.mainFrame = {
      framesInSubtree: [
        { name: '', url: 'https://er8f3.example/f1', executeJavaScript: async () => frameTextOnly(7) },
        { name: '', url: 'https://er8f3.example/f2', executeJavaScript: async () => frameTextOnly(12) },
      ],
    };
    const r = await pm._readOopifFrames(view, tid);
    expect(r.enumeration_status).toBe('enumerated');
    expect(r.frames_enumerated).toBe(2);
    expect(r.ledger.map((e) => e.status)).toEqual(['read', 'read']);
    expect(pm._frameCoverageByResult.get(r)).toEqual({ known: true, text_chars: 19 });
  });

  it('ER8-FRAME-4 tagged empty 计零且保持已知', async () => {
    const tid = pm.newTab('https://er8f4.example/');
    const view = pm.tabs.get(tid);
    view.webContents.mainFrame = {
      framesInSubtree: [
        { name: '', url: '', executeJavaScript: async () => frameEmpty() },
        { name: '', url: '', executeJavaScript: async () => frameTextOnly(3) },
      ],
    };
    const r = await pm._readOopifFrames(view, tid);
    expect(r.ledger.map((e) => e.status)).toEqual(['empty', 'read']);
    expect(pm._frameCoverageByResult.get(r)).toEqual({ known: true, text_chars: 3 });
  });

  it('ER8-FRAME-5 failed / 截断 not_attempted → unknown', async () => {
    const tid = pm.newTab('https://er8f5.example/');
    const view = pm.tabs.get(tid);
    // frame-1 快速失败（execution_failed），frame-2 正常 —— 有 failed 就未知
    view.webContents.mainFrame = {
      framesInSubtree: [
        { name: '', url: '', executeJavaScript: async () => { throw new Error('boom'); } },
        { name: '', url: '', executeJavaScript: async () => frameTextOnly(5) },
      ],
    };
    const r1 = await pm._readOopifFrames(view, tid);
    expect(pm._frameCoverageByResult.get(r1)).toEqual({ known: false, text_chars: null });

    // frame-1 命中 per-call deadline → break，frame-2 保持 not_attempted → 未知
    const tid2 = pm.newTab('https://er8f5b.example/');
    const view2 = pm.tabs.get(tid2);
    view2.webContents.mainFrame = {
      framesInSubtree: [
        { name: '', url: '', executeJavaScript: async () => { throw Object.assign(new Error('deadline'), { __deadline: true }); } },
        { name: '', url: '', executeJavaScript: async () => frameTextOnly(5) },
      ],
    };
    const r2 = await pm._readOopifFrames(view2, tid2);
    expect(r2.ledger.map((e) => e.status)).toEqual(['timed_out', 'not_attempted']);
    expect(pm._frameCoverageByResult.get(r2)).toEqual({ known: false, text_chars: null });
  });

  it('ER8-FRAME-6 无效统计的读被分类器挡在 read 之外（invalid_result）→ unknown（绝不按 0）', async () => {
    const tid = pm.newTab('https://er8f6.example/');
    const view = pm.tabs.get(tid);
    view.webContents.mainFrame = {
      framesInSubtree: [
        // DTO 分类器要求 read 携带校验过的非负整数 text_chars —— 负数直接
        // malformed/invalid_result。所以"read 缺统计"在真实通路里不存在；
        // 兜底语义是：不是 read/empty 的终态一律让帧贡献未知。
        { name: '', url: '', executeJavaScript: async () => ({ outcome: 'ok', nodes: [{ id: 'n1', role: 'button', label: '按钮', states: ['focusable'], bounds: {} }], stats: { text_chars: -5 } }) },
      ],
    };
    const r = await pm._readOopifFrames(view, tid);
    expect(r.ledger[0].status).toBe('invalid_result');
    expect(pm._frameCoverageByResult.get(r)).toEqual({ known: false, text_chars: null });
  });

  it('ER8-FRAME-7 旁路：完整摘要 visible_count=0 → 已知零；摘要缺失 / 已合并树 → 未知（不伪造）', async () => {
    // 已知零：完整 DOM 摘要说 visible_count=0
    const tid = pm.newTab('https://er8f7.example/');
    const view = pm.tabs.get(tid);
    const p = pm.getTree(false, tid);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
    emitDom(view, entry[1].id, {
      tree: interactiveTree(),
      context: { modals: [], forms: [], session: {}, auth_wall: null, stats: fullStats(), cross_process_frames: { count: 1, visible_count: 0, suggestion: null } },
    });
    const res = await p;
    expect(res.context.page_coverage.unmeasurable).toBeUndefined(); // 帧分母 = 已知零

    // 摘要缺失（shouldAutoAx=false 但不是零证据）→ 未知
    const tid2 = pm.newTab('https://er8f7b.example/');
    const view2 = pm.tabs.get(tid2);
    const p2 = pm.getTree(false, tid2);
    const e2 = view2.webContents.sent.find(([ch]) => ch === 'ai:extract');
    emitDom(view2, e2[1].id, {
      tree: interactiveTree(),
      context: { modals: [], forms: [], session: {}, auth_wall: null, stats: fullStats() },
    });
    const res2 = await p2;
    expect(res2.context.page_coverage).toMatchObject({ unmeasurable: 'coverage_stats_missing', missing_fields: ['frame_chars'] });

    // frames=[] 本身不是零帧的证据 —— 公开回执里没有任何可反推的 coverage 字段
    expect('frame_coverage' in res2.context).toBe(false);
    expect(JSON.stringify(res2.context.frame_hints || {})).not.toContain('frame_coverage');
  });

  // ---------------------------------------------------------------------------
  // F. ER-008-CORRECTION-01：context-only sources（P2-1）与严格数值（P2-2）
  // ---------------------------------------------------------------------------
  it('ER8-CTX-1 context-only complete：sources 精确形状（tree not_requested + 完整观察集 + merged 恒空）', async () => {
    const tid = pm.newTab('https://er8ctx1.example/');
    const view = pm.tabs.get(tid);
    const supP = pm._readContext(view);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:context');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, {
      id: entry[1].id,
      tree: null,
      context: { url: 'https://er8ctx1.example/', modals: [], forms: [], session: {}, auth_wall: null, stats: fullStats() },
      __read_observation: {
        tree: { status: 'not_requested', reason_code: null },
        dom_context: { status: 'complete', reason_code: null },
      },
    });
    const sup = await supP;
    expect(sup.status).toBe('complete');
    expect(sup.context.read_ok).toBe(true);
    expect(sup.context.read_error).toBeUndefined();
    expect(sup.context.sources).toEqual({
      tree: { source: 'dom', status: 'not_requested', reason_code: null },
      dom_context: {
        status: 'complete', reason_code: null,
        fields: DOM_FIELDS, stats_fields: DOM_STATS,
        merged_fields: [], merged_stats_fields: [],
      },
      ax_context: { status: 'not_requested', reason_code: null, fields: [], stats_fields: [] },
    });
    // 内部 DTO 已剥除
    expect('__read_observation' in sup.context).toBe(false);
  });

  it('ER8-CTX-2 context-only 桥声明失败：dom_context failed + 观察集为空 + 有界 read_error', async () => {
    const tid = pm.newTab('https://er8ctx2.example/');
    const view = pm.tabs.get(tid);
    const supP = pm._readContext(view);
    const entry = view.webContents.sent.find(([ch]) => ch === 'ai:context');
    electronMock.ipcMain.emit('ai:tree', { sender: view.webContents }, {
      id: entry[1].id,
      tree: null,
      context: failureEnvelope(),
      __read_observation: {
        tree: { status: 'not_requested', reason_code: null },
        dom_context: { status: 'failed', reason_code: 'bridge_read_error' },
      },
    });
    const sup = await supP;
    expect(sup.status).toBe('failed');
    expect(sup.context.read_ok).toBe(false);
    expect(sup.context.read_error).toBe('context-read-failed');
    expect(sup.context.sources).toEqual({
      tree: { source: 'dom', status: 'not_requested', reason_code: null },
      dom_context: {
        status: 'failed', reason_code: 'bridge_read_error',
        fields: [], stats_fields: [],
        merged_fields: [], merged_stats_fields: [],
      },
      ax_context: { status: 'not_requested', reason_code: null, fields: [], stats_fields: [] },
    });
  });

  it('ER8-CTX-3 请求级拒绝不伪造 sources：deadline/IPC 按封闭理由码 reject，无响应上下文', async () => {
    const tid = pm.newTab('https://er8ctx3.example/');
    const view = pm.tabs.get(tid);

    const p1 = pm._readContext(view);
    const e1 = view.webContents.sent.find(([ch]) => ch === 'ai:context');
    pm._pendingRequests.get(e1[1].id).reject(Object.assign(new Error('context read timeout'), { reason_code: 'deadline_exceeded' }));
    await expect(p1).rejects.toMatchObject({ reason_code: 'deadline_exceeded' });

    const p2 = pm._readContext(view);
    const e2 = view.webContents.sent.filter(([ch]) => ch === 'ai:context').pop();
    pm._pendingRequests.get(e2[1].id).reject(new Error('ipc boom'));
    await expect(p2).rejects.toMatchObject({ reason_code: 'ipc_error' });
  });

  it('ER8-NUM-1 coverage 四键逐项：null/""/[]/NaN/Infinity 不可测，真 0 有效', async () => {
    const badCases = [
      ['text_chars', null],
      ['same_origin_chars', ''],
      ['shadow_chars', []],
      ['canvases', NaN],
      ['text_chars', Infinity],
    ];
    for (const [key, bad] of badCases) {
      const tid = pm.newTab(`https://er8num1-${key}-${String(bad).replace(/[^a-z]/gi, '') || 'nan'}.example/`);
      const view = pm.tabs.get(tid);
      const p = pm.getTree(false, tid);
      const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
      const stats = fullStats();
      stats[key] = bad; // 非数字观察 ≠ 零
      emitDom(view, entry[1].id, {
        tree: interactiveTree(),
        context: { modals: [], forms: [], session: {}, auth_wall: null, stats, cross_process_frames: { count: 1, visible_count: 0, suggestion: null } },
      });
      const res = await p;
      expect(res.context.page_coverage.unmeasurable).toBe('coverage_stats_missing');
      expect(res.context.page_coverage.missing_fields).toEqual([key]);
      expect(res.context.page_coverage.ratio).toBeNull();
      expect(res.context.page_coverage.percent).toBeNull();
    }

    // 真 0 是有效的观察值（对照）：四键全 0 依旧可测
    const tid0 = pm.newTab('https://er8num1-zero.example/');
    const view0 = pm.tabs.get(tid0);
    const p0 = pm.getTree(false, tid0);
    const e0 = view0.webContents.sent.find(([ch]) => ch === 'ai:extract');
    emitDom(view0, e0[1].id, {
      tree: interactiveTree(),
      context: { modals: [], forms: [], session: {}, auth_wall: null, stats: fullStats(), cross_process_frames: { count: 1, visible_count: 0, suggestion: null } },
    });
    const res0 = await p0;
    expect(res0.context.page_coverage.unmeasurable).toBeUndefined();
    expect(res0.context.page_coverage.percent).not.toBeNull();
  });

  it('ER8-NUM-2 frameCoverage.text_chars 严格数值：非数字 → missing frame_chars；0 有效', async () => {
    const variants = [
      [{ known: true, text_chars: null }, true],
      [{ known: true, text_chars: '7' }, true],
      [{ known: true, text_chars: NaN }, true],
      [{ known: false, text_chars: 5 }, true],
      [{ known: true, text_chars: 0 }, false], // 真 0 有效
    ];
    for (const [sidecar, shouldMiss] of variants) {
      const tid = pm.newTab(`https://er8num2-${sidecar.text_chars}-${sidecar.known}.example/`);
      const view = pm.tabs.get(tid);
      // 自洽 unrepresented text_only read：无 gate record 是该状态唯一合法形态。
      const mockResult = {
        frames: [],
        ledger: [{ ref: 'frame-1', status: 'read', representation: 'text_only', gate_emitted: false, context_status: 'skipped', context_reason_code: 'gate_threshold', elapsed_ms: 1, timeout_ms: 15000 }],
        enumeration_status: 'enumerated',
        frames_enumerated: 1,
      };
      pm._frameCoverageByResult.set(mockResult, sidecar);
      vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(mockResult);
      const p = pm.getTree(false, tid);
      const entry = view.webContents.sent.find(([ch]) => ch === 'ai:extract');
      emitDom(view, entry[1].id, {
        tree: interactiveTree(),
        context: { modals: [], forms: [], session: {}, auth_wall: null, stats: fullStats(), cross_process_frames: { count: 1, visible_count: 1, suggestion: 'x' } },
      });
      const res = await p;
      if (shouldMiss) {
        expect(res.context.page_coverage.unmeasurable).toBe('coverage_stats_missing');
        expect(res.context.page_coverage.missing_fields).toEqual(['frame_chars']);
      } else {
        expect(res.context.page_coverage.unmeasurable).toBeUndefined();
        expect(res.context.page_coverage.ratio).not.toBeNull();
      }
    }
  });

  it('ER8-NUM-3 AX stats 补入：null/""/[]/NaN 不拷、不进 merged_stats_fields；有限数含 0 照拷', async () => {
    const tid = pm.newTab('https://er8num3.example/');
    const view = pm.tabs.get(tid);
    installAxDebuggerStub(view, rawAxDialog());
    const frameResult = { frames: [], ledger: [], enumeration_status: 'no_frames', frames_enumerated: 0 };
    pm._frameCoverageByResult.set(frameResult, { known: true, text_chars: 0 });
    vi.spyOn(pm, '_readOopifFrames').mockResolvedValueOnce(frameResult);
    // DOM stats：三个非数字（null/''/NaN）+ 其余有限数（含 0）
    const mixedStats = {
      inputs: null, buttons: '', links: [], links_without_href: NaN,
      iframes: 0, text_chars: 5, same_origin_chars: 0, shadow_chars: 0, canvases: 0,
    };
    const domCtx = domCtxComplete();
    domCtx.stats = mixedStats;
    vi.spyOn(pm, '_readContext').mockResolvedValueOnce({ context: domCtx, status: 'complete', reason_code: null });

    const res = await pm.getTreeViaAx(tid);
    // 非数字不写入 AX stats
    expect(res.context.stats.inputs).toBeUndefined();
    expect(res.context.stats.buttons).toBeUndefined();
    expect(res.context.stats.links).toBeUndefined();
    expect(res.context.stats.links_without_href).toBeUndefined();
    // 有限数字（含 0）照常拷入
    expect(res.context.stats.iframes).toBe(0);
    expect(res.context.stats.text_chars).toBe(5);
    expect(res.context.stats.same_origin_chars).toBe(0);
    expect(res.context.stats.shadow_chars).toBe(0);
    expect(res.context.stats.canvases).toBe(0);
    // merged_stats_fields 只记实际拷贝的有限数字，保持 canonical 顺序
    expect(res.context.sources.dom_context.merged_stats_fields)
      .toEqual(['iframes', 'text_chars', 'same_origin_chars', 'shadow_chars', 'canvases']);
  });
});

// ---------------------------------------------------------------------------
// G. ER-010A — 动作分支的 handle-preparation 调用路径矩阵（单元层）。
// 证明：click/hover/url-click/type/setContent/clear/paste/upload 在目标解析前
// 各调用一次 _ensureAxHandles(view, tid) 且不传 target；focus/drag/wheel/press
// 零调用；get_value 命中零调用、未命中恰一次。真实 CDP 命令级零命令负对照由
// e2e/er010_measure_inprocess.cjs 承担（真 Electron + 命令包装）。
// ---------------------------------------------------------------------------
describe('ER-010A 动作分支 handle-preparation 调用矩阵', () => {
  // 标准桩：拦住每个分支的下游，保证只有 prep 这一个变量在变。
  function stubBranch(view) {
    view.webContents.debugger.sendCommand = vi.fn(async () => ({}));
    vi.spyOn(pm, '_cdpPointerTarget').mockResolvedValue(null);
    vi.spyOn(pm, '_inputViaCdp').mockResolvedValue(null);
    vi.spyOn(pm, '_pasteViaCdp').mockResolvedValue(null);
    vi.spyOn(pm, '_uploadViaCdp').mockResolvedValue(null);
    vi.spyOn(pm, '_uploadViaFrameJs').mockResolvedValue(null);
    vi.spyOn(pm, '_resolveClickByUrl').mockResolvedValue({ success: false });
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, '_awaitOpenedTab').mockResolvedValue(null);
    vi.spyOn(pm, '_executeViaPreload').mockResolvedValue({ success: false, error: 'Target not found' });
    vi.spyOn(pm, '_actInOwningFrame').mockResolvedValue(null);
    vi.spyOn(pm, '_cdpDrag').mockResolvedValue(null);
    vi.spyOn(pm, '_cdpWheel').mockResolvedValue(null);
    vi.spyOn(pm, '_cdpPress').mockResolvedValue(null);
  }

  const prepTargets = [
    ['click 元素分支', 'click', 'e:1', {}],
    ['hover 与 click 同分支', 'hover', 'e:1', {}],
    ['click + url 定位分支', 'click', 'e:1', { url: 'https://x.example/' }],
    ['type', 'type', 'e:1', { text: 'hi' }],
    ['setContent', 'setContent', 'e:1', { text: 'hi' }],
    ['clear', 'clear', 'e:1', {}],
    ['paste', 'paste', 'e:1', {}],
    // upload 必须先过 shared/upload_gate 的存在性闸门 —— 用仓库里真实存在的小文件
    ['upload', 'upload', 'e:1', { file: new URL('file://' + process.cwd() + '/package.json').pathname }],
  ];

  for (const [name, action, target, params] of prepTargets) {
    it(`ER10A-PM-1 ${name}：_ensureAxHandles 恰一次，参数 (view, tid)，不含 target`, async () => {
      const tid = pm.newTab('https://er10a.example/');
      const view = pm.tabs.get(tid);
      stubBranch(view);
      const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
      await pm._executeActionInner(action, target, params, tid);
      expect(prep).toHaveBeenCalledTimes(1);
      expect(prep.mock.calls[0]).toEqual([view, tid]);
    });
  }

  it('ER10A-PM-2 负对照 focus/drag/wheel/press：_ensureAxHandles 零调用', async () => {
    const tid = pm.newTab('https://er10a2.example/');
    const view = pm.tabs.get(tid);
    stubBranch(view);
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    await pm._executeActionInner('focus', 'e:1', {}, tid);
    await pm._executeActionInner('drag', 'e:1', { from: { x: 1, y: 2 }, to: { x: 3, y: 4 } }, tid);
    await pm._executeActionInner('wheel', 'e:1', { dx: 1, dy: 2 }, tid);
    await pm._executeActionInner('press', 'e:1', { key: 'Enter' }, tid);
    expect(prep).not.toHaveBeenCalled();
  });

  it('ER10A-PM-3 get_value 命中：零 prep；未命中：恰一次 prep 后再读', async () => {
    const tid = pm.newTab('https://er10a3.example/');
    const view = pm.tabs.get(tid);
    stubBranch(view);
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    // 命中：evaluate 第一次就返回值
    vi.spyOn(pm, 'evaluate').mockResolvedValueOnce({ text: 'v1' });
    const hit = await pm._executeActionInner('get_value', 'e:1', {}, tid);
    // 回执字段是 value（valueContract 契约），不是 text
    expect(hit).toMatchObject({ success: true, value: 'v1' });
    expect(prep).not.toHaveBeenCalled();
    // 未命中：第一次 __miss → prep → 第二次仍 miss → not found
    vi.spyOn(pm, 'evaluate').mockResolvedValue({ __miss: true });
    const miss = await pm._executeActionInner('get_value', 'e:999', {}, tid);
    expect(miss.success).toBe(false);
    expect(String(miss.error)).toContain('target_not_found');
    expect(prep).toHaveBeenCalledTimes(1);
    expect(prep.mock.calls[0]).toEqual([view, tid]);
  });
});

// ---------------------------------------------------------------------------
// ER-010B Phase A —— CDP attach 不变量 + 验证过的 Ready + 目标感知快路径。
//
// 判据全部来自修订版 20 提案的 T-ATT / T-PRB / T-UP / T-URL 矩阵：
//   · acked 是 Page 域启用过的唯一证据（fulfillment 写入，身份守卫）；
//   · 一个活 wc 至多一个 entry ⇒ 至多一条在途 Page.enable；
//   · arming 一次机会（失败不盲启）；Ready 失败 → fail-closed（无探针/无 CDP 动作）；
//   · 探针不合格 → 原样 legacy 路线（这是与 fail-closed 不同的另一条语义）；
//   · upload / URL-click / ax- / axf- / 原生 id / 选择器 / get_value / focus 等
//     保持既有行为，绝不进快路径。
// ---------------------------------------------------------------------------

// 方法路由型 sendCommand：按 method 记录并可按 method 定制返回值/行为。
//   handlers[method] = 任意返回值，**原样返回**：
//     Promise            → 在途可控（resolve/reject 由测试掌握）
//     普通对象           → 非 thenable 回执（T-ATT-6）
//     handler 内 throw   → 真·同步 throw（T-ATT-5）
//     缺省               → Promise.resolve({})
function makeRouter(handlers = {}) {
  const calls = [];
  const fn = (method, params) => {
    calls.push({ method, params });
    const h = handlers[method];
    if (!h) return Promise.resolve({});
    if (typeof h !== 'function') return h;
    return h(params, calls);
  };
  return { fn, calls };
}

// 把 CDP 命令记账换到路由（newTab 时抓包已用默认 fake 发过 Network.enable，
// 换桩只影响其后的命令 —— 记账断言从换桩之后起算）。
function installRouter(view, handlers) {
  const router = makeRouter(handlers);
  view.webContents.debugger.sendCommand = router.fn;
  return router;
}

// 测试专用的外科手术：把某 tab 的现役 entry 从三个登记表里整体摘除。
// 先**真实清偿**该 entry 的物理遗留 —— 用同一个 entry.listenerFn 摘掉 message
// 监听、仅当它 own 附件时才 detach —— 绝不留下悬空监听器或被代为 detach 的
// 外部会话；计数器只在清偿完成后归零，为后续"从零起跑"用例提供精确起点
// （清偿是真实的，归零绝不掩盖泄漏）。
function dropEntry(pm, tid) {
  const e = pm._cdpTabs.get(tid);
  if (!e) return;
  const dbg = e.wc.debugger;
  if (e.listenerFn) dbg.removeListener('message', e.listenerFn);
  if (e.ownedAttachment && dbg.attached) {
    dbg.detach();
    e.ownedAttachment = false;
  }
  pm._cdpTabs.delete(tid);
  if (pm._cdpEntriesByWc.get(e.wc) === e) pm._cdpEntriesByWc.delete(e.wc);
  pm._allCdpEntries.delete(e);
  dbg.listeners = [];
  dbg.removeCalls = [];
  dbg.attachCalls = 0;
  dbg.detachCalls = 0;
  dbg.removeThrew = false;
  dbg.attached = false;
}

// —— 探针 DTO 的页内等价性测试（T-PRB）：用最小假 DOM 真求值表达式。 ——
// 只实现表达式实际触碰的 API：querySelector/querySelectorAll/getElementById/
// shadowRoot/getAttribute/isConnected。`[data-ai-id="…"]` 的解析按浏览器语义：
// 值里带引号 → 选择器非法 → 抛 SyntaxError（模拟真实行为）。
function makeEl(tag, attrs = {}, kids = []) {
  return {
    tag, attrs, kids, shadowRoot: null, isConnected: true,
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null; },
  };
}
function makeRoot(elems) {
  // 关键：一个 root 的 querySelectorAll('*') 只覆盖**它自己的树** —— 影子内容
  // 属于各自的 shadowRoot（真浏览器语义：document.querySelectorAll 不含影子内容，
  // 影子内容只能从它自己的 ShadowRoot 上查到）。
  const all = () => {
    const out = [];
    const walk = (l) => { for (const e of l) { out.push(e); walk(e.kids); } };
    walk(elems);
    return out;
  };
  const byAttrSel = (sel) => {
    const m = /^\[data-ai-id="([^"]*)"\]$/.exec(sel);
    if (!m) throw new Error('invalid selector');
    return all().filter((e) => e.attrs['data-ai-id'] === m[1]);
  };
  return {
    elems,
    querySelector: (sel) => byAttrSel(sel)[0] || null,
    querySelectorAll: (sel) => (sel === '*' ? all() : byAttrSel(sel)),
    getElementById: (id) => all().find((e) => e.attrs.id === id) || null,
  };
}
const evalProbe = (doc, id) =>
  Function('document', 'return (' + probeRefExpr(JSON.stringify(id)) + ')')(doc);
const evalLegacy = (doc, id) =>
  Function('document', 'return (' + findRefExpr(JSON.stringify(id)) + ')')(doc);
const ELIGIBLE = (dto) => dto.found === true && dto.count === 1
  && dto.matchedBy === 'data-ai-id' && dto.connected === true;

describe('ER-010B Phase A：CDP 生命周期（T-ATT）', () => {
  const withBudget = async (ms, fn) => {
    const old = process.env.AI_BROWSER_DIALOG_ARM_MS;
    process.env.AI_BROWSER_DIALOG_ARM_MS = String(ms);
    try { await fn(); } finally {
      if (old === undefined) delete process.env.AI_BROWSER_DIALOG_ARM_MS;
      else process.env.AI_BROWSER_DIALOG_ARM_MS = old;
    }
  };

  it('ER10B-PM-1 冷 Ready（T-ATT-1/8/10）：恰一次 attach、一个监听器、一条 Page.enable；acked 有回执；watch 记录按 wc 绑定', async () => {
    const tid = pm.newTab('https://er10b1.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    const router = installRouter(view);
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(true);
    expect(ready.wc).toBe(wc);
    expect(wc.debugger.attachCalls).toBe(1);
    expect(wc.debugger.listeners).toHaveLength(2);
    expect(wc.debugger.listeners.filter((item) => item.event === 'message')).toHaveLength(1);
    expect(wc.debugger.listeners.filter((item) => item.event === 'detach')).toHaveLength(1);
    expect(router.calls.filter((c) => c.method === 'Page.enable')).toHaveLength(1);
    const entry = pm._cdpTabs.get(tid);
    expect(entry.wc).toBe(wc);
    expect(entry.acked.has('Page')).toBe(true);
    expect(entry.pending.has('Page')).toBe(false);
    expect(entry.listenerState).toBe('installed');
    expect(entry.ownedAttachment).toBe(true);
    const rec = pm._dialogWatched.get(tid);
    expect(rec.wc).toBe(wc);
    expect(rec.entry).toBe(entry);
    expect(rec.wcId).toBe(wc.id);
    expect(pm._dialogWatchArming.size).toBe(0); // 结清后不留 arming 记录
  });

  it('ER10B-PM-WATCH-1：非 Page 域 attempt 结清不得删除已确认的 Page dialog watch', async () => {
    const tid = pm.newTab('https://er10b-watch-domain-cleanup.example/');
    const view = pm.tabs.get(tid);
    const router = installRouter(view);
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(true);
    const entry = pm._cdpTabs.get(tid);
    const watch = pm._dialogWatched.get(tid);
    expect(watch).toBeTruthy();
    expect(watch.entry).toBe(entry);

    await pm._ensureAxHandles(view, tid);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(router.calls.some((call) => call.method === 'Accessibility.enable')).toBe(true);
    expect(router.calls.some((call) => call.method === 'DOM.enable')).toBe(true);
    expect(pm._dialogWatched.get(tid)).toBe(watch);
    expect(pm._isDialogWatched(tid, view)).toBe(true);
    const stillReady = await pm._ensurePageReady(tid, view);
    expect(stillReady.ready).toBe(true);
    expect(router.calls.filter((c) => c.method === 'Page.enable')).toHaveLength(1);
  });

  it('ER10B-PM-DETACH-1：debugger 意外 detach 后废弃旧 Ready 账本，并允许下一次独立 Ready 安全重建', async () => {
    const tid = pm.newTab('https://er10b-detach.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    const router = installRouter(view);
    const first = await pm._ensurePageReady(tid, view);
    expect(first.ready).toBe(true);
    const entry = pm._cdpTabs.get(tid);
    const detach = wc.debugger.listeners.find((item) => item.event === 'detach');
    expect(detach).toBeTruthy();

    // Electron debugger emits this when the CDP target/session is detached externally.
    wc.debugger.attached = false;
    detach.fn({}, 'target_closed');

    expect(pm._cdpTabs.has(tid)).toBe(false);
    expect(pm._dialogWatched.has(tid)).toBe(false);
    expect(entry.retired).toBe(true);
    expect(wc.debugger.listeners.some((item) => item.event === 'message')).toBe(false);
    expect(wc.debugger.listeners.some((item) => item.event === 'detach')).toBe(false);

    const second = await pm._ensurePageReady(tid, view);
    expect(second.ready).toBe(true);
    expect(pm._cdpTabs.get(tid)).not.toBe(entry);
    expect(wc.debugger.attachCalls).toBe(2);
    expect(router.calls.filter((call) => call.method === 'Page.enable')).toHaveLength(2);
  });

  it('ER10B-PM-DETACH-3：detach 是 CDP session 终结边界；未结 Page.enable 不得永久阻塞新 session', async () => {
    const tid = pm.newTab('https://er10b-detach-pending.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    let resolveOldEnable;
    let enableCalls = 0;
    installRouter(view, {
      'Page.enable': () => {
        enableCalls++;
        if (enableCalls === 1) return new Promise((resolve) => { resolveOldEnable = resolve; });
        return Promise.resolve({});
      },
    });

    const firstReadyPromise = pm._ensurePageReady(tid, view);
    const oldEntry = pm._cdpTabs.get(tid);
    const detach = wc.debugger.listeners.find((item) => item.event === 'detach');
    expect(oldEntry.pending.has('Page')).toBe(true);
    expect(detach).toBeTruthy();

    wc.debugger.attached = false;
    detach.fn({}, 'target_closed');

    await expect(firstReadyPromise).resolves.toMatchObject({ ready: false });
    expect(pm._cdpTabs.has(tid)).toBe(false);
    expect(pm._cdpEntriesByWc.has(wc)).toBe(false);
    expect(pm._dialogWatchArming.has(tid)).toBe(false);
    expect(oldEntry.pending.size).toBe(0);

    const secondReady = await pm._ensurePageReady(tid, view);
    const newEntry = pm._cdpTabs.get(tid);
    expect(secondReady.ready).toBe(true);
    expect(newEntry).not.toBe(oldEntry);
    expect(enableCalls).toBe(2);

    // The abandoned command can resolve late, but its retired entry cannot claim
    // the new session's Page ACK or replace its ownership.
    resolveOldEnable({});
    await Promise.resolve();
    await Promise.resolve();
    expect(pm._cdpTabs.get(tid)).toBe(newEntry);
    expect(newEntry.acked.has('Page')).toBe(true);
    expect((await pm._ensurePageReady(tid, view)).ready).toBe(true);
  });

  it('ER10B-PM-DETACH-2：旧 entry 的迟到 detach 回调不能退役同一 WebContents 的新 entry', async () => {
    const tid = pm.newTab('https://er10b-stale-detach.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    installRouter(view);
    expect((await pm._ensurePageReady(tid, view)).ready).toBe(true);
    const oldEntry = pm._cdpTabs.get(tid);
    const staleDetach = wc.debugger.listeners.find((item) => item.event === 'detach').fn;

    pm._retireCdpEntry(tid, oldEntry, 'test-replacement');
    expect((await pm._ensurePageReady(tid, view)).ready).toBe(true);
    const current = pm._cdpTabs.get(tid);
    expect(current).not.toBe(oldEntry);

    staleDetach({}, 'target_closed');

    expect(pm._cdpTabs.get(tid)).toBe(current);
    expect(wc.debugger.isAttached()).toBe(true);
    expect((await pm._ensurePageReady(tid, view)).ready).toBe(true);
  });

  it('ER10B-PM-2 warm 复用（T-ATT-13/14/78）：第二次 Ready 零 attach/零监听/零 enable，arming 表干净仍 ready', async () => {
    const tid = pm.newTab('https://er10b2.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    const router = installRouter(view);
    const first = await pm._ensurePageReady(tid, view);
    expect(first.ready).toBe(true);
    const attaches = wc.debugger.attachCalls;
    const enables = router.calls.filter((c) => c.method === 'Page.enable').length;
    const listeners = wc.debugger.listeners.length;
    const second = await pm._ensurePageReady(tid, view);
    expect(second.ready).toBe(true);
    expect(wc.debugger.attachCalls).toBe(attaches);
    expect(wc.debugger.listeners).toHaveLength(listeners);
    expect(router.calls.filter((c) => c.method === 'Page.enable')).toHaveLength(enables);
    expect(pm._dialogWatchArming.size).toBe(0);
    // arming 记录早删了，warm 仍从这里读出真（持久成功态，不是"装没装过"的缓存）。
    expect(pm._isArmingComplete(pm._cdpTabs.get(tid), wc, tid)).toBe(true);
  });

  it('ER10B-PM-3 Page.enable reject（T-ATT-4）：pending/domains/acked/poisoned 全清，ready:false；下一次恰一条新 attempt（arming 一次机会，不盲启）', async () => {
    const tid = pm.newTab('https://er10b3.example/');
    const view = pm.tabs.get(tid);
    const entry0 = pm._cdpTabs.get(tid);
    const router = installRouter(view, { 'Page.enable': () => Promise.reject(new Error('enable rejected')) });
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(false);
    expect(entry0.pending.has('Page')).toBe(false);
    expect(entry0.domains.has('Page')).toBe(false);
    expect(entry0.acked.has('Page')).toBe(false);
    expect(entry0.poisoned.has('Page')).toBe(false);
    expect(pm._dialogWatched.has(tid)).toBe(false);
    // 第二发：允许产生**恰好一条**新 attempt（旧 promise 已结清），但 arming 一次
    // 机会已用掉 —— 仍 ready:false；这条新 attempt 随即被总是 reject 的回执结清。
    const before = router.calls.filter((c) => c.method === 'Page.enable').length;
    const again = await pm._ensurePageReady(tid, view);
    expect(again.ready).toBe(false);
    expect(router.calls.filter((c) => c.method === 'Page.enable').length).toBe(before + 1); // 恰一条新 attempt
    expect(entry0.pending.has('Page')).toBe(false); // 又被 reject 结清
    expect(entry0.acked.has('Page')).toBe(false);
  });

  it('ER10B-PM-4 sendCommand 同步 throw（T-ATT-5/42）：不记任何域账，_ensureCdp 返回 undefined，ready:false', async () => {
    const tid = pm.newTab('https://er10b4.example/');
    const view = pm.tabs.get(tid);
    installRouter(view, { 'Page.enable': () => { throw new Error('sync boom'); } });
    expect(pm._ensureCdp(tid, view, 'Page')).toBeUndefined();
    const entry = pm._cdpTabs.get(tid);
    expect(entry.domains.has('Page')).toBe(false);
    expect(entry.pending.has('Page')).toBe(false);
    expect(entry.acked.has('Page')).toBe(false);
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(false);
  });

  it('ER10B-PM-5 非 thenable 回执（T-ATT-6）：同样不记域账，ready:false', async () => {
    const tid = pm.newTab('https://er10b5.example/');
    const view = pm.tabs.get(tid);
    // 非 async 函数直接返回普通对象 = 非 thenable
    installRouter(view, { 'Page.enable': () => ({ fake: true }) });
    expect(pm._ensureCdp(tid, view, 'Page')).toBeUndefined();
    const entry = pm._cdpTabs.get(tid);
    expect(entry.domains.has('Page')).toBe(false);
    expect(entry.acked.has('Page')).toBe(false);
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(false);
  });

  it('ER10B-PM-6 永不返回（T-ATT-20/21/25）：预算内 ready:false + poisoned + pending 保留；第二条 enable 不发；迟到结清不补 acked；结清后恰一条新 attempt', async () => {
    await withBudget(120, async () => {
      const tid = pm.newTab('https://er10b6.example/');
      const view = pm.tabs.get(tid);
      let resolveEnable;
      installRouter(view, {
        'Page.enable': () => new Promise((res) => { resolveEnable = res; }),
      });
      const t0 = Date.now();
      const ready = await pm._ensurePageReady(tid, view);
      expect(ready.ready).toBe(false);
      expect(Date.now() - t0).toBeLessThan(1200); // 有界，不挂死
      const entry = pm._cdpTabs.get(tid);
      expect(entry.pending.has('Page')).toBe(true);   // 绝不假装取消
      expect(entry.poisoned.has('Page')).toBe(true);  // 被 abandoned 标记
      expect(entry.acked.has('Page')).toBe(false);
      // 预算与结清之间：第二条 enable 绝不发出
      const again = await pm._ensurePageReady(tid, view);
      expect(again.ready).toBe(false);
      expect(again.reason).toBe('page-poisoned');
      const callsSoFar = (c) => c.filter((x) => x.method === 'Page.enable').length;
      const routerCalls = [];
      // 迟到结清：abandoned 的 fulfillment 绝不补写 acked
      resolveEnable({});
      await new Promise((r) => setTimeout(r, 30));
      expect(entry.pending.has('Page')).toBe(false);
      expect(entry.poisoned.has('Page')).toBe(false);
      expect(entry.acked.has('Page')).toBe(false);
      // 结清后：恰一条新 attempt（新的 attemptId），arming 仍一次机会
      const router2 = installRouter(view);
      const third = await pm._ensurePageReady(tid, view);
      // makeRouter() 默认把未处理的 CDP 方法解析为 {}；这里没有 handler，
      // 新的 Page.enable 因此成功，_ensurePageReady() 应返回 ready:true。
      expect(third.ready).toBe(true);
      expect(router2.calls.filter((x) => x.method === 'Page.enable')).toHaveLength(1);
      expect(routerCalls).toEqual([]);
      void callsSoFar;
    });
  });

  it('ER10B-PM-7 并发 Ready 共享同一 attempt（T-ATT-7/15）：一条 Page.enable、一次 attach、一个监听器，双双 ready', async () => {
    const tid = pm.newTab('https://er10b7.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    let resolveEnable;
    const router = installRouter(view, {
      'Page.enable': () => new Promise((res) => { resolveEnable = res; }),
    });
    const p1 = pm._ensurePageReady(tid, view);
    const p2 = pm._ensurePageReady(tid, view);
    await new Promise((r) => setTimeout(r, 20));
    resolveEnable({});
    const [a, b] = await Promise.all([p1, p2]);
    expect(a.ready).toBe(true);
    expect(b.ready).toBe(true);
    expect(wc.debugger.attachCalls).toBe(1);
    expect(wc.debugger.listeners).toHaveLength(2);
    expect(router.calls.filter((c) => c.method === 'Page.enable')).toHaveLength(1);
    expect(wc.debugger.removeCalls).toEqual([]);
  });

  it('ER10B-PM-8 外部调试器占位（T-ATT-9）：attach 抛错 → 无 entry、零 detach、ready:false', async () => {
    const tid = pm.newTab('https://er10b8.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    dropEntry(pm, tid);
    installRouter(view);
    wc.debugger.attachMode = 'throw';
    wc.debugger.attached = true; // 别人挂着的调试器
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(false);
    expect(wc.debugger.detachCalls).toBe(0);   // 绝不 detach 别人的会话
    expect(pm._cdpTabs.has(tid)).toBe(false);
    expect(pm._allCdpEntries.size).toBe(0);
    expect(pm._cdpEntriesByWc.get(wc)).toBeUndefined();
  });

  it('ER10B-PM-9 在途中视图被替换（T-ATT-24/26/27）：旧 entry 退休保留、新 wc 拿新 entry；迟到结清只清 E1；旧记录绝不授权新视图', async () => {
    const tid = pm.newTab('https://er10b9.example/');
    const view = pm.tabs.get(tid);
    const wcA = view.webContents;
    let resolveA;
    const router = installRouter(view, {
      'Page.enable': () => new Promise((res) => { resolveA = res; }),
    });
    const p1 = pm._ensurePageReady(tid, view); // E1 在途
    const e1 = pm._cdpTabs.get(tid);
    const wcB = new electronMock.BrowserView().webContents;
    view.webContents = wcB;
    const readyB = await pm._ensurePageReady(tid, view); // E1 退休保留 → E2 创建
    expect(readyB.ready).toBe(true);
    const e2 = pm._cdpTabs.get(tid);
    expect(e2.wc).toBe(wcB);
    expect(e2.acked.has('Page')).toBe(true);
    expect(pm._dialogWatched.get(tid).wc).toBe(wcB);
    expect(e2.generation).toBeGreaterThan(e1.generation); // 单调代号新于旧 entry
    // E1：退休但 pending 未决 → 保留所有权（不 detach 假装取消）
    resolveA({});
    await p1; // 迟到的 arming 结束（false 或 true 都行 —— 视图已换）
    await new Promise((r) => setTimeout(r, 10));
    // E1 的迟到结清只清它自己：E2 的账面原封不动
    expect(e2.acked.has('Page')).toBe(true);
    expect(e2.pending.has('Page')).toBe(false);
    // E2 的 Page.enable 走 wcB 自带的调试器（不在 wcA 的 router 记账里）：
    // wcA 的 router 上只有 E1 那一条。
    expect(router.calls.filter((c) => c.method === 'Page.enable')).toHaveLength(1);
  });

  it('ER10B-PM-10 wc 销毁（T-ATT-12/75）：监听器摘除、pending 清空、双登记表释放', async () => {
    const tid = pm.newTab('https://er10b10.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    installRouter(view);
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(true);
    wc.close(); // 触发 'destroyed'
    expect(pm._cdpTabs.has(tid)).toBe(false);
    expect(pm._cdpEntriesByWc.get(wc)).toBeUndefined();
    expect(pm._allCdpEntries.size).toBe(0);
    expect(wc.debugger.listeners).toHaveLength(0);
    expect(wc.debugger.removeCalls).toHaveLength(2); // message + detach 均用同一 fn 摘除
  });

  it('ER10B-PM-11 监听器 throw-before + 摘除成功（T-ATT-19）：回滚摘除 → 不发布 entry → 已 own 的附件被 detach → 下次调用重试创建', async () => {
    const tid = pm.newTab('https://er10b11.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    dropEntry(pm, tid);
    installRouter(view);
    wc.debugger.onMode = 'throw-before';
    wc.debugger.removeMode = 'ok';
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(false);
    expect(wc.debugger.listeners).toHaveLength(0);       // 回滚摘除干净
    // 一次 _ensurePageReady 里 _ensureCdp 与 _requestEntryArming 各尝试一次创建
    // （§3A.4(e) 顺序；失败的事务不留任何发布状态），所以这里是两轮回滚。
    expect(wc.debugger.removeCalls).toHaveLength(4);
    expect(wc.debugger.detachCalls).toBe(2);             // 每轮 own 的附件都被 detach
    expect(wc.debugger.attached).toBe(false);
    expect(pm._cdpTabs.has(tid)).toBe(false);
    expect(pm._allCdpEntries.size).toBe(0);
    // 下次调用：整个创建事务重试成功
    wc.debugger.onMode = 'ok';
    const ready2 = await pm._ensurePageReady(tid, view);
    expect(ready2.ready).toBe(true);
    expect(wc.debugger.attachCalls).toBe(3);             // 两轮失败 + 一轮成功
    expect(wc.debugger.detachCalls).toBe(2);             // 现役的这条还在
  });

  it('ER10B-PM-12 partial 注册后抛 + 摘除成功（T-ATT-60）：fn 已入表仍被回滚摘除，无发布、无泄漏', async () => {
    const tid = pm.newTab('https://er10b12.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    dropEntry(pm, tid);
    installRouter(view);
    wc.debugger.onMode = 'partial-then-throw';
    wc.debugger.removeMode = 'ok';
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(false);
    expect(wc.debugger.listeners).toHaveLength(0);  // 先 push 再 throw —— 也必须摘干净
    expect(wc.debugger.removeCalls).toHaveLength(4); // 两轮创建事务各回滚 message + detach
    expect(wc.debugger.removeCalls[0].fn).toBeTypeOf('function');
    expect(wc.debugger.detachCalls).toBe(2);
    expect(pm._allCdpEntries.size).toBe(0);
  });

  it('ER10B-PM-13 partial 注册后抛 + 摘除也失败（T-ATT-35/76）：entry 保留 rollbackPending、留在双登记表、不在 _cdpTabs；close() 用同一 fn 重试成功', async () => {
    const tid = pm.newTab('https://er10b13.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    dropEntry(pm, tid);
    installRouter(view);
    wc.debugger.onMode = 'partial-then-throw';
    wc.debugger.removeMode = 'throw-once';
    // 直接走单次创建事务（_ensureCdp）：一次注册失败 + 一次摘除失败 → 保留。
    // （若走 _ensurePageReady，它的第二步会"还清所有权后重建"，观察不到保留态。）
    expect(pm._ensureCdp(tid, view, 'Page')).toBeUndefined();
    const [entry] = Array.from(pm._allCdpEntries);
    expect(entry).toBeTruthy();
    expect(entry.rollbackPending).toBe(true);
    expect(entry.listenerState).toBe('removalFailed');
    expect(entry.listenerFn).toBeTypeOf('function'); // fn 保留：重试必须用同一个
    expect(pm._cdpTabs.has(tid)).toBe(false);
    expect(pm._cdpEntriesByWc.get(wc)).toBe(entry);
    expect(wc.debugger.listeners).toHaveLength(1);   // 物理监听还在（没摘成）
    expect(wc.debugger.removeCalls).toHaveLength(2);
    // close()：唯一退休事务用同一个 fn 重试摘除 → 成功 → 释放
    pm.close();
    expect(wc.debugger.listeners).toHaveLength(0);
    expect(wc.debugger.removeCalls).toHaveLength(3);
    expect(wc.debugger.removeCalls[2].fn).toBe(wc.debugger.removeCalls[0].fn);
    expect(entry.listenerState).toBe('removed');
    expect(pm._allCdpEntries.size).toBe(0);
    expect(pm._cdpEntriesByWc.get(wc)).toBeUndefined();
  });

  it('ER10B-PM-14 带在途 attempt 的退休（T-ATT-28）：retired-pending 保留所有权、零 detach、同一 wc 拿不到第二个 entry、不发第二条 enable；结清后 finalize 释放', async () => {
    const tid = pm.newTab('https://er10b14.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    let resolveEnable;
    installRouter(view, {
      'Page.enable': () => new Promise((res) => { resolveEnable = res; }),
    });
    const p1 = pm._ensurePageReady(tid, view); // attempt 在途
    const entry = pm._cdpTabs.get(tid);
    const ret = pm._retireCdpEntry(tid, entry, 'idle-teardown');
    expect(ret).toBe('retired-pending');
    expect(entry.retired).toBe(true);
    expect(pm._cdpTabs.has(tid)).toBe(false);
    expect(pm._cdpEntriesByWc.get(wc)).toBe(entry); // 保留（在途未决）
    expect(wc.debugger.detachCalls).toBe(0);        // 绝不把 detach 当取消
    // 同一活 wc 拿不到第二个 entry ⇒ 不可能有第二条 Page.enable
    expect(pm._newCdpEntry(tid, wc, { arm: true })).toBeNull();
    expect(wc.debugger.attachCalls).toBe(1);
    // 结清 → finalize → detach（own 的）→ 双登记表释放；等待方如常拿到失败
    resolveEnable({});
    const ready = await p1;
    expect(ready.ready).toBe(false); // 退休 entry 不许再武装新动作
    await new Promise((r) => setTimeout(r, 10));
    expect(entry.pending.has('Page')).toBe(false);
    expect(wc.debugger.detachCalls).toBe(1);
    expect(pm._cdpEntriesByWc.get(wc)).toBeUndefined();
    expect(pm._allCdpEntries.size).toBe(0);
  });

  it('ER10B-PM-15 closeTab 带在途 attempt（T-ATT-29）：clearPerTab + 退休事务；记账不悬挂', async () => {
    await withBudget(100, async () => {
      const tid = pm.newTab('https://er10b15.example/');
      const view = pm.tabs.get(tid);
      installRouter(view, { 'Page.enable': () => new Promise(() => {}) }); // 永不结清
      const p1 = pm._ensurePageReady(tid, view);
      pm.closeTab(tid);
      expect(pm._cdpTabs.has(tid)).toBe(false);
      expect(pm._dialogWatchArming.has(tid)).toBe(false);
      const res = await p1;
      expect(res.ready).toBe(false);
    });
  });

  it('ER10B-PM-16 close() 带在途 attempt（T-ATT-30/61/62）：_closing 冻结创建、entry 退休、迟到结清只写 retired 的它自己', async () => {
    await withBudget(100, async () => {
      const tid = pm.newTab('https://er10b16.example/');
      const view = pm.tabs.get(tid);
      let resolveEnable;
      installRouter(view, {
        'Page.enable': () => new Promise((res) => { resolveEnable = res; }),
      });
      const p1 = pm._ensurePageReady(tid, view);
      const entry = pm._cdpTabs.get(tid); // close 前先抓住引用（destroyed 会即时释放登记表）
      pm.close();
      expect(pm._closing).toBe(true);
      expect(pm._cdpTabs.has(tid)).toBe(false);
      expect(entry.retired).toBe(true);
      resolveEnable({});
      const res = await p1;
      expect(res.ready).toBe(false);
      await new Promise((r) => setTimeout(r, 10));
      expect(entry.acked.has('Page')).toBe(false); // retired 不补 acked
    });
  });

  it('ER10B-PM-17 _applyIdentity 首建（T-ATT-33）：工厂创建 + 唯一武装；重复调用零副作用', async () => {
    const tid = pm.newTab('https://er10b17.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    dropEntry(pm, tid);
    const router = installRouter(view);
    pm._applyIdentity(tid, view);
    await new Promise((r) => setTimeout(r, 20));
    const entry = pm._cdpTabs.get(tid);
    expect(entry.wc).toBe(wc);
    expect(wc.debugger.attachCalls).toBe(1);
    expect(wc.debugger.listeners).toHaveLength(2);
    expect(router.calls.filter((c) => c.method === 'Page.enable')).toHaveLength(1);
    expect(entry.acked.has('Page')).toBe(true);
    expect(pm._dialogWatched.get(tid).wc).toBe(wc);
    // 第二次：_cdpTabs 已有 → 跳过
    pm._applyIdentity(tid, view);
    await new Promise((r) => setTimeout(r, 20));
    expect(wc.debugger.attachCalls).toBe(1);
    expect(wc.debugger.listeners).toHaveLength(2);
    expect(router.calls.filter((c) => c.method === 'Page.enable')).toHaveLength(1);
  });

  it('ER10B-PM-18 network-first 晋升（T-ATT-34/72/74）：arm:false 入场不武装零 enable；Ready 在位晋升同一 entry；warm 零新命令；同 wc 拒绝第二个 entry', async () => {
    const tid = pm.newTab('https://er10b18.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    dropEntry(pm, tid);
    const router = installRouter(view);
    const e1 = pm._newCdpEntry(tid, wc, { arm: false });
    expect(e1).toBeTruthy();
    expect(e1.armRequested).toBe(false);
    expect(router.calls.filter((c) => c.method === 'Page.enable')).toHaveLength(0);
    expect(pm._dialogWatchArming.size).toBe(0);
    expect(pm._dialogWatched.has(tid)).toBe(false);
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(true);
    expect(pm._cdpTabs.get(tid)).toBe(e1);          // 同一 entry 在位晋升
    expect(e1.armRequested).toBe(true);
    expect(router.calls.filter((c) => c.method === 'Page.enable')).toHaveLength(1);
    // warm：零新命令
    const again = await pm._ensurePageReady(tid, view);
    expect(again.ready).toBe(true);
    expect(router.calls.filter((c) => c.method === 'Page.enable')).toHaveLength(1);
    expect(pm._dialogWatchArming.size).toBe(0);
    // 设计注（§3A.8 step 3）：对"干净"的在役 entry（own 附件、无在途、监听器可摘）
    // 再调 _newCdpEntry 会先显式还清所有权（recovered）再以新 generation 重建 ——
    // 任意瞬间仍至多一个 entry。"同 wc 拒绝第二条"的硬闸只在有保留障碍时生效
    // （在途 pending / 外部 attach / 监听器回滚未证实），分别由 PM-14 / PM-8 / PM-13 覆盖。
  });

  it('ER10B-PM-19 派发闸（T-ATT-71/73/77）：退休后的 entry 收到事件是 no-op，不抛错不写账', async () => {
    const tid = pm.newTab('https://er10b19.example/');
    const view = pm.tabs.get(tid);
    installRouter(view);
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(true);
    const entry = pm._cdpTabs.get(tid);
    const fn = entry.listenerFn;
    const ackedBefore = entry.acked.has('Page');   // 退休前抓账（retirement 本身不清 acked）
    expect(ackedBefore).toBe(true);
    expect(pm._retireCdpEntry(tid, entry, 'idle-teardown')).toBe('disposed');
    expect(() => fn(null, 'Runtime.consoleAPICalled', { args: [] })).not.toThrow();
    expect(() => fn(null, 'Page.javascriptDialogOpening', { message: 'x' })).not.toThrow();
    expect(entry.retired).toBe(true);              // 闸门后：退休 entry 不被事件复活
    expect(pm._cdpTabs.has(tid)).toBe(false);
    expect(pm._dialogWatched.has(tid)).toBe(false);
    expect(entry.acked.has('Page')).toBe(ackedBefore); // 迟到事件不改账面（与退休前一致）
  });
});

describe('ER-010B Phase A：共享探针 DTO（T-PRB）', () => {
  it('ER10B-PRB-1 契约（T-PRB-1/10）：返回自包含表达式字符串；JSON.stringify 传参；DTO 纯 JSON 可序列化且键固定', () => {
    expect(typeof probeRefExpr(JSON.stringify('abc'))).toBe('string');
    const doc = makeRoot([makeEl('div', {}, [makeEl('button', { 'data-ai-id': 'abc' })])]);
    const dto = evalProbe(doc, 'abc');
    expect(Object.keys(dto).sort()).toEqual(['connected', 'count', 'found', 'matchedBy']);
    expect(JSON.parse(JSON.stringify(dto))).toEqual(dto); // 可序列化（绝不带 Element/objectId）
    // 命中等价性：found 与旧解析器同口径
    expect(evalLegacy(doc, 'abc') != null).toBe(dto.found);
  });

  it('ER10B-PRB-2 文档唯一命中（T-PRB-2）：found+count 1+data-ai-id+connected → 资格通过', () => {
    const doc = makeRoot([makeEl('div', {}, [makeEl('button', { 'data-ai-id': 'e:1' })])]);
    const dto = evalProbe(doc, 'e:1');
    expect(dto).toEqual({ found: true, count: 1, matchedBy: 'data-ai-id', connected: true });
    expect(ELIGIBLE(dto)).toBe(true);
    expect(evalLegacy(doc, 'e:1').getAttribute('data-ai-id')).toBe('e:1');
  });

  it('ER10B-PRB-3 影子根唯一命中（T-PRB-3）：可达开放 shadow root 参与计数与解析，资格通过', () => {
    const inner = makeEl('button', { 'data-ai-id': 'e:2' });
    const host = makeEl('bili-comments', {}, [makeEl('div')]);
    host.shadowRoot = makeRoot([inner]);
    const doc = makeRoot([host]);
    const dto = evalProbe(doc, 'e:2');
    expect(dto).toEqual({ found: true, count: 1, matchedBy: 'data-ai-id', connected: true });
    expect(evalLegacy(doc, 'e:2')).toBe(inner);
  });

  it('ER10B-PRB-4 两个影子根同名（T-PRB-4/6）：count 2 → 不合格 → legacy', () => {
    const hostA = makeEl('a-host');
    hostA.shadowRoot = makeRoot([makeEl('button', { 'data-ai-id': 'dup' })]);
    const hostB = makeEl('b-host');
    hostB.shadowRoot = makeRoot([makeEl('button', { 'data-ai-id': 'dup' })]);
    const doc = makeRoot([hostA, hostB]);
    const dto = evalProbe(doc, 'dup');
    expect(dto.found).toBe(true);
    expect(dto.count).toBe(2);
    expect(ELIGIBLE(dto)).toBe(false);
  });

  it('ER10B-PRB-5 文档 + 影子根各一（T-PRB-5）：count 2 → 不合格', () => {
    const host = makeEl('host');
    host.shadowRoot = makeRoot([makeEl('button', { 'data-ai-id': 'dup2' })]);
    const doc = makeRoot([host, makeEl('button', { 'data-ai-id': 'dup2' })]);
    const dto = evalProbe(doc, 'dup2');
    expect(dto.count).toBe(2);
    expect(ELIGIBLE(dto)).toBe(false);
  });

  it('ER10B-PRB-6 嵌套影子多命中（T-PRB-6）：count 3 → 不合格', () => {
    const leaf = makeEl('span', { 'data-ai-id': 'multi' });
    const mid = makeEl('mid');
    mid.shadowRoot = makeRoot([leaf, makeEl('span', { 'data-ai-id': 'multi' })]);
    const outer = makeEl('outer');
    outer.shadowRoot = makeRoot([mid, makeEl('span', { 'data-ai-id': 'multi' })]);
    const doc = makeRoot([outer]);
    const dto = evalProbe(doc, 'multi');
    expect(dto.count).toBe(3);
    expect(dto.found).toBe(true);
    expect(ELIGIBLE(dto)).toBe(false);
  });

  it('ER10B-PRB-7 原生 id 与影子属性同名（T-PRB-7）：found=true、matchedBy=native-id → 资格拒绝；legacy 顺序与旧解析器一致', () => {
    const nativeEl = makeEl('input', { id: 'target' });   // 文档里只有原生 id
    const host = makeEl('host');
    host.shadowRoot = makeRoot([makeEl('button', { id: 'target', 'data-ai-id': 'target' })]);
    const doc = makeRoot([nativeEl, host]);
    const dto = evalProbe(doc, 'target');
    expect(dto.found).toBe(true);
    expect(dto.count).toBe(1);            // 属性匹配只有影子内那一个
    expect(dto.matchedBy).toBe('native-id'); // 解析元素自身不带该属性
    expect(ELIGIBLE(dto)).toBe(false);
    // 旧解析器顺序：文档属性查询未命中 → getElementById 命中文档元素（先于影子下探）
    expect(evalLegacy(doc, 'target')).toBe(nativeEl);
  });

  it('ER10B-PRB-8 含引号 id（T-PRB-8）：选择器抛错的 root 计 0；解析走 getElementById 兜底 → matchedBy=native-id、count 0 → 资格拒绝，全程不抛', () => {
    const el = makeEl('div', { id: 'a"b' });
    const doc = makeRoot([el]);
    const dto = evalProbe(doc, 'a"b');
    expect(dto.found).toBe(true);
    expect(dto.count).toBe(0);
    expect(dto.matchedBy).toBe('native-id');
    expect(ELIGIBLE(dto)).toBe(false);
    expect(evalLegacy(doc, 'a"b')).toBe(el);
  });

  it('ER10B-PRB-9 脱离文档的元素（T-PRB-9）：connected=false → 资格拒绝', () => {
    const el = makeEl('button', { 'data-ai-id': 'ghost' });
    el.isConnected = false;
    const doc = makeRoot([el]);
    const dto = evalProbe(doc, 'ghost');
    expect(dto.found).toBe(true);
    expect(dto.count).toBe(1);
    expect(dto.connected).toBe(false);
    expect(ELIGIBLE(dto)).toBe(false);
  });

  it('ER10B-PRB-10 全部夹具与 findRefExpr 等价（T-PRB-1/10）：found === (legacy != null)；唯一 data-ai-id 命中即 legacy 首匹配', () => {
    const host = makeEl('host');
    host.shadowRoot = makeRoot([makeEl('i', { 'data-ai-id': 's1' })]);
    const doc = makeRoot([
      makeEl('div', {}, [makeEl('b', { 'data-ai-id': 'd1' })]),
      host,
      makeEl('span', { id: 'n1' }),
      makeEl('div', { id: 'q"z' }),
    ]);
    for (const id of ['d1', 's1', 'n1', 'q"z', 'missing']) {
      const dto = evalProbe(doc, id);
      const legacy = evalLegacy(doc, id);
      expect(dto.found).toBe(legacy != null);
      if (dto.matchedBy === 'data-ai-id' && dto.count === 1) {
        expect(legacy.getAttribute('data-ai-id')).toBe(id);
      }
    }
  });
});

describe('ER-010B Phase A：动作分支三态路由（T-ATT + T-PRB + T-UP + T-URL）', () => {
  const PROBE = (id) => probeRefExpr(JSON.stringify(id));

  // 标准桩：与 ER-010A stubBranch 同款 + 记账 router 一起装。
  // stubPointer=false 时不碰 _cdpPointerTarget（快路径用例要跑**真实**的受信指针，
  // 且二次 spyOn 会包住旧 mock，mockRestore 只能还原到 mock 而不是原实现）。
  function stubBranch(view, routerHandlers, stubPointer = true) {
    const router = installRouter(view, routerHandlers || {});
    if (stubPointer) vi.spyOn(pm, '_cdpPointerTarget').mockResolvedValue(null);
    vi.spyOn(pm, '_inputViaCdp').mockResolvedValue(null);
    vi.spyOn(pm, '_pasteViaCdp').mockResolvedValue(null);
    vi.spyOn(pm, '_uploadViaCdp').mockResolvedValue(null);
    vi.spyOn(pm, '_uploadViaFrameJs').mockResolvedValue(null);
    vi.spyOn(pm, '_resolveClickByUrl').mockResolvedValue({ success: false });
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, '_awaitOpenedTab').mockResolvedValue(null);
    vi.spyOn(pm, '_executeViaPreload').mockResolvedValue({ success: false, error: 'Target not found' });
    vi.spyOn(pm, '_actInOwningFrame').mockResolvedValue(null);
    return router;
  }
  const probeCalls = (router, id) =>
    router.calls.filter((c) => c.method === 'Runtime.evaluate' && c.params && c.params.expression === PROBE(id));
  const inputCalls = (router) => router.calls.filter((c) => c.method === 'Input.dispatchMouseEvent');
  const cdpEnables = (router, domain) => router.calls.filter((c) => c.method === domain + '.enable');

  it('ER10B-PM-20 有资格 click 走快路径（T-ATT + T-PRB-2）：零 AX/DOM 准备；恰一条 Page.enable；恰一条探针；3 次 Input；clicked_via=cdp-click', async () => {
    const tid = pm.newTab('https://er10b20.example/');
    const view = pm.tabs.get(tid);
    const prep = vi.spyOn(pm, '_ensureAxHandles');
    const router = stubBranch(view, {
      // 探针：唯一 data-ai-id 命中（其余 Runtime.evaluate 是可见性探针 → 返回 {}）
      'Runtime.evaluate': (params) => {
        if (params && params.expression === PROBE('e:1')) {
          return { result: { value: { found: true, count: 1, matchedBy: 'data-ai-id', connected: true } } };
        }
        return {};
      },
    }, false); // 不桩 pointer：快路径必须跑真实受信指针（见 stubBranch 注）
    vi.spyOn(pm, 'evaluate')
      .mockResolvedValueOnce({ x: 10, y: 10 })   // 中心坐标
      .mockResolvedValueOnce({ status: 'reachable', point: { x: 10, y: 10 } }) // 派发前命中探测
      .mockResolvedValueOnce({ status: 'reachable', point: { x: 10, y: 10 } }); // mouseMoved 后目标仍命中
    const res = await pm._executeActionInner('click', 'e:1', {}, tid);
    expect(res.success).toBe(true);
    expect(res.clicked_via).toBe('cdp-click');
    expect(prep).not.toHaveBeenCalled();                       // 快路径跳过 AX/DOM 准备
    expect(cdpEnables(router, 'Accessibility')).toHaveLength(0);
    expect(cdpEnables(router, 'DOM')).toHaveLength(0);
    expect(cdpEnables(router, 'Page')).toHaveLength(1);        // 恰一条 Page.enable
    expect(probeCalls(router, 'e:1')).toHaveLength(1);         // 恰一条探针
    expect(inputCalls(router).map((c) => c.params.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });

  it('ER10B-PM-21 探针判重复（count 2）→ 原样 legacy（T-PRB-4/9）：恰一次 _ensureAxHandles，无 Input（pointer 桩 null），仍是一条探针', async () => {
    const tid = pm.newTab('https://er10b21.example/');
    const view = pm.tabs.get(tid);
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    const router = stubBranch(view, {
      'Runtime.evaluate': (params) => {
        if (params && params.expression === PROBE('e:1')) {
          return { result: { value: { found: true, count: 2, matchedBy: 'data-ai-id', connected: true } } };
        }
        return {};
      },
    });
    const res = await pm._executeActionInner('click', 'e:1', {}, tid);
    expect(prep).toHaveBeenCalledTimes(1);                     // legacy 准备恰一次
    expect(prep.mock.calls[0]).toEqual([view, tid]);
    expect(probeCalls(router, 'e:1')).toHaveLength(1);         // 探针只跑一次
    expect(inputCalls(router)).toHaveLength(0);
    expect(res.success).toBe(false);                           // pointer null → 受信输入不可用
    expect(res.clicked_via).toBe('none');
    expect(res.click_outcome).toBe('unavailable_before_dispatch');
    expect(pm._executeViaPreload).not.toHaveBeenCalled();
  });

  it('ER10B-PM-22 探针抛错（不确定）→ legacy（§3A.6 区分）：恰一次准备，不 fail-closed', async () => {
    const tid = pm.newTab('https://er10b22.example/');
    const view = pm.tabs.get(tid);
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    const router = stubBranch(view, {
      'Runtime.evaluate': (params) => {
        if (params && params.expression === PROBE('e:1')) throw new Error('probe boom');
        return {};
      },
    });
    await pm._executeActionInner('click', 'e:1', {}, tid);
    expect(prep).toHaveBeenCalledTimes(1);
    expect(probeCalls(router, 'e:1')).toHaveLength(1);
    expect(inputCalls(router)).toHaveLength(0);
  });

  it('ER10B-PM-23 Ready 失败 → fail-closed：零探针、零 Input、零 AX/DOM enable；不走 preload 合成点击', async () => {
    const tid = pm.newTab('https://er10b23.example/');
    const view = pm.tabs.get(tid);
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    const router = stubBranch(view, {
      'Page.enable': () => Promise.reject(new Error('enable rejected')),
    });
    vi.spyOn(pm, '_executeViaPreload').mockResolvedValue({ success: true, clicked_via: 'preload-click' });
    const res = await pm._executeActionInner('click', 'e:1', {}, tid);
    expect(res.success).toBe(false);
    expect(res.clicked_via).toBe('none');
    expect(res.click_outcome).toBe('unavailable_before_dispatch');
    expect(pm._executeViaPreload).not.toHaveBeenCalled();
    expect(prep).not.toHaveBeenCalled();                       // 不做 AX/DOM CDP 准备
    expect(probeCalls(router, 'e:1')).toHaveLength(0);         // 无探针
    expect(inputCalls(router)).toHaveLength(0);                // 无 Input.dispatchMouseEvent
    expect(cdpEnables(router, 'Accessibility')).toHaveLength(0);
    expect(cdpEnables(router, 'DOM')).toHaveLength(0);
    expect(cdpEnables(router, 'Page')).toHaveLength(1);        // 只有一发被拒的 enable
  });

  it('ER10B-PM-24 探针后视图被换 → 探针后复核 fail-closed：有探针、无 Input、不走 preload', async () => {
    const tid = pm.newTab('https://er10b24.example/');
    const view = pm.tabs.get(tid);
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    const wcB = new electronMock.BrowserView().webContents;
    const router = stubBranch(view, {
      'Runtime.evaluate': (params) => {
        if (params && params.expression === PROBE('e:1')) {
          view.webContents = wcB;   // 探针返回前换视图 → 复核必须抓住
          return { result: { value: { found: true, count: 1, matchedBy: 'data-ai-id', connected: true } } };
        }
        return {};
      },
    });
    vi.spyOn(pm, '_executeViaPreload').mockResolvedValue({ success: true, clicked_via: 'preload-click' });
    const res = await pm._executeActionInner('click', 'e:1', {}, tid);
    expect(res).toMatchObject({
      success: false,
      clicked_via: 'none',
      click_outcome: 'unavailable_before_dispatch',
    });
    expect(pm._executeViaPreload).not.toHaveBeenCalled();
    expect(prep).not.toHaveBeenCalled();
    expect(probeCalls(router, 'e:1')).toHaveLength(1);
    expect(inputCalls(router)).toHaveLength(0);
  });

  it('ER10B-PM-25 非资格类目标（ax-/axf-/原生 id）与非资格动作（focus/drag/wheel/press/get_value）永不进闸（T-ATT + 保留行为）', async () => {
    const tid = pm.newTab('https://er10b25.example/');
    const view = pm.tabs.get(tid);
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    const ready = vi.spyOn(pm, '_ensurePageReady');
    stubBranch(view);
    vi.spyOn(pm, 'evaluate').mockResolvedValue({ text: 'v' }); // get_value 读值
    await pm._executeActionInner('click', 'ax-3', {}, tid);
    await pm._executeActionInner('click', 'axf-1-0', {}, tid);
    await pm._executeActionInner('click', 'native-id-7', {}, tid);
    await pm._executeActionInner('type', 'ax-3', { text: 'hi' }, tid);
    await pm._executeActionInner('focus', 'e:1', {}, tid);
    await pm._executeActionInner('get_value', 'e:1', {}, tid);
    expect(ready).not.toHaveBeenCalled();
    expect(prep).toHaveBeenCalledTimes(4);   // click×3 + type×1（focus/get_value 零准备）
  });

  it('ER10B-PM-26 upload 永远 legacy（T-UP-1/2/3/4）：零探针、恰一次准备、走 _uploadViaCdp → 回执带 upload_bytes', async () => {
    const tid = pm.newTab('https://er10b26.example/');
    const view = pm.tabs.get(tid);
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    const router = stubBranch(view);
    vi.spyOn(pm, '_uploadViaCdp').mockResolvedValue({ success: true, uploaded: 'f', size_bytes: 3 });
    const file = process.cwd() + '/package.json';
    const res = await pm._executeActionInner('upload', 'e:1', { file }, tid);
    expect(res).toMatchObject({
      success: true,
      file_selected: true,
      upload_stage: 'input_selected',
      upload_completion: 'unverified',
      selection_method: 'cdp',
    });
    expect(res.uploaded).toBe('f'); // legacy filename field remains compatible
    expect(res.upload_bytes).toBeGreaterThan(0); // upload_bytes 由 upload 分支按真实文件大小计算（保留行为）
    expect(prep).toHaveBeenCalledTimes(1);
    expect(router.calls.filter((c) => c.method === 'Runtime.evaluate' && c.params
      && String(c.params.expression || '').startsWith('(function(id){var f='))).toHaveLength(0); // 零探针
    expect(pm._uploadViaFrameJs).not.toHaveBeenCalled();
  });

  it('ER10B-PM-27 URL-click 只解析链接，再交给统一受信指针派发', async () => {
    const tid = pm.newTab('https://er10b27.example/');
    const view = pm.tabs.get(tid);
    const targetExpr = '(function(){return document.querySelector("a[href]")})()';
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    const router = stubBranch(view);
    vi.spyOn(pm, '_targetAwareGate').mockResolvedValue('legacy');
    vi.spyOn(pm, '_resolveClickByUrl').mockResolvedValue({
      success: true,
      target_expr: targetExpr,
      matched: 'https://x.example/',
    });
    const pointer = vi.spyOn(pm, '_cdpPointerTarget').mockResolvedValue({
      status: 'dispatched',
      clicked_via: 'cdp-click',
    });
    vi.spyOn(pm, '_awaitOpenedTab').mockResolvedValue(null);
    const res = await pm._executeActionInner('click', 'e:1', { url: 'https://x.example/' }, tid);
    expect(res).toMatchObject({ success: true, clicked_via: 'cdp-click', click_outcome: 'dispatched' });
    expect(prep).toHaveBeenCalledTimes(1);
    expect(pointer).toHaveBeenCalledWith(view, 'click', 'e:1', tid, targetExpr);
    expect(probeCalls(router, 'e:1')).toHaveLength(0);
    expect(pm._executeViaPreload).not.toHaveBeenCalled();
  });

  it('ER10B-PM-28 hover 快路径（T-ATT + T-PRB-2）：零准备、1 次 mouseMoved、clicked_via=cdp-hover', async () => {
    const tid = pm.newTab('https://er10b28.example/');
    const view = pm.tabs.get(tid);
    const prep = vi.spyOn(pm, '_ensureAxHandles');
    const router = stubBranch(view, {
      'Runtime.evaluate': (params) => {
        if (params && params.expression === PROBE('e:1')) {
          return { result: { value: { found: true, count: 1, matchedBy: 'data-ai-id', connected: true } } };
        }
        return {};
      },
    }, false); // 不桩 pointer：真实受信指针
    vi.spyOn(pm, 'evaluate').mockResolvedValueOnce({ x: 5, y: 6 }); // 中心坐标（hover 无命中探测）
    const res = await pm._executeActionInner('hover', 'e:1', {}, tid);
    expect(res.success).toBe(true);
    expect(res.clicked_via).toBe('cdp-hover');
    expect(prep).not.toHaveBeenCalled();
    expect(probeCalls(router, 'e:1')).toHaveLength(1);
    expect(inputCalls(router).map((c) => c.params.type)).toEqual(['mouseMoved']);
  });

  it('ER10B-PM-29 六个有资格动作全部走快路径（T-ATT + §3A.6）：Ready 后恰一条探针、零 AX/DOM 准备', async () => {
    const actions = ['click', 'hover', 'type', 'setContent', 'clear', 'paste'];
    for (const action of actions) {
      const tid = pm.newTab('https://er10b29.example/');
      const view = pm.tabs.get(tid);
      const prep = vi.spyOn(pm, '_ensureAxHandles');
      const router = stubBranch(view, {
        'Runtime.evaluate': (params) => {
          if (params && params.expression === PROBE('e:1')) {
            return { result: { value: { found: true, count: 1, matchedBy: 'data-ai-id', connected: true } } };
          }
          return {};
        },
      });
      // 动作本体桩到"成功"：矩阵要证的是闸门行为（恰一探针、零准备），
      // 受信指针/输入命令形状已由 PM-20/PM-28 用真实生产方法证过。
      vi.spyOn(pm, '_cdpPointerTarget').mockResolvedValue(
        action === 'click'
          ? { status: 'dispatched', clicked_via: 'cdp-click' }
          : 'cdp-matrix'
      );
      vi.spyOn(pm, '_inputViaCdp').mockResolvedValue({ success: true, acted_via: 'cdp-input' });
      vi.spyOn(pm, '_pasteViaCdp').mockResolvedValue({ success: true, acted_via: 'cdp-paste' });
      const params = (action === 'type' || action === 'setContent') ? { text: 'hi' } : {};
      const res = await pm._executeActionInner(action, 'e:1', params, tid);
      expect(res.success).toBe(true);
      expect(prep).not.toHaveBeenCalled();
      expect(probeCalls(router, 'e:1')).toHaveLength(1);       // Ready 后恰一条探针
      expect(cdpEnables(router, 'Accessibility')).toHaveLength(0);
      expect(cdpEnables(router, 'DOM')).toHaveLength(0);
      expect(cdpEnables(router, 'Page')).toHaveLength(1);
      pm.closeTab(tid);
    }
  });

  it('ER10B-PM-30 缺失/不确定目标（探针 found:false）与帧内驻留目标 → 原样 legacy（恰一次准备）', async () => {
    const tid = pm.newTab('https://er10b30.example/');
    const view = pm.tabs.get(tid);
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    const router = stubBranch(view, {
      // 顶层文档探针看不到子帧元素：帧内驻留 ref 在顶层文档里 found:false
      // （缺失目标同理）→ 不合格 → 原样 legacy 路线。
      'Runtime.evaluate': (params) => {
        if (params && params.expression === PROBE('e:1')) {
          return { result: { value: { found: false, count: 0, matchedBy: null, connected: false } } };
        }
        return {};
      },
    });
    const res = await pm._executeActionInner('click', 'e:1', {}, tid);
    expect(prep).toHaveBeenCalledTimes(1);
    expect(probeCalls(router, 'e:1')).toHaveLength(1);
    expect(inputCalls(router)).toHaveLength(0);
    expect(res.success).toBe(false); // pointer 桩 null → preload 桩失败
  });

  it('ER10B-PM-31 探针截止 1500ms（er010b_probe）：永不返回 → 超时 = 不确定 → 原样 legacy，绝不发第二条探针', async () => {
    const tid = pm.newTab('https://er10b31.example/');
    const view = pm.tabs.get(tid);
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    const router = stubBranch(view, {
      'Runtime.evaluate': (params) => {
        if (params && params.expression === PROBE('e:1')) return new Promise(() => {}); // 永不返回
        return {};
      },
    });
    const t0 = Date.now();
    await pm._executeActionInner('click', 'e:1', {}, tid);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(1400);  // 独立截止生效（约 1.5s）
    expect(elapsed).toBeLessThan(6000);
    expect(prep).toHaveBeenCalledTimes(1);         // 超时 → legacy（恰一次准备）
    expect(probeCalls(router, 'e:1')).toHaveLength(1); // 恰一条探针，无二探
  });

  it('ER10B-PM-32 选择器目标（click）不是 e: ref → 不进闸、走原样 legacy（T-PRB 保留行为）', async () => {
    const tid = pm.newTab('https://er10b32.example/');
    const view = pm.tabs.get(tid);
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    const ready = vi.spyOn(pm, '_ensurePageReady');
    const router = stubBranch(view);
    // 形状体检只拦"像文案"的目标；'.foo' 这种通过体检的选择器按原生 id 处理，
    // 不是 e: ref → 永不进目标感知闸 → 原样 legacy 路线（一次准备、零探针）。
    const res = await pm._executeActionInner('click', '.some-selector', {}, tid);
    expect(ready).not.toHaveBeenCalled();     // 不进目标感知闸
    expect(prep).toHaveBeenCalledTimes(1);    // 原样 legacy 准备
    expect(probeCalls(router, '.some-selector')).toHaveLength(0);
    expect(cdpEnables(router, 'Page')).toHaveLength(0);
    expect(res.success).toBe(false);          // pointer 桩 null → preload 桩失败
  });
});

// ---------------------------------------------------------------------------
// ER-010B Phase A —— 纠正轮 C 覆盖补全（控制器 Correction Round C）。
// 全部走真实生产方法（_ensurePageReady/_ensureNetworkCapture/_ensureCdp/
// _retireCdpEntry/executeAction/工厂监听器），不 mock Ready、不 stub 生产闸门。
// 命名对照见 RUN-REPORT-01.md 的覆盖矩阵（以断言为准，不以标题为准）。
// ---------------------------------------------------------------------------
describe('ER-010B Phase A：纠正轮 C（T-ATT-12/23/31/34/38/39/41/44/45/46/55/57/59/65/66/67/68/69/70/73/77 + S8）', () => {
  const withBudget = async (ms, fn) => {
    const old = process.env.AI_BROWSER_DIALOG_ARM_MS;
    process.env.AI_BROWSER_DIALOG_ARM_MS = String(ms);
    try { await fn(); } finally {
      if (old === undefined) delete process.env.AI_BROWSER_DIALOG_ARM_MS;
      else process.env.AI_BROWSER_DIALOG_ARM_MS = old;
    }
  };
  const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
  const enables = (router, domain) => router.calls.filter((c) => c.method === domain + '.enable');

  it('ER10B-PM-33 T-ATT-39：isDestroyed() 抛错 = unknown → Ready fail-closed，不 attach/不 detach/不建 entry/不发命令', async () => {
    const tid = pm.newTab('https://er10b39.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    dropEntry(pm, tid);                       // 真实清偿后从零起跑
    const router = installRouter(view);
    const origIsDestroyed = wc.isDestroyed;
    wc.isDestroyed = () => { throw new Error('isDestroyed boom'); };
    try {
      const ready = await pm._ensurePageReady(tid, view);
      expect(ready.ready).toBe(false);
      expect(ready.reason).toBe('wc-unknown');       // 异常被 _wcState 归一，绝未逃逸
      expect(wc.debugger.attachCalls).toBe(0);       // 不 attach
      expect(wc.debugger.detachCalls).toBe(0);       // 不 detach
      expect(pm._cdpTabs.has(tid)).toBe(false);      // 不建新 entry
      expect(pm._allCdpEntries.size).toBe(0);
      expect(router.calls).toHaveLength(0);          // 不发任何 CDP 命令
    } finally {
      wc.isDestroyed = origIsDestroyed;              // 还原，别污染其它用例
    }
  });

  it('ER10B-PM-34 T-ATT-12：Page.enable/arming 在途中销毁 wc → not-ready、零探针零 Input、无伪造 ack、按身份清理', async () => {
    await withBudget(200, async () => {
      const tid = pm.newTab('https://er10b34.example/');
      const view = pm.tabs.get(tid);
      const wc = view.webContents;
      let resolveEnable;
      const router = installRouter(view, {
        'Page.enable': () => new Promise((res) => { resolveEnable = res; }),
      });
      const p1 = pm._ensurePageReady(tid, view);     // arming 在途 + attempt 在途
      const entry = pm._cdpTabs.get(tid);
      expect(entry.pending.has('Page')).toBe(true);
      wc.close();                                    // destroyed → 唯一消费路径
      const res = await p1;
      expect(res.ready).toBe(false);                 // not-ready（预算内有界）
      expect(router.calls.filter((c) => c.method === 'Input.dispatchMouseEvent')).toHaveLength(0);
      expect(router.calls.filter((c) => c.method === 'Runtime.evaluate')).toHaveLength(0);
      expect(pm._cdpTabs.has(tid)).toBe(false);      // 现役指针按身份摘除
      expect(pm._cdpEntriesByWc.get(wc)).toBeUndefined();
      expect(pm._allCdpEntries.size).toBe(0);        // 强登记表释放
      expect(wc.debugger.listeners).toHaveLength(0); // 监听器已摘
      expect(wc.debugger.removeCalls).toHaveLength(2);
      expect(entry.pending.has('Page')).toBe(false); // 在途记账清空
      expect(entry.acked.has('Page')).toBe(false);   // 绝无伪造 ack
      expect(entry.listenerState).toBe('removed');
      resolveEnable({});                             // 迟到结清：登记表已释放 → 不再写账
      await tick(20);
      expect(entry.acked.has('Page')).toBe(false);
    });
  });

  it('ER10B-PM-35 T-ATT-23：超时 → 迟到 rejection；abandoned pending 按身份结清、无 ack、poison 只在结清后解除、retry 安全', async () => {
    await withBudget(100, async () => {
      const tid = pm.newTab('https://er10b35.example/');
      const view = pm.tabs.get(tid);
      let rejectEnable;
      const router = installRouter(view, {
        'Page.enable': () => new Promise((res, rej) => { rejectEnable = rej; }),
      });
      const first = await pm._ensurePageReady(tid, view);
      expect(first.ready).toBe(false);               // 预算内超时
      const entry = pm._cdpTabs.get(tid);
      const attempt = entry.pending.get('Page');
      expect(attempt.abandoned).toBe(true);
      expect(entry.poisoned.has('Page')).toBe(true); // 结清前 poisoned 持续（挡住第二条 enable）
      expect(entry.pending.has('Page')).toBe(true);  // 绝不假装取消
      rejectEnable(new Error('late rejection'));     // 迟到 rejection
      await tick(20);
      expect(entry.pending.has('Page')).toBe(false); // 按身份结清
      expect(entry.domains.has('Page')).toBe(false);
      expect(entry.acked.has('Page')).toBe(false);   // 绝无伪造 ack
      expect(entry.poisoned.has('Page')).toBe(false);// poison 只在结清后解除
      // retry 安全：恰一条新 attempt（arming 一次机会已用掉 → 仍 not-ready，不炸不挂）
      const again = await pm._ensurePageReady(tid, view);
      expect(again.ready).toBe(false);
      expect(enables(router, 'Page')).toHaveLength(2);
    });
  });

  it('ER10B-PM-36 T-ATT-31：旧 wc A 的非 Page（Accessibility）在途 attempt 不阻塞新 wc B 的 Page 周期', async () => {
    const tid = pm.newTab('https://er10b36.example/');
    const view = pm.tabs.get(tid);
    const wcA = view.webContents;
    let resolveAx;
    const router = installRouter(view, {
      'Accessibility.enable': () => new Promise((res) => { resolveAx = res; }),
    });
    void pm._ensureCdp(tid, view, 'Accessibility');   // E1：非 Page 域在途（创建顺带武装 Page）
    const e1 = pm._cdpTabs.get(tid);
    expect(e1.pending.has('Accessibility')).toBe(true);
    const wcB = new electronMock.BrowserView().webContents;
    view.webContents = wcB;
    const readyB = await pm._ensurePageReady(tid, view);
    expect(readyB.ready).toBe(true);                  // B 的 Page 周期不被 A 的非 Page 在途牵连
    const e2 = pm._cdpTabs.get(tid);
    expect(e2.wc).toBe(wcB);
    expect(e2.acked.has('Page')).toBe(true);
    expect(e1.retired).toBe(true);                    // E1 退休保留（Accessibility 未决）
    // A 的迟到结清只清 E1：finalize 释放（detach own 的 A 附件），E2 原封不动
    resolveAx({});
    await tick(20);
    expect(e1.pending.has('Accessibility')).toBe(false);
    expect(e2.pending.has('Page')).toBe(false);
    expect(e2.acked.has('Page')).toBe(true);
    expect(wcA.debugger.detachCalls).toBe(1);         // E1 own 的附件被 finalize 还清
    expect(pm._cdpEntriesByWc.get(wcA)).toBeUndefined();
    // A 从未武装 Page（E1 只承载 Accessibility 在途）；B 的 Page.enable 走 B 自带
    // 调试器，不在 A 的 router 记账里 —— A 侧 Page.enable 计 0 恰是正确事实。
    expect(enables(router, 'Page')).toHaveLength(0);
  });

  it('ER10B-PM-37 T-ATT-38：_cleanupAttempt 清理助手抛错 → cleanupFailed/poisoned，绝不伪造 Ready；故障 entry 拒发新 enable', async () => {
    const tid = pm.newTab('https://er10b37.example/');
    const view = pm.tabs.get(tid);
    let resolveEnable;
    const router = installRouter(view, {
      'Page.enable': () => new Promise((res) => { resolveEnable = res; }),
    });
    const p1 = pm._ensurePageReady(tid, view);        // arming 在途
    const entry = pm._cdpTabs.get(tid);
    const savedWatched = pm._dialogWatched;
    pm._dialogWatched = null;                         // 注入清理助手故障（watch 记录表不可用）
    resolveEnable({});                                // 结清 → _cleanupAttempt 内部抛错 → 兜底分支
    const res = await p1;
    pm._dialogWatched = savedWatched;
    expect(res.ready).toBe(false);                    // 绝无伪造 Ready
    expect(entry.cleanupFailed).toBe(true);
    expect(entry.poisoned.has('Page')).toBe(true);
    expect(pm._ensureCdp(tid, view, 'Page')).toBeUndefined(); // cleanupFailed 拒发
    expect(enables(router, 'Page')).toHaveLength(1);  // 无第二条 enable
  });

  it('ER10B-PM-38 T-ATT-45：真实 unknown→alive 恢复 —— E1 先经历 unknown（retained-unknown、零 detach），恢复后核对 isAttached、同一 fn 摘监听、还清 own 附件再重建；isAttached=false 子例不再 detach', async () => {
    const tid = pm.newTab('https://er10b38.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    const router = installRouter(view);
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(true);
    const e1 = pm._cdpTabs.get(tid);
    const e1fn = e1.listenerFn;
    const attachBefore = wc.debugger.attachCalls;
    const detachBefore = wc.debugger.detachCalls;
    // 步骤 1：制造**真实** unknown 期 —— isDestroyed() 抛错 → _wcState 'unknown'
    const origIsDestroyed = wc.isDestroyed;
    wc.isDestroyed = () => { throw new Error('isDestroyed boom'); };
    try {
      const ret = pm._retireCdpEntry(tid, e1, 'unknown-period');
      expect(ret).toBe('retained-unknown');            // 未知状态下绝不 detach
      expect(e1.retired).toBe(true);
      expect(pm._cdpTabs.has(tid)).toBe(false);
      expect(pm._cdpEntriesByWc.get(wc)).toBe(e1);     // entry 保留（所有权未还清）
      expect(pm._allCdpEntries.has(e1)).toBe(true);
      expect(wc.debugger.detachCalls).toBe(detachBefore); // unknown → 零 detach
    } finally {
      wc.isDestroyed = origIsDestroyed;                // 恢复存活（unknown → alive）
    }
    // 步骤 2：真实 _newCdpEntry 触发恢复 —— 先核对 isAttached、摘 E1 同一 fn、
    // 只 detach E1 own 的附件、释放 E1 登记表，再以更大 generation 重建
    const e2 = pm._newCdpEntry(tid, wc, { arm: true });
    expect(e2).toBeTruthy();
    expect(e2).not.toBe(e1);
    expect(e2.generation).toBeGreaterThan(e1.generation);
    expect(wc.debugger.attachCalls).toBe(attachBefore + 1);      // 恰一次新 attach
    expect(wc.debugger.listeners).toHaveLength(2);               // message + detach 各一个现役监听器
    expect(wc.debugger.removeCalls.findLast((call) => call.event === 'message').fn).toBe(e1fn);
    expect(wc.debugger.detachCalls).toBe(detachBefore + 1);      // 恰一次恢复 detach（E1 own 的）
    expect(pm._cdpEntriesByWc.get(wc)).toBe(e2);
    expect(pm._allCdpEntries.has(e1)).toBe(false);
    expect(pm._cdpTabs.get(tid)).toBe(e2);
    await tick(20);   // 让 E2 的 arming/attempt 结清（在途 pending 会挡住下一次恢复）
    // 步骤 3（独立子例）：isAttached() === false —— 恢复核对后**不再 detach**
    const e2fn = e2.listenerFn;
    wc.debugger.attached = false;
    const e3 = pm._newCdpEntry(tid, wc, { arm: true });
    expect(e3).toBeTruthy();
    expect(wc.debugger.attachCalls).toBe(attachBefore + 2);
    expect(wc.debugger.detachCalls).toBe(detachBefore + 1);      // 没有第二次 detach
    expect(wc.debugger.removeCalls.findLast((call) => call.event === 'message').fn).toBe(e2fn);
    expect(wc.debugger.listeners).toHaveLength(2);
    expect(pm._cdpTabs.get(tid)).toBe(e3);
    void router;
  });

  it('ER10B-PM-39 T-ATT-34/74：真实 _ensureNetworkCapture 建/复用 arm:false entry（零 Page.enable/零 arming），随后真实 _ensurePageReady 在位晋升同一 entry 并 warm 复用', async () => {
    const tid = pm.newTab('https://er10b39n.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    pm.networkMonitor.configure(tid, { enabled: true });  // 经现有 config 面启用抓包
    dropEntry(pm, tid);
    const router = installRouter(view);
    pm._ensureNetworkCapture(tid, view);                  // 真实生产方法（非直调工厂）
    const e1 = pm._cdpTabs.get(tid);
    expect(e1).toBeTruthy();
    expect(e1.wc).toBe(wc);
    expect(e1.armRequested).toBe(false);                  // arm:false：不武装
    expect(enables(router, 'Page')).toHaveLength(0);      // 零 Page.enable
    expect(pm._dialogWatchArming.size).toBe(0);           // 零 arming record
    expect(pm._dialogWatched.has(tid)).toBe(false);
    const genBefore = e1.generation;
    pm._ensureNetworkCapture(tid, view);                  // 复用同一 entry（同活 wc 唯一性）
    expect(pm._cdpTabs.get(tid)).toBe(e1);
    expect(e1.generation).toBe(genBefore);
    const ready = await pm._ensurePageReady(tid, view);   // 真实 Ready → 在位晋升
    expect(ready.ready).toBe(true);
    expect(pm._cdpTabs.get(tid)).toBe(e1);                // 同一 entry 晋升（无新建）
    expect(e1.armRequested).toBe(true);
    expect(enables(router, 'Page')).toHaveLength(1);      // 恰一条
    const again = await pm._ensurePageReady(tid, view);   // warm 复用
    expect(again.ready).toBe(true);
    expect(enables(router, 'Page')).toHaveLength(1);
    expect(pm._dialogWatchArming.size).toBe(0);
  });

  it('ER10B-PM-40 T-ATT-41：executeAction 外沿补装与动作内 _ensurePageReady 共享同一 record/attempt —— 零第二条 Page.enable、预算不重启', async () => {
    await withBudget(300, async () => {
      const tid = pm.newTab('https://er10b40.example/');
      const view = pm.tabs.get(tid);
      let resolveEnable;
      const router = installRouter(view, {
        'Page.enable': () => new Promise((res) => { resolveEnable = res; }),
        'Runtime.evaluate': (params) => {
          if (params && params.expression === probeRefExpr(JSON.stringify('e:1'))) {
            return { result: { value: { found: true, count: 1, matchedBy: 'data-ai-id', connected: true } } };
          }
          return {};
        },
      });
      vi.spyOn(pm, '_cdpPointerTarget').mockResolvedValue({ status: 'dispatched', clicked_via: 'cdp-click' });
      vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
      vi.spyOn(pm, '_awaitOpenedTab').mockResolvedValue(null);
      const p = pm.executeAction('click', 'e:1', {}, tid); // 外沿补装同步起跑
      const rec1 = pm._dialogWatchArming.get(tid);
      expect(rec1).toBeTruthy();                            // 外沿创建的 record
      resolveEnable({});
      const res = await p;
      expect(res.success).toBe(true);
      expect(res.clicked_via).toBe('cdp-click');            // 内沿闸门确实跑了（fast）
      // 同一 attempt/record：若内沿重启了 arming/预算，必然出现第二条 Page.enable
      expect(enables(router, 'Page')).toHaveLength(1);
      expect(pm._dialogWatchArming.size).toBe(0);           // 唯一 record 已结清
      expect(router.calls.filter((c) => c.method === 'Runtime.evaluate'
        && String(c.params?.expression || '').startsWith('(function(id){var f='))).toHaveLength(1); // 恰一条探针
    });
  });

  it('ER10B-PM-41 T-ATT-44/57：A 退休后用 A 的捕获监听器注入对话框与 Network 事件 —— B 的状态零变化、零命令经 B', async () => {
    const tid = pm.newTab('https://er10b41.example/');
    const view = pm.tabs.get(tid);
    installRouter(view);
    const readyA = await pm._ensurePageReady(tid, view);   // E1 armed（A）
    expect(readyA.ready).toBe(true);
    const e1 = pm._cdpTabs.get(tid);
    const aFn = e1.listenerFn;
    const wcB = new electronMock.BrowserView().webContents;
    view.webContents = wcB;
    const routerB = installRouter(view);                   // 换桩到 B 的调试器
    const readyB = await pm._ensurePageReady(tid, view);   // E2 armed（B）
    expect(readyB.ready).toBe(true);
    const e2 = pm._cdpTabs.get(tid);
    expect(e2.wc).toBe(wcB);
    expect(e1.retired).toBe(true);
    const spy = vi.spyOn(pm, '_onCdpMessage');             // 状态变更唯一入口
    const bCallsBefore = routerB.calls.length;
    // A 的监听器注入对话框 / Network 事件：派发闸（身份）全关 → 纯 no-op
    expect(() => aFn(null, 'Page.javascriptDialogOpening', { message: 'legacy-dialog' })).not.toThrow();
    expect(() => aFn(null, 'Network.requestWillBeSent', { requestId: 'r1', request: { url: 'https://x.example/' } })).not.toThrow();
    expect(spy).not.toHaveBeenCalled();                    // B 的对话框/网络状态零变化
    expect(routerB.calls.length).toBe(bCallsBefore);       // 零命令经 B（无 handleJavaScriptDialog 等）
    expect(e2.acked.has('Page')).toBe(true);               // B 的账面原封不动
    expect(e2.pending.has('Page')).toBe(false);
    // 对照：B 自己的监听器照常派发
    e2.listenerFn(null, 'Runtime.consoleAPICalled', { args: [] });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('ER10B-PM-42 T-ATT-46/47/65/66/67：_ensureCdp 非 Page legacy 记账回归 —— 连续/并发去重、首拒后重试、Page 共享 promise', async () => {
    const tid = pm.newTab('https://er10b42.example/');
    const view = pm.tabs.get(tid);
    let resolvePage;
    let resolveDom;
    let axHandler = () => Promise.resolve({});
    const router = installRouter(view, {
      'Page.enable': () => new Promise((res) => { resolvePage = res; }),
      'DOM.enable': () => new Promise((res) => { resolveDom = res; }),
      'Runtime.enable': () => Promise.resolve({}),
      'Accessibility.enable': (...a) => axHandler(...a),
    });
    // T-ATT-46：连续 Runtime enable 不重复
    const r1 = pm._ensureCdp(tid, view, 'Runtime');
    expect(r1 && typeof r1.then === 'function').toBe(true);
    expect(pm._ensureCdp(tid, view, 'Runtime')).toBeUndefined(); // legacy 第二调 undefined
    await r1;
    expect(enables(router, 'Runtime')).toHaveLength(1);
    // T-ATT-47/66：Accessibility 首拒 → 重试成功 → 第三调去重
    axHandler = () => Promise.reject(new Error('ax boom'));
    const a1 = pm._ensureCdp(tid, view, 'Accessibility');
    expect(a1 && typeof a1.then === 'function').toBe(true);
    await tick(15);
    const entry = pm._cdpTabs.get(tid);
    expect(entry.domains.has('Accessibility')).toBe(false);      // 失败撤销记账
    axHandler = () => Promise.resolve({});
    const a2 = pm._ensureCdp(tid, view, 'Accessibility');
    await a2;
    expect(entry.domains.has('Accessibility')).toBe(true);
    expect(pm._ensureCdp(tid, view, 'Accessibility')).toBeUndefined(); // 第三调去重
    expect(enables(router, 'Accessibility')).toHaveLength(2);
    // T-ATT-65：并发非 Page 调用保留 legacy 第二调 undefined（在途）
    const d1 = pm._ensureCdp(tid, view, 'DOM');
    expect(d1 && typeof d1.then === 'function').toBe(true);
    expect(pm._ensureCdp(tid, view, 'DOM')).toBeUndefined();
    resolveDom({});
    await d1;
    expect(enables(router, 'DOM')).toHaveLength(1);
    // 对照（托管域）：Page 并发调用共享同一条 attempt promise
    const p1 = pm._ensureCdp(tid, view, 'Page');
    expect(p1 && typeof p1.then === 'function').toBe(true);
    expect(pm._ensureCdp(tid, view, 'Page')).toBe(p1);           // 同一 promise
    resolvePage({});
    await p1;
    expect(pm._ensureCdp(tid, view, 'Page')).toBeUndefined();    // acked 短路
    expect(enables(router, 'Page')).toHaveLength(1);
  });

  it('ER10B-PM-43 T-ATT-55/59/68/69/70：退役处置 —— 同一 fn 身份、无关监听器保留、已装监听器摘除失败保留记账且闸关闭、重复 retire 不谎称 disposed、destroyed 摘除失败保留', async () => {
    const tid = pm.newTab('https://er10b43.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    const router = installRouter(view);
    void router;
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(true);
    const entry = pm._cdpTabs.get(tid);
    const entryFn = entry.listenerFn;
    const unrelated = () => {};                            // 无关监听器（不属于任何 entry）
    wc.debugger.on('message', unrelated);
    expect(wc.debugger.listeners).toHaveLength(3);
    // T-ATT-68/69：已装监听器的摘除失败 → entry/listenerFn 保留、派发闸关闭
    wc.debugger.removeMode = 'throw-always';               // 持续失败（不是一次性）
    expect(pm._retireCdpEntry(tid, entry, 'x')).toBe('retained-listener');
    expect(entry.listenerFn).toBe(entryFn);                // 同一 fn 保留
    expect(entry.listenerState).toBe('removalFailed');
    expect(entry.listener).toBe(false);                    // 派发闸已关
    expect(pm._cdpEntriesByWc.get(wc)).toBe(entry);        // entry 保留（不假装清干净）
    expect(wc.debugger.listeners).toHaveLength(3);         // message + detach + unrelated 仍在
    expect(() => entryFn(null, 'Runtime.consoleAPICalled', { args: [] })).not.toThrow(); // 闸关：no-op
    // T-ATT-69：重复 retire 绝不在同一 fn 摘除成功前谎称 disposed
    expect(pm._retireCdpEntry(tid, entry, 'x')).toBe('retained-listener');
    // close()：切回 'ok' 后用同一 fn 重试摘除成功 → 只摘 entry 自己的 fn，无关监听器原样保留
    wc.debugger.removeMode = 'ok';
    pm.close();
    expect(entry.listenerState).toBe('removed');
    expect(wc.debugger.listeners).toEqual([{ event: 'message', fn: unrelated }]);
    expect(pm._allCdpEntries.size).toBe(0);
  });

  it('ER10B-PM-46 T-ATT-70：destroyed wc 上摘除失败 → 记账保留（retired/listenerFn/双登记表），绝不释放；重试后完整处置', async () => {
    const tid = pm.newTab('https://er10b46.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    installRouter(view);
    const e = pm._cdpTabs.get(tid);        // 抓包 entry（own 附件、监听器已装）
    expect(e.ownedAttachment).toBe(true);
    wc.debugger.removeMode = 'throw-once';
    wc.close();                            // destroyed → 摘除失败
    expect(e.retired).toBe(true);
    expect(e.listenerFn).toBeTypeOf('function');   // 记账保留：fn 未清
    expect(e.listenerState).toBe('removalFailed');
    expect(pm._cdpEntriesByWc.get(wc)).toBe(e);    // 保留在双登记表
    expect(pm._allCdpEntries.has(e)).toBe(true);
    expect(wc.debugger.listeners).toHaveLength(1); // 物理监听仍在
    wc.debugger.removeMode = 'ok';
    expect(pm._disposeDeadEntry(wc)).toBe('released'); // 重试 → 完整处置
    expect(pm._cdpEntriesByWc.get(wc)).toBeUndefined();
    expect(pm._allCdpEntries.has(e)).toBe(false);
    expect(wc.debugger.listeners).toHaveLength(0);
    expect(e.listenerState).toBe('removed');
  });

  it('ER10B-PM-44 T-ATT-73/77：回调内部异常被隔离并落账；每个独立派发闸条件单独成立（身份其余全匹配）', async () => {
    const tid = pm.newTab('https://er10b44.example/');
    const view = pm.tabs.get(tid);
    installRouter(view);
    const ready = await pm._ensurePageReady(tid, view);
    expect(ready.ready).toBe(true);
    const entry = pm._cdpTabs.get(tid);
    const fn = entry.listenerFn;
    const spy = vi.spyOn(pm, '_onCdpMessage');
    fn(null, 'Runtime.consoleAPICalled', { args: [] });
    expect(spy).toHaveBeenCalledTimes(1);                  // 基线：闸全开 → 派发
    // T-ATT-77：三个独立闸条件（identity 全匹配，仅单个条件被破坏）
    entry.listener = false;
    fn(null, 'Runtime.consoleAPICalled', { args: [] });
    expect(spy).toHaveBeenCalledTimes(1);                  // listener=false → 丢弃
    entry.listener = true;
    entry.listenerState = 'removalPending';
    fn(null, 'Runtime.consoleAPICalled', { args: [] });
    expect(spy).toHaveBeenCalledTimes(1);                  // listenerState≠installed → 丢弃
    entry.listenerState = 'installed';
    entry.rollbackPending = true;
    fn(null, 'Runtime.consoleAPICalled', { args: [] });
    expect(spy).toHaveBeenCalledTimes(1);                  // rollbackPending → 丢弃
    entry.rollbackPending = false;
    // T-ATT-73（D3/E1）：`_wcState` 自身抛错 —— 与 C1 的"wc.isDestroyed() 抛错被
    // _wcState 捕获归一 unknown"不同，这里是 _wcState 这个函数本身抛错：回调隔离层
    // 必须兜住，绝不逃进 EventEmitter，并落账 cdp_listener_callback_failed。
    // E1：以**精确增量**断言落账 —— 聚合计数（>=）可能被 _getView/_onCdpMessage
    // 子例满足而掩盖本子例没落账的情况，逐例 delta 才是证据。
    const callbackFailsBefore = recentErrors(50, 'cdp_listener_callback_failed').items.length;
    const origWcState = pm._wcState;
    pm._wcState = () => { throw new Error('wcState boom'); };
    try {
      expect(() => fn(null, 'Runtime.consoleAPICalled', { args: [] })).not.toThrow();
      expect(spy).toHaveBeenCalledTimes(1);              // 异常事件被丢弃
      expect(recentErrors(50, 'cdp_listener_callback_failed').items.length)
        .toBe(callbackFailsBefore + 1);                  // 本子例恰落账一条
    } finally {
      pm._wcState = origWcState;
    }
    // T-ATT-73：回调内部异常（_getView / _onCdpMessage 抛）被隔离、不逃进 EventEmitter、落账
    const origGetView = pm._getView;
    pm._getView = () => { throw new Error('getView boom'); };
    expect(() => fn(null, 'Runtime.consoleAPICalled', { args: [] })).not.toThrow();
    pm._getView = origGetView;
    expect(recentErrors(50, 'cdp_listener_callback_failed').items.length)
      .toBe(callbackFailsBefore + 2);                    // _getView 子例再落账一条
    const origMsg = pm._onCdpMessage;
    pm._onCdpMessage = () => { throw new Error('msg boom'); };
    expect(() => fn(null, 'Runtime.consoleAPICalled', { args: [] })).not.toThrow();
    pm._onCdpMessage = origMsg;
    expect(recentErrors(50, 'cdp_listener_callback_failed').items.length)
      .toBe(callbackFailsBefore + 3);                    // 三个抛错子例合计恰好 +3
    // 闸恢复后派发照常（正常派发不落账，计数保持 +3）
    fn(null, 'Runtime.consoleAPICalled', { args: [] });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(recentErrors(50, 'cdp_listener_callback_failed').items.length)
      .toBe(callbackFailsBefore + 3);
  });

  it('ER10B-PM-45（单元层，不声称完整 S8）：重复 e: 路线 → legacy _ensureAxHandles 准备 → 真实受信指针内嵌生产 findRefExpr（解析表达式逐字断言）；非 e 权威目标保持零探针 legacy 路线', async () => {
    const tid = pm.newTab('https://er10b45.example/');
    const view = pm.tabs.get(tid);
    const PROBE_EXPR = probeRefExpr(JSON.stringify('e:1'));
    const LEGACY_EXPR = findRefExpr(JSON.stringify('e:1'));
    const seq = [];                                   // 事件顺序：probe/prep/eval/input
    const router = installRouter(view, {
      'Runtime.evaluate': (params) => {
        if (params && params.expression === PROBE_EXPR) {
          seq.push('probe');
          return { result: { value: { found: true, count: 2, matchedBy: 'data-ai-id', connected: true } } };
        }
        return {};
      },
      'Input.dispatchMouseEvent': () => { seq.push('input'); return {}; },
    });
    // 不桩 _cdpPointerTarget：legacy 路线必须跑**真实**受信指针（内嵌旧解析器）
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockImplementation(async () => {
      seq.push('prep');
      return {};
    });
    const evalSpy = vi.spyOn(pm, 'evaluate').mockImplementation((expr) => {
      seq.push('eval');
      const s = String(expr);
      if (s.includes('elementFromPoint')) return Promise.resolve({ status: 'reachable', point: { x: 10, y: 10 } });  // 命中探测
      return Promise.resolve({ x: 10, y: 10 });                          // 中心定位（含 legacy 解析器）
    });
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, '_awaitOpenedTab').mockResolvedValue(null);
    const res = await pm._executeActionInner('click', 'e:1', {}, tid);
    expect(res.success).toBe(true);
    expect(res.clicked_via).toBe('cdp-click');        // 真实 legacy 受信指针全程跑通
    expect(prep).toHaveBeenCalledTimes(1);            // 原样 legacy 准备（恰一次）
    expect(prep.mock.calls[0]).toEqual([view, tid]);
    // 探针恰一次，且探针侧绝不选候选（count 2 → 不可能产出快路径）
    expect(seq.filter((s) => s === 'probe')).toHaveLength(1);
    // 解析证明：legacy 指针的中心定位表达式逐字包含生产 findRefExpr 的输出
    expect(evalSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(String(evalSpy.mock.calls[0][0])).toContain(LEGACY_EXPR);
    // 顺序：探针 → legacy 准备 → legacy 解析求值 → 受信输入（快路径动作零次）
    expect(seq[0]).toBe('probe');
    expect(seq.indexOf('prep')).toBeGreaterThan(seq.indexOf('probe'));
    expect(seq.indexOf('eval')).toBeGreaterThan(seq.indexOf('prep'));
    expect(seq.indexOf('input')).toBeGreaterThan(seq.indexOf('eval'));
    // 非 e 权威目标（ax-9）：不进闸、零探针、仍走原样 legacy 准备。
    // E2：第二动作**独立桩** —— 第一动作的坐标/命中成功不得外溢。
    // 坐标求值返回 null → 真实 _cdpPointerTarget 明确返回 target_missing，
    // 不得再调用 preload 合成点击。
    evalSpy.mockImplementation((expr) => {
      seq.push('eval');
      const s = String(expr);
      if (s.includes('elementFromPoint')) return Promise.resolve(true);
      return Promise.resolve(null);                      // ax-9 坐标解析失败 → pointer null
    });
    const preload = vi.spyOn(pm, '_executeViaPreload')
      .mockResolvedValue({ success: false, error: 'preload-fallback-forbidden' });
    const res2 = await pm._executeActionInner('click', 'ax-9', {}, tid);
    expect(prep).toHaveBeenCalledTimes(2);               // legacy 准备恰又一次
    expect(router.calls.filter((c) => c.method === 'Runtime.evaluate'
      && String(c.params?.expression || '').includes(probeRefExpr(JSON.stringify('ax-9'))))).toHaveLength(0);
    expect(seq.filter((s) => s === 'probe')).toHaveLength(1); // 零新探针（仍是第一动作那一条）
    expect(res2).toMatchObject({ success: false, click_outcome: 'target_missing' });
    expect(res2.error).toMatch(/target_not_found/);
    expect(preload).not.toHaveBeenCalled();
  });

  it('ER10B-PM-47 T-ATT-39（探针后转 unknown）：Ready 通过 → 探针返回合格 DTO 的同时 wc 转 unknown → 动作 fail-closed（恰一探针、零准备、零 Input/CDP 动作、绝不 cdp-click）', async () => {
    const tid = pm.newTab('https://er10b47.example/');
    const view = pm.tabs.get(tid);
    const wc = view.webContents;
    const origIsDestroyed = wc.isDestroyed;
    let probeCount = 0;
    const router = installRouter(view, {
      'Runtime.evaluate': (params) => {
        if (params && params.expression === probeRefExpr(JSON.stringify('e:1'))) {
          probeCount += 1;
          // 探针返回**合格** DTO 的同时，被捕获的 wc 变为 unknown（isDestroyed 抛错）
          wc.isDestroyed = () => { throw new Error('isDestroyed boom'); };
          return { result: { value: { found: true, count: 1, matchedBy: 'data-ai-id', connected: true } } };
        }
        return {};
      },
    });
    const prep = vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    vi.spyOn(pm, '_cdpPointerTarget').mockResolvedValue({ status: 'dispatched', clicked_via: 'cdp-click' }); // 若被调用即测试失败
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, '_executeViaPreload').mockResolvedValue({ success: true, clicked_via: 'preload-click' });
    try {
      const res = await pm._executeActionInner('click', 'e:1', {}, tid);
      // 探针后复核：unknown → fail-closed（不降级 legacy）
      expect(probeCount).toBe(1);                     // 恰一探针（unknown 发生在探针之后）
      expect(prep).not.toHaveBeenCalled();            // 零 AX/DOM 准备
      expect(router.calls.filter((c) => c.method === 'Input.dispatchMouseEvent')).toHaveLength(0);
      expect(router.calls.filter((c) => c.method === 'Accessibility.enable')).toHaveLength(0);
      expect(router.calls.filter((c) => c.method === 'DOM.enable')).toHaveLength(0);
      expect(res).toMatchObject({
        success: false,
        clicked_via: 'none',
        click_outcome: 'unavailable_before_dispatch',
      });
      expect(pm._executeViaPreload).not.toHaveBeenCalled();
    } finally {
      wc.isDestroyed = origIsDestroyed;               // 还原 fake
    }
  });
});


// ---------------------------------------------------------------------------
// Click dispatch contract: no synthetic fallback after any failed/uncertain
// trusted-input path. URL matching is target resolution only, never execution.
// ---------------------------------------------------------------------------
describe('click dispatch contract — trusted input only', () => {
  function tab() {
    const tid = pm.newTab('https://click-contract.example/');
    return { tid, view: pm.tabs.get(tid) };
  }

  function denyPreload(tid) {
    const fallback = vi.spyOn(pm, '_executeViaPreload')
      .mockResolvedValue({ success: true, clicked_via: 'preload-click' });
    return fallback;
  }

  it('closed target-aware gate preserves the exact Page Ready reason without dispatching any input', async () => {
    const { tid } = tab();
    vi.spyOn(pm, '_ensurePageReady').mockResolvedValue({ ready: false, reason: 'dialog-not-watched' });
    const preload = denyPreload(tid);
    const prep = vi.spyOn(pm, '_ensureAxHandles');
    const pointer = vi.spyOn(pm, '_cdpPointerTarget');

    const result = await pm._executeActionInner('click', 'e:button-1', {}, tid);

    expect(result).toMatchObject({
      success: false,
      clicked_via: 'none',
      click_outcome: 'unavailable_before_dispatch',
      readiness_reason: 'dialog-not-watched',
    });
    expect(preload).not.toHaveBeenCalled();
    expect(prep).not.toHaveBeenCalled();
    expect(pointer).not.toHaveBeenCalled();
  });

  it('closed target-aware gate is terminal and never invokes preload click', async () => {
    const { tid } = tab();
    vi.spyOn(pm, '_targetAwareGate').mockResolvedValue('closed');
    const preload = denyPreload(tid);

    const result = await pm._executeActionInner('click', 'e:button-1', {}, tid);

    expect(result).toMatchObject({
      success: false,
      clicked_via: 'none',
      click_outcome: 'unavailable_before_dispatch',
    });
    expect(preload).not.toHaveBeenCalled();
  });

  it('a hit-test block is terminal and never invokes preload click', async () => {
    const { tid } = tab();
    vi.spyOn(pm, '_targetAwareGate').mockResolvedValue('legacy');
    vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    vi.spyOn(pm, '_cdpPointerTarget').mockResolvedValue({
      status: 'blocked',
      reason: 'hit_test_miss',
    });
    const preload = denyPreload(tid);

    const result = await pm._executeActionInner('click', 'e:button-1', {}, tid);

    expect(result).toMatchObject({
      success: false,
      clicked_via: 'none',
      click_outcome: 'blocked',
    });
    expect(preload).not.toHaveBeenCalled();
  });

  it('a missing target is terminal and never invokes preload click', async () => {
    const { tid } = tab();
    vi.spyOn(pm, '_targetAwareGate').mockResolvedValue('legacy');
    vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    vi.spyOn(pm, '_cdpPointerTarget').mockResolvedValue({
      status: 'target_missing',
      reason: 'target_not_found',
    });
    const preload = denyPreload(tid);

    const result = await pm._executeActionInner('click', 'e:button-1', {}, tid);

    expect(result).toMatchObject({
      success: false,
      clicked_via: 'none',
      click_outcome: 'target_missing',
    });
    expect(preload).not.toHaveBeenCalled();
  });

  it('partial/unknown pointer dispatch is terminal and never invokes a second click', async () => {
    const { tid } = tab();
    vi.spyOn(pm, '_targetAwareGate').mockResolvedValue('legacy');
    vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    vi.spyOn(pm, '_cdpPointerTarget').mockResolvedValue({
      status: 'partial_or_unknown',
      reason: 'mouseReleased_rejected',
    });
    const preload = denyPreload(tid);

    const result = await pm._executeActionInner('click', 'e:button-1', {}, tid);

    expect(result).toMatchObject({
      success: false,
      clicked_via: 'unknown',
      click_outcome: 'partial_or_unknown',
      retry: 'verify_first',
    });
    expect(preload).not.toHaveBeenCalled();
  });

  it('URL matching resolves a target then delegates the actual click to the trusted pointer path', async () => {
    const { tid } = tab();
    const targetExpr = '(function(){return document.querySelector("a[href]")})()';
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, '_targetAwareGate').mockResolvedValue('legacy');
    vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    const resolve = vi.spyOn(pm, '_resolveClickByUrl').mockResolvedValue({
      success: true,
      target_expr: targetExpr,
      matched: 'https://x.example/',
    });
    const pointer = vi.spyOn(pm, '_cdpPointerTarget').mockResolvedValue({
      status: 'dispatched',
      clicked_via: 'cdp-click',
    });
    vi.spyOn(pm, '_awaitOpenedTab').mockResolvedValue(null);
    const preload = denyPreload(tid);

    const result = await pm._executeActionInner(
      'click',
      'e:card-1',
      { url: 'https://x.example/' },
      tid
    );

    expect(resolve).toHaveBeenCalledOnce();
    expect(pointer).toHaveBeenCalledWith(
      pm.tabs.get(tid),
      'click',
      'e:card-1',
      tid,
      targetExpr
    );
    expect(result).toMatchObject({
      success: true,
      clicked_via: 'cdp-click',
      click_outcome: 'dispatched',
      matched: 'https://x.example/',
    });
    expect(preload).not.toHaveBeenCalled();
  });

  it('URL miss/ambiguity fails without invoking pointer or preload', async () => {
    const { tid } = tab();
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, '_resolveClickByUrl').mockResolvedValue({
      success: false,
      error: 'url_target_ambiguous',
    });
    const pointer = vi.spyOn(pm, '_cdpPointerTarget');
    const preload = denyPreload(tid);

    const result = await pm._executeActionInner(
      'click',
      'e:card-1',
      { url: 'https://x.example/' },
      tid
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe('url_target_ambiguous');
    expect(pointer).not.toHaveBeenCalled();
    expect(preload).not.toHaveBeenCalled();
  });

  it('a mouseReleased rejection after mousePressed is unknown and never dispatches preload', async () => {
    const { tid, view } = tab();
    const sent = [];
    view.webContents.debugger.sendCommand = vi.fn(async (method, params) => {
      sent.push({ method, params });
      if (params.type === 'mouseReleased') throw new Error('ack lost after release');
      return {};
    });
    vi.spyOn(pm, '_targetAwareGate').mockResolvedValue('legacy');
    vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, 'evaluate')
      .mockResolvedValueOnce({ x: 20, y: 30 })
      .mockResolvedValueOnce({ status: 'reachable', point: { x: 20, y: 30 } }) // pre-move hit test
      .mockResolvedValueOnce({ status: 'reachable', point: { x: 20, y: 30 } }); // post-move hit test
    const preload = denyPreload(tid);

    const result = await pm._executeActionInner('click', 'ax-1', {}, tid);

    expect(sent.filter((row) => row.method === 'Input.dispatchMouseEvent').map((row) => row.params.type))
      .toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(result).toMatchObject({
      success: false,
      click_outcome: 'partial_or_unknown',
      retry: 'verify_first',
    });
    expect(preload).not.toHaveBeenCalled();
  });
});


describe('click target identity fence', () => {
  function tab() {
    const tid = pm.newTab('https://identity-fence.example/');
    return { tid, view: pm.tabs.get(tid) };
  }

  it('does not dispatch old-page coordinates into a replacement webContents', async () => {
    const { tid, view } = tab();
    const originalWc = view.webContents;
    const originalSend = vi.fn(async () => ({}));
    originalWc.debugger.sendCommand = originalSend;
    const replacementWc = new electronMock.BrowserView().webContents;
    const replacementSend = vi.fn(async () => ({}));
    replacementWc.debugger.sendCommand = replacementSend;

    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, 'evaluate')
      .mockResolvedValueOnce({ x: 20, y: 30 })
      .mockImplementationOnce(async () => {
        view.webContents = replacementWc;
        return true;
      });

    const result = await pm._cdpPointerTarget(view, 'click', 'ax-1', tid);

    expect(result).toMatchObject({
      status: 'unavailable_before_dispatch',
    });
    expect(result.reason).toMatch(/view identity changed/);
    expect(originalSend).not.toHaveBeenCalled();
    expect(replacementSend).not.toHaveBeenCalled();
  });
});


describe('URL click resolver — resolution only', () => {
  it('returns a unique target expression without invoking focus/click', async () => {
    const tid = pm.newTab('https://url-resolver.example/');
    const view = pm.tabs.get(tid);
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    const evaluate = vi.spyOn(pm, '_evaluateViaCdp').mockResolvedValue({
      found: true,
      ties: 1,
      matched: 'https://target.example/path',
    });

    const result = await pm._resolveClickByUrl(
      view,
      'e:card-1',
      'https://target.example/path',
      tid
    );

    expect(result).toMatchObject({
      success: true,
      matched: 'https://target.example/path',
    });
    expect(result.target_expr).toContain('ties===1?best:null');
    expect(result.target_expr).toContain('shadowRoot');
    const resolverExpr = evaluate.mock.calls[0][1];
    expect(resolverExpr).toContain('found:ties===1');
    expect(resolverExpr).not.toMatch(/\.click\s*\(/);
    expect(resolverExpr).not.toMatch(/\.focus\s*\(/);
  });

  it('rejects equally ranked matching links instead of choosing DOM order', async () => {
    const tid = pm.newTab('https://url-resolver-ambiguous.example/');
    const view = pm.tabs.get(tid);
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, '_evaluateViaCdp').mockResolvedValue({
      found: false,
      ties: 2,
      matched: 'https://target.example/path',
    });

    const result = await pm._resolveClickByUrl(
      view,
      'e:card-1',
      'https://target.example/path',
      tid
    );

    expect(result).toMatchObject({ success: false });
    expect(result.error).toMatch(/url_target_ambiguous/);
    expect(result.target_expr).toBeUndefined();
  });
});

describe('pointer hit test — blocked target emits no input', () => {
  it('returns blocked when another element owns the point and dispatches zero mouse events', async () => {
    const tid = pm.newTab('https://hit-blocked.example/');
    const view = pm.tabs.get(tid);
    const send = vi.fn(async () => ({}));
    view.webContents.debugger.sendCommand = send;
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    const hitTest = {
      status: 'occluded',
      point: { x: 10, y: 20 },
      target: { data_ai_id: 'ax-target', tag: 'BUTTON' },
      hit: { tag: 'DIV', class_name: 'modal-mask' },
      blocker: { tag: 'DIV', class_name: 'modal-mask' },
    };
    vi.spyOn(pm, 'evaluate')
      .mockResolvedValueOnce({ x: 10, y: 20 })
      .mockResolvedValueOnce(hitTest);

    const result = await pm._cdpPointerTarget(view, 'click', 'ax-target', tid);

    expect(result).toMatchObject({ status: 'blocked', hit_test: hitTest });
    expect(send).not.toHaveBeenCalled();
  });

  it('rechecks after mouseMoved and returns the new blocker without mousePressed', async () => {
    const tid = pm.newTab('https://hit-after-move.example/');
    const view = pm.tabs.get(tid);
    const send = vi.fn(async () => ({}));
    view.webContents.debugger.sendCommand = send;
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    const afterMove = { status: 'occluded', point: { x: 10, y: 20 }, hit: { tag: 'DIV', class_name: 'hover-overlay' }, blocker: { tag: 'DIV', class_name: 'hover-overlay' } };
    vi.spyOn(pm, 'evaluate')
      .mockResolvedValueOnce({ x: 10, y: 20 })
      .mockResolvedValueOnce({ status: 'reachable', point: { x: 10, y: 20 } })
      .mockResolvedValueOnce(afterMove);

    const result = await pm._cdpPointerTarget(view, 'click', 'ax-target', tid);

    expect(result).toMatchObject({ status: 'partial_or_unknown', hit_test: afterMove });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1].type).toBe('mouseMoved');
    expect(send.mock.calls.some(([, params]) => params.type === 'mousePressed' || params.type === 'mouseReleased')).toBe(false);
  });
});



describe('PageManager page observation guard', () => {
  function observationFixture() {
    const tid = pm.newTab('https://observation-guard.example/');
    const view = pm.tabs.get(tid);
    const state = pageObservation.createState({ tabId: tid, webContents: view.webContents, initialDocumentEpoch: 1, watcherReady: true });
    pm._observationStates.set(tid, state);
    const tree = {
      id: 'root', role: 'root', children: [
        { id: 'e:main', role: 'main', children: [
          { id: 'e:continue', role: 'button', label: 'Continue', states: ['visible', 'enabled'], actions: ['click'], children: [] },
          { id: 'e:other', role: 'button', label: 'Other', states: ['visible', 'enabled'], actions: ['click'], children: [] },
        ] },
      ],
    };
    const observation = pageObservation.registerObservation(state, tree, {});
    vi.spyOn(pm, '_flushObservationWatcher').mockResolvedValue({ ready: true, pending: 0 });
    return { tid, view, state, tree, observation };
  }

  it('OB-PM-1: fresh based_on is carried in the receipt and action proceeds', async () => {
    const { tid, observation } = observationFixture();
    const inner = vi.spyOn(pm, '_executeActionInner').mockResolvedValue({ success: true, value: 'ok' });
    const result = await pm.executeAction('get_value', 'e:continue', { based_on: observation.id }, tid);
    expect(inner).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ success: true, observation_check: { status: 'fresh', allowed: true } });
    expect(inner.mock.calls[0][2]).not.toHaveProperty('based_on');
  });

  it('OB-PM-2: unread notice rejects before touchTab, draft accounting or action dispatch', async () => {
    const { tid, state, observation } = observationFixture();
    pageObservation.appendChange(state, { type: 'notice', severity: 'error', text: 'Permission denied' });
    const touch = vi.spyOn(pm, 'touchTab');
    const inner = vi.spyOn(pm, '_executeActionInner').mockResolvedValue({ success: true });
    const result = await pm.executeAction('click', 'e:continue', { based_on: observation.id }, tid);
    expect(result).toMatchObject({ success: false, dispatched: false, retry: 'refresh_observation', effect_state: 'none', observation_check: { status: 'stale', allowed: false, reason: 'unread_notice' } });
    expect(touch).not.toHaveBeenCalled();
    expect(inner).not.toHaveBeenCalled();
  });

  it('OB-PM-3: unrelated semantic change is reported without blocking the action', async () => {
    const { tid, state, observation } = observationFixture();
    pageObservation.appendChange(state, { type: 'target_state_changed', target_id: 'e:other', attribute: 'disabled', value: 'true' });
    const inner = vi.spyOn(pm, '_executeActionInner').mockResolvedValue({ success: true, value: 'ok' });
    const result = await pm.executeAction('get_value', 'e:continue', { based_on: observation.id }, tid);
    expect(inner).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ success: true, observation_check: { status: 'changed', allowed: true, changes: [{ target_id: 'e:other' }] } });
  });

  it('OB-PM-4: document replacement rejects the old observation before action', async () => {
    const { tid, state, observation } = observationFixture();
    pageObservation.appendDocumentReplacement(state, { frame_id: 'main', url: 'https://observation-guard.example/next' });
    const inner = vi.spyOn(pm, '_executeActionInner').mockResolvedValue({ success: true });
    const result = await pm.executeAction('click', 'e:continue', { based_on: observation.id }, tid);
    expect(result).toMatchObject({ success: false, dispatched: false, observation_check: { status: 'stale', reason: 'document_replaced' } });
    expect(inner).not.toHaveBeenCalled();
  });

  it('OB-PM-5: unknown or evicted observation is fail-closed; legacy action remains compatible', async () => {
    const { tid } = observationFixture();
    const inner = vi.spyOn(pm, '_executeActionInner').mockResolvedValue({ success: true });
    const stale = await pm.executeAction('click', 'e:continue', { based_on: 'obs-unknown' }, tid);
    expect(stale).toMatchObject({ success: false, dispatched: false, observation_check: { status: 'stale', reason: 'unknown_observation' } });
    expect(inner).not.toHaveBeenCalled();
    const legacy = await pm.executeAction('get_value', 'e:continue', {}, tid);
    expect(inner).toHaveBeenCalledOnce();
    expect(legacy).not.toHaveProperty('observation_check');
  });

  it('OB-PM-7: a notice arriving during preflight is caught by the second check before dispatch', async () => {
    const { tid, state, observation } = observationFixture();
    vi.spyOn(pm, '_isDialogWatched').mockReturnValue(true);
    vi.spyOn(pm, '_pageProbe').mockResolvedValue(null);
    vi.spyOn(pm, '_inputGate').mockImplementation(async () => {
      pageObservation.appendChange(state, { type: 'notice', severity: 'error', text: 'Session expired' });
      return null;
    });
    const touch = vi.spyOn(pm, 'touchTab');
    const inner = vi.spyOn(pm, '_executeActionInner').mockResolvedValue({ success: true });
    const result = await pm.executeAction('click', 'e:continue', { based_on: observation.id }, tid);
    expect(result).toMatchObject({ success: false, dispatched: false, effect_state: 'none', retry: 'refresh_observation', observation_check: { status: 'stale', reason: 'unread_notice' } });
    expect(touch).not.toHaveBeenCalled();
    expect(inner).not.toHaveBeenCalled();
  });

  it('OB-PM-6: getChanges flushes first and returns the bounded per-tab journal', async () => {
    const { tid, state } = observationFixture();
    pageObservation.appendChange(state, { type: 'notice', text: 'Upload complete', severity: 'success' });
    const changes = await pm.getChanges(0, tid);
    expect(pm._flushObservationWatcher).toHaveBeenCalledOnce();
    expect(changes).toMatchObject({ ok: true, tab: tid, watcher_ready: true, events: [{ type: 'notice', text: 'Upload complete' }] });
  });
});

describe('PageManager change journal IPC ingress', () => {
  it('OB-IPC-1: watcher events are retained without subscribers and untrusted senders are ignored', () => {
    const tid = pm.newTab('https://observation-ipc.example/');
    const view = pm.tabs.get(tid);
    const state = pm._observationState(tid, view, true);
    const payload = { event: 'observation_change', data: { changes: [{ type: 'target_state_changed', target_id: 'e:button', attribute: 'disabled' }] } };
    electronMock.ipcMain.emit('ai:event', { sender: view.webContents }, payload);
    expect(state.journal).toHaveLength(1);
    expect(state.journal[0]).toMatchObject({ type: 'target_state_changed', target_id: 'e:button' });

    const before = state.eventCursor;
    electronMock.ipcMain.emit('ai:event', { sender: new EventEmitter() }, payload);
    expect(state.eventCursor).toBe(before);
  });

  it('OB-IPC-2: watcher readiness and Document/frame lifecycle are versioned', () => {
    const tid = pm.newTab('https://observation-ipc.example/');
    const view = pm.tabs.get(tid);
    const state = pm._observationState(tid, view, true);
    expect(state.watcherReady).toBe(false);
    electronMock.ipcMain.emit('ai:event', { sender: view.webContents }, { event: 'observation_watcher_ready', data: { ready: true } });
    expect(state.watcherReady).toBe(true);
    const epoch = state.documentEpoch;
    view.webContents.emit('did-frame-navigate', {}, 'https://observation-ipc.example/frame', 200, 'OK', false, 8, 9);
    expect(state.documentEpoch).toBe(epoch + 1);
    expect(state.journal[state.journal.length - 1]).toMatchObject({ type: 'document_replaced', frame_id: '8:9' });
  });

  it('OB-IPC-3: flush acknowledgement must come from the exact WebContents', async () => {
    const tid = pm.newTab('https://observation-ipc.example/');
    const view = pm.tabs.get(tid);
    const state = pm._observationState(tid, view, true);
    pageObservation.setWatcherReady(state, true);
    const pending = pm._flushObservationWatcher(tid);
    const request = view.webContents.sent.find(([channel]) => channel === 'ai:observation_flush');
    expect(request).toBeTruthy();
    const requestId = request[1].id;
    electronMock.ipcMain.emit('ai:observation_flush_result', { sender: new EventEmitter() }, { id: requestId, ready: true, pending: 3 });
    electronMock.ipcMain.emit('ai:observation_flush_result', { sender: view.webContents }, { id: requestId, ready: true, pending: 3 });
    await expect(pending).resolves.toEqual({ ready: true, pending: 3 });
  });
});

describe('public click receipt includes hit-test evidence', () => {
  it('preserves the blocker object returned by the pointer gate', async () => {
    const tid = pm.newTab('https://hit-public-receipt.example/');
    const evidence = { status: 'occluded', point: { x: 22, y: 33 }, blocker: { tag: 'DIV', class_name: 'modal-mask' } };
    vi.spyOn(pm, '_targetAwareGate').mockResolvedValue('fast');
    vi.spyOn(pm, '_cdpPointerTarget').mockResolvedValue({ status: 'blocked', reason: 'hit_test_miss_or_occluded', hit_test: evidence });
    const result = await pm._executeActionInner('click', 'e:target', {}, tid);
    expect(result).toMatchObject({ success: false, click_outcome: 'blocked', hit_test: evidence });
  });
});

describe('authState keeps credential-surface evidence separate', () => {
  it('returns the uncertain surface while preserving the cookie heuristic', async () => {
    const tid = pm.newTab('https://credential-surface.example/');
    const surface = { present: true, kind: 'unknown', evidence: ['visible_password_field'] };
    vi.spyOn(pm, '_readContext').mockResolvedValue({
      status: 'complete',
      reason_code: null,
      context: { url: 'https://credential-surface.example/', auth_wall: null, auth_surface: surface, session: { logged_in: true, evidence: ['auth_cookie'] } },
    });
    const result = await pm.authState(tid);
    expect(result).toMatchObject({ ok: true, auth_wall: null, auth_surface: surface, logged_in: true });
    expect(result.verdict).toMatch(/CREDENTIAL_SURFACE/);
  });
});

describe('upload receipt semantics — file selection is not server completion', () => {
  const file = () => process.cwd() + '/package.json';

  it('CDP input selection is explicitly reported without claiming application completion', async () => {
    const tid = pm.newTab('https://upload-receipt-cdp.example/');
    vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    vi.spyOn(pm, '_uploadViaCdp').mockResolvedValue({
      success: true,
      uploaded: 'fixture.json',
      size: 12,
      selection_method: 'cdp',
    });
    vi.spyOn(pm, '_uploadViaFrameJs').mockResolvedValue(null);

    const result = await pm._executeActionInner('upload', 'e:file-input', { file: file() }, tid);

    expect(result).toMatchObject({
      success: true,
      uploaded: 'fixture.json',
      file_selected: true,
      upload_stage: 'input_selected',
      upload_completion: 'unverified',
      selection_method: 'cdp',
      size: 12,
    });
    expect(result.upload_bytes).toBeGreaterThan(0);
  });

  it('frame input selection carries the same receipt semantics', async () => {
    const tid = pm.newTab('https://upload-receipt-frame.example/');
    vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    vi.spyOn(pm, '_uploadViaCdp').mockResolvedValue(null);
    vi.spyOn(pm, '_uploadViaFrameJs').mockResolvedValue({
      success: true,
      uploaded: 'fixture.json',
      size: 12,
      method: 'frame-file-inject',
      in_frame: true,
      resolved_by: 'direct',
    });

    const result = await pm._executeActionInner('upload', 'e:file-input', { file: file() }, tid);

    expect(result).toMatchObject({
      success: true,
      uploaded: 'fixture.json',
      file_selected: true,
      upload_stage: 'input_selected',
      upload_completion: 'unverified',
      selection_method: 'frame-file-inject',
      in_frame: true,
      resolved_by: 'direct',
    });
  });
});


describe('input action prerequisite click — never type after a failed focus click', () => {
  it('blocked contenteditable focus click stops before any keyboard dispatch', async () => {
    const tid = pm.newTab('https://input-click-blocked.example/');
    const view = pm.tabs.get(tid);
    const send = vi.fn(async () => ({}));
    view.webContents.debugger.sendCommand = send;
    vi.spyOn(pm, '_canCdp').mockReturnValue(true);
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, 'evaluate').mockResolvedValue({
      ok: true,
      focus_took: true,
      kind: 'ce',
    });
    const pointer = vi.fn(async () => ({
      status: 'blocked',
      reason: 'hit_test_miss_or_occluded',
    }));
    pm._cdpPointerTarget = pointer;

    const result = await pm._inputViaCdp(view, 'e:editor', 'must-not-type', tid, { replace: true });

    expect(pointer).toHaveBeenCalledOnce();
    expect(pointer).toHaveBeenCalledWith(view, 'click', 'e:editor', tid);
    expect(result).toMatchObject({
      success: false,
      click_outcome: 'blocked',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('partial focus click returns unknown and stops before keyboard dispatch', async () => {
    const tid = pm.newTab('https://input-click-unknown.example/');
    const view = pm.tabs.get(tid);
    const send = vi.fn(async () => ({}));
    view.webContents.debugger.sendCommand = send;
    vi.spyOn(pm, '_canCdp').mockReturnValue(true);
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, 'evaluate').mockResolvedValue({
      ok: true,
      focus_took: true,
      kind: 'ce',
    });
    const pointer = vi.fn(async () => ({
      status: 'partial_or_unknown',
      reason: 'release_ack_lost',
    }));
    pm._cdpPointerTarget = pointer;

    const result = await pm._inputViaCdp(view, 'e:editor', 'must-not-type', tid, { replace: true });

    expect(result).toMatchObject({
      success: false,
      click_outcome: 'partial_or_unknown',
      retry: 'verify_first',
    });
    expect(send).not.toHaveBeenCalled();
  });
});


describe('pointer debugger preflight — no input before CDP is attached', () => {
  it('reports unavailable_before_dispatch when the debugger is detached', async () => {
    const tid = pm.newTab('https://pointer-detached.example/');
    const view = pm.tabs.get(tid);
    const send = vi.fn(async () => ({}));
    view.webContents.debugger.isAttached = vi.fn(() => false);
    view.webContents.debugger.sendCommand = send;
    vi.spyOn(pm, '_canCdp').mockReturnValue(false);
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);

    const result = await pm._cdpPointerTarget(view, 'click', 'ax-target', tid);

    expect(result).toMatchObject({ status: 'unavailable_before_dispatch' });
    expect(send).not.toHaveBeenCalled();
    expect(pm._owningFrameFor).not.toHaveBeenCalled();
  });
});


describe('_canCdp — require an attached debugger, not just its method', () => {
  it('returns false when isAttached is false or throws, and true only when attached', () => {
    const tid = pm.newTab('https://cdp-attachment.example/');
    const view = pm.tabs.get(tid);
    const isAttached = vi.fn(() => false);
    view.webContents.debugger.isAttached = isAttached;
    expect(pm._canCdp(view)).toBe(false);
    expect(isAttached).toHaveBeenCalledOnce();

    isAttached.mockReturnValue(true);
    expect(pm._canCdp(view)).toBe(true);

    isAttached.mockImplementation(() => { throw new Error('debugger destroyed'); });
    expect(pm._canCdp(view)).toBe(false);
  });
});


describe('upload dispatch uncertainty — never select the same file twice', () => {
  it('CDP setFileInputFiles acknowledged but readback failed returns unknown', async () => {
    const tid = pm.newTab('https://upload-uncertain-cdp.example/');
    const view = pm.tabs.get(tid);
    const send = vi.fn(async (method) => {
      if (method === 'Runtime.evaluate') {
        if (send.mock.calls.filter((call) => call[0] === 'Runtime.evaluate').length === 1) {
          return { result: { objectId: 'file-input-object' } };
        }
        return { result: { value: null } };
      }
      if (method === 'DOM.setFileInputFiles') return {};
      throw new Error('unexpected CDP method: ' + method);
    });
    view.webContents.debugger.isAttached = vi.fn(() => true);
    view.webContents.debugger.sendCommand = send;

    const result = await pm._uploadViaCdp(view, 'e:file-input', '/tmp/report.csv', tid);

    expect(send).toHaveBeenCalledWith('DOM.setFileInputFiles', {
      files: ['/tmp/report.csv'],
      objectId: 'file-input-object',
    });
    expect(result).toMatchObject({
      success: false,
      selection_outcome: 'unknown',
      retry: 'verify_first',
    });
  });

  it('an uncertain CDP selection is terminal and does not invoke frame injection', async () => {
    const tid = pm.newTab('https://upload-uncertain-fallback.example/');
    vi.spyOn(pm, '_ensureAxHandles').mockResolvedValue({});
    vi.spyOn(pm, '_uploadViaCdp').mockResolvedValue({
      success: false,
      selection_outcome: 'unknown',
      retry: 'verify_first',
      error: 'CDP file selection acknowledgement received but input.files readback failed',
    });
    const frame = vi.spyOn(pm, '_uploadViaFrameJs').mockResolvedValue({
      success: true,
      uploaded: 'report.csv',
      size: 32,
    });

    const result = await pm._executeActionInner(
      'upload',
      'e:file-input',
      { file: process.cwd() + '/package.json' },
      tid
    );

    expect(frame).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: false,
      selection_outcome: 'unknown',
      retry: 'verify_first',
      upload_completion: 'unverified',
    });
  });
});


describe('frame upload dispatch uncertainty — no second injection after lost acknowledgement', () => {
  it('frame evaluation failure after injection begins is returned as unknown', async () => {
    const tid = pm.newTab('https://upload-uncertain-frame.example/');
    const view = pm.tabs.get(tid);
    view.webContents.mainFrame = { framesInSubtree: [] };
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, 'evaluate')
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('execution context destroyed after script dispatch'));

    const result = await pm._uploadViaFrameJs(
      view,
      'e:file-input',
      process.cwd() + '/package.json',
      tid
    );

    expect(result).toMatchObject({
      success: false,
      selection_outcome: 'unknown',
      upload_stage: 'selection_unknown',
      upload_completion: 'unverified',
      retry: 'verify_first',
    });
  });
});


describe('upload acknowledgements — empty or lost receipts are unknown', () => {
  it('CDP setFileInputFiles rejection is not treated as a safe fallback signal', async () => {
    const tid = pm.newTab('https://upload-set-command-error.example/');
    const view = pm.tabs.get(tid);
    const send = vi.fn(async (method) => {
      if (method === 'Runtime.evaluate') return { result: { objectId: 'file-input-object' } };
      if (method === 'DOM.setFileInputFiles') throw new Error('connection closed after dispatch');
      throw new Error('unexpected CDP method: ' + method);
    });
    view.webContents.debugger.isAttached = vi.fn(() => true);
    view.webContents.debugger.sendCommand = send;

    const result = await pm._uploadViaCdp(
      view,
      'e:file-input',
      process.cwd() + '/package.json',
      tid
    );

    expect(result).toMatchObject({
      success: false,
      selection_outcome: 'unknown',
      upload_stage: 'selection_unknown',
      upload_completion: 'unverified',
      retry: 'verify_first',
    });
  });

  it('frame injection with no returned receipt is unknown, not a confirmed no-op', async () => {
    const tid = pm.newTab('https://upload-empty-frame-receipt.example/');
    const view = pm.tabs.get(tid);
    view.webContents.mainFrame = { framesInSubtree: [] };
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, 'evaluate')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(null);

    const result = await pm._uploadViaFrameJs(
      view,
      'e:file-input',
      process.cwd() + '/package.json',
      tid
    );

    expect(result).toMatchObject({
      success: false,
      selection_outcome: 'unknown',
      upload_stage: 'selection_unknown',
      upload_completion: 'unverified',
      retry: 'verify_first',
    });
  });
});


describe('click dispatch — revalidate target after pointer hover', () => {
  it('does not press when mouseMoved causes the target to become covered', async () => {
    const tid = pm.newTab('https://hover-cover-click.example/');
    const view = pm.tabs.get(tid);
    const events = [];
    view.webContents.debugger.isAttached = vi.fn(() => true);
    view.webContents.debugger.sendCommand = vi.fn(async (method, params) => {
      if (method === 'Input.dispatchMouseEvent') events.push(params.type);
      return {};
    });
    vi.spyOn(pm, '_owningFrameFor').mockResolvedValue(null);
    vi.spyOn(pm, 'evaluate')
      .mockResolvedValueOnce({ x: 60, y: 80 })
      .mockResolvedValueOnce({ status: 'reachable', point: { x: 60, y: 80 } })
      .mockResolvedValueOnce({ status: 'occluded', point: { x: 60, y: 80 }, hit: { tag: 'DIV', class_name: 'hover-overlay' }, blocker: { tag: 'DIV', class_name: 'hover-overlay' } });

    const result = await pm._cdpPointerTarget(view, 'click', 'e:hover-target', tid);

    expect(events).toEqual(['mouseMoved']);
    expect(result).toMatchObject({ status: 'partial_or_unknown' });
    expect(result.reason).toMatch(/after pointer move|after hover|after mouse move/i);
  });
});


describe('snapshot / diff frame scope', () => {
  function snapshotFrame({
    frameTreeNodeId,
    processId = 7,
    routingId = frameTreeNodeId + 1000,
    frameToken = 'frame-token-' + frameTreeNodeId,
    url = 'https://frame.example/editor',
    timeOrigin = 1000,
    values = [],
  }) {
    const queue = values.slice();
    return {
      frameTreeNodeId,
      processId,
      routingId,
      frameToken,
      url,
      detached: false,
      executeJavaScript: vi.fn(async () => ({
        __aiSnapshotEnvelope: 1,
        document: { url, timeOrigin },
        value: queue.length ? queue.shift() : {},
      })),
    };
  }

  function attachFrames(tid, mainFrame, children = []) {
    mainFrame.framesInSubtree = [mainFrame, ...children];
    pm.tabs.get(tid).webContents.mainFrame = mainFrame;
  }

  it('PM-SNAP-01: snapshot(frame_ref) evaluates and records the exact child frame/document', async () => {
    const tid = pm.newTab('https://top.example/');
    const top = snapshotFrame({ frameTreeNodeId: 1, url: 'https://top.example/', values: [{ top: 1 }] });
    const child = snapshotFrame({ frameTreeNodeId: 2, url: 'https://frame.example/editor', timeOrigin: 2000, values: [{ child: 1 }] });
    attachFrames(tid, top, [child]);

    const result = await pm.snapshot({ tab: tid, frame_ref: 'frame-1', js: 'window.state' });

    expect(result.ok).toBe(true);
    expect(child.executeJavaScript).toHaveBeenCalledOnce();
    expect(top.executeJavaScript).not.toHaveBeenCalled();
    const baseline = pm._snapshots.get(result.snapshot);
    expect(baseline.frameScope).toMatchObject({
      frame_ref: 'frame-1',
      identity: { frameTreeNodeId: 2, processId: 7, routingId: 1002, frameToken: 'frame-token-2' },
      document: { url: 'https://frame.example/editor', timeOrigin: 2000 },
    });
  });

  it('PM-SNAP-02: diff without frame_ref reuses the stored child frame and detects its changes', async () => {
    const tid = pm.newTab('https://top.example/');
    const top = snapshotFrame({ frameTreeNodeId: 10, url: 'https://top.example/', values: [{ top: 1 }, { top: 2 }] });
    const child = snapshotFrame({
      frameTreeNodeId: 11,
      url: 'https://frame.example/editor',
      timeOrigin: 3000,
      values: [{ nodeCount: 1 }, { nodeCount: 2 }],
    });
    attachFrames(tid, top, [child]);

    const baseline = await pm.snapshot({ tab: tid, frame_ref: 'frame-1', js: 'window.model' });
    const diff = await pm.diff({ tab: tid, snapshot: baseline.snapshot });

    expect(diff).toMatchObject({ ok: true, changed: true, verdict: 'changed' });
    expect(child.executeJavaScript).toHaveBeenCalledTimes(2);
    expect(top.executeJavaScript).not.toHaveBeenCalled();
  });

  it('PM-SNAP-03: top-frame-only changes do not appear in a child-frame diff', async () => {
    const tid = pm.newTab('https://top.example/');
    const top = snapshotFrame({ frameTreeNodeId: 20, url: 'https://top.example/', values: [{ value: 1 }, { value: 999 }] });
    const child = snapshotFrame({
      frameTreeNodeId: 21, url: 'https://frame.example/editor', timeOrigin: 4000,
      values: [{ value: 'same' }, { value: 'same' }],
    });
    attachFrames(tid, top, [child]);

    const baseline = await pm.snapshot({ tab: tid, frame_ref: 'frame-1', js: 'window.model' });
    const diff = await pm.diff({ tab: tid, snapshot: baseline.snapshot });

    expect(diff).toMatchObject({ ok: true, changed: false, verdict: 'unchanged' });
    expect(child.executeJavaScript).toHaveBeenCalledTimes(2);
    expect(top.executeJavaScript).not.toHaveBeenCalled();
  });

  it('PM-SNAP-04: reordered frame-N resolving to another frame fails as stale before evaluation', async () => {
    const tid = pm.newTab('https://top.example/');
    const first = snapshotFrame({ frameTreeNodeId: 31, url: 'https://one.example/', values: [{ value: 1 }] });
    const second = snapshotFrame({ frameTreeNodeId: 32, url: 'https://two.example/', values: [{ value: 2 }] });
    const top = snapshotFrame({ frameTreeNodeId: 30, url: 'https://top.example/' });
    attachFrames(tid, top, [first, second]);

    const baseline = await pm.snapshot({ tab: tid, frame_ref: 'frame-1', js: 'window.model' });
    attachFrames(tid, top, [second, first]);
    const diff = await pm.diff({ tab: tid, snapshot: baseline.snapshot });

    expect(diff).toMatchObject({ ok: false, error: 'frame-stale' });
    expect(second.executeJavaScript).not.toHaveBeenCalled();
  });

  it('PM-SNAP-05: navigation in the same frame identity invalidates the document baseline', async () => {
    const tid = pm.newTab('https://top.example/');
    const top = snapshotFrame({ frameTreeNodeId: 40, url: 'https://top.example/' });
    const child = snapshotFrame({
      frameTreeNodeId: 41, url: 'https://frame.example/editor', timeOrigin: 5000,
      values: [{ value: 1 }, { value: 2 }],
    });
    attachFrames(tid, top, [child]);

    const baseline = await pm.snapshot({ tab: tid, frame_ref: 'frame-1', js: 'window.model' });
    child.executeJavaScript.mockImplementationOnce(async () => ({
      __aiSnapshotEnvelope: 1,
      document: { url: 'https://frame.example/editor', timeOrigin: 6000 },
      value: { value: 2 },
    }));
    const diff = await pm.diff({ tab: tid, snapshot: baseline.snapshot });

    expect(diff).toMatchObject({ ok: false, error: 'frame-document-mismatch' });
  });

  it('PM-SNAP-06: requesting a different frame for an existing baseline fails closed', async () => {
    const tid = pm.newTab('https://top.example/');
    const top = snapshotFrame({ frameTreeNodeId: 50, url: 'https://top.example/' });
    const a = snapshotFrame({ frameTreeNodeId: 51, url: 'https://a.example/', values: [{ value: 1 }] });
    const b = snapshotFrame({ frameTreeNodeId: 52, url: 'https://b.example/', values: [{ value: 2 }] });
    attachFrames(tid, top, [a, b]);

    const baseline = await pm.snapshot({ tab: tid, frame_ref: 'frame-1', js: 'window.model' });
    const diff = await pm.diff({ tab: tid, snapshot: baseline.snapshot, frame_ref: 'frame-2' });

    expect(diff).toMatchObject({ ok: false, error: 'frame-mismatch' });
    expect(a.executeJavaScript).toHaveBeenCalledOnce();
    expect(b.executeJavaScript).not.toHaveBeenCalled();
  });

  it('PM-SNAP-07: unresolved explicit child frame never falls back to top frame', async () => {
    const tid = pm.newTab('https://top.example/');
    const top = snapshotFrame({ frameTreeNodeId: 60, url: 'https://top.example/', values: [{ value: 1 }] });
    attachFrames(tid, top, []);

    const result = await pm.snapshot({ tab: tid, frame_ref: 'frame-1', js: 'window.model' });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/frame_not_found|frame-stale/);
    expect(top.executeJavaScript).not.toHaveBeenCalled();
  });

  it('PM-SNAP-08: top-frame snapshots keep the default route and diff the same document', async () => {
    const tid = pm.newTab('https://top.example/');
    const top = snapshotFrame({
      frameTreeNodeId: 70, url: 'https://top.example/', timeOrigin: 7000,
      values: [{ value: 1 }, { value: 2 }],
    });
    attachFrames(tid, top, []);

    const baseline = await pm.snapshot({ tab: tid, js: 'window.model' });
    const diff = await pm.diff({ tab: tid, snapshot: baseline.snapshot });

    expect(diff).toMatchObject({ ok: true, changed: true, verdict: 'changed' });
    expect(top.executeJavaScript).toHaveBeenCalledTimes(2);
    expect(pm._snapshots.get(baseline.snapshot).frameScope.frame_ref).toBeNull();
  });
});


describe('snapshot / diff frame scope: state lifecycle and incomplete identity', () => {
  function frame({ frameTreeNodeId, processId = 9, routingId = frameTreeNodeId + 2000, frameToken = 'life-' + frameTreeNodeId, url = 'https://state.example/', timeOrigin = 9000, values = [] }) {
    const queue = values.slice();
    return {
      frameTreeNodeId, processId, routingId, frameToken, url, detached: false,
      executeJavaScript: vi.fn(async () => ({
        __aiSnapshotEnvelope: 1,
        document: { url, timeOrigin },
        value: queue.length ? queue.shift() : {},
      })),
    };
  }
  function install(tid, top) {
    top.framesInSubtree = [top];
    pm.tabs.get(tid).webContents.mainFrame = top;
  }

  it('PM-SNAP-09: rearm advances the same-frame baseline and forget removes it', async () => {
    const tid = pm.newTab('https://state.example/');
    const top = frame({ frameTreeNodeId: 80, values: [{ count: 1 }, { count: 2 }, { count: 2 }] });
    install(tid, top);

    const baseline = await pm.snapshot({ tab: tid, js: 'window.model' });
    const rearmed = await pm.diff({ tab: tid, snapshot: baseline.snapshot, rearm: true });
    const forgotten = await pm.diff({ tab: tid, snapshot: baseline.snapshot, forget: true });

    expect(rearmed).toMatchObject({ ok: true, changed: true, rearmed: true });
    expect(forgotten).toMatchObject({ ok: true, changed: false, forgotten: true });
    expect(pm._snapshots.has(baseline.snapshot)).toBe(false);
    expect(top.executeJavaScript).toHaveBeenCalledTimes(3);
  });

  it('PM-SNAP-10: top frame document navigation invalidates its snapshot baseline', async () => {
    const tid = pm.newTab('https://state.example/');
    const top = frame({ frameTreeNodeId: 90, url: 'https://state.example/', timeOrigin: 9100, values: [{ count: 1 }] });
    install(tid, top);
    const baseline = await pm.snapshot({ tab: tid, js: 'window.model' });
    top.executeJavaScript.mockImplementationOnce(async () => ({
      __aiSnapshotEnvelope: 1,
      document: { url: 'https://state.example/', timeOrigin: 9200 },
      value: { count: 2 },
    }));

    const diff = await pm.diff({ tab: tid, snapshot: baseline.snapshot });
    expect(diff).toMatchObject({ ok: false, error: 'frame-document-mismatch' });
  });

  it('PM-SNAP-11: missing document identity metadata fails closed', async () => {
    const tid = pm.newTab('https://state.example/');
    const top = frame({ frameTreeNodeId: 100 });
    top.executeJavaScript.mockResolvedValueOnce({
      __aiSnapshotEnvelope: 1,
      document: { url: 'https://state.example/' },
      value: { count: 1 },
    });
    install(tid, top);

    const result = await pm.snapshot({ tab: tid, js: 'window.model' });
    expect(result).toMatchObject({ ok: false, error: 'document-identity-unavailable' });
    expect(pm._snapshots.size).toBe(0);
  });
});


describe('snapshot / diff frame scope: same-document URL updates', () => {
  it('PM-SNAP-12: History API URL changes do not invalidate the same document baseline', async () => {
    const tid = pm.newTab('https://state.example/');
    const top = {
      frameTreeNodeId: 110,
      processId: 11,
      routingId: 2110,
      frameToken: 'spa-frame',
      detached: false,
      executeJavaScript: vi.fn()
        .mockResolvedValueOnce({
          __aiSnapshotEnvelope: 1,
          document: { url: 'https://state.example/one', timeOrigin: 9300 },
          value: { route: 'one' },
        })
        .mockResolvedValueOnce({
          __aiSnapshotEnvelope: 1,
          document: { url: 'https://state.example/two', timeOrigin: 9300 },
          value: { route: 'two' },
        }),
    };
    top.framesInSubtree = [top];
    pm.tabs.get(tid).webContents.mainFrame = top;

    const baseline = await pm.snapshot({ tab: tid, js: 'window.model' });
    const diff = await pm.diff({ tab: tid, snapshot: baseline.snapshot });

    expect(diff).toMatchObject({ ok: true, changed: true, verdict: 'changed' });
  });
});

// S2：ws_server 依赖的方法契约必须被真实 PageManager 实现。
// 防止"方法改名/漏实现"在运行时静默降级成另一条分支（见 page_manager_contract.js）。
describe('PageManager ↔ ws_server 契约', () => {
  it('真实 PageManager.prototype 实现契约清单中的每一个方法', () => {
    const missing = PAGE_MANAGER_METHODS.filter((name) => typeof PageManager.prototype[name] !== 'function');
    expect(missing).toEqual([]);
  });
});

// 2026-12-17：无痕组走 SessionPool 槽位（见 session_pool.js 顶部事故说明）。
// 判据：新建走 acquireEphemeral；关掉最后一页走 releaseEphemeral（不是 remove）；
// 组编号仍单调递增（「无痕 N」不重复），槽位名可以复用。
describe('无痕组槽位接线（PM-PRIV-SLOT）', () => {
  it('PM-PRIV-SLOT-1: 新建取槽位、关最后一页归还槽位，不调用 remove', () => {
    const session = {};
    const pool = {
      acquireEphemeral: vi.fn(() => '~private-1'),
      ensure: vi.fn(() => session),
      partitionOf: vi.fn(() => 'incognito@p-test'),
      profileOf: vi.fn(() => '~private-1'),
      releaseEphemeral: vi.fn(() => Promise.resolve({ profile: '~private-1', recycled: true })),
      remove: vi.fn(() => Promise.resolve({})),
    };
    pm._pool = pool;
    const t1 = pm.newPrivateTab('https://private.example/');
    expect(t1).toBe(1);
    expect(pm.groupOfTab(t1)).toBe('private:1');
    expect(pm.groupMeta('private:1').label).toBe('无痕 1');
    expect(pool.acquireEphemeral).toHaveBeenCalledTimes(1);
    expect(pool.ensure).toHaveBeenCalledWith('~private-1');
    pm.closeTab(t1);
    expect(pool.releaseEphemeral).toHaveBeenCalledWith('~private-1');
    expect(pool.remove).not.toHaveBeenCalled();
    // 下一组编号继续递增，但槽位名可以复用
    const t2 = pm.newPrivateTab('https://private.example/');
    expect(pm.groupOfTab(t2)).toBe('private:2');
    expect(pm.groupMeta('private:2').label).toBe('无痕 2');
    expect(pool.acquireEphemeral).toHaveBeenCalledTimes(2);
  });
});

// 2026-12-17：_networkRequestMap 改成"按 tab 分表 + 每表上限"。
// 原问题：requestWillBeSent 只 set、loadingFinished 只置 finished=true，只有关 tab
// 才清；长生命周期标签（轮询/SPA）会无界累积，关一页还要 O(全表) 扫描。
describe('网络请求索引有界（PM-NETIDX）', () => {
  const fire = (tabId, method, params) => pm._onNetworkCdpMessage(tabId, method, params, null);
  const sent = (tabId, id, url) => fire(tabId, 'Network.requestWillBeSent', { requestId: id, request: { url } });

  it('PM-NETIDX-1: 单标签索引不超过上限，淘汰最旧已完成条目、保留在途请求', () => {
    sent(1, 'inflight', 'https://example.com/inflight');
    const total = NETWORK_REQUEST_INDEX_CAP + 300;
    for (let i = 0; i < total; i += 1) {
      sent(1, 'r' + i, 'https://example.com/' + i);
      fire(1, 'Network.loadingFinished', { requestId: 'r' + i });
    }
    const table = pm._networkRequestMap.get(1);
    expect(table).toBeTruthy();
    expect(table.size).toBeLessThanOrEqual(NETWORK_REQUEST_INDEX_CAP + 1);
    expect(table.has('inflight')).toBe(true);
    expect(table.has('r' + (total - 1))).toBe(true);
    expect(table.has('r0')).toBe(false);
  });

  it('PM-NETIDX-2: loadingFailed 的请求立即从索引移除（失败请求没有 body 可取）', () => {
    sent(2, 'f1', 'https://example.com/fail');
    expect(pm._networkRequestMap.get(2).has('f1')).toBe(true);
    fire(2, 'Network.loadingFailed', { requestId: 'f1', errorText: 'net::ERR_FAILED' });
    expect(pm._networkRequestMap.get(2).has('f1')).toBe(false);
  });

  it('PM-NETIDX-3: 关标签只删自己那张表，别的标签不受影响', () => {
    sent(3, 'a1', 'https://example.com/a');
    sent(4, 'b1', 'https://example.com/b');
    pm._cleanupTabResources(3);
    expect(pm._networkRequestMap.has(3)).toBe(false);
    expect(pm._networkRequestMap.get(4).has('b1')).toBe(true);
  });
});

describe('首屏抓包 gate（PM-GATE）', () => {
  function installFakeSession() {
    let listener = null;
    const fakeSession = { webRequest: { onBeforeRequest: (fn) => { listener = fn; } } };
    expect(pm._installNetworkCaptureGate(fakeSession)).toBe(true);
    return (details) => {
      const calls = [];
      listener(details, (r) => calls.push(r));
      return calls;
    };
  }

  it('PM-GATE-1 主文档直接放行，子资源暂扣到 release 后再放行', () => {
    const fire = installFakeSession();
    const wc = { id: 9001, isDestroyed: () => false, once: () => {} };
    pm._armCaptureGate(wc);
    expect(fire({ resourceType: 'mainFrame', webContentsId: 9001 })).toHaveLength(1);
    const scriptCalls = fire({ resourceType: 'script', webContentsId: 9001 });
    expect(scriptCalls).toHaveLength(0);
    pm._releaseCaptureGate(wc);
    expect(scriptCalls).toHaveLength(1);
  });

  it('PM-GATE-2 未 arm 的 tab / 其它 tab / 无 webContentsId 的请求立即放行', () => {
    const fire = installFakeSession();
    const wc = { id: 9002, isDestroyed: () => false, once: () => {} };
    pm._armCaptureGate(wc);
    expect(fire({ resourceType: 'script', webContentsId: 9999 })).toHaveLength(1);
    expect(fire({ resourceType: 'image', webContentsId: undefined })).toHaveLength(1);
    // 释放后同一个 tab 的新请求也直接放行
    pm._releaseCaptureGate(wc);
    expect(fire({ resourceType: 'script', webContentsId: 9002 })).toHaveLength(1);
  });

  it('PM-GATE-3 tab 销毁（destroyed 事件）时释放 waiters，不把请求挂死', () => {
    const fire = installFakeSession();
    let destroyedCb = null;
    const wc = {
      id: 9003,
      isDestroyed: () => false,
      once: (ev, fn) => { if (ev === 'destroyed') destroyedCb = fn; },
    };
    pm._armCaptureGate(wc);
    const calls = fire({ resourceType: 'image', webContentsId: 9003 });
    expect(calls).toHaveLength(0);
    destroyedCb();
    expect(calls).toHaveLength(1);
  });

  it('PM-GATE-4 300ms 超时兜底放行（enable 一直不回来也不挂死页面）', async () => {
    vi.useFakeTimers();
    try {
      const fire = installFakeSession();
      const wc = { id: 9004, isDestroyed: () => false, once: () => {} };
      pm._armCaptureGate(wc);
      const calls = fire({ resourceType: 'stylesheet', webContentsId: 9004 });
      expect(calls).toHaveLength(0);
      vi.advanceTimersByTime(299);
      expect(calls).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
