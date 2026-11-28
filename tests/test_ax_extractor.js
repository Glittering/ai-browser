// tests/test_ax_extractor.js — AX read layer (P0) normalization contract.
// Pure Node test: feeds raw CDP Accessibility.AXNode[] (as observed in the
// feasibility probe: contenteditable->generic+editable=richtext, textarea->
// textbox+multiline, div[role=button] fake buttons, position:fixed modal dialog)
// and asserts the AX -> protocol TreeNode mapping + data-ai-id fusion.
import { describe, it, expect } from 'vitest';
import { normalizeAxTree, mergeFrameTrees, modalsFromAx, filterInteractive, liteSnapshot, diffLite } from '../src/main/axExtractor.js';

// helpers to build a raw AXNode succinctly (matches CDP wire shape)
const bool = (value) => ({ type: 'boolean', value });
const str = (value) => ({ type: 'string', value });
function node(id, role, name, { props = [], backendDOMNodeId = id + 10000, bounds = { x: 0, y: 0, width: 100, height: 40 }, value, childIds = [] } = {}) {
  return { nodeId: id, ignored: false, role: { value: role }, name: { value: name }, value: value ? { value } : undefined, properties: props, backendDOMNodeId, bounds, childIds };
}
function byId(tree, id) {
  if (!tree) return null;
  if (tree.id === id) return tree;
  for (const c of tree.children || []) { const f = byId(c, id); if (f) return f; }
  return null;
}

describe('normalizeAxTree() — semantic layer fusion', () => {
  const raw = [
    node(1, 'button', '确 定', { props: [{ name: 'focusable', value: bool(true) }, { name: 'visible', value: bool(true) }] }),
    node(2, 'button', '取消', { props: [{ name: 'disabled', value: bool(true) }, { name: 'focusable', value: bool(true) }] }),
    node(3, 'textbox', '请输入标题', { props: [{ name: 'editable', value: str('plaintext') }, { name: 'focusable', value: bool(true) }, { name: 'settable', value: bool(true) }], value: '' }),
    node(4, 'textbox', '', { props: [{ name: 'editable', value: str('multiline') }, { name: 'multiline', value: bool(true) }], bounds: { x: 0, y: 0, width: 200, height: 120 } }),
    node(5, 'generic', '', { props: [{ name: 'editable', value: str('richtext') }, { name: 'focusable', value: bool(true) }], childIds: [6] }),
    node(6, 'paragraph', '第一段', { props: [] }),
    node(7, 'dialog', '发布弹窗', { props: [{ name: 'modal', value: bool(true) }], childIds: [1, 3] }),
  ];

  it('AX-001: fixed-modal fake <button> resolves as role=button', () => {
    const tree = normalizeAxTree(raw);
    expect(byId(tree, 'ax-1').role).toBe('button');
    expect(byId(tree, 'ax-1').label).toBe('确 定');
  });

  it('AX-002: disabled state read from AX natively', () => {
    const n = byId(normalizeAxTree(raw), 'ax-2');
    expect(n.states).toContain('disabled');
  });

  it('AX-003: textbox label comes from AX name (¿placeholder?)', () => {
    expect(byId(normalizeAxTree(raw), 'ax-3').label).toBe('请输入标题');
  });

  it('AX-004: plaintext editable normalized to textbox/editor_type=textbox', () => {
    const n = byId(normalizeAxTree(raw), 'ax-3');
    expect(n.role).toBe('textbox');
    expect(n.editor_type).toBe('textbox');
  });

  it('AX-005: multiline editable normalized to textbox/editor_type=textarea', () => {
    const n = byId(normalizeAxTree(raw), 'ax-4');
    expect(n.editor_type).toBe('textarea');
    expect(n.states).toContain('multiline');
  });

  it('AX-006: div[contenteditable] (generic+editable=richtext) folded to textbox', () => {
    const n = byId(normalizeAxTree(raw), 'ax-5');
    expect(n.role).toBe('textbox');
    expect(n.editor_type).toBe('richtext');
    expect(n.states).toContain('editable=richtext');
    expect(byId(n, 'ax-6').role).toBe('paragraph');
    expect(byId(n, 'ax-6').label).toBe('第一段');
  });

  it('AX-007: every node carries an id + bounds + backendDOMNodeId for fusion', () => {
    const n = byId(normalizeAxTree(raw), 'ax-1');
    expect(n.id).toBe('ax-1');
    expect(n.bounds).toMatchObject({ width: 100, height: 40 });
    expect(n.backendDOMNodeId).toBe(10001);
    expect(n.actions).toContain('click');
  });
});

  // Chromium 156 起，focusable 的属性类型是 `booleanOrUndefined`（disabled 仍是
  // `boolean`）。旧判据只认 `boolean`，于是整层的 focusable 被静默丢掉 ——
  // 读树的人看不出"这个容器能不能聚焦/是不是控件"，agg 也跟着失效。
  // 2026-11-29 wrapper 套件就是被这条打红的。
  it('AX-013: booleanOrUndefined 的 focusable 也要进 states（内核换了类型名）', () => {
    const rawBoolOrUndef = [
      node(1, 'generic', '', {
        props: [{ name: 'focusable', value: { type: 'booleanOrUndefined', value: true } }],
        childIds: [2],
      }),
      node(2, 'StaticText', '整段预览文字', { props: [] }),
    ];
    const t = normalizeAxTree(rawBoolOrUndef);
    const n = byId(t, 'ax-1');
    expect(n.states).toContain('focusable');
  });

  it('AX-014: 值为 false / undefined 的 booleanOrUndefined 不许当成 state', () => {
    const rawFalse = [
      node(1, 'generic', '', { props: [{ name: 'focusable', value: { type: 'booleanOrUndefined', value: false } }] }),
      node(2, 'generic', '', { props: [{ name: 'focusable', value: { type: 'booleanOrUndefined' } }] }),
    ];
    const t = normalizeAxTree(rawFalse);
    expect(byId(t, 'ax-1').states).not.toContain('focusable');
    expect(byId(t, 'ax-2').states).not.toContain('focusable');
  });

