// tests/test_frame_probe.js — 跨进程子帧（OOPIF）探测与自动路由
// 两层：
//   1) shared/frame_probe.cjs 纯函数（node 环境）
//   2) preload/extractor.cjs 的 jsdom 端到端（@vitest-environment jsdom）
import { describe, it, expect } from 'vitest';
import {
  summarizeOpaqueFrames,
  shouldAutoAx,
  describeAutoAx,
  normalizeFrameStageRecords,
} from '../src/shared/frame_probe.cjs';

describe('summarizeOpaqueFrames — context field shape', () => {
  it('FP-SUM-1: no frames → count 0, suggestion null (cheap no-op for normal pages)', () => {
    expect(summarizeOpaqueFrames([])).toEqual({ count: 0, visible_count: 0, suggestion: null });
    expect(summarizeOpaqueFrames(null)).toEqual({ count: 0, visible_count: 0, suggestion: null });
    expect(summarizeOpaqueFrames([null, undefined])).toEqual({ count: 0, visible_count: 0, suggestion: null });
  });

  it('FP-SUM-2: visible frames counted separately from hidden ones', () => {
    const s = summarizeOpaqueFrames([
      { id: 'a', src: 'https://x.test/', width: 600, height: 400 },
      { id: 'b', src: 'https://y.test/', width: 0, height: 0 }, // 埋点/广告帧
    ]);
    expect(s.count).toBe(2);
    expect(s.visible_count).toBe(1);
  });

  it('FP-SUM-3: suggestion names the rescue path (ax:true) — it was undiscoverable before', () => {
    const s = summarizeOpaqueFrames([{ width: 10, height: 10 }]);
    expect(s.suggestion).toContain('ax:true');
  });
});

describe('shouldAutoAx — conservative gate', () => {
  it('FP-AUTO-1: only visible unreadable frames trigger the extra CDP read', () => {
    expect(shouldAutoAx({ count: 3, visible_count: 0 })).toBe(false); // 全隐藏：不值得每次多付一次往返
    expect(shouldAutoAx({ count: 1, visible_count: 1 })).toBe(true);
    expect(shouldAutoAx({ count: 0, visible_count: 0 })).toBe(false);
    expect(shouldAutoAx(null)).toBe(false);
  });
});

describe('describeAutoAx — three distinguishable outcomes', () => {
  it('FP-AUTO-2: merged reports how many frames were read', () => {
    expect(describeAutoAx({ merged: true, framesRead: 2 })).toEqual({ auto_ax: 'merged', frames_read: 2 });
  });

  it('FP-AUTO-3: no-new-content is distinct from merged (nothing to splice in)', () => {
    expect(describeAutoAx({ merged: false })).toEqual({ auto_ax: 'no-new-content' });
  });

  it('FP-AUTO-4: failure carries the reason so callers can retry manually', () => {
    const h = describeAutoAx({ error: 'cdp-unavailable' });
    expect(h.auto_ax).toBe('failed');
    expect(h.reason).toBe('cdp-unavailable');
  });
});

// ============================================================
// extractor 端到端（jsdom）
// ============================================================
// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname2 = resolve(fileURLToPath(import.meta.url), '..');

describe('extractor: cross-process iframe probing (jsdom)', () => {
  let extractor;
  let restore;

  async function loadWith(html) {
    document.documentElement.innerHTML = html;
    // 每次动态 import 会命中模块缓存；extractor 无跨调用状态（AI_ID_SEQ 只增），
    // 同一实例复用即可，但 DOM 必须重建。
    if (!extractor) {
      const mod = await import('../src/preload/extractor.cjs');
      extractor = mod.default || mod;
    }
    return extractor;
  }

  it('FP-EXT-1: cross-origin iframe yields an opaque placeholder + context.cross_process_frames', async () => {
    const ext = await loadWith(`<html><body>
      <h1>Main page</h1>
      <iframe id="editor" src="https://other.example.com/editor" style="width:600px;height:400px"></iframe>
    </body></html>`);
    // jsdom 不布局：getBoundingClientRect 恒 0。真实浏览器里这个编辑器有尺寸，
    // visible_count 才会 >0。mock 出真实场景。
    const ifr = document.getElementById('editor');
    ifr.getBoundingClientRect = () => ({ x: 0, y: 0, width: 600, height: 400, top: 0, left: 0, right: 600, bottom: 400 });

    const ctx = ext.extractPageContext();
    expect(ctx.cross_process_frames.count).toBe(1);
    expect(ctx.cross_process_frames.visible_count).toBe(1);
    expect(ctx.cross_process_frames.suggestion).toContain('ax:true');

    const tree = ext.extractTree();
    const flat = [];
    (function w(n) { if (!n) return; flat.push(n); for (const c of n.children || []) w(c); })(tree);
    const opaque = flat.filter((n) => n.opaque === true);
    expect(opaque.length).toBeGreaterThanOrEqual(1);
    expect(opaque[0].src).toBe('https://other.example.com/editor');
  });

  it('FP-EXT-2: same-origin (about:blank) iframe stays readable — no opaque, no hint', async () => {
    const ext = await loadWith(`<html><body>
      <iframe id="local"></iframe>
    </body></html>`);
    const ctx = ext.extractPageContext();
    expect(ctx.cross_process_frames.count).toBe(0);
    expect(ctx.cross_process_frames.suggestion).toBeNull();

    const tree = ext.extractTree();
    const flat = [];
    (function w(n) { if (!n) return; flat.push(n); for (const c of n.children || []) w(c); })(tree);
    expect(flat.some((n) => n.opaque === true)).toBe(false);
  });

  it('FP-EXT-3: hidden OOPIF (zero-size) is reported but does not trigger auto-AX', async () => {
    const ext = await loadWith(`<html><body>
      <iframe id="tracker" src="https://tracker.example.com/"></iframe>
    </body></html>`);
    const ctx = ext.extractPageContext();
    expect(ctx.cross_process_frames.count).toBe(1);
    expect(ctx.cross_process_frames.visible_count).toBe(0);
    expect(shouldAutoAx(ctx.cross_process_frames)).toBe(false);
  });

  it('FP-EXT-4: pages without iframes cost nothing (count 0, suggestion null)', async () => {
    const ext = await loadWith(`<html><body><button>ok</button></body></html>`);
    const ctx = ext.extractPageContext();
    expect(ctx.cross_process_frames).toEqual({ count: 0, visible_count: 0, suggestion: null });
  });
});

