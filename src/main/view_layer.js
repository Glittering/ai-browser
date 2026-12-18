/**
 * 视图层适配 —— Electron 45。
 *
 * 33 时代这里用的是 `BrowserView` + `window.addBrowserView / setTopBrowserView`。
 * `BrowserView` 自 Electron 30 起被 `WebContentsView` 取代，官方文档已标
 * "use WebContentsView instead"；45 里这个类还在，但那是给老代码留的通道，
 * 迟早会删。既然升一次版本要重跑全套 e2e，就一次迁完，不做"先升 38 再迁"。
 *
 * 映射（语义已实测，不是照文档抄的）：
 *   new BrowserView({webPreferences})   → new WebContentsView({webPreferences})
 *   win.addBrowserView(v)               → win.contentView.addChildView(v)
 *   win.removeBrowserView(v)            → win.contentView.removeChildView(v)
 *   win.setTopBrowserView(v)            → win.contentView.addChildView(v)
 *   win.getBrowserViews().includes(v)   → win.contentView.children.includes(v)
 *
 * 关键实测结论（2026-11-29，探针见提交说明）：
 *   1. `contentView.children` 一开始是 **0** —— 窗口自己的页面不是这个列表的
 *      元素，所以这里只会有我们加的视图，`indexOf` 判断不会误伤。
 *   2. 对一个**已经在 children 里**的 view 再调 `addChildView`，它会从原位置
 *      移到末尾，也就是**最上层**（v1,v2,v3 → v2,v3,v1）。所以"置顶"就是再
 *      add 一次，不需要 remove+add —— 后者会重建合成表面，闪一帧白。
 *   3. `removeChildView` 不会销毁 webContents（isDestroyed 仍为 false），
 *      重新 add 后 `capturePage` 正常出图。
 *
 * bounds 语义不变：仍是相对内容区左上角。
 */

import { WebContentsView } from 'electron';

/** 造一个承载页面的视图。参数形状与 BrowserView 一致（{ webPreferences }）。 */
export function createView(options) {
  return new WebContentsView(options);
}

/** win -> 承载所有界面视图的内容根（子视图坐标系统一挂在它下面）。 */
const contentRoots = new WeakMap();

/** 注册窗口的内容根容器；未注册的窗口沿用 win.contentView（测试桩也是这条路）。 */
export function setContentRoot(win, view) {
  try {
    if (win && view) contentRoots.set(win, view);
  } catch (_) { /* 非对象窗口忽略 */ }
}

/** 取内容视图容器；窗口正在销毁时返回 null，调用方按"做不了"处理。 */
function container(win) {
  try {
    if (!win || win.isDestroyed()) return null;
    return contentRoots.get(win) || win.contentView || null;
  } catch (_) {
    return null;
  }
}

/** 取内容根当前的子视图列表（越靠后越上层）。 */
export function childrenOf(win) {
  const cv = container(win);
  try {
    return (cv && cv.children) || [];
  } catch (_) {
    return [];
  }
}

/** 这个视图当前是否挂在窗口上。 */
export function isAttached(win, view) {
  const cv = container(win);
  if (!cv || !view) return false;
  try {
    return cv.children.indexOf(view) >= 0;
  } catch (_) {
    return false;
  }
}

/**
 * 挂进窗口（幂等）。已挂着就什么都不做 —— 重复 add 会把它提到最上层，
 * 那是 raise 的语义，不该由 attach 顺手做掉。
 */
export function attach(win, view) {
  const cv = container(win);
  if (!cv || !view) return false;
  try {
    if (cv.children.indexOf(view) >= 0) return false;
    cv.addChildView(view);
    return true;
  } catch (_) {
    return false;
  }
}

/** 从窗口摘掉（幂等）。不销毁 webContents —— 由调用方决定要不要 close。 */
export function detach(win, view) {
  const cv = container(win);
  if (!cv || !view) return false;
  try {
    if (cv.children.indexOf(view) < 0) return false;
    cv.removeChildView(view);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 置顶（= 人看到它）。等价于旧的 setTopBrowserView。
 * 已在列表里 → 移到末尾；不在 → 顺带挂上。两种情形一次调用都覆盖。
 */
export function raise(win, view) {
  const cv = container(win);
  if (!cv || !view) return false;
  try {
    cv.addChildView(view);
    return true;
  } catch (_) {
    return false;
  }
}
