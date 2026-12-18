import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  bindTextEditingContextMenu,
  bindPageContextMenu,
  createPageContextMenuTemplate,
  createBrowserShortcutActions,
  createApplicationMenuTemplate,
  createTextEditingContextMenuTemplate,
  toggleWebContentsDevTools,
  setWebContentsDevToolsMode,
} from '../src/main/desktop_menu.js';

function findMenuItem(template, label) {
  for (const menu of template) {
    for (const item of menu.submenu || []) {
      if (item.label === label) return item;
    }
  }
  return null;
}

describe('桌面菜单与开发者工具快捷键', () => {
  it('macOS 使用 Option+Command+I，不暴露 Windows 的 F12 菜单项', () => {
    const toggle = vi.fn();
    const template = createApplicationMenuTemplate({
      platform: 'darwin',
      appName: 'AI Browser',
      onToggleDevTools: toggle,
    });

    expect(findMenuItem(template, '开发者工具')?.accelerator).toBe('Alt+Command+I');
    expect(findMenuItem(template, '开发者工具 (F12)')).toBeNull();
    findMenuItem(template, '开发者工具').click();
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('Windows 同时支持 Ctrl+Shift+I 与 F12，且都指向同一个切换动作', () => {
    const toggle = vi.fn();
    const template = createApplicationMenuTemplate({
      platform: 'win32',
      appName: 'AI Browser',
      onToggleDevTools: toggle,
    });

    expect(findMenuItem(template, '开发者工具')?.accelerator).toBe('Control+Shift+I');
    expect(findMenuItem(template, '开发者工具 (F12)')?.accelerator).toBe('F12');
    findMenuItem(template, '开发者工具').click();
    findMenuItem(template, '开发者工具 (F12)').click();
    expect(toggle).toHaveBeenCalledTimes(2);
  });

  it('Linux 使用 Ctrl+Shift+I，不绑定 F12', () => {
    const template = createApplicationMenuTemplate({
      platform: 'linux',
      onToggleDevTools() {},
    });
    expect(findMenuItem(template, '开发者工具')?.accelerator).toBe('Control+Shift+I');
    expect(findMenuItem(template, '开发者工具 (F12)')).toBeNull();
  });
});

describe('开发者工具布局选择', () => {
  it('提供右侧、左侧、底部和可重新停靠的浮动窗口', () => {
    const setMode = vi.fn();
    const template = createApplicationMenuTemplate({
      platform: 'darwin',
      onSetDevToolsMode: setMode,
    });
    const positionMenu = findMenuItem(template, '开发者工具位置');
    expect(positionMenu?.submenu.map(item => item.label)).toEqual([
      '停靠在右侧', '停靠在左侧', '停靠在底部', '独立浮动窗口（可重新停靠）',
    ]);
    for (const [label, mode] of [
      ['停靠在右侧', 'right'],
      ['停靠在左侧', 'left'],
      ['停靠在底部', 'bottom'],
      ['独立浮动窗口（可重新停靠）', 'undocked'],
    ]) {
      positionMenu.submenu.find(item => item.label === label).click();
      expect(setMode).toHaveBeenLastCalledWith(mode);
    }
  });
});

describe('可编辑文本框右键菜单', () => {
  it('按 Chromium editFlags 启用撤销、剪切、复制、粘贴和全选', () => {
    const template = createTextEditingContextMenuTemplate({
      canUndo: true,
      canRedo: false,
      canCut: true,
      canCopy: false,
      canPaste: true,
      canDelete: false,
      canSelectAll: true,
    });
    const roles = Object.fromEntries(
      template.filter(item => item.role).map(item => [item.role, item.enabled]),
    );

    expect(roles.undo).toBe(true);
    expect(roles.redo).toBe(false);
    expect(roles.cut).toBe(true);
    expect(roles.copy).toBe(false);
    expect(roles.paste).toBe(true);
    expect(roles.delete).toBe(false);
    expect(roles.selectAll).toBe(true);
    expect(template.filter(item => item.type === 'separator')).toHaveLength(2);
  });

  it('只为可编辑控件弹出原生菜单，并使用当前 BrowserWindow', () => {
    const webContents = new EventEmitter();
    const window = { id: 'main-window' };
    const popup = vi.fn();
    let builtTemplate;
    const Menu = {
      buildFromTemplate(template) {
        builtTemplate = template;
        return { popup };
      },
    };

    const unbind = bindTextEditingContextMenu({ webContents, Menu, window });
    const handler = webContents.listeners('context-menu')[0];
    expect(handler).toBeTypeOf('function');

    handler({}, { isEditable: false, editFlags: { canPaste: true } });
    expect(popup).not.toHaveBeenCalled();

    handler({}, {
      isEditable: true,
      editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
    });
    expect(Menu.buildFromTemplate).toBeTypeOf('function');
    expect(builtTemplate.find(item => item.role === 'paste').enabled).toBe(true);
    expect(popup).toHaveBeenCalledWith({ window });

    unbind();
    expect(webContents.listenerCount('context-menu')).toBe(0);
  });

  it('缺少 editFlags 时也能安全生成禁用态菜单', () => {
    const template = createTextEditingContextMenuTemplate();
    expect(template.filter(item => item.role).every(item => item.enabled === false)).toBe(true);
  });
});


describe('DevTools 实际切换', () => {
  it('快捷键默认把当前页 DevTools 停靠在右侧', () => {
    const wc = {
      isDevToolsOpened: vi.fn(() => false),
      openDevTools: vi.fn(),
      closeDevTools: vi.fn(),
    };
    expect(toggleWebContentsDevTools(wc)).toBe(true);
    expect(wc.openDevTools).toHaveBeenCalledWith({ mode: 'right' });
    expect(wc.closeDevTools).not.toHaveBeenCalled();
  });

  it('可以切换到左侧、底部或可重新停靠的独立窗口', () => {
    for (const mode of ['left', 'bottom', 'undocked']) {
      const wc = {
        isDevToolsOpened: vi.fn(() => false),
        openDevTools: vi.fn(),
        closeDevTools: vi.fn(),
      };
      expect(setWebContentsDevToolsMode(wc, mode)).toBe(true);
      expect(wc.openDevTools).toHaveBeenCalledWith({ mode });
      expect(wc.closeDevTools).not.toHaveBeenCalled();
    }
  });

  it('切换已打开的 DevTools 布局时先关闭旧布局，再打开新布局', () => {
    const calls = [];
    const wc = {
      isDevToolsOpened: vi.fn(() => true),
      closeDevTools: vi.fn(() => calls.push('close')),
      openDevTools: vi.fn(options => calls.push(['open', options.mode])),
    };
    expect(setWebContentsDevToolsMode(wc, 'bottom')).toBe(true);
    expect(calls).toEqual(['close', ['open', 'bottom']]);
  });

  it('拒绝未知 DevTools 布局', () => {
    const wc = {
      isDevToolsOpened: vi.fn(() => false),
      openDevTools: vi.fn(),
      closeDevTools: vi.fn(),
    };
    expect(setWebContentsDevToolsMode(wc, 'floating-ish')).toBe(false);
    expect(wc.openDevTools).not.toHaveBeenCalled();
  });

  it('再次调用关闭已经打开的 DevTools', () => {
    const wc = {
      isDevToolsOpened: vi.fn(() => true),
      openDevTools: vi.fn(),
      closeDevTools: vi.fn(),
    };
    expect(toggleWebContentsDevTools(wc)).toBe(true);
    expect(wc.closeDevTools).toHaveBeenCalledTimes(1);
    expect(wc.openDevTools).not.toHaveBeenCalled();
  });

  it('没有可操作的 WebContents 时不抛错、不假报成功', () => {
    expect(toggleWebContentsDevTools(null)).toBe(false);
    expect(toggleWebContentsDevTools({})).toBe(false);
  });
});


describe('浏览器页面右键菜单', () => {
  it('可编辑页面提供真实的撤销、剪切、复制、粘贴、纯文本粘贴和全选操作', () => {
    const calls = [];
    const webContents = Object.fromEntries(
      ['undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'delete', 'selectAll']
        .map(name => [name, () => calls.push(name)]),
    );
    const template = createPageContextMenuTemplate({
      params: {
        isEditable: true,
        editFlags: {
          canUndo: true, canRedo: true, canCut: true, canCopy: true,
          canPaste: true, canDelete: true, canSelectAll: true,
        },
      },
      webContents,
    });

    for (const [label, action] of [
      ['撤销', 'undo'], ['重做', 'redo'], ['剪切', 'cut'], ['复制', 'copy'],
      ['粘贴', 'paste'], ['粘贴为纯文本', 'pasteAndMatchStyle'], ['删除', 'delete'], ['全选', 'selectAll'],
    ]) {
      const item = template.find(x => x.label === label);
      expect(item, label).toBeTruthy();
      expect(item.enabled, label).toBe(true);
      item.click();
      expect(calls).toContain(action);
    }
  });

  it('网页选中文字时显示可用的复制，不把空白右键误报成可复制', () => {
    const copy = vi.fn();
    const webContents = { copy, selectAll: vi.fn(), reload: vi.fn() };
    const selected = createPageContextMenuTemplate({
      params: { selectionText: '百度搜索框' }, webContents,
    });
    const copyItem = selected.find(x => x.label === '复制');
    expect(copyItem?.enabled).toBe(true);
    copyItem.click();
    expect(copy).toHaveBeenCalledOnce();

    const empty = createPageContextMenuTemplate({ params: {}, webContents });
    expect(empty.find(x => x.label === '复制')?.enabled).toBe(false);
  });

  it('链接右键提供新标签页打开和复制链接地址', () => {
    const onOpenLink = vi.fn();
    const onCopyLink = vi.fn();
    const template = createPageContextMenuTemplate({
      params: { linkURL: 'https://example.com/path' },
      webContents: {},
      actions: { onOpenLink, onCopyLink },
    });
    template.find(x => x.label === '在新标签页中打开链接').click();
    template.find(x => x.label === '复制链接地址').click();
    expect(onOpenLink).toHaveBeenCalledWith('https://example.com/path');
    expect(onCopyLink).toHaveBeenCalledWith('https://example.com/path');
  });

  it('页面 WebContents 绑定自己的右键菜单，并在销毁解绑时移除监听', () => {
    const webContents = new EventEmitter();
    const popup = vi.fn();
    const preventDefault = vi.fn();
    const Menu = { buildFromTemplate: vi.fn(() => ({ popup })) };
    const unbind = bindPageContextMenu({ webContents, Menu, window: { id: 9 } });
    expect(webContents.listenerCount('context-menu')).toBe(1);
    webContents.emit('context-menu', { preventDefault }, { selectionText: 'selected' });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(Menu.buildFromTemplate).toHaveBeenCalledOnce();
    expect(popup).toHaveBeenCalledWith({ window: { id: 9 } });
    unbind();
    expect(webContents.listenerCount('context-menu')).toBe(0);
  });
});

describe('浏览器常用快捷键', () => {
  it('将刷新、新建/关闭标签、地址栏、标签切换映射到浏览器动作', () => {
    const actions = {
      onNewTab: vi.fn(), onNewPrivateTab: vi.fn(), onCloseTab: vi.fn(), onReload: vi.fn(),
      onHardReload: vi.fn(), onPrint: vi.fn(), onFocusAddress: vi.fn(),
      onNextTab: vi.fn(), onPreviousTab: vi.fn(), onSelectTab: vi.fn(),
      onCloseWindow: vi.fn(),
    };
    const template = createApplicationMenuTemplate({ platform: 'darwin', actions });
    const items = template.flatMap(menu => menu.submenu || []);
    const byAccelerator = accelerator => items.find(item => item.accelerator === accelerator);

    expect(byAccelerator('CommandOrControl+R')?.label).toBe('重新加载页面');
    expect(byAccelerator('CommandOrControl+W')?.label).toBe('关闭标签页');
    expect(byAccelerator('CommandOrControl+T')?.label).toBe('新建标签页');
    expect(byAccelerator('CommandOrControl+Shift+N')?.label).toBe('新建无痕标签页');
    expect(byAccelerator('CommandOrControl+L')?.label).toBe('聚焦地址栏');
    expect(byAccelerator('CommandOrControl+Shift+R')?.label).toBe('强制重新加载');
    expect(byAccelerator('CommandOrControl+P')?.label).toBe('打印页面');
    expect(byAccelerator('CommandOrControl+1')?.label).toBe('切换到标签页 1');
    expect(items.some(item => item.role === 'close')).toBe(false);
    // macOS 原生全屏用系统标准 Control+Command+F；F11 留给 Windows/Linux
    expect(byAccelerator('Control+Command+F')?.role).toBe('togglefullscreen');

    byAccelerator('CommandOrControl+R').click();
    byAccelerator('CommandOrControl+W').click();
    byAccelerator('CommandOrControl+T').click();
    byAccelerator('CommandOrControl+L').click();
    byAccelerator('CommandOrControl+Shift+R').click();
    byAccelerator('CommandOrControl+P').click();
    byAccelerator('CommandOrControl+1').click();
    expect(actions.onReload).toHaveBeenCalledOnce();
    expect(actions.onCloseTab).toHaveBeenCalledOnce();
    expect(actions.onNewTab).toHaveBeenCalledOnce();
    expect(actions.onFocusAddress).toHaveBeenCalledOnce();
    expect(actions.onHardReload).toHaveBeenCalledOnce();
    expect(actions.onPrint).toHaveBeenCalledOnce();
    expect(actions.onSelectTab).toHaveBeenCalledWith(1);
  });
});


describe('快捷键动作路由', () => {
  it('Command+W 关闭当前标签而不是窗口；刷新只作用于活动页', () => {
    const calls = [];
    const pageManager = {
      activeTab: 2,
      tabs: new Map([[1, {}], [2, {}]]),
      closeTab: vi.fn(id => { calls.push(['closeTab', id]); return true; }),
      setActive: vi.fn(() => true),
      back: vi.fn(() => true),
    };
    const wc = { reload: vi.fn(), reloadIgnoringCache: vi.fn() };
    const closeWindow = vi.fn();
    const refreshTabBar = vi.fn();
    const hideGroupPanel = vi.fn();
    const newPrivateTab = vi.fn(() => 3);
    const actions = createBrowserShortcutActions({
      pageManager, getActiveWebContents: () => wc, newPrivateTab,
      closeWindow, refreshTabBar, hideGroupPanel,
    });

    expect(actions.onCloseTab()).toBe(true);
    expect(pageManager.closeTab).toHaveBeenCalledWith(2);
    expect(closeWindow).not.toHaveBeenCalled();
    expect(hideGroupPanel).toHaveBeenCalledOnce();
    expect(refreshTabBar).toHaveBeenCalledOnce();
    expect(actions.onReload()).toBe(true);
    expect(wc.reload).toHaveBeenCalledOnce();
    expect(actions.onHardReload()).toBe(true);
    expect(wc.reloadIgnoringCache).toHaveBeenCalledOnce();
    expect(actions.onNewPrivateTab()).toBe(3);
    expect(newPrivateTab).toHaveBeenCalledOnce();
  });

  it('切换标签快捷键只选择现存 tab，9 代表最后一个', () => {
    const pageManager = {
      activeTab: 2,
      tabs: new Map([[1, {}], [2, {}], [3, {}]]),
      setActive: vi.fn(() => true),
    };
    const refreshTabBar = vi.fn();
    const actions = createBrowserShortcutActions({ pageManager, refreshTabBar });
    expect(actions.onNextTab()).toBe(true);
    expect(pageManager.setActive).toHaveBeenLastCalledWith(3);
    expect(actions.onSelectTab(1)).toBe(true);
    expect(pageManager.setActive).toHaveBeenLastCalledWith(1);
    expect(actions.onSelectTab(9)).toBe(true);
    expect(pageManager.setActive).toHaveBeenLastCalledWith(3);
    expect(actions.onSelectTab(8)).toBe(false);
    expect(refreshTabBar).toHaveBeenCalledTimes(3);
  });
});


describe('Windows 浏览器快捷键', () => {
  function flatten(template) {
    return template.flatMap(menu => menu.submenu || []);
  }
  function itemByAccelerator(items, accelerator) {
    return items.find(item => item.accelerator === accelerator);
  }

  it('提供 Windows 原生刷新、强制刷新、标签切换和下载快捷键', () => {
    const actions = {
      onReload: vi.fn(), onHardReload: vi.fn(),
      onPreviousTab: vi.fn(), onNextTab: vi.fn(), onDownloads: vi.fn(),
    };
    const template = createApplicationMenuTemplate({ platform: 'win32', actions });
    const items = flatten(template);

    expect(itemByAccelerator(items, 'F5')?.label).toBe('刷新页面 (F5)');
    expect(itemByAccelerator(items, 'Control+F5')?.label).toBe('强制刷新 (Ctrl+F5)');
    expect(itemByAccelerator(items, 'Shift+F5')?.label).toBe('强制刷新 (Shift+F5)');
    expect(itemByAccelerator(items, 'Control+PageUp')?.label).toBe('上一标签页 (Ctrl+PageUp)');
    expect(itemByAccelerator(items, 'Control+PageDown')?.label).toBe('下一标签页 (Ctrl+PageDown)');
    expect(itemByAccelerator(items, 'Control+J')?.label).toBe('下载记录');
    expect(itemByAccelerator(items, 'Control+Shift+J')?.label).toContain('开发者工具');
    expect(itemByAccelerator(items, 'F11')?.role).toBe('togglefullscreen');
    expect(itemByAccelerator(items, 'F12')?.label).toBe('开发者工具 (F12)');

    itemByAccelerator(items, 'F5').click();
    itemByAccelerator(items, 'Control+F5').click();
    itemByAccelerator(items, 'Shift+F5').click();
    itemByAccelerator(items, 'Control+PageUp').click();
    itemByAccelerator(items, 'Control+PageDown').click();
    itemByAccelerator(items, 'Control+J').click();
    expect(actions.onReload).toHaveBeenCalledOnce();
    expect(actions.onHardReload).toHaveBeenCalledTimes(2);
    expect(actions.onPreviousTab).toHaveBeenCalledOnce();
    expect(actions.onNextTab).toHaveBeenCalledOnce();
    expect(actions.onDownloads).toHaveBeenCalledOnce();
  });

  it('Windows 通用 Ctrl 快捷键仍然保留，并且 Ctrl+W 不是关闭窗口', () => {
    const template = createApplicationMenuTemplate({ platform: 'win32' });
    const items = flatten(template);
    expect(itemByAccelerator(items, 'CommandOrControl+T')?.label).toBe('新建标签页');
    expect(itemByAccelerator(items, 'CommandOrControl+W')?.label).toBe('关闭标签页');
    expect(itemByAccelerator(items, 'CommandOrControl+R')?.label).toBe('重新加载页面');
    expect(itemByAccelerator(items, 'CommandOrControl+L')?.label).toBe('聚焦地址栏');
    expect(itemByAccelerator(items, 'CommandOrControl+1')?.label).toBe('切换到标签页 1');
    expect(itemByAccelerator(items, 'CommandOrControl+Shift+W')?.label).toBe('关闭窗口');
    expect(items.some(item => item.role === 'close')).toBe(false);
  });
});


describe('下载快捷键动作', () => {
  it('Ctrl+J 对应的动作打开下载管理页并刷新标签栏', () => {
    const openDownloads = vi.fn(() => 7);
    const refreshTabBar = vi.fn();
    const actions = createBrowserShortcutActions({
      pageManager: { tabs: new Map(), activeTab: null },
      openDownloads,
      refreshTabBar,
    });
    expect(actions.onDownloads()).toBe(7);
    expect(openDownloads).toHaveBeenCalledOnce();
    expect(refreshTabBar).toHaveBeenCalledOnce();
  });
});
