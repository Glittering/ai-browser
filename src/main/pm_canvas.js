// pm_canvas.js — PageManager 的 canvas 读取/记录协作者（S3a 从 page_manager.js 拆出）
//
// 方法以 this = PageManager 实例调用（挂在同一个原型上，见 page_manager.js 末尾）。
// 拆出的判据：只负责 canvas 绘制记录与读取，不决定标签生命周期与归属。
import { isCanvasHookEnabled } from './canvas_monitor.js';
import { buildCanvasHookSource } from './canvas_hook_source.js';
import canvasGeometry from '../shared/canvas_geometry.cjs';

// canvas 绘制调用记录：**默认关闭**（它替换页面可见的原生 getContext）。
// 开启方式见 canvas_monitor.isCanvasHookEnabled；单页临时开启用 ui.canvas_configure。
const CANVAS_BRIDGE_KEY = '__aiCanvasBridge';

class CanvasMethods {
  // ---- canvas 绘制调用记录 ----
  //
  // 必须在首个真实导航**之前**注入：canvas 是有状态的立即模式 API，页面加载时
  // 就把内容画完了，之后再注入什么都录不到。
  //
  // 两个关键点：
  // 1. Page.addScriptToEvaluateOnNewDocument **不传 worldName** 才进页面 main world。
  //    contextIsolation:true 下 preload 活在 isolated world，改自己 world 的原型
  //    截不到页面代码的调用。
  // 2. 用 Runtime.addBinding 安装上报通道（binding 名每 tab 随机，避免跨 tab 串台），
  //    回传在 CDP 的 Runtime.bindingCalled 里收取。
  /**
   * 这个 tab 该不该装 canvas hook。两种命中：
   *   · 被 ui.canvas_configure 显式点过名（本 tab 生命周期内一直算点名）；
   *   · AI_BROWSER_CANVAS_HOOK 的域名列表命中这个 URL 的 host。
   * 判据只看"这一页要不要"，不看"agent 有没有在读" —— 读 canvas 之前必须先
   * configure，那条就是显式点名，不需要在这里再猜一次。
   */
  _canvasHookWanted(tabId, url) {
    if (this._canvasHookForced.has(tabId)) return true;
    let host = '';
    try { host = new URL(url).hostname; } catch (_) { /* 相对地址 / about:blank：按未命中 */ }
    return isCanvasHookEnabled(process.env.AI_BROWSER_CANVAS_HOOK, host);
  }

