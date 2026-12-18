// tests/_page_manager_stub.js — 满足 PageManager 契约的最小内存桩（仅单测使用）
//
// ws_server 不再在调用点用 typeof 探测方法（见 src/main/page_manager_contract.js）。
// 单测需要的是"一个符合接口的对象"，而不是"碰巧有某几个方法可用的对象"。
// 默认行为保持与旧 mock 一致；需要观察/改变某方法时用 makePageManager({ overrides })。
import tabRoute from '../src/shared/tab_route.cjs';

export function makePageManager(overrides = {}) {
  const sessionTabs = new Map();
  const pm = {
    tabs: new Map(),
    activeTab: null,
    startupTab: null,
    windowShownAt: null,
    evictions: [],
    _pool: null,

    registerClient() {},
    unregisterClient() {},
    addSubscription() {},
    removeSubscription() {},

    bindSessionTab(sessionId, tabId) {
      if (tabId === null || tabId === undefined) sessionTabs.delete(sessionId);
      else sessionTabs.set(sessionId, tabId);
    },
    sessionTabOf(sessionId) {
      return sessionTabs.has(sessionId) ? sessionTabs.get(sessionId) : null;
    },
    resolveTargetTab({ explicit, sessionId } = {}) {
      const known = Array.from(pm.tabs.keys());
      const routed = tabRoute.resolveTarget({
        explicit,
        session: pm.sessionTabOf(sessionId),
        active: pm.activeTab,
        tabs: known,
      });
      // 旧 mock 语义：完全没有标签页能力/清单时不阻断调用（与真实 PageManager 至少一页不同）
      if (!known.length && (explicit === undefined || explicit === null)) {
        return { tab: null, source: 'unknown' };
      }
      return routed;
    },

    ensureGroup() { return { id: 'agent:test', label: 'Agent T' }; },
    groupMeta(g) { return { id: g, label: String(g), capped: false }; },
    groupOfSession() { return null; },
    groupOfTab() { return 'human'; },
    listGroups() { return []; },
    canOpenInGroup() { return { allowed: true }; },
    tabsInGroup() { return []; },

    newTab() { return 1; },
    newPrivateTab() { return 1; },
    newTabInGroup() { return 1; },
    closeTab() { return true; },
    setActive() { return true; },
    listTabs() { return []; },

    windowState() { return { ok: true }; },
    setWindowVisible() { return { ok: true }; },
    async setWindowMinimized() { return { ok: true }; },
    async setWindowFullScreen() { return { ok: true }; },
    windowBounds() { return {}; },

    async getTree() { return { tree: {}, context: { modals: [], messages: [] } }; },
    async getTreeViaAx() { return { tree: {}, context: {} }; },
    async getChanges() { return { changes: [] }; },
    async executeAction() { return { success: true }; },
    async fill() { return { success: true }; },
    async navigate() { return true; },
    async evaluate() { return null; },
    async getFocused() { return null; },
    async peek() { return null; },
    async snapshot() { return { ok: true }; },
    async diff() { return { ok: true, changed: false }; },
    async authState() { return { ok: true }; },
    async capabilities() { return {}; },
    async screenshot() { return null; },
    repaint() { return true; },
    async paintCheck() { return {}; },
    async thumb() { return null; },
    appModel() { return null; },
    identityInfo() { return {}; },

    canvasList() { return []; },
    canvasRead() { return {}; },
    canvasConfigure() { return { ok: true }; },
    async canvasCapture() { return null; },

    networkList() { return { requests: [], pagination: {} }; },
    async networkGet() { return null; },
    networkClear() { return { ok: true }; },
    networkConfigure() { return { enabled: false }; },
    async getNetworkBody() { return null; },

    downloads() { return {}; },
    async downloadCurrent() { return null; },
    async recoverBlockedTab() { return false; },

    _getView() { return null; },
    _auditPaint() {},

    ...overrides,
  };
  return pm;
}