describe('modalsFromAx()', () => {
  it('AX-008: derives modal + its buttons from AX role=dialog, no class lookup', () => {
    const raw = [
      node(7, 'dialog', '发布弹窗', { props: [{ name: 'modal', value: bool(true) }], childIds: [1, 2] }),
      node(1, 'button', '确 定', { props: [{ name: 'visible', value: bool(true) }] }),
      node(2, 'button', '取消', { props: [{ name: 'disabled', value: bool(true) }] }),
    ];
    const modals = modalsFromAx(raw);
    expect(modals).toHaveLength(1);
    const texts = modals[0].buttons.map((b) => b.text);
    expect(texts).toContain('确 定');
    expect(modals[0].buttons.find((b) => b.text === '取消').disabled).toBe(true);
  });
});

// 这里原本有 3 条测 diffAx() 的用例（AX-009 / 010 / 011），已随 diffAx 一起删除。
// ui.peek 不再用 AX 做差异比较，改用 DOM 语义树（tests/test_tree_diff.js）。
//
// 其中 AX-011 的断言是"非交互的新节点必须被省略"——这条语义正是 peek 看不见
// 自绘菜单的元凶：菜单项在 AX 里是无名的 generic（文字跑到子节点 StaticText 去了），
// 既不满足 interactiveRoles 也不可聚焦，于是被整片滤掉。翻转之后的行为由
// test_tree_diff.js 的 TD-3 守住：自绘的 generic 菜单项必须报出来。