  async _ensureCanvasHook(tabId, view) {
    const currentUrl = (() => {
      try { return view.webContents.getURL(); } catch (_) { return ''; }
    })();
    if (!this._canvasHookWanted(tabId, currentUrl)) {
      this.canvasMonitor.markHook(tabId, false, [
        'canvas hook 未启用：默认关闭（改的是页面可见的原生 getContext）。'
        + '要读这一页的 canvas 语义就调 ui.canvas_configure，它会强制装到当前 tab；'
        + '要长期开启某类站点用 AI_BROWSER_CANVAS_HOOK=host1,host2',
      ]);
      return false;
    }
    const DEBUG = process.env.AI_BROWSER_CANVAS_DEBUG === '1';
    const log = (...a) => { if (DEBUG) console.error('[canvas-hook]', ...a); };
    try {
      this._ensureCdp(tabId, view, 'Page');
      const dbg = view && view.webContents && view.webContents.debugger;
      if (!dbg || typeof dbg.isAttached !== 'function' || !dbg.isAttached()) {
        this.canvasMonitor.markHook(tabId, false, ['cdp debugger not attached']);
        return false;
      }
      const bindingName = `__aiCanvasReport_${tabId}_${Math.random().toString(36).slice(2, 8)}`;
      const source = buildCanvasHookSource({
        bindingName,
        bridgeKey: CANVAS_BRIDGE_KEY,
        mode: 'semantic',
      });

      // ⚠️ 实测结论：在**刚创建的视图**上，await dbg.sendCommand('Runtime.enable')
      // 永远不返回（试过 20 秒、8 次重试，全部挂死），而同样"发了不等"的
      // Network.enable 却是生效的。也就是说：命令能送达，但响应在这个阶段回不来。
      // 因此这里一律 **fire-and-forget**，改用 Runtime.evaluate 去**验证**是否真的装上。
      // await 的 CDP 命令在**页面加载之后**是可用的（network 的 getResponseBody
      // 就是证据），但在刚创建的 tab 上会挂死。因此本方法只在加载完成后被调用，
      // 这里一律 await，并把每一步的失败原因打出来便于定位。
      const step = async (label, method, params, ms = 4000) => {
        let timer = null;
        const t = new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error(label + ' timeout ' + ms + 'ms')), ms);
        });
        try {
          return await Promise.race([dbg.sendCommand(method, params), t]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      const tryStep = async (label, method, params, ms) => {
        try {
          await step(label, method, params, ms);
          log(label, 'ok');
          return true;
        } catch (e) {
          log(label, 'FAIL', (e && e.message) || e);
          return false;
        }
      };

      await tryStep('Runtime.enable', 'Runtime.enable', {}, 4000);
      await tryStep('Page.enable', 'Page.enable', {}, 4000);
      await tryStep('Runtime.addBinding', 'Runtime.addBinding', { name: bindingName }, 4000);
      // 对**后续**导航生效（这才是拿到完整绘制历史的正路）
      await tryStep('Page.addScriptToEvaluateOnNewDocument', 'Page.addScriptToEvaluateOnNewDocument', { source }, 4000);

      // 对**已经加载过**的当前页面直接注入，并抓运行时异常（脚本是否真跑起来）
      try {
        const r = await step('Runtime.evaluate', 'Runtime.evaluate',
          { expression: source, returnByValue: true, awaitPromise: false }, 6000);
        const ed = r && r.exceptionDetails;
        if (ed) log('hook 脚本运行时异常:', JSON.stringify(ed).slice(0, 800));
        else log('Runtime.evaluate(注入当前页) ok');
      } catch (e) {
        log('Runtime.evaluate FAIL', (e && e.message) || e);
      }

      this._canvasBindings.set(bindingName, tabId);

      let ok = false;
      try {
        const r = await step('probe', 'Runtime.evaluate', {
          expression: `typeof window[${JSON.stringify(CANVAS_BRIDGE_KEY)}]`,
          returnByValue: true,
        }, 4000);
        const v = r && r.result && r.result.value;
        log('probe typeof bridge =', v);
        ok = v === 'object';
      } catch (e) {
        log('probe FAIL', (e && e.message) || e);
      }
      this.canvasMonitor.markHook(
        tabId,
        ok,
        ok ? [] : ['hook 命令已执行但页面内未生效（见 AI_BROWSER_CANVAS_DEBUG=1 日志）']
      );
      return ok;
    } catch (e) {
      this.canvasMonitor.markHook(tabId, false, [`canvas hook install failed: ${(e && e.message) || e}`]);
      return false;
    }
  }

  _canvasTab(tabId) {
    return tabId !== undefined ? tabId : this.activeTab;
  }

  canvasList(tabId) {
    return this.canvasMonitor.list(this._canvasTab(tabId));
  }

  canvasRead(tabId, opts = {}) {
    return this.canvasMonitor.read(this._canvasTab(tabId), opts || {});
  }

  async canvasConfigure(tabId, opts = {}) {
    const tid = this._canvasTab(tabId);
    const mode = this.canvasMonitor.setMode(tid, opts.mode);
    if (opts.clear) this.canvasMonitor.clear(tid);
    const view = this._getView(tid);
    if (view) {
      // canvas_configure 就是"显式点名"：这一页要读 canvas 语义，所以即便全局
      // 开关关着（默认）也给这个 tab 装上。
      this._canvasHookForced.add(tid);
      await this._ensureCanvasHook(tid, view);
      // 只有调用方显式要求才重载：hook 对"安装之前已经画完"的内容无能为力，
      // 重载是唯一能拿到完整绘制历史的办法 —— 但它会丢掉用户当前状态，
      // 所以绝不默认做。
      if (opts.reload === true) {
        try { view.webContents.reload(); } catch (e) {}
      }
    }
    const st = this.canvasMonitor.list(tid);
    return {
      mode,
      hook_installed: st.hook_installed,
      // hook 只对安装之后的绘制生效；安装前已经画完的内容拿不回来。
      effective: 'immediate_future_calls',
      past_content_recovered: false,
      reload_required_for_complete_history: !st.hook_installed,
      retention: st.retention,
      warnings: st.warnings,
    };
  }

  // Screenshot fallback for ordinary app canvases. This is deliberately limited
  // to the current top-level document; cross-origin/OOPIF challenge surfaces are
  // not traversed. Pixels and action coordinates are returned in separate spaces.
  async canvasCapture(tabId, canvasId) {
    const tid = this._canvasTab(tabId);
    const view = this._getView(tid);
    if (!view) return null;
    const dbg = view.webContents && view.webContents.debugger;
    if (!dbg || typeof dbg.isAttached !== 'function' || !dbg.isAttached()) return null;
    const details = await this.evaluate(
      `(function(id){
        var els=document.querySelectorAll('canvas');
        for(var i=0;i<els.length;i++){
          var e=els[i];
          if(e.__aiCanvasId===id||e.id===id){
            var r=e.getBoundingClientRect(), s=getComputedStyle(e), quad=null;
            try {
              var qs=typeof e.getBoxQuads==='function' ? e.getBoxQuads({box:'content'}) : null;
              if(qs&&qs[0]){
                var q=qs[0];
                quad={p1:{x:q.p1.x,y:q.p1.y},p2:{x:q.p2.x,y:q.p2.y},
                      p3:{x:q.p3.x,y:q.p3.y},p4:{x:q.p4.x,y:q.p4.y}};
              }
            } catch(_){}
            return {
              rect_css:{x:r.x,y:r.y,width:r.width,height:r.height},
              backing_store:{width:e.width,height:e.height},
              device_pixel_ratio:Number(window.devicePixelRatio)||1,
              css_transform:s.transform||'none',
              content_quad:quad
            };
          }
        }
        return null;
      })(${JSON.stringify(String(canvasId || ''))})`,
      tid
    );
    const rect = details && details.rect_css;
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
    try {
      const res = await dbg.sendCommand('Page.captureScreenshot', {
        format: 'png',
        clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 },
      });
      const data = (res && res.data) || null;
      if (!data) return null;
      const imagePixels = canvasGeometry.readPngDimensions(data);
      const geometry = canvasGeometry.buildCanvasGeometry({
        rect_css: details.rect_css,
        backing_store: details.backing_store,
        image_pixels: imagePixels,
        device_pixel_ratio: details.device_pixel_ratio,
        css_transform: details.css_transform,
        content_quad: details.content_quad,
      });
      return {
        mime_type: 'image/png',
        data_base64: data,
        // Backward-compatible fields remain explicitly CSS viewport dimensions.
        width: rect.width,
        height: rect.height,
        width_css: rect.width,
        height_css: rect.height,
        rect_css: details.rect_css,
        backing_store_px: details.backing_store,
        image_pixels: imagePixels,
        device_pixel_ratio: details.device_pixel_ratio,
        coordinate_spaces: geometry.coordinate_spaces,
        geometry,
        frame_scope: 'main_frame_only',
        warning: 'visual fallback; consumes caller visual tokens. This capture does not inspect child/OOPIF documents.',
      };
    } catch (e) {
      return null;
    }
  }
}

export const canvasMethods = Object.fromEntries(
  Object.entries(Object.getOwnPropertyDescriptors(CanvasMethods.prototype))
    .filter(([name]) => name !== 'constructor')
    .map(([name, desc]) => [name, desc.value])
);
