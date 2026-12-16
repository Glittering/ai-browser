// pm_dialogs.js — PageManager 的浏览器级对话框协作者（S3a 从 page_manager.js 拆出）
//
// 方法以 this = PageManager 实例调用（挂在同一个原型上，见 page_manager.js 末尾）。
// 只负责对话框的盯梢/应答/回执记录；CDP entry 的生命周期仍归 page_manager。
import dialogPolicy from '../shared/dialog_policy.cjs';
import { withDeadline } from '../shared/deadline.js';
import { recordError } from './error_log.js';

class DialogMethods {
  // === 浏览器级对话框（alert / confirm / prompt / beforeunload）===
  //
  // 这类对话框由 Chromium 交给 embedder 渲染，Electron 画成原生 sheet：不在
  // DOM、不在 AX 树、点不到；**而且打开期间渲染器被阻塞**（Runtime.evaluate
  // 都不返回）。所以它必须由主进程应答 —— 页面侧的任何办法（JS 覆盖
  // window.confirm、语义树里找按钮）都治不了"渲染器已经停住"这件事。
  //
  // 应答走 CDP `Page.handleJavaScriptDialog`：该命令由浏览器进程处理，不需要
  // 渲染器，所以对话框阻塞页面时它照样生效。
  /**
   * 给这个 tab 装上"对话框盯梢"，并且**只有确认 Page 域真的启用了才算装上**。
   *
   * 为什么必须确认：`Page.javascriptDialogOpening` 只在 Page 域启用之后才广播，而
   * alert/confirm 是浏览器进程画的原生 sheet —— 它一打开就把渲染器冻住，此后任何要
   * 排队的命令都进不去，只能由浏览器进程应答（`Page.handleJavaScriptDialog`）。
   * 收不到事件 = 解不开 = 这条 tab 从此每条命令都超时。
   *
   * 旧实现是 attach 那一刻发一条 `Page.enable` **不等回执**、并且当场把 tab 记成
   * "已盯梢"。而 attach 恰恰最常发生在导航中/渲染器还没就绪的时候（本文件好几处都
   * 踩过：那时 Page.enable 会挂住或被拒），于是这条 tab 永远不会再试第二次。
   * 以前 background_ws 的 B2 是绿的，靠的是截图的 CDP 档顺手又发了一次 enable ——
   * 2026-11-03 把取帧档位改成 surface 优先之后，那层巧合没了，缺陷当场暴露：
   * 一个 alert 把整条 tab 冻到测试结束（act 超时 → get_tree 超时 → navigate 超时 →
   * 窗口连最小化都做不动）。
   *
   * 现在：回执成功才记账，失败就留给下一个时机（文档就绪、动作之前）再补。
   * 幂等，且同一 tab 同时只发一条 enable。
   *
   * ER-010B §3A.4(c)：本方法**只消费调用方递进来的 arming record**，绝不自己创建、
   * 替换或删除一条 —— record 的创建与 armRequested 声明唯一归 _startArming。
   * 同一 tab 上已经有人在装时（递归 _ensureCdp → _startArming），看到的就是
   * 现存的同一条 record/promise，不会起第二条 attempt。
   *
   * @returns {Promise<boolean>} 这条 tab 现在有没有被盯住
   */
  async _armDialogWatch(tabId, view, record) {
    const v = view || this._getView(tabId);
    const wc = v && v.webContents;
    // record 必须还属于当前 entry 与同一个 wc；record 缺失（不应发生，防御）也不装。
    if (!record || !wc || record.wc !== wc || record.entry !== this._cdpTabs.get(tabId)) return false;
    if (this._wcState(wc) !== 'alive') return false;
    // 持久成功态先查：已经盯住（acked + wc 绑定 watch record）就不重启、不发命令。
    if (this._isArmingComplete(record.entry, wc, tabId)) return true;

    const p = this._ensureCdp(tabId, v, 'Page'); // 递归 _startArming 只会复用同一条 record
    const entry = this._cdpTabs.get(tabId);
    if (!entry || entry !== record.entry || entry.wc !== wc) return false;
    if (!p) {
      // 没 promise = 要么 Page 已经 acked，要么压根没挂上调试器。
      // ER-010B：!p 分支**只信 acked**（决不查 domains —— domains 只是请求登记，
      // 同步 throw / 非 thenable 都能伪造它），否则就是把"没 attach"记成"已经盯住"。
      if (entry.acked.has('Page') && !entry.pending.has('Page') && !entry.poisoned.has('Page')) {
        this._setWatchRecord(tabId, wc, entry);
        return true;
      }
      return false;
    }
    const attempt = entry.pending.get('Page');
    if (!attempt) return false;

    try {
      await withDeadline(attempt.promise, this._dialogArmBudgetMs(), 'page_enable_dialog_watch');
    } catch (_) {
      // 预算内没等到回执：把这条 attempt 标记为 abandoned + poisoned（pending 保留，
      // 绝不声称取消底层命令）。不算装上，下一个时机再补。
      try { this._markAttemptAbandoned(tabId, entry, 'Page', attempt); }
      catch (err) { recordError('cdp_arming_abandon_failed', { tab: tabId, message: String(err && err.message) }); }
      return false;
    }
    try {
      if (this._cdpTabs.get(tabId) !== entry || entry.wc !== wc
          || this._wcState(wc) !== 'alive') return false;
      if (attempt.abandoned || !entry.acked.has('Page') || entry.pending.has('Page')) return false;
      this._setWatchRecord(tabId, wc, entry);
      return true;
    } catch (err) {
      // await 之后的同步失败：调用方的 .catch 也观测得到，这里如实落账后按失败算。
      recordError('cdp_arming_failed', { tab: tabId, message: String(err && err.message) });
      return false;
    }
  }

