// src/shared/frame_read_source.js — 跨进程子帧（OOPIF）内容读取器
//
// 这段代码**在子帧自己的 JS 上下文里执行**（frame.executeJavaScript），所以它
// 不能引用模块作用域的任何东西；也因此本文件用「真实函数 + toString」的形式
// 产出源码，而不是拼字符串 —— 拼字符串时正则里的 \s 会被模板串吃掉一层，
// 这类错误只有在页面里跑起来才暴露。
//
// ================== 为什么要有这个文件 ==================
// 原来 _readOopifFrames 里内联的选择器是：
//   [contenteditable],[role=textbox],[role=combobox],textarea,
//   input[type=text],input[type=title],input[type=search],button,
//   [role=button],a[href]
// 它是一份**表单控件读取器**，为「B站图文编辑器住在 OOPIF 里」那一次事故写的。
// 于是：
//   1. `a[href]` 漏掉一切 JS 驱动的链接。某教学平台的章节条目就是
//      `<a onclick=...>` 且 href 为 null —— 实测该帧里 a 有 8 个、a[href] 只有 2 个，
//      章节列表整整 6 条一个都进不了树。
//   2. 纯文本/列表/表格结构完全没有采集通路。就算把锚点补齐，一个「没有可点
//      元素」的 frame（正文、成绩表）依然是空树 —— 而 frame_hints 还会说
//      "merged"，因为合并确实发生了（合并进去一个搜索框）。
//
// 现在改成一次合并查询、按文档序产出两类节点：
//   - 可交互（链接/按钮/输入/富文本/ARIA 控件）→ 带 actions，可被 ui.act
//   - 内容块（标题/列表项/段落/表格单元）→ 只读，用来让 agent **读懂**内容
// 并额外回报覆盖率（帧里可见文本多少字、其中多少字进了树），让"读到了"
// 变成可测量的结论而不是一句自我声明。

/**
 * 子帧内容读取器（页面内执行）。
 * @param {string} prefix 本帧的 ref 前缀，形如 "axf-2-"
 * @returns {object} 带标签的采集 DTO（ER-007 冻结契约）：
 *   - { outcome:'ok', url, title, nodes, stats }          正常读到内容
 *   - { outcome:'empty', url, title, nodes:[], stats }    确认无可用节点且正文 0 字
 *   - { outcome:'collector_error', reason_code:'collector_error',
 *       sub_reason:'no_document_body'|'selector_error' }  采集器自己没能运行
 * 不再返回裸 null：此前 null 一身兼三职（没 body / 选择器炸了 / 确认空），
 * 调用方只能把三种都当"空帧"跳过 —— "读不到"和"确认没有"必须分开。
 */
