// pm_cdp_input.js — PageManager 的 CDP 受信输入协作者（S3b 从 page_manager.js 拆出）
//
// 方法以 this = PageManager 实例调用（挂在同一个原型上，见 page_manager.js 末尾）。
// 覆盖点击/键盘/文本/上传的受信输入派发与 OOPIF 坐标换算；不决定目标标签页与动作编排。
import fs from 'node:fs';
import path from 'node:path';
import strokeGeometry from '../shared/stroke_geometry.cjs';
import { withDeadline } from '../shared/deadline.js';
import { normalizeInputText, skeletalInputText } from '../shared/input_verify.js';
import frameProbe from '../shared/frame_probe.cjs';
import findRefUtil from '../shared/find_ref.cjs';
import deepActiveUtil from '../shared/deep_active.cjs';
import keyDispatchUtil from '../shared/key_dispatch.cjs';
import hitPointUtil from '../shared/hit_point.cjs';
import refGuard from '../shared/ref_guard.cjs';

const findRefExpr = findRefUtil.findRefExpr;
const findDescExpr = findRefUtil.findDescExpr;
const deepActiveExpr = deepActiveUtil.deepActiveExpr;
const keyDispatchPlan = keyDispatchUtil.keyDispatchPlan;
const { hitTestResultExpr, hitInfoExpr, deepHitExpr } = hitPointUtil;

// 具名按键 → CDP Input.dispatchKeyEvent 参数。agent 用自然名字（'Delete'、
// 'Escape'、'ArrowRight'、'a'）而不是让人去查 Windows 虚拟键码。
// vk 用 Windows 虚拟键码（Chromium 在 macOS 上也按它解释）。
const NAMED_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  NumpadEnter: { key: 'Enter', code: 'NumpadEnter', vk: 13 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Esc: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  Minus: { key: '-', code: 'Minus', vk: 189 },
  Equal: { key: '=', code: 'Equal', vk: 187 },
  '0': { key: '0', code: 'Digit0', vk: 48 },
  '1': { key: '1', code: 'Digit1', vk: 49 },
  '2': { key: '2', code: 'Digit2', vk: 50 },
  '3': { key: '3', code: 'Digit3', vk: 51 },
  '4': { key: '4', code: 'Digit4', vk: 52 },
  '5': { key: '5', code: 'Digit5', vk: 53 },
  '6': { key: '6', code: 'Digit6', vk: 54 },
  '7': { key: '7', code: 'Digit7', vk: 55 },
  '8': { key: '8', code: 'Digit8', vk: 56 },
  '9': { key: '9', code: 'Digit9', vk: 57 },
};

// 修饰键 → CDP modifiers 位掩码（Alt=1, Ctrl=2, Meta=4, Shift=8）。
function modifierMask(modifiers) {
  let m = 0;
  for (const k of modifiers || []) {
    const s = String(k).toLowerCase();
    if (s === 'alt' || s === 'option') m |= 1;
    else if (s === 'control' || s === 'ctrl') m |= 2;
    else if (s === 'meta' || s === 'cmd' || s === 'command') m |= 4;
    else if (s === 'shift') m |= 8;
  }
  return m;
}

/**
 * 解析一个按键名到 _cdpKey 需要的参数。支持具名键、单字符（字母/数字/符号）、
 * 以及 'Shift+Delete' / 'Meta+a' / 'Control+ArrowRight' 这类组合写法。
 * 返回 null 表示没有可靠的物理键表示；文本输入层改走 CDP insertText。
 */
const US_SYMBOL_KEYS = Object.freeze({
  ' ': ['Space', 32, 0], '!': ['Digit1', 49, 8], '@': ['Digit2', 50, 8], '#': ['Digit3', 51, 8],
  '$': ['Digit4', 52, 8], '%': ['Digit5', 53, 8], '^': ['Digit6', 54, 8],
  '&': ['Digit7', 55, 8], '*': ['Digit8', 56, 8], '(': ['Digit9', 57, 8],
  ')': ['Digit0', 48, 8], '_': ['Minus', 189, 8], '+': ['Equal', 187, 8],
  '{': ['BracketLeft', 219, 8], '}': ['BracketRight', 221, 8], '|': ['Backslash', 220, 8],
  ':': ['Semicolon', 186, 8], '\"': ['Quote', 222, 8], '<': ['Comma', 188, 8],
  '>': ['Period', 190, 8], '?': ['Slash', 191, 8], '~': ['Backquote', 192, 8],
  '`': ['Backquote', 192, 0], '[': ['BracketLeft', 219, 0], ']': ['BracketRight', 221, 0],
  '\\': ['Backslash', 220, 0], ';': ['Semicolon', 186, 0], ',': ['Comma', 188, 0],
  '/': ['Slash', 191, 0], '.': ['Period', 190, 0], '-': ['Minus', 189, 0],
  '=': ['Equal', 187, 0], "'": ['Quote', 222, 0],
});

function keySpec(name, extraModifiers) {
  const raw = String(name == null ? '' : name);
  const parts = raw.split('+').map((p) => p.trim()).filter(Boolean);
  const baseName = parts.length ? parts[parts.length - 1] : raw;
  const combos = parts.slice(0, -1);
  let mod = modifierMask([...(extraModifiers || []), ...combos]);

  let spec = NAMED_KEYS[baseName] || null;
  if (!spec && /^[a-zA-Z]$/.test(baseName)) {
    const up = baseName.toUpperCase();
    // key 用调用方给的大小写（'a' → 'a'），code 永远指物理键（'KeyA'）。
    // 曾经写成 `key: baseName !== up ? up : baseName` —— 对任何小写字母
    // baseName 都 !== 其大写，于是 'a' 被发成 'A'，页面 keydown 里读到的全是大写。
    spec = { key: baseName, code: 'Key' + up, vk: up.charCodeAt(0) };
    if (baseName === up) mod |= 8; // 大写字母本身意味着 Shift 按下
  }
  if (!spec && Object.prototype.hasOwnProperty.call(US_SYMBOL_KEYS, baseName)) {
    const [code, vk, symbolModifiers] = US_SYMBOL_KEYS[baseName];
    spec = { key: baseName, code, vk };
    mod |= symbolModifiers;
  }
  if (!spec) return null;
  // 真实浏览器在 Shift 按下时，字母键报的是大写 key。对齐它，否则页面里的
  // 快捷键判断（e.key === 'A'）会失灵。
  let key = spec.key;
  if ((mod & 8) && /^[a-z]$/.test(key)) key = key.toUpperCase();
  return { ...spec, key, mod };
}

class CdpInputMethods {
  // === CDP 受信输入（通用化，无框架特判）===
  // 任何网页/富文本/编辑器（Draft、ProseMirror、Quill、antd、shadcn…）都无需
  // 专项适配：点击/键盘/文本全部走 Chromium 真实输入管线（受信事件），等价于
  // 真实用户操作。识别层面只判断"是不是可编辑区"（contenteditable / input /
  // textarea），不嗅探任何框架类名；失败只返回错误让 agent 重新读取重试。

  _canCdp(view) {
    try {
      const d = view && view.webContents && view.webContents.debugger;
      return !!(d && typeof d.isAttached === 'function' && d.isAttached());
    } catch(e) { return false; }
  }

