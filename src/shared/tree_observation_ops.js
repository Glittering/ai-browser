// shared/tree_observation_ops.js — pure tree-observation transforms
//
// Two source-neutral operations:
//   1. mergeFrameTrees(mainTree, frames)  — merge child-frame DTOs into a
//      normalized TreeNode under synthetic Iframe gates.
//   2. diffLite(prevLite, newLite)        — key-set diff of two Map snapshots,
//      returning { revealed, hidden } arrays preserving Map insertion order.
//
// BOUNDARY RULE (ARCHITECTURE §6, DECISIONS D-013):
// This module must have NO reverse dependency on Electron, PageManager,
// preload, axExtractor, CDP, or any browser/runtime global. It consumes only
// plain objects and standard Map/Set. Module-level mutable state is forbidden.
//
// The implementations are behavior-preserving moves from src/main/axExtractor.js
// (mergeFrameTrees at L437-489, diffLite at L707-716). Do not rewrite, optimize,
// or stylistically clean them in ER-004.

/**
 * Merge normalized frame DTOs into a main observation tree under synthetic
 * Iframe gate nodes. Returns the augmented tree.
 *
 * - If mainTree is nullish, returns it unchanged.
 * - Non-reading frames (no .tree) are filtered out.
 * - Child trees are "lifted": interactive / editable / text-block leaves are
 *   kept; generic wrappers are dropped. CONTENT_ROLES defines the text-block
 *   predicate (heading, listitem, cell, paragraph, term, note, text).
 * - Each frame becomes a gate node: id = f.key, role = 'Iframe',
 *   label = f.label || '子框架', visible state, empty actions, zero bounds,
 *   optional absolute src, lifted children.
 * - Gates are appended after existing mainTree children.
 * - If mainTree is a leaf (no children), it is promoted to a generic root
 *   container so gates can attach; the original leaf is kept as the first
 *   child of that root.
 *
 * This is a pure object transform. It says nothing about frame process
 * topology — opaque/unreadable frames are handled upstream and never reach
 * this function.
 *
 * @param {Object|null} mainTree  Normalized TreeNode.
 * @param {Array}       frames    [{ key, label, src, tree }] DTO array.
 * @returns {Object|null} Augmented tree, or mainTree if no merge needed.
 */
export function mergeFrameTrees(mainTree, frames = []) {
  if (!mainTree) return mainTree;
  const usable = (frames || []).filter((f) => f && f.tree);
  if (!usable.length) return mainTree;

  // Lift interactive/editable subtrees AND text blocks out of each frame tree
  // (frame roots are usually generic wrappers; keep their leaves, drop pure layout).
  //
  // 为什么内容块也要留：这个函数原来只留 `actions.length > 0` 的节点，也就是
  // 只有"能点的东西"算数。于是跨进程 frame 里的标题/列表/表格单元——也就是
  // agent 真正要**读懂**的东西——即使被读出来也会在这里被丢第二次（第一次是
  // 采集端的选择器）。某教学平台的章节列表就是这么整片消失的。
  const CONTENT_ROLES = new Set(['text', 'heading', 'listitem', 'cell', 'paragraph', 'term', 'note']);
  const lift = (tv) => {
    const out = [];
    (function w(t, depth) {
      if (!t) return;
      // Keep any actionable/editable node or text block (skip generic layout
      // wrappers), regardless of depth — so a single-leaf root is kept.
      const keep = t.role !== 'generic'
        && ((t.actions || []).length > 0 || CONTENT_ROLES.has(t.role));
      if (keep) { out.push(t); return; }
      for (const c of t.children || []) w(c, depth + 1);
    })(tv, 0);
    return out;
  };
  const gates = usable.map((f) => ({
    id: f.key,
    role: 'Iframe',
    label: f.label || '子框架',
    states: ['visible'],
    actions: [],
    // 绝对地址：树里出现的 iframe 应该能直接喂给 ui.new_tab / ui.navigate。
    // 相对 src 做不到这一点，等于让调用方自己去拼 base。
    ...(f.src ? { src: f.src } : {}),
    bounds: { x: 0, y: 0, width: 0, height: 0 },
    children: lift(f.tree),
  }));

  if (mainTree.children && mainTree.children.length) {
    return { ...mainTree, children: [...mainTree.children, ...gates] };
  }
  // mainTree is a leaf root → promote to a container so gates can attach.
  return {
    id: 'root',
    role: 'generic',
    label: '',
    states: ['visible'],
    actions: [],
    bounds: { x: 0, y: 0, width: 0, height: 0 },
    children: [mainTree, ...gates],
  };
}

