// src/shared/frame_probe.cjs — 跨进程子帧（OOPIF）探测的纯函数部分
//
// 背景（B站图文编辑器隐形两小时的事故）：站点把富文本编辑器放进跨进程
// iframe。同源 DOM 通路（preload extractor 的 contentDocument 递归）对
// OOPIF 恒返回 null，于是那部分内容在默认语义树里**完全不存在** —— 不是
// "读出来是空的"，是连占位都没有。能救场的只有 AX 路径（getFullAXTree
// 走 CDP，天生跨帧），但调用方无从知道该切过去。
//
// 本模块只放纯函数：探测本身在 extractor 里（要 DOM），判定与摘要放这里
// （要可单测，且 page_manager 的自动路由要用同一把尺）。

'use strict';

/**
 * 汇总 extractor 收集到的不可读子帧。
 * @param {Array<{id:string,src:string,width:number,height:number}>} frames
 * @returns {{count:number, visible_count:number, suggestion:string|null}}
 */
function summarizeOpaqueFrames(frames) {
  const list = Array.isArray(frames) ? frames.filter((f) => f && typeof f === 'object') : [];
  const visible = list.filter((f) => (f.width || 0) > 0 && (f.height || 0) > 0);
  if (!list.length) {
    return { count: 0, visible_count: 0, suggestion: null };
  }
  return {
    count: list.length,
    visible_count: visible.length,
    // 建议文案里必须出现 ax:true —— 那是唯一的补救通路，且此前无任何地方
    // 告诉调用方它存在。
    suggestion: 'page has cross-process iframe(s) whose content is invisible to the default DOM read path — retry with get_tree {ax:true} (CDP Accessibility reads across frames)',
  };
}

/**
 * 是否值得为这批帧自动补一次 AX 读取。
 * 判定故意保守：只有"确有可见的不可读帧"才自动路由。不可见的帧（width/height
 * 为 0，通常是埋点/广告帧）不值得让每次 get_tree 都多付一次 CDP 往返。
 */
function shouldAutoAx(summary) {
  return !!(summary && typeof summary.visible_count === 'number' && summary.visible_count > 0);
}

/**
 * 把"读了几个帧、并进去多少东西、帧里还有多少字没进树"算成可核对的数字。
 *
 * 存在的理由（某教学平台事故）：describeAutoAx 的 `merged` 判据是
 * `frames.length > 0` —— 也就是"我确实拼进去了一些节点"。实测那个页面上拼进
 * 去的只有一个搜索框，正文（章节列表）一个字都没有，回执却是
 * `{auto_ax:'merged', frames_read:1}`。调用方看到 merged 会认为"内容读到了"，
 * 于是一路往下操作，拿到的全是 target_not_found。
 *
 * "我试过了"和"成功了"必须能分开。这里产出三个测量值：
 *   nodes_added   —— 真的并进树里的节点数（可以说 1）
 *   text_coverage —— 帧里看得见的文字有多少进了树（0.01 一眼就知道不对）
 *   frames[].src  —— 帧的绝对地址，树里读不到时唯一的可靠退路
 *
 * @param {Array<{key:string,label?:string,src?:string,tree?:object,stats?:object}>} frames
 */
function summarizeFrameRead(frames) {
  const list = (Array.isArray(frames) ? frames : []).filter((f) => f && f.key);
  if (!list.length) {
    return { frames_read: 0, nodes_added: 0, text_coverage: null, frames: [] };
  }
  let nodesAdded = 0;
  let chars = 0;
  let keptChars = 0;
  const per = [];
  for (const f of list) {
    const st = f.stats && typeof f.stats === 'object' ? f.stats : {};
    const nodes = f.tree && Array.isArray(f.tree.children) ? f.tree.children.length : 0;
    nodesAdded += nodes;
    const c = Number(st.text_chars) || 0;
    const k = Number(st.kept_chars) || 0;
    chars += c;
    keptChars += k;
    per.push({
      ref: f.key,
      src: f.src || null,
      nodes,
      // 帧里可见文本的字符数：0 表示这一帧本身是空的/纯 widgets，不是我们漏了。
      chars: c,
    });
  }
  // 帧里一个字都没有时不报覆盖率 —— 报 0 会被读成"我们没读到"，而事实是
  // "这帧没有可读的文字"。两种情况必须分开。
  const coverage = chars > 0 ? Math.round(Math.min(1, keptChars / chars) * 100) / 100 : null;
  return { frames_read: list.length, nodes_added: nodesAdded, text_coverage: coverage, frames: per };
}