  async _cdpKey(inputCmd, p, opts) {
    // 「按键的默认动作」要的是 keypress，不是 keydown。决策本身抽在
    // shared/key_dispatch.cjs（纯函数，可单测），这里只负责按计划派发。
    // 两种语义：
    //   opts.activate = true  （ui.act press 用）→ 带 text 的 keyDown，产生默认动作
    //   否则（type 里的段间换行/删除）→ 保持 rawKeyDown，行为不变
    const plan = keyDispatchPlan(p, opts);
    const base = {
      windowsVirtualKeyCode: p.vk,
      nativeVirtualKeyCode: p.vk,
      code: p.code,
      key: p.key,
      text: p.text || '',
      modifiers: p.mod || 0,
    };
    if (plan.type === 'keyDown') {
      // keyDown 带 text：一次派发同时产出 keydown 与 char，等价真实按键。
      await inputCmd('Input.dispatchKeyEvent', { ...base, type: 'keyDown', text: plan.text });
    } else {
      await inputCmd('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
      // CDP 的 rawKeyDown 会忽略 text —— 带字符的键（换行）必须再发一个带
      // text 的 char 事件才会真的把字符插进去，否则 Enter 在 textarea /
      // 原生 contenteditable 里不产生任何换行（"a\nb\nc" 静默变成 "abc"）。
      if (plan.charText) await inputCmd('Input.dispatchKeyEvent', { ...base, type: 'char' });
    }
    await inputCmd('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  }

  // 解析某个 data-ai-id 属于哪个帧。**不能只认 axf- 前缀**：
  // DOM 抽取器会给同源 iframe 里的元素也写上普通的 data-ai-id（写在 iframe 自己的
  // document 上），这些 id 在顶层 document 里查不到 —— 实测 ComfyUI 的工具栏按钮
  // （节点库 / Zoom In / Fit View）就是这样，ui.act 一直报 "Target not found"。
  // 所以这里先看顶层，找不到再逐个帧找。返回 null 表示就在主帧里。
  async _owningFrameFor(view, aiId, tabId) {
    if (!aiId) return null;
    // `frame-N` 是合并门节点，页面里没有对应元素，别浪费一次顶层查询。
    if (/^axf-/.test(aiId) || /^frame-\d+$/.test(aiId)) return await this._owningFrame(view, aiId);
    try {
      const inTop = await this.evaluate(
        `!!${findRefExpr(JSON.stringify(aiId))}`,
        tabId
      );
      if (inTop) return null;
    } catch (e) { /* 顶层查询失败就继续找帧 */ }
    return await this._owningFrame(view, aiId);
  }

  // Locate the frame that owns a sub-frame handle (`axf-{frameSeq}-{idx}`).
  // Returns the WebFrameMain, or null when the handle lives in the main frame
  // (or is unlocatable) — callers fall back to the top-frame path.
  async _owningFrame(view, aiId) {
    const root = view.webContents.mainFrame;
    const frames = root && root.framesInSubtree ? root.framesInSubtree : [];
    // 树里暴露的 `frame-N` 是合并出来的门节点（shared/tree_observation_ops.js#mergeFrameTrees 的
    // gate），它在页面里**没有对应元素**。此前这里只会按 [data-ai-id] 找，于是
    // `{frame_ref:"frame-1"}` 必然报 frame_not_found —— 树里写着 frame-1，用起来
    // 说不存在。序号口径与 _readOopifFrames 一致（见 shared/frame_probe.pickSubframe）。
    const subs = frames.filter((f) => f !== root);
    const gateFrame = frameProbe.pickSubframe(subs, aiId);
    if (gateFrame || frameProbe.gateFrameIndex(aiId) != null) return gateFrame;
    for (const frame of frames) {
      if (frame === root) continue;
      try {
        const has = await frame.executeJavaScript(
          `!!${findRefExpr(JSON.stringify(aiId))}`
        );
        if (has) return frame;
      } catch (e) { /* skip */ }
    }
    return null;
  }

  // OOPIF 坐标换算：子帧 getBoundingClientRect 是本帧 CSS 像素；
  // 沿 WebFrameMain.parent 链逐层加上 owner iframe 的位置并应用 CSS scale，
  // 最终得到主 frame 视口坐标，供宿主 WebContents 的 CDP Input 使用。
  //
  // 定位 owner `<iframe>` 的**第一判据是身份，不是 URL**：`parent.frames` 里
  // 这一帧的序号，对应父文档 `window.frames[序号]` 那个 WindowProxy；和
  // `iframe.contentWindow` 做恒等比较（跨源也允许，同源策略只限制属性读取）。
  // 实测（2026-12-06）两种"按 URL 猜必然猜错"的常见形态：
  //   · srcdoc：iframe 元素的 `src` 是**空串**，没有 URL 可匹配；
  //   · src=/redir.html 但文档实际落在 /inner.html（302 或 SPA replace）：
  //     属性 URL 与真实 URL 必然不一致。
  // 这两种情况下旧逻辑找不到 owner，只能拒绝点击（能力回退）。身份匹配没有
  // 歧义，也顺带解决"同一个 src 的多个 iframe 谁是谁"。
  // name / URL 只作兜底：万一 window.frames 的序号与 WebFrameMain 的顺序不一致。
  async _hostIframe(frame) {
    try {
      // 在 WebFrameMain.parent 所属文档中找承载 frame 的 iframe。
      // 不要回到顶层 document：嵌套 OOPIF 的 owner 位于直接父帧，而且跨源
      // iframe 元素本身仍可由它的父文档读取（同源策略只限制子文档内容）。
      const parent = frame && frame.parent;
      if (!parent) return null;
      const child = await frame.executeJavaScript(
        '({ name: String(window.name||""), url: String(location.href||"") })'
      );
      const frameName = String((frame && frame.name) || (child && child.name) || '');
      const frameUrl = String((child && child.url) || (frame && frame.url) || '');
      // 这一帧在父文档里的子帧序号（身份判据的入参）。
      let childIndex = -1;
      try {
        const siblings = (parent && Array.isArray(parent.frames)) ? parent.frames : [];
        for (let i = 0; i < siblings.length; i += 1) {
          if (siblings[i] === frame) { childIndex = i; break; }
        }
      } catch (_) { childIndex = -1; }
      return await parent.executeJavaScript(
        `(function(frameName,frameUrl,childIndex){
           var frames=Array.prototype.slice.call(document.querySelectorAll('iframe'));
           var identity=null;
           if(childIndex>=0){
             try { identity=(window.frames&&window.frames[childIndex])||null; } catch(e) { identity=null; }
           }
           var best=null,bestScore=-1;
           frames.forEach(function(f){
             var r=f.getBoundingClientRect();
             if(r.width<4||r.height<4)return;
             var score=0;
             if(identity){
               try { if(f.contentWindow===identity) score=3; } catch(e) {}
             }
             if(score<3){
               if(frameName && f.name===frameName) score=Math.max(score,2);
               if(frameUrl && f.src){
                 try {
                   var a=new URL(f.src,document.baseURI), b=new URL(frameUrl);
                   if(a.origin===b.origin && a.pathname===b.pathname) score=Math.max(score,1);
                 } catch(e) {}
               }
             }
             if(score<=bestScore || score===0)return;
             var sx=r.width/Math.max(1,f.offsetWidth||r.width);
             var sy=r.height/Math.max(1,f.offsetHeight||r.height);
             best={
               x:r.left+(f.clientLeft||0)*sx,
               y:r.top+(f.clientTop||0)*sy,
               scaleX:sx,
               scaleY:sy,
               score:score
             };
             bestScore=score;
           });
           return best;
         })(${JSON.stringify(frameName)},${JSON.stringify(frameUrl)},${childIndex})`
      );
    } catch (e) { return null; }
  }

  // 将子帧内的 CSS 像素坐标逐层换算到主 frame 视口。
  // 只要中间任一 owner 无法唯一定位，就停止点击；绝不猜一个顶层坐标。
  async _framePointToRoot(view, frame, point) {
    const root = view && view.webContents && view.webContents.mainFrame;
    if (!root || !frame || !point) return null;
    let current = frame;
    let x = Number(point.x);
    let y = Number(point.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const visited = new Set();
    while (current && current !== root && visited.size < 32 && !visited.has(current)) {
      visited.add(current);
      const host = await this._hostIframe(current);
      if (!host) return null;
      x = host.x + x * (host.scaleX || 1);
      y = host.y + y * (host.scaleY || 1);
      current = current.parent;
    }
    if (current !== root) return null;
    return { x: Math.round(x), y: Math.round(y) };
  }

  // 受信鼠标事件：先把元素滚入视口（屏外元素直接 dispatchMouseEvent 时坐标落在
  // 视口外，事件命中 body/空白处——探针证实点击不聚焦却误报成功），再按滚动后的
  // 中心点发 mousemove → mousePressed/mouseReleased（click）或仅 move（hover）。
  // OOPIF 目标：定位在所属 frame 内执行，坐标 + frame 偏移换算到顶层视口。
  async _cdpPointerTarget(view, action, aiId, tabId, targetExpr = null, explicitPoint = null) {
    const isClick = action === 'click';
    const unavailable = (reason) => isClick
      ? { status: 'unavailable_before_dispatch', reason }
      : null;
    const partial = (reason, hitTest = null) => isClick
      ? { status: 'partial_or_unknown', reason, ...(hitTest ? { hit_test: hitTest } : {}) }
      : null;
    const tid = tabId !== undefined ? tabId : this.activeTab;

    // Pin one WebContents/debugger pair for the whole operation. Never re-read
    // view.webContents to choose an input recipient after asynchronous probes.
    const wc = view && view.webContents;
    const dbg = wc && wc.debugger;
    const isCurrentView = () => {
      try {
        const current = this._getView(tid);
        return current === view
          && current.webContents === wc
          && this._wcState(wc) === 'alive';
      } catch (_) {
        return false;
      }
    };
    if (!dbg || !this._canCdp(view)) {
      return unavailable('cdp debugger is not attached');
    }
    if (!isCurrentView()) return unavailable('view identity changed before target resolution');

    let owning;
    try {
      owning = await this._owningFrameFor(view, aiId, tid);
    } catch (e) {
      return unavailable('frame lookup failed: ' + String((e && e.message) || e));
    }
    if (!isCurrentView()) return unavailable('view identity changed during frame lookup');

    const inFrame = !!owning;
    if (explicitPoint && inFrame) {
      return unavailable('explicit click.at uses root viewport CSS pixels; child/OOPIF targets require their own frame-coordinate resolver');
    }
    if (inFrame && isClick) {
      try { this._focusWindow(view); } catch (e) {}
    }

    // A caller may supply a target expression for a uniquely URL-resolved
    // anchor. It is evaluated again immediately before dispatch, not trusted
    // as a stale Element handle returned by an earlier page evaluation.
    const resolveTarget = targetExpr || findRefExpr(JSON.stringify(aiId));
    const centerExpr = '(function(){var el=' + resolveTarget + ';if(!el)return null;' +
      'el.scrollIntoView({block:"center",inline:"center",behavior:"instant"});' +
      'var r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()';

    let center;
    if (explicitPoint) {
      const x = Number(explicitPoint.x), y = Number(explicitPoint.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return unavailable('click.at requires finite viewport CSS x/y');
      }
      center = { x, y };
      try {
        const dims = await this.evaluate('({w:window.innerWidth,h:window.innerHeight})', tid);
        if (!dims || x < 0 || y < 0 || x > dims.w || y > dims.h) {
          return unavailable('click.at is outside the root viewport CSS bounds');
        }
      } catch (e) {
        return unavailable('click.at viewport bounds unavailable: ' + String((e && e.message) || e));
      }
    } else {
      try {
        center = inFrame
          ? await owning.executeJavaScript(centerExpr)
          : await this.evaluate(centerExpr, tid);
      } catch (e) {
        return unavailable('target coordinates unavailable: ' + String((e && e.message) || e));
      }
    }
    if (!isCurrentView()) return unavailable('view identity changed during target resolution');
    if (!center) {
      return isClick
        ? { status: 'target_missing', reason: 'target ref or resolved link no longer exists' }
        : null;
    }

    let vp;
    try {
      vp = inFrame ? await this._framePointToRoot(view, owning, center) : center;
    } catch (e) {
      return unavailable('frame coordinate conversion failed: ' + String((e && e.message) || e));
    }
    if (!isCurrentView()) return unavailable('view identity changed during coordinate conversion');
    if (!vp) return unavailable('target coordinates cannot be mapped to the root viewport');

    try {
      this._focusWindow(view);
    } catch (e) {}

    let hitProbeJs = null;
    if (isClick) {
      let hitTest;
      try {
        hitProbeJs = hitTestResultExpr(resolveTarget, String(center.x), String(center.y));
        hitTest = inFrame
          ? await owning.executeJavaScript(hitProbeJs)
          : await this.evaluate(hitProbeJs, tid);
      } catch (e) {
        return unavailable('pre-dispatch hit test failed: ' + String((e && e.message) || e));
      }
      if (!isCurrentView()) return unavailable('view identity changed during hit test');
      if (!hitTest || hitTest.status !== 'reachable') {
        if (hitTest && hitTest.status === 'target_missing') {
          return { status: 'target_missing', reason: 'target disappeared during hit test', hit_test: hitTest };
        }
        return {
          status: 'blocked',
          reason: hitTest && hitTest.status === 'occluded' ? 'hit_test_miss_or_occluded' : 'hit_test_unknown',
          hit_test: hitTest || { status: 'unknown', point: center, target: null, hit: null },
        };
      }
    }

    // The target and coordinate evidence are now bound to the captured view.
    // If it changed during a prior await, fail before emitting any input.
    if (!isCurrentView()) return unavailable('view identity changed immediately before input');

    const send = (method, params) => dbg.sendCommand(method, params);
    try {
      // Once the first event is attempted, even a rejected acknowledgement is
      // ambiguous: Chromium may already have delivered it. Never repeat it.
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: vp.x, y: vp.y });
      if (!isCurrentView()) return partial('view identity changed during mouse move');

      if (isClick) {
        // mouseMoved can itself run page code (hover menus, overlays, layout
        // changes). Revalidate at the cursor before pressing; otherwise a layer
        // shown by hover could receive the click while the old target was tested.
        let postMoveHit;
        try {
          postMoveHit = inFrame
            ? await owning.executeJavaScript(hitProbeJs)
            : await this.evaluate(hitProbeJs, tid);
        } catch (e) {
          return partial('post-move hit test failed: ' + String((e && e.message) || e), { status: 'unknown', point: center, target: null, hit: null });
        }
        if (!isCurrentView()) return partial('view identity changed during post-move hit test', postMoveHit || { status: 'unknown', point: center, target: null, hit: null });
        if (!postMoveHit || postMoveHit.status !== 'reachable') {
          return partial('target no longer owns the pointer after pointer move; mousePressed was not sent', postMoveHit || { status: 'unknown', point: center, target: null, hit: null });
        }

        await send('Input.dispatchMouseEvent', {
          type: 'mousePressed', x: vp.x, y: vp.y,
          button: 'left', buttons: 1, clickCount: 1,
        });
        if (!isCurrentView()) return partial('view identity changed during mouse press');

        await send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: vp.x, y: vp.y,
          button: 'left', buttons: 0, clickCount: 1,
        });
        if (!isCurrentView()) return partial('view identity changed during mouse release');
      }
    } catch (e) {
      return partial('CDP input acknowledgement failed: ' + String((e && e.message) || e));
    }

    return isClick
      ? { status: 'dispatched', clicked_via: 'cdp-click' }
      : 'cdp-hover';
  }

