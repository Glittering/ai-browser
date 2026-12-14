// tests/test_ax_extractor.js — AX read layer (P0) normalization contract.
// Pure Node test: feeds raw CDP Accessibility.AXNode[] (as observed in the
// feasibility probe: contenteditable->generic+editable=richtext, textarea->
// textbox+multiline, div[role=button] fake buttons, position:fixed modal dialog)
// and asserts the AX -> protocol TreeNode mapping + data-ai-id fusion.
import { describe, it, expect } from 'vitest';
import { normalizeAxTree, mergeFrameTrees, modalsFromAx, filterInteractive, liteSnapshot, diffLite, axRead } from '../src/main/axExtractor.js';
import axExtractorDefault from '../src/main/axExtractor.js';
import { mergeFrameTrees as sharedMerge, diffLite as sharedDiff, pruneInteractiveTree } from '../src/shared/tree_observation_ops.js';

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
    // ER-008：header 只来自节点自身的可访问名
    expect(modals[0].header).toBe('发布弹窗');
  });

  // ER-008：可见语义 dialog 即使没有带名字的按钮也必须保留 —— 旧实现
  // `if (buttons.length)` 把"纯提示弹窗"整条丢掉，恰恰漏掉最该让 agent
  // 看见的那类（如"正在同步，请稍候"）。最小形状 {header, buttons}。
  it('AX-008b: visible semantic dialog with zero labelled buttons survives', () => {
    const raw = [
      node(9, 'dialog', '正在同步', { props: [{ name: 'modal', value: bool(true) }, { name: 'visible', value: bool(true) }], childIds: [3] }),
      node(3, 'paragraph', '请勿关闭窗口', { props: [] }),
    ];
    const modals = modalsFromAx(raw);
    expect(modals).toHaveLength(1);
    expect(modals[0]).toEqual({ header: '正在同步', buttons: [] });
  });

  // ER-008：没有可访问名的 dialog → header:null（不从后代散文或按钮文案猜）。
  it('AX-008c: dialog without accessible name reports header:null, not descendant text', () => {
    const raw = [
      node(11, 'dialog', '', { props: [{ name: 'visible', value: bool(true) }], childIds: [4, 5] }),
      node(4, 'paragraph', '看似标题的散文', { props: [] }),
      node(5, 'button', '也看似标题的按钮', { props: [] }),
    ];
    const modals = modalsFromAx(raw);
    expect(modals).toHaveLength(1);
    expect(modals[0].header).toBeNull(); // 绝不用"看似标题的散文"顶替
    expect(modals[0].buttons).toHaveLength(1); // 按钮如实列出
  });

  // ER-008：真实 Chromium 的 getFullAXTree 节点**不带 bounds 字段**、也不发
  // 'visible' 属性（aria-label 的 computedString 名字挂在 name.value 上）。
  // live + 有可访问名 = 可见证据（display:none 子树整个缺席，visibility:hidden
  // 标 ignored）—— 实机 richtext D-25 钉过这个形状。
  it('AX-008d: real-Chromium raw shape (no bounds field) keeps the named dialog', () => {
    const raw = [
      { nodeId: '76', role: { value: 'dialog' }, ignored: false,
        name: { sources: [{ attribute: 'aria-label', attributeValue: { type: 'string', value: '后台同步' }, type: 'attribute', value: { type: 'computedString', value: '后台同步' } }], type: 'computedString', value: '后台同步' },
        properties: [{ name: 'modal', value: { type: 'boolean', value: false } }], childIds: [] },
    ];
    const modals = modalsFromAx(raw);
    expect(modals).toEqual([{ header: '后台同步', buttons: [] }]);
  });

  // ER-008-CORRECTION-01 P1-1：真实 Chromium 的 nameless 语义 dialog ——
  // ignored:false、无 bounds、无 visible property、无可访问名。live（非
  // ignored）本身即可见证据，不许因三缺而丢弃；最小形状 {header:null,buttons:[]}。
  it('AX-008e: real-Chromium nameless dialog (no bounds, no visible, no name) survives as {header:null,buttons:[]}', () => {
    const raw = [
      { nodeId: '77', role: { value: 'dialog' }, ignored: false,
        properties: [{ name: 'modal', value: { type: 'boolean', value: false } }], childIds: [] },
    ];
    const modals = modalsFromAx(raw);
    expect(modals).toEqual([{ header: null, buttons: [] }]);
  });

  // P1-1：无名 dialog 的带名按钮如实列出，header 仍为 null（不从后代猜）。
  it('AX-008f: nameless dialog keeps its named buttons; header stays null', () => {
    const raw = [
      { nodeId: '78', role: { value: 'dialog' }, ignored: false, childIds: ['79'] },
      { nodeId: '79', role: { value: 'button' }, name: { value: '确定' }, properties: [], childIds: [] },
    ];
    const modals = modalsFromAx(raw);
    expect(modals).toEqual([{ header: null, buttons: [{ text: '确定', disabled: false }] }]);
  });

  // P1-1 对照：ignored（隐藏）dialog 不保留 —— 可见性边界是 Chromium 的
  // ignored/live 语义，不是无条件保留所有 role=dialog。
  it('AX-008g: ignored (hidden) dialog is excluded; only the live one is retained', () => {
    const raw = [
      { nodeId: '80', role: { value: 'dialog' }, ignored: true, name: { value: '隐藏弹窗' }, childIds: [] },
      { nodeId: '81', role: { value: 'dialog' }, ignored: false, childIds: [] },
    ];
    const modals = modalsFromAx(raw);
    expect(modals).toEqual([{ header: null, buttons: [] }]);
  });
});

// 这里原本有 3 条测 diffAx() 的用例（AX-009 / 010 / 011），已随 diffAx 一起删除。
// ui.peek 不再用 AX 做差异比较，改用 DOM 语义树（tests/test_tree_diff.js）。
//
// 其中 AX-011 的断言是"非交互的新节点必须被省略"——这条语义正是 peek 看不见
// 自绘菜单的元凶：菜单项在 AX 里是无名的 generic（文字跑到子节点 StaticText 去了），
// 既不满足 interactiveRoles 也不可聚焦，于是被整片滤掉。翻转之后的行为由
// test_tree_diff.js 的 TD-3 守住：自绘的 generic 菜单项必须报出来。

