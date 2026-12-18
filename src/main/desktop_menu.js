/**
 * Native desktop menus for the browser chrome.
 *
 * Keep menu policy independent from Electron so platform accelerators and
 * editable-field behavior can be tested without launching a desktop session.
 */

export function createApplicationMenuTemplate({
  platform = process.platform,
  appName = 'BFace',
  onToggleDevTools = () => {},
  onSetDevToolsMode = () => {},
  actions = {},
} = {}) {
  const toggleDevTools = () => onToggleDevTools('right');
  const setDevToolsMode = mode => () => onSetDevToolsMode(mode);
  const action = name => (...args) => {
    try { return typeof actions[name] === 'function' ? actions[name](...args) : undefined; }
    catch (error) {
      // Menu callbacks run in the main process. A failed shortcut must not
      // take down the browser process; the owning action reports its own error.
      try { console.error('[desktop-menu] action failed:', name, error && error.message); } catch {}
      return undefined;
    }
  };
  const devToolsItems = [
    {
      label: '开发者工具',
      accelerator: platform === 'darwin' ? 'Alt+Command+I' : 'Control+Shift+I',
      click: toggleDevTools,
    },
  ];

  // F12 is the conventional Windows DevTools key. On macOS it is commonly
  // reserved for system/media behavior; use Option+Command+I there instead.
  if (platform === 'win32') {
    devToolsItems.push(
      { label: '开发者工具 (F12)', accelerator: 'F12', click: toggleDevTools },
      { label: '开发者工具 (Ctrl+Shift+J)', accelerator: 'Control+Shift+J', click: toggleDevTools },
    );
  }

  const appMenu = platform === 'darwin'
    ? {
        label: appName,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      }
    : {
        label: '文件',
        submenu: [{ role: 'quit' }],
      };

  const windowsBrowserShortcuts = platform === 'win32' ? [
    { label: '刷新页面 (F5)', accelerator: 'F5', click: action('onReload') },
    { label: '强制刷新 (Ctrl+F5)', accelerator: 'Control+F5', click: action('onHardReload') },
    { label: '强制刷新 (Shift+F5)', accelerator: 'Shift+F5', click: action('onHardReload') },
    { label: '上一标签页 (Ctrl+PageUp)', accelerator: 'Control+PageUp', click: action('onPreviousTab') },
    { label: '下一标签页 (Ctrl+PageDown)', accelerator: 'Control+PageDown', click: action('onNextTab') },
    { label: '下载记录', accelerator: 'Control+J', click: action('onDownloads') },
    { type: 'separator' },
  ] : [];

  const tabItems = [
    { label: '新建标签页', accelerator: 'CommandOrControl+T', click: action('onNewTab') },
    { label: '新建无痕标签页', accelerator: 'CommandOrControl+Shift+N', click: action('onNewPrivateTab') },
    { label: '关闭标签页', accelerator: 'CommandOrControl+W', click: action('onCloseTab') },
    { type: 'separator' },
    { label: '重新加载页面', accelerator: 'CommandOrControl+R', click: action('onReload') },
    ...windowsBrowserShortcuts,
    { label: '强制重新加载', accelerator: 'CommandOrControl+Shift+R', click: action('onHardReload') },
    { label: '返回', accelerator: platform === 'darwin' ? 'Command+[' : 'Alt+Left', click: action('onBack') },
    { label: '前进', accelerator: platform === 'darwin' ? 'Command+]' : 'Alt+Right', click: action('onForward') },
    { label: '打印页面', accelerator: 'CommandOrControl+P', click: action('onPrint') },
    { type: 'separator' },
    { label: '聚焦地址栏', accelerator: 'CommandOrControl+L', click: action('onFocusAddress') },
    { type: 'separator' },
    {
      label: '上一标签页',
      accelerator: platform === 'darwin' ? 'Command+Option+Left' : 'Control+Shift+Tab',
      click: action('onPreviousTab'),
    },
    {
      label: '下一标签页',
      accelerator: platform === 'darwin' ? 'Command+Option+Right' : 'Control+Tab',
      click: action('onNextTab'),
    },
    { type: 'separator' },
    ...Array.from({ length: 9 }, (_, index) => ({
      label: `切换到标签页 ${index + 1}`,
      accelerator: `CommandOrControl+${index + 1}`,
      click: () => action('onSelectTab')(index + 1),
    })),
  ];

  return [
    appMenu,
    { label: '标签页', submenu: tabItems },
    {
      label: '编辑',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'delete' },
        { type: 'separator' },
        { role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'togglefullscreen', accelerator: platform === 'darwin' ? 'Control+Command+F' : 'F11' },
        { type: 'separator' },
        { role: 'zoomIn', accelerator: 'CommandOrControl+Plus' },
        { role: 'zoomOut', accelerator: 'CommandOrControl+-' },
        { role: 'resetZoom', accelerator: 'CommandOrControl+0' },
        { type: 'separator' },
        ...devToolsItems,
        { type: 'separator' },
        {
          label: '开发者工具位置',
          submenu: [
            { label: '停靠在右侧', click: setDevToolsMode('right') },
            { label: '停靠在左侧', click: setDevToolsMode('left') },
            { label: '停靠在底部', click: setDevToolsMode('bottom') },
            { label: '独立浮动窗口（可重新停靠）', click: setDevToolsMode('undocked') },
          ],
        },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize' },
        // Do not use role:'close' here: on macOS it captures Command+W and
        // closes the only BrowserWindow instead of the active browser tab.
        { label: '关闭窗口', accelerator: 'CommandOrControl+Shift+W', click: action('onCloseWindow') },
      ],
    },
  ];
}