// ---- 某教学平台事故：frame_hints 必须报测量值，而不是"我试过了" ----
import { summarizeFrameRead, gateFrameIndex, pickSubframe, mergeFrameContext, aggregateFrameStage } from '../src/shared/frame_probe.cjs';

describe('summarizeFrameRead() — 把"合并了"变成可核对的数字', () => {
  it('SR-1: 事故现场的形状必须能一眼看出不对（并进 1 个节点、覆盖率 0.01）', () => {
    // 实测：27 节点的树，frame 里只有一个搜索框；正文（章节列表）一个字没进来，
    // 而回执写的是 {auto_ax:"merged", frames_read:1}。
    const s = summarizeFrameRead([{
      key: 'frame-1',
      src: 'https://course.example.com/app/course/list?x=1',
      tree: { children: [{ id: 'axf-1-0', role: 'textbox' }] },
      stats: { text_chars: 420, kept_chars: 4 },
    }]);
    expect(s.frames_read).toBe(1);
    expect(s.nodes_added).toBe(1);
    expect(s.text_coverage).toBe(0.01);
    expect(s.frames[0]).toEqual({ ref: 'frame-1', src: 'https://course.example.com/app/course/list?x=1', nodes: 1, chars: 420 });
  });

  it('SR-2: 正常帧覆盖率接近 1', () => {
    const s = summarizeFrameRead([{ key: 'frame-1', tree: { children: [1, 2, 3] }, stats: { text_chars: 100, kept_chars: 100 } }]);
    expect(s.text_coverage).toBe(1);
    expect(s.nodes_added).toBe(3);
  });

  it('SR-3: 帧里没有文字时不报覆盖率（0 会被读成"我们漏了"）', () => {
    const s = summarizeFrameRead([{ key: 'frame-1', tree: { children: [{ id: 'x' }] }, stats: { text_chars: 0, kept_chars: 0 } }]);
    expect(s.text_coverage).toBe(null);
  });

  it('SR-4: 空输入不炸', () => {
    expect(summarizeFrameRead(null)).toEqual({ frames_read: 0, nodes_added: 0, text_coverage: null, frames: [] });
    expect(summarizeFrameRead([]).frames_read).toBe(0);
  });

  it('SR-5: describeAutoAx 带上测量值，且只保留 ref/src（不是统计表）', () => {
    const summary = summarizeFrameRead([{
      key: 'frame-2', src: 'https://a.test/x',
      tree: { children: [1] },
      stats: { text_chars: 10, kept_chars: 10 },
    }]);
    const h = describeAutoAx({ merged: true, framesRead: 1, summary });
    expect(h.auto_ax).toBe('merged');
    expect(h.frames_read).toBe(1);
    expect(h.nodes_added).toBe(1);
    expect(h.text_coverage).toBe(1);
    expect(h.frames).toEqual([{ ref: 'frame-2', src: 'https://a.test/x' }]);
  });

  it('SR-6: 老调用方（只给 merged/framesRead）形状不变', () => {
    expect(describeAutoAx({ merged: true, framesRead: 2 })).toEqual({ auto_ax: 'merged', frames_read: 2 });
  });
});

describe('gateFrameIndex / pickSubframe — 树里的 frame-N 必须能用', () => {
  it('GF-1: 只认 frame-<正整数>', () => {
    expect(gateFrameIndex('frame-1')).toBe(1);
    expect(gateFrameIndex('frame-12')).toBe(12);
    expect(gateFrameIndex('frame-0')).toBe(null);
    expect(gateFrameIndex('axf-1-0')).toBe(null);
    expect(gateFrameIndex('frame-')).toBe(null);
    expect(gateFrameIndex(null)).toBe(null);
  });

  it('GF-2: 取第 N 个非主帧（1 基），与 _readOopifFrames 的序号口径一致', () => {
    const subs = [{ name: 'a' }, { name: 'b' }];
    expect(pickSubframe(subs, 'frame-1').name).toBe('a');
    expect(pickSubframe(subs, 'frame-2').name).toBe('b');
    expect(pickSubframe(subs, 'frame-3')).toBe(null); // 越界 → null（上层报 frame_not_found）
    expect(pickSubframe([], 'frame-1')).toBe(null);
  });
});

describe('mergeFrameContext()', () => {
  it('FM-1: subframe hints/errors are merged, deduped, and labelled', () => {
    const ctx = { required_hints: ['请输入标题'], validation_errors: [{ text: '顶层错误', near: 'a' }] };
    const frames = [{
      key: 'frame-3',
      context: {
        required_hints: ['请输入标题', '请输入正文'],
        validation_errors: [{ text: '至少添加一个标签', near: 'tag-input' }, { text: '顶层错误', near: 'a' }],
      },
    }];
    const m = mergeFrameContext(ctx, frames);
    expect(m.required_hints).toEqual(['请输入标题', '请输入正文']);
    expect(m.validation_errors).toHaveLength(2); // 重复的那条没有再来一次
    expect(m.validation_errors[1]).toEqual({ text: '至少添加一个标签', near: 'tag-input', frame: 'frame-3' });
    expect(m.frame_context_merged).toBe(2);
    // 纯函数：入参没被改
    expect(ctx.required_hints).toEqual(['请输入标题']);
    expect(ctx.validation_errors).toHaveLength(1);
  });

  it('FM-2: nothing new means null (callers can tell "merged" from "nothing to merge")', () => {
    expect(mergeFrameContext({}, [])).toBeNull();
    expect(mergeFrameContext({}, [{ key: 'f', context: { required_hints: [], validation_errors: [] } }])).toBeNull();
    expect(mergeFrameContext({}, [{ key: 'f' }])).toBeNull();
  });

  it('FM-3: empty error text is not turned into a phantom entry', () => {
    const m = mergeFrameContext({}, [{ key: 'f', context: { validation_errors: [{ text: '  ', near: 'x' }] } }]);
    expect(m).toBeNull();
  });
});

