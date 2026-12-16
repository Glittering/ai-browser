// pm_paint.js — PageManager 的重绘与白屏自检协作者（S3c 从 page_manager.js 拆出）
//
// 方法以 this = PageManager 实例调用（挂在同一个原型上，见 page_manager.js 末尾）。
// 只负责几何变化后的重绘确认 / 渲染进程退出后的自救 / 白屏判定；
// 标签的创建、关闭与归属仍归 page_manager。
import { nativeImage } from 'electron';
import blankPage from '../shared/blank_page.cjs';
import viewLiveness from '../shared/view_liveness.cjs';
import { recordError } from './error_log.js';
import { withDeadline } from '../shared/deadline.js';

const { isAlive, liveness } = viewLiveness;

  /** 页面自述的事实：有多少字、多少个节点、到哪一步了。 */
export const PAINT_DOM_JS =
  '(function(){var b=document.body,d=document.documentElement;' +
  'var t=b?(b.innerText||b.textContent||""):"";' +
  'return JSON.stringify({' +
  'text_len:t.replace(/\\s+/g," ").trim().length,' +
  'nodes:document.querySelectorAll("*").length,' +
  'ready_state:document.readyState,' +
  // 渲染口径的三个数：布局视口宽高 + 设备像素比。它们是"窗口几何 vs 实际渲染"
  // 对不上的唯一证据 —— 视图 bounds 1300 而 innerWidth 325，说明页面被按 1/4
  // 缩放渲染（2026-10-25 用户截图那种"内容缩在左上角"就属于这一类）。
  'iw:window.innerWidth,ih:window.innerHeight,dpr:window.devicePixelRatio,' +
  'url:location.href});})()';

class PaintMethods {
  /**
   * Remove + re-add the view to force the compositor to paint it.
   * Safe for a non-active tab too: the view is re-added in the same position
   * (only the active view is normally attached, so re-adding an inactive one
   * would show it — guard by re-asserting the active view afterwards).
   */
  /**
   * 窗口几何变过之后调一次：重排 → 软重绘 → 160ms 后确认渲染视口真的跟上了。
   *
   * 为什么不能只 setBounds：实测（e2e/layout_ws 的 G2，2026-10-25）窗口从
   * 1280 缩到 800 之后，视图 bounds 已经是 800，但页面 `innerWidth` 还是 1280 ——
   * 也就是渲染器没接到/没应用这次尺寸变化。此时合成器会把 1280 宽的内容画进
   * 800 的框里，内容整体缩小或错位；等它某一刻突然追上，就是用户说的
   * "一闪一闪、大一下小一下"。
   * 确认的方式和判定口径一致：innerWidth 必须等于视图宽度。不等就做一次 hard
   * 重绘（1px 微调会强制 Chromium 重算 surface 与布局）—— 这时代价是值得的，
   * 因为画面本来就是错的。
   */
  afterGeometryChange() {
    const tid = this.activeTab;
    const view = this._getView(tid);
    if (!view || !view.webContents || view.webContents.isDestroyed()) return;
    try { this._layoutView(view); } catch (_) { return; }
    this._forceRepaint(view);           // soft：不可见
    const timer = setTimeout(async () => {
      try {
        const v = this._getView(tid);
        if (!v || !v.webContents || v.webContents.isDestroyed()) return;
        const b = v.getBounds();
        const raw = await withDeadline(this.evaluate('(function(){return String(window.innerWidth);})()', tid), 1500, 'geom_iw');
        const iw = Number((raw && typeof raw === 'object' && 'value' in raw) ? raw.value : raw) || 0;
        if (iw > 0 && b.width > 0 && Math.abs(iw - b.width) > 2) {
          recordError('layout_mismatch', {
            tab: tid, phase: 'after-resize',
            expected: { width: b.width }, actual: { innerWidth: iw },
          });
          this._forceRepaint(v, { hard: true });
        }
      } catch (_) { /* renderer 正在忙/已销毁：下一次 resize 会再来一次 */ }
    }, 160);
    if (timer.unref) timer.unref();
  }

