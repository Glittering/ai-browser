// tests/test_context_sources.js
// P3-A — shared/context_sources.cjs 冻结契约：
//   默认 DOM / context-only / AX 三条读法的 sources 形状、legacy read_error
//   优先级、merged_* 的拷贝语义，以及"每次返回全新对象/数组"的纯度。
import { describe, it, expect } from 'vitest';
import contextSources from '../src/shared/context_sources.cjs';

const {
  DOM_CONTEXT_FIELDS,
  DOM_STATS_FIELDS,
  AX_CONTEXT_FIELDS,
  MERGE_FILL_KEYS,
  materializeDomTreeSources,
  materializeDomContextOnlySources,
  materializeAxSources,
} = contextSources;

const AX_CTX_EMPTY = { status: 'not_requested', reason_code: null, fields: [], stats_fields: [] };

describe('context_sources — 字段集常量（冻结顺序）', () => {
  it('CS-CONST-1: 四个列表就是冻结的公开顺序', () => {
    expect(DOM_CONTEXT_FIELDS).toEqual(['title', 'url', 'auth_wall', 'auth_surface', 'forms', 'modals', 'errors', 'field_errors', 'validation_errors', 'hints', 'required_hints', 'session', 'cross_process_frames']);
    expect(DOM_STATS_FIELDS).toEqual(['inputs', 'buttons', 'links', 'links_without_href', 'iframes', 'text_chars', 'same_origin_chars', 'shadow_chars', 'canvases']);
    expect(AX_CONTEXT_FIELDS).toEqual(['modals', 'session', 'stats']);
    expect(MERGE_FILL_KEYS).toEqual(['auth_wall', 'auth_surface', 'validation_errors', 'field_errors', 'required_hints', 'errors', 'hints', 'forms', 'cross_process_frames']);
  });
});

describe('materializeDomTreeSources — 默认 DOM 读法', () => {
  const complete = (reason = null) => ({ status: 'complete', reason_code: reason });

  it('CS-DOM-1: 树与上下文都 complete → read_ok=true，字段集精确全列，无 read_error 键', () => {
    const r = materializeDomTreeSources(complete(), complete());
    expect(r.read_ok).toBe(true);
    expect('read_error' in r).toBe(false);
    expect(r.sources.tree).toEqual({ source: 'dom', status: 'complete', reason_code: null });
    expect(r.sources.dom_context).toEqual({
      status: 'complete',
      reason_code: null,
      fields: DOM_CONTEXT_FIELDS,
      stats_fields: DOM_STATS_FIELDS,
      merged_fields: [],
      merged_stats_fields: [],
    });
    expect(r.sources.ax_context).toEqual(AX_CTX_EMPTY);
  });

  it('CS-DOM-2: 树失败优先 → read_error=tree-read-failed（即使上下文也失败）', () => {
    const treeFailed = materializeDomTreeSources({ status: 'failed', reason_code: 'bridge_read_error' }, complete());
    expect(treeFailed.read_ok).toBe(false);
    expect(treeFailed.read_error).toBe('tree-read-failed');
    expect(treeFailed.sources.tree.reason_code).toBe('bridge_read_error');
    expect(treeFailed.sources.dom_context.fields).toEqual(DOM_CONTEXT_FIELDS);

    const bothFailed = materializeDomTreeSources({ status: 'failed', reason_code: 'bridge_read_error' }, { status: 'failed', reason_code: 'bridge_read_error' });
    expect(bothFailed.read_error).toBe('tree-read-failed');
    expect(bothFailed.sources.dom_context.fields).toEqual([]);
    expect(bothFailed.sources.dom_context.stats_fields).toEqual([]);
  });

  it('CS-DOM-3: 只有上下文失败 → read_error=context-read-failed，失败来源的两个列表为空', () => {
    const r = materializeDomTreeSources(complete(), { status: 'failed', reason_code: 'bridge_read_error' });
    expect(r.read_ok).toBe(false);
    expect(r.read_error).toBe('context-read-failed');
    expect(r.sources.dom_context.status).toBe('failed');
    expect(r.sources.dom_context.reason_code).toBe('bridge_read_error');
    expect(r.sources.dom_context.fields).toEqual([]);
    expect(r.sources.dom_context.stats_fields).toEqual([]);
    // 树本身成功，观察集照列
    expect(r.sources.tree.status).toBe('complete');
  });

  it('CS-DOM-4: 缺失结局 → not_requested/null；read_ok=false 且 tree 优先', () => {
    const r = materializeDomTreeSources(undefined, null);
    expect(r.sources.tree).toEqual({ source: 'dom', status: 'not_requested', reason_code: null });
    expect(r.sources.dom_context).toEqual({ status: 'not_requested', reason_code: null, fields: [], stats_fields: [], merged_fields: [], merged_stats_fields: [] });
    expect(r.read_ok).toBe(false);
    expect(r.read_error).toBe('tree-read-failed');
  });
});