  /**
   * 导航后补装盯梢（幂等钩子）。
   *
   * attach 的那一刻往往是这条 tab 最不具备"命令能被接单"条件的时刻；文档就绪之后才
   * 是该发 Page.enable 的时候。所以除了 attach 时顺手试一次，每次主文档导航完成都再
   * 试一次 —— 已经盯住了就只有一次绑定查询，不发消息。
   *
   * ER-010B §3A.4(c)：重试一律走工厂请求路径 _requestEntryArming，不再直接调
   * _armDialogWatch。wc 销毁的清理归**每个 entry 自己的 destroyed 处理器**
   * （_onWebContentsDestroyed，按 entry/wc 身份摘记录）—— 旧 wc 的销毁绝不能
   * 无差别删掉同 tabId 上新 wc 的盯梢记录，所以这里不再挂 destroyed 删除。
   */
  _attachDialogWatchHook(tabId, view) {
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (!this._dialogWatchHooked) this._dialogWatchHooked = new WeakSet();
    if (this._dialogWatchHooked.has(wc)) return;
    this._dialogWatchHooked.add(wc);
    const retry = () => { this._requestEntryArming(tabId, view); };
    wc.on('dom-ready', retry);
    wc.on('did-navigate', retry);
  }

  /** 补装盯梢时给 Page.enable 的预算（毫秒）。env 可调是为了在单测里不真的等 1.5s。 */
  _dialogArmBudgetMs() {
    const v = Number(process.env.AI_BROWSER_DIALOG_ARM_MS);
    return Number.isFinite(v) && v >= 50 ? v : 1500;
  }

  /** 当前策略（实例字段优先，便于测试/诊断；否则读环境变量）。 */
  _dialogPolicyNow() {
    return this.dialogPolicy || dialogPolicy.policyFromEnv();
  }