/**
 * 自动 AX 读取的结果如何写进 context.frame_hints。
 * 三种结局分开说：合并成功 / 合并没有新内容 / AX 本身失败。调用方需要能
 * 区分"已经尽力了"和"还有一条没走过的路"。
 *
 * 另外附带 summarizeFrameRead 的测量值（能算多少算多少）：`merged` 只说
 * "拼进去了"，`nodes_added` 与 `text_coverage` 才说"拼进去的是什么"。
 */
function describeAutoAx(outcome) {
  const o = outcome && typeof outcome === 'object' ? outcome : {};
  if (o.merged) {
    const h = { auto_ax: 'merged', frames_read: Number(o.framesRead) || 0 };
    const s = o.summary && typeof o.summary === 'object' ? o.summary : null;
    if (s) {
      if (typeof s.nodes_added === 'number') h.nodes_added = s.nodes_added;
      if (s.text_coverage != null) h.text_coverage = s.text_coverage;
      if (Array.isArray(s.frames) && s.frames.length) {
        // 只留 ref/src —— 调用方要的是"去哪读剩下那部分"，不是统计表。
        h.frames = s.frames.map((f) => ({ ref: f.ref, src: f.src }));
      }
    }
    return h;
  }
  if (o.error) {
    return { auto_ax: 'failed', reason: String(o.error) };
  }
  return { auto_ax: 'no-new-content' };
}

/**
 * 把子帧读到的"该填什么 / 错在哪"合进顶层 context。
 *
 * 为什么需要：extractPageContext 只在顶层文档里扫描，而真正要填的字段常常在
 * 跨进程子帧里（B站图文的标题框、掘金编辑器）。于是 required_hints 和
 * validation_errors 会在**最需要它们的那一类页面上**恰好为空 —— 这比没有这个
 * 字段更糟，因为调用方会读成"这页没有必填项"。
 *
 * 纯函数：不读 DOM、不改入参。子帧来源的条目带 frame 字段，调用方能看出它
 * 不是顶层文档说的。
 */
function mergeFrameContext(ctx, frames) {
  const base = ctx && typeof ctx === 'object' ? ctx : {};
  const hints = Array.isArray(base.required_hints) ? base.required_hints.slice() : [];
  const ves = Array.isArray(base.validation_errors) ? base.validation_errors.slice() : [];
  const seenHint = new Set(hints);
  const seenVE = new Set(ves.map((e) => (e && e.near ? e.near : '') + '\u0000' + ((e && e.text) || '')));
  let added = 0;
  for (const f of frames || []) {
    const fc = f && f.context;
    if (!fc) continue;
    const where = f.key || f.label || 'subframe';
    for (const h of fc.required_hints || []) {
      const t = String(h || '').trim();
      if (!t || seenHint.has(t)) continue;
      seenHint.add(t);
      hints.push(t);
      added += 1;
    }
    for (const e of fc.validation_errors || []) {
      const text = String((e && e.text) || '').trim();
      if (!text) continue;
      const near = String((e && e.near) || '');
      const key = near + '\u0000' + text;
      if (seenVE.has(key)) continue;
      seenVE.add(key);
      ves.push({ text, near, frame: where });
      added += 1;
    }
  }
  if (!added) return null;
  const out = {};
  if (hints.length) out.required_hints = hints.slice(0, 40);
  if (ves.length) out.validation_errors = ves.slice(0, 30);
  out.frame_context_merged = added;
  return out;
}

