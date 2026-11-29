'use strict';
// shared/field_match.js — 按「人看得见的字段名」在语义树里找输入框。
//
// 为什么单独一个纯函数（2026-11-29，browse_fill）：
// browse_act 只认 data-ai-id —— 那是**机器句柄**，agent 必须先读树、自己把
// 「商品标题」映射到 e:input-7。这一步看着简单，实际正是事故高发处：
// 读错节点 → 打进相邻字段 → 页面显示变了、保存的还是旧值。
// fill 把「按字段名定位」收进工具内部，所以要有唯一的、可单测的匹配口径。
//
// 三条硬规矩：
//   1. 只匹配可编辑节点（textbox / textarea / combobox / searchbox，或 actions
//      里带 type/setContent）。给 label 相似的按钮、容器、只读文本都不算 ——
//      宁可 report not_found，也不要"猜一个最近的"。
//   2. 精确 > 包含；多个同样好 = ambiguous，报出候选让调用方消歧，不静默取第一个。
//      猜错字段比找不到更糟（保存旧值/写错字段都是静默成功）。
//   3. 匹配用的名字来自树的 label（aria-label / title / 自身文字 / placeholder），
//      与 get_tree 看到的一致 —— agent 照着树里的字写 field 就该命中。

const EDITABLE_ROLES = new Set(['textbox', 'textarea', 'searchbox', 'combobox', 'spinbutton']);
const EDITABLE_ACTIONS = new Set(['type', 'setContent', 'clear', 'paste']);

function isEditable(node) {
  if (!node || typeof node !== 'object') return false;
  const role = String(node.role || '').toLowerCase();
  if (EDITABLE_ROLES.has(role)) return true;
  const actions = Array.isArray(node.actions) ? node.actions : [];
  return actions.some((a) => EDITABLE_ACTIONS.has(String(a)));
}

function norm(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
}

function walk(node, out) {
  if (!node || typeof node !== 'object') return;
  if (isEditable(node)) {
    const labels = [];
    if (node.label) labels.push(String(node.label));
    // 有些节点的占位符在 label_kind 旁独立给出；不能漏掉，否则
    // 「placeholder=商品标题」这种最常见的写法匹配不到。
    if (node.placeholder) labels.push(String(node.placeholder));
    out.push({ id: node.id, labels });
  }
  const kids = Array.isArray(node.children) ? node.children : [];
  for (const k of kids) walk(k, out);
}

/**
 * 在语义树里按字段名找唯一匹配的可编辑节点。
 * @returns {{ok:true, id:string, label:string} | {ok:false, reason:string, candidates?:Array}}
 */
function findField(tree, field) {
  const wanted = norm(field);
  if (!wanted) return { ok: false, reason: 'empty_field' };
  if (!tree) return { ok: false, reason: 'no_tree' };
  const all = [];
  walk(tree, all);
  if (!all.length) return { ok: false, reason: 'no_editable_fields' };

  // 精确匹配优先（整条 label 等于 field）。
  const exact = [];
  const partial = [];
  for (const cand of all) {
    for (const label of cand.labels) {
      const n = norm(label);
      if (!n) continue;
      if (n === wanted) { exact.push({ id: cand.id, label }); break; }
      if (n.includes(wanted)) { partial.push({ id: cand.id, label }); break; }
    }
  }
  const pick = (list) => {
    const ids = new Set(list.map((c) => c.id));
    if (ids.size === 1) return { ok: true, id: list[0].id, label: list[0].label };
    if (ids.size > 1) {
      return { ok: false, reason: 'ambiguous', candidates: [...ids].map((id) => ({
        id, label: (list.find((c) => c.id === id) || {}).label || '',
      })) };
    }
    return null;
  };
  const hit = pick(exact) || pick(partial);
  if (hit) return hit;
  const candidates = all.filter((c) => c.labels.length).slice(0, 12)
    .map((c) => ({ id: c.id, label: c.labels[0] }));
  return { ok: false, reason: 'not_found', candidates };
}

module.exports = { findField, isEditable, norm };