/**
 * Compute the key-set difference between two lite snapshot Maps.
 *
 * Iteration preserves the source Map insertion order:
 *   - revealed:  newLite nodes whose bid is absent from prevLite.
 *   - hidden:    prevLite nodes whose bid is absent from newLite.
 *
 * Null/undefined inputs are tolerated: null prevLite means everything in
 * newLite is revealed; null newLite means everything in prevLite is hidden.
 *
 * @param {Map<string,Object>|null} prevLite  Previous snapshot keyed by bid.
 * @param {Map<string,Object>|null} newLite   Current snapshot keyed by bid.
 * @returns {{ revealed: Object[], hidden: Object[] }}
 */
export function diffLite(prevLite, newLite) {
  const revealed = [], hidden = [];
  for (const [bid, n] of (newLite || new Map()).entries()) {
    if (!prevLite || !prevLite.has(bid)) revealed.push(n);
  }
  for (const [bid, n] of (prevLite || new Map()).entries()) {
    if (!newLite || !newLite.has(bid)) hidden.push(n);
  }
  return { revealed, hidden };
}

/**
 * Source-neutral interactive-tree pruning (ER-005).
 *
 * Keeps the root wrapper; keeps any node that is interactive (has editor_type,
 * non-empty actions, or a url) OR has retained descendants; removes layout-only
 * branches. Preserves root/leaf identity, original child order, and clone
 * semantics exactly as the pre-ER-005 filterInteractive behavior.
 *
 * The optional rowLabelResolver receives the ORIGINAL pre-prune node reference
 * (not a clone) and may return a label string. Resolution timing is AFTER the
 * helper has computed retained children but BEFORE clone return. The resolver
 * runs only when a resolver function exists, the original node has retained
 * children, and the original label is falsy. A truthy resolver string is
 * assigned verbatim; a falsy resolver return leaves the original falsy label
 * untouched. This helper does NOT trim or truncate — the resolver owns that.
 *
 * The root wrapper is never sent to the resolver. An interactive leaf with no
 * retained children is returned as the exact original object reference and the
 * resolver is not invoked. A non-interactive leaf with no retained children is
 * dropped (null) and the resolver is not invoked.
 *
 * BOUNDARY RULE: this function does NOT know ROW_ROLES, StaticText,
 * InlineTextBox, MAX_ROW_LABEL, or any AX/CDP/Electron vocabulary. It operates
 * on plain tree objects only. AX-specific row-label policy belongs in
 * axExtractor.js resolveAxRowLabel and the compatibility filterInteractive
 * wrapper.
 *
 * @param {Object|null|undefined} tree            Normalized TreeNode (may be falsy).
 * @param {(originalNode: Object) => string|null|undefined} rowLabelResolver  Optional label hook.
 * @returns {Object|null|undefined}  Pruned tree, null, or the original falsy input.
 */
export function pruneInteractiveTree(tree, rowLabelResolver = null) {
  if (!tree) return tree;
  const isInteractive = (t) => !!t.editor_type || (t.actions && t.actions.length > 0) || !!t.url;
  const keep = (t) => {
    if (!t) return null;
    const kids = (t.children || []).map(keep).filter(Boolean);
    if (kids.length || isInteractive(t)) {
      if (!kids.length) return t; // interactive leaf — return same original reference
      const node = { ...t, children: kids };
      if (rowLabelResolver && !t.label) {
        const lbl = rowLabelResolver(t);
        if (lbl) node.label = lbl; // truthy only, verbatim — no shared trim/slice
      }
      return node;
    }
    return null; // dropped non-interactive leaf
  };
  // Root wrapper: clone with filtered children. Root is NEVER sent to resolver.
  const out = { ...tree, children: (tree.children || []).map(keep).filter(Boolean) };
  if (!out.children.length && !isInteractive(out)) return null;
  return out;
}
