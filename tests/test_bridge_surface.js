// tests/test_bridge_surface.js — 攻击用例：页面的主世界里不许有"往主进程灌数据"的出口。
//
// 背景：`bridge.cjs` 通过 contextBridge 把 `sendTree` / `sendDiff` 暴露给页面主世界，
// 主进程 `ai:tree` 只按 `payload.id` 取 pending，不校验 sender。页面脚本于是可以
// 循环 id=1..N 灌一棵假树，撞上在途的 getTree 就能让 agent 读到伪造的页面
// （例如把"确认支付"换成"取消"）。实测 requestId 是 `++` 自增，可枚举。
//
// 本文件用 vm 真加载 bridge.cjs（stub 掉 electron 与三个兄弟模块），
// 断言暴露面是白名单 —— 不是 grep 源码，而是拿到运行时真实的 exposeInMainWorld 入参。
//
// 2026-11-01 加了第二层判据：**这个桥只对自家 document 打开**。之前
// exposeInMainWorld 无条件执行，等于给每一个站点页面的 window 都挂上
// `__ai_browser__`（实测百度页面可见）。B6/B7 钉住这条，href 由用例注入。
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = join(ROOT, 'src/preload/bridge.cjs');

// 桥的暴露判据（shouldExposeBridge）直接 require 这份实现，测试与生产同一套代码：
// 在这里重写一遍判据等于没测。
const identityUtil = require('../src/shared/browser_identity.cjs');

/** 在 vm 里加载 bridge.cjs，返回它暴露出去的对象与所有 IPC send 记录。 */
function loadBridge(opts = {}) {
  const href = opts.href || 'file:///app/src/renderer/download.html';
  const env = opts.env || {};
  const code = readFileSync(BRIDGE, 'utf8');
  const exposed = {};
  const sends = [];
  const listeners = [];
  const ipcRenderer = {
    send(channel, payload) { sends.push({ channel, payload }); },
    invoke: async () => ({ found: false }),
    on(channel, fn) { listeners.push({ channel, fn }); },
  };
  const stubs = {
    electron: { contextBridge: { exposeInMainWorld: (k, v) => { exposed[k] = v; } }, ipcRenderer },
    './extractor.cjs': { extractTree: () => ({ id: 'root', children: [] }), extractPageContext: () => ({}) },
    './actions.cjs': { executeAction: () => ({}) },
    './watcher.cjs': { startTracking: () => {} },
    '../shared/ime_guard.cjs': { installPageImeGuard: () => null },
    '../shared/browser_identity.cjs': identityUtil,
  };
  const sandbox = {
    require: (id) => {
      if (id in stubs) return stubs[id];
      throw new Error('unexpected require: ' + id);
    },
    document: { readyState: 'loading', addEventListener() {} },
    // URL 是全局构造器，真实 preload 的 world 里有；vm 里必须补，否则
    // shouldExposeBridge 的 new URL(href) 直接抛错、判据永远走 false 分支。
    URL: (0, URL),
    process: { env },
    window: { addEventListener() {}, location: { href } },
    setTimeout: () => 0,
    console: { error() {}, log() {} },
    module: { exports: {} },
    exports: {},
  };
  vm.runInNewContext(code, sandbox, { filename: BRIDGE });
  return { exposed, sends, listeners };
}