function frameRead(prefix) {
  if (typeof document === 'undefined' || !document || !document.body) {
    return { outcome: 'collector_error', reason_code: 'collector_error', sub_reason: 'no_document_body' };
  }

  // 上限是**给调用方省 token**，不是给采集省事：一帧正文能匹配上千个元素，
  // 全塞进树里既贵又没用。覆盖率字段会如实告诉调用方"剩下的没进来"。
  var MAX_SCAN = 1200;   // 参与判定的候选元素上限（文档序）
  var MAX_NODES = 200;   // 最终产出节点上限
  var LABEL_CAP = 120;   // 单个 label 字符上限

  var SEL = [
    // 可编辑 / 表单
    '[contenteditable]', 'textarea', 'select', 'input:not([type=hidden])',
    '[role=textbox]', '[role=combobox]', '[role=listbox]',
    // 可点
    'button', 'a', '[role=button]', '[role=link]', '[role=tab]',
    '[role=menuitem]', '[role=option]', '[role=treeitem]',
    '[role=checkbox]', '[role=switch]',
    // 内容块
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', '[role=heading]',
    'li', '[role=listitem]', 'p', 'dt', 'dd', 'blockquote', 'pre',
    'td', 'th', '[role=cell]', '[role=article]'
  ].join(',');

  function norm(s) {
    return String(s == null ? '' : s).replace(/[\s\u00a0]+/g, ' ').trim();
  }
  function clip(s) {
    return s.length > LABEL_CAP ? s.slice(0, LABEL_CAP - 1) + '\u2026' : s;
  }
  // 字数只数**非空白字符**。分母（innerText）和分子（label 累计）必须用同一把
  // 尺子，否则中文页面的覆盖率会因为空格/换行/缩进横向失真：
  // 一个 40 行、每行 3 个字的表格，按字符数算分母会虚高 2~3 倍。
  // 主文档侧的 doc_coverage.js 用的是同一条规则，改一处必须改另一处。
  function countChars(s) {
    if (!s) return 0;
    var m = String(s).match(/[^\s\u00a0]/g);
    return m ? m.length : 0;
  }

  var els;
  try { els = Array.prototype.slice.call(document.querySelectorAll(SEL)); }
  catch (e) { return { outcome: 'collector_error', reason_code: 'collector_error', sub_reason: 'selector_error' }; }
  if (els.length > MAX_SCAN) els = els.slice(0, MAX_SCAN);

  // 这一帧**看得见的文字**总量（覆盖率的分母）。提前算，因为"一个候选都没有
  // 但正文有字"这种帧要单独对待：它往往意味着内容在更深一层的 iframe 里。
  var bodyText = norm(document.body.innerText || '');
  // 完全空白的帧返回**带标签的 empty**：脚本确实跑了，并正面确认了
  // "没有可用节点、正文 0 字"。这与"采集器没跑起来"（collector_error）、
  // "读到了但没节点有文字"（ok/text_only）是三种不同的事实。
  if (!els.length && !bodyText) {
    return {
      outcome: 'empty',
      url: (typeof location !== 'undefined' && location.href) || '',
      title: (typeof document.title === 'string') ? document.title : '',
      nodes: [],
      stats: {
        candidates: 0,
        interactive: 0,
        text_blocks: 0,
        text_chars: 0,
        kept_chars: 0,
        coverage: 0,
      },
    };
  }

  // 第一趟：分类 + 过滤不可见。
  var picked = [];
  for (var k = 0; k < els.length; k++) {
    var e = els[k];
    var tag = String(e.tagName || '').toUpperCase();
    var aria = (e.getAttribute && e.getAttribute('role')) || '';
    var r;
    try { r = e.getBoundingClientRect(); } catch (e2) { continue; }
    // 不可见（display:none / 折叠 / 零尺寸）不进树 —— 这是唯一一条"存在但不算"的规则。
    if (!r || r.width < 4 || r.height < 4) continue;

    var editable = e.isContentEditable === true || tag === 'TEXTAREA' || tag === 'INPUT'
      || tag === 'SELECT' || aria === 'textbox' || aria === 'combobox' || aria === 'listbox';
    var clickable = tag === 'BUTTON' || tag === 'A'
      || aria === 'button' || aria === 'link' || aria === 'tab' || aria === 'menuitem'
      || aria === 'option' || aria === 'treeitem' || aria === 'checkbox' || aria === 'switch';

    if (editable || clickable) {
      var label = norm(e.getAttribute && (
        e.getAttribute('aria-label') || e.getAttribute('placeholder') ||
        e.getAttribute('title') || e.getAttribute('data-placeholder')));
      if (!label && (tag === 'BUTTON' || tag === 'A' || clickable)) {
        label = norm(e.innerText || e.textContent || '');
      }
      if (!label && tag === 'INPUT') label = norm(e.value || '');
      var role;
      if (tag === 'A' || aria === 'link') role = 'link';
      else if (tag === 'BUTTON' || aria === 'button') role = 'button';
      else if (tag === 'SELECT' || aria === 'combobox' || aria === 'listbox') role = 'select';
      else if (aria === 'checkbox' || aria === 'switch') role = 'checkbox';
      else if (aria === 'tab' || aria === 'menuitem' || aria === 'option' || aria === 'treeitem') role = 'button';
      else role = 'textbox';
      var editor_type = null;
      if (e.isContentEditable) editor_type = 'richtext';
      else if (tag === 'TEXTAREA') editor_type = 'textarea';
      else if (tag === 'INPUT') editor_type = 'textbox';
      var url = '';
      // `href="javascript:void(0)"` 不是地址，是"点我"的另一种写法。照搬进树里
      // 会让调用方以为可以拿它去 navigate（然后失败），也会让它以为这个链接有
      // 真实目标。丢掉它，节点仍然是 link + click。
      if (tag === 'A' && e.href && !/^\s*javascript:/i.test(String(e.href))) url = String(e.href);
      picked.push({
        el: e, interactive: true, role: role, label: clip(label), editor_type: editor_type, url: url,
        bounds: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
      });
      continue;
    }

    // 内容块：用 innerText（含后代文字）。**不能用"只取直接文本"**：某教学平台的
    // "已完成任务点: <span>0</span>/4" 是 <h3> 里套 span，只取直接文本会得到
    // "已完成任务点: /4" —— 数字丢了，而这正是这一行唯一有用的信息。
    // 祖先重复的问题不靠这里解决，靠下面第二趟"祖先让位给后代"。
    var t = norm(e.innerText || e.textContent || '');
    if (!t) continue;
    var crole = 'text';
    if (tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4' || tag === 'H5' || tag === 'H6' || aria === 'heading') crole = 'heading';
    else if (tag === 'LI' || aria === 'listitem') crole = 'listitem';
    else if (tag === 'TD' || tag === 'TH' || aria === 'cell') crole = 'cell';
    picked.push({
      el: e, interactive: false, role: crole, label: clip(t),
      bounds: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
    });
  }

  // 第二趟：祖先让位给后代 —— 谁更具体谁留下。
  //
  // 实测（某教学平台章节行）：一行是
  //   <div role="link" tabindex="0" class="catalog_title">1.1 标题 <b>1</b></div>
  //     └─ <a class="clicktitle">1.1 标题</a>
  // 两个都能点、文字几乎一样。全留下 = 6 个章节变成 12 个节点，全是噪声。
  //
  // 规则按"谁更可能是真正的动作目标"来分：
  //   可交互 ← 可交互：留**里面那个**（里面的是 a/button，是最精确的目标；
  //                  外面那层通常是整行包装，点里面那层照样冒泡上去）
  //   内容块 ← 任何后代：留后代（后代的文字更具体，祖先只是把它们拼在一起）
  //   可交互 ← 内容块：留可交互，内容块让位（否则"链接"和它里面的"标题"各来一次）
  var kept = [];
  for (var i = 0; i < picked.length; i++) {
    var it = picked[i];
    var shadowed = false;
    for (var j = 0; j < picked.length; j++) {
      if (j === i) continue;
      var o = picked[j];
      if (o.el === it.el) continue;
      try {
        if (!it.el.contains(o.el)) continue; // o 不是 it 的后代
      } catch (e3) { continue; /* 跨文档不会发生 */ }
      if (o.interactive || !it.interactive) { shadowed = true; break; }
    }
    if (!shadowed) kept.push(it);
  }

  // 第二趟半：内容块如果被某个**活着的**可交互祖先包着，也让位。
  var final = [];
  for (var f = 0; f < kept.length; f++) {
    var node0 = kept[f];
    if (!node0.interactive) {
      var underInteractive = false;
      for (var g = 0; g < kept.length; g++) {
        var o2 = kept[g];
        if (g === f || !o2.interactive) continue;
        try { if (o2.el.contains(node0.el)) { underInteractive = true; break; } } catch (e5) { /* ignore */ }
      }
      if (underInteractive) continue;
    }
    final.push(node0);
  }
  kept = final;

  // 第三趟：产出节点。**两类都写 data-ai-id**：树里出现的 ref 必须能用
  // ui.act / ui.evaluate 路由回这个帧（见 page_manager._owningFrame）。
  // 出现"树里有、点了说找不到"的 ref，比不出现更伤人。
  var out = [];
  for (var m = 0; m < kept.length && out.length < MAX_NODES; m++) {
    var node = kept[m];
    var idx = out.length;
    var id = prefix + idx;
    try { node.el.setAttribute('data-ai-id', id); } catch (e4) { continue; }
    var rec = {
      id: id,
      role: node.role,
      label: node.label || '',
      bounds: node.bounds
    };
    if (node.url) rec.url = node.url;
    if (node.editor_type) {
      rec.editor_type = node.editor_type;
      rec.states = ['editable=' + node.editor_type, 'focusable'];
    } else if (node.interactive) {
      rec.states = ['focusable'];
    } else {
      // 只读内容：显式标出来，调用方不会去点一个标题再奇怪为什么没反应。
      rec.states = ['readonly'];
    }
    out.push(rec);
  }

  var keptChars = 0;
  var texts = 0;
  for (var n = 0; n < out.length; n++) {
    // 可编辑节点的 label 是占位符（"请输入标题"），不是页面正文 —— 不计入
    // 覆盖率分子，否则一个带 placeholder 的搜索框就能把覆盖率虚抬上去。
    if (out[n].editor_type) continue;
    keptChars += countChars(out[n].label);
    if ((out[n].states || [])[0] === 'readonly') texts += 1;
  }
  var bodyChars = countChars(bodyText);

  // 开头的空判定只看"候选存在不存在"；可见性过滤之后可能出现"有候选但一个
  // 都不可见"（display:none / 零尺寸）且正文 0 字 —— 此时同样是一个**正面
  // 确认**："没有可用节点、没有可见文字"。必须发 tagged empty，不能落成
  // ok + nodes=[] + text_chars=0（分类器会把那个组合判成 malformed）。
  if (!out.length && !bodyChars) {
    return {
      outcome: 'empty',
      url: (typeof location !== 'undefined' && location.href) || '',
      title: (typeof document.title === 'string') ? document.title : '',
      nodes: [],
      stats: {
        candidates: els.length,
        interactive: 0,
        text_blocks: 0,
        text_chars: 0,
        kept_chars: 0,
        coverage: 0,
      },
    };
  }

  return {
    outcome: 'ok',
    url: (typeof location !== 'undefined' && location.href) || '',
    title: (typeof document.title === 'string') ? document.title : '',
    nodes: out,
    stats: {
      candidates: els.length,
      interactive: out.length - texts,
      text_blocks: texts,
      text_chars: bodyChars,
      kept_chars: keptChars,
      // 覆盖率：这一帧**看得见的文字**里，有多少进了树。1 = 全进；
      // 0.01 = 树里只有一个搜索框，正文一个字都没读到（某教学平台事故现场）。
      coverage: bodyChars
        ? Math.round(Math.min(1, keptChars / bodyChars) * 100) / 100
        : (out.length ? 1 : 0),
    }
  };
}

/**
 * 产出可直接喂给 `frame.executeJavaScript()` 的源码。
 * 用 toString() 而不是拼字符串：正则、模板、引号全部保持原样，不会在拼装层
 * 被转义吃掉一层（拼字符串的版本踩过 `\s` 变成 `s`）。
 */
export function buildFrameReadSource(prefix) {
  return '(' + frameRead.toString() + ')(' + JSON.stringify(String(prefix || '')) + ')';
}

/**
 * 页侧采集 DTO 的分类器（纯函数，主进程侧用）—— ER-007 冻结契约。
 *
 * executeJavaScript 吐回来的东西五八门：正常的 DTO、裸 null、页面自己的
 * 杂物、形状坏掉的 DTO。主进程不能再拿"真不真"猜 —— 每种输入都必须落到
 * 唯一的结局，映射是精确的、没有"或"：
 *
 *   null / undefined                -> invalid_result / null_result
 *   非对象 / 无 outcome / 未知标签
 *   / 形状坏（nodes 非数组、text_chars 缺失负数非有限非安全整数
 *     / tagged empty 带 nodes 或 nonzero text_chars
 *     / collector_error 形状不完整） -> invalid_result / malformed_result
 *   ok + nodes>0                    -> read / representation='nodes'
 *   ok + nodes=0 + text_chars>0     -> read / representation='text_only'
 *   ok + nodes=0 + text_chars=0     -> malformed_result（这种该发 tagged empty）
 *   empty（nodes=[] 且 text_chars=0）-> empty
 *   collector_error（形状完整）      -> failed / collector_error / sub_reason
 *
 * @param {*} dto executeJavaScript 的回值
 * @returns {{status:'read'|'empty'|'failed'|'invalid_result',
 *            representation?:'nodes'|'text_only',
 *            reason_code?:'collector_error'|'null_result'|'malformed_result',
 *            sub_reason?:'no_document_body'|'selector_error'}}
 */
function classifyFrameDto(dto) {
  const NULL_RESULT = { status: 'invalid_result', reason_code: 'null_result' };
  const MALFORMED = { status: 'invalid_result', reason_code: 'malformed_result' };
  // 裸 null / undefined：采集器根本没产出东西。与"形状坏"是两回事，分开报。
  if (dto === null || dto === undefined) return NULL_RESULT;
  // 非对象（string/number/boolean/function…）一律 malformed。
  if (typeof dto !== 'object') return MALFORMED;
  const textCharsOf = (o) => {
    const st = o && typeof o === 'object' ? o.stats : null;
    return st && typeof st === 'object' ? st.text_chars : undefined;
  };
  const charsOk = (c) => typeof c === 'number'
    && Number.isFinite(c) && Number.isInteger(c)
    && c >= 0 && c <= Number.MAX_SAFE_INTEGER;
  const outcome = dto.outcome;
  // 没有 outcome 标签（含数组等"对象但没有标签"）→ malformed。
  if (typeof outcome !== 'string') return MALFORMED;
  if (outcome === 'ok') {
    // 先做完整形状校验，再按 nodes/text_chars 分流。
    if (!Array.isArray(dto.nodes) || !charsOk(textCharsOf(dto))) return MALFORMED;
    if (dto.nodes.length > 0) return { status: 'read', representation: 'nodes' };
    if (textCharsOf(dto) > 0) return { status: 'read', representation: 'text_only' };
    // 有节点有字都为零：采集器必须发 tagged empty，而不是 ok。
    return MALFORMED;
  }
  if (outcome === 'empty') {
    // tagged empty 是一个**正面结论**：nodes 只能是空数组、text_chars 只能是 0。
    // 带着节点或字的 empty 是自相矛盾的 DTO → malformed。
    const chars = textCharsOf(dto);
    if (Array.isArray(dto.nodes) && dto.nodes.length === 0 && chars === 0) {
      return { status: 'empty' };
    }
    return MALFORMED;
  }
  if (outcome === 'collector_error') {
    const sub = dto.sub_reason;
    if (dto.reason_code === 'collector_error'
      && (sub === 'no_document_body' || sub === 'selector_error')) {
      return { status: 'failed', reason_code: 'collector_error', sub_reason: sub };
    }
    return MALFORMED;
  }
  // 未知标签 → malformed。
  return MALFORMED;
}

export { frameRead, classifyFrameDto };
export default { buildFrameReadSource, frameRead, classifyFrameDto };