describe('mergeFrameTrees() — OOPIF down-drill (P0)', () => {
  // Main frame: one paragraph textbox. Child frame: richtext editor already
  // normalized with a caller-prefixed idFor (ax-{fid}-{backendDOMNodeId}).
  const mainRaw = [node(1, 'textbox', '标题', { props: [{ name: 'editable', value: str('plaintext') }, { name: 'focusable', value: bool(true) }] })];
  const mainTree = normalizeAxTree(mainRaw);

  it('AX-012: no sub-frames → main tree returned untouched', () => {
    const merged = mergeFrameTrees(mainTree, []);
    expect(merged).toBe(mainTree);
    expect(byId(merged, 'ax-1').role).toBe('textbox');
  });

  it('AX-013: lifts sub-frame editable nodes under an Iframe gate', () => {
    const subRaw = [
      node(20, 'generic', '', { props: [{ name: 'editable', value: str('richtext') }, { name: 'focusable', value: bool(true) }] }),
      node(21, 'paragraph', '正文', { props: [] }),
    ];
    const subTree = normalizeAxTree(subRaw, { idFor: (n) => 'ax-fx-' + (n.backendDOMNodeId || n.nodeId) });
    const merged = mergeFrameTrees(mainTree, [{ key: 'frame-1', label: 'york/read-draft', tree: subTree }]);

    expect(byId(merged, 'ax-1')).toBeTruthy();                    // main title preserved
    const gate = merged.children.find((c) => c.role === 'Iframe');
    expect(gate).toBeTruthy();
    expect(gate.id).toBe('frame-1');
    expect(byId(gate, 'ax-fx-10020').editor_type).toBe('richtext'); // prefixed id not colliding
    expect(byId(merged, 'ax-10020')).toBeNull();                    // no unprefixed collision
  });

  it('AX-014: single-leaf main tree promoted to container so gates can attach', () => {
    const leafMain = normalizeAxTree([node(1, 'combobox', '搜索', { props: [{ name: 'editable', value: str('plaintext') }] })]);
    const subTree = normalizeAxTree([node(30, 'button', '发布', { props: [{ name: 'focusable', value: bool(true) }] })], { idFor: (n) => 'ax-s-' + (n.backendDOMNodeId || n.nodeId) });
    const merged = mergeFrameTrees(leafMain, [{ key: 'sub0', label: 'iframe', tree: subTree }]);
    expect(merged.role).toBe('generic');                          // promoted container
    expect(merged.children.length).toBeGreaterThanOrEqual(2);
    expect(byId(merged, 'ax-s-10030').role).toBe('button');
  });

  it('AX-015: 只读内容节点（heading/listitem/cell）必须被保留 —— 否则正文整片消失', () => {
    // 事故：lift() 只留 `actions.length > 0` 的节点，于是跨进程帧里的标题/列表/
    // 表格单元被丢掉第二次（第一次是采集端选择器）。某教学平台章节列表就是这样消失的。
    const textTree = {
      id: 'frame-1', role: 'generic', label: 'frame', states: [], actions: [],
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      children: [
        { id: 'axf-1-0', role: 'link', label: '1.1 章节', states: ['focusable'], actions: ['click', 'focus'], bounds: {} },
        { id: 'axf-1-1', role: 'heading', label: '课程介绍', states: ['readonly'], actions: [], bounds: {} },
        { id: 'axf-1-2', role: 'text', label: '本课程共计 4 个任务点。', states: ['readonly'], actions: [], bounds: {} },
      ],
    };
    const merged = mergeFrameTrees(mainTree, [{ key: 'frame-1', label: 'frame', tree: textTree }]);
    const gate = merged.children.find((c) => c.id === 'frame-1');
    const ids = gate.children.map((c) => c.id);
    expect(ids).toContain('axf-1-0');
    expect(ids).toContain('axf-1-1');   // heading 没有 actions，也必须留
    expect(ids).toContain('axf-1-2');   // 纯文本同理
  });

  it('AX-016: 门节点带上绝对 src（树里出现的东西要能直接打开）', () => {
    const subTree = { id: 'frame-2', role: 'generic', label: 'f', children: [] };
    const merged = mergeFrameTrees(mainTree, [{
      key: 'frame-2', label: 'f', src: 'https://course.example.com/app/course/list?x=1', tree: subTree,
    }]);
    const gate = merged.children.find((c) => c.id === 'frame-2');
    expect(gate.src).toBe('https://course.example.com/app/course/list?x=1');
  });
});

