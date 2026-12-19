// tests/test_group_panel_lifecycle.js — 悬停预览层与常驻页面层的生命周期/关闭仲裁。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  createView: vi.fn(),
  attach: vi.fn(),
  detach: vi.fn(),
  raise: vi.fn(),
  // group_panel 用 childrenOf() 判断视图是否已在最上层；mock 必须跟真模块同形，
  // 漏掉会抛错被 catch 成"未置顶"，每次 show 都误调 raise。
  childrenOf: vi.fn(),
}));

vi.mock('../src/main/view_layer.js', () => native);
import { createGroupPanel } from '../src/main/group_panel.js';

function makeView() {
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  const webContents = {
    isDestroyed: () => false,
    mainFrame: { detached: false },
    loadFile: vi.fn(() => Promise.resolve()),
    on: vi.fn(),
    executeJavaScript: vi.fn(() => Promise.resolve()),
  };
  return {
    webContents,
    setBackgroundColor: vi.fn(),
    setBorderRadius: vi.fn(),
    setVisible: vi.fn(),
    getBounds: () => ({ ...bounds }),
    setBounds: vi.fn((next) => { bounds = { ...next }; }),
  };
}

function makeHarness() {
  const views = [];
  const win = {
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 100, y: 200, width: 1200, height: 800 }),
    contentView: { children: [] },
  };
  const tabs = [
    { id: 1, group: 'agent:a', title: 'A', url: 'https://a.example', active: false },
    { id: 2, group: 'agent:a', title: 'B', url: 'https://b.example', active: true },
  ];
  let cursor = { x: 140, y: 250 };
  let pageBox = { x: 8, y: 84, width: 900, height: 700 };
  native.createView.mockImplementation(() => {
    const v = makeView();
    views.push(v);
    return v;
  });
  native.attach.mockImplementation((_win, v) => {
    if (!win.contentView.children.includes(v)) win.contentView.children.push(v);
  });
  native.raise.mockImplementation((_win, v) => {
    win.contentView.children = win.contentView.children.filter((x) => x !== v);
    win.contentView.children.push(v);
  });
  native.detach.mockImplementation((_win, v) => {
    win.contentView.children = win.contentView.children.filter((x) => x !== v);
  });
  native.childrenOf.mockImplementation((w) => (w && w.contentView && w.contentView.children) || []);

  const panel = createGroupPanel({
    getWindow: () => win,
    getPageManager: () => ({
      listTabs: () => tabs,
      groupMeta: () => ({ kind: 'agent', label: 'Claude', color: '#7c6cf0', limit: 8 }),
    }),
    getCursorScreenPoint: () => ({ ...cursor }),
    getPageBox: () => ({ ...pageBox }),
  });
  const h = {
    panel, views, win,
    setCursor(point) { cursor = point; },
    setPageBox(box) { pageBox = { ...box }; },
    topView() { return win.contentView.children[win.contentView.children.length - 1] || null; },
  };
  Object.defineProperty(h, 'view', { get: () => views[0] });
  return h;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('悬停预览层的关闭仲裁', () => {
  it('迟到的 leave 到期时，鼠标仍在面板里就不能收起', () => {
    const h = makeHarness();
    h.panel.show({ group: 'agent:a', mode: 'list', anchorLeft: 20 });
    expect(h.panel.isVisible()).toBe(true);

    // 模拟 gp:enter 已经发生，但另一个 WebContents 的旧 leave 后到。
    h.panel.cancelHide();
    h.setCursor({ x: 140, y: 250 }); // content origin(100,200) + panel-local(40,50)
    h.panel.scheduleHide();
    vi.advanceTimersByTime(250);

    expect(h.panel.isVisible()).toBe(true);
    expect(h.view.setVisible).toHaveBeenLastCalledWith(true);
  });

  it('迟到的 panel leave 到期时，鼠标已回到标签行也不能收起', () => {
    const h = makeHarness();
    h.panel.show({ group: 'agent:a', mode: 'list', anchorLeft: 20 });
    h.setCursor({ x: 140, y: 218 }); // content origin + 标签行 y=18
    h.panel.scheduleHide();
    vi.advanceTimersByTime(250);

    expect(h.panel.isVisible()).toBe(true);
  });

  it('鼠标离开面板和标签行后，宽限期结束正常收起', () => {
    const h = makeHarness();
    h.panel.show({ group: 'agent:a', mode: 'list', anchorLeft: 20 });
    h.setCursor({ x: 900, y: 700 }); // outside panel
    h.panel.scheduleHide();
    vi.advanceTimersByTime(250);

    expect(h.panel.isVisible()).toBe(false);
    expect(h.view.setVisible).toHaveBeenLastCalledWith(false);
  });

  it('原生 WebContentsView 本身设置 12px 圆角裁剪', () => {
    const h = makeHarness();
    h.panel.show({ group: 'agent:a', mode: 'list', anchorLeft: 20 });
    expect(h.view.setBackgroundColor).toHaveBeenCalledWith('#FDFCFA');
    expect(h.view.setBorderRadius).toHaveBeenCalledWith(12);
    expect(h.panel.state().native_border_radius).toBe(12);
  });

  it('refresh 的几何没有变化时不重复 setBounds 或重排原生视图层级', () => {
    const h = makeHarness();
    h.panel.show({ group: 'agent:a', mode: 'list', anchorLeft: 20 });
    expect(h.view.setBounds).toHaveBeenCalledTimes(1);
    expect(native.raise).not.toHaveBeenCalled();

    h.panel.refresh();
    expect(h.view.setBounds).toHaveBeenCalledTimes(1);
    expect(native.raise).not.toHaveBeenCalled();
  });
});