/**
 * Toggle DevTools on a specific page WebContents.
 * Throw native Electron errors to the caller so the main process can record them.
 */
const DEVTOOLS_MODES = new Set(['left', 'right', 'bottom', 'undocked', 'detach']);

export function setWebContentsDevToolsMode(webContents, mode = 'right') {
  if (!webContents
    || typeof webContents.isDevToolsOpened !== 'function'
    || typeof webContents.openDevTools !== 'function'
    || !DEVTOOLS_MODES.has(mode)) return false;

  if (webContents.isDevToolsOpened()) {
    if (typeof webContents.closeDevTools !== 'function') return false;
    webContents.closeDevTools();
  }
  webContents.openDevTools({ mode });
  return true;
}

export function toggleWebContentsDevTools(webContents, mode = 'right') {
  if (!webContents || typeof webContents.isDevToolsOpened !== 'function') return false;
  if (webContents.isDevToolsOpened()) {
    if (typeof webContents.closeDevTools !== 'function') return false;
    webContents.closeDevTools();
    return true;
  }
  return setWebContentsDevToolsMode(webContents, mode);
}

export function createTextEditingContextMenuTemplate(editFlags = {}) {
  const enabled = (name) => Boolean(editFlags && editFlags[name]);
  return [
    { role: 'undo', enabled: enabled('canUndo') },
    { role: 'redo', enabled: enabled('canRedo') },
    { type: 'separator' },
    { role: 'cut', enabled: enabled('canCut') },
    { role: 'copy', enabled: enabled('canCopy') },
    { role: 'paste', enabled: enabled('canPaste') },
    { role: 'delete', enabled: enabled('canDelete') },
    { type: 'separator' },
    { role: 'selectAll', enabled: enabled('canSelectAll') },
  ];
}

/**
 * Attach the native Edit context menu to editable controls in our own chrome
 * view. The tab bar currently has only the address input, so page content and
 * non-editable tab controls never receive this menu.
 */