describe('filterInteractive() — prune layout-only branches (fix #4)', () => {
  it('FX-001: strips a pure layout-only branch', () => {
    const tree = normalizeAxTree([
      node(1, 'generic', '', { props: [], childIds: [2, 3] }),
      node(2, 'generic', '', { props: [], childIds: [4] }), // layout wrapper
      node(4, 'generic', '', { props: [], childIds: [5] }),
      node(5, 'generic', '', { props: [] }),               // dead leaf inside layout
      node(3, 'button', '确 定', { props: [{ name: 'focusable', value: bool(true) }] }),
    ]);
    const pruned = filterInteractive(tree);
    expect(pruned).toBeTruthy();                            // root kept as wrapper
    expect(byId(pruned, 'ax-3')).toBeTruthy();               // interactive button kept
    expect(byId(pruned, 'ax-1')).toBeTruthy();               // root
    // layout hierarchy collapsed — the dead leaves are gone
    expect(byId(pruned, 'ax-4')).toBeNull();
    expect(byId(pruned, 'ax-5')).toBeNull();
  });

  it('FX-002: keeps a card with multiple links together (no over-pruning)', () => {
    const card = node(1, 'generic', '', { props: [], childIds: [2, 3, 4] });
    const tree = normalizeAxTree([
      card,
      node(2, 'link', '作者', { props: [{ name: 'focusable', value: bool(true) }], childIds: [] }),
      node(3, 'link', '正文', { props: [{ name: 'focusable', value: bool(true) }] }),
      node(4, 'link', '购物', { props: [{ name: 'focusable', value: bool(true) }] }),
    ]);
    const pruned = filterInteractive(tree);
    expect(byId(pruned, 'ax-2').role).toBe('link');
    expect(byId(pruned, 'ax-3').role).toBe('link');
    expect(byId(pruned, 'ax-4').role).toBe('link');
  });

  it('FX-003: returns null when everything is layout-only', () => {
    const tree = normalizeAxTree([node(1, 'generic', '', { props: [], childIds: [2] }), node(2, 'generic', '', { props: [] })]);
    expect(filterInteractive(tree)).toBeNull();
  });
});

describe('liteSnapshot() / diffLite() — incremental read (fix #4)', () => {
  it('LS-001: snapshots only interactive nodes keyed by backendDOMNodeId', () => {
    const raw = [
      node(1, 'generic', '', { props: [], backendDOMNodeId: 9001 }),
      node(2, 'link', '作者', { props: [{ name: 'focusable', value: bool(true) }], backendDOMNodeId: 9002 }),
      node(3, 'button', '确 定', { props: [{ name: 'focusable', value: bool(true) }], backendDOMNodeId: 9003 }),
    ];
    const lite = liteSnapshot(raw);
    expect(lite.has(9001)).toBe(false); // layout-only excluded
    expect(lite.has(9002)).toBe(true);
    expect(lite.has(9003)).toBe(true);
    expect(lite.get(9002).label).toBe('作者');
  });

  it('LS-002: diffLite reports newly revealed vs hidden by backendDOMNodeId', () => {
    const prev = new Map([
      [9002, { id: 'ax-9002', role: 'link', label: '作者' }],
      [9003, { id: 'ax-9003', role: 'button', label: '确 定' }],
    ]);
    const next = new Map([
      [9002, { id: 'ax-9002', role: 'link', label: '作者' }],
      [9004, { id: 'ax-9004', role: 'link', label: '新卡片' }],
    ]);
    const d = diffLite(prev, next);
    expect(d.hidden).toHaveLength(1);
    expect(d.hidden[0].label).toBe('确 定');
    expect(d.revealed).toHaveLength(1);
    expect(d.revealed[0].label).toBe('新卡片');
  });
});
// ---- P2-1：行标题必须留在树里 -------------------------------------------
// B站稿件管理列表每行只剩 `[button] 编辑`，因为标题文本挂在一个被 AX 标为
// ignored 的包裹层（flex 行里的 span）下，整棵子树被丢掉。ignored 是"这层没
// 语义"，不是"这里没内容"。
function ignoredNode(id, role, { childIds = [], name = '' } = {}) {
  return { nodeId: id, ignored: true, role: { value: role }, name: { value: name }, properties: [], childIds };
}

