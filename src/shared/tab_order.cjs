// shared/tab_order.cjs — 标签条顺序的唯一判据（纯函数，不碰 Electron）。
//
// 排序单位是「块」：
//   - 人的每一页各自是一块；
//   - 每个标签组（agent / 无痕）整体是一块，位置取组里第一页出现的位置，
//     组内其余页不再单独占位。
// 标签栏与侧栏都按这个顺序显示；主进程的 this.tabs Map 顺序就是这份顺序。
// 拖拽排序也在这里算：把被拖的块从序列里摘出来，插到目标块之前（或末尾）。
'use strict';

const HUMAN = 'human';

function keyOf(kind, id) {
  return (kind === 'group' ? 'group:' : 'tab:') + String(id);
}

/**
 * 把扁平的标签列表折叠成块序列。
 * @param {Array<{id: number|string, group?: string}>} entries
 * @returns {Array<{key: string, kind: 'tab'|'group', id: number|string, ids: Array<number|string>}>}
 */
function blocksOf(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const blocks = [];
  const byGroup = new Map();
  for (const e of list) {
    if (!e || e.id === undefined || e.id === null) continue;
    const gid = e.group || HUMAN;
    if (gid === HUMAN) {
      blocks.push({ key: keyOf('tab', e.id), kind: 'tab', id: e.id, ids: [e.id] });
      continue;
    }
    let b = byGroup.get(gid);
    if (!b) {
      b = { key: keyOf('group', gid), kind: 'group', id: gid, ids: [] };
      byGroup.set(gid, b);
      blocks.push(b);
    }
    b.ids.push(e.id);
  }
  return blocks;
}

/**
 * 计算拖拽后的扁平 id 顺序。
 * @param {Array<{id: number|string, group?: string}>} entries 当前顺序
 * @param {{kind: 'tab'|'group', id: number|string, before: {kind: 'tab'|'group', id: number|string}|null}} spec
 *   before=null 表示移到末尾；before 指向的块必须仍在序列中。
 * @returns {Array<number|string>|null} 新顺序；目标/来源不存在时返回 null（不做任何移动）
 */
function reorderIds(entries, spec) {
  const s = spec || {};
  if (s.kind !== 'tab' && s.kind !== 'group') return null;
  if (s.id === undefined || s.id === null) return null;
  const movingKey = keyOf(s.kind, s.id);
  const blocks = blocksOf(entries);
  const mIdx = blocks.findIndex((b) => b.key === movingKey);
  if (mIdx < 0) return null;

  let targetKey = null;
  if (s.before) {
    if (s.before.kind !== 'tab' && s.before.kind !== 'group') return null;
    if (s.before.id === undefined || s.before.id === null) return null;
    targetKey = keyOf(s.before.kind, s.before.id);
  }

  const moving = blocks[mIdx];
  const rest = blocks.filter((_, i) => i !== mIdx);
  let insertAt = rest.length;
  if (targetKey !== null) {
    const idx = rest.findIndex((b) => b.key === targetKey);
    if (idx < 0) return null;
    insertAt = idx;
  }
  rest.splice(insertAt, 0, moving);

  const out = [];
  for (const b of rest) {
    for (const id of b.ids) out.push(id);
  }
  return out;
}

module.exports = { HUMAN, blocksOf, reorderIds };