/**
 * `frame-N` → 子帧序号 N。不是门节点 ref 时返回 null。
 *
 * 为什么需要：src/shared/tree_observation_ops.js#mergeFrameTrees 负责子帧门节点
 * 的构造（child-frame gate construction）。它把**被成功读回的**每个子帧挂成
 * 一个 gate 节点，id 就是 `frame-N`。它在页面里**没有对应元素**，所以"按
 * data-ai-id 找元素"这条路对它永远失败 —— 实测 `ui.evaluate {frame_ref:"frame-1"}` 报
 * frame_not_found，而语义树里明明写着 frame-1。树里出现的 ref 必须能用。
 */
function gateFrameIndex(aiId) {
  const m = /^frame-(\d+)$/.exec(String(aiId == null ? '' : aiId));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

/**
 * 按 `frame-N` 从**子帧列表**（已排除主帧、保持 framesInSubtree 顺序）里取帧。
 * 序号口径必须与 _readOopifFrames 完全一致：第 N 个非主帧，且读不到的帧也占号
 * —— 两边不同步的话，`frame-2` 会指向另一个帧，比"找不到"更危险。
 */
function pickSubframe(subs, aiId) {
  const idx = gateFrameIndex(aiId);
  if (idx == null) return null;
  const list = Array.isArray(subs) ? subs : [];
  return list[idx - 1] || null;
}

// 封闭枚举（ER-007 冻结词表）。公共回执绝不透传任意的 status/reason/ref 字符串。
const FRAME_STATUSES = new Set(['read', 'empty', 'failed', 'timed_out', 'invalid_result', 'not_attempted']);
// primary reason_code 与 status 的冻结配对：read/empty 不带 primary 理由；
// failed -> execution_failed|collector_error（collector_error 才允许携带封闭
// 枚举内的 sub_reason）；timed_out -> deadline_exceeded；
// invalid_result -> null_result|malformed_result；not_attempted -> budget_exhausted。
// 错配的理由就地剥离 —— 自相矛盾的 outcome 不许透传给调用方。
const FRAME_STATUS_REASONS = {
  read: null,
  empty: null,
  failed: new Set(['execution_failed', 'collector_error']),
  timed_out: new Set(['deadline_exceeded']),
  invalid_result: new Set(['null_result', 'malformed_result']),
  not_attempted: new Set(['budget_exhausted']),
};
const FRAME_SUB_REASONS = new Set(['no_document_body', 'selector_error']);
const FRAME_CONTEXT_STATUSES = new Set(['read', 'failed', 'skipped']);
const FRAME_CONTEXT_REASONS = new Set(['execution_failed', 'deadline_exceeded', 'gate_threshold', 'budget_exhausted']);

// —— record ↔ ledger 一致性（canonical invariant）——
//
// 一次 primary read 是否"真的收集到了帧"，必须由**两边同时**作证：ledger 说
// read + gate_emitted，frames[] 里恰好有一条 key 对得上的 record。此前
// frames_read 直接取原始 frames.length —— 一条 ledger 说 read、却没有任何
// record 的帧，会同时被算成"收集成功"和"没有记录"，两个口径各自自洽、彼此
// 矛盾。这里把两者归一成一个口径：**只有配对成功的 read 才是收集到的帧**。
//
// 只校验**最小契约**（对象、精确 key、tree 是带 role 字符串的普通对象），
// 不往节点字段里伸 —— 那会把采集端的形状变化变成帧读取失败。

function isFrameRecordObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isValidFrameRecord(rec, expectedKey) {
  try {
    return isFrameRecordObject(rec)
      && typeof rec.key === 'string'
      && rec.key === expectedKey
      && isFrameRecordObject(rec.tree)
      && typeof rec.tree.role === 'string';
  } catch (_) {
    return false; // getter 抛错 = 坏 record，不是"读到了"
  }
}

/** record 按 key 落到槽位；同槽多条保留原样，交给调用方判定歧义。 */
function collectFrameRecordSlots(frames, count) {
  const slots = [];
  for (let i = 0; i < count; i++) slots.push([]);
  const list = Array.isArray(frames) ? frames : [];
  let unkeyed = false;
  for (const rec of list) {
    let key = '';
    try { key = isFrameRecordObject(rec) ? rec.key : ''; } catch (_) { key = ''; }
    const m = typeof key === 'string' ? /^frame-(\d+)$/.exec(key) : null;
    if (!m) {
      // 无法证明这条记录在枚举范围外，也无法把它绑定到某个槽位：整体标记
      // 不自洽，调用方不得信任 producer 的 coverage sidecar。
      unkeyed = true;
      continue;
    }
    const idx = Number(m[1]) - 1;
    if (idx < 0 || idx >= count) continue; // 明确的枚举范围外 record：忽略
    slots[idx].push(rec);
  }
  return { slots, unkeyed };
}

/**
 * 把 _readOopifFrames 的私有结果（{frames, ledger, enumeration_status,
 * frames_enumerated}）折算成 frame_hints 的**增量字段集** —— ER-007 冻结契约。
 *
 * 为什么要单独一个聚合器：ledger 才是"每个帧到底怎么样了"的完整事实，而
 * legacy frames[] 只装成功的合并记录。靠"数组长度对不上"反推失败是猜，
 * 猜错的方向恰好都是乐观的那边。这里从 ledger 逐条数出六种 primary 结局，
 * 并按冻结的优先级算出 read_status：
 *   1. enumeration_failed                 -> failed
 *   2. no_frames                          -> no_frames
 *   3. 全部 read/empty（无任何坏结局）     -> complete
 *   4. 至少一个 read/empty 且至少一个坏   -> partial
 *   5. 其余（含全部 not_attempted）        -> failed
 *
 * 冻结不变量在这里**强制执行**，自相矛盾的输入不允许进公共回执：
 *   - enumeration_failed => frames_enumerated=null，ledger/outcomes 清空，
 *     所有 per-frame 计数为零（即使调用方塞来了矛盾的非空 ledger）；
 *   - no_frames => frames_enumerated=0，ledger/outcomes 清空；
 *   - enumerated => frames_enumerated 必须是非负安全整数，否则整个枚举
 *     视为不可信，按 enumeration_failed 报（null 只属于 enumeration_failed）；
 *   - 每条 ledger 条目校验：ref 必须 ^frame-\d+$、status 在封闭枚举内，
 *     不合格的条目整条剔除（计数随之只数合格条目）；
 *   - reason_code / sub_reason / context_status / context_reason_code 一律
 *     过封闭枚举；budget_exhausted 作为 primary 理由只属于 not_attempted。
 *   - frames[] 与 ledger 必须**一一配对**：read+gate_emitted 必须恰好一条
 *     key 对得上的 record；text_only+gate=false 必须没有 record；其余情况
 *     （缺记录 / 重复 / 错 key / 坏 tree / 非 read 带记录）该槽归一化为
 *     invalid_result/malformed_result，record 丢弃。frames_read 与公共
 *     frames[] 只来自配对成功的记录。
 *
 * 纯函数：不读 DOM、不改入参。outcomes[] 只装有界数据（ref/状态/封闭枚举
 * 的 reason/耗时），绝不带 src、label、原始报错或栈。
 *
 * @param {{frames:Array, ledger:Array, enumeration_status:string,
 *          frames_enumerated:number|null}} result _readOopifFrames 的私有返回
 */
/**
 * 私有结果的**唯一**归一化入口：与 aggregateFrameStage 共用同一份
 * record/ledger 身份契约（那里不再有第二份实现）。
 *
 * 返回全新对象：
 *   - result: 保持 enumeration_status / frames_enumerated 的规范私有结果，
 *     ledger 已逐槽归一化，frames **只含通过配对校验的真实记录**（完整对象）；
 *   - frames: 按 ledger 槽位顺序的完整记录数组（不是 {ref,src} 摘要）；
 *   - ledger: 归一化后的槽位（坏槽位合成 canonical invalid_result）；
 *   - coherent: 入参里**每个枚举范围内**的 record/槽位关系是否自洽。
 *
 * coherent=false 的条件（任一即假）：一条枚举范围内的 record 被丢弃 ——
 * 重复、错 key、坏 tree、落在非 read 槽、或落在不可用的 ledger 槽；
 * text_only+gate=false 却带了 record。枚举范围外的 record 与多余 ledger
 * 槽一样被忽略，不影响 coherent。
 *
 * enumeration_failed / no_frames 保持冻结：空 ledger / 空 frames，不造条目。
 * 纯函数：新对象/新数组，绝不改入参。
 */
function normalizeFrameStageRecords(result) {
  const r = result && typeof result === 'object' ? result : {};
  const es = r.enumeration_status;
  let enumerationStatus = (es === 'enumerated' || es === 'no_frames' || es === 'enumeration_failed')
    ? es
    : 'enumeration_failed';
  // enumerated 必须配**正**的非负安全整数：0 属于 no_frames，"enumerated
  // 却报 0"是自相矛盾，按枚举不可信归一化为 enumeration_failed。
  const validEnumCount = Number.isSafeInteger(r.frames_enumerated) && r.frames_enumerated > 0;
  if (enumerationStatus === 'enumerated' && !validEnumCount) {
    enumerationStatus = 'enumeration_failed';
  }

  // 冻结空形态：无论调用方塞来了什么矛盾 ledger/frames，都不产生条目。
  if (enumerationStatus !== 'enumerated') {
    const hasUnexpectedRecords = Array.isArray(r.frames) && r.frames.length > 0;
    const hasUnexpectedLedger = Array.isArray(r.ledger) && r.ledger.length > 0;
    return {
      result: {
        enumeration_status: enumerationStatus,
        frames_enumerated: enumerationStatus === 'no_frames' ? 0 : null,
        ledger: [],
        frames: [],
      },
      frames: [],
      ledger: [],
      coherent: !hasUnexpectedRecords && !hasUnexpectedLedger,
    };
  }

  // enumerated：按预留序号**逐槽归一化**，保证恰好一个终态结局、序号稳定、
  // 等式成立（outcomes.length === frames_enumerated === attempted + not_attempted）。
  //
  // ledger 顺序即预留顺序 —— 槽 i 的 ref 必须恰好是 frame-(i+1) 且带封闭枚举
  // 内的 primary status。缺失 / 坏 ref / 重复 / 错位 / status 越枚举的槽，
  // 就地合成该序号的 invalid_result/malformed_result（elapsed_ms=0、
  // timeout_ms=0，不带任何原始输入字段）—— 不变量是"诚实"而不是"静默丢帧"。
  // 超出 frames_enumerated 的多余条目不是被枚举的帧：整体忽略，绝不影响
  // 计数或公共 outcomes。
  const rawLedger = Array.isArray(r.ledger) ? r.ledger : [];
  const expectedCount = r.frames_enumerated;
  const recordSlotResult = collectFrameRecordSlots(r.frames, expectedCount);
  const recordSlots = recordSlotResult.slots;
  const ledger = [];
  // validatedFrames 是**唯一**合法的合并记录集：槽位顺序、一槽一条、与
  // ledger 的 read+gate 配对成功。公共 frames 与所有计数都只从这里来。
  const validatedFrames = [];
  let coherent = !recordSlotResult.unkeyed;
  const synthMalformed = (ref) => ({
    ref,
    status: 'invalid_result',
    reason_code: 'malformed_result',
    elapsed_ms: 0,
    timeout_ms: 0,
  });
  for (let i = 0; i < expectedCount; i++) {
    const e = rawLedger[i];
    const expectedRef = 'frame-' + (i + 1);
    if (!(e && typeof e === 'object' && e.ref === expectedRef && FRAME_STATUSES.has(e.status))) {
      // 坏槽位本身无法证明 primary 结局：coverage sidecar 同样不可信，
      // 即使该槽没有附带 record，也不能把它当作一次完整观察。
      coherent = false;
      ledger.push(synthMalformed(expectedRef));
      continue;
    }
    const records = recordSlots[i];
    if (e.status === 'read') {
      // 唯一合法的"未表示的成功"：text_only 且没出 gate —— 它**必须**没有 record。
      const unrepresented = e.representation === 'text_only' && e.gate_emitted === false;
      if (unrepresented) {
        if (records.length) { coherent = false; ledger.push(synthMalformed(expectedRef)); continue; }
      } else {
        // 其余 read 必须是 nodes/text_only + gate_emitted=true + 恰好一条合法 record。
        const reprOk = e.representation === 'nodes' || e.representation === 'text_only';
        const gateOk = e.gate_emitted === true;
        const recOk = records.length === 1 && isValidFrameRecord(records[0], expectedRef);
        if (!(reprOk && gateOk && recOk)) { coherent = false; ledger.push(synthMalformed(expectedRef)); continue; }
        validatedFrames.push(records[0]);
      }
    } else if (records.length) {
      // 非 read 结局不允许有合并记录：有记录就把这一槽降级（记录一并丢弃）。
      coherent = false;
      ledger.push(synthMalformed(expectedRef));
      continue;
    }
    ledger.push(e);
  }

  return {
    result: {
      enumeration_status: enumerationStatus,
      frames_enumerated: expectedCount,
      ledger,
      frames: validatedFrames,
    },
    frames: validatedFrames,
    ledger,
    coherent,
  };
}

function aggregateFrameStage(result) {
  const norm = normalizeFrameStageRecords(result);
  const r = norm.result;
  // 枚举失败/无帧的空形态：公共回执只能是全零（冻结契约，不造条目）。
  if (r.enumeration_status !== 'enumerated') {
    return {
      enumeration_status: r.enumeration_status,
      read_status: r.enumeration_status === 'no_frames' ? 'no_frames' : 'failed',
      frames_enumerated: r.frames_enumerated,
      frames_attempted: 0,
      frames_collected: 0,
      frames_read: 0,
      frames_empty: 0,
      frames_failed: 0,
      frames_timed_out: 0,
      frames_invalid: 0,
      frames_not_attempted: 0,
      frames_unrepresented: 0,
      frames_context_failed: 0,
      frames_context_skipped: 0,
      nodes_added: 0,
      text_coverage: null,
      frames: [],
      outcomes: [],
    };
  }

  // 计数/outcomes/summary 全部从归一化结果派生，这里不再做第二遍配对校验。
  const ledger = norm.ledger;
  const validatedFrames = norm.frames;

  const countBy = (pred) => ledger.reduce((s, e) => s + (pred(e) ? 1 : 0), 0);
  const framesCollected = countBy((e) => e.status === 'read');
  const framesEmpty = countBy((e) => e.status === 'empty');
  const framesFailed = countBy((e) => e.status === 'failed');
  const framesTimedOut = countBy((e) => e.status === 'timed_out');
  const framesInvalid = countBy((e) => e.status === 'invalid_result');
  const framesNotAttempted = countBy((e) => e.status === 'not_attempted');
  // "读到了但调用方看不见"只指这一种：text_only 且低于 20 字门槛、没出 gate。
  const framesUnrepresented = countBy((e) => e.status === 'read'
    && e.representation === 'text_only' && e.gate_emitted === false);
  // context 元数据是次要的：只属于 primary read（empty/failed/timed_out 等
  // 结局根本没有 context 尝试， Secondary 数据不允许出现在它们的公共回执上）。
  // 由此 frames_context_failed/skipped <= frames_collected 恒成立。
  const framesContextFailed = countBy((e) => e.status === 'read' && e.context_status === 'failed');
  const framesContextSkipped = countBy((e) => e.status === 'read' && e.context_status === 'skipped');
  const framesAttempted = framesCollected + framesEmpty + framesFailed + framesTimedOut + framesInvalid;

  // read_status —— 优先级是冻结的，必须按这个顺序判。
  const bad = framesFailed + framesTimedOut + framesInvalid + framesNotAttempted;
  const good = framesCollected + framesEmpty;
  const readStatus = (bad === 0 && good > 0) ? 'complete'
    : (good > 0 && bad > 0) ? 'partial'
      : 'failed';

  // 成功合并记录的 legacy 口径：nodes_added / text_coverage / frames[].{ref,src}
  // 一律复用 summarizeFrameRead 这把尺，别处再算一份必然分叉。
  // 喂进去的是**归一化后**的配对记录，不是原始 frames。
  const s = summarizeFrameRead(validatedFrames);

  // 有界耗时：负数/非有限归 0，封顶 2^31-1（setTimeout 语义上限）。
  const boundedMs = (v) => (Number.isFinite(v) && v > 0
    ? Math.min(Math.floor(v), 2147483647)
    : 0);
  const outcomes = ledger.map((e) => {
    const o = { ref: e.ref, status: e.status };
    // primary reason_code 按 status 冻结配对 —— 错配的理由就地剥离。
    const allowedReasons = FRAME_STATUS_REASONS[e.status];
    if (allowedReasons && allowedReasons.has(e.reason_code)) {
      o.reason_code = e.reason_code;
      // sub_reason 只属于 collector_error 且在封闭枚举内，不外溢。
      if (e.reason_code === 'collector_error' && FRAME_SUB_REASONS.has(e.sub_reason)) {
        o.sub_reason = e.sub_reason;
      }
    }
    if (o.status === 'read') {
      o.representation = e.representation === 'text_only' ? 'text_only' : 'nodes';
      o.gate_emitted = e.gate_emitted === true;
      // context 字段只随 primary read 序列化（与计数同一条铁律）。
      if (FRAME_CONTEXT_STATUSES.has(e.context_status)) {
        o.context_status = e.context_status;
        if (FRAME_CONTEXT_REASONS.has(e.context_reason_code)) o.context_reason_code = e.context_reason_code;
      }
    }
    o.elapsed_ms = boundedMs(e.elapsed_ms);
    o.timeout_ms = boundedMs(e.timeout_ms);
    return o;
  });

  return {
    enumeration_status: r.enumeration_status,
    read_status: readStatus,
    frames_enumerated: r.frames_enumerated,
    frames_attempted: framesAttempted,
    frames_collected: framesCollected,
    frames_read: validatedFrames.length,
    frames_empty: framesEmpty,
    frames_failed: framesFailed,
    frames_timed_out: framesTimedOut,
    frames_invalid: framesInvalid,
    frames_not_attempted: framesNotAttempted,
    frames_unrepresented: framesUnrepresented,
    frames_context_failed: framesContextFailed,
    frames_context_skipped: framesContextSkipped,
    nodes_added: s.nodes_added,
    text_coverage: s.text_coverage,
    frames: s.frames.map((f) => ({ ref: f.ref, src: f.src })),
    outcomes,
  };
}

module.exports = {
  summarizeOpaqueFrames,
  shouldAutoAx,
  describeAutoAx,
  summarizeFrameRead,
  mergeFrameContext,
  gateFrameIndex,
  pickSubframe,
  aggregateFrameStage,
  normalizeFrameStageRecords,
};
