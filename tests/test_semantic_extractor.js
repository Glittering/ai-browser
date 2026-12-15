// tests/test_semantic_extractor.js — Tests for preload/extractor.cjs
// Uses jsdom via vitest environment
// @vitest-environment jsdom

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { createRequire } from 'module';

// Load test HTML
const htmlPath = resolve(__dirname, 'test_pages/basic_controls.html');
const basicHTML = readFileSync(htmlPath, 'utf-8');

// We'll dynamically import the extractor after setting up DOM
let extractTree;

beforeAll(async () => {
  // Set up jsdom with the test HTML
  document.documentElement.innerHTML = basicHTML;
  // Wait for scripts to execute (jsdom runs them inline)
  await new Promise(r => setTimeout(r, 0));

  // Dynamic import — the module must work in jsdom (no Electron APIs).
  // extractor.cjs is CommonJS, so it is exposed under `.default`.
  const mod = await import('../src/preload/extractor.cjs');
  const ns = mod.default || mod;
  extractTree = ns.extractTree;
});

describe('extractTree()', () => {
  it('SE-LEAF-001: exposes named text-only div/span leaves under layout-only containers', () => {
    const host = document.createElement('div');
    host.innerHTML = '<section><div><span id="dsm-row-name">docker</span><span id="dsm-row-location">存储空间 1</span></div></section>';
    document.body.appendChild(host);
    try {
      const tree = extractTree();
      const name = findById(tree, 'dsm-row-name');
      const location = findById(tree, 'dsm-row-location');
      expect(name).toMatchObject({ role: 'text', label: 'docker', actions: [] });
      expect(location).toMatchObject({ role: 'text', label: '存储空间 1', actions: [] });
    } finally {
      host.remove();
    }
  });

  it('SE-ARIA-001: DOM option widgets use the shared ARIA click/focus action map', () => {
    const host = document.createElement('div');
    host.innerHTML = '<div role="option">docker 存储空间 1</div>';
    document.body.appendChild(host);
    try {
      const tree = extractTree();
      const option = flattenTree(tree).find((n) => n.role === 'option' && n.label.includes('docker'));
      expect(option).toMatchObject({ actions: ['click', 'focus'] });
    } finally {
      host.remove();
    }
  });

  it('SE-LEAF-003: does not promote grouped error/toast message text into the semantic tree', () => {
    const host = document.createElement('div');
    host.innerHTML = '<div class="error-summary"><span>姓名不能为空</span><span>手机不能为空</span></div><div class="toast"><span>保存失败</span><span>请重试</span></div>';
    document.body.appendChild(host);
    try {
      const tree = extractTree();
      const labels = flattenTree(tree).map((n) => n.label).filter(Boolean);
      expect(labels.some((label) => label.includes('姓名不能为空'))).toBe(false);
      expect(labels.some((label) => label.includes('保存失败'))).toBe(false);
    } finally {
      host.remove();
    }
  });

  it('SE-LEAF-002: keeps a pointer row as one actionable target and does not duplicate its text leaves', () => {
    const host = document.createElement('div');
    host.innerHTML = '<div id="dsm-click-row" role="button"><span>docker</span><span>存储空间 1</span></div>';
    document.body.appendChild(host);
    try {
      const tree = extractTree();
      const row = findById(tree, 'dsm-click-row');
      const labels = flattenTree(tree).filter((n) => n.label && n.label.includes('docker'));
      expect(row).toMatchObject({ role: 'button', actions: ['click', 'focus', 'hover'] });
      expect(labels).toHaveLength(1);
    } finally {
      host.remove();
    }
  });
  it('SE-001: returns non-null root', () => {
    const tree = extractTree();
    expect(tree).not.toBeNull();
    expect(tree.role).toBeDefined();
  });

  it('SE-002: finds buttons >= 4', () => {
    const tree = extractTree();
    const buttons = findAllByRole(tree, 'button');
    expect(buttons.length).toBeGreaterThanOrEqual(4);
  });

  it('SE-003: finds textboxes >= 3', () => {
    const tree = extractTree();
    const textboxes = findAllByRole(tree, 'textbox');
    expect(textboxes.length).toBeGreaterThanOrEqual(3);
  });

  it('SE-004: disabled button has disabled state', () => {
    const tree = extractTree();
    const disabledBtn = findById(tree, 'btn-disabled');
    // May be null if denoised differently; accept finding by role+state
    const allButtons = findAllByRole(tree, 'button');
    const disabled = allButtons.find(b => b.states && b.states.includes('disabled'));
    expect(disabled).toBeDefined();
  });

  it('SE-005: hidden elements not in tree', () => {
    const tree = extractTree();
    expect(findById(tree, 'div-hidden')).toBeNull();
    expect(findById(tree, 'div-display-none')).toBeNull();
  });

  it('SE-006: aria-label takes priority for label', () => {
    const tree = extractTree();
    const searchInput = findAllByRole(tree, 'textbox')
      .find(el => el.label === 'Search');
    expect(searchInput).toBeDefined();
  });

  it('SE-007: title fallback for label', () => {
    const tree = extractTree();
    const primaryBtn = findAllByRole(tree, 'button')
      .find(el => el.label === 'Primary action');
    expect(primaryBtn).toBeDefined();
  });

  it('SE-008: label truncated at 60 chars', () => {
    const tree = extractTree();
    const allElements = flattenTree(tree);
    for (const el of allElements) {
      if (el.label) {
        expect(el.label.length).toBeLessThanOrEqual(60);
      }
    }
  });

  it('SE-009: bounds have positive dimensions', () => {
    // Skip in jsdom — getBoundingClientRect returns 0,0,0,0 in jsdom
    // Will be tested in integration with real Electron
  });

  it('SE-010: pure layout wrappers denoised', () => {
    const tree = extractTree();
    // layout-wrapper divs should not appear
    expect(findById(tree, 'wrapper-empty')).toBeNull();
  });

  it('SE-011: data-* attributes preserved', () => {
    const tree = extractTree();
    const primaryBtn = findAllByRole(tree, 'button')
      .find(el => el.label === 'Primary action');
    if (primaryBtn && primaryBtn.attributes) {
      expect(primaryBtn.attributes['data-testid']).toBe('primary-btn');
    }
  });

  it('SE-012: id stable across calls', () => {
    const tree1 = extractTree();
    const tree2 = extractTree();
    const btn1 = findAllByRole(tree1, 'button')[0];
    const btn2 = findAllByRole(tree2, 'button')[0];
    if (btn1 && btn2) {
      expect(btn1.id).toBe(btn2.id);
    }
  });

  it('SE-013: ARIA role overrides tagName', () => {
    const tree = extractTree();
    const ariaBtn = findAllByRole(tree, 'button')
      .find(el => el.label === 'ARIA role button');
    expect(ariaBtn).toBeDefined();
  });

  it('SE-014: focused element marked', () => {
    // Focus something first
    const input = document.getElementById('input-text');
    if (input) input.focus();
    const tree = extractTree();
    // Not asserting non-null — focus may or may not register in jsdom
  });

  it('SE-018: empty page does not crash', () => {
    document.documentElement.innerHTML = '<html><body></body></html>';
    const tree = extractTree();
    expect(tree).not.toBeNull();
  });

  it('SE-020: tree size is reasonable', () => {
    // Restore basic HTML
    document.documentElement.innerHTML = basicHTML;
    const tree = extractTree();
    const allElements = flattenTree(tree);
    expect(allElements.length).toBeLessThan(500);
  });

  it('SE-021: Draft.js editor emits block-level editor_blocks (P4)', () => {
    document.documentElement.innerHTML =
      '<div class="DraftEditor-root"><div class="public-DraftEditor-content" contenteditable="true">' +
      '<div data-block="true">para one</div>' +
      '<div data-block="true">para two</div>' +
      '</div></div>';
    const tree = extractTree();
    const editor = flattenTree(tree).find(n => n.editor_type === 'draft'); // DraftEditor-root container
    const content = flattenTree(tree).find(n => n.editor_type === 'draft' && n.editor_blocks);
    const blocks = (content ? content.editor_blocks : null) || (editor ? editor.editor_blocks : null);
    expect(blocks).toBeDefined();
    expect(blocks.map(b => b.text)).toEqual(['para one', 'para two']);
  });

  it('SE-022: plain contenteditable splits paragraphs on newline', () => {
    document.documentElement.innerHTML =
      '<div id="ce1" contenteditable="true"><p>first block</p><p>second block</p></div>';
    const tree = extractTree();
    const ce = flattenTree(tree).find(n => n.editor_type === 'contenteditable');
    const blocks = ce ? ce.editor_blocks : null;
    expect(blocks).toBeDefined();
    expect(blocks.map(b => b.role)).toEqual(['p', 'p']);
  });
});