// ============================================================================
// ER-007 — aggregateFrameStage：ledger -> 增量 frame_hints 字段（冻结契约）
// read_status 优先级：enumeration_failed -> failed；no_frames -> no_frames；
// 全 read/empty -> complete；有好有坏 -> partial；其余 -> failed。
// ============================================================================

// ledger 条目的构造捷径：缺省即 read/nodes/gate_emitted=true
const led = (ref, status, extra = {}) => ({
  ref, status,
  ...(status === 'read' ? { representation: 'nodes', gate_emitted: true } : {}),
  ...extra,
});

describe('ER-007 aggregateFrameStage — 聚合矩阵', () => {
  it('AF-1: no_frames -> read_status=no_frames，计数全零，frames_enumerated=0', () => {
    const a = aggregateFrameStage({ frames: [], ledger: [], enumeration_status: 'no_frames', frames_enumerated: 0 });
    expect(a.enumeration_status).toBe('no_frames');
    expect(a.read_status).toBe('no_frames');
    expect(a.frames_enumerated).toBe(0);
    expect(a.frames_attempted).toBe(0);
    expect(a.frames_collected).toBe(0);
    expect(a.frames_read).toBe(0);
    expect(a.outcomes).toEqual([]);
    expect(a.frames).toEqual([]);
    expect(a.text_coverage).toBeNull();
  });

  it('AF-2: enumeration_failed 优先级最高 -> failed，frames_enumerated=null', () => {
    const a = aggregateFrameStage({ frames: [], ledger: [], enumeration_status: 'enumeration_failed', frames_enumerated: null });
    expect(a.read_status).toBe('failed');
    expect(a.enumeration_status).toBe('enumeration_failed');
    expect(a.frames_enumerated).toBeNull();
    expect(a.frames_attempted).toBe(0);
  });

  it('AF-3: 全部 read/empty -> complete，且计数等式成立', () => {
    const a = aggregateFrameStage({
      frames: [
        { key: 'frame-1', tree: { role: 'generic', children: [{}] }, stats: { text_chars: 50, kept_chars: 50 }, src: 'https://x.test/f1' },
        { key: 'frame-3', tree: { role: 'generic', children: [] }, stats: { text_chars: 0, kept_chars: 0 } },
      ],
      ledger: [
        led('frame-1', 'read'),
        led('frame-2', 'empty'),
        led('frame-3', 'read', { representation: 'text_only', gate_emitted: true }),
      ],
      enumeration_status: 'enumerated',
      frames_enumerated: 3,
    });
    expect(a.read_status).toBe('complete');
    expect(a.frames_collected).toBe(2);
    expect(a.frames_empty).toBe(1);
    expect(a.frames_attempted).toBe(3);
    expect(a.frames_enumerated).toBe(a.frames_attempted + a.frames_not_attempted); // 冻结等式
    expect(a.frames_read).toBe(2);
    expect(a.frames_unrepresented).toBe(0); // ≥20 字的 text_only 有 gate，不算 unrepresented
    expect(a.frames_collected).toBe(a.frames_read + a.frames_unrepresented);
    expect(a.frames).toEqual([{ ref: 'frame-1', src: 'https://x.test/f1' }, { ref: 'frame-3', src: null }]);
    expect(a.nodes_added).toBe(1);
    expect(a.text_coverage).toBe(1);
  });

  it('AF-4: 有 read 也有 failed/not_attempted -> partial', () => {
    const a = aggregateFrameStage({
      frames: [{ key: 'frame-1', tree: { role: 'generic', children: [] }, stats: { text_chars: 10, kept_chars: 10 }, src: null }],
      ledger: [
        led('frame-1', 'read'),
        led('frame-2', 'failed', { reason_code: 'execution_failed' }),
        led('frame-3', 'timed_out', { reason_code: 'deadline_exceeded' }),
        led('frame-4', 'not_attempted', { reason_code: 'budget_exhausted' }),
      ],
      enumeration_status: 'enumerated',
      frames_enumerated: 4,
    });
    expect(a.read_status).toBe('partial');
    expect(a.frames_failed).toBe(1);
    expect(a.frames_timed_out).toBe(1);
    expect(a.frames_not_attempted).toBe(1);
    expect(a.frames_enumerated).toBe(a.frames_attempted + a.frames_not_attempted);
    // attempted = read(1) + failed(1) + timed_out(1)
    expect(a.frames_attempted).toBe(3);
  });

  it('AF-5: 全部失败/超时/未尝试（无 read/empty）-> failed', () => {
    const a = aggregateFrameStage({
      frames: [],
      ledger: [
        led('frame-1', 'timed_out', { reason_code: 'deadline_exceeded' }),
        led('frame-2', 'not_attempted', { reason_code: 'budget_exhausted' }),
      ],
      enumeration_status: 'enumerated',
      frames_enumerated: 2,
    });
    expect(a.read_status).toBe('failed');
    expect(a.frames_read).toBe(0);
    expect(a.frames_timed_out).toBe(1);
    expect(a.frames_not_attempted).toBe(1);
  });

  it('AF-6: frames_unrepresented 只数 text_only && gate_emitted=false；context 计数只从 read 里来', () => {
    const a = aggregateFrameStage({
      frames: [
        { key: 'frame-1', tree: { role: 'generic', children: [] }, stats: { text_chars: 30, kept_chars: 30 }, src: 's' },
        { key: 'frame-3', tree: { role: 'generic', children: [] }, stats: null },
        { key: 'frame-4', tree: { role: 'generic', children: [] }, stats: null },
      ],
      ledger: [
        led('frame-1', 'read', { representation: 'text_only', gate_emitted: true, context_status: 'read' }),
        led('frame-2', 'read', { representation: 'text_only', gate_emitted: false, context_status: 'skipped', context_reason_code: 'gate_threshold' }),
        led('frame-3', 'read', { representation: 'nodes', context_status: 'failed', context_reason_code: 'deadline_exceeded' }),
        led('frame-4', 'read', { representation: 'nodes', context_status: 'skipped', context_reason_code: 'budget_exhausted' }),
      ],
      enumeration_status: 'enumerated',
      frames_enumerated: 4,
    });
    expect(a.read_status).toBe('complete');
    expect(a.frames_unrepresented).toBe(1); // 只有 frame-2
    expect(a.frames_context_failed).toBe(1);
    expect(a.frames_context_skipped).toBe(2);
    expect(a.frames_read).toBe(3); // frame-1（≥20 字合成 gate）+ frame-3/4 各自一条配对记录
    expect(a.frames_collected).toBe(4);
    expect(a.frames_collected).toBe(a.frames_read + a.frames_unrepresented);
    expect(a.frames_read <= a.frames_collected).toBe(true);
    expect(a.frames_unrepresented <= a.frames_collected).toBe(true);
  });

  it('AF-7: outcomes[] 有界 —— ref/status/封闭枚举 reason，无 src/label/栈', () => {
    const a = aggregateFrameStage({
      frames: [{ key: 'frame-1', tree: { role: 'generic', children: [] }, src: 'https://f.test/frame-1' }],
      ledger: [
        { ref: 'frame-1', status: 'read', representation: 'nodes', gate_emitted: true, context_status: 'failed', context_reason_code: 'deadline_exceeded', elapsed_ms: 120, timeout_ms: 15000 },
        { ref: 'frame-2', status: 'failed', reason_code: 'collector_error', sub_reason: 'no_document_body', elapsed_ms: 5, timeout_ms: 15000 },
        { ref: 'frame-3', status: 'invalid_result', reason_code: 'null_result', elapsed_ms: 3, timeout_ms: 15000 },
        { ref: 'frame-4', status: 'not_attempted', reason_code: 'budget_exhausted', elapsed_ms: 0, timeout_ms: 0 },
      ],
      enumeration_status: 'enumerated',
      frames_enumerated: 4,
    });
    expect(a.outcomes).toEqual([
      { ref: 'frame-1', status: 'read', representation: 'nodes', gate_emitted: true, context_status: 'failed', context_reason_code: 'deadline_exceeded', elapsed_ms: 120, timeout_ms: 15000 },
      { ref: 'frame-2', status: 'failed', reason_code: 'collector_error', sub_reason: 'no_document_body', elapsed_ms: 5, timeout_ms: 15000 },
      { ref: 'frame-3', status: 'invalid_result', reason_code: 'null_result', elapsed_ms: 3, timeout_ms: 15000 },
      { ref: 'frame-4', status: 'not_attempted', reason_code: 'budget_exhausted', elapsed_ms: 0, timeout_ms: 0 },
    ]);
    for (const o of a.outcomes) {
      expect(o.ref).toMatch(/^frame-\d+$/);
      // sub_reason 只随 collector_error 出现
      if (o.reason_code !== 'collector_error') expect(o.sub_reason).toBeUndefined();
    }
    expect(a.frames_invalid).toBe(1);
  });

  it('AF-8: 与 legacy auto_ax 投影组合 —— 零记录保留 no-new-content，有记录保留 merged', () => {
    const zero = {
      ...describeAutoAx({ merged: false, framesRead: 0, summary: summarizeFrameRead([]) }),
      ...aggregateFrameStage({ frames: [], ledger: [], enumeration_status: 'no_frames', frames_enumerated: 0 }),
    };
    expect(zero.auto_ax).toBe('no-new-content');
    expect(zero.read_status).toBe('no_frames');
    expect(zero.enumeration_status).toBe('no_frames');

    const merged = {
      ...describeAutoAx({
        merged: true, framesRead: 1,
        summary: summarizeFrameRead([{ key: 'frame-1', src: 'https://a.test/x', tree: { children: [1] }, stats: { text_chars: 10, kept_chars: 10 } }]),
      }),
      ...aggregateFrameStage({
        frames: [{ key: 'frame-1', src: 'https://a.test/x', tree: { role: 'generic', children: [1] }, stats: { text_chars: 10, kept_chars: 10 } }],
        ledger: [led('frame-1', 'read')],
        enumeration_status: 'enumerated',
        frames_enumerated: 1,
      }),
    };
    expect(merged.auto_ax).toBe('merged');
    expect(merged.frames_read).toBe(1);
    expect(merged.nodes_added).toBe(1);
    expect(merged.text_coverage).toBe(1);
    expect(merged.frames).toEqual([{ ref: 'frame-1', src: 'https://a.test/x' }]);
    expect(merged.read_status).toBe('complete');
  });

  // ---- 冻结不变量的强制执行：自相矛盾的输入不允许进公共回执 ----

  it('AF-9: enumeration_failed 压制矛盾的 ledger/frames 输入 -> 计数全零、outcomes 清空、frames_enumerated=null', () => {
    const a = aggregateFrameStage({
      frames: [{ key: 'frame-1', tree: { children: [1] }, stats: { text_chars: 10, kept_chars: 10 } }],
      ledger: [led('frame-1', 'read')],
      enumeration_status: 'enumeration_failed',
      frames_enumerated: 99, // 矛盾：失败时必须是 null
    });
    expect(a.enumeration_status).toBe('enumeration_failed');
    expect(a.read_status).toBe('failed');
    expect(a.frames_enumerated).toBeNull();
    expect(a.frames_read).toBe(0);
    expect(a.nodes_added).toBe(0);
    expect(a.frames).toEqual([]);
    expect(a.outcomes).toEqual([]);
    expect(a.frames_attempted).toBe(0);
    expect(a.frames_collected).toBe(0);
    expect(a.frames_empty).toBe(0);
    expect(a.frames_failed).toBe(0);
    expect(a.frames_timed_out).toBe(0);
    expect(a.frames_invalid).toBe(0);
    expect(a.frames_not_attempted).toBe(0);
    expect(a.frames_unrepresented).toBe(0);
    expect(a.frames_context_failed).toBe(0);
    expect(a.frames_context_skipped).toBe(0);
  });

  it('AF-10: no_frames 压制矛盾的 ledger -> frames_enumerated=0、ledger/outcomes 清空、read_status=no_frames', () => {
    const a = aggregateFrameStage({
      frames: [{ key: 'frame-1', tree: { children: [1] }, stats: { text_chars: 5, kept_chars: 5 } }],
      ledger: [led('frame-1', 'read')],
      enumeration_status: 'no_frames',
      frames_enumerated: 3, // 矛盾：no_frames 必须是 0
    });
    expect(a.enumeration_status).toBe('no_frames');
    expect(a.read_status).toBe('no_frames');
    expect(a.frames_enumerated).toBe(0);
    expect(a.outcomes).toEqual([]);
    expect(a.frames).toEqual([]);
    expect(a.frames_attempted).toBe(0);
  });

  it('AF-11: enumerated 配无效 frames_enumerated（null/负数/非整数/缺失）-> 按 enumeration_failed 归一化', () => {
    for (const bad of [null, -1, 1.5, '2', undefined]) {
      const a = aggregateFrameStage({
        frames: [], ledger: [led('frame-1', 'empty')],
        enumeration_status: 'enumerated',
        frames_enumerated: bad,
      });
      expect(a.enumeration_status, String(bad) + ' -> enumeration_failed').toBe('enumeration_failed');
      expect(a.read_status).toBe('failed');
      expect(a.frames_enumerated).toBeNull();
      expect(a.outcomes).toEqual([]);
      expect(a.frames_attempted).toBe(0);
    }
    // 合法值原样保留
    const okA = aggregateFrameStage({ frames: [], ledger: [led('frame-1', 'empty')], enumeration_status: 'enumerated', frames_enumerated: 1 });
    expect(okA.frames_enumerated).toBe(1);
    expect(okA.read_status).toBe('complete');
  });

  it('AF-12: 坏槽位合成 canonical invalid_result/malformed_result —— 序号稳定、等式成立、无坏 ref/status 外泄', () => {
    const a = aggregateFrameStage({
      frames: [{ key: 'frame-1', tree: { role: 'generic', children: [] } }],
      ledger: [
        led('frame-1', 'read'),                                  // 槽0 合法
        { ref: 'axf-1-0', status: 'read' },                      // 槽1 ref 不是 frame-2 -> 合成
        { ref: 'frame-x', status: 'read' },                      // 槽2 ref 不合规 -> 合成
        { ref: 'frame-2', status: 'weird' },                     // 超出 N 的多余条目 -> 忽略
        null, 'nonsense',                                        // 非对象 -> 忽略
        { ref: 'frame-3' },                                      // 缺 status -> 忽略
      ],
      enumeration_status: 'enumerated',
      frames_enumerated: 3,
    });
    // 恰好每个枚举序号一个终态：合法槽原样，坏槽合成 canonical 形态
    expect(a.outcomes).toHaveLength(3);
    expect(a.outcomes).toEqual([
      { ref: 'frame-1', status: 'read', representation: 'nodes', gate_emitted: true, elapsed_ms: 0, timeout_ms: 0 },
      { ref: 'frame-2', status: 'invalid_result', reason_code: 'malformed_result', elapsed_ms: 0, timeout_ms: 0 },
      { ref: 'frame-3', status: 'invalid_result', reason_code: 'malformed_result', elapsed_ms: 0, timeout_ms: 0 },
    ]);
    expect(a.frames_collected).toBe(1);
    expect(a.frames_invalid).toBe(2);
    expect(a.frames_attempted).toBe(3);
    expect(a.frames_not_attempted).toBe(0);
    // 冻结等式：frames_enumerated === frames_attempted + frames_not_attempted
    expect(a.frames_enumerated).toBe(a.frames_attempted + a.frames_not_attempted);
    expect(a.read_status, '有 read 也有合成 invalid -> partial').toBe('partial');
    // 公共回执里没有任何坏 ref/status 泄漏
    for (const o of a.outcomes) {
      expect(o.ref).toMatch(/^frame-\d+$/);
      expect(['read', 'empty', 'failed', 'timed_out', 'invalid_result', 'not_attempted']).toContain(o.status);
    }
  });

  it('AF-14: 序号完备归一化 —— 缺槽/重复/错位补合成终态、enumerated+0 归一化为枚举失败、N 之外的多余条目被忽略', () => {
    // 1) 缺槽：只报了 frame-1，frame-2/frame-3 合成补齐，等式不破
    const missing = aggregateFrameStage({
      frames: [{ key: 'frame-1', tree: { role: 'generic', children: [1] }, stats: { text_chars: 10, kept_chars: 10 }, src: 's' }],
      ledger: [led('frame-1', 'read')],
      enumeration_status: 'enumerated',
      frames_enumerated: 3,
    });
    expect(missing.outcomes).toHaveLength(3);
    expect(missing.outcomes[1]).toEqual({ ref: 'frame-2', status: 'invalid_result', reason_code: 'malformed_result', elapsed_ms: 0, timeout_ms: 0 });
    expect(missing.outcomes[2]).toEqual({ ref: 'frame-3', status: 'invalid_result', reason_code: 'malformed_result', elapsed_ms: 0, timeout_ms: 0 });
    expect(missing.frames_enumerated).toBe(missing.frames_attempted + missing.frames_not_attempted);
    expect(missing.read_status).toBe('partial');
    expect(missing.frames_read).toBe(1);

    // 2) 重复 ref：槽1 又报 frame-1 -> 合成 frame-2；frame-3 槽位正常
    const dup = aggregateFrameStage({
      frames: [{ key: 'frame-1', tree: { role: 'generic', children: [] } }],
      ledger: [led('frame-1', 'read'), led('frame-1', 'read'), led('frame-3', 'empty')],
      enumeration_status: 'enumerated',
      frames_enumerated: 3,
    });
    expect(dup.outcomes.map((o) => o.ref)).toEqual(['frame-1', 'frame-2', 'frame-3']);
    expect(dup.outcomes[1]).toMatchObject({ status: 'invalid_result', reason_code: 'malformed_result' });
    expect(dup.outcomes[2]).toMatchObject({ status: 'empty' });
    expect(dup.frames_enumerated).toBe(dup.frames_attempted + dup.frames_not_attempted);

    // 3) 错位：按位置对号 —— 槽位上的 ref 不对就合成，错位条目不留痕
    const misordered = aggregateFrameStage({
      frames: [],
      ledger: [led('frame-2', 'read'), led('frame-1', 'read')],
      enumeration_status: 'enumerated',
      frames_enumerated: 2,
    });
    expect(misordered.outcomes).toEqual([
      { ref: 'frame-1', status: 'invalid_result', reason_code: 'malformed_result', elapsed_ms: 0, timeout_ms: 0 },
      { ref: 'frame-2', status: 'invalid_result', reason_code: 'malformed_result', elapsed_ms: 0, timeout_ms: 0 },
    ]);
    expect(misordered.frames_enumerated).toBe(misordered.frames_attempted + misordered.frames_not_attempted);

    // 4) enumerated/0 自相矛盾 -> 归一化为 enumeration_failed（0 属于 no_frames）
    const zero = aggregateFrameStage({ frames: [], ledger: [led('frame-1', 'read')], enumeration_status: 'enumerated', frames_enumerated: 0 });
    expect(zero.enumeration_status).toBe('enumeration_failed');
    expect(zero.read_status).toBe('failed');
    expect(zero.frames_enumerated).toBeNull();
    expect(zero.outcomes).toEqual([]);
    expect(zero.frames_attempted).toBe(0);

    // 5) N 之外的多余条目：不是被枚举的帧，不计数、不进 outcomes
    const extras = aggregateFrameStage({
      frames: [],
      ledger: [led('frame-1', 'empty'), led('frame-2', 'empty'), led('frame-3', 'read'), led('frame-4', 'empty')],
      enumeration_status: 'enumerated',
      frames_enumerated: 2,
    });
    expect(extras.outcomes).toHaveLength(2);
    expect(extras.outcomes.map((o) => o.ref)).toEqual(['frame-1', 'frame-2']);
    expect(extras.frames_enumerated).toBe(extras.frames_attempted + extras.frames_not_attempted);
    expect(extras.frames_read).toBe(0);
    expect(extras.read_status).toBe('complete');
  });

  it('AF-15: 冻结配对与次要 context —— 错配 reason 剥离、context 只属于 read、context 计数不越过 frames_collected', () => {
    const a = aggregateFrameStage({
      frames: [
        { key: 'frame-1', tree: { role: 'generic', children: [] } },
        { key: 'frame-6', tree: { role: 'generic', children: [] } },
      ],
      ledger: [
        { ref: 'frame-1', status: 'read', reason_code: 'execution_failed', representation: 'nodes', gate_emitted: true }, // 错配：read 不带 primary reason -> 剥离
        { ref: 'frame-2', status: 'empty', reason_code: 'deadline_exceeded' },      // 错配 -> 剥离
        { ref: 'frame-3', status: 'timed_out', reason_code: 'budget_exhausted' },   // 错配：timed_out 只收 deadline_exceeded -> 剥离
        { ref: 'frame-4', status: 'empty', context_status: 'failed' },              // context 只属于 read -> 不计数不序列化
        { ref: 'frame-5', status: 'failed', reason_code: 'collector_error', sub_reason: 'selector_error', context_status: 'skipped' }, // 同上
        { ref: 'frame-6', status: 'read', representation: 'nodes', gate_emitted: true, context_status: 'skipped', context_reason_code: 'gate_threshold' }, // 合法：read + skipped/gate_threshold
      ],
      enumeration_status: 'enumerated',
      frames_enumerated: 6,
    });
    // 1) 错配的 primary reason 全部剥离，status 本身保留
    expect(a.outcomes.find((o) => o.ref === 'frame-1').reason_code).toBeUndefined();
    expect(a.outcomes.find((o) => o.ref === 'frame-2').reason_code).toBeUndefined();
    expect(a.outcomes.find((o) => o.ref === 'frame-3')).toEqual({ ref: 'frame-3', status: 'timed_out', elapsed_ms: 0, timeout_ms: 0 });
    // 2) context 字段不出现在非 read 结局上（frame-5 的合法 collector_error/sub_reason 保留）
    expect(a.outcomes.find((o) => o.ref === 'frame-4')).toEqual({ ref: 'frame-4', status: 'empty', elapsed_ms: 0, timeout_ms: 0 });
    const f5 = a.outcomes.find((o) => o.ref === 'frame-5');
    expect(f5).toMatchObject({ status: 'failed', reason_code: 'collector_error', sub_reason: 'selector_error' });
    expect(f5.context_status).toBeUndefined();
    // 3) read 结局的 context 字段照常序列化
    expect(a.outcomes.find((o) => o.ref === 'frame-6')).toMatchObject({ context_status: 'skipped', context_reason_code: 'gate_threshold' });
    // 4) context 计数只从 read 里来，恒不超过 frames_collected
    expect(a.frames_context_failed).toBe(0);
    expect(a.frames_context_skipped).toBe(1);
    expect(a.frames_collected).toBe(2); // frame-1 与 frame-6 两次 primary read
    expect(a.frames_context_failed <= a.frames_collected).toBe(true);
    expect(a.frames_context_skipped <= a.frames_collected).toBe(true);
    expect(a.frames_attempted).toBe(6);
    expect(a.frames_enumerated).toBe(a.frames_attempted + a.frames_not_attempted);
  });

  it('AF-13: reason/sub_reason/context 走封闭枚举 —— 未知值剔除，budget_exhausted 只属于 not_attempted', () => {
    const a = aggregateFrameStage({
      frames: [
        { key: 'frame-1', tree: { role: 'generic', children: [] } },
        { key: 'frame-5', tree: { role: 'generic', children: [] } },
        { key: 'frame-6', tree: { role: 'generic', children: [] } },
      ],
      ledger: [
        { ref: 'frame-1', status: 'read', representation: 'nodes', gate_emitted: true, reason_code: 'budget_exhausted' },                    // 不是 not_attempted -> 剔除 reason
        { ref: 'frame-2', status: 'failed', reason_code: 'made_up_reason' },                    // 越枚举 -> 剔除
        { ref: 'frame-3', status: 'failed', reason_code: 'collector_error', sub_reason: 'made_up_sub' }, // sub 越枚举 -> 剔除
        { ref: 'frame-4', status: 'failed', reason_code: 'execution_failed', sub_reason: 'no_document_body' }, // sub 不属于 collector_error -> 剔除
        { ref: 'frame-5', status: 'read', representation: 'nodes', gate_emitted: true, context_status: 'half-read' },                        // context 越枚举 -> 整组剔除
        { ref: 'frame-6', status: 'read', representation: 'nodes', gate_emitted: true, context_status: 'skipped', context_reason_code: 'made_up_ctx' }, // ctx reason 越枚举 -> 只留 context_status
        { ref: 'frame-7', status: 'failed', reason_code: 'collector_error', sub_reason: 'selector_error' }, // 合法
      ],
      enumeration_status: 'enumerated',
      frames_enumerated: 7,
    });
    expect(a.outcomes.find((o) => o.ref === 'frame-1').reason_code).toBeUndefined();
    expect(a.outcomes.find((o) => o.ref === 'frame-2').reason_code).toBeUndefined();
    expect(a.outcomes.find((o) => o.ref === 'frame-3').sub_reason).toBeUndefined();
    expect(a.outcomes.find((o) => o.ref === 'frame-4').sub_reason).toBeUndefined();
    expect(a.outcomes.find((o) => o.ref === 'frame-5').context_status).toBeUndefined();
    const f6 = a.outcomes.find((o) => o.ref === 'frame-6');
    expect(f6.context_status).toBe('skipped');
    expect(f6.context_reason_code).toBeUndefined();
    expect(a.outcomes.find((o) => o.ref === 'frame-7')).toMatchObject({ reason_code: 'collector_error', sub_reason: 'selector_error' });
    // 所有出现在 outcomes 上的 status/ref 都是封闭形状
    for (const o of a.outcomes) {
      expect(['read', 'empty', 'failed', 'timed_out', 'invalid_result', 'not_attempted']).toContain(o.status);
      expect(o.ref).toMatch(/^frame-\d+$/);
    }
  });
});