  // 受信滚轮（ui.act {action:'wheel'}）。
  //
  // 为什么需要：`ui.scroll` 只是 `window.scrollBy`，对**画布类应用完全无效** ——
  // 无限画布/地图/图表靠 wheel 事件缩放与平移，而不是文档滚动。实测在 rhtv 画布上
  // ui.scroll 一点用都没有，agent 因此既看不见全图、也缩不进去。
  //   params.dy < 0 → 向上滚 / 缩小；> 0 → 向下滚 / 放大（配合 hold:['Control']）
  //   params.dx     横向滚动
  //   params.at     显式落点坐标；否则落在 target 元素中心（先滚入视口），再否则视口中心
  //   params.keys   修饰键（画布缩放通常要 Control）
  async _cdpWheel(view, aiId, params, tabId) {
    if (!this._canCdp(view)) return null;
    const owning = await this._owningFrameFor(view, aiId, tabId);
    const run = async (body) => {
      const fn = `(function(){${body}})()`;
      return owning ? owning.executeJavaScript(fn) : this.evaluate(fn, tabId);
    };
    try {
      this._focusWindow(view);
    } catch (e) {}

    const dims = await run('return {w:window.innerWidth,h:window.innerHeight};');
    let at = null;
    if (params.at && Number.isFinite(Number(params.at.x))) {
      at = { x: Math.round(Number(params.at.x)), y: Math.round(Number(params.at.y)) };
    } else if (aiId) {
      // 穿透 shadow：目标在 Web Component 里时 document.querySelector 够不着，
      // 落点会静默退化成视口中心 —— 滚轮打到完全无关的地方，还报成功。
      const c = await run(
        `var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return null;` +
        `el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});` +
        `var r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};`
      );
      if (c) at = c;
    }
    if (!at) at = { x: Math.round(dims.w / 2), y: Math.round(dims.h / 2) };
    if (at.x < 0 || at.y < 0 || at.x > dims.w || at.y > dims.h) {
      return { success: false, error: `wheel: point (${at.x},${at.y}) is outside the viewport (${dims.w}x${dims.h})`, at };
    }

    const dx = Number(params.dx) || 0;
    const dy = Number(params.dy) || 0;
    if (!dx && !dy) {
      return { success: false, error: 'wheel: need dx or dy (e.g. dy:-600 zooms/pans up; add hold:["Control"] for canvas zoom)' };
    }
    const mod = modifierMask(params.hold || params.keys);
    const steps = Math.min(20, Math.max(1, Number(params.steps) || 1));
    const dbg = view.webContents.debugger;
    for (let i = 0; i < steps; i++) {
      await dbg.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: at.x,
        y: at.y,
        deltaX: Math.round(dx / steps),
        deltaY: Math.round(dy / steps),
        modifiers: mod,
      });
      if (steps > 1) await new Promise((r) => setTimeout(r, 30));
    }
    return { success: true, wheeled_via: 'cdp-wheel', at, delta: { x: dx, y: dy }, modifiers: mod, steps };
  }

  // 连续画笔输入（ui.act {action:'stroke'}）。与 drag 严格分开：这里不做吸附、
  // 端点抖动、整数取整或重新插值曲线；只校验目标 Canvas，并按原序派发轨迹。
  async _cdpStroke(view, aiId, params, tabId) {
    if (!this._canCdp(view)) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: 'stroke requires an attached CDP debugger' };
    }
    const normalized = strokeGeometry.normalizeStrokePoints(params.points);
    if (!normalized.ok) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: normalized.error };
    }
    const dense = strokeGeometry.densifyPolyline(normalized.points, 2);
    if (!dense.ok) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: dense.error };
    }
    const points = dense.points;
    const totalLength = dense.length;
    if (!(totalLength > 0)) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: 'stroke path length must be greater than zero' };
    }
    const duration = params.duration_ms === undefined
      ? Math.min(5000, Math.max(160, Math.round(totalLength * 1.2)))
      : Number(params.duration_ms);
    if (!Number.isInteger(duration) || duration < 0 || duration > 10000) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: 'stroke duration_ms must be an integer from 0 to 10000' };
    }

    const wc = view.webContents;
    const dbg = wc && wc.debugger;
    if (!dbg || !this._canCdp(view)) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: 'stroke debugger is unavailable' };
    }
    const assertCurrent = () => {
      const current = this._getView(tabId);
      if (current !== view || view.webContents !== wc || wc.debugger !== dbg || !this._canCdp(view)) {
        throw new Error('stroke interrupted: tab or debugger identity changed');
      }
    };

    let geometry;
    try {
      const pointsJson = JSON.stringify(points);
      const idJson = JSON.stringify(String(aiId));
      const js = `(function(){
        var el=${findRefExpr(idJson)};
        if(!el||el.tagName!=='CANVAS'||!el.isConnected||el.ownerDocument!==document)
          return {ok:false,error:'stroke target must be a connected top-frame HTMLCanvasElement'};
        var r=el.getBoundingClientRect(),s=getComputedStyle(el);
        if(!(r.width>0&&r.height>0)||s.display==='none'||s.visibility==='hidden'||s.pointerEvents==='none'||Number(s.opacity)===0)
          return {ok:false,error:'stroke target canvas is not visibly hit-testable'};
        var quad=null,fallbackStyles=null;
        try {
          var qs=typeof el.getBoxQuads==='function'?el.getBoxQuads({box:'content'}):null;
          if(qs&&qs[0]){var q=qs[0];quad=[[q.p1.x,q.p1.y],[q.p2.x,q.p2.y],[q.p3.x,q.p3.y],[q.p4.x,q.p4.y]];}
        } catch(_){}
        if(!quad){
          var styleSnapshot=function(v){return {
            transform:v.transform||'none',translate:v.translate,rotate:v.rotate,scale:v.scale,
            perspective:v.perspective,offsetPath:v.offsetPath,zoom:v.zoom,
            borderLeftWidth:v.borderLeftWidth,borderRightWidth:v.borderRightWidth,
            borderTopWidth:v.borderTopWidth,borderBottomWidth:v.borderBottomWidth,
            paddingLeft:v.paddingLeft,paddingRight:v.paddingRight,
            paddingTop:v.paddingTop,paddingBottom:v.paddingBottom
          };};
          var ancestors=[];
          for(var a=el.parentElement;a;a=a.parentElement){
            ancestors.push(styleSnapshot(getComputedStyle(a)));
            if(ancestors.length>128)break;
          }
          fallbackStyles={target:styleSnapshot(s),ancestors:ancestors};
          quad=[[r.left,r.top],[r.right,r.top],[r.right,r.bottom],[r.left,r.bottom]];
        }
        var ps=${pointsJson},misses=[];
        for(var i=0;i<ps.length;i++){
          var h=document.elementFromPoint(ps[i][0],ps[i][1]);
          if(h!==el){misses.push(i);if(misses.length>=16)break;}
        }
        return {ok:true,rect:{x:r.x,y:r.y,width:r.width,height:r.height},quad:quad,fallbackStyles:fallbackStyles,misses:misses,dpr:Number(window.devicePixelRatio)||1};
      })()`;
      geometry = await this.evaluate(js, tabId);
      if (!geometry || geometry.ok !== true) {
        return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: (geometry && geometry.error) || 'stroke canvas geometry could not be verified' };
      }
      if (geometry.fallbackStyles && !strokeGeometry.canUseRectFallback(geometry.fallbackStyles)) {
        return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: 'Canvas transforms prevent an exact rectangle fallback; refusing approximate stroke coordinates' };
      }
      if (geometry.misses && geometry.misses.length) {
        return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: 'stroke path does not hit the requested canvas at every point', hit_misses: geometry.misses };
      }
      const quad = geometry.quad;
      for (let i = 0; i < points.length; i++) {
        if (!strokeGeometry.pointInQuad(points[i], quad)) {
          return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: `stroke point ${i} is outside the canvas content quad` };
        }
      }
      assertCurrent();
    } catch (e) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: String((e && e.message) || e).slice(0, 240) };
    }

    // CDP mouse input produces precise PointerEvents, but Chromium rounds the
    // compatibility MouseEvents to integer CSS pixels. Legacy canvas engines
    // (including Fabric's mouse path) consume those MouseEvents, so bridge the
    // immediately preceding trusted PointerEvent coordinates into its paired
    // MouseEvent while this one stroke is in flight.
    const adapterKey = '__aiBrowserStrokeCoordinateAdapter_v1';
    const adapterKeyJson = JSON.stringify(adapterKey);
    const adapterIdJson = JSON.stringify(String(aiId));
    const adapterInstallJs = `(function(){
      var el=${findRefExpr(adapterIdJson)};
      if(!el||el.tagName!=='CANVAS'||!el.isConnected)return {ok:false,error:'stroke coordinate adapter target is unavailable'};
      if(typeof PointerEvent!=='function')return {ok:false,error:'subpixel stroke requires browser PointerEvent support'};
      var eventRoot=el.getRootNode();
      if(!eventRoot||typeof eventRoot.addEventListener!=='function')return {ok:false,error:'stroke canvas has no observable event root'};
      var key=${adapterKeyJson};
      if(el[key]||window[key])return {ok:false,error:'another stroke coordinate adapter is already active in this tab'};
      var pending=null,active=false,pointerEvents=0,mouseEventsSeen=0,mouseEventsPatched=0,patchFailures=0;
      var fields=['clientX','clientY','pageX','pageY','screenX','screenY','offsetX','offsetY','movementX','movementY','x','y','layerX','layerY'];
      var paired={pointerdown:'mousedown',pointermove:'mousemove',pointerup:'mouseup'};
      function onPointer(e){
        if(e.target!==el)return;
        if(e.type==='pointerdown')active=true;
        if(!active)return;
        var values={};
        for(var i=0;i<fields.length;i++)values[fields[i]]=e[fields[i]];
        pending={type:e.type,target:e.target,values:values};
        pointerEvents++;
      }
      function onMouse(e){
        if(!active||e.target!==el)return;
        mouseEventsSeen++;
        if(!pending||pending.target!==e.target||paired[pending.type]!==e.type)return;
        var complete=true;
        for(var i=0;i<fields.length;i++){
          var name=fields[i];
          try{Object.defineProperty(e,name,{configurable:true,value:pending.values[name]});}
          catch(_){complete=false;patchFailures++;}
        }
        if(complete)mouseEventsPatched++;
        pending=null;
        if(e.type==='mouseup')active=false;
      }
      var pointerTypes=['pointerdown','pointermove','pointerup'];
      var mouseTypes=['mousedown','mousemove','mouseup'];
      for(var i=0;i<pointerTypes.length;i++)eventRoot.addEventListener(pointerTypes[i],onPointer,true);
      for(var i=0;i<mouseTypes.length;i++)eventRoot.addEventListener(mouseTypes[i],onMouse,true);
      var adapter={dispose:function(){
        for(var i=0;i<pointerTypes.length;i++)eventRoot.removeEventListener(pointerTypes[i],onPointer,true);
        for(var i=0;i<mouseTypes.length;i++)eventRoot.removeEventListener(mouseTypes[i],onMouse,true);
        pending=null;active=false;
        return {pointer_events:pointerEvents,mouse_events_seen:mouseEventsSeen,mouse_events_patched:mouseEventsPatched,patch_failures:patchFailures};
      }};
      el[key]=adapter;
      window[key]=adapter;
      return {ok:el[key]===adapter&&window[key]===adapter};
    })()`;
    const adapterDisposeJs = `(function(){
      var el=${findRefExpr(adapterIdJson)},key=${adapterKeyJson},adapter=window[key]||(el&&el[key]);
      if(!adapter)return {adapter_missing:true,target_connected:!!(el&&el.isConnected)};
      var stats=adapter.dispose();
      try{if(window[key]===adapter)delete window[key];}catch(_){}
      try{if(el&&el[key]===adapter)delete el[key];}catch(_){}
      return {found:true,stats:stats};
    })()`;
    let adapterInstalled = false;
    const disposeAdapter = async () => {
      if (!adapterInstalled) return null;
      adapterInstalled = false;
      try {
        const result = await withDeadline(this.evaluate(adapterDisposeJs, tabId), 1000, 'stroke coordinate adapter cleanup');
        return result && result.found === true ? result.stats : result;
      } catch (e) {
        return { cleanup_error: String((e && e.message) || e).slice(0, 120) };
      }
    };
    try {
      const installed = await this.evaluate(adapterInstallJs, tabId);
      if (!installed || installed.ok !== true) {
        return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: (installed && installed.error) || 'could not install subpixel stroke coordinate adapter' };
      }
      adapterInstalled = true;
    } catch (e) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: String((e && e.message) || e).slice(0, 200) };
    }

    try { this._focusWindow(view); } catch (_) {}
    let pressAttempted = false;
    let released = false;
    let last = points[0];
    const send = async (type, point, down) => {
      assertCurrent();
      const p = { type, x: point[0], y: point[1], pointerType: 'mouse' };
      if (type === 'mouseMoved') {
        p.button = down ? 'left' : 'none';
        p.buttons = down ? 1 : 0;
      } else {
        p.button = 'left';
        p.buttons = down ? 1 : 0;
        p.clickCount = 1;
      }
      await withDeadline(dbg.sendCommand('Input.dispatchMouseEvent', p), 5000, 'stroke input');
    };
    const waitUntil = async (due) => {
      const remaining = due - Date.now();
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
    };
    let startedAt = 0;
    try {
      await send('mouseMoved', points[0], false);
      pressAttempted = true;
      await send('mousePressed', points[0], true);
      startedAt = Date.now();
      let walked = 0;
      for (let i = 1; i < points.length; i++) {
        const previous = points[i - 1];
        const point = points[i];
        walked += Math.hypot(point[0] - previous[0], point[1] - previous[1]);
        if (duration > 0) await waitUntil(startedAt + Math.round(duration * walked / totalLength));
        await send('mouseMoved', point, true);
        last = point;
      }
      if (duration > 0) await waitUntil(startedAt + duration);
      await send('mouseReleased', points[points.length - 1], false);
      released = true;
      const elapsed = Date.now() - startedAt;
      const adapterStats = await disposeAdapter();
      const expectedPointerEvents = points.length + 1;
      const pointerSequenceComplete = !!adapterStats && adapterStats.pointer_events === expectedPointerEvents;
      const mouseSequenceComplete = !!adapterStats && (
        adapterStats.mouse_events_seen === 0
        || (adapterStats.mouse_events_seen === expectedPointerEvents
          && adapterStats.mouse_events_patched === expectedPointerEvents
          && adapterStats.patch_failures === 0)
      );
      if (!pointerSequenceComplete || !mouseSequenceComplete) {
        return {
          success: false,
          stroke_outcome: 'partial_or_unknown',
          error: !pointerSequenceComplete
            ? 'stroke was dispatched, but the complete precise pointer sequence was not observed; verify the canvas before retrying'
            : 'legacy mouse coordinates were not fully restored from the precise pointer sequence; verify the canvas before retrying',
          released,
          pointer_events_observed: adapterStats && adapterStats.pointer_events,
          legacy_mouse_events_seen: adapterStats && adapterStats.mouse_events_seen,
          legacy_mouse_events_patched: adapterStats && adapterStats.mouse_events_patched,
          coordinate_patch_failures: adapterStats && adapterStats.patch_failures,
          adapter_debug: adapterStats === null ? 'null' : (adapterStats === undefined ? 'undefined' : adapterStats),
          ...(adapterStats && adapterStats.cleanup_error ? { adapter_cleanup_error: adapterStats.cleanup_error } : {}),
        };
      }
      return {
        success: true,
        stroke_outcome: 'dispatched',
        stroked_via: 'cdp-stroke',
        coordinate_space: 'viewport_css_px',
        coordinate_precision: 'subpixel',
        input_pointer: 'mouse',
        input_points: normalized.points.length,
        dispatched_points: points.length,
        event_count: points.length + 2,
        pointer_events_observed: adapterStats.pointer_events,
        legacy_mouse_events_patched: adapterStats.mouse_events_patched,
        coordinate_patch_failures: adapterStats.patch_failures,
        duration_ms: duration,
        elapsed_ms: elapsed,
        device_pixel_ratio: geometry.dpr,
      };
    } catch (e) {
      let releaseError = null;
      if (pressAttempted && !released) {
        try {
          if (this._getView(tabId) === view && view.webContents === wc && wc.debugger === dbg && this._canCdp(view)) {
            await withDeadline(dbg.sendCommand('Input.dispatchMouseEvent', {
              type: 'mouseReleased', x: last[0], y: last[1], button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse',
            }), 1000, 'stroke release');
            released = true;
          }
        } catch (releaseFailure) {
          releaseError = String((releaseFailure && releaseFailure.message) || releaseFailure).slice(0, 120);
        }
      }
      const adapterStats = await disposeAdapter();
      const uncertain = pressAttempted;
      return {
        success: false,
        stroke_outcome: uncertain ? 'partial_or_unknown' : 'unavailable_before_dispatch',
        error: uncertain
          ? `stroke may have partially applied; verify the canvas before retrying: ${String((e && e.message) || e).slice(0, 160)}`
          : String((e && e.message) || e).slice(0, 200),
        released,
        ...(adapterStats ? {
          pointer_events_observed: adapterStats.pointer_events,
          legacy_mouse_events_patched: adapterStats.mouse_events_patched,
        } : {}),
        ...(adapterStats && adapterStats.cleanup_error ? { adapter_cleanup_error: adapterStats.cleanup_error } : {}),
        ...(releaseError ? { release_error: releaseError } : {}),
      };
    }
  }

  // 受信拖拽（ui.act {action:'drag'}）—— 画布/看板/滑块/排序/框选这类交互的
  // 唯一通路。实测：合成 PointerEvent 拖不动采用 Pointer Capture 的应用
  // （React Flow 的画布节点，moved 恒为 0,0），因为 setPointerCapture 要求
  // 真实指针；合成 KeyboardEvent/MouseEvent 同理不被信任。所以拖拽**必须**
  // 走 CDP 的 Input.dispatchMouseEvent 序列，不是"有更好"。
  //
  // 端点解析：
  //   target                    起点元素（data-ai-id）
  //   params.from / params.to   {x,y} 视口绝对坐标（给了就优先，用于空白处起拖/落点）
  //   params.to_target          终点元素（data-ai-id）
  //   params.dx / params.dy     相对起点的位移（移动节点最常用）
  //   params.from_anchor/to_anchor  'center'(默认)|'left'|'right'|'top'|'bottom'
  //     方位锚点会优先落在元素内部的**连接点**（类名含 handle/port/anchor/
  //     connector 的小元素）上 —— 这正是"从 A 的右侧连到 B 的左侧"的自然表达，
  //     不需要 agent 知道连接点的 DOM 类名或 data-ai-id（它们通常没有）。
  //   params.steps / params.duration_ms  中间 mouseMoved 步数与总时长
  //   params.keys               拖拽期间按住的修饰键（如 ['Shift'] 轴向锁定）
  async _cdpDrag(view, aiId, params, tabId) {
    if (!this._canCdp(view)) return null;
    const owning = await this._owningFrameFor(view, aiId, tabId);
    const run = async (body) => {
      const fn = `(function(){${body}})()`;
      return owning ? owning.executeJavaScript(fn) : this.evaluate(fn, tabId);
    };
    try {
      this._focusWindow(view);
    } catch (e) {}

    const anchorOf = (a) => {
      const s = String(a || 'center').toLowerCase();
      return ['center', 'left', 'right', 'top', 'bottom'].indexOf(s) >= 0 ? s : 'center';
    };
    // 元素内的锚点解析（页内执行）。
    //   center  → 元素的几何中心，**不吸附**任何内部元素。这是"移动/平移"的语义，
    //             若吸附到连接点，在 React Flow 这类库里会变成"从连接点拉线"，
    //             与调用方的意图相反。
    //   四周    → 优先该方位的**连接点**（handle/port/connector 类的小元素），
    //             没有则退化为该边的中点。这是"连线"的语义。
    // 连接点识别用 classList 逐 token 词边界匹配 —— 上一版用
    // `[class*="anchor"]` 会把 `is-node-anchored` 这类无关类名当成连接点
    // （实测抢到了"标签"按钮），拖拽起点完全错位。
    // 传 aiId 而不是选择器：目标可能在 shadow 里，`document.querySelector` 够不着，
    // 报出来是 "drag: start element not found"，读起来像元素不存在。定位统一走
    // findRefExpr（穿透影子根），与点击路径口径一致。
    const pointFor = async (aiId, anchor, offset) => {
      const body =
        `var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return null;` +
        `var r=el.getBoundingClientRect();var side=${JSON.stringify(anchor)};` +
        `var cx=r.x+r.width/2,cy=r.y+r.height/2;` +
        `function isHandle(h){var cl=h.classList;for(var i=0;i<cl.length;i++){var t=cl[i];` +
        `if(/(^|[-_])handle([-_]|$)/.test(t)||/(^|[-_])port([-_]|$)/.test(t)||` +
        `/(^|[-_])connector([-_]|$)/.test(t)||/(^|[-_])anchor([-_]|$)/.test(t))return true;}return false;}` +
        `if(side==='center')return {x:cx,y:cy,via:'center'};` +
        `var M=12;` + // 连接点通常骑在边框上（一半在内一半在外），给一点容差
        `var hs=el.querySelectorAll('[data-handlepos],[class]');` +
        `var best=null,bestScore=-1e9;` +
        `for(var i=0;i<hs.length;i++){var h=hs[i];` +
        `if(!h.hasAttribute('data-handlepos')&&!isHandle(h))continue;` +
        `var hr=h.getBoundingClientRect();if(hr.width<=0&&hr.height<=0)continue;` +
        `var hx=hr.x+hr.width/2,hy=hr.y+hr.height/2;` +
        // 连接点必须附着在元素**自身**范围内。不加这条，元素内部某个用绝对定位
        // 甩到很远的子孙会被当成"最右侧的连接点"（实测解析出的点离节点 300px，
        // 于是连线整条落空、还报 success）。
        `if(hx<r.left-M||hx>r.right+M||hy<r.top-M||hy>r.bottom+M)continue;` +
        `var sc;` +
        `if(side==='right')sc=(hx-cx);else if(side==='left')sc=(cx-hx);` +
        `else if(side==='bottom')sc=(hy-cy);else if(side==='top')sc=(cy-hy);` +
        `if(sc>bestScore){bestScore=sc;best={x:hx,y:hy,via:'handle',el:h};}}` +
        // 自证可命中：选中的"连接点"必须真的是指针落在那个坐标时会命中的元素。
        // 很多站点把连接点画成 `pointer-events:none` + `opacity:0` 的**装饰**
        // （实测 rhtv 的画布：handle 全是 pe:none / op:0），此时按下去命中的其实是
        // 节点本体 —— 却仍报 via:'handle'，把"按错了地方"伪装成"按在连接点上"。
        //
        // 判定必须是"命中即是连接点，或连接点的子孙"。**不能**接受
        // `hit.contains(handle)`：节点本体当然包含自己的连接点，那样会把这个
        // 失败情形原样放行（第一版就是这么写的，实测仍然报 handle）。
        // 命中探测同样要穿透 shadow（连接点在 Web Component 里时，不穿透就
        // 恒判"没命中"，于是永远回退到 via:'edge'，把"按在连接点上"降级成
        // "按在节点边沿"）。跨 shadow 后用含 shadow 的祖先判定。
        `if(best){var hit=${deepHitExpr('best.x', 'best.y')};` +
        `var ok=false,c=hit,g=0;` +
        `while(c&&g++<128){if(c===best.el){ok=true;break;}c=c.parentNode||c.host||null;}` +
        `if(!ok)best=null;}` +
        `if(best){delete best.el;return best;}` +
        `if(side==='right')return {x:r.right,y:r.y+r.height/2,via:'edge'};` +
        `if(side==='left')return {x:r.left,y:r.y+r.height/2,via:'edge'};` +
        `if(side==='bottom')return {x:r.x+r.width/2,y:r.bottom,via:'edge'};` +
        `return {x:r.x+r.width/2,y:r.y,via:'edge'};`;
      const p = await run(body);
      if (!p) return null;
      const ox = offset && Number.isFinite(Number(offset.x)) ? Number(offset.x) : 0;
      const oy = offset && Number.isFinite(Number(offset.y)) ? Number(offset.y) : 0;
      return { x: Math.round(p.x + ox), y: Math.round(p.y + oy), via: p.via };
    };

    // 起点/落点上"实际是哪个元素"——拖拽最容易悄悄打偏（坐标落到了浮层、
    // 遮挡层或相邻的另一个节点上），不报出来就又是一次"报成功但没做对"。
    // 同时向上找最近的 data-ai-id：如果它**不是**本次目标，说明抓错了节点
    // （实测踩过：两个节点视觉重叠时，拖 A 实际按在叠在上面的 B 的浮层上，
    // 事件照常派发、success 照常返回，但什么都没动）。
    //
    // 穿透 shadow + 含 shadow 的上溯，理由同上。原来那版用 e.closest('[data-ai-id]')：
    // closest 走到影子树顶就停，影子内部的元素永远得到 id:null，于是 `is_target`
    // 恒为 true —— "抓错节点"的检测被静默跳过，正是它存在的意义所在。
    const atPointJs = (p, selfId) =>
      `var info=${hitInfoExpr(String(p.x), String(p.y))};if(!info)return null;` +
      `return {el:info.el,id:info.id,` +
      `is_target:(info.id===null||info.id===${JSON.stringify(String(selfId))})};`;

    // 起点
    let from = null;
    if (params.from && Number.isFinite(Number(params.from.x))) {
      from = { x: Math.round(Number(params.from.x)), y: Math.round(Number(params.from.y)), via: 'explicit' };
    } else if (aiId) {
      from = await pointFor(aiId, anchorOf(params.from_anchor), params.from_offset);
    }
    if (!from) return { success: false, error: 'drag: start element not found: ' + aiId };

    // 终点：显式坐标 > to_target 元素 > dx/dy 相对位移
    // 绝对坐标同时接受 {to:{x,y}} 与扁平的 to_x/to_y —— MCP 的 schema 用扁平写法
    // （更好填），raw WS 习惯嵌套写法。两种都在**这里**归一，避免"某一层认识、
    // 另一层不认识"的隐性不一致（实测踩过：raw WS 传 to_x 被当成没给落点）。
    let to = null;
    const explicitTo =
      params.to && Number.isFinite(Number(params.to.x))
        ? params.to
        : (Number.isFinite(Number(params.to_x)) || Number.isFinite(Number(params.to_y)))
          ? { x: params.to_x, y: params.to_y }
          : null;
    if (explicitTo && Number.isFinite(Number(explicitTo.x)) && Number.isFinite(Number(explicitTo.y))) {
      to = { x: Math.round(Number(explicitTo.x)), y: Math.round(Number(explicitTo.y)), via: 'explicit' };
    } else if (params.to_target) {
      to = await pointFor(params.to_target, anchorOf(params.to_anchor), params.to_offset);
      if (!to) return { success: false, error: 'drag: to_target not found: ' + params.to_target };
    } else if (Number.isFinite(Number(params.dx)) || Number.isFinite(Number(params.dy))) {
      to = { x: Math.round(from.x + Number(params.dx || 0)), y: Math.round(from.y + Number(params.dy || 0)), via: 'delta' };
    }
    if (!to) return { success: false, error: 'drag: need one of params.to / to_target / dx,dy' };

    // 视口校验：视口外的点直接派发会落到别的元素上，必须明确报错而不是静默误报成功。
    const dims = await run('return {w:window.innerWidth,h:window.innerHeight};');
    const inVp = (p) => p && p.x >= 0 && p.y >= 0 && p.x <= dims.w && p.y <= dims.h;
    if (!inVp(from)) {
      return { success: false, error: `drag: start point (${from.x},${from.y}) is outside the viewport (${dims.w}x${dims.h})`, drag_from: from };
    }
    if (!inVp(to)) {
      return { success: false, error: `drag: end point (${to.x},${to.y}) is outside the viewport (${dims.w}x${dims.h})`, drag_from: from, drag_to: to };
    }

    // 修饰键 → CDP modifiers 位掩码
    const mod = modifierMask(params.hold || params.keys);

    const dbg = view.webContents.debugger;
    const send = (m, p) => dbg.sendCommand(m, p);
    // 按键：画布类应用常把平移绑在中键/右键拖上（左键留给框选），所以要能选按键。
    const btnParam = String(params.button || 'left').toLowerCase();
    const btn = btnParam === 'middle' ? 'middle' : btnParam === 'right' ? 'right' : 'left';
    const downButtons = btn === 'middle' ? 4 : btn === 'right' ? 2 : 1;
    const steps = Math.min(60, Math.max(2, Number(params.steps) || 14));
    const total = Math.min(5000, Math.max(60, Number(params.duration_ms) || 420));
    const per = Math.max(4, Math.round(total / steps));

    // 记录起点/落点上到底是哪个元素：命中遮挡层或**另一个节点**时，调用方能立刻
    // 看出这一拖是不是打偏了，而不是拿到一个笼统的 success 去猜。
    const fromAt = await run(atPointJs(from, aiId)).catch(() => null);
    const toAt = await run(atPointJs(to, aiId)).catch(() => null);
    // 起点抓到了别的节点 = 视觉重叠下的抓错目标。事件会照常派发、页面却纹丝不动，
    // 必须显式告诉调用方，否则调用方只会以为"拖拽不生效"。
    const startOffTarget = !!(fromAt && fromAt.id && fromAt.id !== aiId);

    // 同坐标先 move 一次：让页面进入 hover 态（部分实现只在 hover 后才可拖）。
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, modifiers: mod });
    await new Promise((r) => setTimeout(r, 30));
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: btn, buttons: downButtons, clickCount: 1, modifiers: mod });
    // 按下后必须在**同一点**再补一次 mouseMoved：拖拽实现普遍以"按下后的第一个
    // mousemove"为位移基准点，若直接进位移循环，这一步的偏移会被吃掉 —— 实测
    // 请求 (-180,150) 只走到 (-167,139)，恰好是 13/14，稳定复现。
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: btn, buttons: downButtons, modifiers: mod });
    await new Promise((r) => setTimeout(r, Math.max(20, per)));
    // 中间位移是拖拽的本质：没有它，mousePressed/mouseReleased 同坐标就只是"点击"。
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = Math.round(from.x + (to.x - from.x) * t);
      const y = Math.round(from.y + (to.y - from.y) * t);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: btn, buttons: downButtons, modifiers: mod });
      await new Promise((r) => setTimeout(r, per));
    }
    // 收尾再补一次终点位置并等一拍再释放：实测「最后一步 mouseMoved 会被紧跟着的
    // mouseReleased 吃掉」，位移会稳定少 1/steps（14 步时实测 -180,150 只走了
    // -167,139 = 13/14）。多补一次终点让落点精确。
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: to.x, y: to.y, button: btn, buttons: downButtons, modifiers: mod });
    await new Promise((r) => setTimeout(r, Math.max(30, per)));
    // 终点"停稳"：再补几个亚像素级的微动。高缩放的画布上连接点只有 1–3 像素，
    // 一次到点未必被框架的命中判定捕捉到（实测 8.3% 缩放的 React Flow 画布上
    // 连线时好时坏）；人手在目标上也会有这种细微停顿/抖动。
    const settle = Number(params.settle_moves) >= 0 ? Number(params.settle_moves) : 3;
    for (let k = 0; k < settle; k++) {
      const jx = to.x + (k % 2 === 0 ? 1 : -1);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: jx, y: to.y, button: btn, buttons: downButtons, modifiers: mod });
      await new Promise((r) => setTimeout(r, Math.max(12, Math.round(per / 3))));
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: to.x, y: to.y, button: btn, buttons: downButtons, modifiers: mod });
    await new Promise((r) => setTimeout(r, Math.max(20, Math.round(per / 2))));
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: btn, buttons: 0, clickCount: 1, modifiers: mod });
    return {
      success: true,
      dragged_via: 'cdp-drag',
      button: btn,
      target: aiId,
      drag_from: from,
      drag_to: to,
      from_at: fromAt && fromAt.el,
      from_at_id: fromAt && fromAt.id,
      to_at: toAt && toAt.el,
      to_at_id: toAt && toAt.id,
      start_hit_target: !startOffTarget,
      steps,
      // 抓在了别的元素上：这一拖很可能什么也没动。明确警告而不是让调用方
      // 从"什么都没发生"里自己猜原因。
      warning: startOffTarget
        ? `drag started on a different element (${fromAt.id}) than the target (${aiId}) — often caused by visual overlap; pass from_offset to aim at another point of the element`
        : undefined,
    };
  }

  // 受信按键（ui.act {action:'press'}）——删除节点/撤销重做/取消选中/方向键微调
  // 这类应用快捷键的唯一通路。target 可选：给了就先在页内聚焦它，否则按键发给
  // 当前焦点（多数画布应用的快捷键挂在 document/window 上，先点一下画布即可）。
  async _cdpPress(view, aiId, params, tabId) {
    if (!this._canCdp(view)) return null;
    const owning = await this._owningFrameFor(view, aiId, tabId);
    const run = async (body) => {
      const fn = `(function(){${body}})()`;
      return owning ? owning.executeJavaScript(fn) : this.evaluate(fn, tabId);
    };
    try {
      this._focusWindow(view);
    } catch (e) {}
    if (aiId) {
      // 穿透 shadow：目标在 Web Component 里时 querySelector 拿不到 el，
      // focus 这一步被静默跳过 —— 按键发给"当前焦点"（多半是 body），
      // 现象是快捷键完全没生效，但回执照常 success。
      await run(`var el=${findRefExpr(JSON.stringify(String(aiId)))};if(el&&el.focus)el.focus();return true;`);
    }
    const list = Array.isArray(params.keys) && params.keys.length
      ? params.keys
      : [params.key !== undefined ? params.key : 'Enter'];
    const dbg = view.webContents.debugger;
    const send = (m, p) => dbg.sendCommand(m, p);
    const done = [];
    for (const name of list) {
      const spec = keySpec(name, params.modifiers);
      if (!spec) return { success: false, error: 'press: unsupported key: ' + String(name), pressed: done };
      await this._cdpKey(send, spec, { activate: true });
      done.push(spec.key);
      await new Promise((r) => setTimeout(r, Math.max(20, Number(params.interval_ms) || 60)));
    }
    return { success: true, pressed_via: 'cdp-key', pressed: done };
  }

  // 富文本粘贴（ui.act {action:'paste'}）—— 把带格式内容（HTML）送进编辑器的
  // 唯一可靠通路。
  //
  // 为什么需要这个动作而不是让调用方自己合成事件：
  //   1) setContent/type 走 CDP 受信键盘，只能送**纯文本** —— 标题层级、代码块、
  //      加粗、列表全丢失。B站图文那篇只能发纯文本版，就是这个原因。
  //   2) 在 OOPIF 子帧里（B站 read-editor），ui.evaluate 到不了那个执行上下文，
  //      调用方连"自己搓一个 paste 事件"都做不到 —— 这是最疼的一条。
  //   3) 粘贴是编辑器的**一等公民路径**：Draft.js 的 DraftPasteProcessor、
  //      ProseMirror 的 transformPastedHTML、Quill 的 clipboard 模块都会把
  //      text/html 转成各自的内部文档模型。合成一个带 clipboardData 的
  //      ClipboardEvent('paste') 正是触发这条路径的正规方式，与真人粘贴等效。
  //
  // 参数契约：params.html（优先）或 params.text。两者都空 → 明确报错，
  // 不静默成功（同 cdp-input-empty-text 的教训）。
  async _pasteViaCdp(view, aiId, params, tabId) {
    if (!this._canCdp(view)) return null;
    const html = typeof params.html === 'string' ? params.html : '';
    const text = typeof params.text === 'string' ? params.text : '';
    if (!html && !text) {
      return {
        success: false,
        error: 'paste called with neither html nor text — nothing to paste. '
          + 'Pass params: {html: "<h2>...</h2>"} for rich text, or {text: "..."} for plain.',
        method: 'paste-empty',
      };
    }
    const owning = await this._owningFrameFor(view, aiId, tabId);
    const inFrame = !!owning;
    const run = async (jsBody) => {
      const fn = `(function(){${jsBody}})()`;
      return inFrame ? owning.executeJavaScript(fn) : this.evaluate(fn, tabId);
    };
    try { this._focusWindow(view); } catch (e) {}

    // 定位 + 聚焦 + 派发**必须在同一次帧内执行里完成**。拆成两步（先 prep 聚焦、
    // 再回来派发）会丢目标：OOPIF 里 focus() 之后 document.activeElement 的
    // 读回可能仍是旧值，且 Draft.js 这类编辑器把 paste 监听挂在**最内层的
    // contenteditable 面子节点**上（.public-DraftEditor-content）——事件从容器
    // 派发不会向下传播到子节点，监听器收不到，defaultPrevented 恒为 false。
    // 实测：B站 read-editor 拆两步派发 → 编辑器完全无反应；合并 + 选定最深层
    // 可编辑元素后成功。
    // 页面内"读回编辑器正文"的共用片段。参数是**已经在前面的表达式里定义好的
    // 变量名**（不是选择器），因为不同时机能拿到的句柄不同：paste 那一刻有
    // `ed`，之后重采样只能重新按 ref 查。
    //
    // 取"多个候选里最长的那个"而不是"第一个非空的"：页面上同时存在搜索框、
    // 标题框、正文编辑器时，第一个非空的很可能是别的东西（知乎顶部搜索框就
    // 这么骗过一次粘性校验）。而正文的长度必然最大 —— 这条启发式在
    // 知乎/掘金/CSDN/OSChina/B站 五个站上都成立。
    const landedProbe = (v) =>
      `var cands=[],push=function(n,s){if(n&&cands.length<6)cands.push([n,s]);};` +
      `push(${v},'target');` +
      // 深层 activeElement（穿透 shadow root）：编辑面常常在编辑器组件自己的
      // shadow DOM 里，document.activeElement 只到宿主元素。
      `try{var a=document.activeElement,g=0;while(a&&a.shadowRoot&&a.shadowRoot.activeElement&&g++<8)a=a.shadowRoot.activeElement;push(a,'active');}catch(_e){}` +
      // 目标内部的第一个编辑面（Draft.js / ProseMirror 的正文都是容器里的子节点）
      `try{var q=${v}&&${v}.querySelector&&${v}.querySelector('[contenteditable=true],textarea,.cm-content,.ProseMirror,[data-lexical-editor=true]');push(q,'inner');}catch(_e){}` +
      // 上层编辑器容器：目标可能只是工具栏/占位层，正文在它的祖先里
      `try{var hh=${v}&&${v}.closest&&${v}.closest('.cm-editor,.cm-scroller,.CodeMirror,.ProseMirror,.DraftEditor-root,[contenteditable=true],form,article,main');push(hh,'host');}catch(_e){}` +
      `var best={n:0,src:'',p:''};` +
      `for(var i=0;i<cands.length;i++){var e=cands[i][0],s=cands[i][1],t='';` +
      `try{t=(e.value!=null)?String(e.value):String(e.innerText||e.textContent||'');}catch(_e){}` +
      `t=t.replace(/\\s+/g,' ');var L=t.replace(/ /g,'').length;` +
      `if(L>best.n)best={n:L,src:s,p:t.slice(0,200)};}`;

    const payload = JSON.stringify({ html, text });
    const res = await run(
      `var p=${payload};` +
      `var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return {ok:false,err:'no-ref'};` +
      // 选定真正的编辑面：el 自己可编辑就用 el；否则取内部第一个可编辑后代
      // （Draft.js/ProseMirror 的编辑面都是容器里的一个子 div）。
      `var ed=el;` +
      `var elEditable=(ed.contentEditable==='true')||(ed.tagName==='TEXTAREA')||(ed.tagName==='INPUT');` +
      `if(!elEditable&&ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
      `var editable=(ed.contentEditable==='true')||(ed.tagName==='TEXTAREA')||(ed.tagName==='INPUT');` +
      `if(!editable)return {ok:false,err:'not-editable'};` +
      `ed.focus();` +
      `var dt=new DataTransfer();` +
      `if(p.html)dt.setData('text/html',p.html);` +
      `dt.setData('text/plain',p.text||p.html.replace(/<[^>]+>/g,' ').replace(/&nbsp;/g,' ').replace(/\\s+/g,' ').trim());` +
      `var ev=new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true,composed:true});` +
      `var notPrevented=ed.dispatchEvent(ev);` +
      // 同步读一次：CodeMirror 6 / ProseMirror / Quill 都在 paste handler 里
      // 同步写文档，这一刻就能读到；异步提交的（Draft.js 走 setTimeout）
      // 读不到，交给后面的延迟采样。
      landedProbe('ed') +
      `return {ok:true,prevented:!notPrevented,tag:ed.tagName,landed0:best};`
    );
    if (!res || !res.ok) {
      return { success: false, error: (res && res.err) || 'paste failed', method: 'synthetic-clipboard-event' };
    }
    // 编辑器没接管粘贴（prevented=false）= 页面对合成粘贴不买账。如实报告，
    // 并给出可操作建议，而不是报 success 让调用方以为内容进去了。
    if (!res.prevented) {
      return {
        success: false,
        error: 'paste event was not consumed by the page (defaultPrevented=false) — this editor likely listens on a different surface (e.g. a child element or shadow root). Try pasting into a child node ref, or fall back to setContent for plain text.',
        method: 'synthetic-clipboard-event',
        consumed: false,
      };
    }
    // 落盘校验：读回编辑器内容。
    //
    // 为什么不能只读一次、也不能只读 activeElement（2026-10-19 掘金实机）：
    //   掘金（CodeMirror 6）粘贴成功、正文完整，回执却是 landed_chars: 0。
    //   根因是读回走了 deepActive —— 那一刻 activeElement 并不是编辑面（编辑器
    //   把焦点放在 .cm-scroller 上，真正的内容在 .cm-content），于是读到空。
    //   调用方看到 0 就再粘一次，正文变成两份。**假阴性比漏报贵得多**：它直接
    //   诱发重复写入，而重复写入是这件工具最不该制造的事故。
    //
    // 所以现在：① 以**刚粘贴的那个元素**为主，activeElement / 内部编辑面 /
    // 上层容器依次兜底；② 三次采样（同步 / +350ms / +900ms）取最大值，覆盖
    // 异步提交；③ 真读不到时给 landed_chars: null 而不是 0 —— 0 是"确定空"，
    // null 是"读不到"，这两种事实对调用方的决策完全相反。
    let landed = res.landed0 && res.landed0.n > 0 ? res.landed0 : null;
    let samples = 1;
    for (const wait of [350, 900]) {
      if (landed) break;
      await new Promise((r) => setTimeout(r, wait));
      const again = await run(
        `var t=${findRefExpr(JSON.stringify(aiId))}||document.activeElement;if(!t)return {n:0,src:'none',p:''};` +
        landedProbe('t') + `return best;`
      ).catch(() => null);
      samples++;
      if (again && again.n > 0) landed = again;
    }
    const landedLen = landed ? landed.n : 0;
    if (!landedLen) {
      return {
        success: false,
        // 措辞从 "nothing landed"（断言）改成 "could not be read back"（观测）。
        // 前者在掘金那种场景里是错的 —— 它会把一次成功的粘贴报成失败，而
        // agent 对 success:false 的标准反应就是重试一次。
        error: 'paste was consumed but the editor content could not be read back — this is NOT proof that nothing landed (CodeMirror-style editors keep the document outside the focused node). '
          + 'Verify with get_value on the same ref before doing anything else; re-pasting on a live editor duplicates the content.',
        method: 'synthetic-clipboard-event',
        consumed: true,
        landed_chars: null,
        landed_verified: false,
        landed_samples: samples,
      };
    }
    return {
      success: true,
      method: 'synthetic-clipboard-event',
      consumed: true,
      in_frame: inFrame,
      landed_chars: landedLen,
      landed_verified: true,
      // 读回来源：'target' 最可信；'host' 是容器兜底，可能把页面别处的文字
      // 算进来 —— 长度只用于"有没有落地"，不做逐字比对，所以偏大是安全方向。
      landed_source: landed.src,
      ...(html && !text ? { landed_preview: landed.p || '' } : {}),
    };
  }

  // 文件上传（封面/附件等，跨框架通用）：HTMLInputElement[type=file] 只能由
  // DevTools 的 DOM.setFileInputFiles 写入真实文件路径（网页脚本无法伪造
  // FileList，preload 同样受限），对任何站点/上传组件一视同仁。找到目标 input
  // 的 objectId 后直接注入文件路径，等价于用户在系统文件选择器里选中。
  async _uploadViaCdp(view, aiId, filePath, tabId) {
    if (!this._canCdp(view)) return null;
    if (!filePath) throw new Error('upload requires a file path');
    const dbg = view.webContents.debugger;
    // 用 Runtime.evaluate 拿 objectId，不依赖 DOM nodeId 映射。不额外 click：
    // DOM.setFileInputFiles 会直接在目标 input 上写入文件并触发 change（等价于
    // 用户在系统选择器选中）；若再对它 click 会重新唤起系统文件框并清空 files，
    // 导致刚写入的状态被覆盖。由调用方负责先让上传组件就绪。
    const idRes = await dbg.sendCommand('Runtime.evaluate', {
      expression: `(function(){var el=${findRefExpr(JSON.stringify(aiId))};return el&&el.__proto__&&el.matches?el.matches('input[type=file],input')?el:null:null;})()`,
      returnByValue: false,
    });
    const objId = idRes && idRes.result && idRes.result.objectId;
    if (!objId) return null;
    // Once this command is attempted, the browser may already have assigned
    // input.files and fired change even when its acknowledgement is lost. A
    // later readback failure is therefore UNKNOWN, never permission to try a
    // second upload path that would dispatch another change event.
    try {
      await dbg.sendCommand('DOM.setFileInputFiles', { files: [filePath], objectId: objId });
    } catch (e) {
      return {
        success: false,
        selection_outcome: 'unknown',
        upload_stage: 'selection_unknown',
        upload_completion: 'unverified',
        retry: 'verify_first',
        error: 'CDP file selection acknowledgement failed; the page may already have received change: ' + String((e && e.message) || e).slice(0, 160),
      };
    }
    // Readback proves selection only. Failure after the write cannot prove that
    // no change event or application-side upload was triggered.
    let ver;
    try {
      ver = await dbg.sendCommand('Runtime.evaluate', {
        expression: `(function(){var f=${findRefExpr(JSON.stringify(aiId))}.files;return f&&f.length>0?{name:f[0].name,size:f[0].size}:null;})()`,
        returnByValue: true,
      });
    } catch (e) {
      return {
        success: false,
        selection_outcome: 'unknown',
        upload_stage: 'selection_unknown',
        upload_completion: 'unverified',
        retry: 'verify_first',
        error: 'CDP file selection was issued but input.files readback failed: ' + String((e && e.message) || e).slice(0, 160),
      };
    }
    const v = ver && ver.result && ver.result.value;
    if (!v) {
      return {
        success: false,
        selection_outcome: 'unknown',
        upload_stage: 'selection_unknown',
        upload_completion: 'unverified',
        retry: 'verify_first',
        error: 'CDP file selection was issued but input.files readback was empty; do not select the file again before verifying the page',
      };
    }
    return { success: true, uploaded: v.name, size: v.size };
  }

  // 跨帧文件上传（含 OOPIF）。CDP 的 DOM.setFileInputFiles 需要顶层文档里的
  // nodeId/objectId，够不着 iframe 内部的 input —— B站封面上传、多数编辑器的
  // "插入图片"都在 iframe 里，实测只得出一条 "no file input found"。
  // 走到帧内：文件读成字节 → 在目标帧构造 File → DataTransfer 赋给 input.files
  // → 派发 change，与"用户在系统选择器里选中文件"等价。
  //
  // 三种状态的控件都要能对付（实测各站点轮流出现）：
  //   1. 目标本身就是 input[type=file] —— 直接写；
  //   2. 目标是容器，input 预挂在里面 —— 取容器里的第一个 file input；
  //   3. 容器里**一个 input 都没有**（组件在"已上传"状态下把上传区整个卸载了，
  //      CSDN 的封面就是：有封面时 .container-coverimage-box 里连
  //      .el-upload__input 都不存在）—— 临时接管 HTMLInputElement.prototype.click
  //      再把容器点开，捕获"点击时才创建"的那个 input。
  // 第 3 种是 target 写成 `.box .el-upload__input` 这类"指向 input 本身的选择器"
  // 时最容易踩的：整条选择器查不到元素，但它的祖先还在。所以 target 先展开成
  // 由长到短的回退候选（selectorAncestors），用第一个命中的祖先当锚点。
  async _uploadViaFrameJs(view, aiId, filePath, tabId) {
    if (!aiId) return null;
    if (!filePath) throw new Error('upload requires a file path');
    // 上传控件经常没有语义节点（B站的「本地上传」就是个纯 div 菜单项，AX 树里
    // 根本没有它），此时调用方给不出 ref，只能给 CSS 选择器。所以 target 先按
    // data-ai-id 找，找不到再当作选择器：先找帧、再找顶层文档。
    const target = String(aiId);
    // 由长到短的候选：`.a .b` → ['.a .b', '.a']。data-ai-id 形状的 target
    // 走 selectorAncestors 会原样返回单元素，行为不变。
    const cands = refGuard.selectorAncestors(target);
    let owning = await this._owningFrameFor(view, aiId, tabId);
    let inTop = false;
    if (!owning) {
      const probe = `(function(){var C=${JSON.stringify(cands)};for(var i=0;i<C.length;i++){try{if(document.querySelector(C[i]))return true;}catch(e){}}return false;})()`;
      for (const frame of (view.webContents.mainFrame.framesInSubtree || [])) {
        if (frame === view.webContents.mainFrame) continue;
        try { if (await frame.executeJavaScript(probe)) { owning = frame; break; } }
        catch (e) { /* skip */ }
      }
      if (!owning) {
        try { inTop = !!(await this.evaluate(probe, tabId)); } catch (e) { inTop = false; }
      }
    }
    if (!owning && !inTop) {
      // 连锚点都找不到：明确说"选择器没命中任何元素"，而不是笼统的
      // "no file input found"（后者会让人以为选择器命中了但里面没 input）。
      return {
        success: false,
        method: 'frame-file-inject',
        error: 'upload target not found: no element matches '
          + JSON.stringify(cands[0] || target) + (cands.length > 1 ? ' (nor its ancestors ' + JSON.stringify(cands.slice(1)) + ')' : '')
          + ' — pass the control that OPENS the file picker, or a CSS selector for it',
        candidates: cands,
      };
    }
    let buf;
    try { buf = fs.readFileSync(filePath); } catch (e) {
      return { success: false, method: 'frame-file-inject', error: 'cannot read file: ' + String((e && e.message) || e).slice(0, 160) };
    }
    const name = path.basename(filePath);
    const ext = name.toLowerCase().slice(name.lastIndexOf('.'));
    const mime = ext === '.png' ? 'image/png'
      : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg'
        : ext === '.webp' ? 'image/webp'
          : ext === '.gif' ? 'image/gif' : 'application/octet-stream';
    // 内联 base64 直接走 frame.executeJavaScript —— 不受 WS 侧 evaluate 的
    // 5000 字符守卫约束（那个守卫只拦 ui.evaluate 的 js 参数）。
    const b64 = buf.toString('base64');
    const refSel = JSON.stringify('[data-ai-id="' + target + '"]');
    const js = `(function(){
var C=${JSON.stringify(cands)};
var REF=${refSel};
var b64=${JSON.stringify(b64)};
var name=${JSON.stringify(name)};
var mime=${JSON.stringify(mime)};
function isFileInput(e){return !!e&&e.tagName==='INPUT'&&e.type==='file';}
function q(sel,root){try{return (root||document).querySelector(sel);}catch(e){return null;}}
// 1) 先按 data-ai-id 找（ref 才是权威），再按选择器候选由长到短找。
// 按 ref 找必须穿透 shadow：上传控件装在 Web Component 里时，顶层 querySelector
// 拿不到，报出来是 "no-el" —— 看起来像没有上传入口，实际是查询路径够不着。
var host=null,hostSel=null;
var byRef=${findRefExpr('REF')};
if(byRef){host=byRef;hostSel=REF;}
for(var i=0;i<C.length&&!host;i++){var el=q(C[i]);if(el){host=el;hostSel=C[i];break;}}
if(!host) return {ok:false,err:'no-el'};
// <label for=...> 的点击会由浏览器直接激活目标 input、绕过 JS 层拦截 → 系统文件框
// 会真的弹出来。所以遇到 label 先顺着 control 拿 input，拿不到就不点它。
// 找后代同样要穿透 shadow（findDescExpr 会下钻 el.shadowRoot）：宿主可能是
// <bili-*> 之类，真正的 input[type=file] 在它自己的影子树里。
function labelInput(el){try{var c=el.control;if(isFileInput(c))return c;var n=el.querySelector&&${findDescExpr('el', JSON.stringify('input[type=file]'))};if(n)return n;}catch(e){}return null;}
function find(root){
  if(!root)return null;
  if(isFileInput(root))return root;
  if(root.tagName==='LABEL'){var li=labelInput(root);if(li)return li;}
  var r=null;try{r=${findDescExpr('root', JSON.stringify('input[type=file]'))};}catch(e){r=null;}
  return r;
}
var inp=find(host),via='direct';
// 2) 点击捕获：接管原型 click（元素的 .click() 会走到这里），挡住系统框，
//    同时暂时让 showOpenFilePicker 挂起，避免 File System Access API 那条路漏网。
function captureOnce(t){
  if(!t)return null;
  var cap=null,proto=HTMLInputElement.prototype,orig=proto.click,origPicker=window.showOpenFilePicker;
  try{window.showOpenFilePicker=function(){return new Promise(function(){});};}catch(e){}
  proto.click=function(){if(this.type==='file'){cap=this;return;}try{return orig.apply(this,arguments);}catch(e){}};
  try{t.click();}catch(e){}
  try{proto.click=orig;}catch(e){}
  try{window.showOpenFilePicker=origPicker;}catch(e){}
  return cap;
}
var clicked=[];
if(!inp){
  inp=captureOnce(host);
  if(inp)via='click';
  else{
    clicked.push((host.className||host.tagName||'').toString().slice(0,40));
    // 3) 锚点自己点不出东西就往下探一层：只挑"长得像触发器"的、且真正可见的
    //    后代，最多 8 次就收手（每次点击都可能改变页面状态，不能无限试）。
    //    负向词表必须有：封面区里常驻一个「删除封面」按钮，类名带 cover，
    //    正向匹配会命中它 —— 一旦可见就会被点掉用户的封面。
    var RX=/upload|file|add|plus|replace|change|select|image|cover/i;
    var BAD=/remove|delete|del-|trash|clear|cancel|close|drop/i;
    var nodes=[],all=[];
    try{all=host.querySelectorAll('button,label,[role=button],a,div,span,i');}catch(e){all=[];}
    for(var k=0;k<all.length&&nodes.length<8;k++){
      var e2=all[k],cls=String(e2.className||''),tag=e2.tagName,role=e2.getAttribute&&e2.getAttribute('role');
      if(BAD.test(cls))continue;
      if(!(RX.test(cls)||tag==='BUTTON'||tag==='LABEL'||tag==='A'||role==='button'))continue;
      var rc=e2.getBoundingClientRect();
      if(rc.width<2||rc.height<2)continue;   // 不可见的不点（0×0 的多是布局占位）
      nodes.push(e2);
    }
    for(var j=0;j<nodes.length&&!inp;j++){
      var nd=nodes[j];
      if(nd.tagName==='LABEL'&&!labelInput(nd))continue;
      inp=captureOnce(nd);
      clicked.push((nd.className||nd.tagName||'').toString().slice(0,40));
      if(inp)via='click-descendant';
    }
  }
}
if(!inp)inp=find(host);
if(!inp)return {ok:false,err:'no-file-input',host_sel:hostSel,clicked:clicked};
if(!inp.isConnected){
  // 捕获到的 input 往往是"创建了但还没插进文档"（组件打算点完就丢），
  // 挂在锚点下、藏起来：change 才能沿组件自己的 DOM 树冒泡到它的委托处理器。
  try{inp.style.display='none';host.appendChild(inp);}catch(e){}
}
var bin=atob(b64),n=bin.length,arr=new Uint8Array(n);
for(var m=0;m<n;m++)arr[m]=bin.charCodeAt(m);
var file=new File([arr],name,{type:mime});
var dt=new DataTransfer();dt.items.add(file);
inp.files=dt.files;
inp.dispatchEvent(new Event('change',{bubbles:true}));
return {ok:true,name:file.name,size:file.size,via:via,host_sel:hostSel,clicked:clicked};
})()`;
    let res;
    try {
      // The injected page script may click the upload trigger, assign FileList
      // and dispatch change. A lost execution acknowledgement cannot be retried
      // via another path because the site may already have started uploading.
      res = owning ? await owning.executeJavaScript(js) : await this.evaluate(js, tabId);
    } catch (e) {
      return {
        success: false,
        method: 'frame-file-inject',
        selection_outcome: 'unknown',
        upload_stage: 'selection_unknown',
        upload_completion: 'unverified',
        retry: 'verify_first',
        error: 'frame file selection acknowledgement failed; the page may already have received change: ' + String((e && e.message) || e).slice(0, 160),
      };
    }
    if (!res) {
      return {
        success: false,
        method: 'frame-file-inject',
        selection_outcome: 'unknown',
        upload_stage: 'selection_unknown',
        upload_completion: 'unverified',
        retry: 'verify_first',
        error: 'frame file selection script returned no receipt; the page may already have received change',
      };
    }
    if (!res.ok) {
      const err = res.err || 'upload-failed';
      if (err === 'no-file-input') {
        return {
          success: false,
          method: 'frame-file-inject',
          error: 'found ' + JSON.stringify((res && res.host_sel) || target)
            + ' but no <input type=file> appeared after clicking it'
            + ' (clicked: ' + JSON.stringify((res && res.clicked) || []) + ')'
            + ' — pass the element that OPENS the file picker (e.g. the "upload local file" menu item) as target',
          candidates: cands,
        };
      }
      return { success: false, method: 'frame-file-inject', error: err, candidates: cands };
    }
    // in_frame 如实反映实际执行位置：顶层文档上传（CSDN 那种）不应报 true。
    return {
      success: true,
      method: 'frame-file-inject',
      uploaded: res.name,
      size: res.size,
      in_frame: !!owning,
      // 上传组件可能有三种入口状态，回执如实说明用了哪条路：
      //   direct = input 本来就在；click = 点了锚点才创建；
      //   click-descendant = 锚点里再往下探了一层才点出 input。
      resolved_by: res.via || 'direct',
      host_sel: res.host_sel === refSel ? '[data-ai-id]' : (res.host_sel || null),
    };
  }

  // 通用文本输入（type/setContent 共用）：先让窗口/视图拿到焦点，再在页面里
  // DOM 原生聚焦（一次 evaluate 同步完成）→ CDP 受信 Cmd+A 全选 + Delete 清空
  // → 逐字符受信键入 + Enter。清空必须走编辑器自身的受信按键链路：Draft 等
  // 编辑器是受控组件，DOM 直接改（execCommand/clearContent）不会同步内部
  // EditorState，后续输入会被忽略（知乎正文 execCommand 清空后输入丢失证实）。
  // Cmd+A 触发编辑器自身 selectAll，Delete 触发 removeRange——但 Draft 的选区
  // 更新是异步的（React 渲染提交），Delete 必须在全选提交后发出，否则落在旧
  // 选区上。逐字符走 Input.dispatchKeyEvent（rawKeyDown/char/keyUp，仅 char
  // 携带 text），等价真实键盘输入，编辑器会应用当前行内样式（加粗/斜体）；
  // Input.insertText 是 IME 插入路径，会丢失行内样式。
  // 不识别编辑器框架；失败返回错误，由 agent 重读重试。
  async _inputViaCdp(view, aiId, text, tabId, opts = {}) {
    if (!this._canCdp(view)) return null;
    const owning = await this._owningFrameFor(view, aiId, tabId);
    const inFrame = !!owning;
    // Run a JS snippet either in the owning frame (OOPIF) or the top frame.
    const run = async (jsBody) => {
      const fn = `(function(){${jsBody}})()`;
      return inFrame ? owning.executeJavaScript(fn) : this.evaluate(fn, tabId);
    };
    // 先激活窗口/视图，再在页面内聚焦（顺序保证渲染进程处于激活态）。
    // 被遮挡时窗口 visibilityState=hidden，键盘事件同样会被渲染器丢弃。
    try {
    // 抢焦点会打断人正在做的事（agent 干活时人几乎不能用电脑）。
    // 策略见 _focusWindow：默认只保证窗口可见，不把它拽到最前、不抢焦点。
    this._focusWindow(view);
    } catch(e) {}
    // 定位可编辑区并原生聚焦（不做 DOM 全选——交给 Cmd+A 受信按键）
    const prep = await run(
      `var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return {ok:false,err:'no-ref'};` +
      `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
      `var editable=(ed.contentEditable==='true')||(ed.tagName==='TEXTAREA')||(ed.tagName==='INPUT');` +
      `if(!editable)return {ok:false,err:'not-editable'};` +
      `ed.focus();` +
      // focus() 到底有没有生效，必须当场读，不能假设。
      // 实测（Notion，2026-10-30）：空段落的 contenteditable 拿到 focus() 之后
      // document.activeElement 仍是 BODY —— 它要一次真实点击才进入编辑态。
      // 于是后续的受信按键全打到页面上，而校验读到"没写进去"，报 Input not verified。
      // 那不是"打字失败"，是"没坐上光标"。
      `var a=document.activeElement;` +
      `var took=(a===ed)||(ed.contains&&ed.contains(a))||(a&&a.contains&&a.contains(ed));` +
      `var isCE=(ed.contentEditable==='true');` +
      `return {ok:true,focus_took:!!took,kind:isCE?'ce':'input'};`
    );
    if (!prep || !prep.ok) return null;
    // contenteditable **一律**先来一次真实指针点击，不能只 focus()。
    //
    // 实测（Notion，2026-10-30）：空段落的 contenteditable 调 focus() 之后
    // document.activeElement 确实等于它（所以"焦点有没有坐上"这个判据看不出问题），
    // 但编辑器**没进入编辑态** —— 随后的受信按键全部落空，校验读到空，报
    // Input not verified。真人点一下之后 activeElement 会交给编辑器自己的容器，
    // 按键才生效。也就是说：对这一类块编辑器，"焦点"不等于"可输入"。
    //
    // ⚠️ 点完**不要**再对叶子 focus()。踩过：点开之后补一个 ed.focus() 把焦点从
    // 编辑器容器抢回叶子，编辑态当场被打断，症状与没点一模一样（实测两次）。
    // 点完保持原样，让编辑器自己放光标；type 的 at 定位在后面的选区块里做。
    //
    // input/textarea 不加这一步：原生控件 focus 就够，多点一下反而会把光标
    // 挪到中段（type 的 at:'end' 语义会变）。
    if (prep.kind === 'ce' || prep.focus_took === false) {
      let focusOutcome;
      try {
        // `tabId` is the actual parameter; using a free `tid` here used to throw
        // ReferenceError, which the old empty catch silently swallowed. That
        // skipped the trusted click and still let keyboard events continue.
        focusOutcome = await this._cdpPointerTarget(view, 'click', aiId, tabId);
      } catch (e) {
        return {
          success: false,
          error: 'input_focus_click_unknown: ' + String((e && e.message) || e).slice(0, 160),
          method: 'cdp-input-focus-click',
          click_outcome: 'partial_or_unknown',
          retry: 'verify_first',
        };
      }
      if (!focusOutcome || focusOutcome.status !== 'dispatched') {
        const status = focusOutcome && focusOutcome.status;
        const allowed = new Set(['blocked', 'target_missing', 'unavailable_before_dispatch', 'partial_or_unknown']);
        const clickOutcome = allowed.has(status) ? status : 'unavailable_before_dispatch';
        const reason = focusOutcome && focusOutcome.reason ? ': ' + String(focusOutcome.reason).slice(0, 160) : '';
        return {
          success: false,
          error: 'input_focus_click_failed (' + clickOutcome + ')' + reason,
          method: 'cdp-input-focus-click',
          click_outcome: clickOutcome,
          ...(clickOutcome === 'partial_or_unknown' ? { retry: 'verify_first' } : {}),
          ...(focusOutcome && focusOutcome.hit_test ? { hit_test: focusOutcome.hit_test } : {}),
        };
      }
      await new Promise((r) => setTimeout(r, 150)); // 等编辑器切进编辑态
    }
    // 清空收尾：拆掉残留的空块外壳。selectAll + 受信 Delete 只删文本不删外层块
    // 标签，浏览器会保留至少一个空块承载光标 —— 清一个 H2 段落得到的是
    // `<h2><br></h2>` 而不是空。残留外壳会让随后的排版一层层嵌进旧外壳（实测出现
    // h2>blockquote>pre>ul>li 的套娃），editor_blocks 的 role 也随之失真。
    // 只在"确实已经没有文本内容"时拆，有内容的块一个都不动。
    const stripEmptyShells = () => run(
      // 与上面 prep 同一口径（穿透 shadow 的 findRefExpr）。两处必须一致：
      // prep 认得的元素、这里也要认得，否则"清空校验"读到空、把已经清干净的
      // 编辑器判成没清掉，接着又拆一遍。
      `var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return false;` +
      `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
      `if(ed.tagName==='INPUT'||ed.tagName==='TEXTAREA')return false;` +
      `if(ed.contentEditable!=='true')return false;` +
      `if((ed.innerText||'').trim()!=='')return false;` +
      `var BLOCK=/^(H1|H2|H3|H4|H5|H6|P|BLOCKQUOTE|PRE|UL|OL|LI|DIV|SECTION|ARTICLE)$/;` +
      `for(var g=0;g<12;g++){` +
      `if(ed.children.length!==1)break;` +
      `var k=ed.children[0];` +
      `if(!BLOCK.test(k.tagName))break;` +
      `if((k.innerText||'').trim()!=='')break;` +
      `while(k.firstChild)ed.insertBefore(k.firstChild,k);` +
      `ed.removeChild(k);}` +
      `return true;`
    );
    // clear 时先拆一遍：编辑器可能已经是"空但带外壳"的状态，不拆的话下面的
    // 幂等短路会把它当成"已经是空的"直接返回，外壳就永远留在那儿。
    if (!text) await stripEmptyShells();
    // 校验用的归一化，依次做三件事：
    //   1. \r\n 统一成 \n（Windows 换行与受信 Enter 产出的 \r 不该算差异）；
    //   2. 压掉"排版空白"（空格/tab），但换行本身必须参与比对 —— 把 \s 全剥掉
    //      会让 "a\nb\nc" 与 "abc" 等价，段落结构丢了还判成功，那是谎报；
    //   3. 连续换行压成一个。
    // 第 3 条来自实测：contenteditable 编辑器（Quill/ProseMirror/Slate…）普遍把
    // 一个语义换行渲染成一串 \n —— 往 B站 read-editor 输入 "AA\nBB"，读回是
    // "AA\n\nBB"。逐字比对必然失配，于是**内容明明写进去了却回 success:false /
    // cdp-input-failed**，调用方据此重试或放弃，而页面其实已经是想要的样子。
    // 压缩换行仍然保留"有没有分段"这一层信息，只是不再纠结分了几层。
    const norm = normalizeInputText;
    const skeletal = skeletalInputText;
    // 幂等短路：若可编辑区当前内容已恰好等于目标文本，直接返回而不做清空+重打。
    // 每次全量重写都会把草稿标脏，重新触发编辑器自身的"草稿备份"/版本气泡——对
    // 相同文本的重复调用（重试/校正）不应让它反复闪烁。
    const curText = await run(
      `var e=${deepActiveExpr()};return (e&&(e.innerText||e.value||''))||'';`
    );
    if (norm(curText) === norm(text)) {
      // "目标就是当前内容" 与 "目标本来就是空的" 必须区分开。
      // 后者几乎总是调用方的错误：ui.act 的 WS 契约把动作参数放在 params.params
      // 里（params.params.text），照着 MCP 的扁平形状写成 params.text 就会静默
      // 变成空文本 —— 而空字段恰好命中下面的短路，于是**什么都没打却报
      // success / method=cdp-input-unchanged**。这正是本项目最忌讳的谎报。
      // 实测就是这样被发现的：调用回执"成功"，输入框却仍是空的。
      if (!text) {
        return {
          success: false,
          error: 'type called with empty text — nothing was typed. '
            + 'Over WS the action params go in params.params (e.g. {action:"type", target:"<id>", params:{text:"..."}}), '
            + 'not at the top level. Use action:"clear" to empty a field.',
          method: 'cdp-input-empty-text',
          chars: 0,
        };
      }
      return { success: true, method: 'cdp-input-unchanged', changes: 0, chars: 0 };
    }
    const dbg = view.webContents.debugger;
    const send = (method, params) => dbg.sendCommand(method, params);
    // 全选 + 整段删除。刻意不发送受信 Cmd+A：在本应用里注入受信 Cmd+A 会触发
    // macOS 的应用 About 面板（原生 NSAlert，"版本"弹窗），每次输入都弹。故全选
    // 一律走页内程序化选择。顶层文本流(contenteditable/input/textarea)用 Range/
    // setSelectionRange(_selectAllFallback) + 受信 Delete;OOPIF 子帧编辑器不做受信
    // 删除(受信 Delete 前是 DOM-Range 选区,部分富文本编辑器不把这些选区同步进自身
    // EditorState,Delete 落空→clear 无效),改为在所属帧内 execCommand selectAll+delete,
    // 走编辑器原生选区/删除链路,B站 read-editor 验证可被清到空。顶层路径行为不变。
    // 追加模式（type）：不清空，只把光标放到指定位置 —— 这样"插入话题标签后
    // 继续写正文"才成立。at: 'end' | 'start' | 'cursor'（cursor 表示不干预）。
    const replace = opts.replace !== false;
    if (!replace) {
      const at = opts.at === 'start' || opts.at === 'cursor' ? opts.at : 'end';
      if (at !== 'cursor') {
        await run(
          `var el=${findRefExpr(JSON.stringify(String(aiId)))};if(!el)return false;` +
          `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
          `if(ed.tagName==='INPUT'||ed.tagName==='TEXTAREA'){var L=(ed.value||'').length;` +
          `var p=(${JSON.stringify(at)}==='start')?0:L;try{ed.setSelectionRange(p,p);}catch(e){}return true;}` +
          `if(ed.contentEditable!=='true')return false;` +
          `try{var r=document.createRange();r.selectNodeContents(ed);` +
          `r.collapse(${JSON.stringify(at)}==='start');` +
          `var s=window.getSelection();s.removeAllRanges();s.addRange(r);return true;}catch(e){return false;}`
        );
        await new Promise((r) => setTimeout(r, 80)); // 等光标位置同步进编辑器状态
      }
    } else {
      const cleared = inFrame
        ? await this._clearInFrame(owning, aiId)
        : await (async () => {
            await this._selectAllFallback(view, aiId, tabId, null);
            await new Promise((r) => setTimeout(r, 120)); // 等选区同步进框架状态
            await this._cdpKey(send, { key: 'Delete', code: 'Delete', vk: 46, mod: 0 });
            await new Promise((r) => setTimeout(r, 80)); // 等删除后的空状态提交
            return true;
          })();
      if (!cleared && text) {
        // 清空失败但目标非空：先不空转，仍尝试继续键入（若编辑器未清空，键入会拼接而非替换）。
        await this._cdpKey(send, { key: 'Delete', code: 'Delete', vk: 46, mod: 0 });
      }
      if (!text) {
        // selectAll + 受信 Delete 对**多块内容**可能清不干净。此前每段都被
        // type 整篇替换掉所以没暴露；type 改为追加语义后编辑器会累积多段，
        // 实测残留 "第一段<div>第二段</div><h2>第三段</h2>"。因此清完校验一次，
        // 仍有文本就换编辑器原生 selectAll+delete 再清一遍。
        const left = await run(
          `var el=${findRefExpr(JSON.stringify(String(aiId)))};if(!el)return 0;` +
          `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
          `return String((ed.innerText!=null?ed.innerText:ed.value)||'').trim().length;`
        );
        if (left > 0) {
          await run(
            `var el=${findRefExpr(JSON.stringify(String(aiId)))};if(!el)return false;` +
            `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
            `try{ed.focus();document.execCommand('selectAll');document.execCommand('delete');}catch(e){}return true;`
          );
          await new Promise((r) => setTimeout(r, 150)); // 等编辑器状态提交
        }
        await stripEmptyShells();
      }
    }
    const paras = String(text == null ? '' : text).split('\n');
    // 段落内容快照：用来判断"这一下 Enter 到底有没有生效"。
    const snap = () => run(
      `var e=${deepActiveExpr()};var t=String((e&&(e.innerText||e.value))||'');` +
      `var b=(e&&e.querySelectorAll)?e.querySelectorAll('p,div,br').length:0;` +
      `return {len:t.length,nl:(t.match(/\\n/g)||[]).length,blocks:b};`
    );
    for (let i = 0; i < paras.length; i++) {
      if (paras[i]) await this._typeChars(send, paras[i]);
      if (i < paras.length - 1) {
        // 段间换行。富文本编辑器（ProseMirror/Draft…）自己接 keydown 处理
        // Enter 并已分好段；原生 textarea / 原生 contenteditable 没人接管，
        // 而 rawKeyDown 不带 text 时默认编辑动作不触发 —— 换行会静默丢失。
        // 故：先发受信 Enter，若内容毫无变化（说明没人处理它），再补一个带
        // text 的 char 事件把换行真正插进去。给已分段的编辑器补发会多插空行，
        // 所以这一步必须"看效果再决定"，不能无脑补。
        const before = await snap();
        await this._cdpKey(send, { key: 'Enter', code: 'Enter', vk: 13, mod: 0 });
        const after = await snap();
        const moved =
          Number(after && after.len) > Number(before && before.len) ||
          Number(after && after.nl) > Number(before && before.nl) ||
          Number(after && after.blocks) > Number(before && before.blocks);
        if (!moved) await this._cdpKey(send, { key: '\r', code: 'Enter', vk: 13, mod: 0, text: '\r' });
      }
    }
    // 通用校验：非空文本要求内容包含目标文本；空文本要求已清空（只允许空块残留）。
    // 任一框架均可，无占位符/块数特判。
    const after = await run(
      `var e=${deepActiveExpr()};return {text:(e.innerText||e.value||'')};`
    );
    const want = norm(text);
    const got = norm(after && after.text);
    // 收尾：主动失焦。这是"人一定会做、脚本不会做"的那个动作。
    //
    // 实测（阿里巴巴商品发布页，SellOInput 表单层，2026-11-29）：标题这类字段
    // 在输入过程中只更新**内层草稿**，要等 blur 才提交给表单数据源。不 blur 就
    // 点保存 → 提交上去的是旧标题，而且页面随后把输入框回滚成旧值 —— 用户看到
    // 的就是"agent 明明改了，保存的还是改之前的内容"。
    // 证据：type 打进 128 字符后，内层 Input/Config 三层都是 128，外层 SellOInput
    // 还停在 125；手动 blur 一下，整条链立刻全部变成 128。
    //
    // 只处理 input/textarea：contenteditable 编辑器的提交机制不同（多为实时
    // onChange），blur 可能打断正在进行的组稿，不动它。
    const blurAfterInput = async () => {
      try {
        const r = await run(
          `var el=${findRefExpr(JSON.stringify(String(aiId)))};if(!el)return false;` +
          `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('input,textarea'))};if(inner)ed=inner;}` +
          `if(ed.tagName!=='INPUT'&&ed.tagName!=='TEXTAREA')return false;` +
          `if(document.activeElement!==ed)return false;` +
          `ed.blur();return true;`
        );
        return r === true;
      } catch (e) {
        return false; // 收尾只是加分项，失败不改写已经核实过的结果
      }
    };
    // clear（空目标）：允许残留空块外壳 —— 编辑器永远乐于留下一个空 <p>。
    const ok = want ? got.includes(want) : skeletal(got) === '';
    if (ok) {
      const blurred = await blurAfterInput();
      return { success: true, method: 'cdp-input', chars: (after && after.text) ? after.text.length : 0, committed_by_blur: blurred };
    }
    // 焦点复核：**焦点不等于我们写的那个编辑器**。
    //
    // 实测（Notion，2026-10-30）：清空一个空段落之后，Notion 把焦点交还给页面
    // （activeElement 变回 BODY），于是 deepActive 读到的是整页文本；而目标块其实
    // 已经空了 —— 明明成功却报 Input not verified。这是**假阴性**，比失败更危险：
    // agent 会重试，对 type 就是写入两份重复内容。
    //
    // 所以失败时再按"我们解析出来的那个可编辑元素"读一次。命中就如实给成功并标明
    // 依据来源。它不会掩盖真错位：文字若落到别的输入框，目标元素里就不会有它。
    try {
      const tgt = await run(
        `var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return {ok:false};` +
        `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
        `return {ok:true,text:(ed.innerText||ed.value||'')};`
      );
      const tText = norm(tgt && tgt.text);
      const okTgt = tgt && tgt.ok && (want ? tText.includes(want) : skeletal(tText) === '');
      if (okTgt) {
        const blurred = await blurAfterInput();
        return {
          success: true,
          method: 'cdp-input',
          verified_by: 'target-element',
          chars: (tgt && tgt.text) ? tgt.text.length : 0,
          committed_by_blur: blurred,
          note: 'verified against the target element because focus moved away after the input (common in block editors after clear).',
        };
      }
    } catch (e) { /* 复核只是加分项，出错不影响下面的如实报错 */ }
    // 诊断：忽略全部空白后再比一次。相等说明东西其实打进去了、只是被编辑器
    // 重新排了版；不等说明大概率压根没落上去。两者的处置方式完全相反。
    const landed = want ? skeletal(after && after.text) === skeletal(text) : false;
    return {
      success: false,
      error: 'Input not verified — please re-read the tree and retry',
      method: 'cdp-input-failed',
      expected_chars: want.length,
      actual_chars: got.length,
      content_landed_ignoring_whitespace: landed,
      hint: landed
        ? 'the text matches once all whitespace is ignored — the editor most likely re-formatted line breaks/padding. Treat as applied and re-read the tree to confirm.'
        : 'the text does not match even after stripping whitespace — the input probably did not land. Check focus/target before retrying.',
    };
  }

  // OOPIF 内整段清空：在所属子帧上下文里聚焦 contenteditable，用 execCommand
  // selectAll + delete 走编辑器原生选区/删除链路（受信 Delete 前置 DOM-Range 选区对
  // 部分富文本编辑器无效）。返回是否已清到空。
  async _clearInFrame(frame, aiId) {
    try {
      const r = await frame.executeJavaScript(`(function(){
        var ref=${findRefExpr(JSON.stringify(aiId))};if(!ref)return {ok:false,reason:'no-ref'};
        var e=ref;if(ref.querySelector){var inner=${findDescExpr('ref', JSON.stringify('[contenteditable="true"],textarea,input[type="text"],input[type="search"],input[type="title"],input:not([type])'))};if(inner)e=inner;}
        var isInput=(e.tagName==='INPUT'||e.tagName==='TEXTAREA');
        var isCE=e.contentEditable==='true';
        if(!(isInput||isCE))return {ok:false,reason:'not-editable'};
        e.focus();
        var ae=document.activeElement&&(document.activeElement===e?'same':'other:'+(document.activeElement.tagName||''));
        var sa=false;
        if(isCE){ sa=document.execCommand('selectAll'); }
        else if(isInput){ var len=(e.value||'').length; if(len){ try{e.setSelectionRange(0,len);}catch(_){ if(e.select)e.select(); } } }
        var del=document.execCommand('delete');
        var txt=isInput?(e.value||''):(e.innerText||e.textContent||'');
        return {ok:txt.trim()==='',sa:!!sa,del:!!del,left:(txt||'').trim().length,ae:ae};
      })()`);
      if (!(r && r.ok)) console.error('[clearInFrame] FAIL', JSON.stringify(r));
      return !!(r && r.ok);
    } catch (e) { console.error('[clearInFrame] THROW', e.message); return false; }
  }

  // 全选回退：Cmd+A 后选区仍为空时，用浏览器原生选区 API 选中可编辑区全部文本。
  // 返回 true 表示已有非空选区（Cmd+A 已生效或回退成功）；框架通过
  // selectionchange 同步内部状态，随后的受信 Delete 即可整段删除。
  async _selectAllFallback(view, aiId, tabId, frame) {
    const r = frame
      ? await frame.executeJavaScript(
          `(function(){var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return false;` +
          `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
          `var s=window.getSelection();` +
          `if(s&&!s.isCollapsed&&s.toString().length>0)return true;` +
          `if(ed.tagName==='TEXTAREA'||ed.tagName==='INPUT'){var v=ed.value||'';if(v){ed.focus();ed.setSelectionRange(0,v.length);}return v.length>0;}` +
          `var walker=document.createTreeWalker(ed,NodeFilter.SHOW_TEXT);` +
          `var first=null,last=null,t;` +
          `while(t=walker.nextNode()){if(t.nodeValue&&t.nodeValue.length){if(!first)first=t;last=t;}}` +
          `if(!first)return false;` +
          `var rng=document.createRange();rng.setStart(first,0);rng.setEnd(last,last.nodeValue.length);` +
          `s.removeAllRanges();s.addRange(rng);` +
          `return rng.toString().length>0;})()`)
      : await this.evaluate(
          `(function(){var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return false;` +
          `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
          `var s=window.getSelection();` +
          `if(s&&!s.isCollapsed&&s.toString().length>0)return true;` +
          `if(ed.tagName==='TEXTAREA'||ed.tagName==='INPUT'){var v=ed.value||'';if(v){ed.focus();ed.setSelectionRange(0,v.length);}return v.length>0;}` +
          `var walker=document.createTreeWalker(ed,NodeFilter.SHOW_TEXT);` +
          `var first=null,last=null,t;` +
          `while(t=walker.nextNode()){if(t.nodeValue&&t.nodeValue.length){if(!first)first=t;last=t;}}` +
          `if(!first)return false;` +
          `var rng=document.createRange();rng.setStart(first,0);rng.setEnd(last,last.nodeValue.length);` +
          `s.removeAllRanges();s.addRange(rng);` +
          `return rng.toString().length>0;})()`,
          tabId);
    return !!r;
  }

  // 逐字符受信键入：rawKeyDown→char→keyUp，等价真实键盘输入。
  // 注意：text 字段对 keyDown 和 char 事件都会插入文本，若 keyDown 也带 text 会
  // 造成每个字符插入两遍（知乎标题曾出现"测测试试标标题题"）；rawKeyDown 会忽略
  // text，按下事件不携带文本，仅 char 事件携带，与 Puppeteer keyboard.type 一致。
  // 编辑器（Draft/ProseMirror/Quill…）会按当前光标处的行内样式应用格式。
  async _typeChars(send, text) {
    for (const ch of Array.from(text)) {
      // 每个字符都要带**真实键盘的 code / virtualKeyCode**。
      //
      // 曾经这里硬编码 `code:'', windowsVirtualKeyCode:0` —— 事件本身能落进
      // input（DOM 值确实变了），所以长期没被发现。但页面里凡是"判断这次输入
      // 是不是真人敲的"逻辑都会因此走另一条分支：
      //   实测（阿里巴巴商品发布页，SellOInput 表单层，2026-11-29）：
      //   标题框 DOM 改成 StairsB、内层 Input 组件的 value 也跟着变了，但
      //   SellOInput（外层表单）的 value 纹丝不动 → 点保存提交的是旧标题，
      //   页面随后还把输入框回滚成旧值。事件序列（keydown/beforeinput/input/
      //   keyup，全 isTrusted）与真人一致，唯一差别就是 code='' 和 keyCode=0。
      // 用 keySpec 补齐后与真实键盘同形：KeyA/65、Digit1/49、Space/32…
      const spec = keySpec(ch);
      if (!spec) {
        // Unicode / 当前物理键盘无法表达的字符没有可靠的 key/code/vk 三元组。
        // 不伪造 ASCII/Unicode 码点当虚拟键码；CDP insertText 走 Chromium 文本输入路径。
        await send('Input.insertText', { text: ch });
        continue;
      }
      const base = {
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.vk,
        nativeVirtualKeyCode: spec.vk,
        modifiers: spec.mod,
      };
      await send('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
      await send('Input.dispatchKeyEvent', { ...base, type: 'char', text: ch, unmodifiedText: ch });
      await send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    }
  }
}

export const cdpInputMethods = Object.fromEntries(
  Object.entries(Object.getOwnPropertyDescriptors(CdpInputMethods.prototype))
    .filter(([name]) => name !== 'constructor')
    .map(([name, desc]) => [name, desc.value])
);
