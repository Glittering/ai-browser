'use strict';
// shared/fill.cjs — browse_fill 的编排（纯逻辑，依赖注入，可真执行单测）。
//
// 为什么不在 page_manager 里直接写：那会让"三步顺序 / matched 判定 / 不点保存"
// 只能在真 Electron 环境里验证，而 CI 不跑 Electron。抽出来之后 fill 的契约
// 可以被 tests/test_fill.js 真跑真断言，page_manager 只负责把 getTree /
// executeAction 两个方法绑进来。
//
// 三步复用既有能力，这里只决定**顺序和回执形状**：
//   getTree(interactive) → findField → setContent → get_value → matched。
// 不点保存：业务决策不属于 fill。
const { findField, norm } = require('./field_match.cjs');

async function runFill(deps, field, value, tabId) {
  const text = String(value == null ? '' : value);
  const tree = await deps.getTree(tabId);
  const match = findField(tree, field);
  if (!match.ok) {
    return { success: false, error: `field_${match.reason}`, field,
      ...(match.candidates ? { candidates: match.candidates } : {}),
      hint: match.reason === 'ambiguous'
        ? 'Multiple fields match; narrow the name or use browse_act with an id from browse_get_tree.'
        : 'Use browse_get_tree to see the exact field label, then retry with that name.' };
  }
  const wrote = await deps.setContent(match.id, text);
  if (!wrote || !wrote.success) {
    return { success: false, error: 'fill_input_failed', field, target: match.id,
      ...(wrote && wrote.error ? { input_error: wrote.error } : {}) };
  }
  const read = await deps.getValue(match.id);
  // get_value 的回执字段是 `value`（见 _getValue → valueContract.getValueResult），
  // 不是 `text`。按 text 读会静默拿到 null → matched:false —— 值本来就写对了，
  // 回执却谎报没对上。这类"两层契约不同名"的事故在本项目里反复出现过。
  const readback = read && read.success && typeof read.value === 'string' ? read.value : null;
  const matched = readback !== null && norm(readback) === norm(text);
  return {
    success: true,
    field,
    target: match.id,
    matched,
    value_readback: readback,
    committed_by_blur: wrote.committed_by_blur === true,
    ...(readback === null && read && read.error ? { read_error: read.error } : {}),
    ...(matched ? {} : { hint: 'Value written but readback differs — read the tree before saving; the field may normalize or reject input.' }),
  };
}

module.exports = { runFill };