// ============================================================================
// P3 — record ↔ ledger canonical invariant（对抗矩阵）
//
// 铁律：一条 primary read 只有在 ledger 说 read+gate_emitted **且** frames[]
// 里恰好一条配对 record 时才算"收集到"。任何一侧缺席/重复/形状不对 → 该槽
// 归一化 invalid_result/malformed_result，record 一并丢弃；公共回执绝不宣称
// 一次没被证实的主读是合法收集。
// ============================================================================
describe('P3 aggregateFrameStage — record/ledger 一致性（对抗矩阵）', () => {
  const rec = (key, extra = {}) => ({
    key,
    src: 'https://f.test/' + key,
    tree: { role: 'generic', children: [] },
    ...extra,
  });
  const eq = (a) => {
    expect(a.frames_collected, 'frames_collected === frames_read + frames_unrepresented')
      .toBe(a.frames_read + a.frames_unrepresented);
    expect(a.frames_enumerated, 'frames_enumerated === attempted + not_attempted')
      .toBe(a.frames_attempted + a.frames_not_attempted);
  };
  const malformed = (ref) => ({ ref, status: 'invalid_result', reason_code: 'malformed_result', elapsed_ms: 0, timeout_ms: 0 });

  it('INV-1: 合法配对 → frames 按槽位顺序投影，计数全部来自归一化结果', () => {
    const a = aggregateFrameStage({
      frames: [rec('frame-1')],
      ledger: [led('frame-1', 'read')],
      enumeration_status: 'enumerated',
      frames_enumerated: 1,
    });
    expect(a.frames).toEqual([{ ref: 'frame-1', src: 'https://f.test/frame-1' }]);
    expect(a.outcomes).toEqual([{ ref: 'frame-1', status: 'read', representation: 'nodes', gate_emitted: true, elapsed_ms: 0, timeout_ms: 0 }]);
    expect(a.frames_read).toBe(1);
    expect(a.frames_collected).toBe(1);
    expect(a.frames_invalid).toBe(0);
    expect(a.read_status).toBe('complete');
    eq(a);
  });

  it('INV-2: text_only + gate=false 是唯一合法的"无 record 的成功"', () => {
    const a = aggregateFrameStage({
      frames: [],
      ledger: [led('frame-1', 'read', { representation: 'text_only', gate_emitted: false, context_status: 'skipped', context_reason_code: 'gate_threshold' })],
      enumeration_status: 'enumerated',
      frames_enumerated: 1,
    });
    expect(a.frames).toEqual([]);
    expect(a.outcomes).toEqual([{ ref: 'frame-1', status: 'read', representation: 'text_only', gate_emitted: false, context_status: 'skipped', context_reason_code: 'gate_threshold', elapsed_ms: 0, timeout_ms: 0 }]);
    expect(a.frames_read).toBe(0);
    expect(a.frames_collected).toBe(1);
    expect(a.frames_unrepresented).toBe(1);
    expect(a.read_status).toBe('complete');
    eq(a);
  });

  it('INV-3: 已出 gate 的 read 缺 record / 重复 record / 错 key / 坏 tree → 槽位作废且 record 不进 frames', () => {
    const cases = [
      ['missing record', [], malformed('frame-1')],
      ['duplicate record', [rec('frame-1'), rec('frame-1')], malformed('frame-1')],
      ['wrong key', [rec('frame-01')], malformed('frame-1')],
      ['tree without role', [{ key: 'frame-1', tree: { children: [] } }], malformed('frame-1')],
      ['tree is an array', [{ key: 'frame-1', tree: [] }], malformed('frame-1')],
      ['record not an object', ['nonsense'], malformed('frame-1')],
      ['gate=false on nodes', [rec('frame-1')], malformed('frame-1')],
    ];
    for (const [label, frames, outcome] of cases) {
      const gate = label === 'gate=false on nodes' ? false : true;
      const a = aggregateFrameStage({
        frames,
        ledger: [led('frame-1', 'read', { representation: 'nodes', gate_emitted: gate })],
        enumeration_status: 'enumerated',
        frames_enumerated: 1,
      });
      expect(a.outcomes, label).toEqual([outcome]);
      expect(a.frames, label).toEqual([]);
      expect(a.frames_read, label).toBe(0);
      expect(a.frames_collected, label).toBe(0);
      expect(a.frames_invalid, label).toBe(1);
      expect(a.read_status, label).toBe('failed');
      eq(a);
    }
  });

  it('INV-4: non-read 槽位带 record → 降级 malformed；枚举范围外的 record 忽略', () => {
    const onEmpty = aggregateFrameStage({
      frames: [rec('frame-1')],
      ledger: [led('frame-1', 'empty')],
      enumeration_status: 'enumerated',
      frames_enumerated: 1,
    });
    expect(onEmpty.outcomes).toEqual([malformed('frame-1')]);
    expect(onEmpty.frames).toEqual([]);
    expect(onEmpty.frames_read).toBe(0);
    expect(onEmpty.read_status).toBe('failed');
    eq(onEmpty);

    const extra = aggregateFrameStage({
      frames: [rec('frame-1'), rec('frame-2')],
      ledger: [led('frame-1', 'read')],
      enumeration_status: 'enumerated',
      frames_enumerated: 1,
    });
    expect(extra.frames).toEqual([{ ref: 'frame-1', src: 'https://f.test/frame-1' }]);
    expect(extra.frames_read).toBe(1);
    expect(extra.outcomes).toHaveLength(1);
    eq(extra);
  });

  it('INV-5: 传入的 frames_read / frames_collected 一律忽略，等式由归一化结果决定', () => {
    const a = aggregateFrameStage({
      frames: [rec('frame-1')],
      ledger: [led('frame-1', 'read')],
      frames_read: 99,
      frames_collected: 99,
      enumeration_status: 'enumerated',
      frames_enumerated: 1,
    });
    expect(a.frames_read).toBe(1);
    expect(a.frames_collected).toBe(1);
    eq(a);
  });
});


