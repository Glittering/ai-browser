'use strict';
// src/shared/context_sources.cjs — 公开 context.sources 的唯一 schema 构造器。
//
// # 为什么单独一个纯模块
//
// context.sources 有三处形状（默认 DOM 读法 / context-only / AX 读法），此前
// 是 page_manager.js 里的三份内联字面量。三份各写一遍的后果不是"重复"，而是
// **可以各自漂移**：字段顺序、complete 判定、merged_* 的归属任何一处改漏，
// 同一个页面在两条读法上报出不同的来源结论。
//
// 这里只负责"造对象"，不负责"写进 context"：PageManager 仍是 context.sources
// 的唯一拥有者和赋值者（见 page_manager._materializeDomSources / _readContext /
// getTreeViaAx）。本模块不依赖 Electron / PageManager / env / fs，纯函数，
// 每次返回**全新**对象与全新数组 —— 调用方改自己的结果不会污染常量或别的结果。

const DOM_CONTEXT_FIELDS = ['title', 'url', 'auth_wall', 'auth_surface', 'forms', 'modals', 'errors', 'field_errors', 'validation_errors', 'hints', 'required_hints', 'session', 'cross_process_frames'];
const DOM_STATS_FIELDS = ['inputs', 'buttons', 'links', 'links_without_href', 'iframes', 'text_chars', 'same_origin_chars', 'shadow_chars', 'canvases'];
const AX_CONTEXT_FIELDS = ['modals', 'session', 'stats'];
const MERGE_FILL_KEYS = ['auth_wall', 'auth_surface', 'validation_errors', 'field_errors', 'required_hints', 'errors', 'hints', 'forms', 'cross_process_frames'];

const COMPLETE = 'complete';
const NOT_REQUESTED = 'not_requested';

/**
 * dom_context 来源的统一形状。complete 时精确列出观察集，否则两个列表为空；
 * merged_* 只属于 AX 补全，DOM 来源恒为空数组。
 */
function domContextSource(status, reasonCode) {
  const complete = status === COMPLETE;
  return {
    status: status || NOT_REQUESTED,
    reason_code: reasonCode || null,
    fields: complete ? DOM_CONTEXT_FIELDS.slice() : [],
    stats_fields: complete ? DOM_STATS_FIELDS.slice() : [],
    merged_fields: [],
    merged_stats_fields: [],
  };
}

function axContextSource() {
  return { status: NOT_REQUESTED, reason_code: null, fields: [], stats_fields: [] };
}

/**
 * 默认 DOM 读法：tree 恒来自 DOM 桥的 DTO；dom_context 是同一份回执里的采集结局。
 * legacy read_ok 仅当树与 DOM 上下文都 complete；失败时 read_error 由树优先。
 *
 * @returns {{sources: object, read_ok: boolean, read_error?: string}}
 */
function materializeDomTreeSources(treeOutcome, domContextOutcome) {
  const treeStatus = (treeOutcome && treeOutcome.status) || NOT_REQUESTED;
  const treeReason = (treeOutcome && treeOutcome.reason_code) || null;
  const domStatus = domContextOutcome && domContextOutcome.status;
  const domReason = (domContextOutcome && domContextOutcome.reason_code) || null;
  const sources = {
    tree: { source: 'dom', status: treeStatus, reason_code: treeReason },
    dom_context: domContextSource(domStatus, domReason),
    ax_context: axContextSource(),
  };
  const read_ok = treeStatus === COMPLETE && domStatus === COMPLETE;
  if (read_ok) return { sources, read_ok };
  return { sources, read_ok, read_error: treeStatus === COMPLETE ? 'context-read-failed' : 'tree-read-failed' };
}

/**
 * context-only 读法（ai:context；登录态/登录墙自查）：树没被请求，AX 也没读。
 */
function materializeDomContextOnlySources(domContextOutcome) {
  const status = domContextOutcome && domContextOutcome.status;
  const reasonCode = (domContextOutcome && domContextOutcome.reason_code) || null;
  return {
    tree: { source: 'dom', status: NOT_REQUESTED, reason_code: null },
    dom_context: domContextSource(status, reasonCode),
    ax_context: axContextSource(),
  };
}

/**
 * AX 读法：主树来自 Accessibility；DOM 侧只是补全，ax_context 恒 complete。
 * merged_fields / merged_stats_fields 必须精确列出**实际拷贝**过的字段名。
 */
function materializeAxSources(domContextOutcome, mergedFields, mergedStatsFields) {
  const status = domContextOutcome && domContextOutcome.status;
  const reasonCode = (domContextOutcome && domContextOutcome.reason_code) || null;
  const complete = status === COMPLETE;
  return {
    tree: { source: 'ax', status: COMPLETE, reason_code: null },
    dom_context: {
      status: status || NOT_REQUESTED,
      reason_code: reasonCode,
      fields: complete ? DOM_CONTEXT_FIELDS.slice() : [],
      stats_fields: complete ? DOM_STATS_FIELDS.slice() : [],
      merged_fields: Array.isArray(mergedFields) ? mergedFields.slice() : [],
      merged_stats_fields: Array.isArray(mergedStatsFields) ? mergedStatsFields.slice() : [],
    },
    ax_context: { status: COMPLETE, reason_code: null, fields: AX_CONTEXT_FIELDS.slice(), stats_fields: [] },
  };
}

module.exports = {
  DOM_CONTEXT_FIELDS,
  DOM_STATS_FIELDS,
  AX_CONTEXT_FIELDS,
  MERGE_FILL_KEYS,
  materializeDomTreeSources,
  materializeDomContextOnlySources,
  materializeAxSources,
};