describe('preload 暴露面白名单', () => {
  it('B1 vm 里真的加载到了 bridge 并捕获到 exposeInMainWorld（否则下面的断言是空转）', () => {
    const { exposed } = loadBridge();
    expect(Object.keys(exposed), '没捕获到 __ai_browser__ —— 加载方式坏了，下面的白名单测试无意义')
      .toContain('__ai_browser__');
  });

  it('B2 页面主世界拿不到 sendTree / sendDiff（灌假数据的两条路必须消失）', () => {
    const { exposed } = loadBridge();
    const surface = exposed.__ai_browser__ || {};
    expect(surface.sendTree, '页面仍可直接写 ai:tree —— agent 会被喂假树').toBeUndefined();
    expect(surface.sendDiff, '页面仍可直接写 ai:diff —— agent 会收到伪造的 dom_change').toBeUndefined();
  });

  it('B3 暴露面只有白名单里的键（新增暴露必须显式改这条测试）', () => {
    const { exposed } = loadBridge();
    expect(Object.keys(exposed.__ai_browser__ || {}).sort()).toEqual(['dl', 'navBack']);
  });

  it('B4 dl 三件套仍然是函数（自己的下载页要用）', () => {
    const { exposed } = loadBridge();
    const dl = exposed.__ai_browser__.dl || {};
    for (const k of ['record', 'list', 'cancel', 'chooseDirectory', 'openDirectory', 'open', 'reveal', 'onUpdate']) expect(typeof dl[k]).toBe('function');
  });

  it('B5 bridge 自己仍然会回树（走的是内部 IPC，不是暴露给页面的函数）', () => {
    const { listeners, sends } = loadBridge();
    const extract = listeners.find((l) => l.channel === 'ai:extract');
    expect(extract, '找不到 ai:extract 监听 —— 页面读树会整条断掉').toBeTruthy();
    extract.fn({}, { id: 7 });
    const tree = sends.find((s) => s.channel === 'ai:tree');
    expect(tree, 'ai:extract 没有回发 ai:tree').toBeTruthy();
    expect(tree.payload.id).toBe(7);
  });

  it('B6 站点页面拿不到桥：window 上不许出现 __ai_browser__', () => {
    const { exposed } = loadBridge({ href: 'https://www.baidu.com/' });
    expect(exposed.__ai_browser__, '桥暴露到了站点主世界 —— 扫一遍 window 就能认出我们')
      .toBeUndefined();
  });

  it('B7 桥只对自家界面页打开：站点页面一律拿不到', () => {
    const own = loadBridge({ href: 'file:///app/src/renderer/download.html' });
    expect(own.exposed.__ai_browser__, '自家下载页必须拿得到 dl 通道').toBeTruthy();

    // window.open 垫片已经删掉（window.open 改由内核 allow + did-create-window 接管），
    // 之前"按域给桥"的唯一理由随之消失 —— 站点页面不该再看到任何标记。
    const site = loadBridge({ href: 'https://course.example.com/x' });
    expect(site.exposed.__ai_browser__, '站点页面不该被贴我们的标记').toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// ER-008 — 采集器独立失败边界 + 内部 read_observation DTO + 固定兜底 label
//
// DOM 桥的传输契约：extractTree / extractPageContext 是两个独立失败单元；
// 任一失败都不许拖垮另一路成功的结果；公开载荷里不许出现异常原文 /
// read_ok / read_error（那是 PageManager 的投影职责）；DTO 只在 IPC 内部走。
// ---------------------------------------------------------------------------
describe('ER-008 桥采集边界与 read_observation DTO', () => {
  /** 定制 extractTree / extractPageContext 两个 stub 后加载桥。 */
  function loadWithCollectors(extractTree, extractPageContext) {
    const code = readFileSync(BRIDGE, 'utf8');
    const sends = [];
    const listeners = [];
    const ipcRenderer = {
      send(channel, payload) { sends.push({ channel, payload }); },
      invoke: async () => ({ found: false }),
      on(channel, fn) { listeners.push({ channel, fn }); },
    };
    const stubs = {
      electron: { contextBridge: { exposeInMainWorld: () => {} }, ipcRenderer },
      './extractor.cjs': { extractTree, extractPageContext },
      './actions.cjs': { executeAction: () => ({}) },
      './watcher.cjs': { startTracking: () => {} },
      '../shared/ime_guard.cjs': { installPageImeGuard: () => null },
      '../shared/browser_identity.cjs': identityUtil,
    };
    const sandbox = {
      require: (id) => {
        if (id in stubs) return stubs[id];
        throw new Error('unexpected require: ' + id);
      },
      document: { readyState: 'loading', addEventListener() {} },
      URL: (0, URL),
      process: { env: {} },
      window: { addEventListener() {}, location: { href: 'file:///app/src/renderer/download.html' } },
      setTimeout: () => 0,
      console: { error() {}, log() {} },
      module: { exports: {} },
      exports: {},
    };
    vm.runInNewContext(code, sandbox, { filename: BRIDGE });
    return { sends, listeners };
  }

  const realTree = { id: 'root', role: 'generic', label: '主文档', children: [] };
  const realCtx = { modals: [], forms: [], session: {}, auth_wall: null, auth_surface: { present: false, kind: 'none', evidence: [] }, stats: {} };

  it('ER8-B1 双采集器成功：回执带 complete/complete DTO，无 read_ok/read_error', () => {
    const { sends, listeners } = loadWithCollectors(() => realTree, () => realCtx);
    listeners.find((l) => l.channel === 'ai:extract').fn({}, { id: 1 });
    const s = sends.find((x) => x.channel === 'ai:tree');
    expect(s.payload.tree).toEqual(realTree);
    expect(s.payload.context).toEqual(realCtx);
    expect(s.payload.__read_observation.tree).toEqual({ status: 'complete', reason_code: null });
    expect(s.payload.__read_observation.dom_context).toEqual({ status: 'complete', reason_code: null });
    expect('read_ok' in s.payload.context).toBe(false);
    expect('read_error' in s.payload.context).toBe(false);
  });

  it('ER8-B2 树成功、上下文采集崩：好树原样保留，只有 dom_context 声明失败；异常原文不进载荷', () => {
    const boom = new Error('extractPageContext: getComputedStyle on detached node');
    const { sends, listeners } = loadWithCollectors(() => realTree, () => { throw boom; });
    listeners.find((l) => l.channel === 'ai:extract').fn({}, { id: 2 });
    const s = sends.find((x) => x.channel === 'ai:tree');
    expect(s.payload.tree).toEqual(realTree); // 树没被兜底占位替换
    expect(s.payload.context).toEqual({ modals: [], forms: [], session: {}, auth_wall: null, auth_surface: null, stats: {} });
    expect(s.payload.__read_observation.tree).toEqual({ status: 'complete', reason_code: null });
    expect(s.payload.__read_observation.dom_context).toEqual({ status: 'failed', reason_code: 'bridge_read_error' });
    // 异常原文一个字都不进公开载荷（含内部 DTO）
    expect(JSON.stringify(s.payload)).not.toContain('getComputedStyle');
  });

  it('ER8-B3 树采集崩、上下文成功：兜底树 label 是固定字面量，tree 声明失败；上下文原样保留', () => {
    const boom = new Error('extractTree: document.cookie SecurityError');
    const { sends, listeners } = loadWithCollectors(() => { throw boom; }, () => realCtx);
    listeners.find((l) => l.channel === 'ai:extract').fn({}, { id: 3 });
    const s = sends.find((x) => x.channel === 'ai:tree');
    expect(s.payload.tree.label).toBe('[error: tree extraction failed]');
    expect(s.payload.__read_observation.tree).toEqual({ status: 'failed', reason_code: 'bridge_read_error' });
    expect(s.payload.__read_observation.dom_context).toEqual({ status: 'complete', reason_code: null });
    expect(s.payload.context).toEqual(realCtx);
    expect(JSON.stringify(s.payload)).not.toContain('SecurityError');
  });

  it('ER8-B4 双采集器都崩：两个来源都声明 bridge_read_error，兜底树 label 固定，异常原文全灭', () => {
    const { sends, listeners } = loadWithCollectors(
      () => { throw new Error('tree boomSecret'); },
      () => { throw new Error('ctx boomSecret'); },
    );
    listeners.find((l) => l.channel === 'ai:extract').fn({}, { id: 4 });
    const s = sends.find((x) => x.channel === 'ai:tree');
    expect(s.payload.__read_observation.tree).toEqual({ status: 'failed', reason_code: 'bridge_read_error' });
    expect(s.payload.__read_observation.dom_context).toEqual({ status: 'failed', reason_code: 'bridge_read_error' });
    expect(s.payload.tree.label).toBe('[error: tree extraction failed]');
    expect(JSON.stringify(s.payload)).not.toContain('boomSecret');
  });

  it('ER8-B5 context-only 读法：上下文崩 → 兼容壳 + failed DTO，tree 恒为 not_requested', () => {
    const { sends, listeners } = loadWithCollectors(() => realTree, () => { throw new Error('ctx-only boomSecret'); });
    listeners.find((l) => l.channel === 'ai:context').fn({}, { id: 5 });
    const s = sends.find((x) => x.channel === 'ai:tree');
    expect(s.payload.tree).toBeNull();
    expect(s.payload.context).toEqual({ modals: [], forms: [], session: {}, auth_wall: null, auth_surface: null, stats: {} });
    expect(s.payload.__read_observation.tree).toEqual({ status: 'not_requested', reason_code: null });
    expect(s.payload.__read_observation.dom_context).toEqual({ status: 'failed', reason_code: 'bridge_read_error' });
    expect(JSON.stringify(s.payload)).not.toContain('boomSecret');
  });

  it('ER8-B6 context-only 读法成功：上下文原样透传，tree not_requested', () => {
    const { sends, listeners } = loadWithCollectors(() => realTree, () => realCtx);
    listeners.find((l) => l.channel === 'ai:context').fn({}, { id: 6 });
    const s = sends.find((x) => x.channel === 'ai:tree');
    expect(s.payload.context).toEqual(realCtx);
    expect(s.payload.__read_observation.tree).toEqual({ status: 'not_requested', reason_code: null });
    expect(s.payload.__read_observation.dom_context).toEqual({ status: 'complete', reason_code: null });
  });

  it('ER8-B7 失败壳 modals:[] 是兼容形状，不由桥标注 status —— status 只在 DTO 里', () => {
    // 设计 §2.4：失败壳允许保留 legacy modals:[]，但 status=failed 只出现在
    // DTO 上 —— 调用方必须看 DTO，不许把数组当"确认无弹窗"。
    const { sends, listeners } = loadWithCollectors(() => realTree, () => { throw new Error('x'); });
    listeners.find((l) => l.channel === 'ai:extract').fn({}, { id: 7 });
    const s = sends.find((x) => x.channel === 'ai:tree');
    expect(Array.isArray(s.payload.context.modals)).toBe(true);
    expect('status' in s.payload.context).toBe(false);
    expect('read_status' in s.payload.context).toBe(false);
  });
});