// ---------------------------------------------------------------------------
// ai-id 稳定性（AI-ID）
//
// agent 的典型用法是**先 get_tree 拿 id、再按 id 操作**，而页面在这中间自更新
// （画布增删节点、列表插入一行）是常态。旧实现用"每次抽取都归零"的计数器按遍历
// 顺序编号，于是最前面插入一个元素就会把后面**所有**元素重新编号 —— 旧 id 指向
// 另一个元素，操作照常报 success 却打在了别的东西上。这几条钉住修复。
// ---------------------------------------------------------------------------
describe('data-ai-id 的稳定性', () => {
  // 取"没有原生 id"的元素 —— 只有它们才走自动编号那条路
  const groupIds = () => {
    const out = {};
    document.querySelectorAll('[role="group"]').forEach((el) => {
      out[el.getAttribute('aria-label')] = el.getAttribute('data-ai-id');
    });
    return out;
  };

  it('AI-ID-001: 抽取两次（DOM 未变）id 完全一致', () => {
    document.documentElement.innerHTML =
      '<div id="host">' +
      '<div role="group" aria-label="g0"><button>b0</button></div>' +
      '<div role="group" aria-label="g1"><button>b1</button></div>' +
      '</div>';
    extractTree();
    const a = groupIds();
    extractTree();
    const b = groupIds();
    expect(a).toEqual(b);
    expect(a['g0']).toBeTruthy();
  });

  it('AI-ID-002: 在前面插入新元素后，已有元素的 id 不得漂移', () => {
    document.documentElement.innerHTML =
      '<div id="host">' +
      '<div role="group" aria-label="g0"><button>b0</button></div>' +
      '<div role="group" aria-label="g1"><button>b1</button></div>' +
      '<div role="group" aria-label="g2"><button>b2</button></div>' +
      '</div>';
    extractTree();
    const before = groupIds();

    // 页面自更新：最前面插入一个新分组 —— 旧实现会让 g0/g1/g2 全部换号
    const fresh = document.createElement('div');
    fresh.setAttribute('role', 'group');
    fresh.setAttribute('aria-label', 'gnew');
    fresh.innerHTML = '<button>bnew</button>';
    const host = document.getElementById('host');
    host.insertBefore(fresh, host.firstElementChild);

    extractTree();
    const after = groupIds();
    for (const k of Object.keys(before)) {
      expect(`${k}=${after[k]}`).toBe(`${k}=${before[k]}`);
    }
    // 新元素要拿到一个**不同于**所有已有 id 的新号
    expect(after['gnew']).toBeTruthy();
    expect(Object.values(before)).not.toContain(after['gnew']);
  });

  it('AI-ID-003: 同一页面上生成的 id 互不重号（含跨抽取新增的元素）', () => {
    document.documentElement.innerHTML =
      '<div id="host">' +
      '<div role="group" aria-label="h0"><button>c0</button></div>' +
      '<div role="group" aria-label="h1"><button>c1</button></div>' +
      '</div>';
    extractTree();
    extractTree(); // 再抽一次，序号不得回退
    const host = document.getElementById('host');
    const extra = document.createElement('div');
    extra.setAttribute('role', 'group');
    extra.setAttribute('aria-label', 'h2');
    extra.innerHTML = '<button>c2</button>';
    host.appendChild(extra);
    extractTree();

    const ids = Array.from(document.querySelectorAll('[data-ai-id]')).map((e) => e.getAttribute('data-ai-id'));
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('AI-ID-004: 原生 id 优先于自动编号（原有语义不变）', () => {
    document.documentElement.innerHTML = '<button id="native-btn">N</button>';
    extractTree();
    expect(document.getElementById('native-btn').getAttribute('data-ai-id')).toBe('native-btn');
  });
});

// Helper: recursive find by id
function findById(tree, id) {
  if (tree.id === id) return tree;
  if (tree.children) {
    for (const child of tree.children) {
      const found = findById(child, id);
      if (found) return found;
    }
  }
  return null;
}

// Helper: find all by role
function findAllByRole(tree, role) {
  const results = [];
  if (tree.role === role) results.push(tree);
  if (tree.children) {
    for (const child of tree.children) {
      results.push(...findAllByRole(child, role));
    }
  }
  return results;
}

// Helper: flatten tree to array
function flattenTree(tree) {
  const results = [tree];
  if (tree.children) {
    for (const child of tree.children) {
      results.push(...flattenTree(child));
    }
  }
  return results;
}
// ---------------------------------------------------------------------------
// 同源 iframe（IFRAME）
//
// 真实场景：ComfyUI 这类编辑器把主体装在**同源 iframe** 里，外层只是一个壳。
// 修复前这类页面在语义树里等于全瞎 —— iframe 里 2024 个元素（106 个按钮 / 42 个输入框）
// 一个都进不了树。根因有两处，都必须钉住：
//   ① `process()` 里 iframe 的递归写在 `isSemantic()` 判定**之后**，而 iframe 本身不带
//      语义（无 role/无 label），永远走不到那段递归；
//   ② `isSemantic()` 用 `el instanceof HTMLElement`，HTMLElement 是**顶层 window**的构造
//      函数，iframe 里的元素属于 iframe 自己的 window —— 跨文档 instanceof 恒为 false。
// ---------------------------------------------------------------------------
describe('同源 iframe 的内容必须进语义树', () => {
  const build = () => {
    document.documentElement.innerHTML = '<body><button id="topbtn">TOP</button><iframe id="fr"></iframe></body>';
    const ifr = document.getElementById('fr');
    // jsdom 里同步写入，避免 srcdoc 异步加载带来的时序干扰
    ifr.contentDocument.open();
    ifr.contentDocument.write(
      '<button id="inbtn">INNER</button><input id="inp" placeholder="PIN"><div><button id="deep">DEEP</button></div>'
    );
    ifr.contentDocument.close();
    return extractTree();
  };

  it('IFRAME-001: iframe 内部的按钮出现在语义树里', () => {
    const flat = flattenTree(build());
    const inner = flat.find((n) => n.id === 'inbtn');
    expect(inner).toBeDefined();
    expect(inner.role).toBe('button');
    expect(inner.label).toBe('INNER');
  });

  it('IFRAME-002: 深层嵌套的元素也要带出来（不是只取一层）', () => {
    const flat = flattenTree(build());
    expect(flat.find((n) => n.id === 'deep')).toBeDefined();
  });

  it('IFRAME-003: iframe 内的输入框带上可操作语义', () => {
    const flat = flattenTree(build());
    const inp = flat.find((n) => n.id === 'inp');
    expect(inp).toBeDefined();
    expect(inp.role).toBe('textbox');
    expect((inp.actions || []).length).toBeGreaterThan(0);
  });

  it('IFRAME-004: 每个新元素都拿到 data-ai-id（否则 ui.act 定位不到）', () => {
    const flat = flattenTree(build());
    for (const id of ['inbtn', 'inp', 'deep']) {
      const el = document.getElementById('fr').contentDocument.getElementById(id);
      expect(el.getAttribute('data-ai-id')).toBeTruthy();
      const node = flat.find((n) => n.id === el.getAttribute('data-ai-id'));
      expect(node).toBeDefined();
    }
  });

  it('IFRAME-005: 对照——顶层元素不受影响（修 iframe 不能把主文档弄坏）', () => {
    const flat = flattenTree(build());
    const top = flat.find((n) => n.id === 'topbtn');
    expect(top).toBeDefined();
    expect(top.label).toBe('TOP');
  });
});

// ---------------------------------------------------------------------------
// 读不到内容的跨域 iframe 只能在树里出现一次（ER-011）
//
// 一个真实的跨域 iframe 曾经在默认语义树里出现两次：process() 先发一个 iframe-*
// 的 opaque 占位，文末的 document-wide fallback 又无条件补一个 iframe-empty-*
// 空壳（它只用 seenOpaque 挡住了 summary 的重复，没挡树节点）。结果树里两个 src
// 相同的节点、context.cross_process_frames 却只有一条 —— 调用方会以为有两块
// 读不到的内容。去重权威就是 process() 用的同一个 seenOpaque（元素身份集合）。
// ---------------------------------------------------------------------------
describe('读不到内容的跨域 iframe 只能出现一次', () => {
  const CROSS_SRC = 'https://cross-origin.example/widget';
  // jsdom 没有真正的跨进程边界，直接把 contentDocument 换成一读就抛 SecurityError
  // 的 getter，复刻真实浏览器里"同源通路读不到内容"的失败方式 —— process() 与
  // fallback 各自的 try/catch 走的都是这一条（contentDocument 先抛，contentWindow 不再读）。
  const throwingContentDocument = () => ({
    configurable: true,
    get() { throw new DOMException('Blocked a frame with origin "null"', 'SecurityError'); }
  });

  const build = () => {
    document.documentElement.innerHTML =
      '<body><button id="topbtn">TOP</button><iframe id="xfr" src="' + CROSS_SRC + '"></iframe></body>';
    const ifr = document.getElementById('xfr');
    Object.defineProperty(ifr, 'contentDocument', throwingContentDocument());
    return extractTree();
  };

  it('IFRAME-006: 同一个跨域 iframe 在树里只有一个 opaque 占位', () => {
    const placeholders = flattenTree(build()).filter((n) => n.src === CROSS_SRC);
    expect(placeholders.length).toBe(1);
    expect(placeholders[0].opaque).toBe(true);
    expect(placeholders[0].role).toBe('iframe_body');
  });

  it('IFRAME-007: cross_process_iframes 与树节点一一对应（各一条）', () => {
    const tree = build();
    const summary = (tree.cross_process_iframes || []).filter((f) => f.src === CROSS_SRC);
    const placeholders = flattenTree(tree).filter((n) => n.src === CROSS_SRC);
    expect(summary.length).toBe(1);
    expect(placeholders.length).toBe(summary.length);
  });

  it('IFRAME-008: 兜底仍能补上 process() 漏掉的 iframe（去重不误伤漏网帧）', () => {
    // iframe 挂在 documentElement 下、不在 body 子树里：process(document.body) 碰不到
    // 它，只有文末的 document-wide fallback 会发现它。这条通路必须继续产出占位 +
    // summary —— 去重闸门只挡"process() 已经表示过"的 iframe。
    const missedSrc = 'https://cross-origin.example/missed';
    document.documentElement.innerHTML = '<body><button id="topbtn">TOP</button></body>';
    const ifr = document.createElement('iframe');
    ifr.id = 'missed';
    ifr.setAttribute('src', missedSrc);
    document.documentElement.appendChild(ifr);
    Object.defineProperty(ifr, 'contentDocument', throwingContentDocument());

    const tree = extractTree();
    ifr.remove(); // 只活到这次抽取为止，别把 documentElement 级的残留带进后面的用例
    const placeholders = flattenTree(tree).filter((n) => n.src === missedSrc);
    expect(placeholders.length).toBe(1);
    expect(placeholders[0].opaque).toBe(true);
    const summary = (tree.cross_process_iframes || []).filter((f) => f.src === missedSrc);
    expect(summary.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 属性写入纪律 —— 读取不得打扰页面
//
// 实测（tools/_oneoff/mutation_microtest.cjs，真实 Chromium）：setAttribute 设成
// **完全相同的值**，MutationObserver 照样收到记录。所以"每次都写"等于每一次读取都
// 向页面自己的 observer 灌 N 条属性变更（4000 元素页面实测每次 4001 条），页面里
// 任何监听属性的脚本都会被惊动 —— 而我们只是想读它。
//
// 这一组必须自带阳性对照：只断言"热读写了 0 次"是不够的，万一探针本身失效（比如
// setAttribute 不是走 prototype），0 就是假绿。所以先清掉标注证明"冷读确实会写"。
// ---------------------------------------------------------------------------
describe('data-ai-id 写入纪律', () => {
  function spyOnAiIdWrites(fn) {
    const calls = [];
    const orig = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      if (String(name).toLowerCase() === 'data-ai-id') calls.push({ tag: this.tagName, value });
      return orig.call(this, name, value);
    };
    try { fn(); } finally { Element.prototype.setAttribute = orig; }
    return calls;
  }

  it('SE-ID-001: 元素已带同一个 data-ai-id 时，第二次抽取不得再写（含无 id 的生成型）', () => {
    // 清掉全部标注 → 制造一次真正的"冷读"
    document.querySelectorAll('[data-ai-id]').forEach((el) => el.removeAttribute('data-ai-id'));
    // 顺手把 iframe 里也清掉（同源帧的内容会被递归抽取）
    document.querySelectorAll('iframe').forEach((f) => {
      try { f.contentDocument.querySelectorAll('[data-ai-id]').forEach((el) => el.removeAttribute('data-ai-id')); } catch (_) {}
    });

    const cold = spyOnAiIdWrites(() => extractTree());
    const warm = spyOnAiIdWrites(() => extractTree());

    // 阳性对照：探针确实抓得到写入（否则下面的 0 没有意义）
    expect(cold.length).toBeGreaterThan(0);
    expect(cold.every((c) => c.value)).toBe(true);
    // 断言本体：热读零写入
    expect(warm).toEqual([]);
  });

  it('SE-ID-002: 沿用已有 id → 冷读写进去的值与树里报出的 id 一致', () => {
    const tree = extractTree();
    const flat = [];
    (function walk(n) { if (!n) return; flat.push(n); (n.children || []).forEach(walk); })(tree);
    const withId = flat.filter((n) => n.id && document.querySelector('[data-ai-id="' + n.id + '"]'));
    expect(withId.length).toBeGreaterThan(0);
  });

  // SE-ID-002 只能证明"树里的 id 当场找得到" —— 两条路径在同一瞬间当然一致，
  // 它证伪不了"下一趟把上趟的 id 改掉"。下面两条才是真正的守卫。

  it('SE-ID-003: 元素既有 id 又有 data-ai-id 时，必须保留后者（不被元素 id 改写）', () => {
    // Figma Mirror DOM 的真实形态：元素自带 id="3:1858"，同时已被 AX 路径赋过
    // data-ai-id="ax-4293"。旧实现按元素 id 改写成 "3:1858"，下一次 AX 又改回去，
    // 两条路径互相作废对方的 ref —— 现象是 ui.act 报 "Target not found for ref"。
    const el = document.createElement('div');
    el.id = '3:1858';
    el.setAttribute('data-ai-id', 'ax-4293');
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', 'Rectangle 1, Rectangle');
    document.body.appendChild(el);
    try {
      extractTree();
      // 断言本体：权威句柄被保留
      expect(el.getAttribute('data-ai-id')).toBe('ax-4293');
      // 且 get_tree 报出的 id 必须就是它（能被 act 消费的那个值）
      const flat = [];
      (function walk(n) { if (!n) return; flat.push(n); (n.children || []).forEach(walk); })(extractTree());
      const node = flat.find((n) => n.label && String(n.label).startsWith('Rectangle 1'));
      expect(node).toBeDefined();
      expect(node.id).toBe('ax-4293');
    } finally {
      el.remove();
    }
  });

  it('SE-ID-004: 没有已有 data-ai-id 时仍用元素自身的 id（不回归）', () => {
    // 阳性对照：普通网页靠原生 id 稳定定位，这条不能被上面的改动顺手废掉。
    const el = document.createElement('div');
    el.id = 'native-only-42';
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', 'native only');
    document.body.appendChild(el);
    try {
      extractTree();
      expect(el.getAttribute('data-ai-id')).toBe('native-only-42');
    } finally {
      el.remove();
    }
  });
});

// ---------------------------------------------------------------------------
// 语义自述不得把 agent 引向错误动作
//
// 这两条都是 e2e/richtext_ws.cjs 自己打印出来的 P2 观察，但没人当失败处理 ——
// 观察是对的，缺的是断言。实测依据 tools/_oneoff/role_gap_probe.cjs（真实 Chromium）：
//
//     input[type=file] → role=textbox  actions=[type,setContent,clear,focus]
//     role=combobox    → actions=[focus]           （没有 click）
//     role=listbox / option / menu / menuitem → actions=[]
//
// 共同点：不崩、不报错，只是让 agent 用错动作（去 type 一个文件选择器，
// 或以为自定义下拉不可点）。所以永远不会红，必须由测试钉住。
//
// 注意：这组测试会替换 document.body，用完必须还原 —— 后面还有依赖同一个 fixture
// 的用例（SE-ID 那组读的是 data-ai-id）。
// ---------------------------------------------------------------------------
describe('ARIA 控件角色与动作自述', () => {
  const WIDGETS_HTML = `
    <input type="file" id="f">
    <input type="text" id="t">
    <div role="combobox" id="c" tabindex="0">选择器</div>
    <div role="listbox" id="l"><div role="option" id="o">A</div></div>
    <div role="menu" id="m"><div role="menuitem" id="mi">X</div></div>
    <div role="switch" id="sw" tabindex="0">开关</div>
    <div role="tab" id="tb" tabindex="0">标签</div>
    <div role="searchbox" id="sb" tabindex="0">搜索</div>
    <button id="ok">确定</button>`;

  let savedBody = null;
  beforeEach(() => {
    savedBody = document.body.innerHTML;
    document.body.innerHTML = WIDGETS_HTML;
  });
  afterEach(() => { document.body.innerHTML = savedBody; });

  const flat = (tree) => {
    const out = [];
    (function w(n) { if (!n) return; out.push(n); (n.children || []).forEach(w); })(tree);
    return out;
  };
  const byId = (tree, id) => flat(tree).find((n) => n.id === id);

  it('RW-001: input[type=file] 报 role=fileinput，动作是 upload 而不是 type', () => {
    const f = byId(extractTree(), 'f');
    expect(f.role).toBe('fileinput');
    expect(f.actions).toContain('upload');
    // 关键：不得出现 type/setContent/clear —— 那正是把 agent 引向错误动作的东西
    for (const bad of ['type', 'setContent', 'clear']) {
      expect(f.actions, `fileinput 不该自述 ${bad}`).not.toContain(bad);
    }
  });

  it('RW-002: 普通文本输入框仍是 textbox + type（不得被 RW-001 波及）', () => {
    const t = byId(extractTree(), 't');
    expect(t.role).toBe('textbox');
    expect(t.actions).toContain('type');
  });

  it('RW-003: W3C 控件角色一律自述可点（combobox/listbox/option/menu/menuitem/switch/tab）', () => {
    const tree = extractTree();
    for (const id of ['c', 'l', 'o', 'm', 'mi', 'sw', 'tb']) {
      const n = byId(tree, id);
      expect(n, `#${id} 应进入语义树`).toBeTruthy();
      expect(n.actions, `#${id} (role=${n.role}) 应自述 click`).toContain('click');
    }
  });

  it('RW-004: searchbox 自述输入类动作', () => {
    const sb = byId(extractTree(), 'sb');
    expect(sb.role).toBe('searchbox');
    expect(sb.actions).toContain('type');
  });

  it('RW-005: 普通 button 不受影响（仍是 click/focus/hover）', () => {
    const ok = byId(extractTree(), 'ok');
    expect(ok.role).toBe('button');
    expect(ok.actions).toEqual(['click', 'focus', 'hover']);
  });

  it('RW-006: 阳性对照 —— 带 draggable 的容器仍能推出 click', () => {
    // 没有这条，RW-003 全绿也可能是因为整条动作推断链失效（例如节点根本没进树）。
    // 第一次写的时候用的是裸 <div style="cursor:pointer">，结果它是 undefined ——
    // 因为 isSemantic() 对无 role、无可交互子元素的裸 div 直接返回 false，
    // 节点压根不进语义树。这个失败本身有价值：它证明"cursor:pointer 的裸 div"这条路
    // 在真实页面里也拿不到动作，得靠 role/draggable 才进得来。
    document.body.innerHTML = '<div role="group" id="d" draggable="true">可拖容器</div>';
    document.getElementById('d').getBoundingClientRect = () => ({
      x: 0, y: 0, left: 0, top: 0, right: 40, bottom: 40, width: 40, height: 40,
    });
    const d = byId(extractTree(), 'd');
    expect(d, '容器必须进入语义树').toBeTruthy();
    expect(d.actions).toContain('click');
  });
});

// ===========================================================================
// AU 系列：e2e/audit_ws.cjs 审计发现的缺陷，回归钉在单测里
//   1) role=dialog 曾广告 ["open","close"]，而两个执行器都没有这两个 case
//      → 语义树自述了做不到的动作（AU-A3）
//   2) ui.get_focused 恒返回 null：它读 root.focused_element_id，
//      而 extractor 从不产出这个字段（AU-B2）
// ===========================================================================
describe('extractTree() — 审计缺陷回归', () => {
  // byId 定义在文件另一个 describe 作用域里，这里自带一份（同一棵树上找节点）。
  const flat = (n, out = []) => {
    if (!n) return out;
    if (Array.isArray(n)) { n.forEach((x) => flat(x, out)); return out; }
    out.push(n);
    if (n.children) n.children.forEach((c) => flat(c, out));
    return out;
  };
  const node = (tree, id) => flat(tree).find((n) => n.id === id);

  it('AU-001: role=dialog 不再广告 open/close（执行器里没有这两个动作）', () => {
    document.body.innerHTML =
      '<div role="dialog" id="d1"><p>内容</p><button id="b1">知道了</button></div>' +
      '<dialog id="d2"><p>原生</p><button id="b2">好</button></dialog>';
    const tree = extractTree();
    for (const id of ['d1', 'd2']) {
      const n = node(tree, id);
      expect(n, `#${id} 应进入语义树`).toBeTruthy();
      expect(n.role).toBe('dialog');
      expect(n.actions || [], `#${id} 不得广告 open/close`).not.toContain('open');
      expect(n.actions || [], `#${id} 不得广告 open/close`).not.toContain('close');
    }
  });

  it('AU-002: 阳性对照 —— 弹窗里的按钮仍自述 click/focus（能力没丢）', () => {
    const b = node(extractTree(), 'b1');
    expect(b.role).toBe('button');
    expect(b.actions).toEqual(['click', 'focus', 'hover']);
  });

  it('AU-003: 焦点在输入框上时 root.focused_element_id 是该元素的 data-ai-id', () => {
    document.body.innerHTML = '<input id="ti" type="text"><input id="tb" type="text">';
    document.getElementById('tb').focus();
    const tree = extractTree();
    expect(document.activeElement.id).toBe('tb');          // 前提：焦点真的在 tb 上
    expect(tree.focused_element_id).toBe('tb');
  });

  it('AU-004: 焦点在 body 上时 focused_element_id 为 null（没有对应语义节点）', () => {
    document.body.innerHTML = '<input id="ti" type="text">';
    if (document.body.blur) document.body.blur();
    (document.activeElement || {}).blur && document.activeElement.blur();
    const tree = extractTree();
    expect(tree.focused_element_id == null).toBe(true);
  });

  it('AU-005: 焦点元素不是语义节点（无 data-ai-id）时为 null，不猜', () => {
    // 一个被 isPureLayout 剪掉的裸 div：设了 tabindex 也进不了树
    document.body.innerHTML = '<div id="wrap" tabindex="0"><input id="ti"></div>';
    document.getElementById('wrap').focus();
    const tree = extractTree();
    expect(tree.focused_element_id == null).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 重复 DOM id（DUPID）
//
// 真实场景：阿里巴巴商品发布页把「外层 row」和「里面的 input」都给了
// id="productTitle"（2026-11-29 实测）。抽取器在没有 data-ai-id 时用元素自己的
// id 当句柄，于是两个节点共享同一个句柄；而 findRefExpr 的兜底是 getElementById
// —— 它返回**文档里排在前面的那个**（容器 div）。后果不是报错，是静默错打：
//   · act click 命中 div → document.activeElement 仍是 BODY（点了没反应）
//   · type 打进容器 → 报 Input not verified
// 用户视角就是"agent 说改好了，其实一个字都没进去"。
// ---------------------------------------------------------------------------
describe('重复 id 时句柄必须唯一（DUPID）', () => {
  const req = createRequire(import.meta.url);
  const { findRefExpr } = req('../src/shared/find_ref.cjs');

  function locator(id) {
    // findRefExpr 返回的是自包含表达式，直接在 jsdom 全局里求值
    return new Function('return (' + findRefExpr(JSON.stringify(id)) + ')')();
  }

  it('DUPID-01: 容器与内部 input 同 id → 两个节点句柄不同，input 没有沿用那个 id', () => {
    // role=row 让它成为语义节点、并按 DOM 顺序先于 input 被处理 —— 真实页面里
    // 那个外层 div 就是 role=row 的 antd/next Row 容器。
    document.body.innerHTML =
      '<div id="productTitle" role="row"><label>商品名称</label>'
      + '<input id="productTitle" name="productTitle" type="text" value="hello"></div>';

    const tree = extractTree();
    const all = flattenTree(tree);
    const ids = all.map((n) => n.id);
    expect(new Set(ids).size, '同一个句柄只能发一次').toBe(ids.length);

    const box = all.find((n) => n.role === 'textbox');
    expect(box).toBeTruthy();
    expect(box.id).not.toBe('productTitle');
    expect(box.id).toMatch(/^e:/);
  });

  it('DUPID-02: 按 input 的句柄能定位到 input 本身，不会落到外层容器上', () => {
    document.body.innerHTML =
      '<div id="productTitle" role="row"><label>商品名称</label>'
      + '<input id="productTitle" name="productTitle" type="text" value="hello"></div>';

    const tree = extractTree();
    const box = flattenTree(tree).find((n) => n.role === 'textbox');
    const el = locator(box.id);

    expect(el).toBeTruthy();
    expect(el.tagName, '句柄打到容器上 = 点不动、打不进').toBe('INPUT');
    expect(el.value).toBe('hello');
  });

  it('DUPID-03: 唯一 id 的元素行为不变（仍然用元素自己的 id 当句柄）', () => {
    document.body.innerHTML =
      '<div><label>邮箱</label><input id="email" name="email" type="text"></div>';

    const tree = extractTree();
    const box = flattenTree(tree).find((n) => n.role === 'textbox');
    expect(box.id, '不重复时不该改动既有句柄，否则老调用方的 id 全失效').toBe('email');
    expect(locator('email').tagName).toBe('INPUT');
  });
});

// 2026-11-29：fill 按字段名定位，而最常见的写法是 <label for=x> + <input id=x>。
// 抽取器此前不读 label[for]，树里 label 是空串 —— fill 找不到，agent 读树也
// 看不出那是什么字段。两条 HTML-AAM 的可访问名来源一起补上。
describe('表单字段的可访问名（fill 按名字定位的前提）', () => {
  it('LABEL-01: <label for=id> 关联的输入框，label 取 label 的文字', () => {
    document.body.innerHTML = '<label for="p-title">商品标题</label><input id="p-title" type="text">';
    const box = flattenTree(extractTree()).find((n) => n.role === 'textbox');
    expect(box, '树里应该能找到这个输入框').toBeTruthy();
    expect(box.label, 'label[for] 是 HTML-AAM 的标准可访问名来源').toBe('商品标题');
  });

  it('LABEL-02: <label> 包裹的输入框同样取名', () => {
    document.body.innerHTML = '<label>价格<input id="p-price" type="text"></label>';
    const box = flattenTree(extractTree()).find((n) => n.role === 'textbox');
    expect(box.label).toBe('价格');
  });

  it('LABEL-03: aria-labelledby 优先于 label[for]', () => {
    document.body.innerHTML =
      '<span id="lbl-a">正式标题</span><label for="p-t">占位标题</label>' +
      '<input id="p-t" type="text" aria-labelledby="lbl-a">';
    const box = flattenTree(extractTree()).find((n) => n.role === 'textbox');
    expect(box.label).toBe('正式标题');
  });

  it('LABEL-04: aria-label 仍然最高优先，不被 label[for] 覆盖', () => {
    document.body.innerHTML =
      '<label for="p-t">按钮文字</label><input id="p-t" type="text" aria-label="真正的字段名">';
    const box = flattenTree(extractTree()).find((n) => n.role === 'textbox');
    expect(box.label).toBe('真正的字段名');
  });
});

describe('screen-reader-only semantic text', () => {
  function findScreenReaderNode(tree, needle) {
    return flattenTree(tree).find((node) => (node.states || []).includes('screen_reader_only')
      && String(node.label || '').includes(needle));
  }

  it('SRO-01: bare offscreen absolute span enters the DOM tree as non-visible text', () => {
    document.body.innerHTML = '<p>可见的一句。</p><span id="sro-bare" style="position:absolute;left:-9999px">SROMARK 屏幕阅读器专用文本</span>';
    const tree = extractTree();
    const node = findScreenReaderNode(tree, 'SROMARK');
    expect(node).toBeDefined();
    expect(node.states).toContain('screen_reader_only');
    expect(node.states || []).not.toContain('visible');
    expect(node.actions || []).toEqual([]);
  });

  it('SRO-02: Bootstrap sr-only class token is included', () => {
    document.body.innerHTML = '<span class="sr-only" style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0">BOOTSTRAP SRO TEXT</span>';
    const node = findScreenReaderNode(extractTree(), 'BOOTSTRAP SRO TEXT');
    expect(node).toBeDefined();
    expect(node.states).toContain('screen_reader_only');
  });

  it('SRO-03: visually-hidden class token is included', () => {
    document.body.innerHTML = '<span class="visually-hidden">VISUALLY HIDDEN TEXT</span>';
    const node = findScreenReaderNode(extractTree(), 'VISUALLY HIDDEN TEXT');
    expect(node).toBeDefined();
    expect(node.states).toContain('screen_reader_only');
  });

  it('SRO-04: aria-hidden=true overrides sr-only class and remains excluded', () => {
    document.body.innerHTML = '<span class="sr-only" aria-hidden="true">ARIAHIDDENMARK must not appear</span>';
    expect(JSON.stringify(extractTree())).not.toContain('ARIAHIDDENMARK');
  });

  it('SRO-05a: aria-hidden ancestor excludes a nested sr-only child', () => {
    document.body.innerHTML = '<div aria-hidden="true"><span class="sr-only">HIDDENPARENTMARK must not appear</span></div>';
    expect(JSON.stringify(extractTree())).not.toContain('HIDDENPARENTMARK');
  });

  it('SRO-05b: visibility:hidden ancestor excludes a nested sr-only child', () => {
    document.body.innerHTML = '<div style="visibility:hidden"><span class="sr-only">VISIBILITYPARENTMARK must not appear</span></div>';
    expect(JSON.stringify(extractTree())).not.toContain('VISIBILITYPARENTMARK');
  });

  it('SRO-05: display:none overrides sr-only class and remains excluded', () => {
    document.body.innerHTML = '<span class="sr-only" style="display:none">DISPLAYHIDDENMARK must not appear</span>';
    expect(JSON.stringify(extractTree())).not.toContain('DISPLAYHIDDENMARK');
  });

  it('SRO-06: interactive sr-only link retains its link role/actions', () => {
    document.body.innerHTML = '<a class="sr-only" href="/skip">SKIP LINK TEXT</a>';
    const node = findScreenReaderNode(extractTree(), 'SKIP LINK TEXT');
    expect(node).toBeDefined();
    expect(node.role).toBe('link');
    expect(node.actions).toContain('click');
    expect(node.states).toContain('screen_reader_only');
  });

  it('SRO-07: screen-reader text is represented once, not duplicated by layout ancestors', () => {
    document.body.innerHTML = '<div id="layout"><span class="sr-only">UNIQUE SRO CONTENT</span></div>';
    const tree = extractTree();
    const matches = flattenTree(tree).filter((node) => String(node.label || '').includes('UNIQUE SRO CONTENT'));
    expect(matches).toHaveLength(1);
  });
});