export function bindTextEditingContextMenu({ webContents, Menu, window } = {}) {
  if (!webContents || typeof webContents.on !== 'function'
      || !Menu || typeof Menu.buildFromTemplate !== 'function') {
    return () => {};
  }

  const onContextMenu = (_event, params = {}) => {
    if (params.isEditable !== true) return false;
    const menu = Menu.buildFromTemplate(
      createTextEditingContextMenuTemplate(params.editFlags),
    );
    if (!menu || typeof menu.popup !== 'function') return false;
    menu.popup({ window });
    return true;
  };

  webContents.on('context-menu', onContextMenu);
  return () => {
    try { webContents.removeListener('context-menu', onContextMenu); } catch {}
  };
}


function callWebContents(webContents, method) {
  if (!webContents || typeof webContents[method] !== 'function') return false;
  try { webContents[method](); return true; } catch { return false; }
}

/** Build the context menu for a page WebContentsView, using Chromium edit flags. */
export function createPageContextMenuTemplate({ params = {}, webContents, actions = {} } = {}) {
  const flags = params.editFlags || {};
  const selectionText = String(params.selectionText || '');
  const hasSelection = selectionText.trim().length > 0;
  const editable = params.isEditable === true;
  const items = [];
  const editItem = (label, enabled, method) => ({
    label,
    enabled: Boolean(enabled),
    click: () => callWebContents(webContents, method),
  });

  if (editable) {
    items.push(
      editItem('撤销', flags.canUndo, 'undo'),
      editItem('重做', flags.canRedo, 'redo'),
      { type: 'separator' },
      editItem('剪切', flags.canCut, 'cut'),
      editItem('复制', flags.canCopy || hasSelection, 'copy'),
      editItem('粘贴', flags.canPaste, 'paste'),
      editItem('粘贴为纯文本', flags.canPaste, 'pasteAndMatchStyle'),
      editItem('删除', flags.canDelete, 'delete'),
      { type: 'separator' },
      editItem('全选', flags.canSelectAll, 'selectAll'),
    );
    return items;
  }

  if (hasSelection || flags.canCopy) {
    items.push(editItem('复制', hasSelection || flags.canCopy, 'copy'));
  } else {
    items.push(editItem('复制', false, 'copy'));
  }

  const linkURL = String(params.linkURL || '').trim();
  if (linkURL) {
    items.push(
      { type: 'separator' },
      { label: '在新标签页中打开链接', click: () => actions.onOpenLink && actions.onOpenLink(linkURL) },
      { label: '复制链接地址', click: () => actions.onCopyLink && actions.onCopyLink(linkURL) },
    );
  }

  if (params.mediaType === 'image' && Number.isFinite(params.x) && Number.isFinite(params.y)) {
    items.push({
      label: '复制图片',
      click: () => {
        if (!webContents || typeof webContents.copyImageAt !== 'function') return false;
        try { webContents.copyImageAt(params.x, params.y); return true; } catch { return false; }
      },
    });
  }

  const canGoBack = typeof actions.canGoBack === 'function' ? actions.canGoBack() : actions.canGoBack !== false;
  const canGoForward = typeof actions.canGoForward === 'function' ? actions.canGoForward() : actions.canGoForward !== false;
  items.push(
    { type: 'separator' },
    { label: '返回', enabled: canGoBack, click: () => actions.onBack && actions.onBack() },
    { label: '前进', enabled: canGoForward, click: () => actions.onForward && actions.onForward() },
    { label: '重新加载', click: () => actions.onReload && actions.onReload() },
    { label: '全选', click: () => callWebContents(webContents, 'selectAll') },
  );
  if (webContents && typeof webContents.inspectElement === 'function'
      && Number.isFinite(params.x) && Number.isFinite(params.y)) {
    items.push({ type: 'separator' }, {
      label: '检查元素',
      click: () => {
        try { webContents.inspectElement(params.x, params.y); } catch { /* view may be closing */ }
      },
    });
  }
  return items;
}

