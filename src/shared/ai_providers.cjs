// shared/ai_providers.cjs — 地址栏 AI 搜索支持的平台（纯数据 + 页面注入脚本）。
//
// 目前只接 DeepSeek 与豆包，默认 DeepSeek。UI、持久化与自动发送共用这一份定义，
// 避免"界面显示一个、实际发去另一个"。
'use strict';

const DEFAULT_AI_ID = 'deepseek';

const PROVIDERS = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    color: '#4D6BFE',
    icon: '<img src="assets/ai-deepseek.svg" alt="" draggable="false">',
    chatUrl: 'https://chat.deepseek.com/',
    inputSelectors: ['textarea#chat-input', 'textarea[placeholder*="DeepSeek"]', 'textarea[placeholder*="发送消息"]', 'textarea'],
    sendSelectors: ['button[aria-label="发送"]', '[role="button"][aria-label="发送"]', '[data-testid="send-button"]', 'button[type="submit"]'],
    loginTip: 'DeepSeek 需要先登录，登录后再点一次 AI 按钮发送',
  },
  {
    id: 'doubao',
    name: '豆包',
    color: '#4E6EF2',
    icon: '<img src="assets/ai-doubao.png" alt="" draggable="false">',
    chatUrl: 'https://www.doubao.com/chat/',
    inputSelectors: ['[contenteditable="true"].ProseMirror', 'textarea[placeholder*="发消息"]', 'textarea'],
    sendSelectors: ['#flow-end-msg-send', '[data-testid="chat_input_send_button"]', 'button[aria-label="发送"]'],
    // 豆包未登录时页面仍有输入框，但顶部有「登录」按钮，发送只会得到失败回复。
    // 识别到登录入口就点开扫码登录弹窗并立即返回 login_required，不再填内容/点发送。
    loginSelectors: ['button[class*="login-btn-header"]'],
    loginTexts: ['登录', '立即登录'],
    // 登录态 cookie：主进程在发送前先查一次，未登录时不等发送失败，直接引导扫码登录
    authCookies: ['sessionid', 'sessionid_ss', 'sid_tt'],
    loginTip: '豆包需要先登录：已打开登录窗口，请扫码登录后再点一次 AI 按钮发送',
  },
];

const BY_ID = new Map(PROVIDERS.map((p) => [p.id, p]));

function listAiProviders() {
  return PROVIDERS.map((p) => ({ id: p.id, name: p.name, color: p.color, icon: p.icon }));
}

function getAiProvider(id) {
  return BY_ID.get(String(id == null ? '' : id).trim().toLowerCase()) || null;
}

function normalizeAiId(id) {
  const p = getAiProvider(id);
  return p ? p.id : DEFAULT_AI_ID;
}

/**
 * 生成在 AI 聊天页里执行的自动发送脚本。
 * 幂等：同一页面上下文里只填一次；填完等发送按钮可用后点击，找不到按钮则让主进程按回车。
 * 返回值：'waiting' | 'login_required' | 'need_type' | 'filled' | 'click:<x>,<y>' | 'press_enter' | 'error'
 * 'click:<x>,<y>' 交给主进程用可信鼠标事件点击发送按钮（页面内 element.click() 无用户手势，部分站点不认）。
 */