describe('materializeDomContextOnlySources — ai:context 读法', () => {
  it('CS-CTX-1: complete → tree/ax_context 都是 not_requested，dom_context 全列观察集', () => {
    const s = materializeDomContextOnlySources({ status: 'complete', reason_code: null });
    expect(s.tree).toEqual({ source: 'dom', status: 'not_requested', reason_code: null });
    expect(s.ax_context).toEqual(AX_CTX_EMPTY);
    expect(s.dom_context.fields).toEqual(DOM_CONTEXT_FIELDS);
    expect(s.dom_context.stats_fields).toEqual(DOM_STATS_FIELDS);
    expect(s.dom_context.merged_fields).toEqual([]);
    expect(s.dom_context.merged_stats_fields).toEqual([]);
  });

  it('CS-CTX-2: failed → 原样保留 status/reason，两个列表为空', () => {
    const s = materializeDomContextOnlySources({ status: 'failed', reason_code: 'bridge_read_error' });
    expect(s.dom_context).toEqual({
      status: 'failed',
      reason_code: 'bridge_read_error',
      fields: [],
      stats_fields: [],
      merged_fields: [],
      merged_stats_fields: [],
    });
    expect(s.tree.status).toBe('not_requested');
  });
});

describe('materializeAxSources — AX 主树 + DOM 补全', () => {
  it('CS-AX-1: 补全成功 → ax_context complete，merged_* 精确列出实际拷贝的字段', () => {
    const s = materializeAxSources({ status: 'complete', reason_code: null }, ['session', 'forms'], ['text_chars']);
    expect(s.tree).toEqual({ source: 'ax', status: 'complete', reason_code: null });
    expect(s.ax_context).toEqual({ status: 'complete', reason_code: null, fields: AX_CONTEXT_FIELDS, stats_fields: [] });
    expect(s.dom_context.status).toBe('complete');
    expect(s.dom_context.fields).toEqual(DOM_CONTEXT_FIELDS);
    expect(s.dom_context.stats_fields).toEqual(DOM_STATS_FIELDS);
    expect(s.dom_context.merged_fields).toEqual(['session', 'forms']);
    expect(s.dom_context.merged_stats_fields).toEqual(['text_chars']);
  });

  it('CS-AX-2: DOM 补全失败 → 观察集为空，merged_* 仍如实（可能为空）', () => {
    const s = materializeAxSources({ status: 'timed_out', reason_code: 'ipc_timeout' }, [], []);
    expect(s.tree).toEqual({ source: 'ax', status: 'complete', reason_code: null });
    expect(s.ax_context.status).toBe('complete');
    expect(s.dom_context.status).toBe('timed_out');
    expect(s.dom_context.reason_code).toBe('ipc_timeout');
    expect(s.dom_context.fields).toEqual([]);
    expect(s.dom_context.stats_fields).toEqual([]);
    expect(s.dom_context.merged_fields).toEqual([]);
    expect(s.dom_context.merged_stats_fields).toEqual([]);
  });
});

describe('纯度：新对象/新数组、共享常量与入参都不被污染', () => {
  it('CS-PURE-1: 两次调用互不共享可变引用', () => {
    const a = materializeDomTreeSources({ status: 'complete' }, { status: 'complete' });
    const b = materializeDomTreeSources({ status: 'complete' }, { status: 'complete' });
    expect(a.sources).not.toBe(b.sources);
    expect(a.sources.dom_context.fields).not.toBe(b.sources.dom_context.fields);
    expect(a.sources.dom_context.fields).not.toBe(DOM_CONTEXT_FIELDS);
    expect(a.sources.dom_context.stats_fields).not.toBe(DOM_STATS_FIELDS);
    // 改自己的结果：常量与另一次结果都不动
    a.sources.dom_context.fields.push('tampered');
    a.sources.tree.status = 'tampered';
    expect(DOM_CONTEXT_FIELDS).not.toContain('tampered');
    expect(b.sources.dom_context.fields).toEqual(DOM_CONTEXT_FIELDS);
    expect(b.sources.tree.status).toBe('complete');
  });

  it('CS-PURE-2: AX 的 merged_* 是拷贝 —— 改入参/结果互不影响，AX_CONTEXT_FIELDS 不被共享', () => {
    const mergedFields = ['session'];
    const s1 = materializeAxSources({ status: 'complete' }, mergedFields, []);
    expect(s1.dom_context.merged_fields).not.toBe(mergedFields);
    expect(s1.ax_context.fields).not.toBe(AX_CONTEXT_FIELDS);
    s1.dom_context.merged_fields.push('tampered');
    expect(mergedFields).toEqual(['session']);
    const s2 = materializeAxSources({ status: 'complete' }, mergedFields, []);
    expect(s2.dom_context.merged_fields).toEqual(['session']);
  });

  it('CS-PURE-3: 入参 outcomes 不被写回/改写', () => {
    const tree = { status: 'failed', reason_code: 'bridge_read_error' };
    const dom = { status: 'complete', reason_code: null };
    const before = JSON.stringify([tree, dom]);
    materializeDomTreeSources(tree, dom);
    materializeAxSources(dom, ['forms'], ['buttons']);
    expect(JSON.stringify([tree, dom])).toBe(before);
  });
});