  /**
   * 让合成器重新画一次，分两档。
   *
   * soft（默认）：只 webContents.invalidate() —— 不改几何、不重排、不可见。
   * hard：额外做 1px 微调（width+1 再 width），因为**只有尺寸变化才会让 surface
   *       重新栅格化**（尺寸不变时 setBounds 被 Chromium 直接忽略）。
   *
   * 为什么要分档（2026-10-25 用户报"一闪一闪、大一下小一下"）：
   * 1px 微调必然触发两次重排，文字会肉眼可见地跳一下；再叠 removeChildView /
   * addChildView 还会闪一帧白。把这套放在"每次导航完成 / 每次窗口焦点变化"
   * 这种高频路径上，就变成了用户看到的抽搐。
   * 所以高频路径一律 soft；只有"确认 surface 尺寸脱节"（scale-mismatch、白屏阶梯）
   * 才付 hard 的代价。
   *
   * 也不再 remove/add：那是过去没有 invalidate 时的唯一手段，代价是闪一帧白，
   * 而现在 invalidate 覆盖了它的作用。
   */
  _forceRepaint(view, opts = {}) {
    const hard = opts && opts.hard === true;
    const tabId = this._tabIdOfView(view);
    if (tabId === null) return false;
    const wc = view.webContents;
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return false;
    try {
      wc.invalidate();
    } catch (e) {
      return false;
    }
    // Cumulative counter, reported by ui.repaint / ui.window_bounds. Not just a
    // debug aid: it is the only externally observable proof that a repaint
    // actually happened, and (for hard) that no geometry nudge leaked into a
    // hot path.
    this._repaintCount = (this._repaintCount || 0) + 1;
    if (!hard) return true;
    try {
      const b = view.getBounds();
      view.setBounds({ ...b, width: b.width + 1 });
      view.setBounds(b);
      this._hardRepaintCount = (this._hardRepaintCount || 0) + 1;
    } catch (e2) { /* 视图正在销毁 */ }
    return true;
  }

  _tabIdOfView(view) {
    for (const [id, v] of this.tabs) if (v === view) return id;
    return null;
  }

  // === 白屏自检 ==============================================================
  //
  // 为什么这一层以前不存在，而它必须存在：
  //   "网络失败"有 did-fail-load（→ 错误页），"渲染进程死了"有 render-process-gone，
  //   但**"页面加载成功、DOM 也有内容、屏幕上却是纯白"**这一类没有任何事件。
  //   它是唯一一种"所有回调都成功"的失败形态，所以只能靠主动看一眼画面。
  //   2026-10-25 用户报"打开了百度有时候是纯白屏"就是这一类 —— 当时工具侧
  //   （evaluate / get_tree / screenshot）全都读得到内容，等于集体失明。
  //
  // 观测口径写在 shared/blank_page.cjs：白度 + 唯一色数 + DOM 事实，三者一起判。


  /**
   * 看一眼这个 tab 现在到底画出来了没有（只读，不改任何东西）。
   *
   * 两个数据源，缺一不可：
   *   1. 位图 —— webContents.capturePage()，走 view 自己的 surface，和用户截图同源。
   *      缩到 240px 宽再统计：判"是不是白"不需要细节，缩图把统计开销从 ~3.5M 像素
   *      降到 ~5 万，单次自检从几十毫秒降到个位数。
   *   2. DOM 事实 —— 有文字/有节点却纯白，才是缺陷；本来就空的页纯白是正确的。
   *
   * @returns {Promise<{ok:boolean, tab:number, blank:boolean, verdict:string,
   *   reason:string, white_ratio?:number, unique?:number, dom?:object,
   *   bounds?:object, layout_ok?:boolean, ms?:number, error?:string}>}
   */
  async paintCheck(tabId) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { ok: false, error: 'no-such-tab', tab: tid };
    // ⚠️ 视图失效（webContents 悬空/destroyed）以前直接 `return {ok:false, error:'tab-destroyed'}`
    // —— 而 _auditPaintNow 对 !ok 直接返回，等于**放弃自救**：渲染进程死后用户看到
    // 永久白屏，日志里却什么都没有（2026-10-30 白屏盲区）。现在把它作为可判定的
    // view-dead 结论返回，交给 _auditPaintNow 的重建分支处理。
    if (!isAlive(view)) {
      const rec = {
        ok: true, tab: tid, blank: true, verdict: 'view-dead',
        reason: 'view has no usable webContents (' + liveness(view) + ') — renderer is gone',
        view_liveness: liveness(view),
      };
      this._paintState.set(tid, { ...rec, at: Date.now(), action: 'none' });
      return rec;
    }
    const wc = view.webContents;
    const startedAt = Date.now();

    let bounds = null;
    try { bounds = view.getBounds(); } catch (_) { /* 视图正在销毁 */ }