describe('normalizeAxTree() — ignored wrappers must not swallow content (P2-1)', () => {
  it('AX-IGN-1: text under an ignored span is lifted to the list item', () => {
    const raw = [
      node(1, 'list', '', { childIds: [2] }),
      node(2, 'listitem', '', { childIds: [3, 6] }),
      ignoredNode(3, 'generic', { childIds: [4] }),          // <span class="title"> (presentational)
      node(4, 'StaticText', '我用 AI 浏览器发了一篇文章', { childIds: [5] }),
      node(5, 'InlineTextBox', '我用 AI 浏览器发了一篇文章'),
      node(6, 'button', '编辑', { props: [{ name: 'focusable', value: bool(true) }], childIds: [7] }),
      node(7, 'StaticText', '编辑'),
    ];
    const tree = normalizeAxTree(raw);
    const li = byId(tree, 'ax-2'); // default idFor = ax-{nodeId}
    expect(li).toBeTruthy();
    const texts = (li.children || []).map((c) => c.label);
    expect(texts).toContain('我用 AI 浏览器发了一篇文章');
    expect(texts).toContain('编辑');
  });

  it('AX-IGN-2: an ignored root wrapper still yields a real root', () => {
    const raw = [
      ignoredNode(1, 'generic', { childIds: [2] }),
      node(2, 'RootWebArea', '页面', { childIds: [3] }),
      node(3, 'button', '保存', { props: [{ name: 'focusable', value: bool(true) }] }),
    ];
    const tree = normalizeAxTree(raw);
    expect(tree.role).toBe('RootWebArea');
    expect(byId(tree, 'ax-3').label).toBe('保存');
  });

  it('AX-IGN-3: a node reachable through two paths is emitted exactly once', () => {
    // AX 有时把同一个 node 同时挂在 ignored 包裹层和真实父节点下。提升时必须
    // 去重，否则同一段文案会在树里出现两次、id 重复。
    const raw = [
      node(1, 'generic', '', { childIds: [2, 3] }),
      ignoredNode(2, 'generic', { childIds: [4] }),
      node(3, 'generic', '', { childIds: [4] }),
      node(4, 'StaticText', '同一个文本'),
    ];
    const tree = normalizeAxTree(raw);
    const count = (function w(t) { let n = t.label === '同一个文本' ? 1 : 0; for (const c of t.children || []) n += w(c); return n; })(tree);
    expect(count).toBe(1);
  });

  it('AX-IGN-4: modal buttons behind an ignored wrapper are still collected', () => {
    const raw = [
      node(1, 'dialog', '发布弹窗', { props: [{ name: 'modal', value: bool(true) }], childIds: [2] }),
      ignoredNode(2, 'generic', { childIds: [3] }),
      node(3, 'button', '确定发布', { props: [{ name: 'focusable', value: bool(true) }] }),
    ];
    const m = modalsFromAx(raw);
    expect(m).toHaveLength(1);
    expect(m[0].buttons.map((b) => b.text)).toEqual(['确定发布']);
  });
});

describe('filterInteractive() — a pruned row must still say which row it is (P2-1)', () => {
  const rowTree = () => ({
    id: 'root', role: 'generic', label: '', states: ['visible'], actions: [],
    bounds: { x: 0, y: 0, width: 100, height: 100 },
    children: [
      {
        id: 'li-1', role: 'listitem', label: '', states: ['visible'], actions: [], bounds: { x: 0, y: 0, width: 100, height: 40 },
        children: [
          { id: 't-1', role: 'StaticText', label: '第二篇：跨帧编辑器的那些坑', states: [], actions: [], bounds: { x: 0, y: 0, width: 60, height: 20 }, children: [{ id: 'i-1', role: 'InlineTextBox', label: '第二篇：跨帧编辑器的那些坑', states: [], actions: [], bounds: { x: 0, y: 0, width: 60, height: 20 } }] },
          { id: 'b-1', role: 'button', label: '编辑', states: [], actions: ['click', 'focus', 'hover'], bounds: { x: 0, y: 0, width: 30, height: 20 }, children: [{ id: 'b-t', role: 'StaticText', label: '编辑', states: [], actions: [], bounds: { x: 0, y: 0, width: 30, height: 20 } }] },
        ],
      },
    ],
  });

  it('AX-FI-1: pruned listitem keeps the title as its label', () => {
    const out = filterInteractive(rowTree());
    const li = byId(out, 'li-1');
    expect(li).toBeTruthy();
    expect(li.label).toBe('第二篇：跨帧编辑器的那些坑');
    // 纹理节点仍被剪掉（不靠堆节点换信息）
    expect(li.children.map((c) => c.id)).toEqual(['b-1']);
  });

  it('AX-FI-2: an existing label is never overwritten', () => {
    const t = rowTree();
    t.children[0].label = '已有行名';
    const out = filterInteractive(t);
    expect(byId(out, 'li-1').label).toBe('已有行名');
  });

  it('AX-FI-3: non-row roles do not get a synthesized label', () => {
    const t = rowTree();
    t.children[0].role = 'generic';
    const out = filterInteractive(t);
    expect(byId(out, 'li-1').label).toBe('');
  });
});