function buildAutoSendScript(providerId, text, options) {
  const provider = getAiProvider(providerId) || getAiProvider(DEFAULT_AI_ID);
  const payload = JSON.stringify({
    id: provider.id,
    text: String(text == null ? '' : text),
    inputSelectors: provider.inputSelectors || [],
    sendSelectors: provider.sendSelectors || [],
    loginSelectors: provider.loginSelectors || [],
    loginTexts: provider.loginTexts || [],
    loginOnly: !!(options && options.loginOnly),
  });
  return `(function(){
  try {
    var cfg = ${payload};
    function visible(el) {
      if (!el || !el.getBoundingClientRect) return false;
      var r = el.getBoundingClientRect();
      if (!r || r.width <= 0 || r.height <= 0) return false;
      try {
        var st = window.getComputedStyle && window.getComputedStyle(el);
        if (st && (st.visibility === 'hidden' || st.display === 'none' || st.opacity === '0')) return false;
      } catch (e) {}
      return true;
    }
    function pick(selectors) {
      for (var i = 0; i < selectors.length; i++) {
        var list;
        try { list = document.querySelectorAll(selectors[i]); } catch (e) { continue; }
        for (var j = 0; j < list.length; j++) if (visible(list[j])) return list[j];
      }
      return null;
    }
    function findLoginEntry() {
      if (!cfg.loginSelectors || !cfg.loginSelectors.length) return null;
      var entry = pick(cfg.loginSelectors);
      if (entry) return entry;
      if (!cfg.loginTexts || !cfg.loginTexts.length) return null;
      var nodes = document.querySelectorAll('button, [role="button"], a');
      for (var i = 0; i < nodes.length; i++) {
        if (!visible(nodes[i])) continue;
        var t = String(nodes[i].innerText || nodes[i].textContent || '').trim();
        if (cfg.loginTexts.indexOf(t) !== -1) return nodes[i];
      }
      return null;
    }
    function loginDialogVisible() {
      var qrs = document.querySelectorAll('[class*="qrcode"], [class*="qr-code"], [class*="login-modal"], [class*="loginModal"]');
      for (var i = 0; i < qrs.length; i++) if (visible(qrs[i])) return true;
      var dialogs = document.querySelectorAll('[role="dialog"]');
      for (var j = 0; j < dialogs.length; j++) {
        if (visible(dialogs[j]) && /扫码登录/.test(String(dialogs[j].innerText || ''))) return true;
      }
      return false;
    }
    // 未登录检测放在最前：页面可能仍有可用输入框，填完点发送只会得到失败回复。
    if (loginDialogVisible()) return 'login_required';
    var loginEntry = findLoginEntry();
    if (loginEntry) {
      try { loginEntry.click(); } catch (e) {}
      // 确认扫码框真的弹出来了才算处理完；页面还没挂载完时交给主进程下一轮再试
      if (loginDialogVisible()) return 'login_required';
      return cfg.loginOnly ? 'login_clicked' : 'login_required';
    }
    // 主进程在明确未登录时会单独轮询登录入口，只负责等登录按钮出现并点开，不填内容
    if (cfg.loginOnly) return 'waiting';
    var input = pick(cfg.inputSelectors);
    if (!input) {
      var editables = document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""]');
      for (var k = 0; k < editables.length; k++) if (visible(editables[k])) { input = editables[k]; break; }
    }
    if (!input) {
      if (/\\/(sign[_-]?in|log[_-]?in)(\\/|$)/i.test(location.pathname)) return 'login_required';
      var pws = document.querySelectorAll('input[type="password"]');
      for (var q = 0; q < pws.length; q++) if (visible(pws[q])) return 'login_required';
      return 'waiting';
    }
    var isCE = !!input.isContentEditable || input.getAttribute('contenteditable') === 'true' || input.getAttribute('contenteditable') === '';
    function selectAllEditable() {
      try { input.focus(); } catch (e) {}
      try {
        var sel = window.getSelection();
        var range = document.createRange();
        range.selectNodeContents(input);
        sel.removeAllRanges();
        sel.addRange(range);
      } catch (e) {}
    }
    function contentText() {
      return isCE ? String(input.innerText || input.textContent || '') : String(input.value || '');
    }
    var store = window.__aiBrowserAsk || (window.__aiBrowserAsk = {});
    var key = cfg.id + '\\u0000' + cfg.text;
    var state = store[key];
    if (!state) {
      var alreadyFilled = contentText().trim() === cfg.text.trim();
      if (!alreadyFilled) {
        if (isCE) {
          // contenteditable（tiptap/ProseMirror 等）尽量先在页内插入；失败则全选后交主进程可信输入
          selectAllEditable();
          try { document.execCommand('insertText', false, cfg.text); } catch (e) {}
          if (contentText().trim() !== cfg.text.trim()) {
            try { input.textContent = ''; } catch (e) {}
            selectAllEditable();
            return 'need_type';
          }
        } else {
          try {
            input.focus();
            var proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            var desc = Object.getOwnPropertyDescriptor(proto, 'value');
            if (desc && desc.set) desc.set.call(input, cfg.text); else input.value = cfg.text;
            input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
          } catch (e) {
            try { input.value = cfg.text; input.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
          }
          if (contentText().trim() !== cfg.text.trim()) {
            try { input.focus(); if (input.select) input.select(); } catch (e) {}
            return 'need_type';
          }
        }
      }
      store[key] = { filledAt: Date.now() };
      return 'filled';
    }
    var sawSendCandidate = false;
    function findSend() {
      var sels = cfg.sendSelectors.concat([
        'button[type="submit"]',
        'button[aria-label*="发送"]',
        'button[title*="发送"]',
        '[role="button"][aria-label*="发送"]',
        '[role="button"][title*="发送"]',
        'button[data-testid*="send"]',
        '[data-testid*="send-button"]'
      ]);
      for (var i = 0; i < sels.length; i++) {
        var list;
        try { list = document.querySelectorAll(sels[i]); } catch (e) { continue; }
        for (var j = 0; j < list.length; j++) {
          var b = list[j];
          if (!visible(b)) continue;
          sawSendCandidate = true;
          if (b.disabled === true) continue;
          if (String(b.getAttribute('aria-disabled')) === 'true') continue;
          return b;
        }
      }
      return null;
    }
    var send = findSend();
    if (send) {
      // 按钮刚启用时先稳定一小会儿，再交主进程点；避免恰好点在页面初始化/重排过程中
      if (!state.armedAt) {
        state.armedAt = Date.now();
        return 'filled';
      }
      if (Date.now() - state.armedAt < 220) return 'filled';
      var rect = send.getBoundingClientRect();
      var cx = Math.round(rect.left + rect.width / 2);
      var cy = Math.round(rect.top + rect.height / 2);
      return 'click:' + cx + ',' + cy;
    }
    state.armedAt = 0;
    // 按钮在但一直禁用：多等一会儿；页面根本没有发送按钮：更快退回回车发送
    var waitMs = sawSendCandidate ? 6000 : 1500;
    if (Date.now() - state.filledAt > waitMs) return 'press_enter';
    return 'filled';
  } catch (e) { return 'error'; }
})()`;
}

module.exports = {
  DEFAULT_AI_ID,
  listAiProviders,
  getAiProvider,
  normalizeAiId,
  buildAutoSendScript,
};