    // 布局是否占了该占的地方。压在 0 高/0 宽上时页面"白"不是内容问题，
    // 是没人给它地方画 —— 这两种在截图上长得一样，必须靠几何量分开。
    let expected = null;
    let layoutOk = null;
    try {
      // 问 _expectedBounds，不是"整号内容区"：弹窗的"该占的地方"就是它请求的那块，
      // 拿全屏尺寸判它，每一个弹窗都会被记成 layout_mismatch。
      const exp = this._expectedBounds(tid);
      expected = { width: exp.width, height: exp.height };
      if (bounds) {
        // 整号页面允许"至少铺满"（宽度可能因夹取略大）；弹窗必须**正好**是那一块 ——
        // 它变宽了就是"又被谁纠正回整屏"，那正是本条判据要能看见的事。
        const popup = this._popupRects.has(tid);
        layoutOk = popup
          ? Math.abs(bounds.width - exp.width) <= 2 && Math.abs(bounds.height - exp.height) <= 2
          : bounds.width >= exp.width - 2 && Math.abs(bounds.height - exp.height) <= 2;
      }
    } catch (_) { /* 窗口已销毁 */ }

    let dom = { text_len: 0, nodes: 0, ready_state: '' };
    try {
      const raw = await withDeadline(this.evaluate(PAINT_DOM_JS, tid), 2000, 'paint_dom');
      const s = (raw && typeof raw === 'object' && 'value' in raw) ? raw.value : raw;
      const parsed = typeof s === 'string' ? JSON.parse(s) : null;
      if (parsed) dom = parsed;
    } catch (_) {
      // 读不到 DOM 事实（渲染器卡住/正在崩溃）。继续往下走：宁可只用位图判，
      // 也不要因为"诊断都失败了"就跳过诊断本身。
    }

    let stats = null;
    let frameError = null;
    try {
      // 位图来源，优先级从"最不容易打扰合成器"往下排：
      //
      // 1) webContents.capturePage() —— 不碰 CDP 的 Page 域、没有 capture 模式，
      //    只是把视图自己的 surface 拷一份。窗口被别的窗口盖住时会返回空图
      //    （isEmpty()），这时跳过、交给下一档，绝不据此判"页面是白的"。
      // 2) CDP Page.captureScreenshot，**不带 clip / scale**。
      //
      // ⚠️ 2026-10-25 血泪：这里原本是
      //     clip: {x:0,y:0,width:w,height:h, scale:0.25}
      // 图省事把统计用的图直接缩到 1/4。带 clip.scale 的截图会让 Chromium
      // **按该比例临时重建 surface**；自检又恰好在 did-finish-load+450ms 跑，
      // 那几十毫秒里窗口往往正在重新合成，于是把这张 1/4 的图贴上去 1–3 帧，
      // 用户看到的就是"每次加载先小一下再恢复"。实测抓到的那一帧内容宽度
      // 正好是 25%，与 clip.scale 一致。
      // 结论：**缩放只许在我们自己这边做**（nativeImage.resize），不许交给合成器。
      try {
        const img0 = await withDeadline(wc.capturePage(), 3000, 'capturePage');
        if (img0 && typeof img0.isEmpty === 'function' && !img0.isEmpty()) {
          const small0 = img0.resize({ width: 240 });
          stats = blankPage.statsFromBitmap(small0.toBitmap());
        }
      } catch (_) { /* 视图被遮挡/正在销毁：交给 CDP 档 */ }
      if (!stats) {
        const shot = await withDeadline(
          (() => {
            this._ensureCdp(tid, view, 'Page');
            return view.webContents.debugger.sendCommand('Page.captureScreenshot', {
              format: 'jpeg',
              quality: 70,
              fromSurface: true,
            });
          })(),
          5000, 'paint_shot'
        ).catch(() => null);
        if (shot && shot.data) {
          const img = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
          if (img && !img.isEmpty()) {
            const small = img.resize({ width: 240 });
            stats = blankPage.statsFromBitmap(small.toBitmap());
          }
        }
      }
    } catch (e) {
      frameError = e && e.message ? e.message : String(e);
    }