// ER-008：空 AX 节点列表是**成功的空观察**——来源状态 complete、tree:null、
// context 形状与正常 AX 包络一致（session:{} + stats:{layer:'ax'}），不
// 伪装成失败来源。
describe('axRead() — empty raw-node branch', () => {
  it('AX-015: empty AX node list yields complete empty observation with normalized context', async () => {
    const dbg = { sendCommand: async () => ({ nodes: [] }) };
    const res = await axRead(dbg);
    expect(res.tree).toBeNull();
    expect(res.context).toEqual({ modals: [], session: {}, stats: { layer: 'ax' } });
  });

  it('AX-016: enriches real CDP AX nodes with DOM box geometry instead of assuming AXNode.bounds exists', async () => {
    const raw = [{
      nodeId: '1', backendDOMNodeId: 41, ignored: false,
      role: { value: 'button' }, name: { value: '共享文件夹' }, childIds: [], properties: [],
    }];
    const calls = [];
    const dbg = { sendCommand: async (method, params) => {
      calls.push({ method, params });
      if (method === 'Accessibility.getFullAXTree') return { nodes: raw };
      if (method === 'DOM.getBoxModel') return { model: { border: [], content: [10, 20, 110, 20, 110, 60, 10, 60] } };
      return {};
    } };

    const res = await axRead(dbg);

    expect(res.tree).toMatchObject({
      id: 'ax-41', role: 'button', label: '共享文件夹',
      bounds: { x: 10, y: 20, width: 100, height: 40 },
      bounds_status: 'available',
    });
    expect(calls.filter((c) => c.method === 'DOM.getBoxModel')).toEqual([
      { method: 'DOM.getBoxModel', params: { backendNodeId: 41 } },
    ]);
  });

  it('AX-018: ARIA option rows expose the same trusted click/focus actions as the DOM extractor', async () => {
    const raw = [{
      nodeId: '3', backendDOMNodeId: 43, ignored: false,
      role: { value: 'option' }, name: { value: 'docker 存储空间 1' }, childIds: [], properties: [],
    }];
    const dbg = { sendCommand: async (method) => {
      if (method === 'Accessibility.getFullAXTree') return { nodes: raw };
      if (method === 'DOM.getBoxModel') return { model: { border: [10, 20, 110, 20, 110, 60, 10, 60] } };
      return {};
    } };

    const res = await axRead(dbg);

    expect(res.tree).toMatchObject({ role: 'option', actions: ['click', 'focus'] });
  });

  it('AX-017: failed or non-layout DOM geometry stays explicitly unavailable, never guessed', async () => {
    const raw = [{
      nodeId: '2', backendDOMNodeId: 42, ignored: false,
      role: { value: 'button' }, name: { value: '隐藏按钮' }, childIds: [], properties: [],
    }];
    const dbg = { sendCommand: async (method) => {
      if (method === 'Accessibility.getFullAXTree') return { nodes: raw };
      if (method === 'DOM.getBoxModel') throw new Error('not in layout tree');
      return {};
    } };

    const res = await axRead(dbg);

    expect(res.tree).toMatchObject({
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      bounds_status: 'unavailable',
    });
  });
});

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

  it('ER-003-MF-1: 多子帧按 framesInSubtree 顺序挂 gates，且每个 gate 的字段完整', () => {
    const subA = {
      id: 'axf-1-0', role: 'link', label: 'A 章节', states: [], actions: ['click', 'focus'], bounds: {},
    };
    const subB = {
      id: 'axf-2-0', role: 'heading', label: 'B 标题', states: [], actions: [], bounds: {},
    };
    const frames = [
      { key: 'frame-1', label: 'frameA', tree: { id: 'frame-1', role: 'generic', label: 'A', children: [subA, { id: 'a-lay', role: 'generic', label: '', children: [] }] } },
      { key: 'frame-2', label: 'frameB', src: 'https://b.example/', tree: { id: 'frame-2', role: 'generic', label: 'B', children: [subB] } },
    ];
    const merged = mergeFrameTrees(mainTree, frames);
    // 主树 children 顺序：原来的 mainTree.children（一个 textbox），然后是 frame-1 gate，再 frame-2 gate
    const mainChildRoles = merged.children.map((c) => c.role);
    expect(mainChildRoles.slice(-2)).toEqual(['Iframe', 'Iframe']);
    // 每个 gate 字段完整（契约：id、key、role=Iframe、label、states=['visible']、actions=[]、零 bounds、children=lift 结果、可带 src）
    const gate1 = merged.children.find((c) => c.id === 'frame-1');
    const gate2 = merged.children.find((c) => c.id === 'frame-2');
    expect(gate1.role).toBe('Iframe');
    expect(gate1.states).toEqual(['visible']);
    expect(gate1.actions).toEqual([]);
    expect(gate1.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(gate2.src).toBe('https://b.example/');
    // frame-1 里的 layout-only generic 不进 lift；link 进
    expect(gate1.children.map((c) => c.id)).toContain('axf-1-0');
    expect(gate1.children.map((c) => c.id)).not.toContain('a-lay');
    // frame-2 里的 heading（CONTENT_ROLES）即使无 actions 也进 lift
    expect(gate2.children.map((c) => c.id)).toContain('axf-2-0');
  });

  it('ER-003-MF-2: CONTENT_ROLES 全集 — text/heading/listitem/cell/paragraph/term/note 一律保留', () => {
    const roles = ['text', 'heading', 'listitem', 'cell', 'paragraph', 'term', 'note'];
    const leaves = roles.map((r, i) => ({
      id: 'r-' + i, role: r, label: '内容' + i, states: [], actions: [], bounds: {},
    }));
    // 外面套一层 generic 布局包裹层，确保 lift 要穿过去
    const wrapped = {
      id: 'frame-1', role: 'generic', label: 'f', children: [
        { id: 'lay', role: 'generic', label: '', children: leaves },
      ],
    };
    const merged = mergeFrameTrees(mainTree, [{ key: 'frame-1', label: 'f', tree: wrapped }]);
    const gate = merged.children.find((c) => c.id === 'frame-1');
    const liftedRoles = gate.children.map((c) => c.role);
    for (const r of roles) expect(liftedRoles, `role ${r} 必须在 CONTENT_ROLES 里被保留`).toContain(r);
    // 布局 generic 不进 lift
    expect(liftedRoles).not.toContain('generic');
  });

  it('ER-003-MF-3: frames 数组里 null / 缺 tree 的项被静默过滤（不抛、不进结果）', () => {
    const good = { id: 'frame-1', role: 'generic', label: 'g', children: [{ id: 'btn', role: 'button', label: 'x', actions: ['click'], bounds: {} }] };
    const merged = mergeFrameTrees(mainTree, [null, { key: 'frame-1', label: 'g', tree: good }, { key: 'frame-bad', label: 'no-tree' }, undefined]);
    const gates = merged.children.filter((c) => c.role === 'Iframe');
    expect(gates).toHaveLength(1);
    expect(gates[0].id).toBe('frame-1');
  });
});

