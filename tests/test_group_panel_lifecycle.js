// tests/test_group_panel_lifecycle.js — 两个 WebContents 之间的悬停关闭竞态。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  createView: vi.fn(),
  attach: vi.fn(),
  detach: vi.fn(),
  raise: vi.fn(),
  // group_panel.place() 用 childrenOf() 判断视图是否已在最上层；mock 必须跟真模块
  // 同形，漏掉会抛错被 catch 成"未置顶"，每次 show 都误调 raise。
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
  const view = makeView();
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
  native.createView.mockReturnValue(view);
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
  });
  return {
    panel, view, win,
    setCursor(point) { cursor = point; },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('标签组浮层的关闭仲裁', () => {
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