describe('P3 normalizeFrameStageRecords — shared normalization contract', () => {
  const frame = (key) => ({ key, tree: { role: 'generic', children: [] }, stats: { text_chars: 1, kept_chars: 1 } });
  const ledger = (ref, status, extra = {}) => ({ ref, status, ...(status === 'read' ? { representation: 'nodes', gate_emitted: true } : {}), ...extra });

  it('NFR-1: normalizer returns full matched records and normalized result without mutating input', () => {
    const input = { frames: [frame('frame-1')], ledger: [ledger('frame-1', 'read')], enumeration_status: 'enumerated', frames_enumerated: 1 };
    const before = JSON.stringify(input);
    const n = normalizeFrameStageRecords(input);
    expect(n.coherent).toBe(true);
    expect(n.frames).toEqual(input.frames);
    expect(n.result.frames).toEqual(input.frames);
    expect(n.ledger[0].status).toBe('read');
    expect(JSON.stringify(input)).toBe(before);
    expect(n.frames).not.toBe(input.frames);
  });

  it('NFR-2: a contradictory record against non-read slot is rejected and marks coverage incoherent', () => {
    const n = normalizeFrameStageRecords({ frames: [frame('frame-1')], ledger: [ledger('frame-1', 'empty')], enumeration_status: 'enumerated', frames_enumerated: 1 });
    expect(n.coherent).toBe(false);
    expect(n.frames).toEqual([]);
    expect(n.result.frames).toEqual([]);
    expect(n.ledger[0]).toMatchObject({ status: 'invalid_result', reason_code: 'malformed_result' });
  });

  it('NFR-3: malformed/unkeyed in-range record and malformed ledger slot fail coherence closed', () => {
    const malformedKey = normalizeFrameStageRecords({ frames: [{ key: 'bad-key', tree: { role: 'generic' } }], ledger: [ledger('frame-1', 'empty')], enumeration_status: 'enumerated', frames_enumerated: 1 });
    expect(malformedKey.coherent).toBe(false);
    const malformedLedger = normalizeFrameStageRecords({ frames: [], ledger: [], enumeration_status: 'enumerated', frames_enumerated: 1 });
    expect(malformedLedger.coherent).toBe(false);
    expect(malformedLedger.ledger[0]).toMatchObject({ status: 'invalid_result', reason_code: 'malformed_result' });
  });

  it('NFR-4: no_frames/enumeration_failed only coherent when producer supplies their canonical empty shape', () => {
    expect(normalizeFrameStageRecords({ frames: [], ledger: [], enumeration_status: 'no_frames', frames_enumerated: 0 }).coherent).toBe(true);
    expect(normalizeFrameStageRecords({ frames: [frame('frame-1')], ledger: [], enumeration_status: 'no_frames', frames_enumerated: 0 }).coherent).toBe(false);
    expect(normalizeFrameStageRecords({ frames: [], ledger: [], enumeration_status: 'enumeration_failed', frames_enumerated: null }).coherent).toBe(true);
  });
});