  async _handleDialogOpening(tabId, params, entry) {
    const dialog = {
      type: String((params && params.type) || 'alert'),
      message: String((params && params.message) || ''),
      defaultPrompt: params && params.defaultPrompt,
      at: Date.now(),
    };
    const decision = dialogPolicy.decideDialog(dialog, { policy: this._dialogPolicyNow() });
    if (!decision.auto) {
      // manual：不替调用方决定，把状态挂出去（listTabs 可见），由人来点。
      // F-4：陈旧 entry 绝不写当前 tab 的状态。
      if (entry && this._cdpTabs.get(tabId) !== entry) return;
      this._openDialogs.set(tabId, { type: dialog.type, message: dialog.message });
      return;
    }
    // F-4：应答使用捕获 entry 的 wc；命令前由 _answerDialog 再拒绝陈旧 entry。
    const handled = await this._answerDialog(tabId, decision.accept, decision.promptText, entry);
    // await 之后复核身份：A 的迟到应答绝不能删/写 B 的 _openDialogs/_lastDialog。
    if (entry && this._cdpTabs.get(tabId) !== entry) return;
    this._openDialogs.delete(tabId);
    if (!handled) return;
    this._lastDialog.set(tabId, {
      type: dialog.type,
      message: dialog.message,
      accept: !!decision.accept,
      ...(decision.accept && decision.promptText ? { prompt_text: decision.promptText } : {}),
      auto: true,
      at: dialog.at,
    });
  }

  async _answerDialog(tabId, accept, promptText, entry) {
    // F-4：身份绑定的应答 —— 有 entry 时只用它捕获的 wc，并在命令前拒绝陈旧 entry；
    // 无 entry（兼容旧直调）才回落到按 tabId 查当前视图。
    let wc = null;
    if (entry) {
      if (this._cdpTabs.get(tabId) !== entry) return false;   // 陈旧 entry：绝不发命令
      wc = entry.wc;
    } else {
      const view = this._getView(tabId);
      wc = view && view.webContents;
    }
    if (!wc || this._wcState(wc) !== 'alive') return false;
    try {
      const params = { accept: !!accept };
      if (accept && typeof promptText === 'string' && promptText) params.promptText = promptText;
      await withDeadline(
        wc.debugger.sendCommand('Page.handleJavaScriptDialog', params),
        2000,
        'dialog_handle'
      );
      return true;
    } catch (_e) {
      return false;   // "No dialog is showing" / debugger 未 attach：都不是错误
    }
  }

  /**
   * 兜底：动作超时时**探测**是否有对话框把渲染器冻结了，并按策略应答。
   *
   * 为什么需要它：事件监听依赖 Page 域已启用。若某个 tab 从未启用（或启用被
   * 1500ms deadline 掐掉），我们就收不到 javascriptDialogOpening，但仍然必须
   * 有能力把它解开 —— 否则那条 tab 会永久卡死，只能重启浏览器。
   * CDP 对"没有对话框"会返回 "No dialog is showing"，正好当探测用。
   *
   * @returns {null|{type,message,accept,auto,recovered:true}} 解开了就返回信息
   */
  async recoverBlockedTab(tabId) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const decision = dialogPolicy.decideDialog({ type: 'confirm' }, { policy: this._dialogPolicyNow() });
    if (!decision.auto) return null;          // manual 策略：不擅自替人点
    const view = this._getView(tid);
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return null;
    try {
      await withDeadline(
        wc.debugger.sendCommand('Page.handleJavaScriptDialog', { accept: decision.accept }),
        2000,
        'dialog_probe'
      );
    } catch (_e) {
      return null;                            // 没有对话框（或 CDP 不可用）
    }
    const known = this._openDialogs.get(tid) || {};
    this._openDialogs.delete(tid);
    const info = {
      type: known.type || 'unknown',
      message: known.message || '',
      accept: !!decision.accept,
      auto: true,
      recovered: true,
      at: Date.now(),
    };
    this._lastDialog.set(tid, info);
    return info;
  }

  /** 取"这次动作期间"处理过的对话框（回执用）。 */
  _dialogSince(tabId, since) {
    const d = this._lastDialog.get(tabId);
    if (!d || d.at < since) return null;
    const { at, ...rest } = d;
    return rest;
  }
}

export const dialogMethods = Object.fromEntries(
  Object.entries(Object.getOwnPropertyDescriptors(DialogMethods.prototype))
    .filter(([name]) => name !== 'constructor')
    .map(([name, desc]) => [name, desc.value])
);