describe('AX volatile-region markers', () => {
  it('AX-VOL-1: roledescription=carousel marks descendants through ignored wrappers', () => {
    const ignored = node(41, 'generic', '', { props: [], childIds: [42] });
    ignored.ignored = true;
    const raw = [
      node(40, 'generic', 'Slides', { props: [{ name: 'roledescription', value: str('carousel') }], childIds: [41] }),
      ignored,
      node(42, 'button', 'Slide action', { props: [{ name: 'focusable', value: bool(true) }] }),
      node(43, 'button', 'Continue', { props: [{ name: 'focusable', value: bool(true) }] }),
    ];
    const tree = normalizeAxTree(raw);
    expect(byId(tree, 'ax-40')?.volatile).toBe(true);
    expect(byId(tree, 'ax-42')?.volatile).toBe(true);
    expect(byId(tree, 'ax-43')?.volatile).toBeUndefined();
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

  it('ER-003-DL-1: diffLite 空 / null / 不变 Map 返回空 revealed / 空 hidden', () => {
    const empty = new Map();
    expect(diffLite(empty, empty).revealed).toEqual([]);
    expect(diffLite(empty, empty).hidden).toEqual([]);
    expect(diffLite(null, null).revealed).toEqual([]);
    expect(diffLite(null, null).hidden).toEqual([]);
    expect(diffLite(null, empty).revealed).toEqual([]);
    expect(diffLite(empty, null).hidden).toEqual([]);
    // 完全相同的 Map —— 没有 revealed，也没有 hidden
    const m = new Map([[1, { label: 'a' }], [2, { label: 'b' }]]);
    expect(diffLite(m, m).revealed).toEqual([]);
    expect(diffLite(m, m).hidden).toEqual([]);
  });

  it('ER-003-DL-2: revealed / hidden 迭代顺序严格跟随源 Map 的插入顺序（契约）', () => {
    // newLite 插入顺序：901 → 902 → 903（这三个 key 在 prev 里都不存在）
    const next = new Map();
    next.set(901, { id: 'ax-901', role: 'link', label: 'first-new' });
    next.set(902, { id: 'ax-902', role: 'link', label: 'second-new' });
    next.set(903, { id: 'ax-903', role: 'link', label: 'third-new' });
    // prev 插入顺序：910 → 911（这两个 key 在 next 里都不存在）
    const prev = new Map();
    prev.set(910, { id: 'ax-910', role: 'link', label: 'hidden-first' });
    prev.set(911, { id: 'ax-911', role: 'link', label: 'hidden-second' });
    const d = diffLite(prev, next);
    // revealed 必须按 next 的插入顺序：901 → 902 → 903
    expect(d.revealed.map((n) => n.label)).toEqual(['first-new', 'second-new', 'third-new']);
    // hidden 必须按 prev 的插入顺序：910 → 911
    expect(d.hidden.map((n) => n.label)).toEqual(['hidden-first', 'hidden-second']);
  });
});

// ---- ER-004: 兼容性 re-export — axExtractor 的 named + default + shared 三条路径
// 必须指向同一个纯函数引用。这是拆层之后的安全网：如果有人不小心改了
// axExtractor 的 re-export 声明（比如重新写了一份函数体），这里会立即红。
describe('ER-004 compatibility: shared re-exports', () => {
  it('axExtractor named import === shared tree_observation_ops import', () => {
    expect(mergeFrameTrees).toBe(sharedMerge);
    expect(diffLite).toBe(sharedDiff);
  });

  it('axExtractor default object entries === shared imports', () => {
    expect(axExtractorDefault.mergeFrameTrees).toBe(sharedMerge);
    expect(axExtractorDefault.diffLite).toBe(sharedDiff);
    // named 与 default object 条目也必须指向同一个引用
    expect(axExtractorDefault.mergeFrameTrees).toBe(mergeFrameTrees);
    expect(axExtractorDefault.diffLite).toBe(diffLite);
  });

  it('shared mergeFrameTrees 对代表性 fixture 输出与 legacy 路径一致', () => {
    const mainTree = { id: 'main', role: 'RootWebArea', label: '', children: [
      { id: 'btn-main', role: 'button', label: '主页按钮', actions: ['click'], bounds: {} },
    ] };
    const frameTree = {
      id: 'sub', role: 'generic', label: '', children: [
        { id: 'btn', role: 'button', label: '确定', actions: ['click'], bounds: {} },
        { id: 'txt', role: 'text', label: '说明文字', bounds: {} },
      ],
    };
    const frames = [{ key: 'frame-1', label: '子', tree: frameTree }];
    const sharedResult = sharedMerge(mainTree, frames);
    const legacyResult = mergeFrameTrees(mainTree, frames);
    expect(sharedResult).toEqual(legacyResult);
    // mainTree 有 children，走 append 分支：原 children + gate
    expect(sharedResult.children).toHaveLength(2);
    // 最后一个 child 是 gate
    const gate = sharedResult.children[1];
    expect(gate.id).toBe('frame-1');
    expect(gate.role).toBe('Iframe');
    // lift 之后 gate.children 包含 button 和 text（都不是 generic）
    const gateChildren = gate.children.map((c) => c.role);
    expect(gateChildren).toContain('button');
    expect(gateChildren).toContain('text');
  });

  it('shared diffLite 对代表性 Map 对与 legacy 路径输出一致', () => {
    const prev = new Map([[1, { id: 'ax-1', label: 'old' }]]);
    const next = new Map([
      [2, { id: 'ax-2', label: 'new' }],
      [3, { id: 'ax-3', label: 'keep' }],
    ]);
    expect(sharedDiff(prev, next)).toEqual(diffLite(prev, next));
    expect(sharedDiff(prev, next).revealed.map((n) => n.id)).toEqual(['ax-2', 'ax-3']);
    expect(sharedDiff(prev, next).hidden.map((n) => n.id)).toEqual(['ax-1']);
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

  it('ER-003-FI-1: AX-shaped listitem 的 row label 上限严格为 120 字符（MAX_ROW_LABEL 契约）', () => {
    const long = 'A'.repeat(200); // 远超 120
    const t = () => ({
      id: 'root', role: 'generic', label: '', states: ['visible'], actions: [],
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      children: [
        {
          id: 'li-1', role: 'listitem', label: '', states: ['visible'], actions: [], bounds: { x: 0, y: 0, width: 100, height: 40 },
          children: [
            { id: 't-1', role: 'StaticText', label: long, states: [], actions: [], bounds: {}, children: [{ id: 'b-1', role: 'button', label: '编辑', states: [], actions: ['click'], bounds: {} }] },
          ],
        },
      ],
    });
    const out = filterInteractive(t());
    const li = byId(out, 'li-1');
    expect(li.label.length, 'MAX_ROW_LABEL=120 必须严格截断').toBeLessThanOrEqual(120);
    expect(li.label, '截断后必须是前 120 个字符').toBe(long.slice(0, 120));
  });

  it('ER-003-FI-2: AX-shaped fixture（role 大小写精确匹配 StaticText/InlineTextBox）触发 row label 合成', () => {
    const t = () => ({
      id: 'root', role: 'generic', label: '', states: ['visible'], actions: [],
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      children: [
        {
          id: 'li-1', role: 'listitem', label: '', states: ['visible'], actions: [], bounds: { x: 0, y: 0, width: 100, height: 40 },
          children: [
            { id: 't-1', role: 'StaticText', label: 'AX 静态文本', states: [], actions: [], bounds: {}, children: [] },
            { id: 'b-1', role: 'button', label: '编辑', states: [], actions: ['click'], bounds: {} },
          ],
        },
      ],
    });
    const out = filterInteractive(t());
    expect(byId(out, 'li-1').label, 'AX-shaped StaticText 必须被 firstTextOf 命中').toBe('AX 静态文本');
  });

  it('ER-003-FI-3: DOM-shaped fixture（role 小写 statictext）不触发 row label 合成 —— 当前行为，不是 bug', () => {
    // DOM extractor 会把 ARIA role 转小写；firstTextOf 用严格 `role === 'StaticText'` 比较，
    // 所以 DOM-shaped 树上的 'statictext' 永远命不中，row label 就不合成。这条测试冻结这个差异，
    // 并明确：**DOM 与 AX 的 row label 行为当前不等价**，结构化工序不许静默统一它们。
    const t = () => ({
      id: 'root', role: 'generic', label: '', states: ['visible'], actions: [],
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      children: [
        {
          id: 'li-1', role: 'listitem', label: '', states: ['visible'], actions: [], bounds: { x: 0, y: 0, width: 100, height: 40 },
          children: [
            // DOM-shaped: extractor 会把 AX role 小写；这里手工模拟
            { id: 't-1', role: 'statictext', label: 'DOM 小写文本', states: [], actions: [], bounds: {}, children: [] },
            { id: 'b-1', role: 'button', label: '编辑', states: [], actions: ['click'], bounds: {} },
          ],
        },
      ],
    });
    const out = filterInteractive(t());
    expect(byId(out, 'li-1').label, 'DOM 小写 role 不触发合成 —— 当前行为').toBe('');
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

// ===========================================================================
// ER-005 — Neutral interactive pruning shared helper + AX wrapper.
// pruneInteractiveTree(tree, rowLabelResolver=null) lives in shared, owns the
// neutral traversal + resolver timing + root/leaf identity rules (see
// tasks/ER-005-DESIGN.md §8). filterInteractive is now a compatibility
// wrapper that pipes resolveAxRowLabel (AX-only policy) into it.
// ===========================================================================
describe('ER-005 pruneInteractiveTree() — neutral helper', () => {
  const blank = (id, children = []) => ({
    id, role: 'generic', label: '', states: ['visible'], actions: [], bounds: { x: 0, y: 0, width: 100, height: 100 }, children,
  });
  const button = (id, label = '确定') => ({
    id, role: 'button', label, states: [], actions: ['click'], bounds: {}, children: [],
  });

  it('ER-005-NULL-1: null input returns null EXACTLY, resolver not called', () => {
    let called = false;
    const spy = () => { called = true; return 'x'; };
    expect(pruneInteractiveTree(null, spy)).toBeNull();
    expect(called).toBe(false);
  });

  it('ER-005-NULL-2: undefined input returns undefined EXACTLY, resolver not called', () => {
    let called = false;
    const spy = () => { called = true; return 'x'; };
    expect(pruneInteractiveTree(undefined, spy)).toBeUndefined();
    expect(called).toBe(false);
  });

  it('ER-005-ROOT-1: root wrapper preserved; resolver NEVER called for root', () => {
    // Root is generic (has no label, no retained children of its own — only its layout
    // child is kept because of interactive descendant). The resolver WILL fire for the
    // eligible child 'layout' (it has retained child, falsy label) — but must NOT fire
    // for the root itself.
    const calledFor = [];
    const spy = (n) => { calledFor.push(n.id); return 'X'; };
    const t = blank('root', [blank('layout', [button('b1')])]);
    const out = pruneInteractiveTree(t, spy);
    expect(out).not.toBeNull();
    expect(calledFor).not.toContain('root');
    // child 'layout' IS eligible (kids nonempty, label falsy)
    expect(calledFor).toContain('layout');
  });

  it('ER-005-NEUTRAL-1: no resolver removes layout-only branches, keeps interactive descendants', () => {
    const t = blank('root', [
      blank('layout-a', [blank('layout-b', [button('b1')])]),
      blank('layout-c', [button('b2'), blank('leaf-layout')]),
      blank('dead', [blank('dead2', [])]),
    ]);
    const out = pruneInteractiveTree(t);
    expect(out.id).toBe('root');
    // dead/layout-branch dropped; layout-a/layout-c remain because they have kept descendants
    const outIds = (out.children || []).map((c) => c.id);
    expect(outIds).toContain('layout-a');
    expect(outIds).toContain('layout-c');
    expect(outIds).not.toContain('dead');
    // interactive leaves present in clone output
    const allIds = [];
    (function w(n) { if (!n) return; allIds.push(n.id); (n.children || []).forEach(w); })(out);
    expect(allIds).toContain('b1');
    expect(allIds).toContain('b2');
  });

  it('ER-005-NEUTRAL-2: no resolver → NO AX row label synthesized even with StaticText desc', () => {
    // AX-shaped StaticText descendants present, but no resolver supplied. The
    // shared helper must not invent any label source of its own.
    const t = blank('root', [{
      id: 'li-1', role: 'listitem', label: '', states: ['visible'], actions: [], bounds: {},
      children: [
        { id: 'st-1', role: 'StaticText', label: '标题文字', states: [], actions: [], bounds: {}, children: [] },
        button('b1'),
      ],
    }]);
    const out = pruneInteractiveTree(t);
    const li = byId(out, 'li-1');
    expect(li.label, 'neutral helper must not AX-synthesize').toBe('');
  });

  it('ER-005-SPY-1: callback receives ORIGINAL pre-prune node reference AFTER retained children computed', () => {
    // Two contract points:
    //   a) resolver sees t directly (not cloned node, not one whose children were swapped)
    //   b) clone returned to caller has only retained children, while resolver still sees original subtree
    const seen = [];
    const spy = (n) => { seen.push({ n, origIds: (n.children || []).map((c) => c.id) }); return 'ROW'; };
    const t = blank('root', [{
      id: 'li-1', role: 'listitem', label: '', states: [], actions: [], bounds: {},
      children: [
        { id: 'dead-layout', role: 'generic', label: '', states: [], actions: [], bounds: {}, children: [] },
        // StaticText is NOT interactive → neutral prune DROPS it (no retained descendants, not interactive)
        // Resolver still SEES it via original t — that's the timing contract.
        { id: 'st-1', role: 'StaticText', label: '标题文字', states: [], actions: [], bounds: {}, children: [] },
        button('b1'),
      ],
    }]);
    const out = pruneInteractiveTree(t, spy);
    expect(seen.length).toBe(1);
    expect(seen[0].n.id).toBe('li-1');
    // Resolver saw ORIGINAL children including dead-layout + st-1
    expect(seen[0].origIds).toContain('dead-layout');
    expect(seen[0].origIds).toContain('st-1');
    // Clone output has ONLY retained children (st-1 and dead-layout dropped by neutral prune)
    const liClone = byId(out, 'li-1');
    const cloneChildIds = (liClone.children || []).map((c) => c.id);
    expect(cloneChildIds).not.toContain('dead-layout');
    expect(cloneChildIds).not.toContain('st-1');
    expect(cloneChildIds).toContain('b1');
  });

  it('ER-005-SPY-2: existing truthy label suppresses resolver call', () => {
    let called = 0;
    const spy = () => { called++; return 'X'; };
    const t = blank('root', [{
      id: 'li-1', role: 'listitem', label: '已有标题', states: ['visible'], actions: [], bounds: {},
      children: [button('b1')],
    }]);
    pruneInteractiveTree(t, spy);
    expect(called).toBe(0);
  });

  it('ER-005-SPY-3: interactive leaf with no retained children returns SAME original ref, resolver NOT called', () => {
    let called = 0;
    const spy = () => { called++; return 'X'; };
    const leaf = { id: 'b1', role: 'button', label: '编辑', states: [], actions: ['click'], bounds: {}, children: [] };
    const t = blank('root', [leaf]);
    const out = pruneInteractiveTree(t, spy);
    const b = (out.children || [])[0];
    expect(b).toBe(leaf); // same object reference
    expect(called).toBe(0);
  });

  it('ER-005-SPY-4: dropped non-interactive leaf → resolver NOT called', () => {
    let called = 0;
    const spy = () => { called++; return 'X'; };
    const t = blank('root', [blank('dead')]);
    const out = pruneInteractiveTree(t, spy);
    // All children dropped → root itself non-interactive → entire tree is null
    expect(out).toBeNull();
    expect(called).toBe(0);
  });

  it('ER-005-SPY-5: resolver only fires under neutral gates (resolver-exists / retained-children / label-falsy)', () => {
    const calledFor = [];
    const spy = (n) => { calledFor.push(n.id); return 'X'; };
    const t = blank('root', [
      // li-1: row role, no label, has retained button child → fires
      { id: 'li-1', role: 'listitem', label: '', states: [], actions: [], bounds: {}, children: [button('b1')] },
      // btn-1: button, no label, interactive leaf with NO retained children → NOT fired (spy-3 gate)
      button('btn-1', 'Go'),
    ]);
    pruneInteractiveTree(t, spy);
    expect(calledFor).toContain('li-1');
    expect(calledFor).not.toContain('root');
    expect(calledFor).not.toContain('btn-1');
  });

  it('ER-005-ASSIGN-1: truthy resolver return → verbatim assign to clone.label; falsy → no assign', () => {
    const t = blank('root', [{
      id: 'li-1', role: 'listitem', label: '', states: [], actions: [], bounds: {}, children: [button('b1')],
    }, {
      id: 'li-2', role: 'listitem', label: '', states: [], actions: [], bounds: {}, children: [button('b2')],
    }, {
      id: 'li-3', role: 'listitem', label: '', states: [], actions: [], bounds: {}, children: [button('b3')],
    }]);
    const spy = (n) => (n.id === 'li-1' ? 'ROW-LABEL' : n.id === 'li-2' ? '' : n.id === 'li-3' ? null : undefined);
    const out = pruneInteractiveTree(t, spy);
    expect(byId(out, 'li-1').label).toBe('ROW-LABEL');
    expect(byId(out, 'li-2').label).toBe('');
    expect(byId(out, 'li-3').label).toBe('');
  });

  it('ER-005-ASSIGN-2: shared helper does NOT trim or truncate — resolver owns trim/120-cap', () => {
    const tooLong = 'x'.repeat(200) + '\n  '; // 200 chars + whitespace
    const spy = () => tooLong; // deliberately untrimmed, un-capped
    const t = blank('root', [{
      id: 'li-1', role: 'listitem', label: '', states: [], actions: [], bounds: {}, children: [button('b1')],
    }]);
    const out = pruneInteractiveTree(t, spy);
    // 200 chars plus whitespace — shared must assign EXACTLY what resolver returns
    expect(byId(out, 'li-1').label).toBe(tooLong);
    expect(byId(out, 'li-1').label.length).toBe(200 + 3);
  });

  it('ER-005-ROOTNULL-1: root has no children and root is non-interactive → null (resolver not applicable to root)', () => {
    const t = blank('root', []);
    expect(pruneInteractiveTree(t)).toBeNull();
  });

  it('ER-005-ROOTNULL-2: root itself interactive → returned clone with empty children (not original ref)', () => {
    const t = { id: 'root', role: 'button', label: '', states: [], actions: ['click'], bounds: {}, children: [] };
    const out = pruneInteractiveTree(t);
    // Root is ALWAYS cloned — the helper never returns the original root object.
    // Clone has empty children array. Root wrapper is interactive so it's returned, not null.
    expect(out).not.toBeNull();
    expect(out).not.toBe(t); // clone, not same ref
    expect((out.children || []).length).toBe(0);
    expect(out.role).toBe('button');
  });

  it('ER-005-IMPURE-1: shared helper executable code contains no AX vocabulary (comments excluded)', () => {
    // Read source, strip //... and /*...*/ comments, then check executable lines
    // for AX vocabulary leakage. Comments may mention these names to explain
    // boundaries — only the CODE must be free of them.
    const fs = require('node:fs');
    let src = fs.readFileSync('src/shared/tree_observation_ops.js', 'utf8');
    src = src
      .replace(/\/\*[\s\S]*?\*\//g, '')   // block comments
      .replace(/\/\/[^\n]*/g, '');         // line comments
    const banned = ['ROW_ROLES', 'StaticText', 'InlineTextBox', 'MAX_ROW_LABEL'];
    for (const word of banned) {
      expect(src.includes(word), `shared module EXECUTABLE code must not mention ${word}`).toBe(false);
    }
  });
});

describe('ER-005 filterInteractive() — AX compatibility wrapper (behavior regression)', () => {
  it('ER-005-WRAP-NULL: filterInteractive(null) remains null', () => {
    expect(filterInteractive(null)).toBeNull();
  });

  it('ER-005-WRAP-UNDEF: filterInteractive(undefined) remains undefined', () => {
    expect(filterInteractive(undefined)).toBeUndefined();
  });

  it('ER-005-WRAP-IDENT: named filterInteractive export === axExtractorDefault.filterInteractive (same ref)', () => {
    expect(filterInteractive).toBe(axExtractorDefault.filterInteractive);
    expect(typeof filterInteractive).toBe('function');
  });

  // Re-run the frozen AX row-policy tests through the wrapper to prove the
  // AX resolver policy still behaves exactly as before. These tests already
  // existed before ER-005 — the implementation must not regress them.
  it('ER-005-WRAP-1: AX row label still synthesized via wrapper when StaticText desc exists', () => {
    const t = {
      id: 'root', role: 'generic', label: '', states: ['visible'], actions: [],
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      children: [{
        id: 'li-1', role: 'listitem', label: '', states: ['visible'], actions: [], bounds: {},
        children: [
          { id: 'st-1', role: 'StaticText', label: 'B站稿件标题', states: [], actions: [], bounds: {}, children: [] },
          { id: 'b-1', role: 'button', label: '编辑', states: [], actions: ['click'], bounds: {}, children: [] },
        ],
      }],
    };
    const out = filterInteractive(t);
    expect(byId(out, 'li-1').label).toBe('B站稿件标题');
  });

  it('ER-005-WRAP-2: wrapper trims whitespace and enforces 120-char cap (AX-only policy)', () => {
    const longLabel = '  ' + 'x'.repeat(140) + '  \n';
    const t = {
      id: 'root', role: 'generic', label: '', states: ['visible'], actions: [], bounds: {},
      children: [{
        id: 'li-1', role: 'listitem', label: '', states: [], actions: [], bounds: {},
        children: [
          { id: 'st-1', role: 'StaticText', label: longLabel, states: [], actions: [], bounds: {}, children: [] },
          { id: 'b-1', role: 'button', label: 'Go', states: [], actions: ['click'], bounds: {}, children: [] },
        ],
      }],
    };
    const out = filterInteractive(t);
    const lbl = byId(out, 'li-1').label;
    expect(lbl.length).toBe(120);
    expect(lbl).not.toMatch(/^\s|\s$/);
  });

  it('ER-005-WRAP-3: DOM-shaped fixture (lowercase role statictext) still NOT synthesized — wrapper preserves AX exact-role gate', () => {
    const t = {
      id: 'root', role: 'generic', label: '', states: ['visible'], actions: [], bounds: {},
      children: [{
        id: 'li-1', role: 'listitem', label: '', states: [], actions: [], bounds: {},
        children: [
          { id: 't-1', role: 'statictext', label: 'DOM 小写文本', states: [], actions: [], bounds: {}, children: [] },
          { id: 'b-1', role: 'button', label: '编辑', states: [], actions: ['click'], bounds: {}, children: [] },
        ],
      }],
    };
    const out = filterInteractive(t);
    expect(byId(out, 'li-1').label).toBe('');
  });
});

// ===========================================================================
// ER-006 — AX normalizer invocation-local state（嵌套重入 / 异常传播）。
//
// 嵌套调用必须从 caller 回调（idFor / readValue）内部同步发起：顺序地先后
// 调两次 normalizeAxTree 不足以证明隔离 —— 旧实现的模块级 scratch 在顺序调用
// 下也能撑过去。ER-006-IDFOR-1 / RV-1 / XOP-1 在 pre-ER-006（模块级
// nodeStore/seenNodes/editables/readValue）实现上必然失败：内层调用覆写外层
// 状态并在成功返回时把四件套清空为 null，外层 resume 后 prop(null)/get(null)
// 直接抛 TypeError（tasks/ER-006-DESIGN.md §3）。
// ===========================================================================
describe('ER-006 normalizeAxTree() — invocation-local state (nested re-entry)', () => {
  it('ER-006-IDFOR-1: idFor 回调内嵌套 normalizeAxTree，内外两棵树互不污染', () => {
    // 内外 raw 节点 ID 不相交（1..3 vs 201..202），id 前缀 out-/in- 截然不同，
    // 排除"碰巧相等"的空断言。
    const innerRaw = [
      node(201, 'button', '内层按钮', { props: [{ name: 'focusable', value: bool(true) }], childIds: [202] }),
      node(202, 'StaticText', '内层文本'),
    ];
    let innerRuns = 0;
    let innerTree = null;
    const outerRaw = [
      node(1, 'generic', '', { childIds: [2, 3] }),
      node(2, 'button', '外层按钮', { props: [{ name: 'focusable', value: bool(true) }] }),
      node(3, 'textbox', '外层输入', { props: [{ name: 'editable', value: str('plaintext') }], value: '外层值' }),
    ];
    const outerIds = [];
    const outerTree = normalizeAxTree(outerRaw, {
      idFor: (n) => {
        if (innerRuns === 0) {
          innerRuns++;
          innerTree = normalizeAxTree(innerRaw, { idFor: (m) => 'in-' + m.nodeId });
        }
        const id = 'out-' + n.nodeId;
        outerIds.push(id);
        return id;
      },
    });
    // 嵌套调用恰好一次，且内层结果独立正确
    expect(innerRuns).toBe(1);
    expect(innerTree.id).toBe('in-201');
    expect(innerTree.role).toBe('button');
    expect(innerTree.label).toBe('内层按钮');
    expect(innerTree.states).toContain('focusable');
    expect(byId(innerTree, 'in-202').role).toBe('StaticText');
    expect(byId(innerTree, 'in-202').label).toBe('内层文本');
    // 外层结果独立正确：id 调用顺序、角色、状态、后代、值全部完好
    expect(outerIds).toEqual(['out-1', 'out-2', 'out-3']);
    expect(outerTree.id).toBe('out-1');
    const btn = byId(outerTree, 'out-2');
    expect(btn.role).toBe('button');
    expect(btn.label).toBe('外层按钮');
    expect(btn.states).toContain('focusable');
    expect(btn.actions).toContain('click');
    const tb = byId(outerTree, 'out-3');
    expect(tb.role).toBe('textbox');
    expect(tb.editor_type).toBe('textbox');
    expect(tb.value).toBe('外层值');
  });

  it('ER-006-RV-1: readValue 回调内嵌套 normalizeAxTree，外层回填值与树结构完好', () => {
    // 外层 textbox 的 AX value 为空串 —— 命中现有 readValue 触发条件
    // （textbox/combobox/listbox/searchbox 且 value 缺失），钩子必然被调用。
    const innerRaw = [
      node(301, 'textbox', '内层输入', { props: [{ name: 'editable', value: str('plaintext') }], value: '内层值' }),
    ];
    let innerRuns = 0;
    let innerTree = null;
    const outerRaw = [
      node(1, 'textbox', '外层输入', { props: [{ name: 'editable', value: str('plaintext') }], value: '' }),
      node(2, 'button', '外层按钮', { props: [{ name: 'focusable', value: bool(true) }] }),
    ];
    const outerTree = normalizeAxTree(outerRaw, {
      readValue: (n) => {
        if (innerRuns === 0) {
          innerRuns++;
          innerTree = normalizeAxTree(innerRaw, { idFor: (m) => 'in-' + m.nodeId });
        }
        return '外层回填值-' + n.nodeId;
      },
    });
    expect(innerRuns).toBe(1);
    expect(innerTree.id).toBe('in-301');
    expect(innerTree.role).toBe('textbox');
    expect(innerTree.value).toBe('内层值');
    const tb = byId(outerTree, 'ax-1');
    expect(tb.role).toBe('textbox');
    expect(tb.value).toBe('外层回填值-1');
    expect(byId(outerTree, 'ax-2').role).toBe('button');
    expect(byId(outerTree, 'ax-2').label).toBe('外层按钮');
  });

  it('ER-006-XOP-1: readValue 回调内调用 modalsFromAx，弹窗输出与外层 pass 互不干扰', () => {
    // axRead 现实形态的回调钩子（readValue），从里面发起跨操作嵌套：
    // modalsFromAx 必须用自己的局部 Map，而不是清掉外层 normalizer 的索引。
    const modalRaw = [
      node(11, 'dialog', '独立弹窗', { props: [{ name: 'modal', value: bool(true) }], childIds: [12] }),
      node(12, 'button', '弹窗按钮', { props: [{ name: 'focusable', value: bool(true) }] }),
    ];
    let modalRuns = 0;
    let modals = null;
    const outerRaw = [
      node(1, 'textbox', '外层输入', { props: [{ name: 'editable', value: str('plaintext') }], value: '' }),
      node(2, 'button', '外层按钮', { props: [{ name: 'focusable', value: bool(true) }] }),
    ];
    const outerTree = normalizeAxTree(outerRaw, {
      readValue: (n) => {
        if (modalRuns === 0) {
          modalRuns++;
          modals = modalsFromAx(modalRaw);
        }
        return '外层回填值';
      },
    });
    expect(modalRuns).toBe(1);
    expect(modals).toHaveLength(1);
    expect(modals[0].buttons.map((b) => b.text)).toEqual(['弹窗按钮']);
    expect(modals[0].buttons[0].disabled).toBe(false);
    expect(byId(outerTree, 'ax-1').value).toBe('外层回填值');
    expect(byId(outerTree, 'ax-2').role).toBe('button');
    expect(byId(outerTree, 'ax-2').label).toBe('外层按钮');
  });

  it('ER-006-ERR-1: 回调抛出的哨兵错误原样传播（不包裹/不重试），随后独立调用干净启动', () => {
    const sentinel = new Error('ER-006 sentinel');
    const raw = [
      node(1, 'textbox', '输入', { props: [{ name: 'editable', value: str('plaintext') }], value: '' }),
    ];
    let caught = null;
    try {
      normalizeAxTree(raw, { readValue: () => { throw sentinel; } });
    } catch (e) { caught = e; }
    // 同一个错误实例原样冒出 —— 无 catch/wrap/retry/suppress/coerce
    expect(caught).toBe(sentinel);
    // 紧接着的独立 normalization 必须成功且输出自己的期望结果
    // （无跨调用 scratch 残留）
    const next = normalizeAxTree([
      node(2, 'button', '后续按钮', { props: [{ name: 'focusable', value: bool(true) }] }),
      node(3, 'textbox', '后续输入', { props: [{ name: 'editable', value: str('plaintext') }], value: '后续值' }),
    ]);
    expect(byId(next, 'ax-2').role).toBe('button');
    expect(byId(next, 'ax-2').label).toBe('后续按钮');
    expect(byId(next, 'ax-3').role).toBe('textbox');
    expect(byId(next, 'ax-3').value).toBe('后续值');
  });

  it('ER-006-THIS-1: readValue 以裸标识符调用，严格模式 receiver this === undefined', () => {
    // 回调必须是普通函数（非箭头）才有自己的 this：ES module 严格模式下，
    // 裸标识符调用 readValue(node) 的 this 是 undefined；成员调用
    // ctx.readValue(node) 会把 ctx（含 nodeStore/seenNodes 等内部 scratch）
    // 暴露为 this —— 那是回调 receiver 契约回归，本测试对此必然失败。
    const raw = [
      node(1, 'textbox', '输入', { props: [{ name: 'editable', value: str('plaintext') }], value: '' }),
    ];
    let calls = 0;
    let seenThis;
    let seenNodeId = null;
    const tree = normalizeAxTree(raw, {
      readValue: function callback(n) {
        calls++;
        seenThis = this;
        seenNodeId = n.nodeId;
        return '回填值';
      },
    });
    // 恰好一次、参数是外层 textbox 节点、this 严格为 undefined、返回值回填生效
    expect(calls).toBe(1);
    expect(seenNodeId).toBe(1);
    expect(seenThis).toBeUndefined();
    expect(byId(tree, 'ax-1').value).toBe('回填值');
  });
});

// ---------------------------------------------------------------------------
// ER-010A — ensureHandles 的确定性命令契约（假 debugger，零 Electron）。
// 证明：精确命令序列/顺序/条数、跳过分支（ignored / 无 backend / 非交互 /
// resolve 失败 / 缺 objectId）、stamp 原始返回值（set/same/keep/nonel ——
// out.kept 把 keep 和 nonel 合在一起，必须保留原始值才能区分）。
// ---------------------------------------------------------------------------
describe('ER-010A ensureHandles command contract (deterministic fake debugger)', () => {
  // 造一个假 dbg：记录每次 sendCommand 的 (method, params)，按方法编程式应答。
  function er10FakeDbg({ nodes = [], resolve = {}, stamp = {} } = {}) {
    const commands = [];
    const dbg = {
      commands,
      sendCommand: async (method, params) => {
        commands.push({ method, params });
        let res;
        switch (method) {
          case 'Accessibility.enable': res = {}; break;
          case 'Accessibility.getFullAXTree': res = { nodes }; break;
          case 'DOM.getDocument': res = { root: { nodeId: 1, children: [] } }; break;
          case 'DOM.resolveNode': {
            const cfg = resolve[params.backendNodeId];
            if (cfg === 'throw') throw new Error('No node with given backendNodeId (cross-origin/OOPIF)');
            if (cfg === 'noobject') res = { object: {} };
            else res = { object: { objectId: 'obj-' + params.backendNodeId } };
            break;
          }
          case 'Runtime.callFunctionOn': {
            const v = stamp[params.objectId];
            if (v === 'throw') throw new Error('stamp failed');
            res = { result: { value: v } };
            break;
          }
          default: throw new Error('unexpected method: ' + method);
        }
        commands[commands.length - 1].result = res;
        return res;
      },
    };
    return dbg;
  }
  // 交互节点：role=button + focusable（isInteractiveNode 的 OR 判据必中）。
  const btn = (id, name) => node(id, 'button', name, { props: [{ name: 'focusable', value: bool(true) }] });
  // 无 backend 的交互节点（AX-only）。
  const btnNoBackend = (id, name) => ({ ...node(id, 'button', name, { props: [{ name: 'focusable', value: bool(true) }] }), backendDOMNodeId: null });

  it('ER10A-AX-1 两个交互节点：精确命令序列 = enable, getFullAXTree, getDocument, (resolveNode, callFunctionOn)×N', async () => {
    const dbg = er10FakeDbg({ nodes: [btn(1, 'OK'), btn(2, 'Cancel')], stamp: { 'obj-10001': 'set', 'obj-10002': 'set' } });
    const out = await axExtractorDefault.ensureHandles(dbg);
    expect(out).toEqual({ set: 2, same: 0, kept: 0, skipped: 0, handled: 2 });
    expect(dbg.commands.map((c) => c.method)).toEqual([
      'Accessibility.enable',
      'Accessibility.getFullAXTree',
      'DOM.getDocument',
      'DOM.resolveNode', 'Runtime.callFunctionOn',
      'DOM.resolveNode', 'Runtime.callFunctionOn',
    ]);
    // 顺序与参数：resolveNode 按节点顺序、按各自 backendNodeId
    expect(dbg.commands[3].params).toEqual({ backendNodeId: 10001 });
    expect(dbg.commands[5].params).toEqual({ backendNodeId: 10002 });
    expect(dbg.commands[4].params.objectId).toBe('obj-10001');
    expect(dbg.commands[6].params.objectId).toBe('obj-10002');
  });

  it('ER10A-AX-2 空 AX 树：只有 enable+getFullAXTree，无 getDocument（早退）、无节点命令', async () => {
    const dbg = er10FakeDbg({ nodes: [] });
    const out = await axExtractorDefault.ensureHandles(dbg);
    expect(out).toEqual({ set: 0, same: 0, kept: 0, skipped: 0, handled: 0 });
    expect(dbg.commands.map((c) => c.method)).toEqual(['Accessibility.enable', 'Accessibility.getFullAXTree']);
  });

  it('ER10A-AX-3 树非空但零交互候选：固定成本 3 条，无 resolve/stamp', async () => {
    const dbg = er10FakeDbg({ nodes: [node(1, 'generic', '', {})] });
    const out = await axExtractorDefault.ensureHandles(dbg);
    expect(out).toEqual({ set: 0, same: 0, kept: 0, skipped: 0, handled: 0 });
    expect(dbg.commands.map((c) => c.method)).toEqual(['Accessibility.enable', 'Accessibility.getFullAXTree', 'DOM.getDocument']);
  });

  it('ER10A-AX-4 原始 stamp 返回值区分 set/same/keep/nonel；out.kept 合并 keep+nonel', async () => {
    const dbg = er10FakeDbg({
      nodes: [btn(1, 'a'), btn(2, 'b'), btn(3, 'c'), btn(4, 'd')],
      stamp: { 'obj-10001': 'set', 'obj-10002': 'same', 'obj-10003': 'keep', 'obj-10004': 'nonel' },
    });
    const out = await axExtractorDefault.ensureHandles(dbg);
    // out 层：set=1 same=1 kept=2（keep 与 nonel 被合并进 kept —— 现状契约）
    expect(out).toEqual({ set: 1, same: 1, kept: 2, skipped: 0, handled: 2 });
    // 原始层：应答侧的 stamp 返回值四类齐全可区分 —— harness 必须保留这一层
    const rawStampValues = dbg.commands
      .filter((c) => c.method === 'Runtime.callFunctionOn')
      .map((c) => c.result.result.value);
    expect(rawStampValues).toEqual(['set', 'same', 'keep', 'nonel']);
    // 请求侧：每个 stamp 的目标 objectId 与传入 ai id 一一对应
    const values = [];
    for (const c of dbg.commands) {
      if (c.method === 'Runtime.callFunctionOn') {
        values.push({ setObjectId: c.params.objectId, value: c.params.arguments[0].value });
      }
    }
    expect(values.map((v) => v.value)).toEqual(['ax-10001', 'ax-10002', 'ax-10003', 'ax-10004']);
  });

  it('ER10A-AX-5 resolveNode throw（跨源/OOPIF）→ skipped++，且不为该节点发 stamp', async () => {
    const dbg = er10FakeDbg({
      nodes: [btn(1, 'unreachable'), btn(2, 'reachable')],
      resolve: { 10001: 'throw' },
      stamp: { 'obj-10002': 'set' },
    });
    const out = await axExtractorDefault.ensureHandles(dbg);
    expect(out).toEqual({ set: 1, same: 0, kept: 0, skipped: 1, handled: 1 });
    const methods = dbg.commands.map((c) => c.method);
    expect(methods.filter((m) => m === 'Runtime.callFunctionOn')).toHaveLength(1);
    expect(methods).toEqual([
      'Accessibility.enable', 'Accessibility.getFullAXTree', 'DOM.getDocument',
      'DOM.resolveNode', 'DOM.resolveNode', 'Runtime.callFunctionOn',
    ]);
  });

  it('ER10A-AX-6 resolveNode 成功但缺 objectId → skipped++，无 stamp', async () => {
    const dbg = er10FakeDbg({ nodes: [btn(1, 'ghost')], resolve: { 10001: 'noobject' } });
    const out = await axExtractorDefault.ensureHandles(dbg);
    expect(out).toEqual({ set: 0, same: 0, kept: 0, skipped: 1, handled: 0 });
    expect(dbg.commands.map((c) => c.method)).toEqual([
      'Accessibility.enable', 'Accessibility.getFullAXTree', 'DOM.getDocument', 'DOM.resolveNode',
    ]);
  });

  it('ER10A-AX-7 ignored / 无 backend / 非交互节点都不产生 resolve/stamp', async () => {
    const ignoredBtn = { ...btn(1, 'hidden'), ignored: true };
    const dbg = er10FakeDbg({
      nodes: [ignoredBtn, btnNoBackend(2, 'ax-only'), node(3, 'generic', '', {}), btn(4, 'real')],
      stamp: { 'obj-10004': 'set' },
    });
    const out = await axExtractorDefault.ensureHandles(dbg);
    expect(out).toEqual({ set: 1, same: 0, kept: 0, skipped: 0, handled: 1 });
    const resolves = dbg.commands.filter((c) => c.method === 'DOM.resolveNode');
    expect(resolves).toHaveLength(1);
    expect(resolves[0].params.backendNodeId).toBe(10004);
  });

  it('ER10A-AX-8 交互候选计数：交互=有角色命中或 editable 或 focusable；候选按树序逐个串行', async () => {
    const dbg = er10FakeDbg({
      nodes: [btn(2, 'late'), btn(1, 'early')],
      stamp: { 'obj-10001': 'set', 'obj-10002': 'set' },
    });
    await axExtractorDefault.ensureHandles(dbg);
    // raw 数组顺序 = 处理顺序（先 2 后 1）—— 证明按 raw 顺序串行，而非并行重排
    const resolves = dbg.commands.filter((c) => c.method === 'DOM.resolveNode').map((c) => c.params.backendNodeId);
    expect(resolves).toEqual([10002, 10001]);
  });
});