describe('标签组大页面层（page）', () => {
  it('page 铺满页面盒子，再点同组收起，换组直接换页', () => {
    const h = makeHarness();
    expect(h.panel.show({ group: 'agent:a', mode: 'page' })).toBe(true);
    expect(h.panel.isPageMode()).toBe(true);
    expect(h.view.getBounds()).toEqual({ x: 8, y: 84, width: 900, height: 700 });
    expect(h.panel.state().page).toBe('agent:a');

    // 再点同一组 = 收起（开关）
    expect(h.panel.show({ group: 'agent:a', mode: 'page' })).toBe(false);
    expect(h.panel.isVisible()).toBe(false);

    // 打开后鼠标离开不会收起（它是页面，不是悬停浮层）
    expect(h.panel.show({ group: 'agent:a', mode: 'page' })).toBe(true);
    h.panel.scheduleHide();
    vi.advanceTimersByTime(500);
    expect(h.panel.isVisible()).toBe(true);
  });

  it('页面盒子变化时 relayoutPage 跟着重摆', () => {
    const h = makeHarness();
    h.panel.show({ group: 'agent:a', mode: 'page' });
    h.setPageBox({ x: 16, y: 96, width: 800, height: 600 });
    expect(h.panel.relayoutPage()).toBe(true);
    expect(h.view.getBounds()).toEqual({ x: 16, y: 96, width: 800, height: 600 });
  });

  it('没有页面时 relayoutPage 不做任何事', () => {
    const h = makeHarness();
    h.panel.show({ group: 'agent:a', mode: 'list', anchorLeft: 20 });
    expect(h.panel.relayoutPage()).toBe(false);
  });
});

describe('两层共存：页面开着时悬停预览照常工作', () => {
  it('页面层与预览层各用各的视图，预览浮在页面之上，页面不会顶掉预览', () => {
    const h = makeHarness();
    h.panel.show({ group: 'agent:a', mode: 'page' });
    const pageView = h.views[0];
    expect(pageView.getBounds()).toEqual({ x: 8, y: 84, width: 900, height: 700 });

    // 页面开着时悬停标签组：竖列表必须能开（曾经被忽略的 bug）
    expect(h.panel.show({ group: 'agent:a', mode: 'list', anchorLeft: 20 })).toBe(true);
    const previewView = h.views[1];
    expect(previewView).toBeTruthy();
    expect(previewView).not.toBe(pageView);
    expect(h.panel.isPageMode()).toBe(true);
    expect(h.panel.state().page).toBe('agent:a');
    expect(h.panel.state().open).toBe('agent:a');
    expect(h.panel.state().mode).toBe('list');
    expect(h.topView()).toBe(previewView);   // 浮层在页面之上

    // 页面开的同一组，悬停单页预览也要能切换过去
    expect(h.panel.show({ mode: 'tab', tab: 2, anchorLeft: 100, anchorTop: 42 })).toBe(true);
    expect(h.panel.state().page).toBe('agent:a');
    expect(h.panel.state().mode).toBe('tab');
    expect(h.topView()).toBe(previewView);

    // 周期 refresh 同步页面内容时不得把页面重新置顶盖住预览
    h.panel.refresh();
    expect(h.topView()).toBe(previewView);
    expect(h.panel.state().page).toBe('agent:a');
    expect(pageView.setVisible).toHaveBeenLastCalledWith(true);
  });

  it('只收起预览不伤页面；只收起页面不伤预览；重开页面会先收预览', () => {
    const h = makeHarness();
    h.panel.show({ group: 'agent:a', mode: 'page' });
    h.panel.show({ mode: 'tab', tab: 2, anchorLeft: 100, anchorTop: 42 });
    h.panel.hidePreviewTab();
    expect(h.panel.isPageMode()).toBe(true);
    expect(h.panel.state().open).toBe(null);
    expect(h.panel.state().mode).toBe('list');

    h.panel.show({ group: 'agent:a', mode: 'list', anchorLeft: 20 });
    expect(h.panel.isVisible()).toBe(true);
    h.panel.hidePage();
    expect(h.panel.isPageMode()).toBe(false);
    expect(h.panel.isVisible()).toBe(true);      // 预览还在
    expect(h.panel.state().open).toBe('agent:a');

    // 打开页面时先收起预览
    h.panel.show({ group: 'agent:a', mode: 'page' });
    expect(h.panel.isPageMode()).toBe(true);
    expect(h.panel.state().open).toBe(null);
  });
});