/** Attach the page context menu to a page WebContents (not the address-bar view). */
export function bindPageContextMenu({ webContents, Menu, window, actions = {} } = {}) {
  if (!webContents || typeof webContents.on !== 'function'
      || !Menu || typeof Menu.buildFromTemplate !== 'function') {
    return () => {};
  }

  const onContextMenu = (event, params = {}) => {
    try {
      const template = createPageContextMenuTemplate({ params, webContents, actions });
      const menu = Menu.buildFromTemplate(template);
      if (!menu || typeof menu.popup !== 'function') return false;
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      menu.popup({ window });
      return true;
    } catch (error) {
      try { console.error('[desktop-menu] page context menu failed:', error && error.message); } catch {}
      return false;
    }
  };

  webContents.on('context-menu', onContextMenu);
  return () => {
    try { webContents.removeListener('context-menu', onContextMenu); } catch {}
  };
}

/** Bind menu accelerators to the active PageManager tab, never to BrowserWindow.close by default. */
export function createBrowserShortcutActions({
  pageManager,
  getActiveWebContents = () => null,
  newTab = () => false,
  newPrivateTab = () => false,
  refreshTabBar = () => {},
  focusAddressBar = () => false,
  closeWindow = () => false,
  openDownloads = () => false,
  hideGroupPanel = () => {},
} = {}) {
  const tabIds = () => pageManager && pageManager.tabs instanceof Map
    ? Array.from(pageManager.tabs.keys()) : [];
  const activate = tabId => {
    if (!pageManager || typeof pageManager.setActive !== 'function') return false;
    hideGroupPanel();
    const ok = pageManager.setActive(tabId);
    if (ok) refreshTabBar();
    return ok;
  };
  const move = delta => {
    const ids = tabIds();
    if (!ids.length) return false;
    const current = ids.indexOf(pageManager.activeTab);
    const index = current < 0 ? 0 : (current + delta + ids.length) % ids.length;
    return activate(ids[index]);
  };

  return {
    onNewTab: () => newTab(),
    onNewPrivateTab: () => newPrivateTab(),
    onCloseTab: () => {
      const tabId = pageManager && pageManager.activeTab;
      if (tabId === null || tabId === undefined || typeof pageManager.closeTab !== 'function') return false;
      hideGroupPanel();
      const closed = pageManager.closeTab(tabId);
      if (closed) refreshTabBar();
      return closed;
    },
    onReload: () => {
      const wc = getActiveWebContents();
      if (!wc || typeof wc.reload !== 'function') return false;
      wc.reload();
      return true;
    },
    onHardReload: () => {
      const wc = getActiveWebContents();
      if (!wc) return false;
      if (typeof wc.reloadIgnoringCache === 'function') wc.reloadIgnoringCache();
      else if (typeof wc.reload === 'function') wc.reload();
      else return false;
      return true;
    },
    onDownloads: () => {
      const result = openDownloads();
      refreshTabBar();
      return result;
    },
    onPrint: () => {
      const wc = getActiveWebContents();
      if (!wc || typeof wc.print !== 'function') return false;
      wc.print();
      return true;
    },
    onBack: () => {
      const tabId = pageManager && pageManager.activeTab;
      return tabId !== null && tabId !== undefined && pageManager.back(tabId);
    },
    onForward: () => {
      const wc = getActiveWebContents();
      const history = wc && wc.navigationHistory;
      if (history && typeof history.canGoForward === 'function' && history.canGoForward()) {
        history.goForward();
        return true;
      }
      if (wc && typeof wc.canGoForward === 'function' && wc.canGoForward()
          && typeof wc.goForward === 'function') {
        wc.goForward();
        return true;
      }
      return false;
    },
    onFocusAddress: () => focusAddressBar(),
    onPreviousTab: () => move(-1),
    onNextTab: () => move(1),
    onSelectTab: oneBased => {
      const ids = tabIds();
      if (!ids.length || !Number.isInteger(oneBased) || oneBased < 1 || oneBased > 9) return false;
      const index = oneBased === 9 ? ids.length - 1 : oneBased - 1;
      return index < ids.length ? activate(ids[index]) : false;
    },
    onCloseWindow: () => closeWindow(),
  };
}
