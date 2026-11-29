// tests/test_fill.js — browse_fill（语义级按字段名填写 + 回读）的判据。
//
// 事故（2026-11-29）：agent 拿外部 Computer Use 的 set_value 改 DOM，
// 页面看着变了、保存的还是旧值。根因是那条路不经过页面 JS 事件，
// React 的 state 从没更新。browse_fill 把"按字段名定位 + 受信输入 + 回读"
// 收进一个工具，让正确性成为接口契约而不是调用方的记忆义务。
//
// 这里钉三件事：
//   1. findField 只认可编辑节点，精确 > 包含，多义要报候选不静默取第一个；
//   2. fill 串起 get_tree → setContent → get_value 三步，且回执带 matched；
//   3. fill 绝不点保存 —— 业务决策留给调用方。

import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { findField, isEditable } = require('../src/shared/field_match.cjs');

function tree(...nodes) {
  return { id: 'root', role: 'document', children: nodes };
}
function input(id, label, extra = {}) {
  return { id, role: 'textbox', label, actions: ['type', 'setContent'], ...extra };
}

describe('FILL-1: findField 只认可编辑节点', () => {
  it('按钮/容器/只读文本即使 label 完全相同也不算命中', () => {
    const t = tree(
      { id: 'b', role: 'button', label: '商品标题', actions: ['click'] },
      { id: 'x', role: 'generic', label: '商品标题', children: [input('in', '副标题')] },
      input('hit', '商品标题')
    );
    const r = findField(t, '商品标题');
    expect(r.ok).toBe(true);
    expect(r.id).toBe('hit');
  });

  it('combobox / textarea / 带 type 动作的自定义节点也算可编辑', () => {
    expect(isEditable({ role: 'combobox', label: '类目' })).toBe(true);
    expect(isEditable({ role: 'textarea', label: '详情' })).toBe(true);
    expect(isEditable({ role: 'generic', actions: ['setContent'] })).toBe(true);
  });

  it('树里没有任何可编辑节点 → no_editable_fields，不猜', () => {
    const r = findField(tree({ id: 'b', role: 'button', label: '商品标题' }), '商品标题');
    expect(r).toMatchObject({ ok: false, reason: 'no_editable_fields' });
  });
});

describe('FILL-2: 精确优先，多义报候选', () => {
  it('精确匹配压过包含匹配', () => {
    const t = tree(
      input('a', '商品标题（主）'),
      input('b', '商品标题')
    );
    expect(findField(t, '商品标题')).toMatchObject({ ok: true, id: 'b' });
  });

  it('包含匹配唯一时命中', () => {
    const t = tree(input('a', '请输入商品标题'), input('b', '价格'));
    expect(findField(t, '商品标题')).toMatchObject({ ok: true, id: 'a' });
  });

  it('两个字段都精确命中 → ambiguous，列出候选而不是取第一个', () => {
    const t = tree(input('a', '标题'), input('b', '标题'));
    const r = findField(t, '标题');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('ambiguous');
    expect(r.candidates.map((c) => c.id)).toEqual(['a', 'b']);
  });

  it('找不到 → not_found，带上树里的字段名供调用方改正', () => {
    const t = tree(input('a', '标题'), input('b', '价格'));
    const r = findField(t, '库存');
    expect(r).toMatchObject({ ok: false, reason: 'not_found' });
    expect(r.candidates.map((c) => c.label)).toContain('价格');
  });

  it('大小写 / 多余空白不影响中文和英文匹配', () => {
    const t = tree(input('a', 'Product Title'));
    expect(findField(t, '  product   title ')).toMatchObject({ ok: true, id: 'a' });
  });
});