// ---- P2-2：AX 侧的必填 / 无效态 ------------------------------------------
describe('normalizeAxTree() — states.required / states.invalid (P2-2)', () => {
  it('AX-VS-1: AX required property becomes states.required', () => {
    const raw = [
      node(1, 'textbox', '标题', {
        props: [{ name: 'required', value: bool(true) }, { name: 'editable', value: str('plaintext') }, { name: 'focusable', value: bool(true) }],
      }),
    ];
    const t = normalizeAxTree(raw);
    expect(t.states).toContain('required');
  });

  it('AX-VS-2: AX invalid property becomes states.invalid (and names grammar/spelling)', () => {
    const raw = [
      node(1, 'textbox', '标题', { props: [{ name: 'invalid', value: str('true') }] }),
      node(2, 'textbox', '拼写', { props: [{ name: 'invalid', value: str('spelling') }] }),
      node(3, 'textbox', '正常', { props: [{ name: 'invalid', value: str('false') }] }),
    ];
    const t = normalizeAxTree(raw);
    expect(t.children[0].states).toContain('invalid');
    expect(t.children[1].states).toContain('invalid');
    expect(t.children[1].states).toContain('invalid=spelling');
    expect(t.children[2].states).not.toContain('invalid');
  });
});

// ---------------------------------------------------------------------------
// InlineTextBox 剪枝。
//
// CDP 会按换行/样式把一段 StaticText 切成多个 InlineTextBox。它们是排版产物，
// 不是结构：文字已经在父节点的 name 里。
// 实测 CSDN 长文（2026-10-19）：493 节点里 163 个是它，剪掉后体积 -24%
// （84 420 → 64 054 bytes）、正文字数 5182 一字不差。
// 这条读法现在被 page_coverage 推荐给"要读正文"的调用方，它贵 24% 就是
// 每读一篇文章多花 24% 的 token。
//
// 反面同样要钉住：绝不能"看到角色是 InlineTextBox 就删"。万一某个 StaticText
// 的 name 是空的、文字只挂在 inline box 上，删掉就是丢字 —— 那比省 24% 严重。
// ---------------------------------------------------------------------------
describe('InlineTextBox 剪枝', () => {
  it('AX-017: 文字已被父节点包含的 inline box 被剪掉', () => {
    const raw = [
      node(1, 'paragraph', '', { childIds: [2] }),
      node(2, 'StaticText', '这是一段两行的正文', { childIds: [3, 4] }),
      node(3, 'InlineTextBox', '这是一段'),
      node(4, 'InlineTextBox', '两行的正文'),
    ];
    const t = normalizeAxTree(raw);
    const text = byId(t, 'ax-2');
    expect(text.label).toBe('这是一段两行的正文');
    expect(text.children || []).toEqual([]);
    expect(byId(t, 'ax-3')).toBe(null);
    expect(byId(t, 'ax-4')).toBe(null);
  });

  it('AX-018: 父节点没有这段文字时，inline box 必须保留（宁可多一个节点）', () => {
    const raw = [
      node(1, 'StaticText', '', { childIds: [2] }),
      node(2, 'InlineTextBox', '只在 inline box 上的文字'),
    ];
    const t = normalizeAxTree(raw);
    const text = byId(t, 'ax-1');
    expect(text.label).toBe('');
    expect((text.children || []).map((c) => c.id)).toContain('ax-2');
  });

  it('AX-019: 有子节点的 inline box 不剪（下面可能还挂着东西）', () => {
    const raw = [
      node(1, 'StaticText', '父标签已含子文字', { childIds: [2] }),
      node(2, 'InlineTextBox', '子文字', { childIds: [3] }),
      node(3, 'StaticText', '子文字'),
    ];
    const t = normalizeAxTree(raw);
    expect(byId(t, 'ax-2')).not.toBe(null);
  });

  it('AX-020: 非 InlineTextBox 的纯文本节点一律不动（StaticText 是正文的载体）', () => {
    const raw = [
      node(1, 'paragraph', '整段正文', { childIds: [2] }),
      node(2, 'StaticText', '整段正文'),
    ];
    const t = normalizeAxTree(raw);
    expect(byId(t, 'ax-2')).not.toBe(null);
  });
});