    // view_alive 让 classifyPaint 能把"截图为空"分成两种：视图真死（view-dead，要救）
    // 和只是被遮挡/隐藏（no-frame，不动）。这里 isAlive 一定为 true（开头已挡掉死视图），
    // 传它是为了口径统一 + 未来若读取路径变化时仍正确。
    let cls = blankPage.classifyPaint({ stats, dom, bounds, view_alive: isAlive(view) });
    // 渲染口径与视图几何必须相等。不等只有两种原因：用户主动缩放（合法）或
    // **合成器把旧尺寸的 surface 缩进了新 bounds**（就是"内容缩成左上角一小块"）。
    // 用 zoomFactor 把两者分开：页面缩放有明确的 zoom 值，surface 脱节时 zoom 仍是 1。
    let zoom = null;
    try { zoom = typeof wc.getZoomFactor === 'function' ? wc.getZoomFactor() : null; } catch (_) {}
    let iw = Number(dom && dom.iw) || 0;
    let mismatched = bounds && bounds.width > 0 && iw > 0 && Math.abs(iw - bounds.width) > 2
      && (zoom === null || Math.abs(zoom - 1) < 0.01);
    if (mismatched) {
      // 刚 resize 完的那一两帧里 innerWidth 会短暂滞后（布局还没跟上新尺寸），
      // 直接判 scale-mismatch 就会误触发 hard 重绘 —— 而 hard 会重排两次，
      // 用户看到的就是"大一下小一下"（2026-10-25 真机就这么抖的）。
      // 所以等 120ms 再读一次：还是不一致才算 surface 真的脱节。
      await new Promise((r) => { const t = setTimeout(r, 120); if (t.unref) t.unref(); });
      let iw2 = 0;
      try {
        const raw2 = await withDeadline(this.evaluate(PAINT_DOM_JS, tid), 2000, 'paint_dom2');
        const s2 = (raw2 && typeof raw2 === 'object' && 'value' in raw2) ? raw2.value : raw2;
        const parsed2 = typeof s2 === 'string' ? JSON.parse(s2) : null;
        iw2 = Number(parsed2 && parsed2.iw) || 0;
      } catch (_) { /* 读不到就按原判断 */ }
      if (iw2 > 0) {
        if (Math.abs(iw2 - bounds.width) <= 2) mismatched = false;
        else iw = iw2;
      }
    }
    if (mismatched) {
      cls = {
        verdict: 'scale-mismatch',
        blank: cls.blank,
        reason: `page lays out at ${iw}px but the view is ${bounds.width}px wide (zoom=${zoom})`
          + ' — the compositor is drawing a stale surface',
      };
    }
    // 还在"正在打开…"占位页（file:///…/loading.html?url=…）上：真实导航排在建
    // 垫片之后，还没开始。这时既不是白屏也不是就绪 —— 报 not-ready 才会让调用方
    // "等一会儿"而不是"这页坏了"。这个状态在 new_tab 回执后约 100–200ms 内可见。
    const onPlaceholder = dom && dom.url && /\/loading\.html(\?|$)/.test(String(dom.url));
    const verdict = onPlaceholder ? 'not-ready' : cls.verdict;
    const reason = onPlaceholder
      ? 'still on the loading placeholder — the real navigation has not started yet'
      : cls.reason;
    const blank = cls.blank;
    // 观测到的就是最新结论，落进 _paintState —— 否则 list_tabs 报的是"上一轮自动
    // 自检"的旧结论，和调用方刚刚 paint_check 到的结果自相矛盾。
    // no-frame 不落（那不是对页面的判断，而是我们没看见）。
    if (verdict !== 'no-frame') {
      this._paintState.set(tid, { tab: tid, blank, verdict, reason, dom, at: Date.now(), action: 'none' });
    }
    return {
      ok: true,
      tab: tid,
      blank,
      verdict,
      reason,
      ...(stats ? {
        white_ratio: Math.round(stats.white_ratio * 1000) / 1000,
        unique: stats.unique,
        ...(stats.unique_pinned ? { unique_pinned: true } : {}),
      } : {}),
      dom,
      ...(bounds ? { bounds: { width: bounds.width, height: bounds.height } } : {}),
      ...(expected ? { expected } : {}),
      ...(layoutOk !== null ? { layout_ok: layoutOk } : {}),
      ...(frameError ? { frame_error: frameError } : {}),
      ms: Date.now() - startedAt,
    };
  }

  /**
   * 布局看门狗：活动视图的几何必须等于"内容区"。
   *
   * 为什么需要它：窗口尺寸变了而视图没跟上，是**没有任何事件会报**的一类失败 ——
   * 事件只告诉你"窗口 resize 了"，不告诉你"视图还是旧尺寸"。视图比窗口大时，
   * 合成器会把那张大 surface 缩进新 bounds，表现就是"页面缩成左上角一小块、
   * 其余全白"（2026-10-25 用户截图）。此时 DOM/截图全都正常，只有窗口像素不对。
   *
   * 所以：每次自检顺手量一下几何，错了就当场纠正并落一条 layout_mismatch ——
   * 这样下次再出现，error.jsonl 里会有窗口尺寸和视图尺寸的实际数字。
   */
  _auditLayout(tabId) {
    const view = this._getView(tabId);
    if (!view || !view.webContents || view.webContents.isDestroyed()) return null;
    let expected;
    try { expected = this._expectedBounds(tabId); } catch (_) { return null; }
    let actual;
    try { actual = view.getBounds(); } catch (_) { return null; }
    if (!this._layoutIsBad(tabId, actual)) return { ok: true, expected, actual };
    // 不一致时先复核一次再动手：窗口刚变化的那一两百毫秒里，getContentBounds 与
    // 视图 bounds 会短暂对不上，此刻"纠正"等于把视图改成中间尺寸 —— 那正是
    // "页面缩成左上角一小块"的成因之一。宁可晚 120ms 修，也不要修错。
    return this._confirmAndFixLayout(tabId, expected, actual);
  }

  /**
   * 视图几何和"它该占的地方"对不上吗。
   * 整号页面历史判据是"宽度至少铺满"（略宽不算错），弹窗反过来必须**正好**是它请求
   * 的那一块：变宽就是被谁纠正回整屏了，那正是这条审计要能看见的形态。
   */
  _layoutIsBad(tabId, actual) {
    if (!actual) return false;
    let exp;
    try { exp = this._expectedBounds(tabId); } catch (_) { return false; }
    const wBad = this._popupRects.has(tabId)
      ? Math.abs(actual.width - exp.width) > 2
      : actual.width < exp.width - 2;
    return wBad || Math.abs(actual.height - exp.height) > 2
      || actual.x !== exp.x || actual.y !== exp.y;
  }

  _confirmAndFixLayout(tabId, expected, actual) {
    const view = this._getView(tabId);
    if (!view) return { ok: false, expected, actual, fixed: false };
    const t = setTimeout(() => {
      try {
        const v = this._getView(tabId);
        if (!isAlive(v)) return;
        let exp;
        try { exp = this._expectedBounds(tabId); } catch (_) { return; }
        let act;
        try { act = v.getBounds(); } catch (_) { return; }
        if (!this._layoutIsBad(tabId, act)) return;   // 只是中间态，已经自己好了
        try {
          this._layoutView(v);
          v.webContents.invalidate();
        } catch (_) { /* 视图正在销毁 */ }
        recordError('layout_mismatch', { tab: tabId, expected: exp, actual: act });
        this._broadcast('layout_mismatch', { tab: tabId, expected: exp, actual: act });
      } catch (_) { /* 忽略 */ }
    }, 120);
    if (t.unref) t.unref();
    // 只返回 deferred：真正的修正在上面的 setTimeout 里做（延迟确认，避免在窗口
    // 刚变化的中间态把视图改成错尺寸）。曾经这里 return 之后还留着一段"立即修正"
    // 的旧代码 —— 永远不可达的死代码，2026-10-30 清理。
    return { ok: false, expected, actual, fixed: 'deferred' };
  }

  /**
   * 排一次自检。合并连发的导航事件；只对**活动** tab 做 —— 后台 tab 不在屏幕上，
   * 它"白不白"没有用户可见的后果，为它反复 capturePage 只是白烧 CPU。
   */
  _schedulePaintAudit(tabId, delay = 450) {
    if (!this._paintAuditEnabled) return;
    if (tabId !== this.activeTab) return;
    // 窗口不可见（隐藏/最小化/后台运行）时**不做**判定：这时"屏幕上有没有画出来"
    // 没有观测意义，取帧拿到的要不是空的、要不是陈旧的，而阶梯会据此 reload ——
    // 那是自己制造的一场重载风暴（后台 agent 每加载一页就刷一次）。
    // 人把窗口点开时由 ui.window{visible:true} 走 afterShowRelayout + 一次自检。
    if (!this._windowVisible()) return;
    const prev = this._paintTimers.get(tabId);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this._paintTimers.delete(tabId);
      this._auditPaint(tabId).catch(() => {});
    }, delay);
    if (t && typeof t.unref === 'function') t.unref();
    this._paintTimers.set(tabId, t);
  }

  /**
   * 自检入口。合并并发调用：**同一 tab 同时只跑一轮**，后来的调用者拿到正在跑的那一轮。
   *
   * 为什么不是"发现已在跑就返回 null"：自动自检（did-finish-load 后 450ms）和
   * 调用方的 ui.paint_check{heal:true} 很容易撞在一起，返回 null 会让调用方
   * 拿到一个"什么都没有"的结论，然后自己猜。共享同一个 Promise 才是对的。
   */
  async _auditPaint(tabId) {
    if (!this._paintAuditEnabled) return null;
    const inflight = this._paintAuditInflight.get(tabId);
    if (inflight) return inflight;
    let p;
    p = this._auditPaintNow(tabId).finally(() => {
      if (this._paintAuditInflight.get(tabId) === p) this._paintAuditInflight.delete(tabId);
    });
    this._paintAuditInflight.set(tabId, p);
    return p;
  }

  /**
   * 自检 + 按阶梯自救（真正的执行体，递归时直接调它，避免绕回合并逻辑死等自己）。
   *
   * 阶梯（见 blank_page.decidePaintAction）：repaint → reload → give-up。
   * 有上限是硬要求：CSS 自己把文字刷成白色的页面，reload 一万次也还是白，
   * 而无限重试会变成一个看不见的死循环（CPU 烧着、页面反复重载、用户看到的仍是白屏，
   * 而且没有任何地方说过"我试过了、没用"）。
   */
  async _auditPaintNow(tabId) {
    {
      // 先量几何再量画面：视图没跟上窗口时，像素判定的意义有限（看到的是一张
      // 被缩放的旧 surface），而且这个错误必须先修，否则后面的重画都白做。
      this._auditLayout(tabId);
      const res = await this.paintCheck(tabId);
      if (!res.ok) return res;
      const steps = this._paintSteps.get(tabId) || 0;
      const action = blankPage.decidePaintAction({ verdict: res.verdict, steps });
      const rec = { ...res, action, at: Date.now() };
      this._paintState.set(tabId, rec);

      if (action === 'none') return rec;

      const view = this._getView(tabId);

      // view-dead：视图的 webContents 已悬空/销毁。reload() 对它还活着（进程崩溃但
      // wc 对象还在）的情形有效；对真正悬空（wc === undefined）的情形无效 —— 那种
      // 情况下**不盲目重建整个 tab**（会丢导航历史/分组/登录态，代价远大于收益，
      // 用户的页面不是我们的重建试验场），而是如实上报 paint_blank 让人可见。
      // 无论哪种，都只走一次，绝不成死循环（decidePaintAction 对 view-dead 只有
      // reload → give-up 两级）。
      if (res.verdict === 'view-dead') {
        const why = liveness(view);
        recordError('paint_view_dead', { tab: tabId, liveness: why, steps });
        if (action === 'reload' && isAlive(view)) {
          this._paintSteps.set(tabId, steps + 1);
          this._paintSelfReload.add(tabId);
          try {
            view.webContents.reload();
            await this._waitFinishLoad(tabId, 10000);
            await new Promise((r) => { const t = setTimeout(r, 450); if (t.unref) t.unref(); });
            return this._auditPaintNow(tabId);
          } catch (_) {
            this._paintSelfReload.delete(tabId);
          }
        }
        // 悬空或 reload 无效 → give-up，广播出去让人知道（不再静默放过白屏）。
        const info = { tab: tabId, verdict: 'view-dead', liveness: why, attempts: steps,
          reason: res.reason, note: 'view cannot be repainted; renderer may need the tab reopened' };
        this._paintState.set(tabId, { ...res, action: 'give-up', at: Date.now() });
        recordError('paint_blank', info);
        this._broadcast('paint_blank', info);
        return { ...rec, action: 'give-up' };
      }

      if (!view || !isAlive(view)) return rec;
      if (action === 'repaint') {
        this._paintSteps.set(tabId, steps + 1);
        // 这里必须 hard：被判成白屏/scale-mismatch 时，surface 很可能就是旧尺寸，
        // 只 invalidate 不会重新栅格化。用户已经看到坏画面了，1px 重排的代价无所谓。
        this._forceRepaint(view, { hard: true });
        await new Promise((r) => { const t = setTimeout(r, 320); if (t.unref) t.unref(); });
        return this._auditPaintNow(tabId);
      }
      if (action === 'reload') {
        this._paintSteps.set(tabId, steps + 1);
        this._paintSelfReload.add(tabId);
        try {
          view.webContents.reload();
        } catch (e) {
          this._paintSelfReload.delete(tabId);
          return rec;
        }
        await this._waitFinishLoad(tabId, 10000);
        await new Promise((r) => { const t = setTimeout(r, 450); if (t.unref) t.unref(); });
        return this._auditPaintNow(tabId);
      }
      // give-up：救不动就如实上报。这是唯一能让人知道"白屏是真的、重试没用"的地方。
      const info = {
        tab: tabId,
        url: res.dom && res.dom.url,
        verdict: res.verdict,
        reason: res.reason,
        white_ratio: res.white_ratio,
        unique: res.unique,
        attempts: steps,
      };
      recordError('paint_blank', info);
      this._broadcast('paint_blank', info);
      return rec;
    }
  }

  /** 等到 did-finish-load（或超时）。只用于自救后的确认，不影响导航本身。 */
  _waitFinishLoad(tabId, timeoutMs) {
    const view = this._getView(tabId);
    if (!view || !view.webContents || view.webContents.isDestroyed()) return Promise.resolve(false);
    const wc = view.webContents;
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        try { wc.removeListener('did-finish-load', onLoad); } catch (_) {}
        clearTimeout(timer);
        resolve(ok);
      };
      const onLoad = () => finish(true);
      wc.once('did-finish-load', onLoad);
      const timer = setTimeout(() => finish(false), timeoutMs);
      if (timer.unref) timer.unref();
    });
  }

  /**
   * 给一个 tab 挂上自检钩子（幂等）。
   *
   * 为什么是 did-finish-load + dom-ready 两条：did-finish-load 在长轮询/SPA 上可能
   * 迟迟不来（那正是首屏白最久的时候），dom-ready 是更早的第二落点。两次都被
   * _schedulePaintAudit 按 tab 合并，不会真的跑两遍。
   */
  _attachPaintHook(tabId, view) {
    if (!this._paintAuditEnabled) return;
    if (!view || !view.webContents || view.webContents.isDestroyed()) return;
    if (!this._paintAuditHooked) this._paintAuditHooked = new WeakSet();
    if (this._paintAuditHooked.has(view)) return;
    this._paintAuditHooked.add(view);
    const onLoad = () => {
      // 自己触发的 reload 不清零补救步数 —— 否则 "reload 后还是白" 会重新从
      // repaint 开始，变成"重载 → 再重载"的无限循环。
      if (this._paintSelfReload.has(tabId)) {
        this._paintSelfReload.delete(tabId);
      } else {
        this._paintSteps.set(tabId, 0);
        this._paintState.delete(tabId);
      }
      this._schedulePaintAudit(tabId, 450);
    };
    view.webContents.on('did-finish-load', onLoad);
    view.webContents.on('dom-ready', () => this._schedulePaintAudit(tabId, 900));
  }

  /**
   * 渲染进程崩了 → 自己重载一次。
   *
   * 以前这里只有 console.error：进程崩溃后 Chromium 给窗口留一块**白**的
   * surface，事件不再来，DOM 读不到，用户看到的是永久白屏，而日志里只有一行。
   * reload 之后 Chromium 会重新拉一个渲染进程，页面照常回来。
   * 15 秒内只救一次：崩了又崩说明是死循环，重载只会让人反复看着它闪。
   */
  _attachCrashRecovery(tabId, view) {
    if (!view || !view.webContents || view.webContents.isDestroyed()) return;
    if (!this._crashHooked) this._crashHooked = new WeakSet();
    if (this._crashHooked.has(view)) return;
    this._crashHooked.add(view);
    view.webContents.on('render-process-gone', (_e, details) => {
      const reason = (details && details.reason) || 'unknown';
      const exitCode = details && details.exitCode;
      let url = null;
      try { url = view.webContents.getURL(); } catch (_) {}
      recordError('render_process_gone', { tab: tabId, reason, exit_code: exitCode, url });
      this._noteRenderDeath(tabId, reason, exitCode);

      // ⚠️ 判据是"**这一页还在不在我们手里**"，不是 reason。
      //
      // 2026-11-09 事故：GPU 的 command buffer 失效（stderr:
      // `command_buffer_proxy_impl ... GPU state invalid`）之后，Chromium 把
      // 全部渲染进程按 `clean-exit`（exit_code=1）结束掉 —— 9 个标签在同一
      // 毫秒走这条路。旧代码 `if (reason === 'clean-exit') return;` 于是
      // **一个都没重载**，用户看到的是永久白屏；而 list_tabs 还报 ready、
      // paint_check 还报 blank:false（视图对象没销毁，只是渲染进程没了）。
      //
      // "真正正常的退出"只有一个特征：tab 已经被 closeTab 从 this.tabs 摘掉，
      // 或者 webContents 已销毁。剩下的都是非自愿终止，都得救。
      if (this.tabs.get(tabId) !== view) return;
      if (view.webContents.isDestroyed()) return;

      const last = this._crashReloadAt.get(tabId) || 0;
      if (Date.now() - last < 15000) return;
      this._crashReloadAt.set(tabId, Date.now());
      try {
        view.webContents.reload();
        this._broadcast('tab_recovered', { tab: tabId, reason, action: 'reload', url });
      } catch (_) { /* 视图已销毁 */ }
    });
  }

  /**
   * 记一次渲染进程退出，并在"几秒内多个一起退出"时落一条 `render_cascade` 汇总。
   *
   * 单页崩溃是常态（死法五花八门）；而**多个渲染进程在同一瞬间退出**只有一类
   * 原因 —— GPU / 网络服务这类共享子进程出问题。2026-11-09 那次只留下 19 条
   * 各自独立的 render_process_gone（还因为两处监听各记一遍而×2），最后是靠
   * stderr.log 里的 `command_buffer_proxy_impl` 才认出来是级联，而 stderr 会滚动。
   * 这里主动汇总一次，"同时死了几个、什么 reason、哪些 tab"一眼可见。
   *
   * 不参与 tab 生命周期（只有一个 3 秒窗口），所以不进 shared/tab_state.cjs。
   */
  _noteRenderDeath(tabId, reason, exitCode) {
    const now = Date.now();
    this._renderDeaths = this._renderDeaths.filter((d) => now - d.at < 3000);
    this._renderDeaths.push({ tab: tabId, at: now, reason, exit: exitCode });
    if (this._renderDeaths.length < 2 || this._cascadeTimer) return;
    // 等 1 秒再汇总：级联里后面的进程往往晚几十到几百毫秒才报，立刻落会把
    // "9 个"写成"2 个"。
    this._cascadeTimer = setTimeout(() => {
      this._cascadeTimer = null;
      const burst = this._renderDeaths.filter((d) => Date.now() - d.at < 5000);
      if (burst.length < 2) return;
      recordError('render_cascade', {
        count: burst.length,
        window_ms: 5000,
        tabs: burst.map((d) => d.tab),
        reasons: [...new Set(burst.map((d) => d.reason))],
        exit_codes: [...new Set(burst.map((d) => d.exit))],
        hint: '多个渲染进程同时退出 = 不是单页崩溃；先看 GPU / 网络服务（stderr.log 的 command_buffer_proxy_impl / network_service_instance_impl）',
      });
    }, 1000);
    if (this._cascadeTimer.unref) this._cascadeTimer.unref();
  }

  /**
   * Repaint on demand (ui.repaint). The "page shows stale content" case has
   * no observable state to detect it from — the DOM and evaluate already report
   * the NEW page while the compositor shows the OLD one — so the agent needs an
   * explicit "I know this window looks wrong, redraw it" call rather than a
   * heuristic.
   *
   * 这次调用就是全部：没有任何地方给重绘排队（曾经的 `_scheduleRepaint` /
   * `_repaintTimers` / 回执里的 `was_pending` 一起删了 —— 导航事件不挂重绘之后
   * 就没有调用方，见 newTab 里那段 2026-10-25 的注释），所以也不存在"浏览器本来
   * 就排了一次，你不用问"这种状态。要确认重绘真的发生了看 `repaint_count`。
   */
  repaint(tabId, opts = {}) {
    const tid = tabId !== undefined && tabId !== null ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { ok: false, error: 'no-such-tab', tab: tid };
    const ok = this._forceRepaint(view, { hard: opts && opts.hard === true });
    return { ok, tab: tid, was_active: tid === this.activeTab, repaint_count: this._repaintCount || 0 };
  }

  /** 白屏相关的"值得报出去的结论"；正常页面返回 null（listTabs 不带这个字段）。 */
  _paintProblem(tabId) {
    const p = this._paintState.get(tabId);
    if (!p) return null;
    // 这四种都不是"用户可见的白屏"，不该出现在 list_tabs 里：
    //   ok / empty-legit 是正常，not-ready 是还没加载完，no-frame 是**我们自己
    //   没看到画面**（视图被销毁等）—— 把诊断失败说成页面故障，是最坏的一种谎。
    if (p.verdict === 'ok' || p.verdict === 'empty-legit' || p.verdict === 'not-ready' || p.verdict === 'no-frame') return null;
    return {
      blank: !!p.blank,
      verdict: p.verdict,
      reason: p.reason,
      action: p.action,
    };
  }
}

export const paintMethods = Object.fromEntries(
  Object.entries(Object.getOwnPropertyDescriptors(PaintMethods.prototype))
    .filter(([name]) => name !== 'constructor')
    .map(([name, desc]) => [name, desc.value])
);
