// main/page_manager_contract.js — ws_server ↔ PageManager 的显式方法契约
//
// ws_server 面向的是一个接口，不是某个实现对象。以前这个接口靠 25 处
// `typeof pageManager.x === 'function'` 在调用点临时探测：方法改名/漏实现时
// 调用点不会报错，而是悄悄走另一条分支（不路由、不绑会话、不建组）。
// 测试里的局部 mock 也让这种"缺方法也能跑"的形态看起来是合法的。
//
// 现在接口在这里写一次：启动时核对，缺了就抛带方法名的 TypeError；
// ws_server 直接调用，不再逐处探测。单测桩见 tests/_page_manager_stub.js。
export const PAGE_MANAGER_METHODS = Object.freeze([
  // 连接与会话
  'registerClient', 'unregisterClient', 'addSubscription', 'removeSubscription',
  'bindSessionTab', 'sessionTabOf', 'resolveTargetTab', 'ensureGroup',
  'groupMeta', 'groupOfSession', 'groupOfTab', 'listGroups', 'canOpenInGroup', 'tabsInGroup',
  // 标签页生命周期
  'newTab', 'newPrivateTab', 'newTabInGroup', 'closeTab', 'setActive', 'listTabs',
  'windowState', 'setWindowVisible', 'setWindowMinimized', 'setWindowFullScreen', 'windowBounds',
  // 读 / 动作 / 观察
  'getTree', 'getTreeViaAx', 'getChanges', 'executeAction', 'fill', 'navigate',
  'evaluate', 'getFocused', 'peek', 'snapshot', 'diff', 'authState', 'capabilities',
  'screenshot', 'repaint', 'paintCheck', 'thumb', 'appModel', 'identityInfo',
  'canvasList', 'canvasRead', 'canvasConfigure', 'canvasCapture',
  // 网络抓包
  'networkList', 'networkGet', 'networkClear', 'networkConfigure', 'getNetworkBody',
  // 下载与对话框
  'downloads', 'downloadCurrent', 'recoverBlockedTab',
  // ws_server 直接调用的内部工具（同一实例上的方法，不是公开 API）
  '_getView', '_auditPaint',
]);

export function assertPageManagerContract(pm) {
  if (!pm || (typeof pm !== 'object' && typeof pm !== 'function')) {
    throw new TypeError('pageManager contract violation: expected an object');
  }
  const problems = [];
  for (const name of PAGE_MANAGER_METHODS) {
    if (typeof pm[name] !== 'function') problems.push('missing method: ' + name);
  }
  const tabs = pm.tabs;
  if (!tabs || typeof tabs.has !== 'function' || typeof tabs.keys !== 'function' || typeof tabs.get !== 'function') {
    problems.push('tabs must be a Map-like with has/keys/get');
  }
  if (problems.length) {
    throw new TypeError('pageManager contract violation: ' + problems.join('; '));
  }
}