describe('FILL-3: runFill 真执行编排与回执契约', () => {
  const { runFill } = require('../src/shared/fill.cjs');

  function deps(overrides = {}) {
    const calls = [];
    return {
      calls,
      getTree: async () => { calls.push('get_tree'); return overrides.tree || tree(input('e:1', '商品标题')); },
      setContent: async (id, text) => {
        calls.push(`setContent:${id}:${text}`);
        return overrides.write || { success: true, committed_by_blur: true };
      },
      getValue: async (id) => {
        calls.push(`get_value:${id}`);
        return { success: true, value: overrides.readback !== undefined ? overrides.readback : 'Stairs2' };
      },
    };
  }

  it('成功路径：三步顺序正确，回执带 matched / readback / blur 标记', async () => {
    const d = deps();
    const r = await runFill(d, '商品标题', 'Stairs2');
    expect(r).toMatchObject({
      success: true, target: 'e:1', matched: true,
      value_readback: 'Stairs2', committed_by_blur: true,
    });
    expect(d.calls).toEqual(['get_tree', 'setContent:e:1:Stairs2', 'get_value:e:1']);
    // 关键契约：fill 绝不点保存
    expect(d.calls.some((c) => c.startsWith('click'))).toBe(false);
  });

  it('回读不一致 → matched:false + 提示先读树，不谎报成功', async () => {
    const d = deps({ readback: '旧标题' });
    const r = await runFill(d, '商品标题', '新标题');
    expect(r.success).toBe(true);
    expect(r.matched).toBe(false);
    expect(r.value_readback).toBe('旧标题');
    expect(r.hint).toMatch(/read the tree before saving/);
  });

  it('输入失败 → 不回读、不谎报，带出底层错误', async () => {
    const d = deps({ write: { success: false, error: 'Input not verified' } });
    const r = await runFill(d, '商品标题', 'x');
    expect(r).toMatchObject({ success: false, error: 'fill_input_failed', input_error: 'Input not verified' });
    expect(d.calls).toEqual(['get_tree', 'setContent:e:1:x']);
  });

  it('字段找不到 → 不写任何东西，报出候选字段名', async () => {
    const d = deps({ tree: tree(input('a', '标题'), input('b', '价格')) });
    const r = await runFill(d, '库存', '10');
    expect(r).toMatchObject({ success: false, error: 'field_not_found' });
    expect(r.candidates.map((c) => c.label)).toContain('价格');
    expect(d.calls).toEqual(['get_tree']);
  });

  it('多义 → 不猜、不写，列出候选', async () => {
    const d = deps({ tree: tree(input('a', '标题'), input('b', '标题')) });
    const r = await runFill(d, '标题', 'x');
    expect(r).toMatchObject({ success: false, error: 'field_ambiguous' });
    expect(r.candidates.map((c) => c.id)).toEqual(['a', 'b']);
    expect(d.calls).toEqual(['get_tree']);
  });

  it('get_value 回执字段必须是 value（不是 text）—— 防两层契约漂移', async () => {
    const d = deps();
    d.getValue = async () => ({ success: true, text: 'Stairs2' }); // 故意用错字段名
    const r = await runFill(d, '商品标题', 'Stairs2');
    expect(r.matched, '只给 text 时不能谎报 matched —— get_value 真回执是 value').toBe(false);
    expect(r.value_readback).toBe(null);
  });

  it('回执失败（字段被页面拒读）→ read_error 明说，不拿空值当matched', async () => {
    const d = deps();
    d.getValue = async () => ({ success: false, error: 'sensitive_value_not_readable' });
    const r = await runFill(d, '商品标题', 'x');
    expect(r).toMatchObject({ success: true, matched: false, read_error: 'sensitive_value_not_readable' });
    expect(r.value_readback).toBe(null);
  });

  it('page_manager 的 fill 把依赖绑齐：getTree 用 interactive、三步都走 executeAction', () => {
    // URL.pathname 在 Windows 上带前导 `/D:/...`，再拼盘符会变成 `D:\D:\...`；
    // fileURLToPath 才是跨平台的正解。
    const src = require('node:fs').readFileSync(
      fileURLToPath(new URL('../src/main/page_manager.js', import.meta.url)), 'utf8');
    const at = src.indexOf('  async fill(field, value, tabId)');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf('  async executeAction(', at));
    expect(body).toMatch(/subset: 'interactive'/);
    expect(body).toMatch(/fillEngine\.runFill/);
    expect(body).toMatch(/executeAction\('setContent'/);
    expect(body).toMatch(/executeAction\('get_value'/);
  });
});
